import qrcode from 'qrcode-terminal'
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers
} from '@qadeer-xtech/stablebail'
import pino from 'pino'
import fs from 'node:fs'
import path from 'node:path'
import NodeCache from '@cacheable/node-cache'

const PREFIX = process.env.PREFIX || '.'
const AUTH_DIR = process.env.AUTH_DIR || './auth_info'
const DATA_DIR = './data'
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
const MSG_STORE_DIR = path.join(DATA_DIR, 'msg_store')

const messageCache = new Map()
const savedStatusKeys = new Set()
const contactNames = new Map()

fs.mkdirSync(DATA_DIR, { recursive: true })
fs.mkdirSync(MSG_STORE_DIR, { recursive: true })

// ==========================================
// HARD LOCK SETTINGS
// ==========================================
export let settings = {
  autoStatusView: true,
  saveViewedStatusToSelf: true,
  autoStatusLike: true,
  antiDelete: true,
  antiDeleteMode: 'all',
  alwaysOnline: true,
  autoViewOnce: true
}

try {
  if (fs.existsSync(SETTINGS_FILE)) {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
    settings = { ...settings, ...saved }
  }
} catch (error) {
  console.error('Settings error:', error.message)
}

settings.autoStatusView = true
settings.saveViewedStatusToSelf = true
settings.autoStatusLike = true
settings.antiDelete = true
settings.antiDeleteMode = 'all'
settings.alwaysOnline = true
settings.autoViewOnce = true

export const saveSettings = () => {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2))
}
saveSettings()

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })

let onlineHeartbeat = null
let pluginsLoaded = false

// ==========================================
// UTILITIES
// ==========================================
export function unwrapMessage(message) {
  let current = message
  while (current) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message
    else if (current.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message
    else break
  }
  return current
}

export function getText(message) {
  const m = unwrapMessage(message.message || {})
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim()
}

export function cacheMessage(message) {
  if (!message?.key?.id || !message.message) return
  const key = `${message.key.remoteJid}:${message.key.id}`
  messageCache.set(key, message)
  if (messageCache.size > 1000) {
    messageCache.delete(messageCache.keys().next().value)
  }
}

export function getCachedMessage(key) {
  return (
    messageCache.get(`${key.remoteJid}:${key.id}`) ||
    [...messageCache.values()].find(c => c?.key?.id === key.id)
  )
}

export function getSelfJid(sock) {
  const raw = sock.user?.id || ''
  return raw ? `${raw.split(':')[0]}@s.whatsapp.net` : null
}

// ==========================================
// DISK-BASED MESSAGE STORE (for retry)
// ==========================================
function saveMessageToDisk(msg) {
  if (!msg?.key?.id || !msg.message) return
  try {
    const file = path.join(MSG_STORE_DIR, `${msg.key.id}.json`)
    fs.writeFileSync(file, JSON.stringify(msg))
  } catch (e) {}
}

function getMessageFromDisk(key) {
  if (!key?.id) return null
  try {
    const file = path.join(MSG_STORE_DIR, `${key.id}.json`)
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      return data.message || null
    }
  } catch (e) {}
  return null
}

// ==========================================
// SEND TO SELF - MENTION SUPPORT
// ==========================================
export async function sendToSelf(sock, content, quotedMessage = null, senderJid = null) {
  const jid = getSelfJid(sock)
  if (!jid) return

  const defaultThumb = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64'
  )

  if (content.image && !content.jpegThumbnail) content.jpegThumbnail = defaultThumb
  if (content.video && !content.jpegThumbnail) content.jpegThumbnail = defaultThumb

  if (senderJid) {
    const oldContext = content.contextInfo || {}
    content.mentions = [...new Set([...(content.mentions || []), senderJid])]
    content.contextInfo = {
      ...oldContext,
      mentionedJid: [...new Set([...(oldContext.mentionedJid || []), senderJid])],
      isForwarded: oldContext.isForwarded ?? false,
      forwardingScore: oldContext.forwardingScore ?? 0
    }
  }

  await sock.sendMessage(jid, content, quotedMessage ? { quoted: quotedMessage } : {})
}

// ==========================================
// PLUGIN LOADER
// ==========================================
const plugins = []

async function loadPlugins() {
  if (pluginsLoaded) return

  const pluginDir = path.join(process.cwd(), 'plugins')
  if (!fs.existsSync(pluginDir)) {
    fs.mkdirSync(pluginDir, { recursive: true })
  }

  const files = fs.readdirSync(pluginDir).filter(f => f.endsWith('.js'))
  for (const file of files) {
    try {
      const module = await import(`./plugins/${file}`)
      if (module.default) {
        plugins.push(module.default)
        console.log(`🔌 Plugin loaded: ${file}`)
      }
    } catch (e) {
      console.error(`❌ Failed to load plugin ${file}:`, e.message)
    }
  }
  pluginsLoaded = true
}

