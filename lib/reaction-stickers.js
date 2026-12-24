// ================= GLOBAL ANIMATED STICKER REACTIONS =================
// 32 original animated WebP reactions from Fah Swe Tools (URL-loaded, cached
// in memory after first use) + 8 bundled Lottie stickers (base64 in
// lib/reaction-stickers-data.js — Casper, 2 lips/tongue, 1 random, 3 thunder,
// 1 complete) that send from memory with ZERO network at react time.
// Free collection licence permits use in chats/social posts; source credit is appreciated.
// Stickers are resized onto a 512x512 transparent canvas so the visible artwork is bigger.
import * as B from '@dnuzi/baileys';
import crypto from 'crypto';
import sharp from 'sharp';
import { BUNDLED_REACTION_STICKERS } from './reaction-stickers-data.js';
import { getCustomReactStickers } from './custom-react-stickers.js';

export const CASPER_STICKER_ID = 'casper';
export const COMPLETE_STICKER_ID = 'complete';

const REACTION_STICKERS = {
    'mishu-thank-you': 'https://fahswetools.com/emoji3d/originals/mishu-thank-you.webp?v=de8ebb5129',
    'mishu-sorry': 'https://fahswetools.com/emoji3d/originals/mishu-sorry.webp?v=2d685f7b12',
    'mishu-angry': 'https://fahswetools.com/emoji3d/originals/mishu-angry.webp?v=caaa918063',
    'mishu-shocked': 'https://fahswetools.com/emoji3d/originals/mishu-shocked.webp?v=4325e8ea4d',
    'mishu-thinking': 'https://fahswetools.com/emoji3d/originals/mishu-thinking.webp?v=4403d3edb8',
    'mishu-dance': 'https://fahswetools.com/emoji3d/originals/mishu-dance.webp?v=4acc7d49a5',
    'mishu-cool': 'https://fahswetools.com/emoji3d/originals/mishu-cool.webp?v=10153f9ccd',
    'mishu-shy': 'https://fahswetools.com/emoji3d/originals/mishu-shy.webp?v=6d5dc89e08',
    'mishu-tea-time': 'https://fahswetools.com/emoji3d/originals/mishu-tea-time.webp?v=bf1404325a',
    'mishu-yes-ok': 'https://fahswetools.com/emoji3d/originals/mishu-yes-ok.webp?v=8a611a4d06',
    'mishu-low-battery': 'https://fahswetools.com/emoji3d/originals/mishu-low-battery.webp?v=76f84992b7',
    'mishu-running-late': 'https://fahswetools.com/emoji3d/originals/mishu-running-late.webp?v=5cb11644c1',
    'mishu-trophy': 'https://fahswetools.com/emoji3d/originals/mishu-trophy.webp?v=e2ae97e3c5',
    'pakhi-hello': 'https://fahswetools.com/emoji3d/originals/pakhi-hello.webp?v=96b70e8ed0',
    'pakhi-love-letter': 'https://fahswetools.com/emoji3d/originals/pakhi-love-letter.webp?v=99552a5a17',
    'pakhi-bye': 'https://fahswetools.com/emoji3d/originals/pakhi-bye.webp?v=d5614ab858',
    'pakhi-get-well': 'https://fahswetools.com/emoji3d/originals/pakhi-get-well.webp?v=7ae5f4ca90',
    'pakhi-rainy-day': 'https://fahswetools.com/emoji3d/originals/pakhi-rainy-day.webp?v=340e282225',
    'pakhi-cheer': 'https://fahswetools.com/emoji3d/originals/pakhi-cheer.webp?v=38a0694963',
    'pakhi-singing': 'https://fahswetools.com/emoji3d/originals/pakhi-singing.webp?v=f779621a3a',
    'pakhi-flying': 'https://fahswetools.com/emoji3d/originals/pakhi-flying.webp?v=f211f4706b',
    'rumi-love-you': 'https://fahswetools.com/emoji3d/originals/rumi-love-you.webp?v=9bfdea444c',
    'rumi-shy-kiss': 'https://fahswetools.com/emoji3d/originals/rumi-shy-kiss.webp?v=53dc3046ef',
    'rumi-thank-you': 'https://fahswetools.com/emoji3d/originals/rumi-thank-you.webp?v=9efdea444c',
    'rumi-yay': 'https://fahswetools.com/emoji3d/originals/rumi-yay.webp?v=3ac71e85f9',
    'rumi-birthday-horn': 'https://fahswetools.com/emoji3d/originals/rumi-birthday-horn.webp?v=8d01164e1b',
    'pakhi-phone-call': 'https://fahswetools.com/emoji3d/originals/pakhi-phone-call.webp?v=c86d2d311e',
    'pakhi-dance': 'https://fahswetools.com/emoji3d/originals/pakhi-dance.webp?v=567f37c33b',
    'rumi-giggle': 'https://fahswetools.com/emoji3d/originals/rumi-giggle.webp?v=5e13a7262e',
    'rumi-hop-dance': 'https://fahswetools.com/emoji3d/originals/rumi-hop-dance.webp?v=e12a2bcf65',
    'pakhi-lol': 'https://fahswetools.com/emoji3d/originals/pakhi-lol.webp?v=8e5fd01c7b',
    'mishu-kisses': 'https://fahswetools.com/emoji3d/originals/mishu-kisses.webp?v=96d24cd8e3',
    // Bundled (base64 in lib/reaction-stickers-data.js) — no network at react time.
    'casper': { bundled: 'casper' },
    'lips': { bundled: 'lips' },
    'lips-v2': { bundled: 'lips-v2' },
    'random-sticker': { bundled: 'random-sticker' },
    'thunder-neon': { bundled: 'thunder-neon' },
    'thunder-element': { bundled: 'thunder-element' },
    'thunder-bolt': { bundled: 'thunder-bolt' },
    // The '✅' emoji react, replaced by this sticker (see sendCompleteReaction).
    // In no group — it is only ever sent as the ✅ replacement, never picked
    // at random.
    'complete': { bundled: 'complete' },
};

