// .vv — view-once recovery (bot-inbox only, no auto-forward).
//
// Reply to a view-once photo, video or voice note with .vv (or reply with
// exactly one of 🤣 🤨 🙂 😍 😶) and the bot re-sends it as normal media
// ONLY to the BOT'S OWN CONNECTED-NUMBER INBOX (sock.user.id — the
// account the bot is connected with, per session). The invoking chat gets
// NOTHING back — no quoted reply, no text message. There is no automatic
// forwarding: nothing is sent anywhere when a view-once arrives, no copy
// goes to any owner DM, and there is no delete-for-me (the inbox copy
// stays by design). Automatic forwarding was fully removed Dec 2026 at
// the owner's request; the same-chat reply was then removed too, leaving
// the bot-inbox copy as the only destination.
//
// HOW VIEW-ONCE WORKS (Dec 2026, verified against Dnuz 0.2.3 source):
// A view-once message arrives wrapped in viewOnceMessage / viewOnceMessageV2 /
// viewOnceMessageV2Extension (possibly inside ephemeralMessage). The inner
// media node carries mediaKey + directPath + url, and it can be downloaded
// with downloadMediaMessage (re-upload request when the stored URL expired)
// — BUT ONLY IF the content actually arrived. Since WhatsApp's Nov 2026
// change, view-once content is NOT fanned out to web-class linked devices:
// the socket only gets an empty envelope (key.isViewOnce, no message field)
// and Dnuz ACKs/drops the view_once_unavailable_fanout
// (src/socket/messages-recv.js:1383). This bot connects as a web-class device,
// so withheld view-once media can never be recovered by code — the account
// must be re-paired as an Android device (Browsers.android) for WhatsApp to
// deliver it.
//
// This is the .vv2 recovery logic (confirmed working live Dec 2026:
// replying .vv2 to a view-once photo recovered it) merged into .vv. The
// old .vv is gone; there is no `vv2` command or alias anymore.
//
// NO REACTS on this path: the recovery flow never sends an emoji react or a
// sticker react — only the recovered media + caption. (index.js also skips
// its automatic sticker reaction for this plugin via noStickerReaction.)
//
// Message cache lives in index.js (MSG_CACHE) and is passed in as
// getCachedMessage — do not keep a second copy here. The cache matters:
// WhatsApp strips url/mediaKey/directPath from QUOTED copies, so .vv must
// download from the ORIGINAL message the bot received while online.
import { downloadContentFromMessage, downloadMediaMessage } from '@dnuzi/baileys';
import pino from 'pino';
import { unwrapMessage, containsViewOnce } from '../lib/unwrap.js';

const logger = pino({ level: 'silent' });

const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];
const MAX_VV_BYTES = 64 * 1024 * 1024;
const EMOJI_TRIGGERS = ['🤣', '🤨', '🙂', '😍', '😶'];

const WITHHELD_HINT = 'WhatsApp stopped sending view-once content to web-class linked devices in Nov 2026, so this bot never received the media (empty media key). To receive view-once media, re-pair the bot as an Android device (Browsers.android) and restart.';

const num = (v) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v) || 0);

function findMedia(message) {
    const inner = unwrapMessage(message);
    const type = MEDIA_TYPES.find(key => inner?.[key]);
    if (!type) return null;
    return { inner, type, kind: type.replace('Message', ''), content: inner[type] };
}

function hasUsableMediaKey(content) {
    const key = content?.mediaKey;
    if (!key) return false;
    if (typeof key === 'string') return key.length > 0;
    return typeof key.length === 'number' ? key.length > 0 : true;
}

function getContext(message) {
    const inner = unwrapMessage(message);
    return inner.extendedTextMessage?.contextInfo ||
        inner.imageMessage?.contextInfo ||
        inner.videoMessage?.contextInfo ||
        inner.audioMessage?.contextInfo ||
        inner.documentMessage?.contextInfo ||
        inner.stickerMessage?.contextInfo ||
        null;
}

function isViewOnceSource(message) {
    if (containsViewOnce(message)) return true;
    const inner = unwrapMessage(message);
    return !!inner?.imageMessage?.viewOnce || !!inner?.videoMessage?.viewOnce;
}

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

