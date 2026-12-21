// Zero MD — WhatsApp Status §6 method (batch 13, Dec 21).
// Upstream issue #2794 / PR #2841 (closed unmerged): on LID-migrated
// accounts, USync device queries for PN JIDs return an empty device list,
// so the status fan-out collapses to zero participants and the server
// rejects the stanza with 479 (SMAX_INVALID). The §6 method (research
// reports ~/workspace/research_notes/baileys-status-ultimate-method-20261217-0805/report.md
// §6 and baileys-status-latest-method-dec17-20261217-0958/report.md §5):
//   1. Resolve the audience PN→LID first (PR #2841's resolveStatusJidList,
//      verbatim logic below); unmapped PNs FAIL LOUDLY — never a mixed list.
//   2. USync pre-flight on the resolved LID list; zero devices aborts
//      instead of sending a doomed stanza.
//   3. Send with addressing_mode 'lid' on the all-LID audience.
//   0. One-time sender-key reset for status@broadcast (the old key was
//      created under the PN identity and persists in the MongoDB `sessions`
//      doc via index.js saveSession, so it survives restarts).
// HONEST CAVEAT: §6's core (all-LID + 'lid') was tried by #2794's reporter
// on upstream rc14 and still 479'd. This is the best-supported attempt,
// not a proven fix. If it 479s live, the Baileys-side method is exhausted
// (phone app, or the whatsmeow transport — a decision for the user).
// Dnuz 0.2.3 adaptations (verified against the installed source):
//   - Boom is NOT exported by @dnuzi/baileys (node probe) — the resolver
//     throws a plain Error carrying .statusCode = 400 instead.
//   - Dnuz has no awaitServerAck / resetGroupSenderKeyMemory — the plugins
//     keep their hand-rolled waitForServerAck, and the reset below deletes
//     via the auth state's own keys.set(null) API (falsy value removes the
//     file in useMultiFileAuthState: sender-key-status@broadcast.json and
//     sender-key-memory-status@broadcast.json).
//   - getLIDsForPNs does a live USync lookup on a cache miss, so an
//     "unmapped" PN means WhatsApp itself returned no LID for it.
import mongoose from 'mongoose';
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidNormalizedUser, STORIES_JID } from '@dnuzi/baileys';

export const STATUS_BROADCAST_JID = STORIES_JID; // 'status@broadcast'

// --- one-time reset flag (shared `settings` collection, house pattern) ---
export const STATUS_SENDER_KEY_RESET_KEY = (sessionKey) => `statusSenderKeyReset:${sessionKey || 'main'}`;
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

// --- Step 1: PR #2841's resolveStatusJidList, verbatim logic -------------
// Never send a PN the mapping store can't resolve — fail loudly instead
// of emitting a mixed list. Own LID is included (needed for "My status"
// on own devices). Non-LID account (no meLid): legacy PN behaviour.
export async function resolveStatusJidList({ statusJidList, meLid, getLIDsForPNs }) {
    const recipients = (statusJidList || []).map(jidNormalizedUser);
    if (!meLid) return [...new Set(recipients)];
    recipients.push(jidNormalizedUser(meLid));
    const pnRecipients = [...new Set(recipients.filter((j) => isPnUser(j) || isHostedPnUser(j)))];
    const mappings = pnRecipients.length ? (await getLIDsForPNs(pnRecipients)) || [] : [];
    const lidByPn = new Map(mappings.map(({ pn, lid }) => [jidNormalizedUser(pn), jidNormalizedUser(lid)]));
    const resolved = recipients.map((jid) => {
        if (isLidUser(jid) || isHostedLidUser(jid)) return jid;
        if (isPnUser(jid) || isHostedPnUser(jid)) {
            const lid = lidByPn.get(jid);
            if (!lid) {
                const err = new Error(`Could not resolve LID for status recipient ${jid}`);
                err.statusCode = 400;
                throw err;
            }
            return lid;
        }
        const err = new Error(`Invalid status recipient JID: ${jid}`);
        err.statusCode = 400;
        throw err;
    });
    return [...new Set(resolved)];
}

// --- Audience + addressing mode for one send ------------------------------
// Returns { lidList, meLid, addressingMode }: 'lid' + all-LID list on a
// LID-migrated account; 'pn' + the PN list unchanged on a non-LID account
// (legacy path — the mode must always match the audience's identity type).
export async function resolveStatusAudience(sock, pnAudience) {
    const rawLid = sock?.user?.lid || sock?.authState?.creds?.me?.lid || null;
    const meLid = typeof rawLid === 'string' && rawLid.trim()
        ? jidNormalizedUser(rawLid.trim())
        : null;
    if (!meLid) return { lidList: [...new Set((pnAudience || []).map(jidNormalizedUser))], meLid: null, addressingMode: 'pn' };
    const getLIDsForPNs = sock?.signalRepository?.lidMapping?.getLIDsForPNs;
    if (typeof getLIDsForPNs !== 'function') {
        throw new Error('LID mapping is unavailable on this session (signalRepository.lidMapping.getLIDsForPNs missing) — cannot build an all-LID status audience.');
    }
    const lidList = await resolveStatusJidList({
        statusJidList: pnAudience,
        meLid,
        getLIDsForPNs: (pns) => getLIDsForPNs.call(sock.signalRepository.lidMapping, pns),
    });
    return { lidList, meLid, addressingMode: 'lid' };
}