// General pool: every URL sticker except the cat (mishu) ones — only
// mishu-dance and mishu-cool stay — plus the bundled random sticker.
// Casper and the lips/tongue stickers never appear in general.
const GENERAL_POOL = [
    ...Object.keys(REACTION_STICKERS).filter(id =>
        typeof REACTION_STICKERS[id] === 'string' &&
        !(id.startsWith('mishu-') && id !== 'mishu-dance' && id !== 'mishu-cool')),
    'random-sticker',
];

const REACTION_GROUPS = {
    // Adult plugins ONLY: xv/xnxx/ph/jilhub (+ their aliases). Exactly these 2.
    adult: ['lips', 'lips-v2'],
    // YouTube downloads ONLY: yt/song/video (+ aliases). Empty for now — the
    // pool falls back to general instead of crashing.
    youtube: [],
    // .ping ONLY, random across the 3 free thunder stickers.
    ping: ['thunder-neon', 'thunder-element', 'thunder-bolt'],
    search: ['mishu-thinking', 'mishu-shocked', 'mishu-tea-time'],
    call: ['pakhi-phone-call', 'mishu-running-late', 'pakhi-hello'],
    love: ['rumi-love-you', 'rumi-shy-kiss', 'mishu-kisses', 'pakhi-love-letter', 'mishu-shy'],
    laugh: ['pakhi-lol', 'rumi-giggle', 'mishu-dance', 'pakhi-dance', 'rumi-hop-dance'],
    success: ['mishu-yes-ok', 'mishu-trophy', 'pakhi-cheer', 'rumi-yay'],
    // Error / fail / invalid / any problem: Casper + the 3 existing members.
    sorry: ['mishu-sorry', 'pakhi-get-well', 'pakhi-rainy-day', 'casper'],
    thanks: ['mishu-thank-you', 'rumi-thank-you'],
    greeting: ['pakhi-hello', 'pakhi-bye', 'pakhi-singing', 'pakhi-flying'],
    general: GENERAL_POOL,
};

const reactionStickerCache = new Map();
const reactionStickerInflight = new Map();
const reactionMessageCache = new Map(); // already-uploaded encrypted sticker payloads
const lastReactionStickerByChat = new Map();

