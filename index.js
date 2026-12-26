// ============================================================
//  ▱ ▰ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰ ▱
//  Pair code (logs) → session saved in MongoDB • Auto call + .vcall / .acall (multi-call, auto convert)
// ============================================================

import * as B from '@dnuzi/baileys';
import { patchAudioStickerProto } from '@dnuzi/baileys';
// Audio stickers (v0.1.9+): patch the proto once at startup so sticker
// messages can carry an embedded audioMessage (audioStickerMessage) —
// needed both to send them (plugins/saudio.js, via sendStickerAudio) and
// to parse incoming ones. Idempotent; safe to call again.
// (Batch 21's .asticker plugin was cancelled Dec 21 — .saudio already does
// this flow — and its file was removed; this patch stays for .saudio.)
patchAudioStickerProto();
import { findOwnerNumber } from './lib/owner-match.js';
import { extractCommandText } from './lib/extract-command.js';
import { sendConnectNotice, CONNECT_IMAGE_URL_NEW, resolveConnectImageUrl } from './lib/connect-notice.js';
import { sendReply, sendButton } from './lib/reply.js';
import { sendNumberedMenu, takeMenu, cPingOptions, callStatusOptions } from './lib/call-menus.js';
import fs from 'fs';
import crypto from 'crypto';
import sharp from 'sharp';
import path from 'path';
import mongoose from 'mongoose';
import express from 'express';
import { spawn } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import config from './config.js';
import { loadSession, sessionHash, validateSessionDir, encryptSessionData, decryptSessionData } from './session.js';
import { unwrapMessage } from './lib/unwrap.js';
import { downloadToFile } from './lib/download.js';
import { MAX_PCM_CACHE_ENTRIES, MAX_FILE_CACHE_ENTRIES, MSG_CACHE_MAX, PRE_DECODE_DEADLINE_MS, VOIP_SLOT_TIMEOUT_MS } from './lib/constants.js';
import { createVoipAdapter, awaitPendingAccept, createOfferDeduper, formatOfferLog } from './lib/dnuz-voip.js';
import { createCallScreener } from './lib/call-screener.js';
import { validateMediaFile } from './security.js';
import { getLatestCallMedia } from './lib/media-store.js';
import { sendMenuMedia } from './lib/menu-media.js';
import { getMenuVoiceAudio } from './plugins/menu.js';
import { prepare as prepareConverted, setBinaries, cleanCache } from './lib/media-convert.js';
import { getReconnectDelay } from './lib/reconnect-policy.js';
import { isExtraOwner, loadExtraOwners } from './lib/owners.js';
import { applySavedAutoStatusState, stopAutoStatus } from './lib/auto-status.js';
import { autoCallKey, loadAutoCallState, saveAutoCallState, listAutoCallStates, resolveAutoCallFromJson } from './lib/auto-call.js';
import { loadNoAnswerList, setNoAnswerCache, isNoAnswerNumber, cleanNoAnswerNum, getNoAnswerSet } from './lib/noanswer.js';
import { loadCustomReactStickers, setCustomReactCache } from './lib/custom-react-stickers.js';
import { shouldSendConnectNotice } from './lib/bconnect.js';
import { sendResponseSticker, preloadReactionStickers } from './lib/reaction-stickers.js';

// ---- Safe, concise logging: never print Signal ratchet/session objects ----
const _rawLog = console.log.bind(console);
const _rawWarn = console.warn.bind(console);
const _rawError = console.error.bind(console);
const _logSeen = new Map();

function safeLog(level, args) {
    const first = args.find(v => typeof v === 'string') || '';
    const joined = args.map(v => typeof v === 'string' ? v : '').join(' ');
    // Baileys may print full Signal SessionEntry objects while pruning old sessions.
    // These objects contain ratchet keys and must never reach Actions logs.
    const ratchetDump = /(?:Closing|Removing)(?: old closed)? session:\s*SessionEntry|Closing open session in favor of incoming prekey bundle/i.test(joined)
        || (/(?:Closing|Removing)(?: old closed)? session:/i.test(first) && args.some(v => v && typeof v === 'object'));
    if (ratchetDump) {
        const key = 'signal-ratchet';
        const now = Date.now();
        if (now - (_logSeen.get(key) || 0) > 600000) {
            _logSeen.set(key, now);
            _rawWarn('🔐 [SECURITY] WhatsApp encryption session updated. Sensitive session data suppressed.');
        }
        return;
    }

    const closedSignalSession = /Decrypted message with closed session/i.test(joined);
    if (closedSignalSession) {
        const key = 'closed-signal-session';
        const now = Date.now();
        if (now - (_logSeen.get(key) || 0) > 60000) {
            _logSeen.set(key, now);
            _rawWarn('⚠️ [WHATSAPP SESSION] A message referenced a closed encryption session. Keeping current credentials; repeated old-session events are rate-limited in logs.');
        }
        return;
    }

    const badMac = /Bad MAC|Failed to decrypt message with any known session/i.test(joined);
    if (badMac) {
        const key = 'bad-mac', now = Date.now();
        if (now - (_logSeen.get(key) || 0) > 600000) {
            _logSeen.set(key, now);
            _rawWarn('⚠️ [SECURITY] A message could not be decrypted. Check linked-device session if this repeats.');
        }
        return;
    }

    const safeArgs = args.map(value => {
        if (value instanceof Error) return value.message;
        if (value && typeof value === 'object') return '[object details suppressed]';
        if (typeof value === 'string') {
            // Redact secrets unconditionally (S10), not only in GitHub Actions.
            let out = value.replace(/(mongodb(?:\+srv)?:\/\/)[^\s'"]+/gi, '$1[REDACTED]');
            out = out.replace(/\b(SESSION_ID\w*|MONGODB_URI|[A-Z_]*API_KEY)\s*=\s*[^\s'"]+/g, '$1=[REDACTED]');
            out = out.replace(/\b\d{8,15}\b/g, n => n.slice(0, 3) + 'xxxxxx' + n.slice(-2));
            return out;
        }
        return value;
    });
    (level === 'error' ? _rawError : level === 'warn' ? _rawWarn : _rawLog)(...safeArgs);
}
console.log = (...args) => safeLog('log', args);
console.info = (...args) => safeLog('log', args);
console.debug = (...args) => safeLog('log', args);
console.warn = (...args) => safeLog('warn', args);
console.error = (...args) => safeLog('error', args);

// Parent supervisor watchdog: proves the worker event loop is still responsive.
setInterval(() => console.log('BOT_HEARTBEAT'), 30000).unref();

// ================= SETTINGS =================
const { prefix, texts } = config;
// Concurrent call limit: CALL_LIMIT env (default 3, hard cap 50).
// (config.voip is gone with the old VoIP system — capacity comes from
// the Dnuz adapter in the VoIP phase; this cap is the pre-adapter guard.)
const configuredCallLimit = Number(process.env.CALL_LIMIT || 3);
// Batch 27: default 3, matching the base's config.js:58 — v1's default
// was 1, and that IS the Dec 22 `.acall` "max concurrent calls
// reached (1)" failure (the base dials 3 at a time; v1 blocked at 1).
const MAX_CONCURRENT_CALLS = Math.max(1, Math.min(50, configuredCallLimit));
const clean = (n) => String(n).replace(/[^0-9]/g, '');
const NUMBER = clean(config.number);
const OWNER_NUMBER_LIST = String(process.env.OWNER_NUMBERS || process.env.OWNER_NUMBER || '').split(/[ ,;]+/).map(clean).filter(Boolean);
// STRICT owner list: only the configured OWNER NUMBER(s). The bot session's
// own number (NUMBER) is deliberately NOT here — a session on any other
// number must grant owner to nobody, not even its own account (fromMe) or
// its self-chat. Run #880 proved the old list wrong: every Session 2
// command was fromMe, so a non-owner session's own number passed as owner
// in Private mode. The owner sends commands from his owner number, so
// matching the sender's verified phone number against this list is
// sufficient — including on the session that runs on the owner number
// itself (there, NUMBER is the owner number, so it matches).
const OWNERS = [...new Set([...(config.owners || []).map(clean), ...OWNER_NUMBER_LIST].filter(Boolean))];
let OWN_NUMBER = ''; // this session's own phone number, set on connect (sock.user.id)
const MONGODB_URI = config.mongodbUri;
const SESSION_KEY = config.sessionKey;
const AUDIO_URL = String(config.audioUrl || '').trim();
const VIDEO_URL = String(config.videoUrl || '').trim();
const SESSION_LABEL = process.env.SESSION_INDEX ? `[Session ${process.env.SESSION_INDEX}]` : '[Session 1]';
console.log(`${SESSION_LABEL} 🧩 ${config.botName} starting`);

// ================= BAILEYS EXPORTS =================
const pick = (name) => B[name] ?? B.default?.[name] ?? B.default?.default?.[name];

const makeWASocket =
    typeof B.default === 'function' ? B.default :
    typeof B.default?.default === 'function' ? B.default.default :
    pick('makeWASocket');

const useMultiFileAuthState = pick('useMultiFileAuthState');
const DisconnectReason = pick('DisconnectReason');
const makeCacheableSignalKeyStore = pick('makeCacheableSignalKeyStore');
const Button = pick('Button'); // Dnuz Button (mode card quick replies); was
// never bound in the Elaina tree, so bare `.mode` fell through to the
// text-card fallback on a ReferenceError instead of showing buttons.

if (typeof useMultiFileAuthState !== 'function') {
    console.log('❌ Baileys exports missing useMultiFileAuthState:', Object.keys(B));
    process.exit(1);
}

let FFPROBE = 'ffprobe';
try {
    const m = await import('ffprobe-static');
    FFPROBE = m.default?.path || m.path || 'ffprobe';
} catch {}

let FFMPEG = 'ffmpeg';
try {
    const m = await import('ffmpeg-static');
    FFMPEG = m.default || FFMPEG;
} catch {}

// make bundled ffmpeg/ffprobe visible to media conversion + the VoIP
// adapter (both search PATH for the binaries)
for (const bin of [FFMPEG, FFPROBE]) {
    if (bin && bin.includes(path.sep)) {
        process.env.PATH = path.dirname(path.resolve(bin)) + path.delimiter + process.env.PATH;
    }
}

setBinaries({ ffmpeg: FFMPEG, ffprobe: FFPROBE });
cleanCache();

// Reaction stickers are fetched lazily after command execution to keep startup and replies responsive.

// ================= MESSAGE STYLES =================
const statusIcon = () => (CALL_ON ? '🟢 *ON*' : '🔴 *OFF*');

const MENU_TEXT = () => [
    `📞 *${config.botName} — Call Menu*`,
    '',
    '*📡 Auto call*',
    `▫️ \`${prefix}call on\` — Enable auto call`,
    `▫️ \`${prefix}call off\` — Disable auto call`,
    `▫️ \`${prefix}call\` — Check status (${CALL_ON ? '🟢 ON' : '🔴 OFF'})`,
    '',
    '*📲 Outgoing calls · Owner*',
    `▫️ \`${prefix}vcall 94771234567\` — Video call`,
    `▫️ \`${prefix}videocall 94771234567\` — Video call`,
    `▫️ \`${prefix}acall 94771234567\` — Audio call`,
    `▫️ \`${prefix}acall 9477...,9476...\` — Multiple calls`,
    '',
    '*⚙️ Settings*',
    `▫️ \`${prefix}mode self|inbox|group|both\``,
    `▫️ \`${prefix}tourl\` — Save replied media URL`,
    `▫️ \`${prefix}c-ping\` — Check call system speed`,
    '',
    `> ${config.botName}`,
].join('\n');

// Bare `.call` status card (batch 28): this session's live state PLUS
// every session's saved state from MongoDB. Per-session storage means
// a `.call off` on THIS session cannot stop ANOTHER session answering
// (the same call is offered to two sessions — batch 27 dual-accept),
// so the card must show which session is still ON instead of letting
// one OFF look like everything is off.
async function buildCallStatusText(saveOutcome = null) {
    const lines = [
        '╭━━━〔 📞 AUTO CALL 〕━━━╮',
        '',
        `📞 *Auto Call:* ${statusIcon()}`,
        '',
        CALL_ON
            ? '_Configured media auto-plays only for incoming one-to-one calls._'
            : '_The bot ignores calls until you turn it ON._',
        '',
    ];
    // Batch 29: per-number auto-answer OFF list for this session.
    const offList = [...getNoAnswerSet()].sort();
    lines.push(
        offList.length
            ? `📵 *No-answer:* \`${offList.length}\` number${offList.length === 1 ? '' : 's'} — ${offList.slice(0, 5).map((n) => `\`+${n}\``).join(', ')}${offList.length > 5 ? ` (+${offList.length - 5} more)` : ''} — _Manage with \`.noanswer\`._`
            : '📵 *No-answer:* none — _every number is auto-answered._ _Manage with `.noanswer`._',
        '',
    );
    if (saveOutcome && !saveOutcome.verified) {
        lines.push('⚠️ *Save not verified* — the toggle applies to this run, but a restart may restore the old value. Run `.call off` again.', '');
    }
    if (dbOn()) {
        try {
            const rows = await listAutoCallStates(Setting);
            if (rows.length) {
                lines.push('*All sessions (MongoDB):*');
                for (const r of rows) {
                    const label = r.legacy ? 'legacy shared key' : r.sessionKey;
                    const mine = !r.legacy && r.sessionKey === SESSION_KEY ? ' ← this session' : '';
                    lines.push(`• \`${label}\` — ${r.value ? '🟢 `ON`' : '🔴 `OFF`'}${mine}`);
                }
                lines.push('', '_Sessions with no saved key boot to the default (`OFF`)._');
            }
        } catch (e) {
            lines.push(`⚠️ Could not read other sessions’ states: ${String(e?.message || e).slice(0, 120)}`);
        }
    } else {
        lines.push('_⚠️ MongoDB is down — showing this session only (local file)._');
    }
    lines.push('', `_Use \`${prefix}callhelp\` for all commands._`, '', texts.footer);
    return lines.join('\n');
}

// ================= SETTINGS (ON/OFF) =================
// Saved in MongoDB if available, otherwise ./data/settings.json
const Setting = mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed,
}, { collection: 'settings', autoIndex: true }));
const SETTINGS_FILE = './data/settings.json';
const dbOn = () => mongoose.connection.readyState === 1;

