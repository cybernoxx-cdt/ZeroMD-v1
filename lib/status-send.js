// Zero MD — shared WhatsApp Status send path (batch 31, Dec 24).
// FULL REWRITE of the old §6 send path (lib/status-resolve.js, batch 13
// — DELETED). Research verdict, Dec 24 2026
// (research_notes/baileys-status-upload-latest-working-log-20261224-0509/report.md):
//   - NO verified Baileys code path posts a status from a LID-migrated
//     account. #2794 stale-closed (no fix), PR #2841 closed unmerged,
//     upstream 7.3.0 has no status fix and no sendStatus, @dnuzi/baileys
//     0.2.3 (npm latest still 0.2.3) has no status fix. The user was
//     told this plainly and still chose the Baileys rebuild.
//   - The ONE axis §6 never tried on this account: an all-LID audience
//     with NO addressing_mode attribute on the stanza. §6 forced the
//     'lid' value through additionalAttributes; #2794 trial 3 (all-LID
//     + forced 'lid') 479'd; a JaWa note says a status stanza carrying
//     an addressing_mode attribute is itself rejected with 479. PR #2841
//     resolves PN→LID and deliberately does NOT force the attribute.
//     This batch is that combination: #2841 audience resolution, no
//     attribute on the stanza, honest ack, decisive instrumentation.
//   - Installed @dnuzi/baileys 0.2.3 (verified in source, NOT the report
//     alone):
//     * sock.sendStatus (socket-builder.js:128) is a thin wrapper: it
//       requires a non-empty statusJidList and forwards to
//       sendMessage('status@broadcast', {..., status:true},
//       {broadcast:true, statusJidList}).
//     * relayMessage (messages-send.js:603-604) appends statusJidList
//       VERBATIM — no PN→LID resolution, no dedup, no sender-LID
//       injection. The caller must build the list.
//     * addressing_mode is set by the library ONLY for groups (:611);
//       for status it comes ONLY from caller additionalAttributes.
//       The sender-key identity still defaults to meLid (:629/:670,
//       `groupAddressingMode || 'lid'`), so dropping the attribute
//       does NOT change the key identity — it only removes the
//       attribute from the stanza.
//     * sendMessage does NOT await the server ack (no
//       sendWithAckTracking in 0.2.3) — the ack is swallowed by the
//       library. The plugin's waitForServerAck (sock.waitForMessage,
//       socket-core.js:126) is the only honest-ack path.
//   - Honest framing: this is the cleanest best-supported Baileys
//     attempt + honest error reporting + decisive instrumentation.
//     It is EXPECTED to possibly still 479 on this LID account. If the
//     live test 479s, the remaining option is the whatsmeow transport
//     (already offered, NOT built here).
//   - What was REMOVED with §6: the forced 'lid' attribute on the
//     stanza, the one-time sender-key reset at boot
//     ([STATUS-RESET] in index.js — already ran once per session, flag
//     `statusSenderKeyReset:<sessionKey>` in the settings collection),
//     and the old lib file itself. What was KEPT (moved here verbatim):
//     the #2841 PN→LID resolver, the USync pre-flight, the owner-only
//     retry audience, the ack wait, the EMFILE split-half retry, and
//     the batch-11 encode ladder (plugins/upstatus.js + plugins/ssong.js).
//   - Both .upstatus and .ssong send through this ONE shared path now
//     (their duplicated sendStatusPart/waitForServerAck copies are gone).
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidNormalizedUser, STORIES_JID } from '@dnuzi/baileys';

export const STATUS_BROADCAST_JID = STORIES_JID; // 'status@broadcast'
export const STATUS_ACK_TIMEOUT_MS = 25000;

// --- Audience: PR #2841's resolveStatusJidList, verbatim logic ---------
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

// --- Audience + identity for one send ------------------------------------
// Returns { lidList, meLid } — NO addressing mode: the send carries no
// addressing_mode attribute (batch 31, see header). 'lid' + all-LID list
// on a LID-migrated account; 'pn' + the PN list unchanged on a non-LID
// account (the library's sender-key identity still follows the account:
// meLid when present, meId otherwise — messages-send.js:629/:670).
export async function resolveStatusAudience(sock, pnAudience) {
    const rawLid = sock?.user?.lid || sock?.authState?.creds?.me?.lid || null;
    const meLid = typeof rawLid === 'string' && rawLid.trim()
        ? jidNormalizedUser(rawLid.trim())
        : null;
    if (!meLid) return { lidList: [...new Set((pnAudience || []).map(jidNormalizedUser))], meLid: null };
    const getLIDsForPNs = sock?.signalRepository?.lidMapping?.getLIDsForPNs;
    if (typeof getLIDsForPNs !== 'function') {
        throw new Error('LID mapping is unavailable on this session (signalRepository.lidMapping.getLIDsForPNs missing) — cannot build an all-LID status audience.');
    }
    const lidList = await resolveStatusJidList({
        statusJidList: pnAudience,
        meLid,
        getLIDsForPNs: (pns) => getLIDsForPNs.call(sock.signalRepository.lidMapping, pns),
    });
    return { lidList, meLid };
}

