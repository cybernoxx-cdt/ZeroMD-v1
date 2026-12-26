// Anti-delete archive inspired by the user's SHAVIYA-XMD implementation.
// Caches ordinary incoming messages and their media locally before a revoke event.
// View-once content is deliberately excluded.
import mongoose from 'mongoose';
import { downloadContentFromMessage } from '@dnuzi/baileys';
import fs from 'node:fs';
import path from 'node:path';

const CACHE_TTL = 2 * 60 * 60 * 1000;
const MAX_MESSAGES = 1200;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_MEDIA_BYTES = 160 * 1024 * 1024;
const cache = new Map();
let totalMediaBytes = 0;
let enabledCache = { value: true, checkedAt: 0 };
const SETTINGS_FILE = path.resolve('data/antidelete.json');
const Setting = mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
  key: { type: String, unique: true },
  value: mongoose.Schema.Types.Mixed,
}, { collection: 'settings', autoIndex: true }));

// Stylized display names (mathematical-alphanumeric / fullwidth / spaced
// single letters, e.g. "D A ∠ Z") render as broken glyphs in the card.
// Normalize to the plain name: NFKC folds the fancy alphabets and
// fullwidth to ASCII, a small lookalike map covers glyphs NFKC leaves
// behind, and spaced single letters are joined ("D A N Z" -> "DANZ").
// Tradeoff: a genuine initials-style name ("A B") is joined too.
const NAME_LOOKALIKES = { '∠': 'N', '∪': 'U', '∩': 'N', '∀': 'A', 'Ǝ': 'E', '⊥': 'T', 'ʌ': 'V', 'ʍ': 'W', 'ʎ': 'Y', 'ᴚ': 'R' };
function plainName(value) {
  let name = String(value ?? '').normalize('NFKC')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .split('').map(ch => NAME_LOOKALIKES[ch] || ch).join('')
    .replace(/\s+/g, ' ').trim();
  const parts = name.split(' ');
  if (parts.length > 1 && parts.every(p => [...p].length === 1)) name = parts.join('');
  return name;
}

// Original send time (seconds since epoch in messageTimestamp) for the
// "Received" line. History-sync messages were sent before the bot
// started, so the cache/arrival time would be wrong for them.
function messageTimestampMs(message) {
  const ts = Number(message?.messageTimestamp || 0);
  return Number.isFinite(ts) && ts > 0 ? ts * 1000 : 0;
}