// Session-alive heartbeat for the admin panel (NOT Mega auto-start —
// the bot does not start sessions from Mega any more). While this
// session is connected, write `sessionAlive:<own-number>` to the
// MongoDB `settings` collection every 60s so the pair site's admin
// panel can show which sessions are non-logout (active) and which
// have gone quiet. Harmless when MongoDB is down (dbOn() is false).
async function writeSessionAlive() {
    // (OWN_NUMBER is empty until the socket connects). Fire-and-forget,
    // never throws.
    if (!dbOn() || !OWN_NUMBER) return;
    try { await Setting.findOneAndUpdate({ key: `sessionAlive:${OWN_NUMBER}` }, { value: Date.now() }, { upsert: true }); } catch {}
}
const sessionAliveTimer = setInterval(() => { void writeSessionAlive(); }, 60000);
sessionAliveTimer.unref?.();
let CALL_ON = config.autoCallDefault;
// Bot mode is stored per session in MongoDB (one mode per connected
// number). Default is Private.
const BOT_MODE_KEY = `botMode:${SESSION_KEY}`;
const BOT_MODE_CONFIGURED_KEY = `botModeConfigured:${SESSION_KEY}`;
// Auto-call state is per session too (batch 28) — a bare `autoCall` key
// was one document for all four workers (see lib/auto-call.js).
const AUTO_CALL_KEY = autoCallKey(SESSION_KEY);
let BOT_MODE = 'self';
let ACTIVE_SOCKET = null;
let connectNoticeSent = false;
const DEFAULT_CONNECT_IMAGE = CONNECT_IMAGE_URL_NEW;
const DEFAULT_MENU_IMAGE = 'https://file.dnuz.top/4bo96s.jpg';
let CONNECT_IMAGE_URL = DEFAULT_CONNECT_IMAGE;
let MENU_IMAGE_URL = DEFAULT_MENU_IMAGE;

async function loadSettings() {
    try {
        if (dbOn()) {
            // Batch 28: per-session key (namespaced wins, legacy bare key
            // is the fallback) — the toggle and the gate read the SAME key.
            CALL_ON = await loadAutoCallState(Setting, SESSION_KEY, config.autoCallDefault);
            const mode = await Setting.findOne({ key: BOT_MODE_KEY });
            const modeConfigured = await Setting.findOne({ key: BOT_MODE_CONFIGURED_KEY });
            if (modeConfigured?.value === true && ['self', 'inbox', 'group', 'both'].includes(mode?.value)) {
                BOT_MODE = mode.value;
            } else {
                BOT_MODE = ['self', 'inbox', 'group', 'both'].includes(process.env.BOT_MODE)
                    ? process.env.BOT_MODE : 'self';
                await Setting.findOneAndUpdate({ key: BOT_MODE_KEY }, { value: BOT_MODE }, { upsert: true });
                await Setting.findOneAndUpdate({ key: BOT_MODE_CONFIGURED_KEY }, { value: true }, { upsert: true });
            }
            const connectImage = await Setting.findOne({ key: 'connectImageUrlV1' });
            const menuImage = await Setting.findOne({ key: 'menuImageUrlV1' });
            // Batch 49: a stored old default (dead w5peal.jpeg) migrates to
            // the new URL — the stored value would otherwise keep winning
            // over the code default forever. saveImageSettings() below
            // persists the resolved value, so the migration sticks.
            CONNECT_IMAGE_URL = resolveConnectImageUrl(connectImage?.value);
            MENU_IMAGE_URL = menuImage?.value || DEFAULT_MENU_IMAGE;
        } else if (fs.existsSync(SETTINGS_FILE)) {
            const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
            CALL_ON = resolveAutoCallFromJson(j, SESSION_KEY, CALL_ON);
            if (j[BOT_MODE_CONFIGURED_KEY] === true && ['self', 'inbox', 'group', 'both'].includes(j[BOT_MODE_KEY])) {
                BOT_MODE = j[BOT_MODE_KEY];
            } else {
                BOT_MODE = ['self', 'inbox', 'group', 'both'].includes(process.env.BOT_MODE)
                    ? process.env.BOT_MODE : 'self';
                fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...j, [BOT_MODE_KEY]: BOT_MODE, [BOT_MODE_CONFIGURED_KEY]: true }, null, 2));
            }
            CONNECT_IMAGE_URL = resolveConnectImageUrl(j.connectImageUrl);
            MENU_IMAGE_URL = j.menuImageUrl || DEFAULT_MENU_IMAGE;
        }
    } catch (e) {
        console.log('Settings load error (running on defaults):', e?.message || e);
    }
    // Batch 29: per-number auto-answer OFF list for this session — the
    // gate cache is populated at boot and updated on every toggle, so
    // the toggle and the gate never disagree within a run. Never throws
    // (an unreadable list means "answer everything").
    try { setNoAnswerCache(await loadNoAnswerList(SESSION_KEY)); } catch (e) {
        console.log('No-answer list load failed (answering all numbers):', e?.message || e);
    }
    // Batch 33: custom reaction sticker pool (bot-wide) — the dispatcher
    // reaction cache is populated at boot and updated on every add/remove,
    // so the toggle and the gate never disagree within a run. Never throws
    // (an unreadable pool means complete-only reactions).
    try { setCustomReactCache(await loadCustomReactStickers()); } catch (e) {
        console.log('Custom reaction stickers load failed (complete-only reactions):', e?.message || e);
    }
    await saveImageSettings();
    console.log('📞 Auto call:', CALL_ON ? 'ON' : 'OFF');
    // Per-session mode is visible at startup: a non-owner reply is only
    // possible when this session's mode is not Private, so the mode must
    // be checkable in the Actions log without running .mode.
    console.log(`🔐 Bot mode: ${BOT_MODE} (session ${SESSION_KEY})`);
}

// Always Offline is owned entirely by plugins/alwaysoffline.js
// (SHAVIYA-XMD's plugin, ported): it keeps the bot offline by
// re-asserting 'unavailable' on every incoming message, on toggle,
// and on connect. index.js only wires it in — see the connection
// 'open' handler, which calls applySavedOfflineState(sock,
// SESSION_KEY). No presence logic lives here, and no privacy calls
// (updateLastSeenPrivacy / updateOnlinePrivacy) exist anywhere.
async function setCallOn(v) {
    CALL_ON = v;
    let saved = 'none';
    let verified = false;
    try {
        if (dbOn()) {
            // Batch 28: namespaced per-session key, read back to verify —
            // a dropped write must never look like a saved OFF.
            await saveAutoCallState(Setting, SESSION_KEY, v);
            saved = 'mongo';
            verified = true;
        }
    } catch (e) {
        // Loud, not swallowed: the toggle still applies to this run
        // (CALL_ON is already set), but a restart may restore the old
        // value — the `.call` card carries the ⚠️ line too.
        console.log('❌ .call save FAILED (MongoDB — toggle still applies to this run, but a restart may restore the old value):', e?.message || e);
    }
    // Local mirror: written on EVERY toggle (not only when MongoDB is
    // down), so the file fallback is never stale. It NEVER overrides
    // MongoDB — loadSettings reads MongoDB whenever dbOn().
    try {
        fs.mkdirSync('./data', { recursive: true });
        const current = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, [AUTO_CALL_KEY]: v, [BOT_MODE_KEY]: BOT_MODE }, null, 2));
        if (saved === 'none') { saved = 'local'; verified = true; }
    } catch (e) { console.log('Settings save error:', e.message); }
    return { saved, verified };
}

async function saveImageSettings() {
    try {
        if (dbOn()) {
            await Promise.all([
                Setting.findOneAndUpdate({ key: 'connectImageUrlV1' }, { value: CONNECT_IMAGE_URL }, { upsert: true }),
                Setting.findOneAndUpdate({ key: 'menuImageUrlV1' }, { value: MENU_IMAGE_URL }, { upsert: true }),
            ]);
        } else {
            fs.mkdirSync('./data', { recursive: true });
            const current = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
            fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, connectImageUrl: CONNECT_IMAGE_URL, menuImageUrl: MENU_IMAGE_URL }, null, 2));
        }
    } catch (e) { console.log('Image settings save error:', e.message); }
}

// Mode refresh (60s TTL): a mode change on one session must reach the
// other running sessions without a restart, or a non-owner can keep using
// a session the owner already set to Private. Each session re-reads its
// own mode key from MongoDB at most once a minute.
let LAST_MODE_REFRESH = 0;
async function refreshBotMode() {
    const now = Date.now();
    if (now - LAST_MODE_REFRESH < 60000) return;
    LAST_MODE_REFRESH = now;
    // Same 60s cadence: an owner added on another session must reach
    // this session without a restart.
    await loadExtraOwners();
    if (!dbOn()) return;
    try {
        const st = await Setting.findOne({ key: BOT_MODE_KEY });
        if (st && ['self', 'inbox', 'group', 'both'].includes(st.value) && st.value !== BOT_MODE) {
            BOT_MODE = st.value;
            if (ACTIVE_SOCKET) ACTIVE_SOCKET.public = BOT_MODE !== 'self';
            console.log(`🔐 Bot mode refreshed: ${BOT_MODE} (session ${SESSION_KEY})`);
        }
    } catch {}
}

async function setBotMode(mode) {
    BOT_MODE = ['self', 'inbox', 'group', 'both'].includes(mode) ? mode : 'self';
    try {
        if (dbOn()) {
            await Setting.findOneAndUpdate({ key: BOT_MODE_KEY }, { value: BOT_MODE }, { upsert: true });
            await Setting.findOneAndUpdate({ key: BOT_MODE_CONFIGURED_KEY }, { value: true }, { upsert: true });
            // Private is a lock-down, not a per-session preference: a
            // non-owner used .jet on a session the owner believed was
            // Private, because the mode was only set on one session and
            // the other sessions kept their own (non-Private) mode. So
            // setting Private writes it to EVERY session's mode key —
            // no session stays open to non-owners. Other modes stay
            // per-session, so a Public/Inbox/Groups session is still
            // possible on its own. Running sessions pick the change up
            // within a minute via refreshBotMode(); a restart applies it
            // immediately.
            if (BOT_MODE === 'self') {
                try {
                    const ids = await Session.distinct('sessionId');
                    const targets = [...new Set([...(ids || []), SESSION_KEY])].filter(Boolean);
                    for (const id of targets) {
                        if (id === SESSION_KEY) continue;
                        await Setting.findOneAndUpdate({ key: `botMode:${id}` }, { value: 'self' }, { upsert: true });
                        await Setting.findOneAndUpdate({ key: `botModeConfigured:${id}` }, { value: true }, { upsert: true });
                    }
                    if (targets.length > 1) console.log(`🔐 Bot mode: self — synced to ${targets.length} session(s)`);
                } catch (e) { console.log('Bot mode sync error (current session still Private):', e.message); }
            }
        }
        else {
            fs.mkdirSync('./data', { recursive: true });
            const current = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
            fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, [BOT_MODE_KEY]: BOT_MODE, [BOT_MODE_CONFIGURED_KEY]: true }, null, 2));
        }
    } catch (e) { console.log('Bot mode save error:', e.message); }
    if (ACTIVE_SOCKET) ACTIVE_SOCKET.public = BOT_MODE !== 'self';
    console.log('🔐 Bot mode:', BOT_MODE);
}

// ================= MEDIA =================
// Bounded LRU caches (P1): the old plain Maps grew forever — every decoded
// media file stayed in RAM until the process OOMed.
function lruSet(cache, key, value, maxEntries) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
}
const pcmCache = new Map();
const fileCache = new Map();
const inflightPcm = new Map(); // url -> in-flight decode promise (dedupes concurrent decodes)
const endedCalls = new Set();
const waiters = new Map();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

async function downloadFile(url, file) {
    // A 403/401/404 is a permanent origin response, not a transient network
    // failure. Retrying it three times only spams logs and wastes call setup time.
    // Streams straight to disk (P2) via the shared downloader — whole files
    // are never buffered in RAM.
    const candidates = [url];
    if (url.startsWith('https://github.com/') && url.includes('/raw/')) {
        candidates.push(url.replace('https://github.com/', 'https://raw.githubusercontent.com/').replace('/raw/refs/heads/', '/refs/heads/'));
    }

    let lastErr;
    for (const candidate of [...new Set(candidates)]) {
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                await downloadToFile(candidate, file, { timeoutMs: 60000 });
                // Reject HTML pages masquerading as media (checked from disk).
                const head = fs.readFileSync(file).subarray(0, 100).toString('utf8').toLowerCase();
                if (head.includes('<!doctype html')) {
                    fs.rmSync(file, { force: true });
                    throw Object.assign(new Error('host returned an HTML page instead of a media file'), { permanent: true });
                }
                return;
            } catch (e) {
                lastErr = e;
                const permanent = e.permanent || /HTTP (401|403|404|410)/.test(e.message) || /HTML page instead of a media file/.test(e.message);
                console.log(`⚠️ [MEDIA] Download ${permanent ? 'rejected' : 'failed'}: ${e.message}`);
                if (permanent) {
                    throw new Error(`Media URL is not publicly downloadable (${e.message}). Check that the pasted link is a direct, publicly downloadable media URL.`);
                }
                if (attempt < 3) await sleep(1200 * attempt);
            }
        }
    }
    throw new Error('Media download failed after temporary network retries: ' + (lastErr?.message || 'unknown error'));
}

async function getPcm(url) {
    if (pcmCache.has(url)) return pcmCache.get(url);
    if (inflightPcm.has(url)) return inflightPcm.get(url);
    const promise = doGetPcm(url);
    inflightPcm.set(url, promise);
    try { return await promise; } finally { inflightPcm.delete(url); }
}

async function doGetPcm(url) {
    fs.mkdirSync(process.env.TMP_DIR || './tmp', { recursive: true });

    let file;
    if (/^https?:\/\//i.test(url)) {
        file = cacheName(url);
        if (!fs.existsSync(file) || fs.statSync(file).size === 0) await downloadFile(url, file);
        console.log('⬇️ ready', fs.statSync(file).size, 'bytes');
    } else {
        file = url; // local file, e.g. './media/voice.opus'
        if (!fs.existsSync(file)) throw new Error('local file not found: ' + file);
        console.log('📁 using local file', file);
    }

    const buf = await new Promise((resolve, reject) => {
        const ff = spawn(FFMPEG, ['-v', 'error', '-i', file, '-f', 'f32le', '-ar', '16000', '-ac', '1', 'pipe:1']);
        const chunks = [];
        ff.stdout.on('data', d => chunks.push(d));
        ff.stderr.on('data', d => console.log('ffmpeg:', String(d).slice(0, 300)));
        ff.on('error', reject);
        ff.on('close', (code) => {
            console.log('ffmpeg exit code:', code);
            if (code !== 0) return reject(new Error('ffmpeg exit ' + code));
            resolve(Buffer.concat(chunks));
        });
    });

    const pcm = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
    console.log('🎧 decoded samples:', pcm.length, `(~${(pcm.length / 16000).toFixed(1)}s)`);
    lruSet(fileCache, url, path.resolve(file), MAX_FILE_CACHE_ENTRIES);
    if (pcm.length > 0) lruSet(pcmCache, url, pcm, MAX_PCM_CACHE_ENTRIES);
    return pcm;
}

// unique, collision-free cache file name for a URL
function cacheName(url) {
    const ext = (path.extname(new URL(url).pathname) || '.bin').slice(0, 8);
    return path.join(process.env.TMP_DIR || './tmp', 'media_' + crypto.createHash('sha1').update(url).digest('hex').slice(0, 16) + ext);
}

// does this file really contain a video stream?
function hasVideoStream(file) {
    return new Promise((resolve) => {
        const p = spawn(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]);
        let out = '';
        p.stdout.on('data', d => out += d);
        p.on('error', () => resolve(false));
        p.on('close', () => resolve(/video/.test(out)));
    });
}

