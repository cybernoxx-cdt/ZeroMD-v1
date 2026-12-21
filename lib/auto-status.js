// Auto Status Seen + Auto Status React — per-session settings + live handler.
// Settings live in the shared `settings` collection (same house pattern as
// modes in index.js and extra owners in lib/owners.js): one doc per session,
// key `autoStatus:<SESSION_KEY>`, value { seen, react, emoji }. BOTH OFF by
// default — nothing is viewed or reacted until the owner turns it on.
// The live handler is Dnuz's createAutoStatusHandler via sock.enableAutoStatus()
// (src/utils/status.js); toggles re-attach it, so no restart is needed.
// Own statuses are never touched (the library's isStatusMessage excludes
// fromMe). Presence is untouched — status read/react only (always-offline
// rule stands). Reacting also marks the status seen — the library has no
// react-without-seen option (reactToStatus markSeen: !view).
import mongoose from 'mongoose';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_AUTO_STATUS = Object.freeze({ seen: false, react: false, emoji: '❤️' });
export const AUTO_STATUS_KEY = (sessionKey) => `autoStatus:${sessionKey || 'main'}`;
const SETTINGS_FILE = './data/settings.json';
const CACHE_TTL_MS = 60 * 1000;
const DB_TIMEOUT_MS = 3000;

const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms)),
]);

// The Setting model (same schema/collection as index.js + lib/owners.js).
// Test seam: setSettingModel() lets a mock test inject an in-memory
// model; passing null restores the real one.
let injectedModel = null;
export function setSettingModel(model) { injectedModel = model; }
function getSettingModel() {
    if (injectedModel) return injectedModel;
    return mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
        key: { type: String, unique: true },
        value: mongoose.Schema.Types.Mixed,
    }, { collection: 'settings', autoIndex: true }));
}

const dbOn = () => mongoose.connection.readyState === 1;

// --- single-emoji validator -------------------------------------------------
// Exactly one grapheme cluster (Intl.Segmenter) that contains a
// Unicode Extended_Pictographic character. Accepts single emojis
// including ZWJ sequences, skin tones, flags and ❤️ (U+2764 + VS16,
// one grapheme); rejects plain text, multiple emojis and digits.
// Flags are two regional indicators (verified NOT Extended_Pictographic);
// keycap sequences (#️⃣) carry U+20E3 instead of a pictographic char.
export function isSingleEmoji(value) {
    const s = String(value || '');
    if (!s) return false;
    let segments;
    try {
        segments = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)];
    } catch {
        return false;
    }
    if (segments.length !== 1) return false;
    const cluster = segments[0].segment;
    return /\p{Extended_Pictographic}/u.test(cluster)
        || /^[\u{1F1E6}-\u{1F1FF}]{2}$/u.test(cluster)
        || cluster.includes('\u20E3');
}

// --- local-file fallback (same file as index.js loadSettings) --------------
function readLocalSettings(sessionKey) {
    try {
        if (!fs.existsSync(SETTINGS_FILE)) return null;
        const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
        const v = j?.[AUTO_STATUS_KEY(sessionKey)];
        return v && typeof v === 'object' ? v : null;
    } catch { return null; }
}

function writeLocalSettings(sessionKey, value) {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    const current = fs.existsSync(SETTINGS_FILE)
        ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8') || '{}') : {};
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, [AUTO_STATUS_KEY(sessionKey)]: value }, null, 2));
}

// --- in-memory cache (60s TTL, keyed by session) ---------------------------
const cache = new Map();

function normalizeSettings(raw) {
    const v = raw && typeof raw === 'object' ? raw : {};
    return {
        seen: v.seen === true,
        react: v.react === true,
        emoji: isSingleEmoji(v.emoji) ? String(v.emoji) : DEFAULT_AUTO_STATUS.emoji,
    };
}

export async function getAutoStatusSettings(sessionKey) {
    const key = AUTO_STATUS_KEY(sessionKey);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.checkedAt < CACHE_TTL_MS) return { ...hit.settings };
    let value = null;
    if (dbOn()) {
        try {
            const st = await withTimeout(
                getSettingModel().findOne({ key }),
                DB_TIMEOUT_MS, 'Auto status load',
            );
            if (st && st.value && typeof st.value === 'object') value = st.value;
        } catch (e) {
            console.log('[AUTO-STATUS] MongoDB load failed, using local file:', e?.message || e);
        }
    }
    if (value === null) value = readLocalSettings(sessionKey);
    const settings = normalizeSettings(value);
    cache.set(key, { settings, checkedAt: Date.now() });
    return { ...settings };
}