// --- Step 2: USync pre-flight --------------------------------------------
// Returns the device list; throws on zero devices (abort instead of
// sending a doomed stanza). Returns null when the pre-flight itself
// errors (logged; the caller proceeds and the server ack decides —
// same as v2's postStatus). Throws when the API is absent entirely.
export async function preflightStatusDevices(sock, lidList) {
    if (typeof sock?.getUSyncDevices !== 'function') {
        throw new Error('USync pre-flight is unavailable on this session (sock.getUSyncDevices missing) — refusing to send a status blind.');
    }
    let devices;
    try {
        devices = await sock.getUSyncDevices(lidList, true, false);
    } catch (e) {
        console.log('[STATUS-S6] USync pre-flight failed (proceeding, ack will decide):', e?.message || e);
        return null;
    }
    const count = Array.isArray(devices) ? devices.length : 0;
    if (count === 0) {
        throw new Error('USync returned zero devices for the resolved LID audience — WhatsApp would reject the status (479). Let contacts finish syncing, then retry.');
    }
    return devices;
}

// --- Owner-only retry audience (all-LID) ----------------------------------
// config.owners are bare digit strings ('94707085822'); the resolver only
// accepts full JIDs, so normalize here (same rule as the plugins'
// normalizePn: bare digits → @s.whatsapp.net).
function toPnJid(value) {
    const s = String(value || '').trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) return s + '@s.whatsapp.net';
    return s;
}

// Own LID + owner LIDs. Throws when an owner PN has no LID mapping —
// the caller catches that and skips the retry (the original 479 stands).
export async function buildOwnerOnlyLidAudience(sock, owners, meLid) {
    const pnList = [];
    const own = toPnJid(sock?.user?.id || sock?.user?.phoneNumber);
    if (own) pnList.push(own);
    for (const owner of owners || []) {
        const pn = toPnJid(owner);
        if (pn) pnList.push(pn);
    }
    const getLIDsForPNs = sock?.signalRepository?.lidMapping?.getLIDsForPNs;
    if (typeof getLIDsForPNs !== 'function') {
        throw new Error('LID mapping is unavailable on this session — cannot build an owner-only LID audience.');
    }
    return resolveStatusJidList({
        statusJidList: pnList,
        meLid,
        getLIDsForPNs: (pns) => getLIDsForPNs.call(sock.signalRepository.lidMapping, pns),
    });
}

// --- Step 0: sender-key reset --------------------------------------------
// Deletes the stored sender key + sender-key-memory for status@broadcast
// via the auth state's own API (falsy value removes the file in
// useMultiFileAuthState). Returns { deletedSenderKey, deletedMemory,
// deleted }. Never deletes anything else. Throws on key-store errors —
// the caller (index.js boot) catches and continues.
export async function resetStatusSenderKey(authState) {
    if (!authState?.keys?.get || !authState?.keys?.set) {
        throw new Error('Auth key store is unavailable — cannot reset the status sender key.');
    }
    const [senderKey, memory] = await Promise.all([
        authState.keys.get('sender-key', [STATUS_BROADCAST_JID]),
        authState.keys.get('sender-key-memory', [STATUS_BROADCAST_JID]),
    ]);
    const hasSenderKey = Boolean(senderKey?.[STATUS_BROADCAST_JID]);
    const hasMemory = Boolean(memory?.[STATUS_BROADCAST_JID]);
    if (!hasSenderKey && !hasMemory) return { deletedSenderKey: false, deletedMemory: false, deleted: false };
    await authState.keys.set({
        'sender-key': { [STATUS_BROADCAST_JID]: null },
        'sender-key-memory': { [STATUS_BROADCAST_JID]: null },
    });
    return { deletedSenderKey: hasSenderKey, deletedMemory: hasMemory, deleted: true };
}

// One-time wrapper for boot (index.js start(), before makeWASocket — the
// socket does not exist yet, so this IS the "socket stopped" reset).
// Flag lives in the settings collection, keyed per session. Order:
// delete → persist the deletion (caller's saveSession, so the MongoDB
// `sessions` doc drops the files too) → write the flag. If the flag
// can't be read (MongoDB down) the delete still runs — it is harmless
// to repeat, and the next boot retries the flag. Never throws.
export async function resetStatusSenderKeyOnce({ authState, sessionKey, persist }) {
    const key = STATUS_SENDER_KEY_RESET_KEY(sessionKey);
    try {
        if (dbOn()) {
            const st = await withTimeout(
                getSettingModel().findOne({ key }),
                DB_TIMEOUT_MS, 'Status sender-key reset flag load',
            );
            if (st?.value?.done === true) return { ok: true, alreadyDone: true, deleted: false };
        }
    } catch (e) {
        console.log('[STATUS-RESET] Flag read failed, resetting anyway:', e?.message || e);
    }
    let reset;
    try {
        reset = await resetStatusSenderKey(authState);
    } catch (e) {
        return { ok: false, deleted: false, error: e?.message || String(e) };
    }
    if (reset.deleted && typeof persist === 'function') {
        try { await persist(); } catch (e) {
            console.log('[STATUS-RESET] Persist after delete failed (flag still written, next boot re-checks):', e?.message || e);
        }
    }
    try {
        if (dbOn()) {
            await withTimeout(
                getSettingModel().findOneAndUpdate(
                    { key }, { value: { done: true, at: new Date().toISOString() } }, { upsert: true },
                ),
                DB_TIMEOUT_MS, 'Status sender-key reset flag save',
            );
        }
    } catch (e) {
        console.log('[STATUS-RESET] Flag save failed (reset done, next boot retries the flag):', e?.message || e);
    }
    return { ok: true, alreadyDone: false, deleted: reset.deleted };
}