// Complete-reaction coordination (live double-reaction bug: .song ->
// Document showed the green-check 'complete' sticker AND a group sticker
// on the same message). The plugin reacts '✅' during its run (awaited) and
// the dispatcher sends its group sticker only after the handler returns, so
// 'complete' is always first — but the mark must still be set synchronously
// at the start of sendCompleteReaction, before any await, so it is visible
// even while the complete relay is still in flight. sendStickerReaction
// checks the mark and skips the group sticker for that message. The reverse
// order (group sticker already attached, complete arriving later) cannot
// happen in the current code — every react call is awaited inside the
// handler — but group-sticker sends are recorded too, so a future
// background-react plugin can never produce a double reaction either.
// Entries expire after 10 minutes (the dispatcher sticker fires at most
// ~1.2s after the handler returns, but a slow download can delay the
// return) and each map is capped at 1000 entries, oldest first — the same
// house style as the other reaction caches.
const COMPLETED_REACTION_TTL_MS = 10 * 60 * 1000;
const COMPLETED_REACTION_MAX = 1000;
const completedReactionKeys = new Map(); // message-key string -> markedAt ms
const groupStickerSentKeys = new Map(); // message-key string -> sentAt ms

function messageKeyString(messageKey) {
    if (!messageKey || typeof messageKey !== 'object') return '';
    return `${messageKey.remoteJid || ''}:${messageKey.id || ''}`;
}

function pruneReactionMarkMap(map) {
    const now = Date.now();
    for (const [k, t] of map) {
        if (now - t > COMPLETED_REACTION_TTL_MS) map.delete(k);
        else break; // insertion-ordered: older entries come first
    }
    while (map.size > COMPLETED_REACTION_MAX) {
        map.delete(map.keys().next().value);
    }
}

function markCompletedReaction(messageKey) {
    const key = messageKeyString(messageKey);
    if (!key || key === ':') return false;
    completedReactionKeys.set(key, Date.now());
    pruneReactionMarkMap(completedReactionKeys); // after the set: cap must hold post-insert
    return true;
}

function hasCompletedReaction(messageKey) {
    const key = messageKeyString(messageKey);
    if (!key || key === ':') return false;
    const t = completedReactionKeys.get(key);
    if (t === undefined) return false;
    if (Date.now() - t > COMPLETED_REACTION_TTL_MS) {
        completedReactionKeys.delete(key);
        return false;
    }
    return true;
}

function markGroupStickerSent(messageKey) {
    const key = messageKeyString(messageKey);
    if (!key || key === ':') return false;
    groupStickerSentKeys.set(key, Date.now());
    pruneReactionMarkMap(groupStickerSentKeys); // after the set: cap must hold post-insert
    return true;
}

function hasGroupStickerSent(messageKey) {
    const key = messageKeyString(messageKey);
    if (!key || key === ':') return false;
    const t = groupStickerSentKeys.get(key);
    if (t === undefined) return false;
    if (Date.now() - t > COMPLETED_REACTION_TTL_MS) {
        groupStickerSentKeys.delete(key);
        return false;
    }
    return true;
}

function hasStickerSource(id) {
    const source = REACTION_STICKERS[id];
    if (typeof source === 'string') return true;
    return !!(source && source.bundled && BUNDLED_REACTION_STICKERS[source.bundled]);
}

function getReactionGroup(commandName = '') {
    const command = String(commandName || '').toLowerCase();
    // Adult plugins first (names + aliases verified from the plugin files).
    if (/^(xv|xvideos|xvsearch|xvid|xnxx|xnxxsearch|xsearch|ph|pornhub|phsearch|phub|jilhub|jil|jilsearch|jh)$/.test(command)) return 'adult';
    // YouTube downloads before 'search' (which also matches 'yt'/'download').
    if (/^(yt|youtube|ytdl|ytsearch|song|mp3|ytaudio|play|video|mp4|ytvideo)$/.test(command)) return 'youtube';
    if (/(search|find|movie|cinesubz|modapk|pinterest|download|yt|apk)/.test(command)) return 'search';
    if (/(call|voip|dial|phone|vcall|acall)/.test(command)) return 'call';
    if (/(love|heart|kiss|couple)/.test(command)) return 'love';
    if (/(laugh|fun|joke|meme)/.test(command)) return 'laugh';
    if (/(alive|hello|menu|greet|bye)/.test(command)) return 'greeting';
    if (/(thanks|thank)/.test(command)) return 'thanks';
    if (/(sorry|error|fail|invalid|wrong)/.test(command)) return 'sorry';
    // .ping before 'success' (which also matches 'ping').
    if (/^ping$/.test(command)) return 'ping';
    if (/(success|done|check|ping|info|status|owner|restart|privacy|mode)/.test(command)) return 'success';
    return 'general';
}

