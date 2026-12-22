// Per-session auto-call (`.call` on/off) state — batch 28.
//
// The `settings` MongoDB collection is SHARED by every session worker
// (one child process per slot), so the key MUST be namespaced per
// session: `autoCall:<SESSION_KEY>` (the batch-26 pattern —
// `audioUrl:god-voip-md-N`). The old bare `autoCall` key was one
// document for all four sessions, which produced the Dec 22 ~16:58
// report exactly: `.call off` on session 1 wrote the shared doc and
// flipped session 1's in-memory flag, but sessions 2–4 kept
// CALL_ON=true in memory (loadSettings runs once at boot, never
// refreshes) — and the same incoming call is offered to TWO sessions
// (batch 27 dual-accept, run #995), so the other session answered it
// while his own status card said OFF.
//
// Read order (load): namespaced key → legacy bare key → default. The
// bare key is READ-ONLY legacy now: sessions that never saved their
// own key keep their old behaviour on first boot after the push, and
// setCallOn never writes it again.
// The local-file mirror (`./data/settings.json`) is written on EVERY
// toggle, but it NEVER overrides MongoDB: loadSettings reads MongoDB
// whenever the connection is up, and the file only when it is down.
// Save verification: saveAutoCallState reads the key back and throws
// when the write did not land, so a dropped MongoDB write can never
// look like a saved OFF (the old setCallOn swallowed the error and
// the reply showed the in-memory flag).
//
// Store interface (the real `Setting` mongoose model, or a fake with
// the same surface in tests): findOne({ key }), findOneAndUpdate(
// { key }, { value }, { upsert }), find({}).

export const AUTO_CALL_LEGACY_KEY = 'autoCall';

export function autoCallKey(sessionKey) {
    return `autoCall:${sessionKey}`;
}

// Load one session's state: namespaced doc wins, legacy bare doc is
// the fallback for sessions that never saved, default last.
export async function loadAutoCallState(store, sessionKey, defaultValue) {
    const namespaced = await store.findOne({ key: autoCallKey(sessionKey) });
    if (namespaced && typeof namespaced.value === 'boolean') return namespaced.value;
    const legacy = await store.findOne({ key: AUTO_CALL_LEGACY_KEY });
    if (legacy && typeof legacy.value === 'boolean') return legacy.value;
    return defaultValue;
}

// Save one session's state on its namespaced key, then read it back —
// the toggle path and the gate/load path must read the SAME key, and a
// write that did not land must throw instead of looking saved.
export async function saveAutoCallState(store, sessionKey, value) {
    await store.findOneAndUpdate({ key: autoCallKey(sessionKey) }, { value }, { upsert: true });
    const back = await store.findOne({ key: autoCallKey(sessionKey) });
    if (back?.value !== value) {
        throw new Error(`auto-call save verification failed for ${sessionKey}: wrote ${value}, read back ${back?.value}`);
    }
    return back.value;
}

// Every saved auto-call state, for the bare `.call` status card: one
// row per session that saved its own key, plus the legacy bare key
// (flagged) when it exists. Sorted: sessions first, legacy last.
export async function listAutoCallStates(store) {
    const docs = await store.find({});
    const rows = [];
    for (const d of docs || []) {
        if (d?.key === AUTO_CALL_LEGACY_KEY) {
            if (typeof d.value === 'boolean') rows.push({ sessionKey: null, value: d.value, legacy: true });
        } else if (typeof d?.key === 'string' && d.key.startsWith('autoCall:') && typeof d.value === 'boolean') {
            rows.push({ sessionKey: d.key.slice('autoCall:'.length), value: d.value, legacy: false });
        }
    }
    rows.sort((a, b) => {
        if (a.legacy !== b.legacy) return a.legacy ? 1 : -1;
        return String(a.sessionKey || '').localeCompare(String(b.sessionKey || ''));
    });
    return rows;
}

// Local-file (`./data/settings.json`) resolver: same order as the
// MongoDB load — namespaced key, then the bare key, then the default.
// Non-boolean values are ignored (a corrupted entry must not flip the
// switch).
export function resolveAutoCallFromJson(j, sessionKey, defaultValue) {
    if (j && typeof j[autoCallKey(sessionKey)] === 'boolean') return j[autoCallKey(sessionKey)];
    if (j && typeof j[AUTO_CALL_LEGACY_KEY] === 'boolean') return j[AUTO_CALL_LEGACY_KEY];
    return defaultValue;
}