const clean = (value, max = 300) => String(value ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

// Wrap a value in `code` — a stray backtick inside a name is swapped for
// a quote so it can never break the formatting. Labels are padded with
// U+3164 fillers (not spaces) so the colons line up and the *bold*
// markers still parse on WhatsApp.
const code = value => '`' + String(value ?? '').replace(/[`]/g, "'") + '`';

// Preserve the sender's original paragraph layout in captions.
const cleanCaption = (value, max = 1000) => String(value ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  .split('\n')
  .map(line => line.replace(/[\t ]+/g, ' ').trim())
  .join('\n')
  .trim()
  .slice(0, max);

// Deleted text rides in a `>` quote block, directly under its label.
// The old ``` fence rendered with a big empty gap before the text on the
// user's client (batch 59).
function quoteBlock(body) {
  return String(body ?? '').replace(/\r\n?/g, '\n').trim().split('\n')
    .map(line => line.trim() ? '> ' + line : '>').join('\n');
}

function unwrap(message) {
  let current = message || {};
  for (let i = 0; i < 8; i++) {
    const next = current.ephemeralMessage?.message ||
      current.documentWithCaptionMessage?.message ||
      current.deviceSentMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}

function hasViewOnce(message, depth = 0) {
  if (!message || typeof message !== 'object' || depth > 8) return false;
  if (message.viewOnceMessage || message.viewOnceMessageV2 ||
      message.viewOnceMessageV2Extension) return true;
  return Object.values(message).some(value =>
    value && typeof value === 'object' && hasViewOnce(value, depth + 1));
}

function mediaOf(content) {
  for (const type of ['image', 'video', 'audio', 'sticker', 'document']) {
    const node = content?.[type + 'Message'];
    if (node) return { type, node };
  }
  return null;
}

function jidNumber(jid) {
  return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function senderOf(message, sock) {
  const key = message.key || {};
  if (key.fromMe) return sock.user?.phoneNumber || sock.user?.id || '';
  if (key.remoteJid?.endsWith('@g.us')) {
    return key.participantAlt || key.participant || message.participantPn ||
      message.participant || '';
  }
  return key.remoteJidAlt || key.remoteJid || '';
}

async function readEnabled(force = false) {
  if (!force && Date.now() - enabledCache.checkedAt < 10000) return enabledCache.value;
  try {
    if (mongoose.connection.readyState === 1) {
      // A hung settings query must never block message caching: if the
      // DB does not answer within 3s, fall through to the default (ON).
      const row = await Promise.race([
        Setting.findOne({ key: 'antidelete:enabled' }).lean(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Settings query timed out')), 3000)),
      ]);
      enabledCache = { value: row ? row.value !== false : true, checkedAt: Date.now() };
      return enabledCache.value;
    }
    if (fs.existsSync(SETTINGS_FILE)) {
      const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
      enabledCache = { value: data.enabled !== false, checkedAt: Date.now() };
      return enabledCache.value;
    }
  } catch (error) {
    console.log('[ANTIDELETE] Settings read failed:', error?.message || error);
  }
  enabledCache = { value: true, checkedAt: Date.now() };
  return true;
}

async function writeEnabled(value) {
  if (mongoose.connection.readyState === 1) {
    await Setting.findOneAndUpdate(
      { key: 'antidelete:enabled' },
      { $set: { value: !!value } },
      { upsert: true, new: true }
    );
  } else {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ enabled: !!value }, null, 2));
  }
  enabledCache = { value: !!value, checkedAt: Date.now() };
}

function removeEntry(id) {
  const old = cache.get(id);
  if (old?.media?.length) totalMediaBytes = Math.max(0, totalMediaBytes - old.media.length);
  cache.delete(id);
}

function trimCache() {
  const cutoff = Date.now() - CACHE_TTL;
  for (const [id, item] of cache) {
    if (item.timestamp < cutoff) removeEntry(id);
  }
  while (cache.size > MAX_MESSAGES || totalMediaBytes > MAX_TOTAL_MEDIA_BYTES) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    removeEntry(oldest);
  }
}

let lastAntideleteWarnAt = 0;
// Revoke IDs already handled via messages.upsert. The same revoke also
// arrives via messages.update — without this set, the update path would
// log a second "Revoke seen via update ... MISS" + "Revoke for uncached
// message" for a delete that was already recovered (the upsert path
// removes the cache entry right after recovery, so the update path
// always sees a MISS). A revoke is logged at most once: via upsert when
// it arrives there, via update only when upsert never saw it.
const handledRevokes = new Set();
function markRevokeHandled(id) {
    if (!id) return;
    handledRevokes.add(id);
    if (handledRevokes.size > 1000) handledRevokes.delete(handledRevokes.values().next().value);
}
// A stalled CDN download must never hang a recovery forever: if the
// media stream stalls, the whole sendDeleted hangs on `await
// item.mediaPromise` and NOTHING is sent — not even the text card.
// That is the most likely cause of images/audio never arriving.
const MEDIA_TIMEOUT_MS = 15000;
const withTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms)),
]);
async function downloadMedia(node, type) {
  // Media without a media key can never decrypt (deleted/stale or a
  // protocol-only message): skip silently instead of logging bad-decrypt.
  if (!node?.mediaKey || (typeof node.mediaKey === 'string' && !node.mediaKey.length)) {
    throw Object.assign(new Error('No media key'), { silent: true });
  }
  if (!node?.url && !node?.directPath) throw new Error('No media download path');
  const stream = await withTimeout(downloadContentFromMessage(node, type), MEDIA_TIMEOUT_MS, 'Media download');
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const part = Buffer.from(chunk);
    size += part.length;
    if (size > MAX_MEDIA_BYTES) throw new Error('Media exceeds the 64 MB anti-delete cache limit');
    chunks.push(part);
  }
  if (!size) throw new Error('Empty media stream');
  return Buffer.concat(chunks, size);
}

