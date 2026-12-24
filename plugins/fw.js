// Zero MD — message forwarder (library-native forward).
//
// Primary path: the bot's own Baileys library already has the forward
// built in — `sock.sendMessage(target, { forward: msg, force: true })`
// calls `generateForwardMessageContent` (Dnuz 0.2.3
// src/utils/message-compose.js, same function as upstream Baileys 7.2.2
// src/Utils/messages.ts:347, baileys.wiki). That is the super method:
// it normalizes the content (unwraps ephemeral / view-once /
// documentWithCaption / edited / botForwarded and 30 more wrapper
// types), deep-clones with a proto encode/decode round-trip (so media
// keys stay real Buffers — a JSON round-trip destroys them), converts
// `conversation` to extended text, and REPLACES contextInfo with
// `{ forwardingScore, isForwarded: true }` — so the recipient sees the
// proper "Forwarded" label, the stale quote/mentions/participant from
// the original chat are gone, and media is relayed by directPath
// (no re-upload, full quality, fast). `sendMessage` also generates a
// proper `3EB0…` message id.
//
// Media expiry: a relayed directPath only works while WhatsApp still
// holds the file. Before forwarding media, a cheap 1-byte Range probe
// checks the media URL is still alive; a definitive 404/410 fails
// fast with an honest error instead of sending a broken forward.
// If the native forward throws and the media is still downloadable,
// the fallback downloads it (`downloadContentFromMessage`) and
// re-uploads it as fresh media with the Forwarded label (capped at
// 120 MB in memory, same as the bot's other download limit).
//
// View-once: the library unwraps the view-once wrapper, so a forwarded
// view-once becomes a normal forward the recipient can keep. If the
// view-once media was already consumed, its directPath is dead and the
// probe reports it honestly instead of sending a broken message.

import { downloadContentFromMessage, normalizeMessageContent } from '@dnuzi/baileys';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const MAX_REUPLOAD_BYTES = 120 * 1024 * 1024; // 120 MB in-memory cap for the re-upload fallback
const MEDIA_PROBE_TIMEOUT_MS = 5000;
const MEDIA_HOST = 'mmg.whatsapp.net';

// Message types that cannot be meaningfully forwarded: system messages
// and responses tied to one specific original message.
const UNFORWARDABLE = new Set([
  'reactionMessage',
  'protocolMessage',
  'pollUpdateMessage',
  'senderKeyDistributionMessage',
  'deviceSentMessage',
  'interactiveResponseMessage',
  'buttonsResponseMessage',
  'templateButtonReplyMessage',
  'listResponseMessage'
]);

// Media kinds the re-upload fallback can rebuild (download + send).
const REUPLOADABLE = new Set(['image', 'video', 'audio', 'document', 'sticker']);

// Find the quoted message in the command message's contextInfo.
function getQuoted(message) {
  const inner = normalizeMessageContent(message) || {};
  const scan = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') {
        if (value.contextInfo?.quotedMessage) return value.contextInfo;
        if (value.message) {
          const nested = scan(value.message);
          if (nested) return nested;
        }
      }
    }
    return null;
  };
  return scan(inner);
}

// Top-level type key of a (normalized) message content object.
function topType(content) {
  if (!content || typeof content !== 'object') return '';
  return Object.keys(content).find(key => content[key] !== undefined && content[key] !== null) || '';
}

// Media kind + media object of a normalized message, or null.
function mediaOf(content) {
  const type = topType(content);
  const map = {
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio',
    documentMessage: 'document',
    stickerMessage: 'sticker'
  };
  const kind = map[type];
  if (!kind) return null;
  return { kind, media: content[type] };
}

// Best-effort liveness probe for a media directPath. Returns true when
// the file is provably gone (HTTP 404/410), false otherwise — a slow or
// blocked probe never blocks the forward, it just skips the check.
async function mediaGone(directPath) {
  if (!directPath || typeof directPath !== 'string') return false;
  try {
    const url = `https://${MEDIA_HOST}${directPath.startsWith('/') ? '' : '/'}${directPath}`;
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(MEDIA_PROBE_TIMEOUT_MS)
    });
    return response.status === 404 || response.status === 410;
  } catch {
    return false;
  }
}

