// AntiVV — AUTOMATIC view-once capture for v1 (Dnuz 0.2.3).
//
// When a view-once message arrives (any chat the bot can read), download
// the media and forward it to the bot session's own connected-number
// inbox — the SAME destination as manual .vv. Nothing is ever forwarded
// to any other chat. Owner-only toggle, DEFAULT ON.
//   .antivv on | off | status
//
// Modelled on v2's plugins/antivv.js but REBUILT for Dnuz 0.2.3 —
// Dnuz has NO getViewOnce / downloadViewOnce socket methods (those were
// previous-engine-only). What Dnuz HAS is sock.decryptViewOnce plus a
// sock.viewOnceCache the library fills on messages.upsert. This plugin
// keeps V1's own direct-download chain anyway: it reuses the manual .vv
// recovery chain from plugins/vv.js (downloadMediaMessage with a
// re-upload request, then plain downloadMediaMessage, then the raw
// downloadContentFromMessage stream) — the chain that recovered a photo
// live in Dec 2026, whose primitives all exist on Dnuz. If it ever
// fails live, the fallback is sock.decryptViewOnce (the V2 pattern).
//
// CAPTURE IS FULLY SILENT: no react, no text, nothing sent to any chat
// except the recovered media to the inbox. A failure logs to the console
// only. (The .antivv command itself replies like other toggle commands —
// on/off/status — so the owner can see the state.)
//
// Dec 18 v2 AntiVV fixes, adapted to the Dnuz path:
//   (a) Ephemeral-wrapped view-once: the shared unwrapMessage() follows
//       ephemeral / document-with-caption / viewOnce wrappers down to the
//       bare media node, which is exactly what Dnuz's
//       downloadMediaMessage expects (same as manual .vv), so no special
//       unwrapToViewOnce step is needed here.
//   (b) Retry once: if the first download attempt fails (transient /
//       re-upload race), wait ~1500ms and retry the chain once before
//       giving up silently.
//   (c) A view-once that arrived with no media key (WhatsApp withheld
//       the content for this device class) is skipped immediately —
//       retrying a missing key is pointless — with a rate-limited log
//       line so the run log shows WHY nothing was captured.
//   (d) Concurrency is capped at 2 simultaneous downloads so a flood of
//       view-once messages cannot stall the bot; extras are skipped.
//
// WIRING: index.js calls registerAntiVVHook(sock) once per socket in the
// connection 'open' handler (next to the alwaysoffline hook). `.antivv on`
// also registers it on the current socket as a safety net, exactly like
// alwaysoffline. The hook registers its own messages.upsert listener and
// never blocks the dispatcher: downloads run in the background.
import mongoose from 'mongoose';
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { downloadContentFromMessage, downloadMediaMessage } from '@dnuzi/baileys';
import { unwrapMessage, containsViewOnce } from '../lib/unwrap.js';

const logger = pino({ level: 'silent' });

const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_DOWNLOADS = 2;
const RETRY_DELAY_MS = 1500;
const SETTINGS_FILE = path.resolve('data/antivv.json');
const Setting = mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed,
}, { collection: 'settings', autoIndex: true }));

// Test seam (mirrors lib/owners.js): the mock test injects an in-memory
// fake Setting model; null restores the real one.
let SettingModelOverride = null;
export function setSettingModel(model) { SettingModelOverride = model; }
const getSetting = () => SettingModelOverride || Setting;

let enabledCache = { value: true, checkedAt: 0 };
const hookedSockets = new WeakSet();
let activeDownloads = 0;
let lastNoKeyLog = 0;
let lastBusyLog = 0;
let lastEnvelopeLog = 0;

const clean = (value, max = 300) => String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);

const num = (v) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v) || 0);

