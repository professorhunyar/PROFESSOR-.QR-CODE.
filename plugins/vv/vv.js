import { downloadMediaMessage } from '@qadeer-xtech/stablebail'

function unwrapMessage(message) {
  let current = message || {}
  while (true) {
    const next = current.ephemeralMessage?.message ||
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
  const wrappers = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']
  for (const wrapper of wrappers) {
    if (node[wrapper]?.message) {
      const inner = unwrapMessage(node[wrapper].message)
      for (const t of ['imageMessage', 'videoMessage', 'audioMessage']) {
        if (inner[t]) return { type: t, media: inner[t] }
      }
    }
  }
  const msg = unwrapMessage(node)
  for (const t of ['imageMessage', 'videoMessage', 'audioMessage']) {
    if (msg[t] && msg[t].viewOnce === true) return { type: t, media: msg[t] }
  }
  return null
}

export default {
  onMedia: async (sock, msg, utils) => {
    if (!utils.settings.autoViewOnce || msg.key?.fromMe) return
    if (!msg.key?.id || processedVV.has(msg.key.id)) return
    const found = getViewOnceMedia(msg.message)
    if (!found) return
    processedVV.add(msg.key.id)
    if (processedVV.size > 100) processedVV.delete(processedVV.values().next().value)

    try {
      const buffer = await downloadMediaMessage(
        msg,
        'buffer',
        {},
        { reuploadRequest: sock.updateMediaMessage }
      )
      if (!buffer || !buffer.length) throw new Error('Empty buffer')

      let sender = msg.key?.participant || msg.key?.remoteJid || ''
      if (sender.includes('@lid') && sock.signalRepository?.lidMapping) {
        try {
          const pnJid = await sock.signalRepository.lidMapping.getPNForLID(sender)
          if (pnJid) sender = pnJid
        } catch {}
      }
      const senderNumber = sender.split('@')[0].split(':')[0]
      let senderName = msg.pushName || senderNumber || 'Unknown contact'
      if (utils.contactNames?.get) {
        const savedName = utils.contactNames.get(sender) ||
          utils.contactNames.get(`${senderNumber}@s.whatsapp.net`)
        if (savedName) senderName = savedName
      }
      const label = `🔐 *View Once*\nIsne bheji: ${senderName}`
      if (found.type === 'imageMessage') {
        await utils.sendToSelf(sock, { image: buffer, caption: label })
      } else if (found.type === 'videoMessage') {
        await utils.sendToSelf(sock, { video: buffer, caption: label })
      } else if (found.type === 'audioMessage') {
        await utils.sendToSelf(sock, { audio: buffer, ptt: !!found.media.ptt })
        await utils.sendToSelf(sock, { text: label })
      }
      console.log('✅ Auto VV Sent to Yourself')
    } catch (e) {
      console.log('❌ Auto VV Failed:', e.message)
    }
  },

  commands: {
    vv: async (sock, msg, args, utils) => {
      const body = unwrapMessage(msg.message)
      const context = body.extendedTextMessage?.contextInfo ||
        body.imageMessage?.contextInfo || body.videoMessage?.contextInfo ||
        body.audioMessage?.contextInfo || body.stickerMessage?.contextInfo
      const quoted = context?.quotedMessage
      if (!quoted) {
        return sock.sendMessage(utils.chat, { text: 'Kisi View Once message par reply karke .vv bhejein.' }, { quoted: msg })
      }
      const found = getViewOnceMedia(quoted)
      if (!found) {
        return sock.sendMessage(utils.chat, { text: '❌ Ye View Once message nahi hai, ya media nahi mila.' }, { quoted: msg })
      }
      try {
    const dummyMsg = {
  key: {
    remoteJid: context.remoteJid || utils.chat,
    id: context.stanzaId,
    participant: context.participant,
    fromMe: false
  },
  message: quoted
}
        const buffer = await downloadMediaMessage(
          dummyMsg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage }
        )
        if (!buffer?.length) throw new Error('Empty buffer')
        if (found.type === 'imageMessage') {
          await sock.sendMessage(utils.chat, { image: buffer, caption: '*FROM PROFESSOR 🚩*' }, { quoted: msg })
        } else if (found.type === 'videoMessage') {
          await sock.sendMessage(utils.chat, { video: buffer, caption: '*FROM PROFESSOR 🚩*' }, { quoted: msg })
        } else if (found.type === 'audioMessage') {
          await sock.sendMessage(utils.chat, { audio: buffer, ptt: !!found.media.ptt }, { quoted: msg })
        }
      } catch (e) {
        await sock.sendMessage(utils.chat, { text: `❌ Failed: ${e.message}` }, { quoted: msg })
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
