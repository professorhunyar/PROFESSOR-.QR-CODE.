```js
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

  const unwrapped = unwrapMessage(node)

  for (const type of [
    'imageMessage',
    'videoMessage',
    'audioMessage'
  ]) {
    if (unwrapped[type]?.viewOnce === true) {
      return {
        type: type,
        media: unwrapped[type]
      }
    }
  }

  const wrappers = [
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension'
  ]

  for (const wrapper of wrappers) {
    const innerMessage = node[wrapper]?.message

    if (!innerMessage) continue

    const inner = unwrapMessage(innerMessage)

    for (const type of [
      'imageMessage',
      'videoMessage',
      'audioMessage'
    ]) {
      if (inner[type]) {
        return {
          type: type,
          media: inner[type]
        }
      }
    }
  }

  return null
}

async function downloadVV(sock, message, found) {
  const media = found.media

  if (!media || (!media.url && !media.directPath)) {
    throw new Error(
      'Media URL/directPath missing. Original media data unavailable.'
    )
  }

  const options = {}

  if (typeof sock.updateMediaMessage === 'function') {
    options.reuploadRequest = sock.updateMediaMessage.bind(sock)
  }

  const buffer = await downloadMediaMessage(
    message,
    'buffer',
    {},
    options
  )

  if (!buffer || !buffer.length) {
    throw new Error('Downloaded media buffer is empty.')
  }

  return buffer
}

function getSenderName(msg, utils, sender) {
  const senderNumber = sender
    .split('@')[0]
    .split(':')[0]

  let senderName =
    msg.pushName || senderNumber || 'Unknown contact'

  if (utils.contactNames && typeof utils.contactNames.get === 'function') {
    const savedName =
      utils.contactNames.get(sender) ||
      utils.contactNames.get(senderNumber + '@s.whatsapp.net')

    if (savedName) {
      senderName = savedName
    }
  }

  return senderName
}

async function sendMediaToSelf(sock, utils, found, buffer, caption) {
  if (found.type === 'imageMessage') {
    await utils.sendToSelf(sock, {
      image: buffer,
      caption: caption
    })
    return
  }

  if (found.type === 'videoMessage') {
    await utils.sendToSelf(sock, {
      video: buffer,
      caption: caption
    })
    return
  }

  if (found.type === 'audioMessage') {
    await utils.sendToSelf(sock, {
      audio: buffer,
      ptt: !!found.media.ptt
    })

    await utils.sendToSelf(sock, {
      text: caption
    })
  }
}

export default {
  onMedia: async (sock, msg, utils) => {
    if (!utils.settings.autoViewOnce) return
    if (msg.key?.fromMe) return
    if (!msg.key?.id) return
    if (processedVV.has(msg.key.id)) return

    const found = getViewOnceMedia(msg.message)

    if (!found) return

    processedVV.add(msg.key.id)

    if (processedVV.size > 100) {
      const firstKey = processedVV.values().next().value
      processedVV.delete(firstKey)
    }

    try {
      const buffer = await downloadVV(sock, msg, found)

      let sender =
        msg.key.participant ||
        msg.key.remoteJid ||
        ''

      if (
        sender.includes('@lid') &&
        sock.signalRepository?.lidMapping
      ) {
        try {
          const pnJid =
            await sock.signalRepository.lidMapping.getPNForLID(sender)

          if (pnJid) sender = pnJid
        } catch (error) {
          console.log('LID mapping failed:', error.message)
        }
      }

      const senderName = getSenderName(msg, utils, sender)

      const caption =
        'View Once Media\nSender: ' + senderName

      await sendMediaToSelf(
        sock,
        utils,
        found,
        buffer,
        caption
      )

      console.log('Auto VV sent successfully.')
    } catch (error) {
      console.log('Auto VV failed:', error.message)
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
        await sock.sendMessage(
          utils.chat,
          {
            text: 'Reply to a View Once message with .vv'
          },
          {
            quoted: msg
          }
        )
        return
      }

      const found = getViewOnceMedia(quoted)

      if (!found) {
        await sock.sendMessage(
          utils.chat,
          {
            text: 'This is not a supported View Once media message.'
          },
          {
            quoted: msg
          }
        )
        return
      }

      try {
        const dummyMsg = {
          key: {
            remoteJid: msg.key.remoteJid,
            id: context.stanzaId,
            participant: context.participant,
            fromMe: false
          },
          message: quoted
        }

        const buffer = await downloadVV(
          sock,
          dummyMsg,
          found
        )

        if (found.type === 'imageMessage') {
          await sock.sendMessage(
            utils.chat,
            {
              image: buffer,
              caption: 'FROM PROFESSOR'
            },
            {
              quoted: msg
            }
          )
        } else if (found.type === 'videoMessage') {
          await sock.sendMessage(
            utils.chat,
            {
              video: buffer,
              caption: 'FROM PROFESSOR'
            },
            {
              quoted: msg
            }
          )
        } else if (found.type === 'audioMessage') {
          await sock.sendMessage(
            utils.chat,
            {
              audio: buffer,
              ptt: !!found.media.ptt
            },
            {
              quoted: msg
            }
          )
        }
      } catch (error) {
        console.log('VV command failed:', error)

        await sock.sendMessage(
          utils.chat,
          {
            text: 'VV Failed: ' + error.message
          },
          {
            quoted: msg
          }
        )
      }
    },

    vvon: async (sock, msg, args, utils) => {
      utils.settings.autoViewOnce = true
      utils.saveSettings()

      await sock.sendMessage(
        utils.chat,
        {
          text: 'Auto VV is ON'
        },
        {
          quoted: msg
        }
      )
    },

    vvoff: async (sock, msg, args, utils) => {
      utils.settings.autoViewOnce = false
      utils.saveSettings()

      await sock.sendMessage(
        utils.chat,
        {
          text: 'Auto VV is OFF'
        },
        {
          quoted: msg
        }
      )
    }
  }
}
```