async function cacheMessage(sock, message) {
  if (!message?.key?.id || !message.message || message.key.remoteJid === 'status@broadcast') return;
  if (!await readEnabled()) return;
  if (hasViewOnce(message.message)) return;

  const content = unwrap(message.message);
  if (!content) return;
  // A REVOKE protocolMessage also arrives via messages.upsert. Handle it
  // here as a delete, so antidelete works even when the library's
  // messages.update event does not fire for the revoke (seen in groups).
  if (content.protocolMessage) {
    const proto = content.protocolMessage;
    const isRevoke = proto?.type === 0 || proto?.type === 'REVOKE';
    if (isRevoke && proto?.key?.id) {
      const hit = cache.has(proto.key.id);
      console.log('[ANTIDELETE] Revoke seen via upsert, id:', proto.key.id, 'chat:', message.key.remoteJid, 'cache:', hit ? 'HIT' : 'MISS');
      markRevokeHandled(proto.key.id);
      await sendDeleted(sock, {
        key: { ...message.key, id: proto.key.id },
        update: { message: null, messageStubType: 1, key: message.key },
      });
      removeEntry(proto.key.id);
    }
    // A protocolMessage that is NOT a revoke (peer-data sync type 17,
    // message-edit type 14, history/app-state sync, ...) is normal
    // WhatsApp housekeeping — ignore it silently. It used to be logged
    // and flooded the run log with hundreds of lines; the revoke
    // HIT/MISS logs above are the only antidelete diagnostics now.
    return;
  }
  if (content.senderKeyDistributionMessage) return;
  const keys = Object.keys(content);
  if (keys.length === 1 && keys[0] === 'messageContextInfo') return;

  const id = message.key.id;
  const senderJid = senderOf(message, sock);
  const media = mediaOf(content);
  const record = {
    id,
    chat: message.key.remoteJid || '',
    isGroup: String(message.key.remoteJid || '').endsWith('@g.us'),
    senderJid,
    senderNumber: jidNumber(senderJid),
    pushName: plainName(clean(message.pushName || jidNumber(senderJid) || 'Unknown', 80)),
    fromMe: message.key.fromMe === true,
    content,
    media: null,
    mediaError: '',
    timestamp: Date.now(),
    // Original send time, for the "Received" line. History-sync messages
    // were sent before the bot started, so the arrival time would be wrong.
    sentAt: messageTimestampMs(message),
  };
  removeEntry(id);
  cache.set(id, record);

  if (media) {
    record.mediaPromise = downloadMedia(media.node, media.type).then(buffer => {
      if (!cache.has(id)) return;
      while (totalMediaBytes + buffer.length > MAX_TOTAL_MEDIA_BYTES && cache.size > 1) {
        const oldest = cache.keys().next().value;
        if (oldest === id) break;
        removeEntry(oldest);
      }
      if (totalMediaBytes + buffer.length <= MAX_TOTAL_MEDIA_BYTES) {
        record.media = buffer;
        totalMediaBytes += buffer.length;
      } else {
        record.mediaError = 'Cache memory limit reached';
      }
    }).catch(error => {
      record.mediaError = clean(error?.message || 'Media download failed', 160);
      if (!error?.silent && Date.now() - lastAntideleteWarnAt > 300000) {
        lastAntideleteWarnAt = Date.now();
        console.log('[ANTIDELETE] Media cache failed:', record.mediaError);
      }
    });
  }
  trimCache();
}

// Batch 59 — pre-start messages. The server delivers the recent
// history window in one `messaging-history.set` batch per (re)connect
// (only once RECENT sync is allowed in index.js — the bot previously had
// shouldSyncHistoryMessage: () => false, so nothing ever arrived).
// Cache those messages through the same path as live ones, newest first,
// capped so a huge sync cannot flood the buffer. Same guards apply
// (antidelete OFF, view-once, status, 2h retention, media caps).
// HONEST LIMIT: only messages the server includes in the RECENT sync
// window can be recovered. A message deleted before the bot ever saw it
// AND outside that window has no recoverable content anywhere.
const MAX_HISTORY_MESSAGES = 300;
async function cacheHistoryMessages(sock, messages) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  if (!await readEnabled()) return 0;
  const sorted = [...messages]
    .filter(m => m?.key?.id && m?.message)
    .sort((a, b) => Number(b.messageTimestamp || 0) - Number(a.messageTimestamp || 0))
    .slice(0, MAX_HISTORY_MESSAGES);
  let cached = 0;
  for (const m of sorted) {
    try { await cacheMessage(sock, m); cached++; } catch {}
  }
  console.log('[ANTIDELETE] History sync: cached ' + cached + ' of ' + messages.length + ' messages (RECENT window, newest first)');
  return cached;
}

function ownInbox(sock) {
  for (const value of [sock.user?.phoneNumber, sock.user?.id, sock.user?.jid]) {
    const raw = String(value || '').replace(/:\d+(?=@)/, '');
    if (raw.endsWith('@s.whatsapp.net')) return raw;
    const number = jidNumber(raw);
    if (number.length >= 7) return number + '@s.whatsapp.net';
  }
  return '';
}