// Download (if URL) + convert ANY audio/video to a call-friendly file.
// audio -> .ogg (Opus) | video -> .mp4 (H.264 baseline). Type is detected from real content, not the URL extension.
async function prepareMedia(url, wantVideo) {
    const r = await prepareConverted(url, { wantVideo, maxSeconds: 900 });
    // Validate the converted file on the real media path (Q1 — validateMediaFile
    // was imported but never called, so the security module was dead code).
    try { await validateMediaFile(r.file); } catch (e) { throw new Error('Media validation failed: ' + e.message); }
    console.log(`🎛️ [MEDIA] converted → ${r.kind}: ${path.basename(r.file)} (${r.duration.toFixed(1)}s)`);
    return { file: r.file, kind: r.kind, duration: r.duration };
}

// real duration of a media file in ms (0 if unknown)
function mediaDurationMs(file) {
    return new Promise((resolve) => {
        const p = spawn(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
        let out = '';
        p.stdout.on('data', d => out += d);
        p.on('error', () => resolve(0));
        p.on('close', () => { const n = parseFloat(out); resolve(isNaN(n) ? 0 : Math.ceil(n * 1000)); });
    });
}

// Logs the whole life of a call so we can see exactly where video stops (send these lines when reporting a problem)
function watchCall(call, label) {
    for (const ev of ['ringing', 'connected', 'track', 'trackend', 'videotrack', 'videotrackend', 'idle']) {
        call.on(ev, (info) => console.log(`🔎 [${label}] ${ev}`, info !== undefined ? JSON.stringify(info) : ''));
    }
}


// The library's VoIP Call has no native numeric state — the Dnuz adapter
// fakes one (2 ringing / 6 connected / 0 ended; see lib/dnuz-voip.js).
// States 4 (AcceptSent) / 5 (AcceptReceived) never occur on Dnuz — the
// "answered" branch below is dead code on this engine; the 'connected'
// event covers it.
function watchCallState(call, onState) {
    let last = -1;
    const timer = setInterval(() => {
        const state = Number(call?.state);
        if (!Number.isFinite(state) || state === last) return;
        last = state;
        onState(state);
        if (state === 0 || state === 6 || state === 13) clearInterval(timer);
    }, 1000);
    timer.unref?.();
    call.on('ended', () => clearInterval(timer));
    return timer;
}

// Make sure the call really ends when the media is over (library has no end-timer for video + loops audio).
// startNow=true for incoming calls (already connected); otherwise the timer starts when the other side answers.
// totalDurationMs: for a playlist, the summed duration of all items — the
// watchdog then covers the whole playlist instead of ffprobing only the
// first item. Null = ffprobe the single file as before.
async function armAutoHangup(call, file, label, startNow = false, totalDurationMs = null) {
    // A connected event may be emitted more than once. Lock before awaiting
    // ffprobe so duplicate events can never create competing hangup timers.
    let mediaTimer = null;
    let answerTimer = null;
    let mediaTimerStarting = false;
    let finished = false;

    const clearTimers = () => {
        if (mediaTimer) clearTimeout(mediaTimer);
        if (answerTimer) clearTimeout(answerTimer);
        mediaTimer = null;
        answerTimer = null;
    };

    const safeHangup = async (reason) => {
        if (finished) return;
        finished = true;
        clearTimers();
        console.log(`⏹️ ${label}: ${reason} → hangup`);
        try {
            await (call.end ? call.end() : call.hangup());
        } catch (error) {
            console.log(`⚠️ ${label}: hangup failed:`, error?.message || error);
        }
    };

    const startMediaTimer = async () => {
        if (finished || mediaTimer || mediaTimerStarting) return;
        mediaTimerStarting = true;
        if (answerTimer) {
            clearTimeout(answerTimer);
            answerTimer = null;
        }

        try {
            const ms = totalDurationMs != null ? totalDurationMs : await mediaDurationMs(file);
            if (finished || mediaTimer) return;

            // The media validator allows files up to 15 minutes. Do not cap
            // the watchdog at 10 minutes, otherwise longer audio is cut short.
            const fallbackMs = 15 * 60 * 1000;
            const playbackMs = ms > 0 ? ms : fallbackMs;
            // Batch 32: the adapter ends the call on audio_finished (2s
            // after the media ends); this watchdog is only the backup for
            // silent video / a missed audio_finished, so 5s of grace is
            // enough (was 15s — the Dec 24 .vcall outlived its 21.1s
            // video by ~15s because of it).
            mediaTimer = setTimeout(() => {
                void safeHangup(ms > 0 ? 'media duration elapsed' : 'maximum call duration reached');
            }, playbackMs + 5000);

            console.log(`⏱️ ${label}: playback watchdog armed for ${Math.ceil(playbackMs / 1000)}s`);
        } catch (error) {
            console.log(`⚠️ ${label}: duration check failed:`, error?.message || error);
            if (!finished && !mediaTimer) {
                mediaTimer = setTimeout(() => {
                    void safeHangup('maximum call duration reached');
                }, 15 * 60 * 1000);
            }
        } finally {
            mediaTimerStarting = false;
        }
    };

    call.on('connected', () => {
        void startMediaTimer();
    });

    call.on('ended', () => {
        finished = true;
        clearTimers();
    });

    // Answered-but-stuck-on-Connecting watchdog: ringing fired (preaccept)
    // but the call never became Active (relay/media never opened).
    if (!startNow) {
        call.once('ringing', () => {
            setTimeout(() => {
                if (!finished && call.state !== undefined && Number(call.state) !== 6) {
                    const st = Number(call.state);
                    console.log(`⚠️ ${label}: ${st === 5 ? 'answered but media path never opened' : 'ringing but never connected'} (state=${st}) — relay/media path did not open`);
                }
            }, 45000).unref?.();
        });
        // Poll for accept (states 4/5): cancel the 90s answer timer once the
        // callee answers — only media/relay failure should end it after that.
        watchCallState(call, (state) => {
            if (finished) return;
            if (state === 4 || state === 5) {
                console.log(`📞 ${label}: answered (state=${state}) — waiting for media/relay`);
                if (answerTimer) { clearTimeout(answerTimer); answerTimer = null; }
            }
        });
    }
    // If the remote party never answers, release the call slot.
    if (!startNow) {
        answerTimer = setTimeout(() => {
            void safeHangup('answer timeout (90s)');
        }, 90 * 1000);
    } else {
        void startMediaTimer();
    }
}
// Incoming-call playback is handled by the Dnuz VoIP adapter in the VoIP
// phase (lib/dnuz-voip.js). Until then there is no incoming-call handler:
// calls ring unanswered and .vcall/.acall fail fast with an honest error.
// (The old playlist feeder — deleted with the old VoIP system.)

// ================= SESSION =================
const SESSION_DIR = process.env.SESSION_DIR || (fs.existsSync('./auth_baileys/creds.json') ? './auth_baileys' : './session');
const SESSION_SRC = path.join(SESSION_DIR, '.session.src');
const Session = mongoose.models.Session || mongoose.model('Session', new mongoose.Schema({
    sessionId: { type: String, unique: true },
    data: { type: Object, default: {} },
    src: { type: String, default: '' },
}, { minimize: false, collection: 'sessions', autoIndex: false }));
let CURRENT_SRC = '';

async function getSavedSession() {
    if (!dbOn()) return null;
    try {
        const st = await Session.findOne({ sessionId: SESSION_KEY });
        // saveSession stores an encryption envelope ({__encrypted|__plaintext}),
        // not a raw filename map; accept both (legacy raw docs included).
        const data = st?.data;
        const usable = data && (data['creds.json'] || data.__encrypted || data.__plaintext);
        return usable ? st : null;
    } catch (e) {
        // A MongoDB query throwing here (Atlas blip, Mongoose buffer
        // timeout after a mid-run drop) must not become an unhandled
        // rejection that kills the worker — fall back to the config
        // sessionId instead.
        console.log(`${SESSION_LABEL} ⚠️ Could not read saved session from MongoDB (${e.message}) — using config sessionId.`);
        return null;
    }
}

async function restoreSession(st) {
    if (!st) return false;
    validateSessionDir(SESSION_DIR);
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    // Decrypt the session envelope if it was stored encrypted (S6).
    let data = st.data;
    try { data = decryptSessionData(st.data); } catch (e) { console.log('❌ Session decrypt error:', e.message); return false; }
    // Sanitise filenames from MongoDB: only basenames ending in .json are
    // written, so a poisoned record can never path-traverse out of SESSION_DIR.
    for (const f in data) {
        const name = path.basename(String(f));
        if (!name.endsWith('.json') || name !== String(f)) continue;
        fs.writeFileSync(path.join(SESSION_DIR, name), data[f]);
    }
    console.log('✅ Session restored from MongoDB');
    return true;
}

async function saveSession() {
    if (!dbOn()) return;
    if (saveInFlight) {
        debouncedSave();
        return;
    }
    try {
        if (!fs.existsSync(SESSION_DIR)) return;
        const data = {};
        for (const f of fs.readdirSync(SESSION_DIR)) {
            const full = path.join(SESSION_DIR, f);
            if (fs.statSync(full).isFile() && f.endsWith('.json')) data[f] = fs.readFileSync(full, 'utf-8');
        }
        const digest = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
        if (digest === lastSavedDigest) return;
        // Avoid hammering MongoDB while credentials are rotating rapidly.
        if (Date.now() - lastSaveAt < 10000) { debouncedSave(); return; }
        saveInFlight = true;
        // Encrypt the session at rest in MongoDB (S6); plaintext only when
        // SESSION_ENCRYPTION_KEY is unset, with a warning logged by the helper.
        const stored = encryptSessionData(data);
        await Session.findOneAndUpdate(
            { sessionId: SESSION_KEY },
            { $set: { data: stored, src: CURRENT_SRC, updatedAt: new Date() } },
            { upsert: true, setDefaultsOnInsert: true }
        );
        lastSavedDigest = digest;
        lastSaveAt = Date.now();
        if (Date.now() - lastSaveLogAt >= 600000) {
            console.log('💾 Session saved to MongoDB');
            lastSaveLogAt = Date.now();
        }
    } catch (e) {
        console.log('Session save error:', e.message);
    } finally {
        saveInFlight = false;
    }
}

let saveTimer;
let saveInFlight = false;
let lastSavedDigest = '';
let lastSaveAt = 0;
let lastSaveLogAt = 0;
const debouncedSave = () => {
    // Use a bounded trailing throttle, not a pure debounce: continuous Signal
    // key traffic must not postpone MongoDB persistence forever.
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void saveSession();
    }, 5000);
};

async function wipeSession() {
    validateSessionDir(SESSION_DIR);
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    fs.rmSync(SESSION_SRC, { force: true });
    if (dbOn()) await Session.deleteOne({ sessionId: SESSION_KEY }).catch(() => {});
}

// ================= VOIP =================
// Dnuz VoIP adapter (lib/dnuz-voip.js) driving @dnuzi/baileys 0.2.3's
// built-in Voip engine — no wrtc relay, no tcToken, no native module
// beyond ffmpeg/ffprobe. One adapter per socket; a reconnect creates a
// fresh adapter (and ends the stale one) — see the close handler.
// Incoming offers arrive ONLY through the adapter's onIncoming()
// (blocklist + call-mode filter run there first); `sock.ev.on('call')`
// below handles termination notices only — answering from both would
// double-handle the same offer.
const handled = new Set();      // calls already played / playing (prevents duplicates)
const accepting = new Set();
const seenIncoming = createOfferDeduper(60000); // batch 27: duplicate-offer dedupe (run #995 logged 008BB0FA twice)
let VOIP = null;                // current Dnuz VoIP adapter (set by setupVoip)
let SCREENER = null;            // Sinhala AI call screener (set after VoIP setup)
let voipInitPromise = null;     // resolves only after the VoIP adapter is ready
let voipRetryTimer = null;      // retries VoIP setup 60s after a failure (C4)
let dialStartQueue = Promise.resolve(); // serialize call-slot checks so parallel targets cannot race

function getActiveVoipCalls(voip) {
    // The adapter tracks live calls in its own Set; up to
    // maxConcurrentCalls can be live.
    return typeof voip?.activeCount === 'function' ? voip.activeCount() : 0;
}

async function waitForVoipSlot(voip, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (VOIP !== voip) throw new Error('WhatsApp VoIP connection changed; retry the command.');
        const active = getActiveVoipCalls(voip);
        if (active < MAX_CONCURRENT_CALLS) return;
        await sleep(500);
    }
    const active = getActiveVoipCalls(voip);
    throw new Error(`Call slots are still full (${active}/${MAX_CONCURRENT_CALLS}). A call is still active or has not emitted its ended event; check the call logs and connection.`);
}

function queueVoipDial(voip, number, file, kind) {
    const task = dialStartQueue.then(async () => {
        await waitForVoipSlot(voip);
        if (VOIP !== voip) throw new Error('VoIP connection changed before dialing.');
        // Adapter call: the media file (and video track for .vcall) comes
        // from the same converted file; the adapter plays the playlist in
        // order and hangs up when it ends (autoEnd) or the watchdog hangs up.
        return voip.call(number, file, kind);
    });
    dialStartQueue = task.then(() => undefined, () => undefined);
    return task;
}

function markCallEnded(callId, reason = '') {
    if (!callId) return;
    console.log('📴 Call ended', callId, '| reason:', reason || '');
    endedCalls.add(callId);
    waiters.get(callId)?.();
    waiters.delete(callId);
    if (endedCalls.size > 500) endedCalls.delete(endedCalls.values().next().value);
}

