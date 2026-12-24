// Custom reaction stickers (`.addreact` / `.reactlist` / `.delreact`) —
// batch 33.
//
// The owner replies to a sticker with .addreact and the bot adds it to
// the response-reaction pool (max 5). The dispatcher (index.js, both call
// sites) then picks randomly from [custom stickers..., complete] via
// sendResponseSticker in lib/reaction-stickers.js; an empty pool sends
// ONLY the complete sticker (batch 17 behaviour preserved as fallback).
//
// Storage: ONE MongoDB doc in the `settings` collection, bot-wide key
// `customReactionStickers`, value = array of up to 5 entries
// `{ id, packed, addedAt, isAnimated, isLottie, fileLength }`.
// Bot-wide (NOT per-session) on purpose: the reaction pool is a bot-wide
// asset — every session's dispatcher reacts from the same pool, and the
// bundled reaction stickers in lib/reaction-stickers.js are already
// shared across sessions. Per-session keys would fragment the pool and
// make the owner add the same sticker once per session.
//
// What is stored is the LIBRARY's own persistence format, not WebP
// bytes: `packStickerReact` (src/utils/sticker-react.js) serializes a
// stickerMessage node to a JSON-safe object (mediaKey/fileSha256/
// fileEncSha256 as base64 + url/directPath/mimetype/dimensions/
// fileLength/mediaKeyTimestamp/isAnimated/isLottie), and
// `sendStickerReact` consumes exactly that object — relaying the
// already-uploaded sticker as a messageAssociation type-11 reaction
// with no re-upload and no WebP bytes in the database (~300 bytes per
// entry instead of ~50 KB of base64). The same durable
// mediaKey/directPath reference the bot's antidelete/.vv already relies
// on to recover media later. At add time the sticker IS downloaded once
// (the plugin validates it is a real fetchable WebP); only the packed
// reference is stored.
//
// Save is verified by read-back (batch-28 pattern): a dropped write
// throws instead of looking saved. There is NO local-file mirror —
// MongoDB is the asked store; when MongoDB is down the add/remove
// applies to this run only (cache updated first, same as .noanswer)
// and the reply carries a ⚠️ line saying so.
//
// Store interface (the real `Setting` mongoose model, or a fake with
// the same surface in tests): findOne({ key }), findOneAndUpdate(
// { key }, { value }, { upsert }).
import mongoose from 'mongoose';
import { packStickerReact } from '@dnuzi/baileys';

export const CUSTOM_REACT_KEY = 'customReactionStickers';
export const MAX_CUSTOM_REACT_STICKERS = 5;
export const MAX_STICKER_BYTES = 1024 * 1024;

const DB_TIMEOUT_MS = 3000;

const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms)),
]);

// The Setting model (same schema/collection as index.js + noanswer.js +
// auto-call.js). Test seam: setSettingModel() lets a mock test inject an
// in-memory model; passing null restores the real one.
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

// --- validation -----------------------------------------------------------
// A stored entry is usable only if it carries the packed reference the
// library needs to relay it (mediaKey + directPath). Anything else is
// dropped on load — a corrupted doc must never poison the pool.
export function validateCustomReactList(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const e of value) {
        if (!e || typeof e !== 'object') continue;
        const packed = e.packed;
        if (!packed || typeof packed !== 'object') continue;
        if (typeof packed.mediaKey !== 'string' || !packed.mediaKey) continue;
        if (typeof packed.directPath !== 'string' || !packed.directPath) continue;
        out.push({
            id: typeof e.id === 'string' && e.id ? e.id : 'rcs-' + Math.random().toString(36).slice(2, 10),
            packed,
            addedAt: typeof e.addedAt === 'number' ? e.addedAt : Date.now(),
            isAnimated: e.isAnimated === true,
            isLottie: e.isLottie === true,
            fileLength: typeof e.fileLength === 'number' ? e.fileLength : undefined,
        });
        if (out.length >= MAX_CUSTOM_REACT_STICKERS) break;
    }
    return out;
}

// A downloaded sticker must be a real WebP within the cap. Static,
// animated and Lottie stickers are all accepted — the library keeps
// isAnimated/isLottie in the packed reference, and the bundled system
// already sends Lottie stickers as reactions, so Lottie-as-reaction is
// proven in this codebase. (Unlike getReactionStickerBuffer, ANIM is NOT
// required here — a static user sticker is valid.)
export function validateStickerWebp(buf) {
    if (!Buffer.isBuffer(buf)) return false;
    // 12 bytes is the structural minimum of a WebP (RIFF + size + WEBP).
    if (buf.length < 12 || buf.length > MAX_STICKER_BYTES) return false;
    return buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
}

// Pack a quoted stickerMessage node into the storable reference. Returns
// null when the node has no mediaKey/directPath (the library refuses to
// relay such a sticker) — the caller refuses honestly, never saves it.
export function packStickerNode(node) {
    try { return packStickerReact(node); } catch { return null; }
}

// --- gate cache (in-memory array, the dispatcher's source of truth) ------
// Populated at boot (index.js loadSettings) and updated on every
// add/remove, so the toggle and the gate never disagree within a run.
let customReactCache = [];
export function getCustomReactStickers() { return [...customReactCache]; }
export function setCustomReactCache(list) {
    customReactCache = validateCustomReactList(list);
}
export function clearCustomReactCache() { customReactCache = []; }