function chooseReactionSticker(jid, commandName) {
    const group = getReactionGroup(commandName);
    // Only stickers that can actually be sent. An empty pool (youtube has
    // no sticker yet) falls back to general instead of crashing.
    let pool = (REACTION_GROUPS[group] || []).filter(hasStickerSource);
    if (!pool.length) pool = REACTION_GROUPS.general.filter(hasStickerSource);
    const previous = lastReactionStickerByChat.get(jid);
    const available = pool.filter(id => id !== previous);
    const selected = available.length ? available[crypto.randomInt(0, available.length)] : pool[0];
    lastReactionStickerByChat.set(jid, selected);
    if (lastReactionStickerByChat.size > 1000) {
        lastReactionStickerByChat.delete(lastReactionStickerByChat.keys().next().value);
    }
    return { id: selected, source: REACTION_STICKERS[selected] };
}

function cacheKeyFor(source) {
    return typeof source === 'string' ? source : `bundled:${source.bundled}`;
}

async function loadStickerSource(source) {
    if (typeof source === 'string') {
        const response = await fetch(source, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error(`Reaction sticker download failed: HTTP ${response.status}`);

        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (contentType && !contentType.includes('image/webp')) {
            throw new Error('Reaction sticker source did not return WebP');
        }

        return Buffer.from(await response.arrayBuffer());
    }
    // Bundled: decode from memory, zero network.
    const base64 = BUNDLED_REACTION_STICKERS[source.bundled];
    if (!base64) throw new Error(`Bundled reaction sticker not found: ${source.bundled}`);
    return Buffer.from(base64, 'base64');
}

// Resize tiers: visible artwork is 420px on a 512x512 transparent canvas
// (was 360px + 76px padding). If the result is still over WhatsApp's 500 KB
// cap, step the quality down before giving up.
const STICKER_TIERS = [
    { size: 420, quality: 78, effort: 3 },
    { size: 380, quality: 62, effort: 3 },
    { size: 340, quality: 50, effort: 3 },
];

async function getReactionStickerBuffer(source) {
    const key = cacheKeyFor(source);
    if (reactionStickerCache.has(key)) return reactionStickerCache.get(key);
    if (reactionStickerInflight.has(key)) return reactionStickerInflight.get(key);

    const pending = (async () => {
        const raw = await loadStickerSource(source);
        if (raw.length < 32 || raw.length > 5 * 1024 * 1024 ||
            raw.toString('ascii', 0, 4) !== 'RIFF' ||
            raw.toString('ascii', 8, 12) !== 'WEBP' ||
            raw.indexOf('ANIM') < 0 || raw.indexOf('ANMF') < 0) {
            throw new Error('Reaction sticker is not a valid animated WebP');
        }

        const metadata = await sharp(raw, { animated: true }).metadata();
        if (metadata.format !== 'webp') throw new Error('Unsupported reaction sticker format');

        // Expensive network + Sharp work happens during background warm-up,
        // not while a user is waiting for a command reaction.
        const baseOptions = { quality: 78, effort: 5, loop: metadata.loop ?? 0 };
        if (Array.isArray(metadata.delay)) baseOptions.delay = metadata.delay;

        let sticker = null;
        for (const tier of STICKER_TIERS) {
            const pad = (512 - tier.size) / 2;
            sticker = await sharp(raw, { animated: true })
                .resize({ width: tier.size, height: tier.size, fit: 'inside', withoutEnlargement: true })
                .extend({
                    top: pad, bottom: pad, left: pad, right: pad,
                    background: { r: 0, g: 0, b: 0, alpha: 0 },
                })
                .webp({ ...baseOptions, quality: tier.quality, effort: tier.effort })
                .toBuffer();
            if (sticker.length <= 500 * 1024) break;
        }
        if (sticker.length > 500 * 1024) throw new Error('Optimized reaction sticker exceeds WhatsApp 500 KB limit');

        reactionStickerCache.set(key, sticker);
        while (reactionStickerCache.size > 40) {
            reactionStickerCache.delete(reactionStickerCache.keys().next().value);
        }
        return sticker;
    })();

    reactionStickerInflight.set(key, pending);
    try {
        return await pending;
    } finally {
        reactionStickerInflight.delete(key);
    }
}

async function sendStickerAttempt(sock, jid, messageKey, selected) {
    let outgoingMessage;
    let messageId;
    const cached = reactionMessageCache.get(selected.id);
    const cacheValid = cached && (Date.now() - cached.createdAt) < 6 * 60 * 60 * 1000;

    if (cacheValid) {
        // The encrypted WebP was already uploaded to WhatsApp once.
        // Reuse its mediaKey/directPath and only generate a fresh message ID.
        outgoingMessage = structuredClone(cached.message);
        messageId = crypto.randomBytes(11).toString('hex').toUpperCase();
    } else {
        const stickerBuffer = await getReactionStickerBuffer(selected.source);
        const generated = await B.generateWAMessage(
            jid,
            { sticker: stickerBuffer },
            {
                userJid: sock.user?.id,
                upload: sock.waUploadToServer,
                logger: sock.logger,
                mediaCache: sock.mediaCache,
            }
        );

        if (!generated?.message || !generated?.key?.id) {
            throw new Error('Baileys did not generate the sticker message');
        }

        outgoingMessage = generated.message;
        messageId = generated.key.id;
        reactionMessageCache.set(selected.id, {
            message: structuredClone(generated.message),
            createdAt: Date.now(),
        });
        while (reactionMessageCache.size > 40) {
            reactionMessageCache.delete(reactionMessageCache.keys().next().value);
        }
    }

    outgoingMessage.messageContextInfo = {
        ...(outgoingMessage.messageContextInfo || {}),
        messageAssociation: {
            associationType: 11,
            parentMessageKey: messageKey,
        },
    };

    try {
        await sock.relayMessage(jid, outgoingMessage, { messageId });
    } catch (relayError) {
        // A cached WhatsApp media path can expire. Refresh it once, then
        // cache the replacement for subsequent reactions.
        if (!cacheValid) throw relayError;
        reactionMessageCache.delete(selected.id);
        const stickerBuffer = await getReactionStickerBuffer(selected.source);
        const generated = await B.generateWAMessage(
            jid,
            { sticker: stickerBuffer },
            {
                userJid: sock.user?.id,
                upload: sock.waUploadToServer,
                logger: sock.logger,
                mediaCache: sock.mediaCache,
            }
        );
        if (!generated?.message || !generated?.key?.id) throw relayError;
        generated.message.messageContextInfo = {
            ...(generated.message.messageContextInfo || {}),
            messageAssociation: {
                associationType: 11,
                parentMessageKey: messageKey,
            },
        };
        reactionMessageCache.set(selected.id, {
            message: structuredClone(generated.message),
            createdAt: Date.now(),
        });
        await sock.relayMessage(jid, generated.message, { messageId: generated.key.id });
    }
    return true;
}

// The '✅' emoji react, replaced by the bundled "complete" sticker.
// Sent as a message association (a reaction) on the target message, never
// as a plain chat message. Uses the same bundled-buffer + 6h encrypted
// message cache path as the other sticker reactions. On failure it retries
// once with Casper, then gives up silently (returns false).
async function sendCompleteReaction(sock, jid, messageKey) {
    try {
        if (!sock?.relayMessage || !jid || !messageKey) return false;
        if (typeof B.generateWAMessage !== 'function' ||
            typeof sock.waUploadToServer !== 'function') {
            throw new Error('This Baileys build does not expose the media upload/message generator required for sticker annotations');
        }
        // Dedup: the dispatcher now sends the complete sticker for every
        // command, and a plugin may already have sent it for the same
        // message (e.g. .song -> Document, .upstatus). One complete sticker
        // per message — a second relay would show the same sticker twice.
        if (hasCompletedReaction(messageKey)) {
            console.log('[ANIMATED STICKER REACTION] complete skipped: already sent for this message');
            return false;
        }
        // Mark FIRST, synchronously: the dispatcher sticker for this message
        // must be skipped even while this relay is still in flight.
        markCompletedReaction(messageKey);
        // Defensive reverse order: a group sticker already attached to this
        // message cannot be removed, so sending the complete too would show
        // two stickers. Keep the single (group) reaction and say so in the
        // log. This cannot happen in the current code (every react is
        // awaited inside the handler), but a future background-react plugin
        // must never produce a double reaction.
        if (hasGroupStickerSent(messageKey)) {
            console.log('[ANIMATED STICKER REACTION] complete skipped: group sticker already sent for this message');
            return false;
        }
        const complete = { id: COMPLETE_STICKER_ID, source: REACTION_STICKERS[COMPLETE_STICKER_ID] };
        try {
            return await sendStickerAttempt(sock, jid, messageKey, complete);
        } catch (error) {
            console.log('[ANIMATED STICKER REACTION] complete failed, retrying with fallback:', error?.message || error);
            return await sendStickerAttempt(sock, jid, messageKey, {
                id: CASPER_STICKER_ID,
                source: REACTION_STICKERS[CASPER_STICKER_ID],
            });
        }
    } catch (error) {
        console.log('[ANIMATED STICKER REACTION]', error?.message || error);
        return false;
    }
}

async function sendStickerReaction(sock, jid, messageKey, commandName = '') {
    try {
        if (!sock?.relayMessage || !jid || !messageKey) return false;
        if (typeof B.generateWAMessage !== 'function' ||
            typeof sock.waUploadToServer !== 'function') {
            throw new Error('This Baileys build does not expose the media upload/message generator required for sticker annotations');
        }
        // A plugin already sent the 'complete' sticker for this message (its
        // ✅ react) — the group sticker must not attach as well, or the
        // message shows two sticker reactions (live bug: .song -> Document
        // showed complete + group sticker). This one check covers both
        // dispatcher call sites (reply-router immediate, command path +1.2s).
        if (hasCompletedReaction(messageKey)) {
            console.log('[ANIMATED STICKER REACTION] skipping group sticker: complete already sent for this message');
            return false;
        }

        let selected;
        try {
            selected = chooseReactionSticker(jid, commandName);
            const sent = await sendStickerAttempt(sock, jid, messageKey, selected);
            if (sent) markGroupStickerSent(messageKey);
            return sent;
        } catch (error) {
            // One Casper retry on ANY failure (download/convert/send error),
            // then give up silently. Never retries Casper with itself.
            if (selected && selected.id === CASPER_STICKER_ID) throw error;
            console.log('[ANIMATED STICKER REACTION] retrying with fallback:', error?.message || error);
            const sent = await sendStickerAttempt(sock, jid, messageKey, {
                id: CASPER_STICKER_ID,
                source: REACTION_STICKERS[CASPER_STICKER_ID],
            });
            if (sent) markGroupStickerSent(messageKey);
            return sent;
        }
    } catch (error) {
        console.log('[ANIMATED STICKER REACTION]', error?.message || error);
        return false;
    }
}

// Warm every reaction asset in the background so the first command does not
// pay the remote-download + animated-WebP optimization cost. Bundled
// stickers warm from memory (no fetch); URL stickers download once here.

// --- Custom reaction stickers (batch 33) ----------------------------------
// The owner adds stickers to the pool with .addreact (lib/
// custom-react-stickers.js, MongoDB, max 5). The dispatcher calls
// sendResponseSticker instead of sendCompleteReaction: the pick is random
// from [custom stickers..., complete], so a custom sticker reacts
// sometimes and the complete sticker sometimes. An EMPTY pool sends ONLY
// the complete sticker — batch 17 behaviour preserved as the fallback.
// Custom stickers are sent with the library's own sticker-react feature
// (B.sendStickerReact, src/utils/sticker-react.js): the packed reference
// is relayed as a messageAssociation type-11 reaction, no re-upload.
// A failed pick tries the NEXT member of a shuffled order instead of
// falling back to one fixed member — a stale packed reference never
// sticks the dispatcher on the same dead sticker.
// Pure pick (testable): uniform random over the pool, avoiding the
// previous sticker in the same chat when the pool has more than one
// member — the same no-consecutive-repeat rule chooseReactionSticker
// uses. randInt is injectable so tests can pin the pick exactly.
function pickResponseStickerId(poolIds, lastId = null, randInt = crypto.randomInt) {
    const pool = [...(poolIds || [])];
    if (!pool.length) return COMPLETE_STICKER_ID;
    if (pool.length === 1) return pool[0];
    const available = lastId ? pool.filter((id) => id !== lastId) : pool;
    const list = available.length ? available : pool;
    return list[randInt(0, list.length)];
}

async function sendResponseSticker(sock, jid, messageKey) {
    try {
        if (!sock?.relayMessage || !jid || !messageKey) return false;
        // Same dedup guards as sendCompleteReaction: a plugin already sent
        // complete for this message, or a group sticker already attached —
        // one reaction per message, never two.
        if (hasCompletedReaction(messageKey)) return false;
        if (hasGroupStickerSent(messageKey)) return false;
        const customs = getCustomReactStickers();
        // Empty pool: batch 17 behaviour exactly (complete only).
        if (!customs.length) return await sendCompleteReaction(sock, jid, messageKey);
        const poolIds = [...customs.map((c) => c.id), COMPLETE_STICKER_ID];
        const first = pickResponseStickerId(poolIds, lastReactionStickerByChat.get(jid) || null);
        const rest = poolIds.filter((id) => id !== first);
        for (let i = rest.length - 1; i > 0; i--) {
            const j = crypto.randomInt(0, i + 1);
            [rest[i], rest[j]] = [rest[j], rest[i]];
        }
        for (const id of [first, ...rest]) {
            try {
                if (id === COMPLETE_STICKER_ID) {
                    if (await sendCompleteReaction(sock, jid, messageKey)) {
                        lastReactionStickerByChat.set(jid, id);
                        if (lastReactionStickerByChat.size > 1000) {
                            lastReactionStickerByChat.delete(lastReactionStickerByChat.keys().next().value);
                        }
                        return true;
                    }
                } else {
                    const entry = customs.find((c) => c.id === id);
                    if (!entry) continue;
                    const res = await B.sendStickerReact(sock, jid, messageKey, entry.packed, 1);
                    if (res?.sent) {
                        markGroupStickerSent(messageKey);
                        lastReactionStickerByChat.set(jid, id);
                        if (lastReactionStickerByChat.size > 1000) {
                            lastReactionStickerByChat.delete(lastReactionStickerByChat.keys().next().value);
                        }
                        return true;
                    }
                }
            } catch (error) {
                console.log('[RESPONSE STICKER] pick failed, trying next:', error?.message || error);
            }
        }
        return false;
    } catch (error) {
        console.log('[RESPONSE STICKER]', error?.message || error);
        return false;
    }
}

async function preloadReactionStickers() {
    const sources = [...new Map(Object.entries(REACTION_STICKERS)).values()];
    let cursor = 0;
    const workers = Array.from({ length: 1 }, async () => {
        while (cursor < sources.length) {
            const source = sources[cursor++];
            try { await getReactionStickerBuffer(source); }
            catch (error) { console.log('[REACTION PRELOAD]', error?.message || error); }
        }
    });
    await Promise.all(workers);
    console.log(`🎞️ Animated reactions warmed: ${reactionStickerCache.size}/${sources.length}`);
}

export {
    REACTION_STICKERS,
    REACTION_GROUPS,
    GENERAL_POOL,
    getReactionGroup,
    chooseReactionSticker,
    getReactionStickerBuffer,
    sendStickerReaction,
    sendCompleteReaction,
    sendResponseSticker,
    pickResponseStickerId,
    preloadReactionStickers,
    markCompletedReaction,
    hasCompletedReaction,
    hasGroupStickerSent,
    completedReactionKeys,
    groupStickerSentKeys,
};