// Answer incoming one-to-one calls and play the configured/.tourl media
// through the VoIP adapter (acceptIncoming returns a PendingCall shim;
// playIncoming swaps real media in — see lib/dnuz-voip.js).
async function answerIncoming(voip, sock, callInfo) {
    const callId = callInfo.id;
    const from = callInfo.from || callInfo.chatId;
    const isVideo = callInfo.isVideo === true;
    if (handled.has(callId) || accepting.has(callId)) return;
    accepting.add(callId);
    let call = null;
    try {
        if (endedCalls.has(callId)) return;
        // Batch 27: acceptIncoming() returns a PendingCall SYNCHRONOUSLY
        // while the library accept still runs async inside it — the old
        // code logged the accepted line here before the library accept
        // had resolved, and then converted media for calls that failed
        // ("cannot be accepted right now", run #995). Await the real
        // outcome FIRST: on failure, log the true reason and return
        // without converting or playing anything.
        call = voip.acceptIncoming({ id: callId, from, isVideo });
        handled.add(callId);
        call.once('ended', reason => markCallEnded(callId, reason));
        const outcome = await awaitPendingAccept(call, 15000);
        if (!outcome.ok) {
            console.log('❌ Incoming call could not be accepted:', callId, '-', outcome.reason);
            return;
        }
        console.log('✅ Incoming call accepted:', callId);

        // Answer immediately on silence/black; real media is swapped in
        // below once prepared, so a slow conversion never leaves the
        // caller ringing.
        const latest = getLatestCallMedia(SESSION_KEY)?.file || '';
        // Batch 13: the WhatsApp-set default is the first candidate — an
        // incoming call must play the default the owner set, not just the
        // latest .tourl save or the static config URL.
        const saved = await getSavedDefaultMedia();
        const savedUrl = isVideo ? saved.videoUrl : saved.audioUrl;
        const configured = isVideo ? VIDEO_URL : AUDIO_URL;
        const candidates = [...new Set([savedUrl, latest, configured].filter(Boolean))];
        let prepared = null;
        const errors = [];
        for (const candidate of candidates) {
            try {
                prepared = await prepareMedia(candidate, isVideo);
                console.log('📦 Incoming call media ready:', prepared.kind, path.basename(prepared.file));
                break;
            } catch (error) {
                errors.push(error?.message || String(error));
                console.log('⚠️ Incoming call media candidate failed:', error?.message || error);
            }
        }

        if (!prepared) {
            const mediaType = isVideo ? 'video' : 'audio';
            const hint = candidates.length
                ? 'Saved .tourl media and configured URL were both unavailable or invalid.'
                : 'Reply to audio/video and send .tourl, or configure DEFAULT_AUDIO_URL / DEFAULT_VIDEO_URL.';
            const reason = `Incoming ${mediaType} call answered, but playback media is unavailable. ${hint} ${errors.join(' | ')}`;
            console.log('⚠️', reason);
            try { await sock.sendMessage(from, { text: `${texts.fail}\n${reason}\n\n${texts.footer}` }); } catch {}
            await voip.hangup(callId).catch(() => {});
            return;
        }

        if (endedCalls.has(callId) || call._ended) return;
        if (isVideo && prepared.kind !== 'video') {
            console.log('⚠️ Video playback media is not video; refusing silent audio-only downgrade.');
            try { await sock.sendMessage(from, { text: `${texts.fail}\n\n${texts.footer}` }); } catch {}
            await voip.hangup(callId).catch(() => {});
            return;
        }

        voip.playIncoming(call, prepared.file, isVideo);
        console.log('▶️ Playing incoming call media:', callId, prepared.kind);
        // Batch 32: the adapter ends the call on audio_finished (2s after
        // the media ends); this race is only a watchdog for silent media
        // / a missed audio_finished. (The old comment said "Playlist end
        // closes the call" — wrong on this path, which never uses a
        // playlist: accept plays 'silence' and playIncoming swaps media
        // in via loadAudio/loadVideo.) Known media gets duration + 8s;
        // unknown duration keeps the 30s floor. Was max(30, duration) +
        // 20s — the Dec 24 incoming call outlived its 22s audio by ~29s
        // because of it.
        const watchdogMs = (Number(prepared.duration) > 0 ? Number(prepared.duration) : 30) * 1000 + 8000;
        await Promise.race([call.waitForEnd(), sleep(watchdogMs)]);
        if (!call._ended) await voip.hangup(callId).catch(() => {});
    } catch (e) {
        console.log('❌ Incoming call error:', e?.message || e);
        try {
            if (call) await voip.hangup(callId);
            else await voip.reject(callId, from);
        } catch {}
        try {
            await sock.sendMessage(from, {
                text: `${texts.fail}\n${e?.message || 'Unknown call error'}\n\n${texts.footer}`
            });
        } catch {}
    } finally {
        accepting.delete(callId);
        setTimeout(() => handled.delete(callId), 60000);
    }
}

// UDP self-test: VoIP media (DTLS/SCTP/RTP) needs outbound UDP to the
// WhatsApp relay. Sandboxed/cloud hosts often block it — when blocked, a
// call dials fine but the phone shows "reconnecting" and the call drops,
// because the DTLS media handshake can never complete. This test runs
// once at VoIP setup and logs the verdict, so the cause is visible in
// the Actions log instead of a mystery "reconnecting".
async function testUdpConnectivity() {
    try {
        const dgram = await import('node:dgram');
        const sock = dgram.createSocket('udp4');
        const req = Buffer.alloc(20);
        req.writeUInt16BE(0x0001, 0); // STUN Binding Request
        req.writeUInt16BE(0x0000, 2);
        req.writeUInt32BE(0x2112A442, 4); // magic cookie
        crypto.randomFillSync(req, 8, 12);
        const ok = await new Promise((resolve) => {
            const done = (v) => { clearTimeout(timer); try { sock.close(); } catch {} resolve(v); };
            const timer = setTimeout(() => done(false), 5000);
            sock.once('message', () => done(true));
            sock.once('error', () => done(false));
            sock.send(req, 19302, 'stun.l.google.com', (err) => { if (err) done(false); });
        });
        if (ok) {
            console.log(`${SESSION_LABEL} ✅ UDP OK — outbound UDP reachable, VoIP media path can open`);
        } else {
            console.log(`${SESSION_LABEL} ⚠️ UDP BLOCKED — outbound UDP got no response in 5s. VoIP calls will dial but the phone shows "reconnecting" and the call drops, because the DTLS media handshake can never complete. Run the bot on a host with working UDP (a VPS) for VoIP calls.`);
        }
    } catch (e) {
        console.log(`${SESSION_LABEL} ⚠️ UDP self-test failed:`, e?.message || e);
    }
}

async function setupVoip(sock) {
    // The VoIP adapter (lib/dnuz-voip.js) drives the Dnuz VoIP engine
    // (@dnuzi/baileys/voip — Voip/VoipController, no @roamhq/wrtc relay,
    // no tcToken, no native module beyond ffmpeg/ffprobe). Setup failure
    // is caught + retried by the 60s timer. index.js only drives the
    // adapter through onIncoming/acceptIncoming.
    // (V1 config.js has no `voip:` block — the old one was removed with
    // the old VoIP system — so resolution is the adapter default 480p
    // and debug comes from VOIP_DEBUG env, not config.)
    fs.mkdirSync(process.env.TMP_DIR || './tmp', { recursive: true });
    // Fire-and-forget: the verdict lands in the log, it never blocks VoIP.
    void testUdpConnectivity();
    const voip = await createVoipAdapter(sock, {
        ffmpegPath: FFMPEG,
        ffprobePath: FFPROBE,
        debug: String(process.env.VOIP_DEBUG || '').toLowerCase() === 'debug',
        // Batch 26: per-session VoIP settings keys (god-voip-md-N) so one
        // session's .set-audio/.set-video/.set-default never overwrites
        // another session's default in the shared settings collection.
        sessionKey: SESSION_KEY,
        // Honour the configured call limit (CALL_LIMIT env, cap 50).
        maxConcurrentCalls: MAX_CONCURRENT_CALLS,
        callResolution: '480p',
        // Default media URLs for .accept / .vcall-play / .vidcall-play
        // when no URL is given (persisted settings override these).
        audioUrl: AUDIO_URL,
        videoUrl: VIDEO_URL,
    });
    VOIP = voip;
    console.log(`${SESSION_LABEL} 📡 VoIP listening (Zero MD)`);
    console.log('BOT_STATE=online');
    console.log('🎞️ Media loader ready (on-demand; saved uploads preferred).');

    // Sinhala AI call screener: answers unknown callers with a Sinhala
    // prompt, records + transcribes their reply, and asks the owner what
    // to do. OFF by default; owner enables it with `.screen on`.
    // Persisted in MongoDB (Setting `callScreen`) with a file fallback,
    // mirroring setCallOn.
    try {
        SCREENER = createCallScreener({
            sock, voip, config,
            ownerJid: OWNERS[0] ? `${OWNERS[0]}@s.whatsapp.net` : null,
            ffmpegPath: FFMPEG,
            tmpDir: process.env.TMP_DIR || './tmp',
            getEnabled: async () => {
                if (dbOn()) {
                    const st = await Setting.findOne({ key: 'callScreen' });
                    return !!st?.value;
                }
                if (fs.existsSync(SETTINGS_FILE)) {
                    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
                    return !!j.callScreen;
                }
                return false;
            },
            setEnabled: async (v) => {
                if (dbOn()) {
                    await Setting.findOneAndUpdate({ key: 'callScreen' }, { value: v }, { upsert: true });
                } else {
                    fs.mkdirSync('./data', { recursive: true });
                    const current = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
                    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, callScreen: v }, null, 2));
                }
            },
        });
        await SCREENER.loadEnabled();
        console.log(`${SESSION_LABEL} 📞 Call screener ready (screening ${SCREENER.isEnabled() ? 'ON' : 'OFF'} — owner enables with .screen on)`);
    } catch (e) {
        console.log(`${SESSION_LABEL} ⚠️ Call screener failed to start:`, e?.message || e);
        SCREENER = null;
    }

    // Incoming offers — the ONLY offer path — arrive through the
    // adapter's onIncoming(). The adapter normalises the engine's
    // offer into its own shape ({ id, caller/from, isVideo, isGroup,
    // groupJid }) and enforces the blocklist + call-mode filter before
    // forwarding; the handler below accepts BOTH shapes, so a
    // pass-through adapter shape also works. `sock.ev.on('call')` ALSO
    // fires an 'offer' for the same call (Dnuz emits 'call' from
    // messages-recv.js), so the ev handler below handles ONLY
    // terminate/reject/timeout and IGNORES offers; answering from both
    // would double-handle (and the second accept would fail: the offer
    // stops ringing once the first accept starts). The adapter's
    // acceptIncoming() answers on silence (see lib/dnuz-voip.js).
    voip.onIncoming(async (incoming) => {
        try {
            const callId = incoming?.callId ?? incoming?.id;
            if (!callId) return;
            // Batch 27: the library can emit the same offer twice (run #995
            // logged the INCOMING line twice for 008BB0FA) — drop the
            // duplicate before anything logs or answers.
            if (seenIncoming.isDuplicate(callId)) {
                console.log('⏭️ Duplicate offer ignored:', callId);
                return;
            }
            const from = incoming?.jid ?? incoming.caller ?? incoming.from;
            // Batch 27: per-offer instrumentation — the offer stanza
            // carries no callee/target JID, so this line is what names,
            // per session, which sessions received the same callId (the
            // run #995 dual-accept). Send it back on the next live call.
            let managerActive = '?';
            try {
                const engine = voip.getEngineState?.();
                if (engine) managerActive = engine.managerCalls.filter((c) => !c.ended && !c.acceptBlocked).length;
            } catch {}
            console.log(formatOfferLog({ sessionKey: SESSION_KEY, ourJid: sock.user?.id, offer: incoming, managerActive, maxCalls: MAX_CONCURRENT_CALLS }));
            // Group calls are intentionally never auto-accepted.
            if (incoming.isGroup || incoming.groupJid || String(from || '').endsWith('@g.us')) {
                console.log('⏭️ Group call ignored (one-to-one calls only):', callId);
                try { await voip.reject(callId, from); } catch {}
                return;
            }
            if (!CALL_ON) {
                console.log('⏸️ auto call OFF → ignore:', from);
                return;
            }
            // Batch 29: per-number auto-answer OFF — a listed number's
            // call rings unanswered (NOT rejected, unlike the blocklist,
            // which the adapter wrapper already enforced before this
            // handler ran — a blocked number never reaches here). The
            // match is on the caller's PN (callerPn, resolved by the
            // library from the offer stanza), falling back to the raw
            // offer JID digits.
            const callerNum = cleanNoAnswerNum(incoming?.callerPn || from);
            if (callerNum && isNoAnswerNumber(callerNum)) {
                console.log('⏸️ auto-answer OFF for this number → ignore:', from);
                return;
            }
            if (getActiveVoipCalls(voip) >= MAX_CONCURRENT_CALLS) {
                console.log('⏭️ Call slot busy; rejecting incoming call:', callId);
                try { await voip.reject(callId, from); } catch {}
                return;
            }
            console.log(`📞 INCOMING one-to-one ${incoming.isVideo ? 'video' : 'audio'} call | ${from}`);
            const callInfo = {
                id: callId, from, chatId: from,
                isVideo: incoming.isVideo === true,
                isGroup: incoming.isGroup === true, groupJid: incoming.groupJid,
            };
            // Sinhala AI call screener: unknown callers get the Sinhala
            // prompt + transcription flow instead of the normal
            // auto-answer media playback.
            if (SCREENER?.shouldScreen(from)) {
                console.log(`📞 Screening incoming call | ${from}`);
                await SCREENER.screenCall(callInfo);
                return;
            }
            await answerIncoming(voip, sock, callInfo);
        } catch (error) {
            console.log('Call event error:', error?.message || error);
        }
    });

    // Termination notices only — offers are handled above via onIncoming.
    sock.ev.on('call', async (calls) => {
        for (const callInfo of calls || []) {
            try {
                const callId = callInfo.id;
                if (!callId) continue;
                if (['terminate', 'reject', 'timeout'].includes(callInfo.status)) {
                    markCallEnded(callId, callInfo.status);
                }
                // status 'offer' is intentionally ignored here (see above).
            } catch (error) {
                console.log('Call event error:', error?.message || error);
            }
        }
    });

    return voip;
}

// ================= MANUAL CALLS (.vcall / .acall) =================
// Dnuz dial path (VoIP phase): media resolution is real (command link >
// latest .tourl > saved default > config link, converted once) and the
// dial goes through the Dnuz VoIP adapter (dialPrepared / dialGroup).
// No outgoing-call cooldown (removed at the user's explicit order —
// a failed attempt must never block the next redial); capacity is
// guarded separately by waitForVoipSlot (maxConcurrentCalls live).
const isHttpUrl = (u) => /^https?:\/\/\S+$/i.test(u || '');

async function waitForVoip() {
    const readyDeadline = Date.now() + 30000;
    while (!VOIP && Date.now() < readyDeadline) {
        if (voipInitPromise) { try { await Promise.race([voipInitPromise, sleep(1000)]); } catch {} }
        else await sleep(500);
    }
    if (!VOIP) throw new Error('VoIP did not initialize. Check the logs for "Voip setup error" or "Voip listening".');
    return VOIP;
}

// The WhatsApp-set default media (.set-audio/.set-video), read from the
// adapter's MongoDB-backed settings — NOT the static AUDIO_URL /
// VIDEO_URL constants. The adapter loads its saved settings from MongoDB
// non-blocking at boot, so await that load (bounded 3 s) before reading.
// Returns '' for both when the adapter is not up yet; callers fall back
// to the static config constants. (V2 batch 13.)
async function getSavedDefaultMedia() {
    try {
        const voip = VOIP;
        if (!voip) return { audioUrl: '', videoUrl: '' };
        await voip.awaitSettingsLoaded?.(3000);
        const s = voip.getSettings?.() || {};
        return {
            audioUrl: typeof s.audioUrl === 'string' ? s.audioUrl.trim() : '',
            videoUrl: typeof s.videoUrl === 'string' ? s.videoUrl.trim() : '',
        };
    } catch {
        return { audioUrl: '', videoUrl: '' };
    }
}

