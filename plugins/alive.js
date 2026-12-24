// .alive — premium Zero MD status card with native actions and audio.
//
// FAST BY DESIGN: the Alive image is a STATIC asset (same URL every time),
// so it is fetched once and cached in memory for the life of the process.
// The first `.alive` warms the cache; every call after that sends the card
// straight from memory — no re-download. A failed fetch is never cached,
// so the next call retries it. The card still falls back to text if the
// image is unavailable, and the voice note is still optional (its failure
// never cancels the card).
import { formatUptime } from '../lib/plugin-utils.js';
import { ALIVE_IMAGE_BASE64 } from '../lib/alive-image-data.js';
import { VOICE_POOL_DATA } from '../lib/voice-pool-data.js';

// ── Smart random voice notes — INLINE in this plugin (no separate file) ──
// The 8 voices he picked (Dec 18), BUNDLED in lib/voice-pool-data.js so
// they play from memory — no download, so the runner's flaky network can
// never collapse the pool to one voice. Shuffle-bag deck: the 8 are
// shuffled and dealt one by one; the deck reshuffles ONLY when empty — so
// the same voice NEVER repeats until every other voice has played. A failed
// download (fallback only, for a voice missing from the bundle) tries the
// NEXT card instead of collapsing to one fallback voice, and a 404 URL is
// marked dead for the process.
export const VOICE_POOL = [
    { name: 'Menu voice', url: 'https://file.dnuz.top/qzro53.opus' },
    { name: 'Alive voice', url: 'https://file.dnuz.top/0aj49q.opus' },
    { name: 'Suzume', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-voice-songs/zero-md-suzume-intro-song-final.opus' },
    { name: 'SLAY!', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-voice-songs/zero-md-phonk-10-10.opus' },
    { name: 'King Von', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-voice-songs/zero-md-top10-v2-11-kingvon.opus' },
    { name: 'Moonlight', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-new-voices/06-moonlight-xxxtentacion.opus' },
    { name: 'Hope', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-new-voices/07-hope-xxxtentacion.opus' },
    { name: 'True Love', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-new-voices/08-true-love-xxxtentacion.opus' },
];
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const voiceCache = new Map();
const deadUrls = new Set();

// Fisher-Yates shuffle-bag. Deals from the end; a reshuffle never starts
// with the card that just played.
export function createVoiceDeck(pool) {
    let deck = [];
    let lastPlayed = null;
    const refill = () => {
        deck = [...pool];
        for (let i = deck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [deck[i], deck[j]] = [deck[j], deck[i]];
        }
        if (lastPlayed && deck.length > 1 && deck[deck.length - 1].name === lastPlayed) {
            [deck[deck.length - 1], deck[0]] = [deck[0], deck[deck.length - 1]];
        }
    };
    return {
        next() {
            if (!deck.length) refill();
            const card = deck.pop();
            lastPlayed = card.name;
            return card;
        },
        remaining() { return deck.length; },
        reset() { deck = []; lastPlayed = null; },
    };
}
const voiceDeck = createVoiceDeck(VOICE_POOL);

export async function downloadVoiceNote(url, attempts = 2) {
    const cached = voiceCache.get(url);
    if (cached) return cached;
    // Bundled first: the 8 voices ship in the repo (lib/voice-pool-data.js),
    // so the pool plays from memory with zero network. The URL download
    // below is only a fallback for a voice missing from the bundle.
    const bundled = VOICE_POOL_DATA[url];
    if (bundled) {
        const data = Buffer.from(bundled, 'base64');
        if (data.length && data.toString('ascii', 0, 4) === 'OggS') {
            voiceCache.set(url, data);
            return data;
        }
    }
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            const response = await fetch(url, {
                redirect: 'follow',
                signal: AbortSignal.timeout(15000),
                headers: { 'user-agent': 'Zero-MD/1.0' },
            });
            if (response.status === 404) {
                // Never retry a 404 — the file simply is not uploaded yet.
                deadUrls.add(url);
                throw new Error('HTTP 404 (not uploaded yet)');
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const declaredLength = Number(response.headers.get('content-length') || 0);
            if (declaredLength > MAX_AUDIO_BYTES) throw new Error('Voice note exceeds size limit');
            const data = Buffer.from(await response.arrayBuffer());
            if (!data.length || data.length > MAX_AUDIO_BYTES) throw new Error('Invalid or oversized voice note');
            if (data.toString('ascii', 0, 4) !== 'OggS') throw new Error('Downloaded voice note is not a valid OGG voice note');
            voiceCache.set(url, data);
            return data;
        } catch (error) {
            lastError = error;
            if (String(error?.message || '').includes('HTTP 404')) break;
            if (attempt + 1 < attempts) await new Promise(r => setTimeout(r, 700));
        }
    }
    throw lastError || new Error('Voice-note download failed');
}

let warmStarted = false;
export async function warmVoiceCache() {
    if (warmStarted) return;
    warmStarted = true;
    const urls = [...new Set(VOICE_POOL.map(v => v.url))];
    const CONCURRENCY = 3;
    let done = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, urls.length) }, async () => {
        while (urls.length) {
            const url = urls.shift();
            if (!url) return;
            try { await downloadVoiceNote(url); done++; } catch {}
        }
    });
    await Promise.all(workers);
    console.log(`[VOICE] Pool warmed: ${done}/${VOICE_POOL.length} voices cached`);
}

// Deal cards until one downloads. Skips dead (404) URLs. Returns
// { name, audio } or null when every voice failed.
export async function getVoiceAudio() {
    const tried = new Set();
    for (let i = 0; i < VOICE_POOL.length; i++) {
        const card = voiceDeck.next();
        if (!card || tried.has(card.url)) continue;
        tried.add(card.url);
        if (deadUrls.has(card.url)) continue;
        try {
            const audio = await downloadVoiceNote(card.url);
            console.log(`[VOICE] Alive playing: ${card.name}`);
            return { name: card.name, audio };
        } catch (error) {
            console.warn(`[VOICE] ${card.name} failed (${error?.message || error}); trying next voice…`);
        }
    }
    return null;
}

// Test/maintenance helper: clear the per-URL cache, dead marks and deck.
export function resetVoiceState() {
    voiceCache.clear();
    deadUrls.clear();
    voiceDeck.reset();
}
// ── end smart random voice notes ──

const ALIVE_IMAGE_URL = 'https://pomf2.lain.la/f/z1cjo9x8.jpg';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

// The Alive image is bundled in the repo (lib/alive-image-data.js, base64
// — same pattern as lib/menu-voice-data.js). pomf2.lain.la is unreachable
// from the GitHub Actions runner — every .alive logged "[ALIVE IMAGE]
// Download failed: fetch failed" and the card fell back to text — so the
// bundled image is used first and the URL is only a fallback if the
// bundled data is missing.
function loadBundledImage() {
    try {
        const buf = Buffer.from(ALIVE_IMAGE_BASE64, 'base64');
        if (buf.length && buf.length <= MAX_IMAGE_BYTES) return buf;
    } catch {}
    return null;
}

async function loadAliveImage() {
    const bundled = loadBundledImage();
    if (bundled) return bundled;
    return downloadAsset(ALIVE_IMAGE_URL, MAX_IMAGE_BYTES);
}

// In-memory cache for the card image. `warmupPromise` dedupes concurrent
// first calls so only one image load ever happens.
let cachedImage = null;
let warmupPromise = null;

async function downloadAsset(url, maxBytes, attempts = 2) {
    // One retry: a transient 403/5xx from the file host (seen live on the
    // first .alive after the voice-notes push) must not cost the user the
    // voice note — the next .alive would retry anyway, but the first call
    // should already have it.
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            const response = await fetch(url, {
                redirect: 'follow',
                signal: AbortSignal.timeout(15000),
                headers: { 'user-agent': 'Zero-MD/1.0' },
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const declaredLength = Number(response.headers.get('content-length') || 0);
            if (declaredLength > maxBytes) throw new Error('Asset exceeds configured size limit');
            const data = Buffer.from(await response.arrayBuffer());
            if (!data.length || data.length > maxBytes) throw new Error('Invalid or oversized asset');
            return data;
        } catch (error) {
            lastError = error;
            if (attempt + 1 < attempts) await new Promise(r => setTimeout(r, 1000));
        }
    }
    throw lastError || new Error('Asset download failed');
}

// Warm the card image (first call only; later calls return instantly).
async function warmupAssets() {
    if (cachedImage) return;
    if (!warmupPromise) {
        warmupPromise = (async () => {
            try {
                cachedImage = await loadAliveImage();
            } catch (error) {
                console.warn('[ALIVE IMAGE] Download failed:', error?.message || error);
            }
        })().finally(() => { warmupPromise = null; });
    }
    await warmupPromise;
}

export default {
    name: 'alive',
    aliases: ['online', 'bot'],
    desc: 'Show Zero MD online status',
    category: 'general',
    ownerOnly: false,

    async run({ sock, jid, m, config, prefix, state }) {
        const number = String(config.number || '').replace(/[^0-9]/g, '');
        const waLink = config.ownerUrl || (number ? `https://wa.me/${number}` : '');
        const caption = [
            `╭━━━〔 ▰▱ ${config.botName} ▰▱ 〕━━━╮`,
            '',
            '       ✨ *SYSTEM STATUS: ONLINE*',
            '',
            `├ 🟢 Status      : *ONLINE*`,
            `├ 📞 Auto Call  : *${state.callOn ? 'ON' : 'OFF'}*`,
            `├ ⏱️ Uptime     : *${formatUptime(process.uptime())}*`,
            `├ 🧩 Version    : *${config.version}*`,
            `├ 👑 Owner      : *${config.ownerName}*`,
            '',
            `Use *${prefix}menu* to explore commands.`,
            '',
            config.texts.footer,
        ].join('\n');

        const nativeFlow = [
            ...(number ? [{ text: '📋 Copy Owner Number', copy: `+${number}` }] : []),
            ...(waLink ? [{ text: '💬 Open WhatsApp', url: waLink }] : []),
            { text: '🏓 Ping Test', id: `${prefix}ping` },
            { text: '📜 Command Menu', id: `${prefix}menu` },
        ];

        // Warm the voice pool in the background (first call only) and the
        // card image, in parallel, so the first call costs max(image,
        // audio) instead of the sum of both.
        void warmVoiceCache();
        await warmupAssets();

        const card = {
            ...(cachedImage ? { image: cachedImage, caption } : { text: caption }),
            nativeFlow,
        };
        try {
            await sock.sendMessage(jid, card, { quoted: m });
        } catch (error) {
            console.warn('[ALIVE CARD] Interactive card failed; sending text fallback:', error?.message || error);
            await sock.sendMessage(jid, {
                text: caption,
                nativeFlow,
            }, { quoted: m });
        }

        // SMART RANDOM voice note — dealt from the shuffle-bag deck (see
        // top of this file): a different song every time, all 8 play
        // before any repeat, a failed pick tries the next voice. Its
        // failure must not cancel the Alive card (already sent). Brief
        // pause first — card + voice note back-to-back can trip WhatsApp
        // throttling and delay delivery of one of them.
        await new Promise(r => setTimeout(r, 800));
        let voice = null;
        try {
            const played = await getVoiceAudio();
            voice = played ? played.audio : null;
            if (!voice) console.warn('[ALIVE AUDIO] All 8 voices failed; no voice note this time.');
        } catch (error) {
            console.warn('[ALIVE AUDIO] Voice note failed:', error?.message || error);
        }
        if (voice) {
            try {
                await sock.sendMessage(jid, {
                    audio: voice,
                    mimetype: 'audio/ogg; codecs=opus',
                    ptt: true,
                }, { quoted: m });
            } catch (error) {
                console.warn('[ALIVE AUDIO] Send failed:', error?.message || error);
            }
        }
    },
};