function jidNumber(jid) {
    return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function senderOf(message, sock) {
    const key = message.key || {};
    if (key.fromMe) return sock.user?.phoneNumber || sock.user?.id || '';
    if (key.remoteJid?.endsWith('@g.us')) {
        return key.participantAlt || key.participant || message.participantPn || message.participant || '';
    }
    return key.remoteJidAlt || key.remoteJid || '';
}

// ---- settings (same pattern as plugins/antidelete.js) ----
async function readEnabled(force = false) {
    if (!force && Date.now() - enabledCache.checkedAt < 10000) return enabledCache.value;
    try {
        if (mongoose.connection.readyState === 1) {
            // A hung settings query must never block capture: if the DB
            // does not answer within 3s, fall through to the default (ON).
            const row = await Promise.race([
                getSetting().findOne({ key: 'antivv:enabled' }),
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
        console.log('[ANTIVV] Settings read failed:', error?.message || error);
    }
    enabledCache = { value: true, checkedAt: Date.now() };
    return true;
}

async function writeEnabled(value) {
    if (mongoose.connection.readyState === 1) {
        await getSetting().findOneAndUpdate(
            { key: 'antivv:enabled' },
            { $set: { value: !!value } },
            { upsert: true, new: true },
        );
    } else {
        fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ enabled: !!value }, null, 2));
    }
    enabledCache = { value: !!value, checkedAt: Date.now() };
}

// ---- media finding (same shapes as plugins/vv.js) ----
const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'];

function findMedia(message) {
    const inner = unwrapMessage(message);
    const type = MEDIA_TYPES.find(key => inner?.[key]);
    if (!type) return null;
    return { inner, type, kind: type.replace('Message', ''), content: inner[type] };
}

// Same detection as manual .vv (plugins/vv.js isViewOnceSource): the
// viewOnceMessage wrapper OR the viewOnce flag on the inner media node.
// A live view-once can arrive in either form, and the hook must not
// silently miss the flag-only form.
function isViewOnceSource(message) {
    if (containsViewOnce(message)) return true;
    const inner = unwrapMessage(message);
    return !!inner?.imageMessage?.viewOnce || !!inner?.videoMessage?.viewOnce || !!inner?.audioMessage?.viewOnce;
}

function hasUsableMediaKey(content) {
    const key = content?.mediaKey;
    if (!key) return false;
    if (typeof key === 'string') return key.length > 0;
    return typeof key.length === 'number' ? key.length > 0 : true;
}

// ---- download chain (the manual .vv chain from plugins/vv.js) ----
async function streamBuffer(content, kind, maxBytes) {
    const stream = await downloadContentFromMessage(content, kind);
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > maxBytes) throw new Error(`Media exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
        chunks.push(Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) throw new Error('Downloaded media is empty.');
    return buffer;
}

// One download attempt for a single live view-once message. Tries, in
// order: downloadMediaMessage with a re-upload request, plain
// downloadMediaMessage, then the raw content stream. Returns the media
// plus buffer, or throws.
async function downloadAttempt(sock, message, media) {
    const msg = { key: message.key, message: unwrapMessage(message.message) };
    if (num(media.content.fileLength) > MAX_MEDIA_BYTES) {
        throw new Error(`Media too big (max ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)} MB).`);
    }
    let buffer = null;
    let lastError = null;
    try {
        buffer = await downloadMediaMessage(msg, 'buffer', {}, {
            logger,
            reuploadRequest: m => sock.updateMediaMessage(m),
        });
    } catch (error) { lastError = error; }
    if (!buffer?.length) {
        try {
            buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger });
        } catch (error) { lastError = error; }
    }
    if (!buffer?.length) {
        try {
            buffer = await streamBuffer(media.content, media.kind, MAX_MEDIA_BYTES);
        } catch (error) { lastError = error; }
    }
    if (!buffer?.length) throw lastError || new Error('Media download failed.');
    return { ...media, buffer: Buffer.from(buffer) };
}

// Test seam: the mock test replaces the download attempt with a fake.
// Null restores the real Dnuz chain.
let downloaderOverride = null;
export function __setDownloader(fn) { downloaderOverride = fn; }
const attemptDownload = (sock, message, media) =>
    (downloaderOverride || downloadAttempt)(sock, message, media);

// Retry once after a short wait: the first attempt can fail on a
// transient / re-upload race. A missing media key is filtered out by the
// caller before this runs, so a retry here is never pointless.
async function downloadWithRetry(sock, message, media) {
    try {
        return await attemptDownload(sock, message, media);
    } catch (firstError) {
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
        return attemptDownload(sock, message, media);
    }
}

// ---- inbox delivery (same shapes as plugins/vv.js) ----
// Resolve this session's own connected-number inbox JID (per session).
// Robust version of the plugins/vv.js helper: each candidate is tried in
// turn, and a bare number (no '@') is turned into a JID instead of
// returning '' — vv.js returns '' when sock.user.phoneNumber is a bare
// number, which would drop the capture. Never returns an owner JID.
function botInboxJid(sock) {
    for (const value of [sock.user?.phoneNumber, sock.user?.id, sock.user?.jid]) {
        const raw = String(value || '').replace(/:[0-9]+(?=@)/, '');
        if (raw.endsWith('@s.whatsapp.net')) return raw;
        const number = jidNumber(raw);
        if (number.length >= 7) return number + '@s.whatsapp.net';
    }
    return '';
}

function buildPayload(found, buffer, caption) {
    const content = found.content;
    switch (found.type) {
        case 'imageMessage':
            return { image: buffer, caption };
        case 'videoMessage':
            return { video: buffer, caption, mimetype: content.mimetype || 'video/mp4', gifPlayback: !!content.gifPlayback };
        case 'audioMessage':
            return { audio: buffer, mimetype: content.mimetype || 'audio/ogg; codecs=opus', ptt: !!content.ptt };
        default:
            return { document: buffer, mimetype: content.mimetype || 'application/octet-stream', fileName: content.fileName || 'media-file', caption };
    }
}

function formatColomboTime(date) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Colombo', day: '2-digit', month: 'short', year: 'numeric',
        hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(date);
    const get = (type) => parts.find(p => p.type === type)?.value || '';
    return `${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()} · ${get('day')} ${get('month')} ${get('year')}`;
}

function typeLabel(type) {
    switch (type) {
        case 'imageMessage': return 'Photo';
        case 'videoMessage': return 'Video';
        case 'audioMessage': return 'Voice Note';
        case 'documentMessage': return 'Document';
        default: return 'Media';
    }
}

function messageTime(m, fallback = new Date()) {
    const ts = num(m?.messageTimestamp);
    return ts > 0 ? new Date(ts * 1000) : fallback;
}

async function chatLabel(sock, remoteJid) {
    if (!String(remoteJid || '').endsWith('@g.us')) return 'Private Chat';
    try {
        const subject = (await sock.groupMetadata(remoteJid))?.subject;
        if (subject) return 'Group: ' + subject;
    } catch {}
    return 'Group: ' + String(remoteJid).split('@')[0];
}

// LID -> phone number, same Signal-store lookup index.js uses for owner
// matching. Returns digits only, or '' when the LID cannot be resolved —
// callers must then OMIT the number entirely and never print the raw LID
// as a phone number.
const PN_CACHE = new Map();
async function resolvePn(sock, jid) {
    const raw = String(jid || '');
    if (!raw) return '';
    if (!raw.endsWith('@lid')) return jidNumber(raw);
    if (PN_CACHE.has(raw)) return PN_CACHE.get(raw);
    let num = '';
    try {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(raw);
        const pnStr = String(pn || '');
        if (pnStr && !pnStr.endsWith('@lid') && pnStr.split('@')[0] !== raw.split('@')[0]) {
            num = pnStr.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        }
    } catch {}
    if (PN_CACHE.size > 5000) PN_CACHE.clear();
    PN_CACHE.set(raw, num);
    return num;
}

function buildRecoveredCaption({ senderName, senderNumber, chat, time, type, originalCaption }) {
    const lines = [
        '👁️ *ANTI VIEW-ONCE — MEDIA CAPTURED*',
        '',
        `👤 *From:* \`${senderName || 'Unknown'}\``,
    ];
    if (senderNumber) lines.push(`📱 *Number:* \`+${senderNumber}\``);
    lines.push(
        `💬 *Chat:* \`${chat}\``,
        `🕒 *Time:* \`${formatColomboTime(time)}\``,
        `📝 *Type:* \`${type}\``,
    );
    if (originalCaption) lines.push('', `📝 *Caption:* ${originalCaption}`);
    lines.push('', '© Powered By Zero MD', '▰▱ 𝗭𝗘𝗥𝗢 𝗠𝗗 ▰▱');
    return lines.join('\n');
}