// SYNC: current cached settings (defaults when never loaded) — never blocks.
export function getCachedAutoStatusSettings(sessionKey) {
    const hit = cache.get(AUTO_STATUS_KEY(sessionKey));
    return hit ? { ...hit.settings } : { ...DEFAULT_AUTO_STATUS };
}

// Persist a partial patch ({ seen?, react?, emoji? }) and update the cache
// SYNCHRONOUSLY, so the next status uses the new setting without a restart.
// An invalid emoji is rejected and nothing is saved.
export async function setAutoStatusSettings(sessionKey, patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    if ('emoji' in p && !isSingleEmoji(p.emoji)) {
        return { ok: false, reason: 'invalid_emoji', settings: await getAutoStatusSettings(sessionKey) };
    }
    const current = await getAutoStatusSettings(sessionKey);
    const next = {
        seen: 'seen' in p ? p.seen === true : current.seen,
        react: 'react' in p ? p.react === true : current.react,
        emoji: 'emoji' in p ? String(p.emoji) : current.emoji,
    };
    const key = AUTO_STATUS_KEY(sessionKey);
    if (dbOn()) {
        try {
            await withTimeout(
                getSettingModel().findOneAndUpdate(
                    { key }, { value: next }, { upsert: true },
                ),
                DB_TIMEOUT_MS, 'Auto status save',
            );
            cache.set(key, { settings: { ...next }, checkedAt: Date.now() });
            return { ok: true, settings: { ...next } };
        } catch (e) {
            console.log('[AUTO-STATUS] MongoDB save failed, using local file:', e?.message || e);
        }
    }
    try {
        writeLocalSettings(sessionKey, next);
        cache.set(key, { settings: { ...next }, checkedAt: Date.now() });
        return { ok: true, settings: { ...next } };
    } catch {
        return { ok: false, reason: 'save_failed', settings: { ...current } };
    }
}

// --- live handler (one per session, keyed by sessionKey) -------------------
const handlers = new Map();

export function stopAutoStatus(sessionKey) {
    const key = AUTO_STATUS_KEY(sessionKey);
    const h = handlers.get(key);
    if (h) {
        try { h.stop(); } catch {}
        handlers.delete(key);
    }
    return true;
}

export function getAutoStatusHandler(sessionKey) {
    return handlers.get(AUTO_STATUS_KEY(sessionKey)) || null;
}

// (Re-)attach the handler for this session's CURRENT settings. Stops any
// existing handler first, so a toggle or emoji change takes effect on the
// NEXT status without a restart. Both OFF → nothing attached.
export function setAutoStatusLive(sock, sessionKey, settings) {
    stopAutoStatus(sessionKey);
    const s = normalizeSettings(settings);
    if (!s.seen && !s.react) return null;
    if (!sock || typeof sock.enableAutoStatus !== 'function') {
        console.log('[AUTO-STATUS] Socket has no enableAutoStatus, handler not attached');
        return null;
    }
    try {
        const handler = sock.enableAutoStatus({
            view: s.seen,
            react: s.react,
            emojis: [s.emoji],
            onSeen: (msg) => console.log(`[AUTO-STATUS] Seen status ${msg?.key?.id || ''} from ${msg?.key?.participant || 'unknown'}`),
            onReact: (msg, res) => console.log(`[AUTO-STATUS] Reacted ${res?.emoji || s.emoji} to status ${msg?.key?.id || ''} from ${msg?.key?.participant || 'unknown'}`),
            onError: (err, msg) => console.log('[AUTO-STATUS] Error on status', msg?.key?.id || '', ':', err?.message || err),
        });
        handlers.set(AUTO_STATUS_KEY(sessionKey), handler);
        return handler;
    } catch (e) {
        console.log('[AUTO-STATUS] Attach failed:', e?.message || e);
        return null;
    }
}

// Load the saved settings for this session and attach the handler.
// Called by index.js in the connection 'open' handler. Never throws —
// a failure here must never break the connect flow.
export async function applySavedAutoStatusState(sock, sessionKey) {
    try {
        const settings = await getAutoStatusSettings(sessionKey);
        setAutoStatusLive(sock, sessionKey, settings);
        return settings;
    } catch (e) {
        console.log('[AUTO-STATUS] Apply saved state failed:', e?.message || e);
        return { ...DEFAULT_AUTO_STATUS };
    }
}
