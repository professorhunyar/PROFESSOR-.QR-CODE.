import { downloadMediaMessage } from '@qadeer-xtech/stablebail'

function unwrapMessage(message) {
  let current = message || {}
  while (true) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message
    if (!next) break
    current = next
  }
  return current
}

const processedVV = new Set()

function getViewOnceMedia(node) {
  if (!node || typeof node !== 'object') return null
  const wrappers = [
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension'
  ]

  for (const wrapper of wrappers) {
    const innerMessage = node[wrapper]?.message
    if (!innerMessage) continue
    const inner = unwrapMessage(innerMessage)
    for (const type of ['imageMessage', 'videoMessage', 'audioMessage']) {
      if (inner[type]) return { type, media: inner[type] }
    }
  }

  const body = unwrapMessage(node)
  for (const type of ['imageMessage', 'videoMessage', 'audioMessage']) {
    if (body[type]?.viewOnce === true) return { type, media: body[type] }
  }
  return null
}

async function downloadVV(sock, message, found) {
  const media = found.media
  if (!media || typeof media !== 'object') {
    throw new Error('View Once media object missing from message.')
  }

  // Baileys media messages often omit url/directPath in the quoted payload.
  // downloadMediaMessage uses the full WAMessage and mediaKey to resolve media.
  const options = {}
  if (typeof sock.updateMediaMessage === 'function') {
    options.reuploadRequest = sock.updateMediaMessage.bind(sock)
  }

  const buffer = await downloadMediaMessage(message, 'buffer', {}, options)
  if (!buffer || !buffer.length) throw new Error('Downloaded media buffer is empty.')
  return buffer
}

function getSenderName(msg, utils, sender) {
  const senderNumber = (sender || '').split('@')[0].split(':')[0]
  let senderName = msg.pushName || senderNumber || 'Unknown contact'

  if (utils.contactNames && typeof utils.contactNames.get === 'function') {
    const savedName =
      utils.contactNames.get(sender) ||
      utils.contactNames.get(senderNumber + '@s.whatsapp.net')
    if (savedName) senderName = savedName
  }
  return senderName
}

async function sendMediaToSelf(sock, utils, found, buffer, caption) {
  if (found.type === 'imageMessage') {
    await utils.sendToSelf(sock, { image: buffer, caption })
  } else if (found.type === 'videoMessage') {
    await utils.sendToSelf(sock, { video: buffer, caption })
  } else if (found.type === 'audioMessage') {
    await utils.sendToSelf(sock, { audio: buffer, ptt: !!found.media.ptt })
    await utils.sendToSelf(sock, { text: caption })
  }
}

export default {
  onMedia: async (sock, msg, utils) => {
    if (!utils.settings.autoViewOnce || msg.key?.fromMe) return
    if (!msg.key?.id || processedVV.has(msg.key.id)) return

    const found = getViewOnceMedia(msg.message)
    if (!found) return

    processedVV.add(msg.key.id)
    if (processedVV.size > 100) {
      processedVV.delete(processedVV.values().next().value)
    }

    try {
      const buffer = await downloadVV(sock, msg, found)
      let sender = msg.key?.participant || msg.key?.remoteJid || ''

      if (sender.includes('@lid') && sock.signalRepository?.lidMapping) {
        try {
          const pnJid = await sock.signalRepository.lidMapping.getPNForLID(sender)
          if (pnJid) sender = pnJid
        } catch (error) {
          console.log('VV LID mapping failed:', error.message)
        }
      }

      const senderName = getSenderName(msg, utils, sender)
      const caption = 'View Once Media\nSender: ' + senderName
      await sendMediaToSelf(sock, utils, found, buffer, caption)
      console.log('✅ Auto VV sent to self')
    } catch (error) {
      console.log('❌ Auto VV failed:', error.message)
    }
  },

  commands: {
    vv: async (sock, msg, args, utils) => {
      const body = unwrapMessage(msg.message)
      const context =
        body.extendedTextMessage?.contextInfo ||
        body.imageMessage?.contextInfo ||
        body.videoMessage?.contextInfo ||
        body.audioMessage?.contextInfo ||
        body.stickerMessage?.contextInfo
      const quoted = context?.quotedMessage

      if (!quoted) {
        await sock.sendMessage(utils.chat, {
          text: 'View Once media par reply karke .vv bhejein.'
        }, { quoted: msg })
        return
      }

      const found = getViewOnceMedia(quoted)
      if (!found) {
        await sock.sendMessage(utils.chat, {
          text: '❌ Quoted message mein supported View Once media nahi mila.'
        }, { quoted: msg })
        return
      }

      try {
        // Baileys quotedMessage is often partial; use cached original WAMessage when available.
        const quotedKey = {
          remoteJid: msg.key.remoteJid,
          id: context.stanzaId
        }
        const original = utils.getCachedMessage
          ? utils.getCachedMessage(quotedKey)
          : null

        const downloadMessage = original || {
          key: {
            remoteJid: msg.key.remoteJid,
            id: context.stanzaId,
            participant: context.participant,
            fromMe: false
          },
          message: quoted
        }

        const originalFound = getViewOnceMedia(downloadMessage.message)
        const mediaFound = originalFound || found
        const buffer = await downloadVV(sock, downloadMessage, mediaFound)

        if (mediaFound.type === 'imageMessage') {
          await sock.sendMessage(utils.chat, {
            image: buffer,
            caption: 'FROM PROFESSOR'
          }, { quoted: msg })
        } else if (mediaFound.type === 'videoMessage') {
          await sock.sendMessage(utils.chat, {
            video: buffer,
            caption: 'FROM PROFESSOR'
          }, { quoted: msg })
        } else if (mediaFound.type === 'audioMessage') {
          await sock.sendMessage(utils.chat, {
            audio: buffer,
            ptt: !!mediaFound.media.ptt,
            mimetype: mediaFound.media.mimetype || 'audio/ogg; codecs=opus'
          }, { quoted: msg })
        }
      } catch (error) {
        console.log('❌ VV command failed:', error)
        await sock.sendMessage(utils.chat, {
          text: '❌ VV Failed: ' + error.message
        }, { quoted: msg })
      }
    },

    vvon: async (sock, msg, args, utils) => {
      utils.settings.autoViewOnce = true
      utils.saveSettings()
      await sock.sendMessage(utils.chat, { text: '✅ Auto VV ON' }, { quoted: msg })
    },

    vvoff: async (sock, msg, args, utils) => {
      utils.settings.autoViewOnce = false
      utils.saveSettings()
      await sock.sendMessage(utils.chat, { text: '❌ Auto VV OFF' }, { quoted: msg })
    }
  }
}