// Pick the media source (command link > latest .tourl > saved default > config link) and convert it ONCE.
// Audio always ends up as .ogg, video as .mp4 - whatever the original extension was.
async function resolveDialMedia(kind, url) {
    let source = url; let sourceLabel = 'command URL';
    if (!source) {
        // Batch 14: the latest .tourl save wins over the saved default.
        // A .tourl save is an explicit "use THIS media next" from the owner;
        // the saved default is the fallback when no .tourl media exists.
        // (Before this, .tourl was consulted only when BOTH the saved default
        // and the config link were empty, so a saved default silently made
        // every .tourl save a no-op — the card's promise was false.)
        const latest = getLatestCallMedia(SESSION_KEY);
        if (latest?.file) { source = latest.file; sourceLabel = 'latest .tourl local media'; }
        else {
            const saved = await getSavedDefaultMedia();
            const savedUrl = kind === 'video' ? saved.videoUrl : saved.audioUrl;
            const configured = savedUrl || (kind === 'video' ? VIDEO_URL : AUDIO_URL);
            if (configured) { source = configured; sourceLabel = savedUrl ? 'saved default media URL' : 'config.js media URL'; }
            else throw new Error(`Set ${kind === 'video' ? 'videoUrl' : 'audioUrl'} in config.js or save .tourl media.`);
        }
    }
    if (!isHttpUrl(source) && !fs.existsSync(source)) throw new Error('Media source not found. Send .tourl again.');
    console.log('[MEDIA] Source:', sourceLabel);
    const prepared = await prepareMedia(source, kind === 'video');
    const size = fs.statSync(prepared.file).size;
    const limit = (kind === 'video' ? 50 : 20) * 1024 * 1024;
    if (size > limit) throw new Error(`Converted ${kind} media is ${(size / 1048576).toFixed(1)} MB (limit ${limit / 1048576} MB). Use a shorter file.`);
    return prepared;
}

// Convert several command URLs into a playlist (max 5 items — each item is
// downloaded + converted, so the cap bounds the wait before dialling).
async function resolveDialPlaylist(kind, urls) {
    const list = [...new Set(urls)].slice(0, 5);
    const items = [];
    for (const url of list) {
        const prepared = await prepareMedia(url, kind === 'video');
        const size = fs.statSync(prepared.file).size;
        const limit = (kind === 'video' ? 50 : 20) * 1024 * 1024;
        if (size > limit) throw new Error(`Converted ${kind} media is ${(size / 1048576).toFixed(1)} MB (limit ${limit / 1048576} MB). Use a shorter file.`);
        items.push(prepared);
    }
    console.log('[MEDIA] Source: command playlist (' + items.length + ' items)');
    return items;
}

async function dialPrepared(kind, number, prepared, sock = null) {
    await waitForVoip();
    console.log(`📞 Starting outgoing ${kind} call to ${number}`);
    const voip = VOIP;
    // `prepared` is one converted item, or an ARRAY of them (a playlist —
    // several command URLs). A playlist dials once and the adapter plays
    // the items in order in that same call.
    const items = Array.isArray(prepared) ? prepared : [prepared];
    if (kind === 'video' && items.some(item => item.kind !== 'video')) {
        throw new Error('Video call requires MP4 video files; media conversion did not produce video.');
    }
    const media = items.length === 1 ? items[0].file : items.map(item => item.file);
    const totalDurationMs = items.reduce((sum, item) => sum + Math.max(0, Number(item.duration) || 0) * 1000, 0);
    const call = await queueVoipDial(voip, number, media, items[0].kind);
    const callId = call?.callId ?? call?.id;
    console.log('📡 VOIP.call returned:', callId || 'no callId', '| target:', call?.target || number, items.length > 1 ? `| playlist(${items.length} items)` : '');
    if (!callId) throw new Error('VOIP.call() did not return a callId; inspect VOIP call_error logs.');
    watchCall(call, `manual ${kind}`);
    call.on('ringing', () => console.log(`📳 ${kind} call is ringing:`, callId));
    call.on('connected', () => console.log(`✅ ${kind} call connected:`, callId));

    call.on('ended', reason => console.log(`📴 ${kind} call ended:`, reason || ''));
    call.on('error', error => console.error(`❌ ${kind} call error:`, error?.message || error));
    await armAutoHangup(call, items[0].file, `manual ${kind} ${callId}`, false, totalDurationMs > 0 ? totalDurationMs : null);
    return call;
}

// kept for plugins / backwards compatibility
async function dialOut(kind, number, url) {
    return dialPrepared(kind, number, await resolveDialMedia(kind, url));
}

// Group multi-dial (.gcall plugin): Dnuz has NO true group-call API,
// so callGroup() dials every group member as a separate 1:1 call
// (see lib/dnuz-voip.js) — members do NOT hear each other. The
// per-member outcome lives on call.results. Same conversion / limits
// as one-to-one manual calls.
async function dialGroup(groupJid, url) {
    const voip = await waitForVoip();
    if (getActiveVoipCalls(voip) >= MAX_CONCURRENT_CALLS) {
        throw new Error('A call is already active; wait for it to end first.');
    }
    const kind = /\.(mp4|mov|webm|mkv)(\?|$)/i.test(String(url || '')) ? 'video' : 'audio';
    const prepared = await resolveDialMedia(kind, url);
    const call = await voip.callGroup(groupJid, prepared.file, prepared.kind);
    const callId = call?.callId ?? call?.id;
    if (!callId) throw new Error('Group call did not return a callId.');
    // Multi-dial: if the handle came back without a live call attached
    // (all members failed), fail loudly instead of reporting a started
    // call. The per-target result lives on call.results.
    if (call.results && !call.results.some(r => r.call)) {
        const firstErr = call.results.find(r => r.error)?.error;
        throw new Error('No group member could be dialled' + (firstErr ? `: ${firstErr.message || firstErr}` : '.'));
    }
    watchCall(call, 'group call');
    call.on('ringing', () => console.log('📳 Group call is ringing:', callId));
    call.on('connected', () => console.log('✅ Group call connected:', callId));
    call.on('error', error => console.error('❌ Group call error:', error?.message || error));
    call.once('ended', reason => { console.log('📴 Group call ended:', reason || ''); markCallEnded(callId, reason); });
    await armAutoHangup(call, prepared.file, `group call ${callId}`);
    return call;
}

async function handleDial(sock, m, jid, kind, rawArgs, reply) {
    // No outgoing-call cooldown: the old 30s MANUAL_DIAL_COOLDOWN_MS was
    // REMOVED at the user's explicit order (v2 batch 11). It armed on
    // EVERY handleDial entry — before number validation, before the
    // audioUrl check, before any dial — so a FAILED attempt blocked the
    // next redial even though no call was ever placed. There is now no
    // wait between dials. (Capacity is still guarded separately:
    // waitForVoipSlot refuses only while maxConcurrentCalls are live.)
    const label = kind === 'video' ? 'Video' : 'Audio';
    // .vcall is the VIDEO call (as before — batch 25 had flipped it to
    // voice; reverted batch 26 at the user's word, Dec 22 ~11:52).
    const cmd = kind === 'video' ? 'vcall' : 'videocall';
    const input = rawArgs.join(' ').trim();
    // Strip ALL media URLs FIRST, then parse numbers from the remainder:
    // a URL's digits (ports, paths, query strings) must never be mistaken
    // for phone numbers. Several URLs = a playlist: the adapter
    // plays them in order in one call (max 5, see resolveDialPlaylist).
    const urls = [...new Set(input.match(/https?:\/\/\S+/gi) || [])];
    let numberPart = input;
    for (const u of urls) numberPart = numberPart.replace(u, ' ');
    numberPart = numberPart.trim();
    const numbers = [...new Set([...numberPart.matchAll(/\+?\d[\d\s-]{6,17}\d/g)].map(x => clean(x[0])))];
    const residue = numberPart.replace(/[()+\s,;\d-]/g, '');
    if (residue || numbers.length < 1 || numbers.length > MAX_CONCURRENT_CALLS || numbers.some(n => n.length < 8 || n.length > 15)) {
        await reply(`❌ *Wrong number format.* _Give 1 to \`${MAX_CONCURRENT_CALLS}\` numbers._

*Examples:*
\`${prefix}${cmd} 94771234567\`
\`${prefix}${cmd} 94771234567,94777654321\`
\`${prefix}${cmd} 94771234567 94777654321 https://site.com/any-audio-link\`
\`${prefix}${cmd} 94771234567 <url1> <url2> — playlist (up to 5 links, plays in order)\`

${texts.footer}`);
        return;
    }
    const latest = getLatestCallMedia(SESSION_KEY);
    const saved = await getSavedDefaultMedia();
    const configuredDefault = (kind === 'video' ? saved.videoUrl : saved.audioUrl)
        || (kind === 'video' ? VIDEO_URL : AUDIO_URL);
    if (!urls.length && !configuredDefault && !latest?.file) return reply(`❌ Set ${kind === 'video' ? 'videoUrl' : 'audioUrl'} in config.js, give a link, or save .tourl media.`);

    // Send ONE status message and edit it as the batch progresses.
    // This avoids flooding the chat with one WhatsApp message per target.
    let statusMessage;
    const statusText = (stage, lines = []) => [
        `╭━━〔 ✦ ${label.toUpperCase()} CALLS 〕━━╮`,
        '',
        `📡 *Status:* \`${stage}\``,
        `👥 *Targets:* \`${numbers.length}\``,
        `✅ *Processed:* \`${lines.length}/${numbers.length}\``,
        '',
        ...numbers.map((number, index) => {
            const result = lines[index];
            return result ? result : `⏳ \`+${number}\` — _waiting_`;
        }),
        '',
        texts.footer,
    ].join('\n');
    const updateStatus = async (stage, lines = []) => {
        const text = statusText(stage, lines);
        if (!statusMessage) {
            statusMessage = await reply(text);
            return;
        }
        try {
            await sock.sendMessage(jid, { text, edit: statusMessage.key });
        } catch (error) {
            // Keep the original status message as the single source of truth.
            console.log('[CALL STATUS EDIT] Could not edit status message:', error?.message || error);
        }
    };

    await updateStatus('Preparing media…');

    let prepared;
    try { prepared = urls.length > 1 ? await resolveDialPlaylist(kind, urls) : await resolveDialMedia(kind, urls[0]); }
    catch (e) {
        await updateStatus(`Media preparation failed: ${e.message}`);
        return;
    }

    const lines = numbers.map(number => `⏳ \`+${number}\` — _waiting_`);
    const activeCalls = new Set();
    let finishedCount = 0;
    let batchFinished = false;
    const finishBatchIfReady = async () => {
        if (batchFinished && finishedCount >= numbers.length) {
            await updateStatus('Completed', lines);
        }
    };
    const setTargetStatus = async (index, value, terminal = false) => {
        lines[index] = value;
        if (terminal && !lines[index].startsWith('⏳')) finishedCount++;
        await updateStatus(batchFinished ? 'Call updates' : `Calling · ${activeCalls.size} active`, lines);
        await finishBatchIfReady();
    };

    await updateStatus('Starting calls…', lines);
    for (let index = 0; index < numbers.length; index++) {
        const number = numbers[index];
        try {
            const call = await Promise.race([
                dialPrepared(kind, number, prepared, sock),
                sleep(VOIP_SLOT_TIMEOUT_MS).then(() => { throw new Error('Call slot wait timed out after 30s'); }),
            ]);
            activeCalls.add(call);
            let terminal = false;
            const setLive = async (value, isTerminal = false) => {
                if (terminal) return;
                lines[index] = value;
                if (isTerminal) {
                    terminal = true;
                    activeCalls.delete(call);
                    finishedCount++;
                }
                await updateStatus(batchFinished ? 'Call updates' : `Calling · ${activeCalls.size} active`, lines);
                await finishBatchIfReady();
            };
            call.on('ringing', () => { void setLive(`📳 \`+${number}\` — _ringing_`); });
            watchCallState(call, (state) => {
                if (state === 4 || state === 5) void setLive(`📞 \`+${number}\` — _answered, connecting media…_`);
            });
            call.on('connected', () => { void setLive(`✅ \`+${number}\` — _answered / connected_`); });
            let answered = false;
            call.on('connected', () => { answered = true; });
            call.on('ended', reason => {
                const detail = String(reason?.reason || reason?.status || reason || '').toLowerCase();
                const declined = /reject|declin|busy|refus/.test(detail);
                const elsewhere = /elsewhere/.test(detail);
                const noAnswer = !answered && /timeout|no.?answer|unanswered|ended|remote_end/.test(detail);
                const label = declined ? 'declined' : elsewhere ? 'answered on another device' : noAnswer ? 'no answer' : 'ended';
                void setLive(`${declined ? '🚫' : '📴'} \`+${number}\` — _${label}${detail ? ' (' + detail.slice(0, 70) + ')' : ''}_`, true);
            });
            call.on('rejected', reason => { void setLive(`🚫 \`+${number}\` — _declined${reason ? ' (' + String(reason).slice(0, 70) + ')' : ''}_`, true); });
            call.on('declined', reason => { void setLive(`🚫 \`+${number}\` — _declined${reason ? ' (' + String(reason).slice(0, 70) + ')' : ''}_`, true); });
            call.on('error', error => { void setLive(`❌ \`+${number}\` — _${error?.message || 'call error'}_`, true); });
            await setLive(`📡 \`+${number}\` — _dialing_`);
        } catch (e) {
            await setTargetStatus(index, `❌ \`+${number}\` — _${e?.message || 'Call failed'}_`, true);
        }
    }
    batchFinished = true;
    if (finishedCount >= numbers.length) await updateStatus('Completed', lines);
    else await updateStatus('Calls in progress', lines);
}

// ================= PLUGINS =================
// Every file in ./plugins (not starting with "_") is loaded as a command.
const PLUGINS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'plugins');
const PLUGIN_LIST = [];
const REPLY_PLUGIN_LIST = []; // only plugins that handle numeric / conversational replies
const PLUGIN_MAP = new Map(); // name / alias -> plugin

async function loadPlugins() {
    if (!fs.existsSync(PLUGINS_DIR)) return;
    const files = fs.readdirSync(PLUGINS_DIR).filter(f => f.endsWith('.js') && !f.startsWith('_'));
    // Batch 10: import all plugin files in parallel, then register the
    // results in readdir order — same duplicate-command override warnings
    // and the same PLUGIN_LIST / REPLY_PLUGIN_LIST order as the old
    // sequential loop, without waiting on 85 serial imports at boot.
    const loaded = await Promise.all(files.map(async (f) => {
        try {
            const mod = await import(pathToFileURL(path.join(PLUGINS_DIR, f)).href);
            return { f, mod };
        } catch (e) {
            console.log(`❌ plugin load error (${f}):`, e.message);
            return { f, mod: null };
        }
    }));
    for (const { f, mod } of loaded) {
        if (!mod) continue;
        // A plugin file may export one command or an array of commands.
        const entries = Array.isArray(mod.default) ? mod.default : [mod.default];
        for (const p of entries) {
            if (!p?.name || typeof p.run !== 'function') {
                console.log(`⚠️ plugin skipped (needs name + run): ${f}`);
                continue;
            }
            p.name = String(p.name).toLowerCase();
            const names = [p.name, ...(p.aliases || []).map(a => String(a).toLowerCase())];
            for (const n of names) {
                if (PLUGIN_MAP.has(n)) console.log(`⚠️ plugin command "${n}" overridden by ${f}`);
                PLUGIN_MAP.set(n, p);
            }
            PLUGIN_LIST.push(p);
            if (typeof p.onMessage === 'function') REPLY_PLUGIN_LIST.push(p);
        }
    }
    console.log(`🔌 Plugins loaded: ${PLUGIN_LIST.length} (${PLUGIN_LIST.map(p => p.name).join(', ')})`);
}