// Download the media of a view-once (or normal) message. Tries each source
// in order — the cached ORIGINAL first (quoted copies have their media key
// stripped), then the quoted copy. Per source: downloadMediaMessage with a
// re-upload request, then plain downloadMediaMessage, then the raw content
// stream. This is the .vv2 chain that recovered the photo live.
async function downloadFromSources(sock, sources, maxBytes) {
    const usable = sources.map(s => ({ ...s, media: findMedia(s.content) })).filter(s => s.media);
    if (!usable.length) throw new Error('No supported media found in that message.');
    const first = usable[0];
    if (num(first.media.content.fileLength) > maxBytes) {
        throw new Error(`Media too big (max ${Math.round(maxBytes / 1024 / 1024)} MB).`);
    }
    let lastError = null;
    for (const src of usable) {
        const msg = { key: src.key, message: src.content };
        let buffer = null;
        try {
            buffer = await downloadMediaMessage(msg, 'buffer', {}, {
                logger,
                reuploadRequest: message => sock.updateMediaMessage(message),
            });
        } catch (error) {
            lastError = error;
        }
        if (!buffer?.length) {
            try {
                buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger });
            } catch (error) {
                lastError = error;
            }
        }
        if (!buffer?.length) {
            try {
                buffer = await streamBuffer(src.media.content, src.media.kind, maxBytes);
            } catch (error) {
                lastError = error;
            }
        }
        if (buffer?.length) return { ...src.media, buffer: Buffer.from(buffer) };
    }
    const reason = lastError?.message || 'unknown error';
    if (/empty media key|derive/i.test(reason)) {
        throw new Error('Media download failed (empty media key). ' + WITHHELD_HINT);
    }
    throw new Error(`Media download failed: ${reason}. The original may have expired or already been opened — ask the sender to resend it, then reply with .vv.`);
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
        case 'stickerMessage':
            return { sticker: buffer };
        default:
            return { document: buffer, mimetype: content.mimetype || 'application/octet-stream', fileName: content.fileName || 'media-file', caption };
    }
}

function jidNumber(jid) {
    return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

async function chatLabel(sock, remoteJid) {
    if (!String(remoteJid || '').endsWith('@g.us')) return 'Private Chat';
    try {
        const subject = (await sock.groupMetadata(remoteJid))?.subject;
        if (subject) return 'Group: ' + subject;
    } catch {}
    return 'Group: ' + String(remoteJid).split('@')[0];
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
        case 'stickerMessage': return 'Sticker';
        default: return 'Media';
    }
}

function buildRecoveredCaption({ senderName, senderNumber, chat, time, type, originalCaption }) {
    const lines = [
        '┌ *👁️ VIEW-ONCE RECOVERED 👁️* ┐',
        '',
        `👤 *From:* \`${senderName || 'Unknown'}\``,
    ];
    // senderNumber is a resolved real phone number (digits) or '' — a raw
    // LID is never shown as a +phone number; the line is omitted instead.
    if (senderNumber) lines.push(`📱 *Number:* \`+${senderNumber}\``);
    lines.push(
        `💬 *Chat:* \`${chat}\``,
        `🕒 *Time:* \`${formatColomboTime(time)}\``,
        `📝 *Type:* \`${type}\``,
    );
    if (originalCaption) lines.push('', `📝 *Caption:* ${originalCaption}`);
    lines.push('', '© Powered By Zero MD', '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱');
    return lines.join('\n');
}

function messageTime(m, fallback = new Date()) {
    const ts = num(m?.messageTimestamp);
    return ts > 0 ? new Date(ts * 1000) : fallback;
}

// LID -> phone number, using the same Signal-store lookup index.js uses
// for owner matching. Returns digits only, or '' when the LID cannot be
// resolved — callers must then OMIT the number entirely and never print
// the raw LID as a phone number.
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
        // An unresolvable lookup can echo the LID back — never accept that.
        if (pnStr && !pnStr.endsWith('@lid') && pnStr.split('@')[0] !== raw.split('@')[0]) {
            num = pnStr.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        }
    } catch {}
    if (PN_CACHE.size > 5000) PN_CACHE.clear();
    PN_CACHE.set(raw, num);
    return num;
}

// Shared recovery used by manual .vv and the emoji trigger: download from
// the cached original first, then the quoted copy, and return the media
// plus everything the rich caption needs.
async function recoverQuoted(sock, { quotedMessage, cached, chatJid, stanzaId, participant, maxBytes }) {
    const sources = [];
    if (cached?.message) sources.push({ key: cached.key, content: unwrapMessage(cached.message) });
    sources.push({
        key: { remoteJid: chatJid, id: stanzaId || '', participant: participant || '', fromMe: false },
        content: unwrapMessage(quotedMessage),
    });
    const found = await downloadFromSources(sock, sources, maxBytes);
    return found;
}

// Resolve this session's own connected-number inbox JID (per session).
// Mirrors the connect-notice resolution in index.js: prefer the
// phone-number JID, fall back to sock.user.id/jid with the :device suffix
// stripped. Never returns an owner JID — the owner DM is not a destination.
function botInboxJid(sock) {
    const raw = sock.user?.phoneNumber || sock.user?.id || sock.user?.jid || '';
    const jid = String(raw).replace(/:[0-9]+(?=@)/, '');
    return jid.includes('@') ? jid : '';
}

