// Small memory for Eli (batch 50, addition 2 — user order Dec 25 ~17:28).
//
// SMALL by design — his word: hard caps and a short TTL, only what
// follow-ups and cross-chat recall need. Nothing bigger.
//
//   - Per-chat recent turns: last 10 (user ask + Eli's answer), so a
//     follow-up ("and the second one?", "anith eka") has context.
//   - Per-chat Eli-sent message ids: last 20, so replying to an Eli
//     message (no `eli` needed) triggers Eli — the reply trigger.
//   - Owner-wide recent asks: last 20, so "what did I ask before?"
//     recalls an ask from ANOTHER chat ("chat eken chat ekata").
//   - Pending movie: one waiting season/quality ask per chat (batch
//     50 addition 3), so the user's answer completes the download.
//   - TTL: 7 days — older turns/asks are pruned on read and on write.
//
// House pattern (lib/aichat.js): the `settings` MongoDB collection is
// SHARED by every session worker, so every key is namespaced — here
// per chat (`elimemory:chat:<jid>`) plus one owner-wide key
// (`elimemory:asks`). Saves verify by read-back and throw when the
// write did not land. Reads fail CLOSED: an unreadable store means
// NO memory (chat still answers, just without context), never a
// crash and never a fake memory.
//
// Store interface (the real `Setting` mongoose model, or a fake with
// the same surface in tests): findOne({ key }), findOneAndUpdate(
// { key }, { value }, { upsert }).

import mongoose from 'mongoose';

export const MEMORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_TURNS = 10;
export const MAX_SENT_IDS = 20;
export const MAX_ASKS = 20;

export function elimemoryChatKey(jid) {
    return `elimemory:chat:${String(jid || '')}`;
}
export const ELIMEMORY_ASKS_KEY = 'elimemory:asks';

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

function pruneChat(value) {
    const now = Date.now();
    const turns = (Array.isArray(value?.turns) ? value.turns : [])
        .filter(t => t && typeof t.q === 'string' && typeof t.a === 'string'
            && (now - (Number(t.at) || 0)) <= MEMORY_TTL_MS)
        .slice(-MAX_TURNS);
    const sentIds = (Array.isArray(value?.sentIds) ? value.sentIds : [])
        .filter(id => typeof id === 'string' && id)
        .slice(-MAX_SENT_IDS);
    return { turns, sentIds, updatedAt: Number(value?.updatedAt) || now };
}

async function loadChat(jid) {
    if (!jid) return null;
    if (injectedModel || dbOn()) {
        try {
            const st = await withTimeout(
                getSettingModel().findOne({ key: elimemoryChatKey(jid) }),
                DB_TIMEOUT_MS, 'Eli memory load',
            );
            if (st && st.value && typeof st.value === 'object') return pruneChat(st.value);
        } catch (e) {
            console.log('[ELIMEMORY] load failed, no memory:', e?.message || e);
        }
    }
    return null;
}

async function saveChat(jid, value) {
    if (!jid) throw new Error('Eli memory save needs a chat id');
    if (!injectedModel && !dbOn()) throw new Error('Eli memory save failed: database is not connected');
    await withTimeout(
        getSettingModel().findOneAndUpdate({ key: elimemoryChatKey(jid) }, { value }, { upsert: true }),
        DB_TIMEOUT_MS, 'Eli memory save',
    );
    const back = await withTimeout(
        getSettingModel().findOne({ key: elimemoryChatKey(jid) }),
        DB_TIMEOUT_MS, 'Eli memory save verification',
    );
    if (!back || typeof back.value !== 'object') {
        throw new Error(`Eli memory save verification failed for ${jid}`);
    }
    return back.value;
}

// Read one chat's memory (turns + Eli-sent ids). Null when there is
// nothing saved or the store is unreadable — fail-closed, no memory.
export async function getChatMemory(jid) {
    return loadChat(jid);
}

// Append one turn (and any message ids Eli just sent) to the chat's
// memory, capped. A turn's ask/answer are capped at 1000 chars each
// so one long answer cannot bloat the doc.
export async function recordChatTurn(jid, q, a, sentIds) {
    const cur = (await loadChat(jid)) || { turns: [], sentIds: [] };
    const ids = (Array.isArray(sentIds) ? sentIds : [sentIds])
        .filter(id => typeof id === 'string' && id);
    const next = pruneChat({
        turns: [...cur.turns, {
            q: String(q || '').slice(0, 1000),
            a: String(a || '').slice(0, 1000),
            at: Date.now(),
        }],
        sentIds: [...cur.sentIds, ...ids],
        updatedAt: Date.now(),
    });
    return saveChat(jid, next);
}