// --- USync pre-flight ------------------------------------------------------
// Returns the device list; throws on zero devices (abort instead of
// sending a doomed stanza). Returns null when the pre-flight itself
// errors (logged; the caller proceeds and the server ack decides).
// Throws when the API is absent entirely.
export async function preflightStatusDevices(sock, lidList) {
    if (typeof sock?.getUSyncDevices !== 'function') {
        throw new Error('USync pre-flight is unavailable on this session (sock.getUSyncDevices missing) — refusing to send a status blind.');
    }
    let devices;
    try {
        devices = await sock.getUSyncDevices(lidList, true, false);
    } catch (e) {
        console.log('[UPSTATUS] USync pre-flight failed (proceeding, ack will decide):', e?.message || e);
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

// --- Honest server ack -----------------------------------------------------
// Wait for the server <ack> for a sent message stanza. sendMessage only
// proves the stanza was written to the socket — the ack is the only
// bot-side proof WhatsApp accepted the status. An ack carrying an error
// attribute, or no ack within the timeout, means it was NOT posted.
// (sock.waitForMessage, socket-core.js:126 — listens for TAG:<msgId>.)
export async function waitForServerAck(sock, messageId) {
    if (typeof sock.waitForMessage !== 'function') {
        throw new Error('Status verification is unavailable on this session.');
    }
    const ack = await sock.waitForMessage(messageId, STATUS_ACK_TIMEOUT_MS);
    if (!ack) throw new Error('WhatsApp did not acknowledge the status upload within 25 seconds. It was not posted.');
    if (ack.tag !== 'ack') throw new Error('Unexpected server response while posting the status.');
    const error = ack.attrs?.error;
    if (error) {
        // Carry the code on the error so the caller can retry on 479
        // (SMAX_INVALID) with the owner-only audience.
        const err = new Error('WhatsApp rejected the status upload (server error ' + error + ').');
        err.ackError = String(error);
        throw err;
    }
    return ack;
}

// --- One status part to the resolved audience ------------------------------
// Module-level (and exported) so the send is verifiable without driving
// a whole plugin. Dnuz sock.sendStatus(content, { statusJidList }) —
// the audience goes in options.statusJidList; sendStatus forwards into
// sendMessage('status@broadcast', ...) with broadcast:true. The send
// carries NO additionalAttributes: no addressing_mode attribute on the
// stanza (batch 31 — the one axis §6 never tried). Every send is gated
// on the server ack — no ack, no success. One outcome line per attempt
// carries the audience size + LID/PN breakdown, the addressing
// actually used, the pre-flight device count, and the ack result —
// the live test must be able to say which of the four #2794 outcomes
// it matches.
// Batch 34: opts.backgroundColor is forwarded into the sendStatus
// options — the library computes backgroundArgb for ptt:true audio
// statuses from it (message-compose.js:509,545), which is what makes
// an audio status render as a voice note with a waveform. It is only
// ever passed for audio parts; video sends are unchanged.
export async function sendStatusPart(sock, payload, audience, opts = {}) {
    const list = [...(audience || [])];
    const lidCount = list.filter((j) => isLidUser(j) || isHostedLidUser(j)).length;
    const pnCount = list.filter((j) => isPnUser(j) || isHostedPnUser(j)).length;
    const usyncDevices = opts?.usyncDevices ?? 'unknown';
    const outcome = (ack) => `[UPSTATUS] attempt: audience=${list.length} (LID ${lidCount}, PN ${pnCount}), addressing=none, usyncDevices=${usyncDevices}, ack=${ack}`;
    try {
        const sent = await sock.sendStatus(
            { ...payload, contextInfo: { featureEligibilities: { canBeReshared: true } } },
            { statusJidList: list, ...(opts?.backgroundColor ? { backgroundColor: opts.backgroundColor } : {}) });
        const id = sent?.key?.id;
        if (!id) throw new Error('WhatsApp returned no message key for the status upload.');
        await waitForServerAck(sock, id);
        console.log(outcome('ok id=' + id));
        return sent;
    } catch (error) {
        console.log(outcome('error ' + (error?.ackError || error?.message || error)));
        if (/EMFILE|ENFILE|too many open files/i.test(error?.message || '') && list.length > 10) {
            const half = Math.ceil(list.length / 2);
            console.warn('[UPSTATUS] EMFILE with audience', list.length, '- retrying in halves');
            await sendStatusPart(sock, payload, list.slice(0, half), opts);
            await new Promise(r => setTimeout(r, 1500));
            return sendStatusPart(sock, payload, list.slice(half), opts);
        }
        throw error;
    }
}