// ================= COMMANDS =================
// extractCommandText lives in lib/extract-command.js (moved there so the
// tap-replay test imports the real function instead of a copy). It is
// imported at the top of this file.

const LID_PN_CACHE = new Map();
function senderNumbers(m) {
    const key = m.key || {};
    const candidates = [
        key.participant,
        key.participantAlt,
        key.participantPn,
        key.remoteJidAlt,
        key.remoteJid,
        m.participant,
        m.participantPn,
        m.sender,
        m.senderPn,
    ];
    // Only phone-number identities count for owner matching. An @lid value
    // is an opaque id, not a phone number: its digits must never be compared
    // against owner numbers (Baileys exposes the PN form as *Alt/*Pn fields).
    return [...new Set(candidates.filter(Boolean).filter(value => {
        const text = String(value);
        return !text.includes('@') || text.endsWith('@s.whatsapp.net');
    }).map(value =>
        clean(String(value).split('@')[0].split(':')[0])
    ).filter(Boolean))];
}

// Recent message cache: WhatsApp strips url/mediaKey/directPath from QUOTED media,
// so plugins (.vv / .link) need the ORIGINAL message the bot received earlier.
const MSG_CACHE = new Map();
const STATUS_CACHE = new Map();
function cacheStatus(m) {
    if (m?.key?.remoteJid !== 'status@broadcast' || !m.key?.id || !m.message) return;
    const inner = unwrapMessage(m.message);
    if (!(inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.documentMessage)) return;
    STATUS_CACHE.set(m.key.id, m);
    if (STATUS_CACHE.size > 500) STATUS_CACHE.delete(STATUS_CACHE.keys().next().value);
}
const getCachedStatus = (id) => id ? STATUS_CACHE.get(id) || null : null;
function cacheMessage(m) {
    const id = m?.key?.id;
    if (!id || !m.message) return;
    const inner = unwrapMessage(m.message);
    if (!(inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.documentMessage || inner.stickerMessage || m.message.viewOnceMessage || m.message.viewOnceMessageV2)) return;
    MSG_CACHE.delete(id);
    MSG_CACHE.set(id, m);
    if (MSG_CACHE.size > MSG_CACHE_MAX) MSG_CACHE.delete(MSG_CACHE.keys().next().value);
}
const getCachedMessage = (id) => (id ? MSG_CACHE.get(id) || null : null);

async function executeCommand(sock, m) {
    const body = extractCommandText(m.message);
    const trimmed = String(body || '').trim();
    const jid = m.key.remoteJid;
    if (!jid || jid === 'status@broadcast') return;

    // Pick up a mode change made on another session (e.g. Private synced
    // to this session by .mode) without waiting for a restart — the gate
    // below must see the current mode, not the one from startup.
    await refreshBotMode();

    // Keep URLs case-sensitive; normalize only the command name.
    const parts = trimmed.slice(prefix.length).trim().split(/\s+/);
    const name = (parts[0] || '').toLowerCase();
    const rawArgs = parts.slice(1);
    const arg = rawArgs[0]?.toLowerCase();
    const extra = rawArgs[1];

    const isCall = name === 'call' && !extra && (arg === undefined || arg === 'on' || arg === 'off');
    const isPing = (name === 'c-ping' || name === 'cping') && arg === undefined;
    // .vcall = VIDEO call, .videocall/.vidcall = video call (as before —
    // batch 25 flipped .vcall to voice per the base README; the user
    // redirected Dec 22 ~11:52: ".vcall must stay VIDEO". Reverted batch 26).
    const isVcall = ['vcall', 'videocall', 'vidcall'].includes(name);
    const isAcall = ['voicecall', 'acall'].includes(name);
    const isMode = name === 'mode';
    const isSelf = name === 'self';
    const isPublic = name === 'public';
    const plugin = PLUGIN_MAP.get(name);

    // STRICT sender: for a fromMe message the sender is the bot account
    // itself — key.remoteJid is the RECIPIENT there, not the sender, so it
    // must never be counted (a fromMe message to the owner would otherwise
    // falsely match ownerNumber). For incoming messages the sender comes
    // from senderNumbers() + LID resolution (round-trip verified).
    // (Group messages identify the sender via participant; newer Baileys
    // builds may expose the PN JID as participantAlt when the primary is
    // an LID.)
    const senders = m.key?.fromMe === true
        ? (clean(NUMBER) ? [clean(NUMBER)] : [])
        : senderNumbers(m);
    // LID-only senders: Baileys defaults to LID addressing, so the owner's
    // DM can arrive as @lid with no PN alt — then owner matching (PN-based)
    // fails and self mode silently drops every command. Resolve LID->PN
    // from the Signal store so both sessions recognise the owner again.
    try {
        if (m.key?.fromMe !== true) {
        const lidCandidates = [m.key?.participant, m.key?.participantAlt, m.key?.remoteJid, m.key?.remoteJidAlt, m.participant, m.sender]
            .filter(v => typeof v === 'string' && v.endsWith('@lid'));
        for (const lid of [...new Set(lidCandidates)]) {
            let num = LID_PN_CACHE.get(lid);
            if (num === undefined) {
                const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(lid);
                num = clean(String(pn || '').split('@')[0].split(':')[0]) || null;
                // Verify the mapping round-trips: a stale/corrupt LID store
                // can resolve a stranger's LID to the owner's (or the bot's)
                // number, which would grant owner status to a non-owner in
                // Private mode. Only distrust on a POSITIVE mismatch — if
                // the reverse lookup has no mapping at all, keep the
                // forward resolution so the owner's LID-only DM still works.
                if (num && pn) {
                    try {
                        const back = await sock.signalRepository?.lidMapping?.getLIDForPN?.(pn);
                        if (back) {
                            const backUser = clean(String(back).split('@')[0].split(':')[0]);
                            const lidUser = clean(String(lid).split('@')[0].split(':')[0]);
                            if (backUser && backUser !== lidUser) num = null;
                        }
                    } catch {}
                }
                // FIFO-evict the oldest ~500 instead of the old blunt
                // clear() (batch 10): a full clear dropped every cached
                // LID→PN mapping at once, forcing a Signal-store round-trip
                // for the next 5,000 senders.
                if (LID_PN_CACHE.size >= 5000) {
                    let evicted = 0;
                    for (const oldKey of LID_PN_CACHE.keys()) {
                        LID_PN_CACHE.delete(oldKey);
                        if (++evicted >= 500) break;
                    }
                }
                LID_PN_CACHE.set(lid, num);
            }
            if (num && !senders.includes(num)) senders.push(num);
        }
        } // end if (!fromMe)
    } catch {}

    // STRICT owner: only the configured OWNER NUMBER is owner. No fromMe,
    // no self-chat, no bot-number shortcut — those are what let a non-owner
    // session's own number pass as owner in Private mode (run #880: every
    // Session 2 command arrived as fromMe). The owner sends commands from
    // his owner number, so this single check is sufficient. The reason is
    // logged with every command so a non-owner must never show owner=true.
    // Format-tolerant match (lib/owner-match.js, v2 batch 10): exact, or a
    // suffix match where the shorter side is at least 8 digits — the old
    // exact-equality check failed when the OWNER_NUMBER secret held the
    // national format while the sender arrived international, or vice versa.
    const ownerMatch = findOwnerNumber(senders, OWNERS);
    // Extra owners (added with .addowner, stored in MongoDB) have the
    // same powers as the main owner number: they can use every
    // owner-only command, including .addowner/.delowner. The only
    // protection is the main owner number itself, which .delowner
    // always refuses to remove.
    const extraMatch = !ownerMatch && senders.find(n => isExtraOwner(n));
    const ownerReason = ownerMatch ? 'ownerNumber' : extraMatch ? 'extraOwner' : 'none';
    const isOwner = ownerReason !== 'none';
    const isMainOwner = !!ownerMatch;

    if (trimmed.startsWith(prefix)) {
        const maskNum = (n) => { const s = String(n || ''); return s.length > 4 ? s.slice(0, 2) + '…' + s.slice(-2) : s; };
        console.log(`${SESSION_LABEL} 📩 Command received: ${name || '(empty)'} | mode=${BOT_MODE} | owner=${isOwner} (${ownerReason}) | sender=${senders.map(maskNum).join(',') || '?'} | plugin=${!!plugin}`);
    }

    const isGroupChat = jid.endsWith('@g.us');
    const inAllowedChat = BOT_MODE === 'both'
        || (BOT_MODE === 'inbox' && !isGroupChat)
        || (BOT_MODE === 'group' && isGroupChat)
        || BOT_MODE === 'self';

    // Numeric replies to a CineSubz selection must be routed BEFORE the
    // mode/owner gate (C3): in self mode a non-owner's plain "2" reply was
    // dropped here, so the selection session could never complete.
    if (trimmed && !trimmed.toLowerCase().startsWith(prefix)) {
        // Numbered-reply menus (lib/call-menus.js, ported from the base):
        // a bare 1–2 digit reply from the owner picks the numbered option
        // of the pending menu for this chat and re-dispatches the picked
        // command string through the NORMAL handler, so inline commands
        // (.call on, .c-ping, ...) work too. No menu pending, a digit out
        // of range, or a non-owner digit falls through untouched, so
        // CineSubz / promptStages digit replies keep working.
        if (/^\d{1,2}$/.test(trimmed) && isOwner) {
            const picked = takeMenu(jid, Number(trimmed));
            if (picked) {
                await executeCommand(sock, { ...m, message: { conversation: picked } });
                return;
            }
        }
        // Self mode: non-owners get no response at all, not even through
        // plain-text selection replies.
        // Self mode: silently drop non-owner plain messages — no log line
        // (every group chat message was spamming the log).
        if (!isOwner && BOT_MODE === 'self') return;
        // Route plain-text selections to every plugin that owns an active
        // conversation (CineSubz and other active catalog plugins).
        const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: m });
        for (const activePlugin of REPLY_PLUGIN_LIST) {
            try {
                const handled = await activePlugin.onMessage({
                    sock, m, jid, config, prefix, reply, text: trimmed,
                    args: [], isOwner, isMainOwner,
                    getCachedMessage, getCachedStatus,
                    state: { plugins: PLUGIN_LIST, pluginCount: PLUGIN_LIST.length }
                });
                if (handled) {
                    // Reactions are cosmetic: never hold up the next command
                    // while downloading/resizing/uploading an animated sticker.
                    // Plugins that opt out (e.g. .vv) never get one.
                    if (!activePlugin.noStickerReaction) void sendResponseSticker(sock, jid, m.key);
                    return;
                }
            } catch (error) {
                console.log(`[PLUGIN REPLY ROUTER: ${activePlugin.name}]`, error?.message || error);
            }
        }
        return;
    }

    // TAP-DROPPED: a tap/pick that no handler claims is a defect, not
    // silence — log the tap kind, what it extracted and the raw paramsJson
    // so a dead button is visible in the run log instead of looking like
    // the user never tapped. Plain-text chatter stays unlogged; only
    // interactive responses are logged here.
    const knownCommand = plugin || isCall || isPing || isVcall || isAcall || isSelf || isPublic || isMode;
    if (!knownCommand) {
        const _c = unwrapMessage(m.message);
        const _kind = _c.buttonsResponseMessage ? 'buttons'
            : _c.templateButtonReplyMessage ? 'template'
            : _c.listResponseMessage ? 'list'
            : _c.interactiveResponseMessage ? 'native_flow' : '';
        if (_kind) {
            const _raw = (() => {
                try { return String(_c.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson || '').slice(0, 200); } catch { return ''; }
            })();
            console.log(`[TAP-DROPPED] kind=${_kind} extracted=${JSON.stringify(trimmed)} raw=${_raw}`);
        }
    }

    // Ignore unknown prefixed text silently. Only registered commands are executable.
    // This prevents random dot-prefixed messages from triggering misleading replies.
    if (!knownCommand) {
        return;
    }

    // Self mode: silently ignore non-owner commands. Keep a compact diagnostic
    // for prefixed commands so a missing reply can be traced to mode/owner gates.
    // The configured owner is allowed to control EVERY session regardless
    // of its self/inbox/group mode. Mode restrictions apply to non-owners only.
    // Silent commands (group management): non-owners get no response at all.
    if (!isOwner && plugin?.silent) return;
    if (!isOwner && (!inAllowedChat || BOT_MODE === 'self')) {
        // Non-owners get NO reply in ANY mode — not even a notice. The
        // block is only logged to the console, never sent to the chat.
        // (Before this, inbox/group mode sent a "🔒 Owner-only mode is
        // enabled" message into the group/inbox, which must never go out.)
        console.log(`${SESSION_LABEL} 🔒 Command blocked (mode=${BOT_MODE}, owner=false, group=${isGroupChat})`);
        return;
    }

    const publicAllowed = BOT_MODE !== 'self'
        && ((plugin && !plugin.ownerOnly) || isPing || (isCall && arg !== 'on' && arg !== 'off'));
    const allowed = isOwner || publicAllowed;
    if (!allowed) return;

    const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: m });

    if (isMode || isSelf || isPublic) {
        if (!isOwner) return;
        const requested = isMode ? rawArgs.join('').toLowerCase().replace(/\s+/g, '') : (isSelf ? 'self' : 'both');
        const aliases = { 'inbox&group': 'both', 'inbox+group': 'both', 'inboxandgroup': 'both', 'public': 'both', 'private': 'self', 'groups': 'group', 'groupsonly': 'group', 'inboxonly': 'inbox' };
        const nextMode = aliases[requested] || requested;
        const modeNames = { self: 'Private', inbox: 'Inbox Only', group: 'Groups Only', both: 'Public' };
        if (!['self', 'inbox', 'group', 'both'].includes(nextMode)) {
            // Beautiful mode card — no boxes, `code` + **bold**, Zero MD style —
            // plus BUTTONS (his instruction, 2026-12-15): the four modes as
            // quick replies on ONE Dnuz Button message, no native list/menu.
            // EVERYTHING in one message (his instruction, 2026-12-15): the
            // card text lives in the Button body — no separate card message.
            // The text card is kept only as the fallback if the button
            // send throws (the buttons render in the self-chat; the text
            // card lists every mode as a typed command, so either way he
            // can pick a mode).
            const cardBody = `📌 *Current Mode:* \`${modeNames[BOT_MODE]}\`\n\n*Pick a mode below:*\n• *Public* — \`Everyone, everywhere\`\n• *Private* — \`Owner only\`\n• *Groups Only* — \`Groups only\`\n• *Inbox Only* — \`Inbox only\``;
            try {
                const modeButtons = new Button(sock)
                    .setTitle('✨ Zero MD — Mode Config')
                    .setBody(cardBody)
                    .setFooter('▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱')
                    .reply('🌍 Public', `${prefix}mode both`)
                    .reply('🔒 Private', `${prefix}mode self`)
                    .reply('👥 Groups Only', `${prefix}mode group`)
                    .reply('📥 Inbox Only', `${prefix}mode inbox`);
                await sendButton(modeButtons, jid, m);
            } catch (e) {
                console.log('[MODE] Buttons failed, falling back to text card:', e.message);
                const card = `✨ *Zero MD — Mode Config*\n\n${cardBody}\n\n▫️ \`${prefix}mode both\` — Public\n▫️ \`${prefix}mode self\` — Private\n▫️ \`${prefix}mode group\` — Groups Only\n▫️ \`${prefix}mode inbox\` — Inbox Only\n\n▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱`;
                try { await sendReply(sock, jid, { text: card }, m); } catch {}
            }
            return;
        }
        await setBotMode(nextMode);
        const labels = { self: 'PRIVATE', inbox: 'INBOX ONLY', group: 'GROUPS ONLY', both: 'PUBLIC' };
        return reply(`✅ *Mode updated:* \`${labels[BOT_MODE]}\`\n\n📌 *Current Mode:* \`${modeNames[BOT_MODE]}\`\n\n${texts.footer}`);
    }

    if (isVcall || isAcall) {
        if (!isOwner) return reply(`${texts.ownerOnly}\n\n${texts.footer}`);
        await handleDial(sock, m, jid, isVcall ? 'video' : 'audio', rawArgs, reply);
        return;
    }

    if (plugin) {
        const ctx = {
            sock, m, jid, config, prefix, isOwner, isMainOwner, getCachedMessage, getCachedStatus,
            args: rawArgs,
            command: name,
            text: rawArgs.join(' '),
            reply,
            state: { dialGroup, callOn: CALL_ON, sessionKey: SESSION_KEY, pluginCount: PLUGIN_LIST.length, plugins: PLUGIN_LIST, dbConnected: dbOn(), menuImageUrl: MENU_IMAGE_URL, connectImageUrl: CONNECT_IMAGE_URL, screener: SCREENER },
        };
        try {
            await plugin.run(ctx);
        } catch (e) {
            console.log(`plugin error (${plugin.name}):`, e.message);
            try { await ctx.reply(`⚠️ *${prefix}${plugin.name}* error: ${e.message}`); } catch {}
        } finally {
            // Expensive sticker download/Sharp work starts only after the command
            // handler has completed, so it cannot delay the user's command reply.
            // Plugins that opt out (e.g. .vv) never get a sticker reaction.
            if (!plugin?.noStickerReaction) setTimeout(() => { void sendResponseSticker(sock, jid, m.key); }, 1200).unref?.();
        }
        return;
    }

    if (isCall) {
        let saveOutcome = null;
        if (arg === 'on') saveOutcome = await setCallOn(true);
        if (arg === 'off') saveOutcome = await setCallOn(false);
        // Numbered menu (base's `.call` status options); the status body
        // already ends with the footer, so no second footer is appended.
        await sendNumberedMenu(sock, jid, { body: await buildCallStatusText(saveOutcome), footer: '', options: callStatusOptions(prefix), quoted: m });
        return;
    }

    if (isPing) {
        const t = Date.now();
        const sent = await sock.sendMessage(jid, { text: '🏓 Pinging...' }, { quoted: m });
        const ms = Date.now() - t;
        const result = `🏓 *Pong!*\n⚡ Speed: *${ms} ms*\n\n${texts.footer}`;
        try {
            await sock.sendMessage(jid, { text: result, edit: sent.key });
        } catch {
            await sock.sendMessage(jid, { text: result });
        }
        // Numbered menu (base's `.c-ping` options) as a follow-up: the
        // Pinging.../edit flow above is kept exactly as-is.
        await sendNumberedMenu(sock, jid, { body: '🏓 *Quick actions*', options: cPingOptions(prefix), quoted: m });
    }
}