// Is this message id one Eli sent in this chat? The reply trigger's
// gate — only replies to Eli's own messages may trigger Eli.
export async function isEliSentId(jid, id) {
    if (!jid || !id) return false;
    const mem = await loadChat(jid);
    return (mem?.sentIds || []).includes(id);
}

// --- pending movie (season/quality ask, batch 50 addition 3) --------------
// When Eli asks which season / which quality for a movie or series,
// the request waits here until the user answers (the next message in
// this chat that looks like a season/quality answer completes it).
// Same store pattern, key `elimemory:pending:<jid>`, 7-day TTL.
// A pending movie is SMALL: title, source, kind, season, quality.
export function elimemoryPendingKey(jid) {
    return `elimemory:pending:${String(jid || '')}`;
}

export async function getPendingMovie(jid) {
    if (!jid) return null;
    if (injectedModel || dbOn()) {
        try {
            const st = await withTimeout(
                getSettingModel().findOne({ key: elimemoryPendingKey(jid) }),
                DB_TIMEOUT_MS, 'Eli pending movie load',
            );
            const v = st?.value;
            if (v && typeof v === 'object' && typeof v.title === 'string'
                && (Date.now() - (Number(v.at) || 0)) <= MEMORY_TTL_MS) return v;
        } catch (e) {
            console.log('[ELIMEMORY] pending load failed, no pending movie:', e?.message || e);
        }
    }
    return null;
}

export async function setPendingMovie(jid, pending) {
    if (!jid) throw new Error('Eli pending movie save needs a chat id');
    if (!injectedModel && !dbOn()) throw new Error('Eli pending movie save failed: database is not connected');
    const value = { ...pending, at: Date.now() };
    await withTimeout(
        getSettingModel().findOneAndUpdate({ key: elimemoryPendingKey(jid) }, { value }, { upsert: true }),
        DB_TIMEOUT_MS, 'Eli pending movie save',
    );
    const back = await withTimeout(
        getSettingModel().findOne({ key: elimemoryPendingKey(jid) }),
        DB_TIMEOUT_MS, 'Eli pending movie save verification',
    );
    if (!back || typeof back.value !== 'object' || back.value.title !== value.title) {
        throw new Error('Eli pending movie save verification failed for ' + jid);
    }
    return back.value;
}

export async function clearPendingMovie(jid) {
    if (!jid) return;
    if (injectedModel || dbOn()) {
        try {
            await withTimeout(
                getSettingModel().findOneAndUpdate({ key: elimemoryPendingKey(jid) }, { value: null }, { upsert: true }),
                DB_TIMEOUT_MS, 'Eli pending movie clear',
            );
        } catch (e) {
            console.log('[ELIMEMORY] pending clear failed:', e?.message || e);
        }
    }
}

// Owner-wide recent asks, newest first. Empty when nothing is saved
// or the store is unreadable — fail-closed.
export async function getRecentAsks() {
    if (injectedModel || dbOn()) {
        try {
            const st = await withTimeout(
                getSettingModel().findOne({ key: ELIMEMORY_ASKS_KEY }),
                DB_TIMEOUT_MS, 'Eli asks load',
            );
            const asks = Array.isArray(st?.value?.asks) ? st.value.asks : [];
            const now = Date.now();
            return asks
                .filter(a => a && typeof a.q === 'string' && (now - (Number(a.at) || 0)) <= MEMORY_TTL_MS)
                .slice(0, MAX_ASKS);
        } catch (e) {
            console.log('[ELIMEMORY] asks load failed, no memory:', e?.message || e);
        }
    }
    return [];
}

// Prepend one ask to the owner-wide list, capped. Save verifies by
// read-back, same as the chat save.
export async function recordAsk(jid, q) {
    const cur = await getRecentAsks();
    const next = {
        asks: [{
            q: String(q || '').slice(0, 1000),
            jid: String(jid || ''),
            at: Date.now(),
        }, ...cur].slice(0, MAX_ASKS),
    };
    if (!jid) throw new Error('Eli asks save needs a chat id');
    if (!injectedModel && !dbOn()) throw new Error('Eli asks save failed: database is not connected');
    await withTimeout(
        getSettingModel().findOneAndUpdate({ key: ELIMEMORY_ASKS_KEY }, { value: next }, { upsert: true }),
        DB_TIMEOUT_MS, 'Eli asks save',
    );
    const back = await withTimeout(
        getSettingModel().findOne({ key: ELIMEMORY_ASKS_KEY }),
        DB_TIMEOUT_MS, 'Eli asks save verification',
    );
    if (!back || !Array.isArray(back.value?.asks)) {
        throw new Error('Eli asks save verification failed');
    }
    return back.value;
}