// Deliver the recovered media ONLY to the bot's own connected-number
// inbox. Returns true on success, false otherwise (logged only — the
// invoking chat is never told anything).
async function forwardToInbox(sock, message, found) {
    const inbox = botInboxJid(sock);
    if (!inbox) {
        console.log('[ANTIVV] bot-inbox send failed: bot connected-number JID is unknown');
        return false;
    }
    const remoteJid = message.key?.remoteJid || '';
    const senderRaw = senderOf(message, sock);
    const [senderNumber, chat] = await Promise.all([
        resolvePn(sock, senderRaw),
        chatLabel(sock, remoteJid),
    ]);
    const caption = buildRecoveredCaption({
        senderName: message.pushName || 'Unknown',
        senderNumber,
        chat,
        time: messageTime(message),
        type: typeLabel(found.type),
        originalCaption: found.content.caption || '',
    });
    try {
        await sock.sendMessage(inbox, buildPayload(found, found.buffer, caption));
        return true;
    } catch (error) {
        console.log('[ANTIVV] bot-inbox send failed:', error?.message || error);
        return false;
    }
}

// Automatic capture entry point — call for every incoming message (or
// wire registerAntiVVHook once per socket). Returns true when a
// view-once message was captured and forwarded. Fully silent: nothing is
// ever sent to any chat except the recovered media to the inbox.
export async function captureViewOnce(sock, message) {
    if (!message?.message || message.key?.remoteJid === 'status@broadcast') return false;
    if (!await readEnabled()) return false;
    if (!isViewOnceSource(message.message)) return false;
    const media = findMedia(message.message);
    if (!media) {
        console.log('[ANTIVV] View-once seen but no image/video/audio/document node found, id:', message.key?.id || '');
        return false;
    }
    // No media key and no download path: WhatsApp withheld the content
    // for this device class. Retrying cannot help — skip silently
    // (rate-limited log so the run log shows WHY nothing was captured).
    if (!hasUsableMediaKey(media.content) && !media.content?.url && !media.content?.directPath) {
        const now = Date.now();
        if (now - lastNoKeyLog > 60000) {
            lastNoKeyLog = now;
            console.log('[ANTIVV] View-once arrived but the server sent no media key (media withheld for this device class).');
        }
        return false;
    }
    if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
        const now = Date.now();
        if (now - lastBusyLog > 60000) {
            lastBusyLog = now;
            console.log('[ANTIVV] Download slots busy, skipping view-once capture, id:', message.key?.id || '');
        }
        return false;
    }
    console.log('[ANTIVV] View-once seen, id:', message.key?.id || '', 'type:', media.type, 'chat:', message.key?.remoteJid || '');
    activeDownloads++;
    try {
        const found = await downloadWithRetry(sock, message, media);
        const sent = await forwardToInbox(sock, message, found);
        if (sent) console.log('[ANTIVV] View-once captured from ' + jidNumber(senderOf(message, sock)));
        return sent;
    } catch (error) {
        // Empty-media-key errors are the withheld-content case surfacing
        // late — rate-limited log, never a message to any chat.
        if (/empty media key|derive/i.test(error?.message || '')) {
            const now = Date.now();
            if (now - lastNoKeyLog > 60000) {
                lastNoKeyLog = now;
                console.log('[ANTIVV] View-once arrived but the server sent no media key (media withheld for this device class).');
            }
        } else {
            console.log('[ANTIVV] Capture failed:', error?.message || error);
        }
        return false;
    } finally {
        activeDownloads--;
    }
}