// Instrument command duration without blocking the WhatsApp event listener.
async function handleCommand(sock, m) {
    const startedAt = performance.now();
    try {
        await executeCommand(sock, m);
    } catch (error) {
        const message = String(error?.message || 'Unknown command error').slice(0, 240);
        console.log(`${SESSION_LABEL} ❌ Command handler failed:`, message);
        const jid = m?.key?.remoteJid;
        if (jid && jid !== 'status@broadcast') {
            try { await sock.sendMessage(jid, { text: `⚠️ Command failed: ${message}\n\n${texts.footer}` }, { quoted: m }); } catch {}
        }
    } finally {
        const elapsed = Math.round(performance.now() - startedAt);
        if (elapsed >= 500) {
            const body = extractCommandText(m?.message);
            const label = String(body || '').trim().split(/\s+/)[0] || 'message';
            console.log(`[CMD PERF] ${label} completed in ${elapsed}ms`);
        }
    }
}

// ================= WEB SERVER (health check only) =================
function startServer() {
    if (process.env.DISABLE_SERVER === 'true') return;
    const app = express();
    app.get('/', (req, res) => res.send(`${config.botName} is running ✅`));
    // A listen failure (e.g. EADDRINUSE on a shared host) must not kill
    // the worker: the health server is cosmetic, WhatsApp is the job.
    // Without this handler the server's 'error' event is uncaught and
    // takes the whole session down into a supervisor restart loop.
    const server = app.listen(config.port, '0.0.0.0', () => console.log(`🌐 Server listening on 0.0.0.0:${config.port}`));
    server.on('error', (e) => console.log(`⚠️ Health server unavailable (port ${config.port}: ${e?.message || e}); continuing without it.`));
}

// ================= START =================
let pairRequested = false;
let pairAttempts = 0;
let reconnectTimer = null;
let starting = false;
let reconnectAttempts = 0;
let connectedAt = 0;
let socketGeneration = 0;
// True once the process is shutting down (SIGTERM/SIGINT from the
// supervisor or the runner): no reconnect may be scheduled after this
// point, or a worker killed by a cancelled workflow run would reconnect
// and fight the replacement run over the same WhatsApp session (401
// stream conflict).
let shuttingDown = false;
const MAX_PAIR_CODES = 6;