async function buildInfo(sock, item, update) {
  let chatName = item.isGroup ? item.chat.split('@')[0] : 'Private chat';
  if (item.isGroup) {
    try { chatName = (await sock.groupMetadata(item.chat)).subject || chatName; } catch {}
  }
  const deleterRaw = update.key?.participantAlt || update.key?.participant ||
    (!item.isGroup ? update.key?.remoteJid : '');
  const deleterNumber = jidNumber(deleterRaw);
  // Batch 59: the labels were padded with filler runs to align the
  // colons ("Sender     :") — the user reads that as spaces in the
  // middle of the message. Compact labels now: one space after the
  // colon, no padding anywhere. Received keeps the full date+time.
  const time = new Date(item.sentAt || item.timestamp).toLocaleString('en-GB', {
    timeZone: 'Asia/Colombo', dateStyle: 'medium', timeStyle: 'medium'
  });
  return [
    '╭━━━〔 🛡️ *ANTI DELETE* 〕━━━╮',
    '👤 *Sender:* ' + code(item.pushName || 'Unknown'),
    '📱 *Number:* ' + code(item.senderNumber ? '+' + item.senderNumber : 'Unavailable'),
    item.isGroup ? '🗑️ *Deleted by:* ' + code(deleterNumber ? '+' + deleterNumber : 'Unknown') : '',
    (item.isGroup ? '👥 *Group:* ' : '💬 *Chat:* ') + code(clean(chatName, 120)),
    '🕒 *Received:* ' + code(time),
  ].filter(Boolean).join('\n');
}

async function sendDeleted(sock, update) {
  const proto = update.update?.message?.protocolMessage;
  const revoke = proto?.type === 0 || proto?.type === 'REVOKE' ||
    update.update?.message === null || update.update?.messageStubType === 1;
  if (!revoke) return;
  const id = proto?.key?.id || update.key?.id;
  if (!id) return;
  const item = cache.get(id);
  if (!item) {
    // The revoke arrived but the original message was never cached
    // (bot was down/restarting when it was sent, or caching skipped
    // it). Log it so a cache miss is visible in the run logs instead
    // of the delete silently vanishing.
    console.log('[ANTIDELETE] Revoke for uncached message, id:', id, 'chat:', update.key?.remoteJid || '');
    return;
  }
  if (item.fromMe) return;
  // Remove first so a second event for the same revoke (upsert + update)
  // cannot send the recovered message twice.
  removeEntry(id);

  const inbox = ownInbox(sock);
  if (!inbox) return;
  // Never block the recovery on a stalled media download: if the media
  // is not ready within 10s, send the text card with the "media could
  // not be cached" note instead of hanging forever.
  if (item.mediaPromise) {
    try { await withTimeout(item.mediaPromise, 10000, 'Media cache wait'); }
    catch (error) { if (!item.mediaError) item.mediaError = clean(error?.message || 'Media download timed out', 160); }
  }
  const info = await buildInfo(sock, item, update);
  const content = item.content;
  const media = mediaOf(content);
  const sendText = text => sock.sendMessage(inbox, { text: info + '\n\n' + text });

  if (content.conversation || content.extendedTextMessage) {
    const body = content.conversation || content.extendedTextMessage?.text || '(empty text)';
    await sendText('💬 *Deleted text:*\n' + quoteBlock(body));
  } else if (media && item.media) {
    const caption = cleanCaption(media.node.caption || '', 1000);
    const textCaption = info + '\n\n' + (caption ? '📝 *Caption:*\n' + caption : '');
    const common = { mimetype: media.node.mimetype || undefined };
    if (media.type === 'image') await sock.sendMessage(inbox, { image: item.media, caption: textCaption });
    else if (media.type === 'video') await sock.sendMessage(inbox, { video: item.media, caption: textCaption, mimetype: media.node.mimetype || 'video/mp4', gifPlayback: !!media.node.gifPlayback });
    else if (media.type === 'audio') await sock.sendMessage(inbox, { audio: item.media, mimetype: media.node.mimetype || 'audio/ogg; codecs=opus', ptt: !!media.node.ptt });
    else if (media.type === 'sticker') await sock.sendMessage(inbox, { sticker: item.media });
    else await sock.sendMessage(inbox, {
      document: item.media,
      mimetype: media.node.mimetype || 'application/octet-stream',
      fileName: clean(media.node.fileName || 'deleted-file', 120),
      caption: textCaption,
    });
    if (media.type === 'audio' || media.type === 'sticker') await sendText('📎 *' + (media.type === 'audio' ? 'Deleted audio / voice note' : 'Deleted sticker') + '*' + (caption ? '\n\n📝 *Caption:*\n' + caption : ''));
  } else if (media) {
    const caption = cleanCaption(media.node.caption || '', 1000);
    await sendText('⚠️ *' + media.type.toUpperCase() + ' deleted — media could not be cached.*\n' +
      (caption ? '📝 *Caption:*\n' + caption + '\n' : '') +
      '*Reason:* ' + code(item.mediaError || 'Media data unavailable.'));
  } else if (content.contactMessage) {
    await sendText('👤 *Deleted contact:* ' + code(clean(content.contactMessage.displayName || 'Unknown', 160)));
  } else if (content.contactsArrayMessage) {
    const contacts = content.contactsArrayMessage.contacts || [];
    await sendText('👥 *Deleted contacts:*\n' + contacts.map(c => '• ' + code(clean(c.displayName || c.vcard || 'Contact', 100))).join('\n'));
  } else if (content.locationMessage || content.liveLocationMessage) {
    const loc = content.locationMessage || content.liveLocationMessage;
    await sendText('📍 *Deleted location:*\n' + code(loc.degreesLatitude + ', ' + loc.degreesLongitude) +
      '\nhttps://maps.google.com/?q=' + loc.degreesLatitude + ',' + loc.degreesLongitude);
  } else if (content.pollCreationMessage || content.pollCreationMessageV3) {
    const poll = content.pollCreationMessage || content.pollCreationMessageV3;
    await sendText('📊 *Deleted poll:*\n' + clean(poll.name || 'Poll', 500));
  } else {
    await sendText('📦 *Deleted message type:* ' + code(clean(Object.keys(content)[0] || 'unknown', 100)));
  }
}