// Download a media message to a Buffer, capped at MAX_REUPLOAD_BYTES.
// Returns the Buffer, or null when it cannot be downloaded / is too big.
async function downloadMediaBuffer(media, kind) {
  try {
    const stream = await downloadContentFromMessage(media, kind);
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_REUPLOAD_BYTES) {
        try { stream.destroy(); } catch {}
        return null;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

// Rebuild a media message as fresh uploadable content, keeping the
// Forwarded label and the incremented score.
function reuploadContent(kind, media, buffer, score) {
  const contextInfo = { isForwarded: true, forwardingScore: score };
  switch (kind) {
    case 'image':
      return { image: buffer, caption: media.caption || '', mimetype: media.mimetype || 'image/jpeg', contextInfo };
    case 'video':
      return { video: buffer, caption: media.caption || '', mimetype: media.mimetype || 'video/mp4', gifPlayback: !!media.gifPlayback, contextInfo };
    case 'audio':
      return { audio: buffer, mimetype: media.mimetype || 'audio/mpeg', ptt: !!media.ptt, contextInfo };
    case 'document':
      return { document: buffer, mimetype: media.mimetype || 'application/octet-stream', fileName: media.fileName || 'file', caption: media.caption || '', contextInfo };
    case 'sticker':
      return { sticker: buffer, contextInfo };
    default:
      return null;
  }
}

function parseTargets(raw, currentJid) {
  if (!raw) return { targets: [currentJid], dropped: 0, invalid: [] };
  const parts = String(raw).split(',').map(value => value.trim()).filter(Boolean);
  const targets = [];
  const invalid = [];
  for (const part of parts) {
    let jid = part;
    if (/^\d{5,20}$/.test(jid)) jid += '@s.whatsapp.net';
    if (
      /^\d{5,20}@s\.whatsapp\.net$/.test(jid) ||
      /^\d{5,25}-\d{5,25}@g\.us$/.test(jid) ||
      /^\d{5,25}@g\.us$/.test(jid)
    ) {
      if (!targets.includes(jid)) targets.push(jid);
    } else {
      invalid.push(part);
    }
  }
  const dropped = Math.max(0, targets.length - 20);
  return { targets: targets.slice(0, 20), dropped, invalid };
}

const USAGE =
  '📤 *Forward Usage*\n\n' +
  'Reply to the message you want to forward and send the command.\n\n' +
  '• Current chat: *.forward*\n' +
  '• Single JID: *.fw 947XXXXXXXXX*\n' +
  '• Group JID: *.fo 120363...@g.us*\n' +
  '• Multiple JIDs: *.forward jid1,jid2*';

export default {
  name: 'forward',
  aliases: ['fw', 'fo'],
  desc: 'Forward a replied message to one or more WhatsApp JIDs',
  category: 'tools',
  ownerOnly: true,

  async run({ sock, jid, m, args, reply, isOwner }) {
    // Silent — index.js already blocks non-owners before the plugin
    // runs, and a reply here would break the silent rule. (`isSudo` is
    // never passed by index.js, so it is not checked.)
    if (!isOwner) return;

    const context = getQuoted(m?.message);
    if (!context?.quotedMessage) return reply(USAGE);

    const quoted = context.quotedMessage;
    const normalized = normalizeMessageContent(quoted) || {};
    const type = topType(normalized);
    if (!type) return reply('❌ Could not read the replied message.');
    if (UNFORWARDABLE.has(type)) {
      return reply('❌ That message type cannot be forwarded.');
    }

    const rawTargets = Array.isArray(args) ? args.join(' ') : String(args || '');
    const { targets, dropped, invalid } = parseTargets(rawTargets, jid);
    if (!targets.length) return reply('❌ Give a valid phone number/JID.');

    // The library forward needs a WAMessage shape: the quoted content
    // plus a key. `fromMe: false` + `force: true` always adds 1 to the
    // forwarding score, so the recipient sees "Forwarded".
    const quotedMsg = {
      key: { remoteJid: jid, id: context.stanzaId || 'forward', fromMe: false },
      message: quoted
    };
    const existingScore = normalized[type]?.contextInfo?.forwardingScore || 0;
    const forwardScore = existingScore + 1;

    // Media expiry pre-check: never send a forward whose media is
    // already gone from WhatsApp's servers (view-once already consumed
    // is the common case). A failed probe never blocks the forward.
    const media = mediaOf(normalized);
    if (media?.media?.directPath) {
      if (await mediaGone(media.media.directPath)) {
        return reply('❌ This media is no longer available to forward (it may have expired or already been viewed).');
      }
    }

    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      let success = 0;
      const failures = [];
      for (const target of targets) {
        try {
          await sock.sendMessage(target, { forward: quotedMsg, force: true });
          success++;
        } catch (error) {
          // Re-upload fallback: if the native forward fails but the
          // media bytes are still downloadable, send them fresh with
          // the Forwarded label instead of losing the forward.
          let recovered = false;
          if (media && REUPLOADABLE.has(media.kind)) {
            const buffer = await downloadMediaBuffer(media.media, media.kind);
            if (buffer) {
              try {
                const content = reuploadContent(media.kind, media.media, buffer, forwardScore);
                if (content) {
                  await sock.sendMessage(target, content);
                  recovered = true;
                  success++;
                }
              } catch {}
            }
          }
          if (!recovered) failures.push({ target, error: error?.message || String(error) });
        }
      }

      if (success) await sendCompleteReaction(sock, jid, m.key); else await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      let result = success === targets.length
        ? `✅ *Forward complete*\n📤 Success: ${success}/${targets.length}`
        : `⚠️ *Forward result*\n📤 Success: ${success}/${targets.length}\n❌ Failed: ${failures.length}` +
          (failures[0]?.error ? `\n_Error: ${String(failures[0].error).slice(0, 160)}_` : '');
      if (dropped > 0) result += `\n_Note: ${dropped} target(s) skipped (max 20)._`;
      if (invalid.length > 0) result += `\n_Ignored: ${invalid.slice(0, 3).join(', ')}${invalid.length > 3 ? '…' : ''}_`;
      return reply(result);
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ Forward failed: ' + String(error?.message || error).slice(0, 200));
    }
  }
};