export function registerAntiVVHook(sock) {
    if (!sock || hookedSockets.has(sock)) return;
    hookedSockets.add(sock);
    // Dnuz has no getViewOnce / downloadViewOnce methods — captures
    // use the direct download chain (same as manual .vv).
    // sock.decryptViewOnce exists but V1 keeps its own chain (see header).
    console.log('[ANTIVV] Hook registered (Dnuz direct-download path)');
    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages || []) {
            // A view-once WhatsApp withholds from this device arrives
            // as an empty envelope (key.isViewOnce, no message field) —
            // there is nothing to capture. Log it (rate-limited) so a
            // silent miss is visible in the run log instead of invisible.
            if (!m?.message && m?.key?.isViewOnce) {
                const now = Date.now();
                if (now - lastEnvelopeLog > 60000) {
                    lastEnvelopeLog = now;
                    console.log('[ANTIVV] View-once arrived with no content (withheld by WhatsApp for this device/session) — nothing to capture.');
                }
                continue;
            }
            if (!m?.message || m.key?.fromMe) continue;
            void captureViewOnce(sock, m);
        }
    });
}

export default {
    name: 'antivv',
    aliases: ['antiviewonce', 'avv'],
    desc: 'Automatic view-once capture to your inbox (.antivv on|off|status)',
    category: 'owner',
    ownerOnly: true,
    // No dispatcher sticker react on this toggle command — the text
    // reply below is the only response. (The automatic capture path
    // itself is fully silent: no react, no text, ever.)
    noStickerReaction: true,

    async run({ sock, args = [], reply, prefix }) {
        const action = String(args[0] || 'status').toLowerCase();
        if (action === 'on') {
            // Register the hook on the current socket as a safety net —
            // index.js also registers it on connect.
            registerAntiVVHook(sock);
            await writeEnabled(true);
            return reply('👁️ *AntiVV enabled*\nView-once photos, videos and voice notes will now be captured automatically and forwarded to this connected account only. Manual ' + prefix + 'vv still works.');
        }
        if (action === 'off') {
            await writeEnabled(false);
            return reply('🔕 *AntiVV disabled.*');
        }
        if (action === 'status') {
            const enabled = await readEnabled(true);
            const hooked = hookedSockets.has(sock);
            return reply('👁️ *AntiVV:* ' + (enabled ? 'ON ✅' : 'OFF ❌') +
                '\n🪝 Hook: ' + (hooked ? 'registered ✅' : 'NOT registered ❌') +
                '\n📥 Destination: this connected account only\n🎞️ Media limit: 64 MB per item\n\nUsage: ' + prefix + 'antivv on|off');
        }
        return reply('Usage: ' + prefix + 'antivv on|off|status');
    },
};