const cleanupTimer = setInterval(trimCache, 15 * 60 * 1000);
cleanupTimer.unref?.();

export default {
  name: 'antidelete',
  aliases: ['antidel'],
  desc: 'Cache incoming messages and report deleted messages to the connected account',
  category: 'owner',
  ownerOnly: true,

  async run({ args, reply, prefix, isOwner }) {
    if (!isOwner) return reply('❌ Owner only command.');
    const action = String(args[0] || 'status').toLowerCase();
    if (action === 'on') {
      await writeEnabled(true);
      return reply('🛡️ *Anti-delete enabled*\nNew incoming text and supported media will be cached and sent to this connected account if deleted. View-once media is excluded.');
    }
    if (action === 'off') {
      await writeEnabled(false);
      return reply('🔕 *Anti-delete disabled.*');
    }
    if (action === 'status') {
      const enabled = await readEnabled(true);
      return reply('🛡️ *Anti-delete:* ' + (enabled ? 'ON ✅' : 'OFF ❌') +
        '\n📦 Cache: internal message buffer (same approach as SHAVIYA-XMD)\n⏱️ Retention: up to 2 hours\n🎞️ Media cache: up to 64 MB per item / 160 MB total\n\nUsage: ' + prefix + 'antidelete on|off');
    }
    return reply('Usage: ' + prefix + 'antidelete on|off|status');
  },

  async cacheMessage(sock, message) {
    try { await cacheMessage(sock, message); }
    catch (error) { console.log('[ANTIDELETE] Cache error:', error?.message || error); }
  },

  async cacheHistoryMessages(sock, messages) {
    try { return await cacheHistoryMessages(sock, messages); }
    catch (error) { console.log('[ANTIDELETE] History cache error:', error?.message || error); return 0; }
  },

  async onDelete(sock, updates) {
    if (!await readEnabled()) return;
    for (const update of updates || []) {
      const id = update.update?.message?.protocolMessage?.key?.id || update.key?.id;
      const isRevoke = update.update?.message === null || update.update?.messageStubType === 1 ||
        update.update?.message?.protocolMessage?.type === 0 || update.update?.message?.protocolMessage?.type === 'REVOKE';
      // Already handled via messages.upsert (which also logs it) — skip
      // silently so one delete is never logged or recovered twice.
      if (isRevoke && id && handledRevokes.has(id)) continue;
      if (isRevoke && id) {
        console.log('[ANTIDELETE] Revoke seen via update, id:', id, 'cache:', cache.has(id) ? 'HIT' : 'MISS');
        markRevokeHandled(id);
      }
      try {
        await sendDeleted(sock, update);
        if (id) removeEntry(id);
      } catch (error) {
        console.log('[ANTIDELETE] Restore error:', error?.message || error);
      }
    }
  },
};
