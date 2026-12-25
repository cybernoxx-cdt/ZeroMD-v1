// Batch 53 — aiRich helper (Download Bypass handling).
//
// @dnuzi/baileys 0.2.4 ships `sock.aiRich()` — a chainable builder for
// Meta AI-style rich messages (title, text with markdown/links,
// tables, code, images, video, suggest pills, process, HTML). Both
// `builder.send(jid)` and `sendMessage(jid, { aiRich })` have
// **bypassDownload ON by default**: after relaying, the library edits
// the sent message in place (via buildEdit) so the client renders it
// without downloading first. Bypass stays ON everywhere in this bot —
// never pass `bypassDownload: false` without a traced reason.
//
// The one failure mode that matters: if the bypass edit fails, the
// library THROWS an error with `error.relayedKey` set to the key of
// the message that was ALREADY SENT. That is not a send failure — the
// message is delivered. sendAiRich() treats it as delivered: it logs
// the failed bypass, returns { delivered: true, key: relayedKey,
// bypassFailed: true }, and NEVER resends (a resend would duplicate
// the message) and NEVER crashes the handler. A real send failure (no
// relayedKey) still throws, so the caller's fallback chain runs.
export async function sendAiRich(sock, jid, build, opts = {}) {
    const builder = typeof sock?.aiRich === 'function'
        ? sock.aiRich()
        : null;
    if (!builder) throw new Error('This Baileys build has no aiRich builder.');
    const built = build(builder);
    try {
        const sent = await (built?.send ? built.send(jid, opts) : builder.send(jid, opts));
        const key = sent?.key || sent?.message?.key || null;
        return { delivered: true, key, bypassFailed: false };
    } catch (e) {
        // Bypass edit failed AFTER the relay: the message is already
        // delivered. Log it, count it as sent, do not resend.
        if (e?.relayedKey) {
            console.log(`[AI-RICH] bypass edit failed for ${jid} (message already delivered, key ${e.relayedKey?.id || '?'}) — leaving it, no resend`);
            return { delivered: true, key: e.relayedKey, bypassFailed: true };
        }
        throw e;
    }
}

// A failed aiRich send that is NOT a relayedKey failure is a real
// failure — the caller falls back to its plain/native send. This
// predicate is exported so callers (and tests) can tell the two apart
// without re-implementing the check.
export function isRelayedKeyError(error) {
    return !!(error && error.relayedKey);
}