// --- load / save ----------------------------------------------------------
// Read the pool: MongoDB when up, empty when down (an unreadable pool
// means "complete-only reactions", today's behaviour). Never throws.
export async function loadCustomReactStickers() {
    try {
        if (!dbOn()) return [];
        const row = await withTimeout(
            getSettingModel().findOne({ key: CUSTOM_REACT_KEY }),
            DB_TIMEOUT_MS, 'Custom reaction stickers load',
        );
        return validateCustomReactList(row?.value);
    } catch (e) {
        console.log('[CUSTOM-REACT] Pool load failed, complete-only reactions:', e?.message || e);
        return [];
    }
}

// Save the pool, then read it back — a write that did not land must throw
// instead of looking saved (the batch-28 saveAutoCallState pattern).
// Throws when MongoDB is down: there is no local-file mirror for this
// feature (MongoDB is the asked store), so the caller must surface it.
export async function saveCustomReactStickers(list) {
    const cleanList = validateCustomReactList(list);
    if (!dbOn()) throw new Error('MongoDB is down — custom reaction stickers cannot be saved');
    await withTimeout(
        getSettingModel().findOneAndUpdate(
            { key: CUSTOM_REACT_KEY }, { value: cleanList }, { upsert: true },
        ),
        DB_TIMEOUT_MS, 'Custom reaction stickers save',
    );
    const back = await withTimeout(
        getSettingModel().findOne({ key: CUSTOM_REACT_KEY }),
        DB_TIMEOUT_MS, 'Custom reaction stickers verify',
    );
    const backList = validateCustomReactList(back?.value);
    if (JSON.stringify(backList) !== JSON.stringify(cleanList)) {
        throw new Error(`custom reaction stickers save verification failed: wrote ${cleanList.length} entries, read back ${backList.length}`);
    }
    setCustomReactCache(cleanList);
    return { saved: 'mongo', verified: true, list: cleanList };
}

// --- add / remove ---------------------------------------------------------
// The effective pool is the union of the stored pool and the gate cache:
// an add/remove whose save failed still applies to this run (cache), and
// the next toggle must not drop it. The cache is updated BEFORE the save
// is attempted, so the sticker reacts immediately even if the save then
// fails — the caller gets the ⚠️ line and the loud log in that case.
async function currentList() {
    const stored = await loadCustomReactStickers();
    const byKey = new Map();
    for (const e of [...stored, ...getCustomReactStickers()]) {
        byKey.set(e.packed.mediaKey, e);
    }
    return [...byKey.values()].sort((a, b) => a.addedAt - b.addedAt).slice(0, MAX_CUSTOM_REACT_STICKERS);
}

function newEntry(packed, meta = {}) {
    return {
        id: 'rcs-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        packed,
        addedAt: Date.now(),
        isAnimated: meta.isAnimated === true,
        isLottie: meta.isLottie === true,
        fileLength: typeof meta.fileLength === 'number' ? meta.fileLength : undefined,
    };
}

export async function addCustomReactSticker(packed, meta = {}) {
    if (!packed || typeof packed.mediaKey !== 'string' || !packed.mediaKey) {
        return { ok: false, reason: 'invalid', list: await currentList() };
    }
    const base = await currentList();
    if (base.some((e) => e.packed.mediaKey === packed.mediaKey)) {
        setCustomReactCache(base);
        const slot = base.findIndex((e) => e.packed.mediaKey === packed.mediaKey) + 1;
        return { ok: false, reason: 'duplicate', slot, list: base };
    }
    if (base.length >= MAX_CUSTOM_REACT_STICKERS) {
        setCustomReactCache(base);
        return { ok: false, reason: 'full', list: base };
    }
    const next = [...base, newEntry(packed, meta)];
    setCustomReactCache(next);
    try {
        const res = await saveCustomReactStickers(next);
        return { ok: true, slot: next.length, list: next, saved: res.saved, verified: res.verified };
    } catch (e) {
        console.log('❌ .addreact save FAILED (MongoDB — applies to this run, restart may restore the old pool):', e?.message || e);
        return { ok: true, slot: next.length, list: next, saved: 'mongo-failed', verified: false };
    }
}

export async function removeCustomReactSticker(slot) {
    const n = Number.parseInt(slot, 10);
    const base = await currentList();
    if (!Number.isInteger(n) || n < 1 || n > base.length) {
        setCustomReactCache(base);
        return { ok: false, reason: 'invalid', list: base };
    }
    const next = base.filter((_, i) => i !== n - 1);
    setCustomReactCache(next);
    try {
        const res = await saveCustomReactStickers(next);
        return { ok: true, slot: n, list: next, saved: res.saved, verified: res.verified };
    } catch (e) {
        console.log('❌ .delreact save FAILED (MongoDB — applies to this run, restart may restore the old pool):', e?.message || e);
        return { ok: true, slot: n, list: next, saved: 'mongo-failed', verified: false };
    }
}

export async function clearCustomReactStickers() {
    setCustomReactCache([]);
    try {
        const res = await saveCustomReactStickers([]);
        return { ok: true, list: [], saved: res.saved, verified: res.verified };
    } catch (e) {
        console.log('❌ .delreact save FAILED (MongoDB — applies to this run, restart may restore the old pool):', e?.message || e);
        return { ok: true, list: [], saved: 'mongo-failed', verified: false };
    }
}