async function start() {
    if (starting) return;
    starting = true;
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);

    // Reserve this WhatsApp identity with the multi-session supervisor BEFORE
    // opening a socket. This prevents two different exports of the same account
    // from racing each other and causing WhatsApp 401 stream conflicts.
    const authIdentity = String(state.creds?.me?.id || state.creds?.me?.jid || '').trim();
    if (authIdentity && typeof process.send === 'function') {
        const accountFingerprint = crypto.createHash('sha256')
            .update(authIdentity.split(':')[0].toLowerCase())
            .digest('hex').slice(0, 16);
        const approved = await new Promise(resolve => {
            const timer = setTimeout(() => {
                process.off('message', onMessage);
                resolve(false);
            }, 12000);
            const onMessage = message => {
                if (message?.type !== 'session-preflight-result') return;
                clearTimeout(timer);
                process.off('message', onMessage);
                resolve(message.allowed === true);
            };
            process.on('message', onMessage);
            process.send({ type: 'session-preflight', fingerprint: accountFingerprint });
        });
        if (!approved) {
            console.error('AUTH_CONFLICT: duplicate or unapproved WhatsApp account identity; socket startup blocked.');
            process.exit(78);
        }
        console.log(`${SESSION_LABEL} 🔐 Session identity preflight approved.`);
    }

    // Use the pinned library's bundled WhatsApp Web version. Deliberately do NOT
    // fetchLatestBaileysVersion(): a newer protocol version than the pinned
    // library was built for can break pairing/signaling, and boot must not
    // depend on a version endpoint.
    // Never allow Baileys/libsignal to dump Signal SessionEntry ratchet objects.
    // A no-op logger is stricter than relying on the package's pino level handling.
    const logger = {
        level: 'silent',
        trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
        child() { return this; },
    };

    // Bounded media cache (the library reads config.mediaCache; it does not put
    // one on the socket). Map-compatible get/set with a hard entry cap.
    const mediaCacheStore = new Map();
    const mediaCache = {
        get: key => mediaCacheStore.get(key),
        set: (key, value) => {
            mediaCacheStore.delete(key);
            mediaCacheStore.set(key, value);
            while (mediaCacheStore.size > 64) {
                mediaCacheStore.delete(mediaCacheStore.keys().next().value);
            }
        },
    };

    const generation = ++socketGeneration;
    const sock = makeWASocket({
        logger,
        mediaCache,
        getMessage: async (key) => getCachedMessage(key?.id)?.message || getCachedStatus(key?.id)?.message,
        // Android-class identity: WhatsApp withholds view-once media from web-class devices (Nov 2026).
        browser: B.Browsers.android('Chrome'),
        keepAliveIntervalMs: 15000,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        // Batch 59: allow RECENT history sync only (bounded recent
        // window) so messages sent before the bot started can be
        // antideleted. Full bootstrap stays off. The gate sees the
        // HistorySyncNotification (or a plain { syncType } from the
        // library's syncDisabled check); RECENT = 3
        // (proto.HistorySync.HistorySyncType). Anything else (PUSH_NAME,
        // FULL, ON_DEMAND, ...) stays refused. Note the library itself
        // warns that refusing ALL sync prevents Baileys from accessing
        // initial LID mappings and leads to instability/session errors —
        // allowing RECENT clears that warning too.
        shouldSyncHistoryMessage: (msg) => msg?.syncType === B.proto?.HistorySync?.HistorySyncType?.RECENT,
        // Perf (batch 10): 'high' raises the lib's caches (groupMetadata
        // 15min/2000, contact 30min/10000, dedup 60s/8000, signal 4096/10min).
        // The 'high' preset carries no flag keys, so the flags above stay
        // exactly as set here. fireInitQueries: false skips the 3 per-connect
        // IQ queries (props/blocklist/privacy) — nothing in this bot reads
        // their results (verified Dec 21: zero consumers in the tree or the
        // lib — executeInitQueries discards them, the lib never reads the
        // privacy cache, and the VoIP blocklist is the bot's own MongoDB one).
        performanceMode: 'high',
        fireInitQueries: false,
        ...(NUMBER.startsWith('94') ? { countryCode: 'LK' } : {}),
        auth: {
            creds: state.creds,
            // Baileys' multi-file helper persists keys locally. Mirror every key
            // mutation to MongoDB as well; creds.update alone is NOT sufficient.
            keys: makeCacheableSignalKeyStore({
                get: (...args) => state.keys.get(...args),
                set: async data => {
                    await state.keys.set(data);
                    debouncedSave();
                },
            }, logger),
        },
    });

    ACTIVE_SOCKET = sock;
    sock.mediaCache = mediaCache;
    sock.public = BOT_MODE !== 'self';

    // NOTE: sock.sendPresenceUpdate is left as the library's own — the
    // SHAVIYA always-offline plugin (plugins/alwaysoffline.js) calls it
    // directly to re-assert 'unavailable'. Do NOT neutralise it here:
    // the presence-silence attempt (da63735) did exactly that, and with
    // no re-assert the library's bare presence node on a push-name
    // change (no type = 'available') was never corrected, so the
    // account stayed Online.

    // Keep a live contact JID cache for status audience construction.
    // Baileys does not guarantee sock.contacts exists unless an app store is bound.
    const statusContacts = new Map();
    sock.contacts = statusContacts;
    // Cap 5,000 FIFO (batch 10): this map had no cap/TTL/eviction and grew
    // with every contacts.upsert / messaging-history.set for the life of
    // the process. Oldest entries go first; re-adding a live contact
    // refreshes it.
    const STATUS_CONTACTS_MAX = 5000;
    const addStatusContacts = (items = []) => {
        for (const contact of items || []) {
            const raw = contact?.id || contact?.jid;
            if (typeof raw !== 'string') continue;
            const jid = raw.replace(/:\\d+(?=@)/, '');
            if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) {
                statusContacts.set(jid, { ...contact, id: jid });
                while (statusContacts.size > STATUS_CONTACTS_MAX) {
                    statusContacts.delete(statusContacts.keys().next().value);
                }
            }
        }
    };
    sock.ev.on('contacts.upsert', addStatusContacts);
    sock.ev.on('contacts.update', addStatusContacts);
    // Batch 59: pre-start messages arrive here in the RECENT sync
    // window. Cache them for antidelete — never dispatch commands from
    // history (no handleCommand here, unlike messages.upsert).
    sock.ev.on('messaging-history.set', ({ contacts = [], messages = [] } = {}) => {
        addStatusContacts(contacts);
        const antiDeletePlugin = PLUGIN_MAP.get('antidelete');
        if (antiDeletePlugin?.cacheHistoryMessages && Array.isArray(messages) && messages.length) {
            void antiDeletePlugin.cacheHistoryMessages(sock, messages);
        }
    });


    // If there is no session, the pair code for the config.js number is shown in the logs
    if (!sock.authState.creds.registered && !pairRequested) {
        pairRequested = true;
        if (process.env.GITHUB_ACTIONS) {
            console.log('🔐 GitHub Actions: pairing code output is disabled. Add SESSION_ID as a repository secret or provide auth_baileys/creds.json in a private runtime.');
            // W8: an unregistered session in GitHub Actions can never pair —
            // nobody can scan a QR code here — so Baileys would loop forever
            // on QR refs (408 "QR refs attempts ended" → reconnect → 408 …)
            // with no cap on attempts. Fail fast as terminal instead, so the
            // supervisor marks this slot logged-out/invalid and stops it.
            console.log('⛔ No registered session for this slot in GitHub Actions — exiting (terminal). Re-pair and set SESSION_ID as a secret.');
            process.exit(78);
        } else {
            pairAttempts++;
            await sleep(3000);
            try {
                const customPairingCode = String(process.env.PAIRING_CODE || '').trim();
                if (customPairingCode && customPairingCode.length !== 8) {
                    throw new Error('PAIRING_CODE must be exactly 8 characters.');
                }
                const code = customPairingCode
                    ? await sock.requestPairingCode(NUMBER, customPairingCode)
                    : await sock.requestPairingCode(NUMBER);
                const pretty = code?.match(/.{1,4}/g)?.join('-') || code;
                console.log('\n🔑 PAIRING CODE: ' + pretty);
                console.log('→ WhatsApp → Linked Devices → Link with phone number instead\n');
            } catch (e) {
                pairRequested = false;
                console.log('Pairing code error:', e.message);
            }
        }
    }

    sock.ev.on('creds.update', async () => {
        try { await saveCreds(); } catch (e) { console.log('Credentials write error:', e.message); }
        debouncedSave();
    });

    // Deduplicate event replays and never await slow plugins / media APIs
    // inside Baileys' messages.upsert event. One slow command must not block
    // other commands or numeric replies arriving on the same socket.
    const recentlyDispatched = new Map();
    const antiDeletePlugin = PLUGIN_MAP.get('antidelete');
    sock.ev.on('messages.update', (updates = []) => {
        if (antiDeletePlugin?.onDelete) {
            void antiDeletePlugin.onDelete(sock, updates);
        }
    });

    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages || []) {
            if (!m?.message) {
                continue;
            }
            if (m.key?.remoteJid === 'status@broadcast') {
                cacheStatus(m);
                continue;
            }
            cacheMessage(m);
            const antiDeletePlugin = PLUGIN_MAP.get('antidelete');
            if (antiDeletePlugin?.cacheMessage) {
                void antiDeletePlugin.cacheMessage(sock, m);
            }

            const messageId = m.key?.id;
            if (messageId) {
                if (recentlyDispatched.has(messageId)) continue;
                recentlyDispatched.set(messageId, Date.now());
                if (recentlyDispatched.size > 2000) {
                    const cutoff = Date.now() - 120000;
                    for (const [id, at] of recentlyDispatched) {
                        if (at < cutoff || recentlyDispatched.size > 1500) recentlyDispatched.delete(id);
                        else break;
                    }
                }
            }

            void handleCommand(sock, m).catch(error => {
                console.log('cmd error:', error?.message || error);
            });
        }
    });

    let voipReady = false;
    // Retry VoIP setup on a 60 s timer after a failure (previously
    // nothing retried until the next reconnect). Retries stop automatically
    // on reconnect (generation check) or when VoIP succeeds (VOIP set).
    const scheduleVoipRetry = (retrySock, retryGeneration) => {
        if (voipRetryTimer) return;
        voipRetryTimer = setTimeout(() => {
            voipRetryTimer = null;
            if (ACTIVE_SOCKET !== retrySock || retryGeneration !== socketGeneration || VOIP) return;
            console.log(`${SESSION_LABEL} 🔁 Retrying VoIP setup (60s timer)…`);
            voipReady = true;
            voipInitPromise = setupVoip(retrySock).catch((e) => {
                VOIP = null;
                voipReady = false;
                console.log('Voip setup error:', e.message);
                scheduleVoipRetry(retrySock, retryGeneration);
                throw e;
            });
        }, 60000);
    };
    sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
        // Ignore late events from a socket replaced during reconnect.
        if (ACTIVE_SOCKET !== sock || generation !== socketGeneration) return;
        if (connection === 'open') {
            starting = false;
            connectedAt = Date.now();
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            pairRequested = false;
            pairAttempts = 0;
            console.log(`${SESSION_LABEL} ✅ Connected: ${sock.user?.id || 'WhatsApp account'}`);
            OWN_NUMBER = String(sock.user?.id || sock.user?.jid || '').split(':')[0].replace(/[^0-9]/g, '');
            const accountFingerprint = crypto.createHash('sha256')
                .update(String(sock.user?.id || sock.user?.jid || 'unknown-account').split(':')[0])
                .digest('hex').slice(0, 16);
            console.log(`${SESSION_LABEL} BOT_ACCOUNT_FINGERPRINT=${accountFingerprint}`);
            console.log('BOT_STATE=whatsapp_connected');
            // SHAVIYA-XMD always-offline (plugins/alwaysoffline.js):
            // load the saved state, register the per-message
            // 'unavailable' hook, and send the initial presence now
            // that the socket is connected. A failure here must never
            // break the connect flow.
            try {
                const offMod = await import(pathToFileURL(path.join(PLUGINS_DIR, 'alwaysoffline.js')).href);
                if (typeof offMod.applySavedOfflineState === 'function') {
                    await offMod.applySavedOfflineState(sock, SESSION_KEY);
                }
            } catch (e) {
                console.log('Always-offline apply failed:', e?.message || e);
            }
            // AntiVV (plugins/antivv.js): register the automatic view-once
            // capture hook once per socket. A failure here must never
            // break the connect flow.
            try {
                const avMod = await import(pathToFileURL(path.join(PLUGINS_DIR, 'antivv.js')).href);
                if (typeof avMod.registerAntiVVHook === 'function') {
                    avMod.registerAntiVVHook(sock);
                }
            } catch (e) {
                console.log('AntiVV hook apply failed:', e?.message || e);
            }
            // Auto Status Seen/React (plugins/autostatus.js, lib/auto-status.js):
            // attach the saved per-session handler. Default OFF for both —
            // a failure here must never break the connect flow.
            try {
                await applySavedAutoStatusState(sock, SESSION_KEY);
            } catch (e) {
                console.log('Auto-status apply failed:', e?.message || e);
            }
            // Voice pool warm-up: prefetch the 8 picked voice notes in
            // the background so .menu / .alive send instantly from cache.
            // The logic lives INSIDE plugins/menu.js + plugins/alive.js
            // (no separate file). Fire-and-forget — a failure here must
            // never break the connect flow.
            try {
                const menuMod = await import(pathToFileURL(path.join(PLUGINS_DIR, 'menu.js')).href);
                if (typeof menuMod.warmVoiceCache === 'function') void menuMod.warmVoiceCache();
                const aliveMod = await import(pathToFileURL(path.join(PLUGINS_DIR, 'alive.js')).href);
                if (typeof aliveMod.warmVoiceCache === 'function') void aliveMod.warmVoiceCache();
            } catch (e) {
                console.log('Voice pool warm-up failed:', e?.message || e);
            }
            await saveSession();
            // Send the connection card to this connected WhatsApp account's own inbox.
            // Never route this notification to configured owner numbers.
            // Keep the process-level guard so reconnects do not send duplicate cards.
            // .bconnect (main owner): per-session connect-notice switch.
            // OFF skips this card; the guard is set so reconnects do not
            // retry. A read error fails OPEN (card sent, today's behaviour).
            if (!connectNoticeSent) {
                const ownNum = String(sock.user?.id || sock.user?.jid || '').split(':')[0].replace(/[^0-9]/g, '');
                if (ownNum) {
                    let noticeOn = true;
                    try { noticeOn = await shouldSendConnectNotice(ownNum); } catch { noticeOn = true; }
                    if (!noticeOn) {
                        console.log(`[BCONNECT] Connect notice OFF for ${ownNum}, skipped`);
                        connectNoticeSent = true;
                    }
                }
            }
            if (!connectNoticeSent) {
                const rawSelfJid = sock.user?.id || sock.user?.jid || '';
                const selfJid = String(rawSelfJid).replace(/:[0-9]+(?=@)/, '');
                if (selfJid && selfJid.includes('@')) {
                    // Connect card is a Dnuz Button now (lib/connect-notice.js):
                    // image header + MENU / ALIVE quick replies, plain-Button
                    // fallback. The guard is set ONLY on a real send, so a
                    // failed attempt retries on the next reconnect.
                    try {
                        if (await sendConnectNotice(sock, selfJid, { imageUrl: CONNECT_IMAGE_URL, prefix })) {
                            connectNoticeSent = true;
                        } else {
                            console.log('Connect notice delivery failed (both attempts).');
                        }
                    } catch (e) {
                        console.log('Connect notice delivery failed:', e.message);
                    }
                } else {
                    console.log(`${SESSION_LABEL} ⚠️ Own WhatsApp JID unavailable; connect notice skipped.`);
                }
            }
            if (!voipReady) {
                voipReady = true;
                voipInitPromise = setupVoip(sock).catch((e) => {
                    VOIP = null;
                    voipReady = false;
                    console.log('Voip setup error:', e.message);
                    scheduleVoipRetry(sock, generation);
                    throw e;
                });
                try { await voipInitPromise; }
                catch {}
            }
        }

        if (connection === 'close') {
            const closeCode = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode ?? 'unknown';
            const closeReason = String(lastDisconnect?.error?.message || 'socket closed').slice(0, 140);
            const wsCode = lastDisconnect?.error?.data?.wsCode ?? lastDisconnect?.error?.output?.payload?.statusCode ?? 'unknown';
            const wsReason = String(lastDisconnect?.error?.data?.wsReason || lastDisconnect?.error?.output?.payload?.message || '').slice(0, 140);
            console.log(`${SESSION_LABEL} 🔌 Connection closed (code=${closeCode}, wsCode=${wsCode}, reason=${closeReason}, wsReason=${wsReason || 'n/a'})`);
            console.log('BOT_STATE=reconnecting');
            if (connectedAt && Date.now() - connectedAt >= 5 * 60 * 1000) reconnectAttempts = 0;
            connectedAt = 0;
            // Detach and shut down the old VoIP engine so its calls/slots/listeners
            // cannot leak into the next WhatsApp socket after reconnect.
            const staleVoip = VOIP;
            VOIP = null;
            SCREENER = null;
            // Detach the auto-status handler so the old socket's listener
            // cannot leak into the next socket after reconnect.
            stopAutoStatus(SESSION_KEY);
            voipInitPromise = null;
            voipReady = false;
            if (voipRetryTimer) { clearTimeout(voipRetryTimer); voipRetryTimer = null; }
            if (staleVoip) {
                try { await staleVoip.end(); }
                catch (error) { console.log('Old VoIP cleanup error:', error?.message || error); }
            }
            for (const [callId, resolve] of waiters) {
                try { resolve(); } catch {}
                waiters.delete(callId);
                endedCalls.add(callId);
            }
            handled.clear();
            accepting.clear();
            const code = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode;
            const conflict = /conflict|stream errored/i.test(closeReason);
            if (code === DisconnectReason.loggedOut && conflict) {
                // A 401 conflict can be caused by another live socket for the
                // same WhatsApp account. Do not destroy MongoDB/local auth data:
                // preserve it for diagnosis and require an explicit fresh link
                // only after the account/session conflict has been resolved.
                console.log(`${SESSION_LABEL} ⛔ AUTH_CONFLICT: WhatsApp rejected this socket with a stream conflict (401). Session credentials were preserved; stop every other runner using this account, then relink this device if WhatsApp shows it as logged out.`);
                process.exit(78);
            }
            if (code === DisconnectReason.loggedOut) {
                console.log(`${SESSION_LABEL} ❌ WhatsApp revoked this linked session (401). Credentials are preserved; automatic reconnect is disabled. Stop duplicate runners and pair a fresh linked-device session before restarting.`);
                process.exit(78);
            }
            if (code === DisconnectReason.connectionReplaced) {
                console.log(`${SESSION_LABEL} ⛔ WhatsApp reports this session is active elsewhere (440 connectionReplaced). Credentials are preserved; stop the other runner/device before restarting.`);
                process.exit(78);
            }
            // if the code expires before pairing, a new one (max ${MAX_PAIR_CODES} times)
            if (!sock.authState.creds.registered) {
                pairRequested = false;
                if (pairAttempts >= MAX_PAIR_CODES) {
                    console.log('❌ Pair code expired ' + MAX_PAIR_CODES + ' times. Restart the bot and try again.');
                    process.exit(1);
                }
            }
            starting = false;
            if (!reconnectTimer && !shuttingDown) {
                reconnectAttempts++;
                const delay = getReconnectDelay(reconnectAttempts, 10000, 180000);
                console.log(`${SESSION_LABEL} 🔁 Reconnect scheduled in ${Math.ceil(delay / 1000)}s (attempt ${reconnectAttempts})`);
                reconnectTimer = setTimeout(() => {
                    reconnectTimer = null;
                    start().catch(e => { starting = false; console.log('Restart error:', e.message); });
                }, delay);
            }
        }
    });
}

// A fatal error must kill the process (C2) so the supervisor restarts it
// visibly instead of the bot silently running dead.
process.on('uncaughtException', (e) => { console.log('Uncaught exception:', e?.message ?? e); process.exit(1); });
process.on('unhandledRejection', (e) => { console.log('Unhandled rejection:', e?.message ?? e); process.exit(1); });

// Graceful shutdown (SIGTERM/SIGINT from the supervisor or the runner):
// cancel any pending reconnect, close the WhatsApp socket cleanly so
// WhatsApp sees this device go away, then exit. Without this, a worker
// killed by a cancelled workflow run could leave a stale socket or a
// pending reconnect behind and fight the replacement run over the same
// session (401 stream conflict / auto-logout).
async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${SESSION_LABEL} 🛑 Received ${signal}; closing WhatsApp socket and exiting...`);
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    const sock = ACTIVE_SOCKET;
    if (sock) {
        try {
            await Promise.race([
                sock.end(),
                new Promise(r => setTimeout(r, 3000)),
            ]);
        } catch {}
    }
    process.exit(0);
}
process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

console.log(`🚀 ${config.botName} v${config.version}`);

if (!MONGODB_URI) {
    console.log(config.sessionId
        ? 'ℹ️ No MONGODB_URI - logging in with the config sessionId only.'
        : '⚠️ No MONGODB_URI - the session will not be saved (you will need to pair again after restart). Set mongodbUri in config.js.');
} else {
    try {
        await mongoose.connect(MONGODB_URI);
        console.log('✅ MongoDB connected');
    } catch (e) {
        // Do NOT exit here: a wrong MongoDB password used to kill every
        // worker in a crash loop (run #884, bad auth), so no session —
        // not even the secret-slot ones — could ever connect. The code
        // already guards every MongoDB read/write with dbOn() and falls
        // back to local file settings, so the bot runs fine without
        // MongoDB (settings just do not persist to the cloud, and the
        // admin panel / per-session toggles cannot see this session
        // until the password is fixed). Log loudly and carry on.
        console.log('⚠️ MongoDB connect failed (' + e.message + ') — continuing with local file settings only. Fix the MONGODB_URI password to restore cloud settings.');
    }
}

if (NUMBER.length < 8) {
    console.log('❌ Set the number in config.js (with country code, without "+").');
    process.exit(1);
}

// Login order:
//  1) config.js sessionId (if new) → connect with it directly
//  2) session saved in MongoDB
//  3) pair code (in logs)
const wantedSrc = sessionHash(config.sessionId);
const saved = await getSavedSession();
let haveSession = false;

if (config.sessionId && (!saved || saved.src !== wantedSrc)) {
    try {
        await loadSession(config.sessionId);
        CURRENT_SRC = wantedSrc;
        haveSession = true;
    } catch (e) {
        console.log(`${SESSION_LABEL} ❌ Configured session is invalid:`, e.message);
        // Do not silently fall back to a different MongoDB account/session.
        // A bad SESSION_ID secret can never heal by restarting, so exit 78
        // (terminal auth failure): the supervisor stops this session and
        // logs it as logged_out instead of restart-looping it forever.
        // A re-pair / corrected secret is the only remedy.
        process.exit(78);
    }
}
if (!haveSession && saved) {
    haveSession = await restoreSession(saved);
    if (haveSession) CURRENT_SRC = saved.src || '';
}
if (!haveSession) {
    console.log(`${SESSION_LABEL} ❌ No usable auth session found. Refusing to start an unlinked socket.`);
    process.exit(78);
}

// Batch 10: loadSettings and loadExtraOwners read different Setting keys
// and touch no shared state, so they run in parallel. loadPlugins stays
// after them.
await Promise.all([loadSettings(), loadExtraOwners(true)]);
await loadPlugins();
void preloadReactionStickers(); // warm reactions in the background (bundled stickers decode from memory)
startServer();
start().catch((e) => { console.error('❌ Fatal startup error:', e?.message || e); process.exit(1); });
