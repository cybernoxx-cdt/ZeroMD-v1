// Per-number auto-answer OFF list (`.noanswer`) — batch 29.
//
// The Developer Owner types a number and turns OFF auto-answer for
// THAT number only, with .bconnect-style native menu buttons. A listed
// number's calls simply ring unanswered — NOT rejected. That is the
// difference from `.call-block`: BLOCK = the call is auto-REJECTED
// (adapter blocklist, enforced in the adapter's incoming-offer wrapper
// before index.js ever sees it); NOANSWER = the call is ignored (the
// index.js gate returns before the accept). Separate lists; block
// takes precedence automatically, because a blocked number never
// reaches the gate at all.
//
// Storage: ONE MongoDB doc per session in the `settings` collection,
// key `autoAnswerOff:<sessionKey>`, value = array of digit strings
// (the batch-26/28 namespaced pattern — never a bare shared key, so
// one session's list can never clobber another's). The gate reads an
// in-memory Set (this module's cache), populated at boot and updated
// on every toggle — the toggle and the gate read the SAME list.
// Save is verified by read-back (batch-28 pattern): a dropped write
// throws instead of looking saved. A local-file mirror
// (`./data/settings.json`) is written on every save, but it NEVER
// overrides MongoDB: load reads MongoDB whenever the connection is
// up, and the file only when it is down.
//
// Caller matching: the gate matches on the caller's PN
// (`incoming.callerPn`, resolved by the library from the offer
// stanza's `caller_pn` attr — see messages-recv.js), falling back to
// the raw offer JID digits. A caller that arrives as a bare @lid with
// no caller_pn cannot match a PN entry — the same limit the blocklist
// has (its isBlocked() cleans the raw JID the same way).
//
// Store interface (the real `Setting` mongoose model, or a fake with
// the same surface in tests): findOne({ key }), findOneAndUpdate(
// { key }, { value }, { upsert }), find({}).
import mongoose from 'mongoose';
import fs from 'node:fs';
import path from 'node:path';

const clean = (v) => String(v || '').replace(/[^0-9]/g, '');
export function cleanNoAnswerNum(n) { return clean(n); }

export function noAnswerKey(sessionKey) {
    return `autoAnswerOff:${sessionKey}`;
}

const SETTINGS_FILE = './data/settings.json';
const DB_TIMEOUT_MS = 3000;

const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms)),
]);

// The Setting model (same schema/collection as index.js + antidelete.js
// + lib/bconnect.js). Test seam: setSettingModel() lets a mock test
// inject an in-memory model; passing null restores the real one.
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

// --- local-file fallback (same file as index.js loadSettings) -----------
function readLocal(key) {
    try {
        if (!fs.existsSync(SETTINGS_FILE)) return undefined;
        const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
        return j?.[key];
    } catch { return undefined; }
}

function writeLocal(key, value) {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    const current = fs.existsSync(SETTINGS_FILE)
        ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8') || '{}') : {};
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, [key]: value }, null, 2));
}

// Local-file (`./data/settings.json`) resolver: the stored value must be
// an array of digit strings; anything else is ignored (a corrupted
// entry must not flip the list).
export function resolveNoAnswerFromJson(j, sessionKey) {
    const v = j?.[noAnswerKey(sessionKey)];
    if (!Array.isArray(v)) return [];
    return [...new Set(v.map(clean).filter(Boolean))].sort();
}

// --- gate cache (in-memory Set, the gate's source of truth) -------------
// Populated at boot (index.js loadSettings) and updated on every toggle
// below, so the toggle and the gate never disagree within a run.
let noAnswerSet = new Set();
export function getNoAnswerSet() { return new Set(noAnswerSet); }
export function setNoAnswerCache(list) {
    noAnswerSet = new Set((list || []).map(clean).filter(Boolean));
}
export function clearNoAnswerCache() { noAnswerSet = new Set(); }
export function isNoAnswerNumber(num) {
    const n = clean(num);
    return !!n && noAnswerSet.has(n);
}