// Deliver the recovered media ONLY to the bot's own connected-number
// inbox. The invoking chat gets NOTHING back — no quoted reply, no text
// message. A send failure is logged only; there is no fallback anywhere.
async function deliverRecovered(sock, { found, caption }) {
    const inbox = botInboxJid(sock);
    if (!inbox) {
        console.log('[VV] bot-inbox send failed: bot connected-number JID is unknown');
        return;
    }
    try {
        await sock.sendMessage(inbox, buildPayload(found, found.buffer, caption));
    } catch (error) {
        console.log('[VV] bot-inbox send failed:', error?.message || error);
    }
}

export default {
    name: 'vv',
    aliases: ['viewonce', 'vo', 'retrieve'],
    desc: 'Recover a replied-to view-once message as normal media (reply only)',
    category: 'tools',
    ownerOnly: true,
    // Never send the dispatcher's automatic sticker reaction on this path.
    noStickerReaction: true,

    async run({ sock, jid, m, reply, getCachedMessage }) {
        const context = getContext(m.message);
        if (!context?.quotedMessage) return reply('Reply to a view-once (or any media) message and send .vv');
        const stanzaId = context.stanzaId;
        const cached = stanzaId ? getCachedMessage?.(stanzaId) : null;

        if (!cached) {
            const q = findMedia(context.quotedMessage);
            if (q && !hasUsableMediaKey(q.content) && !q.content?.url && !q.content?.directPath) {
                return reply('⚠️ This view-once media was not received with a download key.\n\n' + WITHHELD_HINT);
            }
        }

        try {
            const found = await recoverQuoted(sock, {
                quotedMessage: context.quotedMessage,
                cached,
                chatJid: jid,
                stanzaId,
                participant: context.participant,
                maxBytes: MAX_VV_BYTES,
            });
            const senderRaw = context.participantAlt || context.participant
                || cached?.key?.participantAlt || cached?.key?.participant
                || (!String(jid).endsWith('@g.us') ? jid : '');
            const [senderNumber, chat] = await Promise.all([
                resolvePn(sock, senderRaw),
                chatLabel(sock, jid),
            ]);
            const caption = buildRecoveredCaption({
                senderName: cached?.pushName || m.pushName || 'Unknown',
                senderNumber,
                chat,
                time: messageTime(cached || m),
                type: typeLabel(found.type),
                originalCaption: found.content.caption || '',
            });
            // Recovered media + caption go ONLY to the bot's own
            // connected-number inbox — the invoking chat gets nothing,
            // no owner-DM copy, no delete-for-me, no reacts.
            await deliverRecovered(sock, { found, caption });
        } catch (error) {
            await reply('⚠️ ' + (error?.message || 'Media resend failed.'));
        }
    },

    // Emoji-reply trigger: the owner replies to a view-once message with
    // exactly one of 🤣 🤨 🙂 😍 😶 and the media is recovered and sent
    // ONLY to the bot's own connected-number inbox — the invoking chat
    // gets nothing back. Called from the plain-text reply router in
    // index.js.
    async onMessage({ sock, m, jid, text, isOwner, getCachedMessage }) {
        if (!isOwner) return false;
        if (!EMOJI_TRIGGERS.includes(String(text || '').trim())) return false;
        const context = getContext(m.message);
        if (!context?.quotedMessage) return false;
        const stanzaId = context.stanzaId;
        const cached = stanzaId ? getCachedMessage?.(stanzaId) : null;
        const quoted = cached?.message || context.quotedMessage;
        if (!isViewOnceSource(quoted) && !isViewOnceSource(context.quotedMessage)) return false;
        try {
            const found = await recoverQuoted(sock, {
                quotedMessage: context.quotedMessage,
                cached,
                chatJid: jid,
                stanzaId,
                participant: context.participant,
                maxBytes: MAX_VV_BYTES,
            });
            const senderRaw = context.participantAlt || context.participant
                || cached?.key?.participantAlt || cached?.key?.participant
                || (!String(jid).endsWith('@g.us') ? jid : '');
            const [senderNumber, chat] = await Promise.all([
                resolvePn(sock, senderRaw),
                chatLabel(sock, jid),
            ]);
            const caption = buildRecoveredCaption({
                senderName: cached?.pushName || m.pushName || 'Unknown',
                senderNumber,
                chat,
                time: messageTime(cached || m),
                type: typeLabel(found.type),
                originalCaption: found.content.caption || '',
            });
            await deliverRecovered(sock, { found, caption });
        } catch (error) {
            console.log('[VV] Emoji-trigger recovery failed:', error?.message || error);
        }
        return true;
    },
};
