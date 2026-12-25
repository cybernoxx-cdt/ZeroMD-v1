// Per-chat AI-chat toggle (`.aichat on/off`) — batch 48 (Eli).
//
// The bare `eli ` trigger fires ONLY in chats where `.aichat on` was
// typed for THAT chat (default OFF everywhere). The setting is keyed by
// the CHAT JID, not the session: `aichat:<jid>`.
//
// House pattern (lib/auto-call.js, batch 28): the `settings` MongoDB
// collection is SHARED by every session worker, so the key MUST be
// namespaced — here per chat, never a bare shared key. Save verifies by
// read-back and throws when the write did not land, so a dropped write
// can never look like a saved ON.
//
// Deliberate deviation from auto-call/auto-status: NO local-file mirror
// and NO cache. This toggle is low-stakes and fail-closed — if MongoDB
// is down, reads return OFF (safe default) and saves fail honestly
// (the toggle replies an error instead of pretending it saved). That
// also keeps the store hermetic in tests: the setSettingModel seam lets
// a mock model stand in for MongoDB with no files touched.
//
// Store interface (the real `Setting` mongoose model, or a fake with
// the same surface in tests): findOne({ key }), findOneAndUpdate(
// { key }, { value }, { upsert }).

import mongoose from 'mongoose';

export function aichatKey(jid) {
    return `aichat:${String(jid || '')}`;
}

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

// Read one chat's state. MongoDB first; anything unreadable (down,
// timeout, wrong shape) falls back to the safe default OFF.
export async function getAiChatOn(jid) {
    if (!jid) return false;
    if (injectedModel || dbOn()) {
        try {
            const st = await withTimeout(
                getSettingModel().findOne({ key: aichatKey(jid) }),
                DB_TIMEOUT_MS, 'AI chat load',
            );
            if (st && typeof st.value === 'boolean') return st.value;
        } catch (e) {
            console.log('[AICHAT] load failed, defaulting OFF:', e?.message || e);
        }
    }
    return false;
}

// Save one chat's state on its namespaced key, then read it back —
// the toggle path and the gate path must read the SAME key, and a
// write that did not land must throw instead of looking saved.
export async function saveAiChatOn(jid, value) {
    if (!jid) throw new Error('AI chat save needs a chat id');
    if (!injectedModel && !dbOn()) throw new Error('AI chat save failed: database is not connected');
    await withTimeout(
        getSettingModel().findOneAndUpdate({ key: aichatKey(jid) }, { value }, { upsert: true }),
        DB_TIMEOUT_MS, 'AI chat save',
    );
    const back = await withTimeout(
        getSettingModel().findOne({ key: aichatKey(jid) }),
        DB_TIMEOUT_MS, 'AI chat save verification',
    );
    if (back?.value !== value) {
        throw new Error(`AI chat save verification failed for ${jid}: wrote ${value}, read back ${back?.value}`);
    }
    return back.value;
}