// --- load / save ----------------------------------------------------------
// Read this session's off-list: MongoDB when up, local file when down.
// Never throws (an unreadable list means "answer everything", today's
// behaviour).
export async function loadNoAnswerList(sessionKey) {
    try {
        if (dbOn()) {
            const row = await withTimeout(
                getSettingModel().findOne({ key: noAnswerKey(sessionKey) }),
                DB_TIMEOUT_MS, 'No-answer list load',
            );
            if (row && Array.isArray(row.value)) {
                return [...new Set(row.value.map(clean).filter(Boolean))].sort();
            }
            return [];
        }
        return resolveNoAnswerFromJson(
            fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8')) : {},
            sessionKey,
        );
    } catch (e) {
        console.log('[NOANSWER] List load failed, answering all numbers:', e?.message || e);
        return [];
    }
}

// Save this session's off-list on its namespaced key, then read it back —
// the toggle path and the gate/load path must read the SAME key, and a
// write that did not land must throw instead of looking saved (the
// batch-28 saveAutoCallState pattern). On success the gate cache is
// updated and the local mirror is written; when MongoDB is down the
// local file IS the store (same as lib/bconnect.js).
export async function saveNoAnswerList(sessionKey, list) {
    const cleanList = [...new Set((list || []).map(clean).filter(Boolean))].sort();
    if (dbOn()) {
        await withTimeout(
            getSettingModel().findOneAndUpdate(
                { key: noAnswerKey(sessionKey) }, { value: cleanList }, { upsert: true },
            ),
            DB_TIMEOUT_MS, 'No-answer list save',
        );
        const back = await withTimeout(
            getSettingModel().findOne({ key: noAnswerKey(sessionKey) }),
            DB_TIMEOUT_MS, 'No-answer list verify',
        );
        if (!back || !Array.isArray(back.value) || back.value.join(',') !== cleanList.join(',')) {
            throw new Error(`no-answer save verification failed for ${sessionKey}: wrote [${cleanList.join(',')}], read back [${Array.isArray(back?.value) ? back.value.join(',') : back?.value}]`);
        }
        setNoAnswerCache(cleanList);
        try { writeLocal(noAnswerKey(sessionKey), cleanList); } catch {}
        return { saved: 'mongo', verified: true, list: cleanList };
    }
    writeLocal(noAnswerKey(sessionKey), cleanList);
    setNoAnswerCache(cleanList);
    return { saved: 'local', verified: true, list: cleanList };
}

// --- toggle helpers (what the plugin calls) -------------------------------
// The effective list is the union of the stored list and the gate cache:
// a toggle whose save failed still applies to this run (cache), and the
// next toggle must not drop it. The cache is updated BEFORE the save is
// attempted, so the number is ignored immediately even if the save then
// fails — the caller gets the ⚠️ line and the loud log in that case.
async function currentList(sessionKey) {
    const stored = await loadNoAnswerList(sessionKey);
    return [...new Set([...stored, ...getNoAnswerSet()])].sort();
}

export async function addNoAnswerNumber(sessionKey, num) {
    const n = clean(num);
    if (!n || n.length < 10 || n.length > 15) return { ok: false, reason: 'invalid' };
    const base = await currentList(sessionKey);
    if (base.includes(n)) {
        setNoAnswerCache(base);
        return { ok: true, already: true, list: base, saved: 'current', verified: true };
    }
    const next = [...base, n].sort();
    setNoAnswerCache(next);
    try {
        const res = await saveNoAnswerList(sessionKey, next);
        return { ok: true, list: next, saved: res.saved, verified: res.verified };
    } catch (e) {
        console.log('❌ .noanswer save FAILED (MongoDB — applies to this run, restart may restore the old list):', e?.message || e);
        try { writeLocal(noAnswerKey(sessionKey), next); } catch {}
        return { ok: true, list: next, saved: 'local', verified: false };
    }
}

export async function removeNoAnswerNumber(sessionKey, num) {
    const n = clean(num);
    if (!n || n.length < 10 || n.length > 15) return { ok: false, reason: 'invalid' };
    const base = await currentList(sessionKey);
    if (!base.includes(n)) {
        setNoAnswerCache(base);
        return { ok: true, already: true, list: base, saved: 'current', verified: true };
    }
    const next = base.filter((x) => x !== n);
    setNoAnswerCache(next);
    try {
        const res = await saveNoAnswerList(sessionKey, next);
        return { ok: true, list: next, saved: res.saved, verified: res.verified };
    } catch (e) {
        console.log('❌ .noanswer save FAILED (MongoDB — applies to this run, restart may restore the old list):', e?.message || e);
        try { writeLocal(noAnswerKey(sessionKey), next); } catch {}
        return { ok: true, list: next, saved: 'local', verified: false };
    }
}