// ==========================================
// CONNECT BOT
// ==========================================
async function connect() {
  await loadPlugins()

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version, isLatest } = await fetchLatestBaileysVersion()

  console.log('🌐 WhatsApp Web version:', version.join('.'), '| Latest:', isLatest)

  const getBrowser = registered =>
    registered ? Browsers.androidPhone('Chrome') : Browsers.macOS('Safari')

  // Retry cache (prevents infinite retry loops)
  const msgRetryCounterCache = new NodeCache()

  // Group metadata cache
  const groupCache = new NodeCache({ stdTTL: 5 * 60, useClones: false })

  const sock = makeWASocket({
    auth: state,
    version,
    logger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    browser: getBrowser(state.creds.registered),
    msgRetryCounterCache,
    cachedGroupMetadata: async (jid) => groupCache.get(jid),
    getMessage: async key => {
      const cached =
        messageCache.get(`${key.remoteJid}:${key.id}`) ||
        [...messageCache.values()].find(c => c?.key?.id === key?.id)
      if (cached?.message) return cached.message
      const fromDisk = getMessageFromDisk(key)
      if (fromDisk) return fromDisk
      return undefined
    }
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('contacts.upsert', contacts => {
    contacts.forEach(c => {
      if (c.name && c.id) contactNames.set(c.id, c.name)
    })
  })

  sock.ev.on('contacts.update', contacts => {
    contacts.forEach(c => {
      if (c.name && c.id) contactNames.set(c.id, c.name)
    })
  })

  // Group metadata cache updates
  sock.ev.on('groups.update', async ([event]) => {
    try {
      const metadata = await sock.groupMetadata(event.id)
      groupCache.set(event.id, metadata)
    } catch (e) {}
  })

  sock.ev.on('group-participants.update', async (event) => {
    try {
      const metadata = await sock.groupMetadata(event.id)
      groupCache.set(event.id, metadata)
    } catch (e) {}
  })

  // ========================================
  // CONNECTION UPDATE
  // ========================================
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !state.creds.registered) {
      console.log('\n📱 SCAN THIS QR WITH WHATSAPP BUSINESS:\n')
      qrcode.generate(qr, { small: true })
      console.log('\nWhatsApp Business → Linked Devices → Link a Device\n')
    }

    if (connection === 'open') {
      console.log('✅ PROFESSOR BOT CONNECTED')

      for (const plugin of plugins) {
        if (plugin.onConnect) {
          try {
            await plugin.onConnect(sock, { settings, saveSettings, sendToSelf, contactNames })
          } catch (e) {
            console.log('Plugin Connect Error:', e.message)
          }
        }
      }

      if (onlineHeartbeat) clearInterval(onlineHeartbeat)
      onlineHeartbeat = setInterval(() => {
        if (settings.alwaysOnline) sock.sendPresenceUpdate('available').catch(() => {})
      }, 25000)

      if (settings.alwaysOnline) sock.sendPresenceUpdate('available').catch(() => {})
    }

    if (connection === 'close') {
      if (onlineHeartbeat) {
        clearInterval(onlineHeartbeat)
        onlineHeartbeat = null
      }

      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        return console.log('❌ Logged out.')
      }

      setTimeout(() => {
        connect().catch(e => console.error('Reconnect Error:', e))
      }, 5000)
    }
  })

  // ========================================
  // MESSAGE EVENTS
  // ========================================
  sock.ev.on('messages.upsert', async ({ messages = [], type }) => {
    for (const message of messages) {
      try {
        if (!message || !message.message) continue

        const chat = message.key?.remoteJid

        // ==================================
        // STATUS BROADCAST
        // ==================================
        if (chat === 'status@broadcast') {
          const participant = message.key?.participantAlt || message.key?.participant || ''
          const statusId = `${participant}:${message.key?.id || ''}`

          if (message.key?.fromMe || !message.key?.id || savedStatusKeys.has(statusId)) continue

          savedStatusKeys.add(statusId)
          if (savedStatusKeys.size > 500) {
            savedStatusKeys.delete(savedStatusKeys.values().next().value)
          }

          cacheMessage(message)
          saveMessageToDisk(message)  // <-- status bhi disk pe save, retry ke liye

          for (const plugin of plugins) {
            if (plugin.onStatus) {
              await plugin.onStatus(sock, message, { settings, saveSettings, sendToSelf, contactNames })
            }
          }
          continue
        }

        // ==================================
        // DELETE EVENT
        // ==================================
        const unwrapped = unwrapMessage(message.message)

        if (unwrapped?.protocolMessage?.type === 0) {
          for (const plugin of plugins) {
            if (plugin.onDelete) {
              await plugin.onDelete(sock, unwrapped.protocolMessage, { settings, sendToSelf, getCachedMessage, contactNames })
            }
          }
          continue
        }

        // ==================================
        // CACHE + DISK STORE MESSAGE
        // ==================================
        cacheMessage(message)
        saveMessageToDisk(message)

        // ==================================
        // INCOMING MEDIA
        // ==================================
        if (!message.key?.fromMe) {
          for (const plugin of plugins) {
            if (plugin.onMedia) {
              await plugin.onMedia(sock, message, { settings, sendToSelf, contactNames })
            }
          }
        }

        // ==================================
        // COMMANDS
        // ==================================
        if (!['notify', 'append'].includes(type) || !message.key.fromMe) continue

        const text = getText(message)
        if (!text.startsWith(PREFIX)) continue

        const [command, ...args] = text.slice(PREFIX.length).trim().split(/\s+/)
        const cmd = (command || '').toLowerCase()

        for (const plugin of plugins) {
          if (plugin.commands?.[cmd]) {
            await plugin.commands[cmd](sock, message, args, { settings, saveSettings, sendToSelf, contactNames, chat })
            break
          }
        }

      } catch (error) {
        console.error('❌ Message Event Error:', error)
      }
    }
  })
}

// ==========================================
// START BOT
// ==========================================
connect().catch(error => {
  console.error('Fatal startup error:', error)
  process.exitCode = 1
})
