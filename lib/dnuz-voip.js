// Adapter between Zero MD v2's call commands and @dnuzi/baileys 0.2.3's
// BUILT-IN Voip engine (`@dnuzi/baileys/voip`).
//
// Replaces the old VoIP adapter (previous engine 0.0.9 makeVoipClient). Dnuz needs NO
// wrtc relay, NO tcToken handling, NO native module beyond ffmpeg/ffprobe:
// one `Voip` instance per socket, created after the socket opens; a
// reconnect gets a new socket, so index.js creates a fresh adapter (and
// calls end() on the stale one) on every reconnect.
//
// Exported interface — SAME names/signatures as the old adapter, so
// index.js, plugins/gcall.js and lib/call-screener.js need no changes
// beyond the import line:
//   buildCallOptions(file, kind)     — compat shim, returns a media descriptor
//   createVoipAdapter(sock, opts)    — async, returns the adapter object
//   getVoipRuntime()                 — the current adapter (or null); the
//                                      VoIP plugins read the adapter through
//                                      this instead of index.js state.
// Adapter object:
//   .client / .voip / .manager       — the underlying Dnuz Voip instance
//   .sock                            — the Baileys socket
//   .controller                      — VoipController (settings + blocklist
//                                      store ONLY — it is NEVER started, so it
//                                      never auto-answers; index.js owns
//                                      auto-answer via CALL_ON + answerIncoming)
//   .activeCall()                    — first live call, or null
//   .activeCount()                   — number of live calls (adapter-tracked)
//   .getActiveCalls() / .getRinging()— live calls / ringing offers (normalized)
//   .call(number, file, kind)        — outgoing 1:1 audio/video call
//   .callMany(targets, file, kind)   — dial several numbers at once
//   .callGroup(groupJid, file, kind) — MULTI-DIAL (see header below)
//   .acceptIncoming({ id, from, isVideo }) — answer an incoming 1:1 offer
//                                      on silence; use playIncoming() for media
//   .acceptIncomingAsync(opts)       — async version (resolves to the real call)
//   .acceptOffer(callId, media)      — answer a ringing offer with media
//                                      (the .accept plugin path)
//   .rejectOffer(callId)             — reject a ringing offer
//   .playIncoming(call, file, isVideo) — swap real media into an
//                                      already-answered incoming call
//   .playAudio(callId, source) / .playVideo(callId, source)
//                                    — load/swap media into a live call
//   .hangup(callId)                  — hang up one call (or all, if no id)
//   .reject(callId, from)            — reject a ringing incoming call
//   .end()                           — hang up everything; discard adapter
//   .onIncoming(listener) / .on(event, listener) / .off(event, listener)
//   .mute(callId, value) / .silent(callId, value) / .upgradeToVideo(callId)
//   .react(callId, emoji) / .raiseHand(callId, value) / .shareScreen(callId, value)
//   .inboundStream(call, jid)        — Readable of inbound s16le PCM
//                                      (from the call's 'inbound_audio' events)
//   .startRecording(callId, opts) / .stopRecording(callId)
//   .stopAndSendRecording(callId, opts) / .isRecording(callId)
//   .getActiveRecordingIds() / .listRecordings(dir, limit)
//   .createCallLink(media)           — WhatsApp call link token
//   .getSettings() / .configure(patch) — VoIP settings (mode, resolution,
//                                      delay, loop, autorec, rec-to, media URLs)
//   .block(num) / .unblock(num) / .isBlocked(num) / .getBlocklist()
//   .getHistory(limit) / .getStats() — call log + statistics
//
// ---------------------------------------------------------------------------
// .gcall — READ THIS: Dnuz has NO group-call API (no callGroup /
// joinGroupCall / startGroupCall anywhere in @dnuzi/baileys/src/voip).
// `callGroup()` below is MULTI-DIAL, not a group call: it dials every
// group member (except the bot itself) as a SEPARATE 1:1 call via
// `voip.callMany()`. The members do NOT join one shared call and cannot
// hear each other; each member gets their own private call from the bot
// playing the same media. This is a deliberate, honest stand-in for
// `.gcall`, NOT a true WhatsApp group call. If a true group call is ever
// required, it cannot be built on this library as shipped — do not
// relabel this as one.
// ---------------------------------------------------------------------------
//
// Dnuz API facts this file relies on (verified against the INSTALLED
// 0.2.3 source, node_modules/@dnuzi/baileys/src/voip/index.js):
//   new Voip(sock, { ffprobePath, voipLogLevel, tmpDir, maxConcurrentCalls })
//   voip.call(jid, media, resolution?, options?) -> VoipCall
//     media: local path | URL (Dnuz downloads it; audio <=20 MB, video
//     <=50 MB) | { audio } | { video } | playlist array | 'silence'.
//   voip.accept(callId, media?, resolution?, options?) -> VoipCall
//   voip.reject(callId, reason) / voip.rejectCall(callId, reason)
//   voip.hangup(callId) -> coordinator.endCall(callId)
//   voip.callMany([targets], media, resolution?, options?)
//     -> [{ jid, call } | { jid, error }] (Promise.allSettled)
//   voip.listen() — connects the client; safe to call twice
//   voip.on(event, listener) — coordinator events; throws unless listen() ran
//   voip.onIncoming(listener) — normalized { callId, jid, creator, isVideo,
//     canAccept, info } for 'call_incoming'
//   voip.calls — live VoipCall array; voip.incoming — ringing CallInfo list
//   voip.coordinator — WaVoipCoordinator (loadAudio/loadVideo/
//     startVideoMidCall/stopVideoMidCall/setMute/setScreenShare/
//     sendReaction/getCall/getCalls/rejectCall/endCall)
//   voip.createController(options) -> VoipController (auto-answer modes
//     both/audio/video/reject/ignore + answer delay + blocklist + history
//     + stats + auto-record). NOT started here — see .controller above.
//   voip.end(force) — hangs up all calls (force only clears the set)
//   VoipCall events: ringing, connected, ended(reason), error, item,
//     playlist_looped, playlist_ended, downgraded, silent, peer_mute,
//     hand_raise, reaction, screen_share, peer_video, inbound_audio,
//     inbound_video, audio_finished
//   VoipCall methods: hangup(), end(), silent(value), mute(value),
//     raiseHand(), react(), shareScreen(), upgradeToVideo(),
//     .callId, .target, .isVideoDowngraded, .isSilenced, .isRecording,
//     .record(opts), .stopRecording(), .stopAndSendRecording(opts)
//   'inbound_audio' payloads are Float32Array (16 kHz mono, from the
//     Opus decoder's decodeFloat) — inboundStream() converts them to
//     s16le Buffers with the library's own float32ToPcm16, so the
//     call screener (which records s16le PCM) works unchanged.
//   The client resolves PN→LID itself (voipClient resolvePeerLid via
//     sock.signalRepository.lidMapping.getLIDForPN), so the adapter dials
//     with plain phone-number digits and does NO session migration or
//     USync pre-flight (the old adapter needed both; Dnuz does not).
//
// Batch 53 — @dnuzi/baileys 0.2.4: the vendored WASM VoIP engine
// (src/voip/wasm/, ~4.1 MB Rust compiled to WebAssembly) is the
// DEFAULT (`new Voip(sock, { engine: 'wasm' })` — `engine: 'js'` opts
// back into the 0.2.3 JS engine). The adapter runs on WASM by default
// and falls back to JS only if the WASM fails to load at listen().
// WASM-mode facts (read from the installed 0.2.4 source):
//   - `voip.coordinator` is NULL — the JS client is never created. Every
//     adapter path that touched the coordinator has a WASM branch:
//     accept lookups read `voip.incoming` (canAccept always true there);
//     media swaps go through `voip.loadVideo/loadAudio/setVideoEnabled`.
//   - `voip.call()` / `voip.accept()` return the RAW WasmVoipCall, not
//     the VoipCall wrapper — so there is no auto-downgrade logic, no
//     `downgraded` event, and no `.coordinator` on the call. The
//     adapter's augmentCall shims (state/_ended/waitForEnd) still apply.
//   - `peer_video` carries `state` (the Rust video-state enum — numeric,
//     same values as the JS raw codes — or the string 'rejected' etc.)
//     and NO `raw`. isVideoUpgradeRejected() maps both shapes, so the
//     batch-22 auto re-assert still fires. The [VOIP-VIDEO] line logs
//     the observed state, so the first live run settles the exact value.
//   - Relay election is INSIDE the Rust engine (pure-JS DTLS/SCTP relay
//     dialer over node:dgram UDP, port 3478 -> 3480). The batch-22/25
//     FNA prototype patch CANNOT apply — there is no manager session to
//     patch. The [VOIP-RELAY] FNA lines only appear on the JS engine;
//     on WASM the engine's own relay logs + the RX counts are the
//     observables. The engine does NOT fix a host with no working UDP:
//     on the GitHub Actions runner the transport boundary stands
//     (batch 32) — only the VPS (his pick, still awaited) unblocks it.
//   - `voip.on(event)` THROWS with no coordinator; adapter.on routes
//     'call_incoming' to voip.onIncoming and throws a clear error for
//     anything else. `voip.onIncoming`, `createController`, `record()`,
//     `audio_finished`, loop and `upgradeToVideo()` all work in WASM.
//   - `voip.engine` reports 'wasm' or 'js' and is logged at boot.
//
// Dnuz quirks this adapter works around (all read from the source above):
//   1. VoipCall has NO numeric `.state`, NO `_ended`, NO `waitForEnd()`.
//      index.js reads `call.state` (watchCallState / armAutoHangup) and
//      `call._ended`, and calls `call.waitForEnd()` for incoming calls.
//      The adapter adds all three as shims on every call it returns
//      (synthetic state: 2 = ringing/dialing, 6 = connected, 0 = ended —
//      the same numbers the old adapters used).
//   2. Dnuz has a per-call SAFETY TIMEOUT (105 s, then per-item: audio
//      max(duration, 45 s) + 60 s; video 10 min). When it fires it emits
//      'error' on the VoipCall AND deletes the call from `voip.calls`
//      WITHOUT ending the real call. Two consequences: (a) an 'error' event
//      with no listener throws (EventEmitter) — the adapter ALWAYS attaches
//      a logging 'error' listener to every call; (b) `voip.calls` undercounts
//      after a timeout — the adapter therefore tracks live calls in its OWN
//      Set and `activeCount()` reads that, never `voip.calls.length`.
//      A silence-accepted incoming call never advances its playlist, so its
//      safety window is ~180 s: a long incoming call logs one benign
//      "Safety timeout" error line but STAYS UP (the adapter keeps it in its
//      own set until the real 'ended' event).
//   3. `voip.callMany()` asserts capacity per dial: with maxConcurrentCalls
//      = 1 every member after the first fails with "Maximum concurrent
//      calls reached". `callGroup()` therefore reports per-member results
//      and only dials up to the configured capacity — it never pretends the
//      undialled members were called.
//   4. `voip.accept(callId, media)` exists, but index.js answers incoming
//      calls IMMEDIATELY and prepares media afterwards (conversion can take
//      seconds), and it calls `acceptIncoming()` SYNCHRONOUSLY (no await)
//      and uses the returned call straight away (`call.once('ended', …)`).
//      Dnuz's accept is async, so `acceptIncoming()` returns a PendingCall:
//      a synchronous EventEmitter stand-in (callId/target/state/_ended/
//      waitForEnd()/hangup() all present) that forwards the real VoipCall's
//      events once the accept resolves, and ends itself with an 'error' +
//      'ended' if the accept fails — so index.js needs NO change at that
//      call site. `playIncoming()` swaps media in afterwards through
//      `coordinator.loadAudio` / `loadVideo` + `startVideoMidCall`.
//   5. The adapter's own onIncoming wrapper enforces the caller blocklist
//      and the auto-answer mode (reject/ignore/audio-only/video-only) BEFORE
//      forwarding an offer to index.js — the VoipController is never
//      started, so this wrapper is the only place those filters run.
//      index.js still owns the CALL_ON master switch and the actual answer.
//
// MongoDB state (namespaced collections — never the bot's existing ones):
//   zeromd_voip_settings — { key, value } (callMode, resolution,
//     answerDelaySec, loopMedia, autoRecord, recordSendTo, audioUrl,
//     videoUrl, blocklist, maxCallDurationSec)
//   zeromd_voip_calllogs — one doc per finished call (callId, direction,
//     peerJid, isVideo, status, durationSec, endReason, engine, createdAt)
// Recordings: ./recordings (gitignored), sent to the owner DM by default,
// to the peer chat only when recordSendTo is 'chat'.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import mongoose from 'mongoose';
import { normalizePhoneNumber } from './phone-number.js';
import { jidDecode, jidNormalizedUser } from '@dnuzi/baileys';
import Voip, {
    CallMediaType,
    createVoipController,
    float32ToPcm16,
    getActiveRecordingIds,
    getRecording,
    isRecording,
    listRecordings,
    startRecording,
    stopRecording,
} from '@dnuzi/baileys/voip';

// Synthetic call states, for the index.js code that polls `call.state`
// (watchCallState / armAutoHangup). Dnuz itself has no states.
const STATE_RINGING = 2;
const STATE_CONNECTED = 6;
const STATE_ENDED = 0;

// Media limits enforced by Dnuz when IT downloads a URL (local files are
// not capped by Dnuz; index.js resolveDialMedia() already caps converted
// files at the same 20/50 MB, so the two limits agree).
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const SETTINGS_COLLECTION = 'zeromd_voip_settings';
const CALLLOG_COLLECTION = 'zeromd_voip_calllogs';
const RECORDINGS_DIR = './recordings';
const MAX_HISTORY = 200;
const TMP_DIR = './tmp';

const VALID_MODES = ['both', 'audio', 'video', 'reject', 'ignore'];
const VALID_RES = ['240p', '360p', '480p', '720p', '1080p'];

const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));
const digitsOnly = (n) => String(n || '').replace(/\D/g, '');
const cleanNum = (n) => String(n || '').split('@')[0].split(':')[0].replace(/\D/g, '');

// Batch 54 — normalise an outgoing dial target to the FULL user JID the
// library's VoIP stack expects (`<digits>@s.whatsapp.net`, or a full JID
// passed through as-is). The adapter used to hand the library BARE DIGITS
// (digitsOnly), which the JS engine tolerated — its resolvePeerLid
// (voipClient.js:12) appends `@s.whatsapp.net` before dialling — but the
// WASM engine (batch 53 default) has NO such step: its place() passes the
// target straight to the engine, whose JID parse (shim/protocol.js
// findAtIndex) throws `invalid jid: <bare digits>` on anything without
// '@'. That is exactly the live `.vcall 94740711462` failure (Dec 26
// 02:10, `❌ +94740711462 — invalid jid: 94740711462`): the call never
// dialled. Every outgoing dial goes through here (.vcall/.acall via
// handleDial, .vcall-play/.vidcall-play, .call-many, .gcall via callMany),
// so this one normaliser fixes all of them.
//   - full JID already (PN, LID, device-suffixed) -> as-is
//   - Sri Lankan forms via lib/phone-number.js (batch 51): 947...,
//     +947..., 074... (trunk 0 dropped, 94 prefixed), 74... (94 prefixed)
//   - other international digits (7-15) -> suffixed as-is, exactly what
//     the JS engine did — the account either exists or WhatsApp says so
//     at offer time; it is never silently dialled as a different number
//   - anything else (too short/long, letters, empty) -> '' — the caller
//     rejects it with 'Invalid phone number.' before any dial
export function toCallJid(target) {
    const raw = String(target || '').trim();
    if (!raw) return '';
    if (raw.includes('@')) return raw;
    const normalized = normalizePhoneNumber(raw);
    if (normalized) return `${normalized}@s.whatsapp.net`;
    const digits = raw.replace(/\D/g, '');
    return /^\d{7,15}$/.test(digits) ? `${digits}@s.whatsapp.net` : '';
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Batch 55 — pre-flight keying check + key-error logging.
// Live failure Dec 26 11:57 (AFTER batch 54): `.vcall 94740711462` ->
// `call setup failed: No devices could be keyed`. Traced to the library
// line (host-adapter.js:124, encryptForDevices): the WASM host's
// prepareKeys FOUND devices (else 'No callable devices for the peer')
// but signalRepository.encryptMessage threw for EVERY device, and the
// per-device errors are swallowed (policy 'skipUnverifiablePrekeys')
// into sock.onUnexpectedError(err, 'encrypting a call key') — which the
// bot never defined, so the cause never reached the run log. The two
// cases the host itself fails with identically are checked BEFORE
// dialling, with the host's own error text, so the user gets an honest
// reason instead of a setup-failed card:
//   - no LID resolvable for the PN (host resolvePeer throws the same)
//   - zero callable devices (host prepareKeys throws the same)
// Session state is LOGGED, never blocking: the engine runs its own
// assertSessions anyway, and a stale local session must not veto a
// dial the engine could still complete.
export async function preflightCallKeys(sock, targetJid, logFn) {
  const log = typeof logFn === 'function' ? logFn : () => {};
  const raw = String(targetJid || '');
  const user = raw.split('@')[0].split(':')[0];
  const server = raw.includes('@') ? raw.split('@').slice(1).join('@') : 's.whatsapp.net';
  const lidMapping = sock?.signalRepository?.lidMapping;
  let lid = null;
  if (server === 'lid') {
    lid = jidNormalizedUser(raw);
  } else {
    const pnJid = `${user}@s.whatsapp.net`;
    try { lid = await lidMapping?.getLIDForPN?.(pnJid) || null; } catch {}
    if (!lid) {
      // Same usync fallback the WASM host's resolvePeer does
      // (host-adapter.js resolvePeer): one device lookup, then re-check.
      try { await sock?.getUSyncDevices?.([pnJid], false, false); } catch (e) {
        log(`[VOIP-KEY] LID usync lookup failed for ${pnJid}: ${e?.message || e}`);
      }
      try { lid = await lidMapping?.getLIDForPN?.(pnJid) || null; } catch {}
    }
  }
  if (!lid) throw new Error('No known LID for the call peer');
  const devices = await sock?.getUSyncDevices?.([lid], true, false) || [];
  // Same filter the WASM host's userDevices applies (host-adapter.js):
  // drop hosted users and the invalid device 99.
  const ringDevices = [...new Set((devices || []).map(d => d?.jid).filter(jid => {
    if (!jid) return false;
    const dec = jidDecode(jid);
    if (!dec) return false;
    if (dec.server === 'hosted' || dec.server === 'hosted.lid') return false;
    if (dec.device === 99) return false;
    return true;
  }))];
  if (!ringDevices.length) throw new Error('No callable devices for the peer');
  // Session state per device — logged, never blocking. A missing session
  // after the host's own assertSessions means the server returned no
  // prekey bundle for that device: the discriminating fact for the
  // next live run.
  const sessionStates = [];
  for (const jid of ringDevices) {
    let v = null;
    try { v = await sock?.signalRepository?.validateSession?.(jid); } catch { v = null; }
    sessionStates.push(`${jid}:${v?.exists ? 'session' : 'no-session' + (v?.reason ? '(' + v.reason + ')' : '')}`);
  }
  // Batch 57 — prime ANY missing session, not only all-missing. The
  // host's assertSessions (no force) skips devices validateSession
  // already trusts, so a partially-missing peer dialled straight into
  // 'No devices could be keyed' with no priming attempt at all.
  // Force-fetch prekey bundles for ONLY the missing devices
  // (messages-send.js uses the same force=true before group sends);
  // devices with a live session are untouched. A device still missing
  // afterwards means the server returned no prekey bundle for it —
  // the discriminating fact for the next live run, logged here.
  const missing = ringDevices.filter((jid, i) => sessionStates[i].includes('no-session'));
  if (missing.length) {
    try { await sock?.assertSessions?.(missing, true); } catch (e) {
      log(`[VOIP-KEY] assertSessions failed for ${missing.length} device(s): ${e?.message || e}`);
    }
    for (let i = 0; i < ringDevices.length; i++) {
      try {
        const v = await sock?.signalRepository?.validateSession?.(ringDevices[i]);
        if (v?.exists) sessionStates[i] = `${ringDevices[i]}:session`;
      } catch {}
    }
    const stillMissing = ringDevices.filter((jid, i) => sessionStates[i].includes('no-session'));
    if (stillMissing.length) {
      log(`[VOIP-KEY] ${stillMissing.length} device(s) still have no session after forced prekey fetch — server returned no prekey bundle for: ${stillMissing.join(', ')}`);
    }
  }
  log(`[VOIP-KEY] preflight target=${raw} lid=${lid} devices=${ringDevices.length} [${sessionStates.join(', ')}]`);
  return { lid, devices: ringDevices, sessions: sessionStates };
}

// Batch 55 — surface the WASM host's swallowed per-device keying errors.
// The host reports each failed encrypt as sock.onUnexpectedError(err,
// 'encrypting a call key'); the bot defines no such handler, so the
// underlying libsignal message (e.g. untrusted identity / no session /
// no prekey) never reaches the run log. Wrap once: keying errors are
// logged as [VOIP-KEY], everything else passes to the original handler.
const callKeyLoggingInstalled = new WeakSet();
export function installCallKeyErrorLogging(sock, logFn) {
  if (!sock || callKeyLoggingInstalled.has(sock)) return false;
  const orig = sock.onUnexpectedError;
  const log = typeof logFn === 'function' ? logFn : (...a) => console.log(...a);
  sock.onUnexpectedError = (err, context) => {
    if (String(context || '').includes('encrypting a call key')) {
      log(`[VOIP-KEY] device keying failed: ${err?.message || err}`);
    }
    if (typeof orig === 'function') return orig.call(sock, err, context);
  };
  callKeyLoggingInstalled.add(sock);
  return true;
}

// Batch 58 — keying-error predicate + key refresh + one bounded retry.
// Live state Dec 26: `.vcall 94740711462` STILL fails with
// 'No devices could be keyed' after batches 55 (preflight + logging)
// and 57 (force-fetch priming). The host's encrypt throws
// SessionError 'No sessions' per device when no session record exists
// for that device address at encrypt time; assertSessions only helps
// when the server returns a prekey bundle for the devices it is asked
// about. The dial path resolves the peer ONCE through the cached
// LID mapping (3-day TTL) and the cached device list (5-min TTL) —
// if either is stale, every device it keys is one the server no
// longer has bundles for, and no amount of re-priming the SAME
// devices fixes it. The recovery is: refresh the LID + devices
// fresh from the server, force-prime sessions, and dial ONCE more
// with the FRESH LID (the engine's resolvePeer returns a LID as-is,
// so the retry skips its own cached PN->LID lookup).
export const KEYING_ERROR_TEXTS = ['No devices could be keyed', 'No callable devices for the peer', 'No known LID for the call peer'];
export function isKeyingError(err) {
  const m = String(err?.message || err || '');
  return KEYING_ERROR_TEXTS.some(t => m.includes(t));
}
export async function refreshCallKeys(sock, targetJid, logFn) {
  const log = typeof logFn === 'function' ? logFn : () => {};
  const raw = String(targetJid || '');
  const user = raw.split('@')[0].split(':')[0];
  const server = raw.includes('@') ? raw.split('@').slice(1).join('@') : 's.whatsapp.net';
  const lidMapping = sock?.signalRepository?.lidMapping;
  let lid = null;
  if (server === 'lid') {
    lid = jidNormalizedUser(raw);
  } else {
    const pnJid = `${user}@s.whatsapp.net`;
    // ALWAYS refresh: a cached LID that no longer resolves to live
    // devices is exactly the failure this retry exists for. A fresh
    // usync stores the fresh LID mapping (messages-send.js
    // getUSyncDevices -> lidMapping.storeLIDPNMappings), so the
    // stale cached mapping cannot survive this call.
    try { await sock?.getUSyncDevices?.([pnJid], false, false); } catch (e) {
      log(`[VOIP-KEY] LID refresh usync failed for ${pnJid}: ${e?.message || e}`);
    }
    try { lid = await lidMapping?.getLIDForPN?.(pnJid) || null; } catch {}
  }
  if (!lid) throw new Error('No known LID for the call peer');
  const devices = await sock?.getUSyncDevices?.([lid], false, false) || [];
  const ringDevices = [...new Set((devices || []).map(d => d?.jid).filter(jid => {
    if (!jid) return false;
    const dec = jidDecode(jid);
    if (!dec) return false;
    if (dec.server === 'hosted' || dec.server === 'hosted.lid') return false;
    if (dec.device === 99) return false;
    return true;
  }))];
  if (!ringDevices.length) throw new Error('No callable devices for the peer');
  const missing = [];
  for (const jid of ringDevices) {
    let v = null;
    try { v = await sock?.signalRepository?.validateSession?.(jid); } catch { v = null; }
    if (!v?.exists) missing.push(jid);
  }
  if (missing.length) {
    try { await sock?.assertSessions?.(missing, true); } catch (e) {
      log(`[VOIP-KEY] key refresh assertSessions failed for ${missing.length} device(s): ${e?.message || e}`);
    }
  }
  log(`[VOIP-KEY] key refresh target=${raw} lid=${lid} devices=${ringDevices.length} primed=${missing.length}`);
  return { lid, devices: ringDevices };
}
// Dial once; on a keying failure refresh the keys and dial once more
// with the fresh LID. dialFn(jid) performs one dial attempt and
// returns the call. Bounded (exactly one retry), keying errors only —
// any other error propagates immediately with no retry. If the
// refresh itself fails, the ORIGINAL dial error is re-thrown (it is
// the user-visible failure) and the refresh failure is logged. If
// the retry dial fails, its error is thrown (it reflects the
// refreshed state).
export async function dialOnceWithKeyRetry(sock, targetJid, dialFn, logFn) {
  const log = typeof logFn === 'function' ? logFn : () => {};
  try {
    return await dialFn(targetJid);
  } catch (e) {
    if (!isKeyingError(e)) throw e;
    log(`[VOIP-KEY] dial failed (${e?.message || e}) — refreshing LID/devices and retrying once`);
    let fresh;
    try {
      fresh = await refreshCallKeys(sock, targetJid, log);
    } catch (re) {
      log(`[VOIP-KEY] key refresh failed (${re?.message || re}) — giving up on the original error`);
      throw e;
    }
    log(`[VOIP-KEY] key refresh ok (lid=${fresh.lid} devices=${fresh.devices.length}) — retrying dial`);
    const retried = await dialFn(fresh.lid);
    log(`[VOIP-KEY] retry dial succeeded after key refresh (lid=${fresh.lid})`);
    return retried;
  }
}

// --- recording-card helpers (batch 9) -------------------------------------
// The library's stopAndSendRecording() builds the recording card itself —
// raw peer number, no time. The adapter finalises recordings with its OWN
// caption instead (adapter.stopAndSendRecording below), so the card carries
// the call start time (Asia/Colombo) and the resolved peer identity.
// Nothing here ever guesses a name: a saved-contact name is used ONLY when
// the contacts store holds it under the exact resolved PN JID (or the exact
// LID JID); anything uncertain falls back to the number, then the raw ID.

function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m > 0 ? `${m}m ${r}s` : `${r}s`;
}

// Call start time, Asia/Colombo: "2026-12-21 10:59 AM".
export function formatCallTime(date) {
    const d = date instanceof Date ? date : new Date(date);
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Colombo',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()}`;
}

// LID→PN cache (same shape as index.js LID_PN_CACHE). A stale/corrupt
// mapping must never put a stranger's number on a card, so a resolution is
// only trusted when it round-trips (getLIDForPN back to the same LID) —
// the same rule index.js uses for owner matching.
const LID_PN_CACHE = new Map();

async function resolveLidToPn(sock, lid) {
    const cached = LID_PN_CACHE.get(lid);
    if (cached !== undefined) return cached;
    let num = null;
    try {
        const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(lid);
        num = cleanNum(String(pn || '').split('@')[0].split(':')[0]) || null;
        if (num && pn) {
            try {
                const back = await sock?.signalRepository?.lidMapping?.getLIDForPN?.(pn);
                if (back) {
                    const backUser = cleanNum(String(back).split('@')[0].split(':')[0]);
                    const lidUser = cleanNum(String(lid).split('@')[0].split(':')[0]);
                    if (backUser && backUser !== lidUser) num = null;
                }
            } catch {}
        }
    } catch { num = null; }
    if (LID_PN_CACHE.size > 5000) LID_PN_CACHE.clear();
    LID_PN_CACHE.set(lid, num);
    return num;
}

// Saved-contact name for an exact JID key. Field priority matches the
// library's own (chat-sync.js: `contact.notify || contact.name ||
// contact.verifiedName`). A "name" that is just the number is not a name.
function lookupContactName(sock, jids, number) {
    let source = null;
    try { source = sock?.contacts || sock?.store?.contacts || null; } catch { return null; }
    if (!source) return null;
    const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
    const byKey = new Map(entries);
    const numDigits = cleanNum(number || '');
    for (const jid of jids) {
        if (!jid) continue;
        const contact = byKey.get(jid);
        if (!contact) continue;
        const name = String(contact?.notify || contact?.name || contact?.verifiedName || '').trim();
        if (!name) continue;
        if (numDigits && cleanNum(name) === numDigits) continue;
        return name.slice(0, 80);
    }
    return null;
}

export function peerLabel(identity) {
    if (!identity) return 'unknown';
    if (identity.name && identity.number) return `${identity.name} (+${identity.number})`;
    if (identity.number) return `+${identity.number}`;
    return identity.raw || 'unknown';
}

// Resolve a recording peer to { jid, number, name, raw, label }.
//   LID  -> PN via the signal store (round-trip verified) -> saved name
//   PN   -> saved name under the exact PN JID
//   else -> raw ID only (never a guessed name or number)
export async function resolvePeerIdentity(sock, peerJid) {
    const raw = String(peerJid || '');
    const user = raw.split('@')[0].split(':')[0];
    const server = raw.includes('@') ? raw.split('@').slice(1).join('@') : '';
    let number = null;
    let pnJid = null;
    if (server === 'lid') {
        number = await resolveLidToPn(sock, raw);
        if (number) pnJid = `${number}@s.whatsapp.net`;
    } else if (server === 's.whatsapp.net' || (!server && /^\d{7,15}$/.test(user))) {
        number = cleanNum(user) || null;
        if (number) pnJid = `${number}@s.whatsapp.net`;
    }
    const name = lookupContactName(sock, [pnJid, raw], number);
    const identity = { jid: raw, number, name, raw: user };
    identity.label = peerLabel(identity);
    return identity;
}

export function buildRecordingCaption(result, identity, startedAt, footer = '') {
    const kind = String(result?.kind || '').toLowerCase() === 'video' ? 'VIDEO' : 'AUDIO';
    const sizeKb = (Number(result?.sizeBytes) / 1024).toFixed(1);
    return (
        `🎙️ *Call Recording (${kind})*\n` +
        `👤 Peer: \`${peerLabel(identity)}\`\n` +
        `🕐 Time: ${formatCallTime(startedAt)}\n` +
        `📡 Direction: ${result?.direction || 'incoming'}${result?.isGroup ? ' (group)' : ''}\n` +
        `⏱️ Duration: ${formatDuration(result?.durationSec)}\n` +
        `📦 Size: ${sizeKb} KB` +
        (footer ? `\n\n> _${footer}_` : '')
    );
}

export function buildRecordingUnavailable(result, identity, startedAt, footer = '') {
    const kind = String(result?.kind || '').toLowerCase() === 'video' ? 'Video' : 'Audio';
    // Batch 32: the card is the only surface the user sees — the
    // [VOIP-RX]/[VOIP-REC] log lines are invisible to them. When the
    // finalise path attaches the counts, print them here so the next
    // screenshot says which layer failed. Verdict priority: the
    // recorder-byte count is the most reliable signal (the library's
    // own counter, incremented in the listener that writes) — bytes>0
    // proves media arrived even if the RX mirror read 0. Fields are
    // optional: the library's own stopAndSendRecording and older
    // callers carry none, and the card renders exactly as before
    // for them.
    const hasRx = typeof result?.rxAudioFrames === 'number' && typeof result?.rxVideoFrames === 'number';
    const hasRec = typeof result?.recAudioBytes === 'number' && typeof result?.recVideoBytes === 'number';
    let evidence = '';
    if (hasRx || hasRec) {
        const rxA = hasRx ? result.rxAudioFrames : 0;
        const rxV = hasRx ? result.rxVideoFrames : 0;
        const recA = hasRec ? result.recAudioBytes : 0;
        const recV = hasRec ? result.recVideoBytes : 0;
        evidence += `\n📥 RX frames: audio ${rxA} · video ${rxV}`;
        evidence += `\n💾 Recorder: audio ${recA} B · video ${recV} B`;
        if (recA + recV > 0) {
            evidence += '\n🔍 The recorder captured media but the file could not be built (mux/encode failed).';
        } else if (rxA + rxV > 0) {
            evidence += '\n🔍 Frames arrived but the recorder wrote nothing — recorder fault, report this.';
        } else {
            evidence += '\n🔍 No media arrived from the peer — the peer was silent / camera off, or the relay delivered nothing (transport).';
        }
    }
    return (
        `⚠️ *${kind} Call Recording Unavailable*\n` +
        `👤 Peer: \`${peerLabel(identity)}\`\n` +
        `🕐 Time: ${formatCallTime(startedAt)}\n` +
        // Batch 25: the unavailable card had NO direction line (the success
        // card has one) — so the Dec 22 9:56 AM 20s audio "No audio
        // captured" card could not say whether that call was incoming or
        // outgoing, and the two directions mean two different failures.
        `📡 Direction: ${result?.direction || 'incoming'}${result?.isGroup ? ' (group)' : ''}\n` +
        `⏱️ Duration: ${formatDuration(result?.durationSec)}\n` +
        `ℹ️ ${result?.errorReason || 'No media captured.'}` +
        evidence +
        (footer ? `\n\n> _${footer}_` : '')
    );
}

// --- MongoDB models (namespaced; never the bot's existing collections) ---
const VoipSetting = mongoose.models.ZeromdVoipSetting
    || mongoose.model('ZeromdVoipSetting', new mongoose.Schema({
        key: { type: String, unique: true },
        value: mongoose.Schema.Types.Mixed,
    }, { collection: SETTINGS_COLLECTION, autoIndex: false }));

const VoipCallLog = mongoose.models.ZeromdVoipCallLog
    || mongoose.model('ZeromdVoipCallLog', new mongoose.Schema({
        callId: { type: String, index: true },
        direction: String,      // 'incoming' | 'outgoing'
        peerJid: String,
        isVideo: Boolean,
        status: String,         // 'answered' | 'rejected' | 'ended' | 'failed'
        durationSec: { type: Number, default: 0 },
        endReason: String,
        engine: { type: String, default: '@dnuzi/baileys' },
        createdAt: { type: Date, default: Date.now },
    }, { collection: CALLLOG_COLLECTION, autoIndex: false }));

function defaultSettings() {
    return {
        callMode: 'both',
        resolution: '480p',
        answerDelaySec: 0,
        loopMedia: false,
        autoRecord: false,
        recordSendTo: 'owner',
        audioUrl: '',
        videoUrl: '',
        blocklist: [],
        // 0 = no adapter safety cap (index.js armAutoHangup watchdog already
        // ends calls when the media is over, up to 15 min — a 180 s cap
        // here would cut long .acall media short).
        maxCallDurationSec: 0,
    };
}

function applySetting(settings, key, value) {
    switch (key) {
        case 'callMode': if (VALID_MODES.includes(value)) settings.callMode = value; break;
        case 'resolution': if (VALID_RES.includes(String(value || '').toLowerCase())) settings.resolution = String(value).toLowerCase(); break;
        case 'answerDelaySec': settings.answerDelaySec = Math.max(0, Math.min(30, Number(value) || 0)); break;
        case 'loopMedia': settings.loopMedia = !!value; break;
        case 'autoRecord': settings.autoRecord = !!value; break;
        case 'recordSendTo': if (['owner', 'chat'].includes(value)) settings.recordSendTo = value; break;
        case 'audioUrl': if (typeof value === 'string') settings.audioUrl = value; break;
        case 'videoUrl': if (typeof value === 'string') settings.videoUrl = value; break;
        case 'blocklist': if (Array.isArray(value)) settings.blocklist = [...new Set(value.map(cleanNum).filter(Boolean))]; break;
        case 'maxCallDurationSec': settings.maxCallDurationSec = Math.max(0, Number(value) || 0); break;
        default: break;
    }
}

function dbOn() {
    return mongoose.connection.readyState === 1;
}

// Test seam (mirrors lib/auto-status.js setSettingModel): lets a test
// inject an in-memory model instead of the real mongoose collection.
let injectedSettingModel = null;
export function setVoipSettingModel(model) { injectedSettingModel = model; }
function settingModel() { return injectedSettingModel || VoipSetting; }

// Batch 26 — per-session settings keys. Each session runs in its own
// child process (multi-session.js spawns one index.js per slot with
// SESSION_KEY god-voip-md-N), but ALL sessions share the ONE
// `zeromd_voip_settings` collection. Bare keys (audioUrl, videoUrl, …)
// meant session 2's .set-audio silently overwrote session 1's default
// (and session 1 only noticed after its next restart, when it reloaded
// the shared key). Keys are now namespaced per session in the SAME
// collection and the SAME mechanism — `audioUrl:god-voip-md-1` — the
// codebase's own per-session pattern (autoStatus:<key>, botMode:<key>).
// No new key names are invented: the base key is unchanged, only the
// session suffix is added. The load falls back to a bare key when no
// namespaced value exists, so defaults saved before batch 26 keep
// working; once a session saves, its namespaced key wins thereafter.
export function storeKeyForSession(key, sessionKey) {
    return sessionKey ? `${key}:${sessionKey}` : key;
}

export async function persistSetting(key, value, sessionKey) {
    if (!dbOn()) return;
    try {
        await settingModel().findOneAndUpdate({ key: storeKeyForSession(key, sessionKey) }, { value }, { upsert: true });
    } catch {}
}

// Pure: apply loaded setting docs to a settings object. Namespaced docs
// for THIS session win; legacy bare docs apply only for keys the session
// has never saved; other sessions' namespaced docs are ignored.
// Exported for tests (the load itself runs inside createVoipAdapter).
export function applyLoadedSettings(settings, docs, sessionKey) {
    const namespaced = new Set();
    for (const d of docs || []) {
        if (sessionKey && typeof d?.key === 'string' && d.key.endsWith(':' + sessionKey)) {
            namespaced.add(d.key.slice(0, -(sessionKey.length + 1)));
        }
    }
    for (const d of docs || []) {
        if (typeof d?.key !== 'string' || d.key.includes(':')) continue;
        if (namespaced.has(d.key)) continue;
        applySetting(settings, d.key, d.value);
    }
    for (const key of namespaced) {
        const doc = (docs || []).find((d) => d?.key === `${key}:${sessionKey}`);
        if (doc) applySetting(settings, key, doc.value);
    }
    return settings;
}

/**
 * Compat shim for the old-adapter export. Kept so existing imports do not
 * break; index.js never calls it directly. `file` may be a single media
 * path/URL or an ARRAY of them (a playlist — Dnuz plays the items in
 * order in one call). `kind` is 'audio'|'video'.
 */
export function buildCallOptions(file, kind) {
    const isVideo = kind === 'video';
    return { media: file, kind: isVideo ? 'video' : 'audio', isVideo };
}

// Current adapter, for the VoIP plugins (they cannot reach index.js state).
let CURRENT_ADAPTER = null;
export function getVoipRuntime() {
    return CURRENT_ADAPTER;
}

// Test seam: lets a test inject a fake adapter without a live socket
// (same pattern as .saudio's ctx.downloadMedia seam — production code
// never calls this).
export function setVoipRuntimeForTests(adapter) { CURRENT_ADAPTER = adapter; }

export function makeLogger(debug) {
    return (...args) => {
        const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
        // Batch 58 — [VOIP-KEY] lines ALWAYS print. Before this batch the
        // filter below swallowed every one of them (none of the batch
        // 55/57 [VOIP-KEY] texts matches /ERROR|error|ended|rejected/i,
        // and VOIP_DEBUG is not set in the workflow), so two batches of
        // keying diagnostics never appeared in any run log. The filter
        // still applies to every other line.
        if (debug || line.includes('[VOIP-KEY]') || /ERROR|error|ended|rejected/i.test(line)) {
            console.log('[DNUZ-VOIP]', line.slice(0, 400));
        }
    };
}

function logDiag(...args) {
    const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    console.log('[DNUZ-VOIP]', line.slice(0, 2000));
}

// Batch 25 — outgoing relay pick, race-free: prefer FNA at the PROTOTYPE.
// Why FNA (batch 22 diagnosis, kept): the library's connectRelays
// (WaCallMediaSession.js:1664-1676, hard-coded, NO API lever) prefers a
// NON-FNA relay for outgoing calls and FNA for incoming. Run #988 +
// "Connecting..." on BOTH .vcall and .acall: the bot's relay session is
// alive (allocate success, pong/allocOk flowing, TX frames leave) but
// the peer never gets media and sends none back (rxPkts 0, srtpErr 0) —
// the media session never forms on the peer side, while incoming calls
// (FNA) work on the same runner. The non-FNA pick is the prime suspect:
// the peer / the server-elected relay never joins the bot's non-FNA
// relay session (the library records the server's relay election in
// info.electedRelayIdx and never acts on it — nothing in the library
// reads it back).
// Batch 22 patched each outgoing session's OWN connectRelays AFTER
// `await voip.call()` returned — but the offer ack (which triggers
// connectRelays via handleCallAck) is automatic and can arrive DURING
// loadAudio/loadVideo, i.e. BEFORE the per-call patch is applied
// (loadVideoFile only probes the file, but the ack round-trip can still
// beat the dial continuation on a fast peer). When the patch loses that
// race, the library picks its non-FNA default and NOTHING logs it: the
// per-call patch's silent early-returns fire only when the session is
// missing/already-connected, and the library's own 'relay selected'
// line is at `media` level (swallowed at the adapter's warn level).
// Fix: patch WaCallMediaSession.prototype.connectRelays ONCE, the first
// time any session exists (via a createSession wrapper installed at
// adapter creation, so the patch is in place before the first offer is
// even sent). Every connectRelays invocation — incoming and outgoing —
// then logs its [VOIP-RELAY] pick, and outgoing calls narrow to FNA.
// The per-call instance patch is kept as a fallback for a session whose
// prototype was never patched; it now SKIPS itself with a log line when
// the prototype patch is active, so the pick is never logged twice.
// Depends on @dnuzi/baileys 0.2.3 internals (WaCallManager.createSession,
// WaCallMediaSession.connectRelays, info.isInitiator, te2 endpoint
// fields incl. isFna); re-verify on any library update.
function patchRelayPrototype(session) {
    try {
        const proto = session && Object.getPrototypeOf(session);
        if (!proto || proto.__zeroMdRelayPatched) return false;
        const orig = proto.connectRelays;
        if (typeof orig !== 'function') return false;
        proto.connectRelays = async function (endpoints) {
            const list = Array.isArray(endpoints) ? endpoints : [];
            const fna = list.filter((ep) => ep && ep.isFna);
            const callId = this?.info?.callId || '';
            const isOut = !!this?.info?.isInitiator;
            const dir = isOut ? 'outgoing' : 'incoming';
            if (isOut && fna.length) {
                const nonFna = list.find((ep) => ep && !ep.isFna);
                logDiag(`[VOIP-RELAY] call ${callId}: ${dir} relay pick — FNA ${fna[0].ip} (library default would pick non-FNA ${nonFna?.ip || 'n/a'})`);
                return orig.call(this, fna);
            }
            logDiag(`[VOIP-RELAY] call ${callId}: ${dir} relay pick — library default (${list.length} endpoint${list.length === 1 ? '' : 's'}, ${fna.length} FNA)`);
            return orig.call(this, list);
        };
        proto.__zeroMdRelayPatched = true;
        logDiag('[VOIP-RELAY] prototype patch installed — every connectRelays call now logs its pick (outgoing narrows to FNA)');
        return true;
    } catch (e) {
        logDiag(`[VOIP-RELAY] prototype patch failed (${e?.message || e}) — per-call patch still applies`);
        return false;
    }
}

let wasmRelayNoteLogged = false;

function ensureRelayPatch(voip) {
    // Batch 53: under the WASM engine (0.2.4 default) there is no
    // coordinator/manager — relay election happens inside the Rust
    // engine and the JS FNA prototype patch cannot apply. Log once so
    // the run log says which engine owns the relay pick; the
    // [VOIP-RELAY] FNA lines below only appear on the JS engine.
    if (!voip?.coordinator) {
        if (!wasmRelayNoteLogged) {
            wasmRelayNoteLogged = true;
            logDiag('[VOIP-RELAY] WASM engine active — relay election is inside the Rust engine; the JS FNA patch does not apply');
        }
        return false;
    }
    try {
        const manager = voip?.coordinator?.manager;
        if (!manager) return false;
        // Patch from any live session right now (no-op when already patched).
        try {
            for (const session of manager.calls?.values?.() || []) {
                patchRelayPrototype(session);
            }
        } catch {}
        // Wrap createSession so the FIRST session created from now on
        // installs the prototype patch before its offer is even sent —
        // this is what closes the offer-ack race for outgoing dials.
        if (!manager._zeroMdRelayCreateWrapped && typeof manager.createSession === 'function') {
            const origCreate = manager.createSession.bind(manager);
            manager.createSession = (...args) => {
                const session = origCreate(...args);
                patchRelayPrototype(session);
                return session;
            };
            manager._zeroMdRelayCreateWrapped = true;
            logDiag('[VOIP-RELAY] FNA relay patch installed (prototype, all calls)');
        }
        return true;
    } catch (e) {
        logDiag(`[VOIP-RELAY] relay patch install failed (${e?.message || e})`);
        return false;
    }
}

function preferFnaRelayForOutgoing(voip, callId) {
    // Batch 25: the prototype patch (ensureRelayPatch, installed at
    // adapter creation) is the primary mechanism — it cannot lose the
    // offer-ack race. This per-call patch is the fallback for a session
    // whose prototype was never patched (e.g. a manager shape that
    // differs from the installed 0.2.3); it skips itself, with a log
    // line, when the prototype patch is active.
    try {
        ensureRelayPatch(voip);
        // Batch 53: WASM engine — no manager session exists to patch;
        // relay election is engine-internal, nothing to do here.
        if (!voip?.coordinator) return;
        const session = voip?.coordinator?.manager?.calls?.get?.(callId);
        if (!session) {
            logDiag(`[VOIP-RELAY] call ${callId}: no session found for per-call patch (prototype patch still armed)`);
            return;
        }
        if (Object.getPrototypeOf(session)?.__zeroMdRelayPatched) {
            logDiag(`[VOIP-RELAY] call ${callId}: prototype patch active — per-call patch skipped`);
            return;
        }
        if (session._zeroMdFnaPatched) return;
        if (typeof session.connectRelays !== 'function') return;
        if (typeof session.sctpRelay?.hasConnection === 'function' && session.sctpRelay.hasConnection()) {
            logDiag(`[VOIP-RELAY] call ${callId}: relay already connected before FNA patch — leaving the library pick`);
            return;
        }
        const orig = session.connectRelays.bind(session);
        session.connectRelays = async (endpoints) => {
            const list = Array.isArray(endpoints) ? endpoints : [];
            const fna = list.filter((ep) => ep && ep.isFna);
            if (fna.length) {
                const nonFna = list.find((ep) => ep && !ep.isFna);
                logDiag(`[VOIP-RELAY] call ${callId}: outgoing relay pick — FNA ${fna[0].ip} (library default would pick non-FNA ${nonFna?.ip || 'n/a'})`);
                return orig(fna);
            }
            logDiag(`[VOIP-RELAY] call ${callId}: no FNA endpoint offered — leaving the library pick`);
            return orig(list);
        };
        session._zeroMdFnaPatched = true;
    } catch (e) {
        logDiag(`[VOIP-RELAY] call ${callId}: FNA patch skipped (${e?.message || e}) — library default applies`);
    }
}

// Batch 22 — automatic video re-assert, one per call, BOTH directions.
// Batch 20 deliberately did NOT auto re-assert until live evidence of a
// reject existed. Run #988 gave it twice: UpgradeReject (raw=5) <1s after
// our UpgradeRequestV2 on the OUTGOING .vcall, AND on an INCOMING
// auto-answered video call (peer 181...61@lid) — the reject reproduces
// in both directions, so the re-assert is NOT gated on direction. The
// first stanza goes out before meaningful video is flowing (outgoing:
// at 'connected', engine starts ~3s later via the library's delayed
// startMediaFlow, path A/B, MEDIA_START_DELAY_MS = 3000; incoming: the
// stanza goes out once the media is loaded but only ~13 TX frames had
// flowed when the peer rejected). The library then nulls ALL video
// transport state, so the later engine start has nothing to send on. A
// re-assert AFTER media flow is running re-sends the stanza when the
// peer has something to render — the direct test of the race theory
// (peer not ready yet) vs policy (peer refuses video outright). Bounded:
// exactly ONE auto re-assert per call, only after
// VIDEO_REASSERT_DELAY_MS (3000ms library delay + 1000ms margin). A
// second reject does NOT re-schedule. Manual .upgrade-video always
// works on demand and supersedes a pending auto re-assert
// (adapter.upgradeToVideo marks the call done + clears the timer).
// Honest limit: the timer is cancelled when the call ends, so if the
// peer hangs up within ~1s of the reject (as the incoming caller did),
// the re-assert never gets its chance — it helps when the call survives
// the reject, as the outgoing call did (14s).
const VIDEO_REASSERT_DELAY_MS = 4000;

// Batch 53 — video-upgrade reject detection across BOTH engines.
// JS engine (0.2.3, and 0.2.4 engine:'js'): `peer_video` carries `raw`
// (1 Enabled, 3 UpgradeRequest, 4 UpgradeAccept, 5 UpgradeReject,
// 6 Stopped, 8 UpgradeCancel, 11 UpgradeRequestV2) — a reject/cancel
// is raw 5/8. WASM engine (0.2.4 default): `peer_video` carries
// `state` (the Rust engine's video-state enum — numeric, the same
// values as the JS raw codes — or the string 'rejected' /
// 'upgrade_rejected' / 'upgrade_cancelled') and NO `raw`. A reject is
// state 5/8 or one of those strings. Anything else (enabled,
// UpgradeAccept, a peer simply turning their camera off) is NOT a
// reject — the re-assert must not fire for it. The exact string the
// Rust engine emits is logged by the [VOIP-VIDEO] line, so the first
// live run settles it.
export function isVideoUpgradeRejected(change) {
    if (!change) return false;
    if (change.raw === 5 || change.raw === 8) return true;
    const state = change.state;
    if (state === 5 || state === 8) return true;
    if (typeof state === 'string') {
        const s = state.toLowerCase();
        if (s === 'rejected' || s === 'upgrade_rejected' || s === 'upgrade_cancelled' || s === 'upgrade_cancel') return true;
    }
    return false;
}

function scheduleAutoVideoReassert(call, log, opts = {}) {
    if (!call || call._autoVideoReassertDone || call._autoVideoReassertTimer) return;
    if (typeof call.upgradeToVideo !== 'function') return;
    const delayMs = Number(opts.videoReassertDelayMs ?? VIDEO_REASSERT_DELAY_MS) || VIDEO_REASSERT_DELAY_MS;
    call._autoVideoReassertTimer = setTimeout(() => {
        call._autoVideoReassertTimer = null;
        if (call._ended) return;
        call._autoVideoReassertDone = true;
        logDiag(`[VOIP-VIDEO] call ${call.callId || ''}: peer rejected video — auto re-asserting upgrade now (media flow should be running)`);
        try {
            const p = call.upgradeToVideo();
            if (p && typeof p.catch === 'function') p.catch((e) => log(`auto video re-assert failed (${call.callId}):`, e?.message || e));
        } catch (e) {
            log(`auto video re-assert failed (${call.callId}):`, e?.message || e);
        }
    }, delayMs);
    if (typeof call._autoVideoReassertTimer.unref === 'function') call._autoVideoReassertTimer.unref();
    logDiag(`[VOIP-VIDEO] call ${call.callId || ''}: auto video re-assert scheduled in ${delayMs}ms (once, after media flow starts)`);
}

// ---------------------------------------------------------------------------
// Per-call shims: make a Dnuz VoipCall look like the call object index.js
// already handles (numeric .state, JID .target, ._ended, .waitForEnd()).
// ---------------------------------------------------------------------------
function augmentCall(call, target, log, onEnded, opts = {}) {
    if (!call) return call;
    // Batch 11 — inbound-media RX counter. The library recorder only sees
    // what this call object emits; when the peer's media never arrives
    // (relay/transport), audioBytes/videoBytes stay 0 and nothing else in
    // the log says why. Count inbound_audio/inbound_video emissions per
    // call and log the totals on end (logDiag = always visible, unlike the
    // library's warn-gated VOIPQ line): RX 0 = the transport delivered
    // nothing to this socket, which is a transport problem, not a recorder
    // problem. Counters attach here (not in the recorder) so they run even
    // when auto-record is off.
    let rxAudioFrames = 0;
    let rxVideoFrames = 0;
    // Batch 32: mirror the counts onto the call object so the finalise
    // path can read them (stopAndSendRecording gets them via rec.call).
    // Guarded: a non-extensible call object must degrade to "counts
    // unavailable", never throw inside a listener — a throw here would
    // propagate out of the library's emit() and skip the recorder's own
    // listener, which is attached after this one.
    const mirrorRx = () => {
        try { call._rxAudioFrames = rxAudioFrames; call._rxVideoFrames = rxVideoFrames; } catch {}
    };
    mirrorRx();
    if (typeof call.on === 'function') {
        call.on('inbound_audio', () => { rxAudioFrames++; mirrorRx(); });
        call.on('inbound_video', () => { rxVideoFrames++; mirrorRx(); });
    }
    // Dnuz VoipCall defines `target` as a getter-only property (no setter)
    // — assigning to it throws. The call already carries the dialled
    // target (voip.call()/callMany()/accept() construct the VoipCall with
    // `target: <jid>`), so only assign when the property is actually
    // writable (e.g. a plain shim).
    try {
        const targetDesc = Object.getOwnPropertyDescriptor(call, 'target')
            ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(call), 'target');
        if (!targetDesc || targetDesc.writable || typeof targetDesc.set === 'function') {
            call.target = target || call.target;
        }
    } catch {}
    // Synthetic numeric state (2 ringing, 6 connected, 0 ended).
    call.state = STATE_RINGING;
    call._ended = false;
    call._endReason = undefined;
    if (typeof call.hangup !== 'function' && typeof call.end === 'function') {
        call.hangup = () => call.end();
    }
    if (typeof call.end !== 'function' && typeof call.hangup === 'function') {
        call.end = () => call.hangup();
    }
    // waitForEnd(): index.js awaits this for incoming calls. Resolves with
    // the ended reason; resolves immediately if the call already ended.
    if (typeof call.waitForEnd !== 'function') {
        call.waitForEnd = () => new Promise((resolve) => {
            if (call._ended) return resolve(call._endReason || 'ended');
            call.once('ended', (reason) => resolve(reason || 'ended'));
        });
    }
    call.on('ringing', () => { if (!call._ended) call.state = STATE_RINGING; });
    call.on('connected', () => { if (!call._ended) call.state = STATE_CONNECTED; });
    // Batch 15: the library emits 'downgraded' when it drops our video
    // track mid-call (peer camera all-off). With autoDowngrade:false this
    // must never fire; if it does, log it loudly — it is the smoking gun
    // for "peer hears audio, sees no video".
    call.on('downgraded', () => {
        logDiag(`[VOIP-VIDEO] call ${call.callId || ''}: DOWNGRADED to audio — library stopped our video track mid-call (peer video all-off)`);
    });
    // Batch 20: the peer's video-state replies are the only evidence for
    // whether OUR video upgrade was accepted or rejected — and the library
    // logs them at `media` level, which is swallowed at the adapter's warn
    // log level. Surface them here (logDiag = always visible): a reject /
    // cancel (raw 5/8) right after our UpgradeRequestV2 means the peer
    // declined the upgrade and the library stopped our video engine
    // (disableVideoMidCall) — while videoDowngraded stays false, so the
    // [VOIP-VIDEO] end line alone cannot see it.
    const VIDEO_STATE_NAMES = { 1: 'Enabled', 3: 'UpgradeRequest', 4: 'UpgradeAccept', 5: 'UpgradeReject', 6: 'Stopped', 8: 'UpgradeCancel', 11: 'UpgradeRequestV2' };
    call.on('peer_video', (change) => {
        const raw = change?.raw;
        const state = change?.state;
        // Batch 53: the WASM engine emits `state` (no `raw`) — log it
        // verbatim so the live run shows exactly what the Rust engine
        // sends for a reject; the JS engine keeps the raw names.
        const name = raw !== undefined ? (VIDEO_STATE_NAMES[raw] || `state:${raw}`) : (state !== undefined ? `wasm-state:${state}` : 'unknown');
        const rejected = isVideoUpgradeRejected(change);
        logDiag(`[VOIP-VIDEO] call ${call.callId || ''}: peer video state ${name} (raw=${raw}, state=${state}, active=${change?.active}, upgrade=${change?.upgrade}, allOff=${change?.allOff})${rejected ? ' — PEER REJECTED our video upgrade; library stopped our video engine (run .upgrade-video to re-assert)' : ''}`);
        // Batch 22: auto re-assert once, both directions (see
        // scheduleAutoVideoReassert) — the live-evidence case from run #988.
        if (rejected) scheduleAutoVideoReassert(call, log, opts);
    });
    // Batch 32 (end-on-media-finish): the library never ends a call when
    // its media finishes. VoipCall._advance() arms its advance timer
    // only when the playlist item carries durationMs (and autoAdvance
    // for video) — v1 passes plain file paths, so durationMs is
    // undefined and the timer never arms; the library's scheduleSafety
    // only emits 'error' + drops the call from the map. The one true
    // end-of-media signal is 'audio_finished', emitted when the
    // outbound audio engine finishes (a video's audio track included)
    // — but ONLY when the last load was loadAudio, which sets the
    // engine's loopMode=false (WaCallMediaSession.loadAudio). That
    // covers audio calls and INCOMING video (playIncoming loads video
    // THEN audio). OUTGOING / manual-accept VIDEO is the exception:
    // voipClient.call/accept loads audio THEN video, and loadVideo
    // sets loopMode=true, so the video's audio loops forever and
    // audio_finished never fires there — for those calls the index.js
    // watchdog (duration + 5s / + 8s) is the mechanism, not a backup.
    // 'Silence' never fires it either (no audio buffer is loaded), and
    // neither does silent video (no audio track). End the call 2s
    // after audio_finished (settle so the last frames flush), unless
    // the call is looping (loop is frozen at construction —
    // opts.isLooping reads the creation-time value, never the live
    // setting) or screened (opts.noAutoEnd — the screener plays several
    // prompts on one call).
    if (typeof call.on === 'function') {
        call.on('audio_finished', () => {
            if (opts.noAutoEnd) return;
            try { if (opts.isLooping?.()) return; } catch {}
            if (call._ended || call._audioFinishedTimer) return;
            log(`[VOIP-AUDIO] call ${call.callId || ''}: outbound audio finished → ending call in 2s`);
            call._audioFinishedTimer = setTimeout(() => {
                call._audioFinishedTimer = null;
                if (call._ended) return;
                call.hangup?.().catch?.(() => {});
            }, 2000);
            call._audioFinishedTimer.unref?.();
        });
    }
    call.once('ended', (reason) => {
        if (call._autoVideoReassertTimer) { clearTimeout(call._autoVideoReassertTimer); call._autoVideoReassertTimer = null; }
        if (call._audioFinishedTimer) { clearTimeout(call._audioFinishedTimer); call._audioFinishedTimer = null; }
        call.state = STATE_ENDED;
        call._ended = true;
        call._endReason = reason;
        // Batch 11: RX verdict line — always visible in the run log.
        logDiag(`[VOIP-RX] call ${call.callId || ''}: inbound audio frames=${rxAudioFrames} video frames=${rxVideoFrames} (0 = no media arrived from the peer — transport/relay, not the recorder)`);
        // Batch 15: outbound-video verdict line — always visible in the
        // run log. videoDowngraded=true means the library dropped our
        // video track mid-call (peer camera off); with autoDowngrade:false
        // it must stay false. If the peer still sees no video while this
        // line says false, the failure is downstream of our track
        // (relay -> peer), not our encoder or the downgrade.
        const vd = typeof call.isVideoDowngraded === 'boolean' ? call.isVideoDowngraded : 'n/a';
        logDiag(`[VOIP-VIDEO] call ${call.callId || ''}: videoDowngraded=${vd} (false = our video track stayed up for the whole call)`);
        // index.js handleDial() listens for 'rejected'/'declined' — Dnuz
        // never emits those; translate the ended reason into them so the
        // per-target status lines still say "declined" instead of "ended".
        const detail = String(reason?.reason || reason?.status || reason || '').toLowerCase();
        if (/reject|declin|busy|refus/.test(detail)) call.emit('rejected', reason);
        else if (/elsewhere/.test(detail)) call.emit('declined', reason);
        try { onEnded?.(call, reason); } catch {}
    });
    // ALWAYS attach an 'error' listener: Dnuz's safety timeout emits
    // 'error' on the call, and an EventEmitter 'error' with no listener
    // throws and can kill the worker (quirk 2). Callers may add their own
    // listeners too; this one only logs.
    call.on('error', (error) => {
        log(`call error (${call.callId || target}):`, error?.message || error);
    });
    return call;
}

// Exported for tests only (batch 11 RX-counter replay + batch 25 relay
// patch + batch 53 WASM reject mapping / ringing lookup): the adapter's
// returned object does not expose these.
export { augmentCall, VIDEO_REASSERT_DELAY_MS, preferFnaRelayForOutgoing, patchRelayPrototype, ensureRelayPatch };

// ---------------------------------------------------------------------------
// Batch 27 — stuck-slot reconcile + honest accept outcome (run #995 +
// the Dec 22 `.acall` "max concurrent calls reached (1)" screenshot).
// ---------------------------------------------------------------------------

// Offer dedupe: the library can emit the same offer twice (run #995 logged
// "📞 INCOMING ... 008BB0FA" twice in a row). A callId seen within the
// window is a duplicate, not a second call.
export function createOfferDeduper(windowMs = 60000) {
    const seen = new Map();
    return {
        isDuplicate(callId) {
            if (!callId) return false;
            const now = Date.now();
            const prev = seen.get(callId);
            if (prev !== undefined && now - prev < windowMs) return true;
            seen.set(callId, now);
            if (seen.size > 500) {
                for (const [k, t] of seen) if (now - t >= windowMs) seen.delete(k);
            }
            return false;
        },
        size() { return seen.size; },
    };
}

// [VOIP-OFFER] instrumentation: the offer stanza carries NO callee/target
// JID (extractNodeInfo returns only peerJid = node.attrs.from, the CALLER),
// so no target-JID gate is possible from the offer data. This line names,
// per offer per session, the session that got it, our own JID, the caller,
// the library's canAccept, and the manager's occupancy — so the next live
// dual-accept names which sessions received the same callId.
export function formatOfferLog({ sessionKey, ourJid, offer, managerActive, maxCalls }) {
    const callId = offer?.callId || offer?.id || '?';
    const caller = offer?.jid || offer?.peerJid || offer?.from || '?';
    const canAccept = offer?.canAccept !== false;
    return `[VOIP-OFFER] session ${sessionKey || '?'} (${ourJid || '?'}) offer ${callId} from ${caller} canAccept=${canAccept} managerActive=${managerActive ?? '?'}/${maxCalls ?? '?'}`;
}

// Batch 53 — the ringing-offer lookup, both engines. JS engine: the
// coordinator's getCall. WASM engine (0.2.4 default): no coordinator —
// the ringing offers live in `voip.incoming` (canAccept is always true
// there). Returns the coordinator record or the incoming entry, or null.
export function findRingingCall(voip, callId) {
    if (!callId) return null;
    try { const info = voip?.coordinator?.getCall?.(callId); if (info) return info; } catch {}
    try { const inc = voip?.incoming?.find?.((o) => o?.callId === callId); if (inc) return inc; } catch {}
    return null;
}

// Wait until the coordinator's record for callId is acceptable (or the
// offer vanishes / the window expires). The acceptBlocked flag is only
// cleared by maybeUnblockWaitingCalls, which runs when a slot frees —
// reconcileCallSlots frees the slot, then this polls for the unblock.
// Batch 53: on the WASM engine the offer lives in voip.incoming instead
// of the coordinator — poll that list the same way (the offer may land a
// moment after the accept starts, so a missing offer waits out the
// window instead of failing instantly).
export async function waitForCanAccept(voip, callId, timeoutMs = 3000) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    for (;;) {
        let info = null;
        try { info = voip?.coordinator?.getCall?.(callId) ?? null; } catch {}
        if (info?.canAccept) return true;
        if (!info) {
            try {
                const inc = voip?.incoming?.find?.((o) => o?.callId === callId);
                if (inc && inc.canAccept !== false) return true;
            } catch {}
        }
        if (Date.now() >= deadline) return false;
        await new Promise((r) => setTimeout(r, 250));
    }
}

// Honest outcome for a PendingCall: _ready resolves in BOTH cases (null on
// failure, with _ended + _endReason set), so awaiting it alone cannot tell
// success from failure. Returns { ok, call } or { ok: false, reason } —
// never hangs past timeoutMs.
export async function awaitPendingAccept(pending, timeoutMs = 15000) {
    if (!pending) return { ok: false, reason: 'no pending call' };
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('__batch27_timeout__'), timeoutMs); });
    let outcome;
    try {
        outcome = await Promise.race([pending._ready, timeout]);
    } finally {
        if (timer) clearTimeout(timer);
    }
    if (outcome === '__batch27_timeout__') return { ok: false, reason: `accept timed out after ${timeoutMs}ms` };
    if (pending._ended) return { ok: false, reason: pending._endReason || 'accept failed' };
    return { ok: true, call: pending._real || pending };
}

// Slot reconcile: frees manager sessions that count toward capacity but are
// not tracked by the adapter and are older than staleAfterMs. The library
// removes a session from its map ONLY on startCall failure, rejectCall,
// endCall, handleCallTerminate, activation failure, duplicate-offer cleanup,
// or destroy() — an offer whose peer vanishes without a terminate stanza
// lingers non-ended and blocks every later dial (manager.startCall throws
// "max concurrent calls reached") and makes later offers arrive
// acceptBlocked. session.endCall swallows sendNode errors, so
// voip.hangup(callId) always reaches the delete + maybeUnblockWaitingCalls.
// A session is stale only when it is NOT in the adapter's live set AND its
// first-seen age exceeds staleAfterMs — live calls and fresh offers are
// never touched.
export async function reconcileCallSlots(voip, liveIds = new Set(), { staleAfterMs = 60000, firstSeen = new Map(), log = () => {} } = {}) {
    const freed = [];
    let managerCalls = [];
    try { managerCalls = voip?.coordinator?.getCalls?.() || []; } catch {}
    const active = managerCalls.filter((info) => info && !info.isEnded && !info.isAcceptBlocked);
    const now = Date.now();
    for (const info of active) {
        const id = info.callId;
        if (!id || liveIds.has(id)) continue;
        const age = firstSeen.has(id) ? now - firstSeen.get(id) : Infinity;
        if (age <= staleAfterMs) continue;
        try {
            await voip.hangup?.(id);
            freed.push(id);
            log(`[VOIP-SLOT] freed stale manager session ${id} (age ${age === Infinity ? 'unknown' : Math.round(age / 1000) + 's'}, not tracked by adapter)`);
        } catch (e) {
            log(`[VOIP-SLOT] failed to free stale session ${id}: ${e?.message || e}`);
        }
    }
    try { await voip?.coordinator?.maybeUnblockWaitingCalls?.(); } catch {}
    let after = active.length - freed.length;
    try { after = (voip?.coordinator?.getCalls?.() || []).filter((i) => i && !i.isEnded && !i.isAcceptBlocked).length; } catch {}
    return { freed, managerActiveBefore: active.length, managerActiveAfter: after };
}

// Engine snapshot: the library-level call state, for .calls and the offer
// instrumentation. The adapter's live set and the library's counts can
// disagree (a stuck manager session) — this is what makes the disagreement
// visible instead of hidden.
export function buildEngineState(voip) {
    let voipCalls = [];
    try {
        voipCalls = (voip?.calls || []).map((c) => ({
            callId: c?.callId || c?.id || null,
            target: c?.target || null,
            ended: !!c?._ended,
        }));
    } catch {}
    let managerCalls = [];
    try {
        managerCalls = (voip?.coordinator?.getCalls?.() || []).map((info) => ({
            callId: info?.callId || null,
            peerJid: info?.peerJid || null,
            direction: info?.direction || null,
            isVideo: info?.mediaType === CallMediaType.Video,
            state: info?.stateData?.state || null,
            acceptBlocked: !!info?.isAcceptBlocked,
            ended: !!info?.isEnded,
        }));
    } catch {}
    let maxConcurrentCalls = null;
    try { maxConcurrentCalls = voip?.maxConcurrentCalls ?? null; } catch {}
    return { voipCalls, managerCalls, maxConcurrentCalls };
}

// ---------------------------------------------------------------------------
// PendingCall — synchronous stand-in for a VoipCall whose accept has not
// resolved yet. index.js calls acceptIncoming() WITHOUT await and uses the
// returned object immediately (call.once('ended'), call._ended, waitForEnd,
// playIncoming), so the adapter cannot return a Promise here. The proxy
// carries the known callId/target from the start, forwards the real call's
// events once the accept resolves, mirrors its state, and — if the accept
// FAILS (unknown call / cannot accept / capacity) — emits 'error' and then
// 'ended' so the caller's waitForEnd() watchdog unwinds instead of hanging.
// A default 'error' listener is always attached: an EventEmitter 'error'
// with no listener throws.
// ---------------------------------------------------------------------------
class PendingCall extends EventEmitter {
    constructor(id, from, acceptPromise, log) {
        super();
        this.callId = id;
        this.id = id;
        this.target = from || null;
        this.state = STATE_RINGING;
        this._ended = false;
        this._endReason = undefined;
        this._real = null;
        this._hangupRequested = false;
        this._log = log;
        this.on('error', (error) => {
            log(`incoming call error (${id}):`, error?.message || error);
        });
        this._ready = acceptPromise.then(
            (real) => {
                this._real = real;
                if (typeof real.state === 'number') this.state = real.state;
                if (real._ended) {
                    this.state = STATE_ENDED;
                    this._ended = true;
                    this._endReason = real._endReason || 'ended';
                }
                if (this._hangupRequested && !this._ended) {
                    try { void real.hangup?.(); } catch {}
                }
                for (const ev of ['ringing', 'connected', 'ended', 'error', 'item',
                    'playlist_looped', 'playlist_ended', 'downgraded', 'silent',
                    'peer_mute', 'hand_raise', 'reaction', 'screen_share',
                    'peer_video', 'inbound_audio', 'inbound_video', 'audio_finished']) {
                    real.on(ev, (...args) => {
                        if (ev === 'connected') this.state = STATE_CONNECTED;
                        if (ev === 'ended') {
                            this.state = STATE_ENDED;
                            this._ended = true;
                            this._endReason = args[0];
                        }
                        this.emit(ev, ...args);
                    });
                }
                real.on('rejected', (...args) => this.emit('rejected', ...args));
                real.on('declined', (...args) => this.emit('declined', ...args));
                if (real._ended) this.emit('ended', this._endReason);
                return real;
            },
            (error) => {
                this.state = STATE_ENDED;
                this._ended = true;
                this._endReason = error?.message || String(error);
                this.emit('error', error);
                this.emit('ended', this._endReason);
                return null;
            },
        );
    }

    async hangup() {
        if (this._real) return this._real.hangup();
        this._hangupRequested = true;
        return true;
    }

    async end() {
        return this.hangup();
    }

    waitForEnd() {
        return new Promise((resolve) => {
            if (this._ended) return resolve(this._endReason || 'ended');
            this.once('ended', (reason) => resolve(reason || 'ended'));
        });
    }

    async silent(value) {
        if (this._real) return this._real.silent(value);
        return false;
    }

    async mute(value = true) {
        if (this._real) return this._real.mute(value);
        return false;
    }

    async raiseHand(value = true) {
        if (this._real) return this._real.raiseHand(value);
        return false;
    }

    async shareScreen(value = true) {
        if (this._real) return this._real.shareScreen(value);
        return false;
    }

    react(emoji) {
        if (this._real) return this._real.react(emoji);
        return false;
    }
}

// ---------------------------------------------------------------------------
// GroupCallHandle — the return value of callGroup(). An EventEmitter that
// aggregates the separate 1:1 member calls from a multi-dial, with the
// subset of the VoipCall surface index.js uses (on/callId/target/hangup/
// end/_ended/state/waitForEnd). It is NOT a single call and NOT a group
// call: see the header. `results` holds the per-member outcome so the
// caller can report exactly who rang and who did not.
// ---------------------------------------------------------------------------
class GroupCallHandle extends EventEmitter {
    constructor(groupJid, results, log) {
        super();
        this.callId = groupJid;
        this.id = groupJid;
        this.target = groupJid;
        this.groupJid = groupJid;
        this.results = results; // [{ jid, call? , error? }]
        this.calls = results.filter(r => r.call).map(r => r.call);
        this.multiDial = true; // NOT a true WhatsApp group call.
        this.isGroupDial = true;
        this.state = this.calls.length ? STATE_RINGING : STATE_ENDED;
        this._ended = this.calls.length === 0;
        this._endReason = this.calls.length ? undefined : 'no members dialled';
        this._log = log;
        this._endedCount = 0;
        this.on('error', (error) => {
            log('group multi-dial error:', error?.message || error);
        });
        for (const { call, jid } of results) {
            if (!call) continue;
            call.on('ringing', () => { this.emit('ringing', { jid }); });
            call.on('connected', () => {
                if (this.state !== STATE_ENDED) this.state = STATE_CONNECTED;
                this.emit('connected', { jid });
            });
            call.on('error', (error) => { this.emit('error', { jid, error }); });
            call.once('ended', (reason) => {
                this._endedCount += 1;
                this.emit('member_ended', { jid, reason });
                if (this._endedCount >= this.calls.length) {
                    this.state = STATE_ENDED;
                    this._ended = true;
                    this._endReason = 'all member calls ended';
                    this.emit('ended', 'all member calls ended');
                }
            });
        }
    }

    async hangup() {
        await Promise.allSettled(this.calls.map((call) => call.hangup?.()));
        return true;
    }

    async end() {
        return this.hangup();
    }

    waitForEnd() {
        return new Promise((resolve) => {
            if (this._ended) return resolve(this._endReason || 'ended');
            this.once('ended', (reason) => resolve(reason || 'ended'));
        });
    }

    async silent(value) {
        await Promise.allSettled(this.calls.map((call) => call.silent?.(value)));
        return true;
    }

    async mute(value = true) {
        await Promise.allSettled(this.calls.map((call) => call.mute?.(value)));
        return true;
    }
}

export async function createVoipAdapter(sock, {
    ffmpegPath,
    ffprobePath,
    debug = false,
    // Batch 27: the base's config.js:58 sets maxConcurrentCalls: 3, and
    // v1's default was 1 — that IS the Dec 22 `.acall` "max concurrent
    // calls reached (1)" failure (the base dials 3 at a time; v1 blocked
    // at 1). index.js passes MAX_CONCURRENT_CALLS (CALL_LIMIT env > this
    // code default, hard cap 50); with 3, callGroup() can dial up to 3
    // members. The Dnuz library's own default is 1.
    maxConcurrentCalls = 3,
    callResolution = '480p',
    tmpDir,
    logLevel,
    audioUrl = '',
    videoUrl = '',
    // Batch 26: the session this adapter belongs to (index.js passes
    // SESSION_KEY, god-voip-md-N). Settings persist per session (see
    // storeKeyForSession); without it keys stay bare (legacy behaviour).
    sessionKey = '',
} = {}) {
    // ffmpeg is spawned by Dnuz as bare `ffmpeg` from PATH; ffprobe is the
    // only binary path Dnuz takes as an option. index.js already puts the
    // ffmpeg-static/ffprobe-static dirs on PATH, so this is a belt-and-
    // braces fallback for a bare path.
    if (ffmpegPath && String(ffmpegPath).includes(path.sep)) {
        const dir = path.dirname(path.resolve(ffmpegPath));
        if (!process.env.PATH.split(path.delimiter).includes(dir)) {
            process.env.PATH = dir + path.delimiter + process.env.PATH;
        }
    }
    if (ffmpegPath) process.env.FFMPEG_PATH = process.env.FFMPEG_PATH || ffmpegPath;
    if (ffprobePath) process.env.FFPROBE_PATH = process.env.FFPROBE_PATH || ffprobePath;

    const log = makeLogger(debug);
    const voipLogLevel = logLevel || (debug ? 'debug' : 'warn');
    const workTmpDir = tmpDir || process.env.TMP_DIR || os.tmpdir();
    try { fs.mkdirSync(workTmpDir, { recursive: true }); } catch {}
    try { fs.mkdirSync(RECORDINGS_DIR, { recursive: true }); } catch {}

    // Batch 53: @dnuzi/baileys 0.2.4 — the vendored WASM VoIP engine is
    // the default and is passed explicitly. If the WASM fails to load
    // on this host (no WebAssembly support, corrupt bundle), fall back
    // to the JS engine rather than failing the whole bot boot — the JS
    // engine is the 0.2.3 behaviour, with the batch-22/25 relay patch
    // active. `voip` is `let` because the fallback rebuilds it.
    const voipOpts = {
        ffprobePath: ffprobePath || 'ffprobe',
        voipLogLevel,
        tmpDir: workTmpDir,
        maxConcurrentCalls: Math.max(1, Math.floor(Number(maxConcurrentCalls) || 1)),
    };
    let voip = new Voip(sock, { ...voipOpts, engine: 'wasm' });
    // Connect the VoIP client now so incoming-call listening + coordinator
    // events are live before the first dial. Safe to call twice.
    try {
        await voip.listen();
    } catch (e) {
        logDiag(`[VOIP-ENGINE] WASM engine failed to start (${e?.message || e}) — falling back to the JS engine`);
        voip = new Voip(sock, { ...voipOpts, engine: 'js' });
        await voip.listen();
    }
    log(`Dnuz Voip ready (engine=${voip.engine}, maxConcurrentCalls=${voip.maxConcurrentCalls}, resolution=${callResolution})`);
    // Batch 55: surface the WASM host's swallowed per-device keying
    // errors in the run log (see installCallKeyErrorLogging).
    installCallKeyErrorLogging(sock, log);
    // Batch 25: install the FNA relay patch now — the createSession
    // wrapper arms the prototype patch before the first offer is sent,
    // so an outgoing dial can never lose the offer-ack race (see
    // patchRelayPrototype above). Safe when the manager shape differs:
    // ensureRelayPatch logs and leaves the library default untouched.
    ensureRelayPatch(voip);

    // --- settings (MongoDB-persisted, per-session namespaced) ------------
    const settings = defaultSettings();
    if (VALID_RES.includes(String(callResolution || '').toLowerCase())) {
        settings.resolution = String(callResolution).toLowerCase();
    }
    if (typeof audioUrl === 'string' && audioUrl) settings.audioUrl = audioUrl;
    if (typeof videoUrl === 'string' && videoUrl) settings.videoUrl = videoUrl;

    // The auto-answer engine, as a settings + blocklist store ONLY. It is
    // NEVER started: index.js owns auto-answer (CALL_ON + answerIncoming),
    // and a started controller would double-answer every incoming call.
    const controller = voip.createController({
        autoCall: false,
        mode: settings.callMode,
        resolution: settings.resolution,
        answerDelaySec: settings.answerDelaySec,
        maxCallDurationSec: settings.maxCallDurationSec,
        loopMedia: settings.loopMedia,
        autoRecord: settings.autoRecord,
        recordSendTo: settings.recordSendTo,
        recordingsDir: RECORDINGS_DIR,
        ffmpegPath: ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg',
        audioSource: settings.audioUrl || 'silence',
        videoSource: settings.videoUrl || settings.audioUrl || 'silence',
        blocklist: [],
        footer: '',
    });

    function syncController() {
        try {
            controller.configure({
                mode: settings.callMode,
                resolution: settings.resolution,
                answerDelaySec: settings.answerDelaySec,
                maxCallDurationSec: settings.maxCallDurationSec,
                loopMedia: settings.loopMedia,
                autoRecord: settings.autoRecord,
                recordSendTo: settings.recordSendTo,
                audioSource: settings.audioUrl || 'silence',
                videoSource: settings.videoUrl || settings.audioUrl || 'silence',
            });
        } catch {}
    }

    // Non-blocking load: VoIP setup must never stall on a slow/dead DB.
    // Defaults apply until the stored settings arrive. Batch 13: the
    // promise is kept (not voided) so the dial path can await it before
    // reading a WhatsApp-set default — otherwise a dial right after a
    // restart races the load and wrongly reports "no default set".
    const settingsLoadPromise = (async () => {
        if (!dbOn()) return;
        try {
            const docs = await settingModel().find({}).lean();
            // Batch 26: namespaced keys (this session) win; legacy bare
            // keys are the fallback; other sessions' keys are ignored.
            applyLoadedSettings(settings, docs, sessionKey);
            for (const num of settings.blocklist) controller.block(num);
            syncController();
            log(`VoIP settings loaded | mode=${settings.callMode} | res=${settings.resolution} | loop=${settings.loopMedia ? 'ON' : 'OFF'} | rec=${settings.autoRecord ? 'ON' : 'OFF'} (${settings.recordSendTo}) | delay=${settings.answerDelaySec}s | blocked=${settings.blocklist.length}`);
        } catch (e) {
            log(`VoIP settings load failed (defaults apply): ${e?.message || e}`);
        }
    })();

    // --- live-call tracking (quirk 2: never trust voip.calls.length) -----
    const live = new Set();
    const offerSeenAt = new Map(); // callId -> first-seen timestamp (batch 27: stale-slot age)
    const callMeta = new Map(); // callId -> { startedAt, isVideo, direction, peerJid, safetyTimer }
    const recordingMeta = new Map(); // callId -> { startedAt, peerJid, direction, isVideo, targetJid }
    const historyRing = [];     // newest first, max MAX_HISTORY

    function recordHistory(entry) {
        const full = { ...entry, engine: '@dnuzi/baileys', timestamp: Date.now() };
        historyRing.unshift(full);
        if (historyRing.length > MAX_HISTORY) historyRing.length = MAX_HISTORY;
        if (dbOn()) {
            VoipCallLog.create({
                callId: entry.callId,
                direction: entry.direction,
                peerJid: entry.peerJid,
                isVideo: !!entry.isVideo,
                status: entry.status,
                durationSec: entry.durationSec || 0,
                endReason: entry.endReason || '',
                engine: '@dnuzi/baileys',
            }).catch(() => {});
        }
        return full;
    }

    function onCallEnded(call, reason) {
        const meta = callMeta.get(call.callId);
        if (meta?.safetyTimer) { clearTimeout(meta.safetyTimer); meta.safetyTimer = null; }
        if (meta) {
            const durationSec = Math.max(0, Math.round((Date.now() - meta.startedAt) / 1000));
            recordHistory({
                callId: call.callId,
                direction: meta.direction,
                peerJid: meta.peerJid,
                isVideo: meta.isVideo,
                status: 'ended',
                durationSec,
                endReason: String(reason?.reason || reason?.status || reason || 'ended'),
            });
            callMeta.delete(call.callId);
        }
        // Batch 9: recordings start with autoStop:false (the library's own
        // auto-finalise sends its own caption — raw peer, no time), so a
        // recording still running when the call ends is finalised here
        // with the adapter's caption (resolved peer + call start time).
        // Fire-and-forget: the call is already over.
        if (call?.callId && isRecording(call.callId)) {
            adapter.stopAndSendRecording(call.callId).catch((e) => {
                log(`auto-finalise recording failed (${call.callId}): ${e?.message || e}`);
            });
        }
        live.delete(call);
    }

    const track = (call) => {
        if (!call) return call;
        live.add(call);
        call.once('ended', () => live.delete(call));
        return call;
    };

    function armSafetyTimer(call, meta) {
        if (!settings.maxCallDurationSec || settings.maxCallDurationSec <= 0) return;
        meta.safetyTimer = setTimeout(() => {
            if (!call._ended) {
                log(`call ${call.callId}: max duration ${settings.maxCallDurationSec}s reached → hangup`);
                call.hangup?.().catch(() => {});
            }
        }, settings.maxCallDurationSec * 1000);
        meta.safetyTimer.unref?.();
    }

    // Batch 25: an explicit call ID that matches no live call must NEVER
    // fall through to the active call — it must report "not found". The
    // old `find(id) || activeCall()` in the control methods silently
    // muted / hung up / raised-hand / swapped media on a DIFFERENT live
    // call when the ID was stale or typo'd. No ID at all still means
    // "the active call" (the plugins' no-arg form); a stale ID returns
    // null and the plugin reports honestly.
    function findLiveCall(callId) {
        if (!callId) return adapter.activeCall();
        const call = [...live].find((c) => c && (c.callId === callId || c.id === callId));
        if (call && !call._ended) return call;
        return null;
    }

    function getRecordingTargetJid(peerJid) {
        if (settings.recordSendTo === 'chat' && peerJid) return peerJid;
        const rawId = sock.user?.id || '';
        const botNum = cleanNum(rawId.split(':')[0].split('@')[0]);
        return botNum ? `${botNum}@s.whatsapp.net` : peerJid;
    }

    function maybeAutoRecord(call, meta) {
        if (!settings.autoRecord) return;
        if (!call?.callId || isRecording(call.callId)) return;
        try {
            startRecording(call, {
                isVideo: !!meta.isVideo,
                direction: meta.direction,
                peerJid: meta.peerJid,
                targetJid: getRecordingTargetJid(meta.peerJid),
                sock,
                dir: RECORDINGS_DIR,
                ffmpegPath: ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg',
                footer: '',
                // Batch 9: autoStop:false — the library's auto-finalise
                // sends its own caption (raw peer, no time). onCallEnded
                // finalises with the adapter's caption instead.
                autoStop: false,
            });
            recordingMeta.set(call.callId, {
                startedAt: meta.startedAt || Date.now(),
                peerJid: meta.peerJid,
                direction: meta.direction,
                isVideo: !!meta.isVideo,
                targetJid: getRecordingTargetJid(meta.peerJid),
            });
            log(`auto-record started on ${call.callId} → ${settings.recordSendTo}`);
        } catch (e) {
            log(`auto-record failed (${call.callId}): ${e?.message || e}`);
        }
    }

    const resolutionFor = (kind) => (kind === 'video' ? settings.resolution : undefined);

    // --- media resolving (URL → local temp file, cached) ------------------
    const fileCache = new Map();
    const FILE_CACHE_MAX = 32;
    // FIFO cap (batch 10): this map had no bound — every distinct media URL
    // added an entry for the life of the process. The oldest entry is
    // evicted when full; the file itself stays on disk and re-resolves on
    // demand, so nothing is lost, only the in-memory shortcut.
    const cacheMediaFile = (key, file) => {
        if (!fileCache.has(key)) {
            while (fileCache.size >= FILE_CACHE_MAX) {
                fileCache.delete(fileCache.keys().next().value);
            }
        }
        fileCache.set(key, file);
    };
    // Header sets for media downloads (batch 11): file.dnuz.top (Cloudflare)
    // 403s the old single stub UA 'Mozilla/5.0' from the runner, while the
    // call path (lib/media-convert.js) downloads the same host fine because
    // it rotates these 5 header sets. The preload path (.set-video /
    // .set-audio) now uses the same ladder — one attempt per set, in order.
    function downloadHeaderSets(url) {
        let origin = '';
        try { origin = new URL(url).origin; } catch {}
        const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
        return [
            { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9', Referer: origin + '/', Origin: origin },
            { 'User-Agent': 'curl/8.5.0', Accept: '*/*' },
            { 'User-Agent': UA, Accept: '*/*', Range: 'bytes=0-' },
            { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36', Accept: 'audio/*,video/*,*/*;q=0.8', Referer: origin + '/' },
            { 'User-Agent': 'WhatsApp/2.24.12.78 A', Accept: '*/*' },
        ];
    }

    async function downloadFile(url, file) {
        const direct = url.startsWith('https://github.com/')
            ? url.replace('https://github.com/', 'https://raw.githubusercontent.com/').replace('/raw/refs/heads/', '/refs/heads/')
            : url;
        let lastErr;
        for (const u of new Set([url, direct])) {
            const headerSets = downloadHeaderSets(u);
            for (let i = 0; i < headerSets.length; i++) {
                try {
                    const res = await fetch(u, {
                        redirect: 'follow',
                        headers: headerSets[i],
                        signal: AbortSignal.timeout(30000),
                    });
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
                    return;
                } catch (e) {
                    lastErr = e;
                    await sleep(800);
                }
            }
        }
        throw new Error('download failed: ' + (lastErr?.message || lastErr));
    }

    async function resolveMediaFile(urlOrPath, kind) {
        if (!urlOrPath) throw new Error('Media URL is empty');
        if (fileCache.has(urlOrPath) && fs.existsSync(fileCache.get(urlOrPath))) {
            return fileCache.get(urlOrPath);
        }
        fs.mkdirSync(TMP_DIR, { recursive: true });
        let file;
        if (isUrl(urlOrPath)) {
            const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_AUDIO_BYTES;
            const ext = path.extname(new URL(urlOrPath).pathname) || (kind === 'video' ? '.mp4' : '.audio');
            const hash = Buffer.from(urlOrPath).toString('hex').slice(-16);
            file = path.resolve(TMP_DIR, `voip_media_${hash}${ext}`);
            if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
                await downloadFile(urlOrPath, file);
            }
            if (fs.statSync(file).size > maxBytes) {
                throw new Error(`Media too large: ${fs.statSync(file).size} bytes (max ${maxBytes})`);
            }
        } else {
            file = path.resolve(urlOrPath);
            if (!fs.existsSync(file)) throw new Error('Local file not found: ' + file);
        }
        cacheMediaFile(urlOrPath, file);
        return file;
    }

    // --- incoming-offer wrapper (blocklist + mode filter) ------------------
    // The ONLY offer path index.js uses. The controller is never started,
    // so this wrapper is where blocklist/mode filtering runs: a filtered
    // offer is rejected (or left ringing for ignore/mode-mismatch) and
    // NEVER forwarded, so index.js cannot answer it afterwards.
    const incomingListeners = new Set();
    let incomingSubscribed = false;

    function normalizeOffer(incoming) {
        const info = incoming?.info || incoming || {};
        const jid = incoming?.jid || incoming?.peerJid || info.peerJid || null;
        return {
            callId: incoming?.callId || incoming?.id,
            id: incoming?.callId || incoming?.id,
            jid,
            from: jid,
            caller: jid,
            callerPn: info.callerPn || jid,
            creator: incoming?.creator || info.callCreator || null,
            isVideo: incoming?.isVideo === true || info.mediaType === CallMediaType.Video,
            isGroup: !!info.groupJid,
            groupJid: info.groupJid || undefined,
            canAccept: incoming?.canAccept !== false,
            info,
        };
    }

    function ensureIncomingSubscription() {
        if (incomingSubscribed) return;
        incomingSubscribed = true;
        voip.onIncoming(async (incoming) => {
            const offer = normalizeOffer(incoming);
            const callId = offer.callId;
            if (!callId) return;
            // Batch 27: first-seen timestamp for the stale-slot reconcile —
            // a manager session whose offer the wrapper never saw, or saw
            // long ago, is a leaked one, not a fresh ringing call.
            if (!offerSeenAt.has(callId)) offerSeenAt.set(callId, Date.now());
            if (offerSeenAt.size > 200) {
                const cutoff = Date.now() - 10 * 60 * 1000;
                for (const [k, t] of offerSeenAt) if (t < cutoff) offerSeenAt.delete(k);
            }
            const from = offer.jid;
            try {
                // 1. Blocklist — auto-reject, never forward.
                if (from && controller.isBlocked(from)) {
                    try { await voip.reject(callId); } catch {}
                    recordHistory({ callId, direction: 'incoming', peerJid: from, isVideo: offer.isVideo, status: 'rejected', durationSec: 0, endReason: 'blocklist' });
                    log(`blocked caller rejected: ${from} (${callId})`);
                    return;
                }
                // 2. Mode filter — reject / ignore / audio-only / video-only.
                const mode = settings.callMode;
                if (mode === 'reject') {
                    try { await voip.reject(callId); } catch {}
                    recordHistory({ callId, direction: 'incoming', peerJid: from, isVideo: offer.isVideo, status: 'rejected', durationSec: 0, endReason: 'mode_reject' });
                    return;
                }
                if (mode === 'ignore') return; // leave ringing, never forward
                if (mode === 'audio' && offer.isVideo) return;
                if (mode === 'video' && !offer.isVideo) return;
                // 3. Answer delay (base semantics: wait before answering).
                if (settings.answerDelaySec > 0) {
                    await sleep(settings.answerDelaySec * 1000);
                    // The caller may have hung up during the delay — the
                    // accept will fail then, and the PendingCall unwinds.
                }
                for (const listener of [...incomingListeners]) {
                    try { await listener(offer); } catch (e) { log('onIncoming listener failed:', e?.message || e); }
                }
            } catch (e) {
                log('onIncoming wrapper failed:', e?.message || e);
            }
        });
    }

    const adapter = {
        client: voip,
        voip,
        manager: voip,
        sock,
        controller,

        get calls() {
            return [...live];
        },

        get incoming() {
            try {
                return (voip.incoming || []).map((o) => normalizeOffer(o));
            } catch {
                return [];
            }
        },

        getSettings() {
            return { ...settings, blocklist: [...settings.blocklist] };
        },

        // Batch 13: wait for the MongoDB settings load (bounded — never
        // rejects, never hangs a dial when the DB is down or slow). Lets
        // the dial path read a WhatsApp-set default right after a restart
        // instead of racing the load.
        async awaitSettingsLoaded(timeoutMs = 3000) {
            const timeout = sleep(Math.max(0, Number(timeoutMs) || 0));
            await Promise.race([settingsLoadPromise.catch(() => {}), timeout]);
        },

        // Validate + apply + persist a settings patch, then push it into
        // the controller store. Returns the new settings snapshot.
        configure(patch = {}) {
            let changed = false;
            for (const [key, value] of Object.entries(patch)) {
                const before = JSON.stringify(settings[key]);
                applySetting(settings, key, value);
                if (JSON.stringify(settings[key]) !== before) {
                    changed = true;
                    void persistSetting(key, settings[key], sessionKey);
                }
            }
            if (changed) {
                if (patch.blocklist !== undefined) {
                    // Rebuild the controller blocklist from the settings.
                    for (const num of controller.getBlocklist()) controller.unblock(num);
                    for (const num of settings.blocklist) controller.block(num);
                }
                syncController();
            }
            return adapter.getSettings();
        },

        block(numberOrJid) {
            const num = cleanNum(numberOrJid);
            if (!num) return false;
            if (!settings.blocklist.includes(num)) {
                settings.blocklist.push(num);
                void persistSetting('blocklist', settings.blocklist, sessionKey);
            }
            controller.block(num);
            return true;
        },

        unblock(numberOrJid) {
            const num = cleanNum(numberOrJid);
            if (!num) return false;
            settings.blocklist = settings.blocklist.filter((n) => n !== num);
            void persistSetting('blocklist', settings.blocklist, sessionKey);
            return controller.unblock(num);
        },

        isBlocked(numberOrJid) {
            return controller.isBlocked(numberOrJid);
        },

        getBlocklist() {
            return [...settings.blocklist];
        },

        // Batch 25: read from MongoDB when connected (calls survive a
        // restart there) and fall back to the in-memory ring otherwise.
        // Was ring-only: after a restart .call-log was empty even though
        // the calls were persisted in zeromd_voip_calllogs.
        async getHistory(limit = 20) {
            const n = Math.max(1, limit);
            if (dbOn()) {
                try {
                    const docs = await VoipCallLog.find({}).sort({ createdAt: -1 }).limit(n).lean();
                    if (docs.length) {
                        return docs.map((d) => ({
                            callId: d.callId,
                            direction: d.direction,
                            peerJid: d.peerJid,
                            isVideo: !!d.isVideo,
                            status: d.status,
                            durationSec: d.durationSec || 0,
                            endReason: d.endReason || '',
                            timestamp: d.createdAt ? new Date(d.createdAt).getTime() : 0,
                        }));
                    }
                } catch {}
            }
            return historyRing.slice(0, n);
        },

        async getStats() {
            const session = {
                total: historyRing.length, incoming: 0, outgoing: 0,
                answered: 0, rejected: 0, failed: 0, video: 0, audio: 0,
                totalDurationSec: 0,
            };
            for (const h of historyRing) {
                if (h.direction === 'outgoing') session.outgoing++;
                else session.incoming++;
                if (h.status === 'answered' || h.status === 'ended') session.answered++;
                if (h.status === 'rejected') session.rejected++;
                if (h.status === 'failed') session.failed++;
                if (h.isVideo) session.video++;
                else session.audio++;
                session.totalDurationSec += Number(h.durationSec) || 0;
            }
            let totals = null;
            if (dbOn()) {
                try {
                    const [total, incoming, outgoing, video, audio, rejected] = await Promise.all([
                        VoipCallLog.countDocuments(),
                        VoipCallLog.countDocuments({ direction: 'incoming' }),
                        VoipCallLog.countDocuments({ direction: 'outgoing' }),
                        VoipCallLog.countDocuments({ isVideo: true }),
                        VoipCallLog.countDocuments({ isVideo: false }),
                        VoipCallLog.countDocuments({ status: 'rejected' }),
                    ]);
                    totals = { total, incoming, outgoing, video, audio, rejected };
                } catch {}
            }
            return {
                ...session,
                totals,
                activeCalls: adapter.activeCount(),
                blocklistCount: settings.blocklist.length,
            };
        },

        activeCall() {
            for (const call of live) {
                if (call && !call._ended) return call;
            }
            return null;
        },

        activeCount() {
            let n = 0;
            for (const call of live) if (call && !call._ended) n += 1;
            return n;
        },

        getActiveCalls() {
            const out = [];
            for (const call of live) {
                if (!call || call._ended) continue;
                const meta = callMeta.get(call.callId) || {};
                out.push({
                    callId: call.callId,
                    target: call.target || meta.peerJid || null,
                    peerJid: meta.peerJid || call.target || null,
                    isVideo: !!meta.isVideo,
                    direction: meta.direction || 'outgoing',
                    startedAt: meta.startedAt || null,
                    durationSec: meta.startedAt ? Math.max(0, Math.round((Date.now() - meta.startedAt) / 1000)) : 0,
                    isRecording: call.callId ? isRecording(call.callId) : false,
                    isSilenced: !!call.isSilenced,
                });
            }
            return out;
        },

        getRinging() {
            return adapter.incoming;
        },

        // Batch 27: library-level call state (see buildEngineState) — the
        // adapter's live set and the library's counts can disagree (a
        // stuck manager session); .calls shows this so a stuck slot is
        // visible instead of hidden.
        getEngineState() {
            return buildEngineState(voip);
        },

        // Batch 27: free stale manager slots on demand — the same
        // reconcile the dial/accept paths run. Returns { freed,
        // managerActiveBefore, managerActiveAfter }.
        async reconcileSlots() {
            return reconcileCallSlots(voip, new Set([...live].map((c) => c.callId)), { firstSeen: offerSeenAt, log });
        },

        // Outgoing 1:1 call. `file` is a prepared local path (.ogg audio /
        // .mp4 video from lib/media-convert.js) or a URL (Dnuz downloads it
        // itself; audio <=20 MB, video <=50 MB). `kind` is 'audio'|'video'.
        // `file` may also be an ARRAY of paths/URLs — a Dnuz playlist,
        // played in order in the same call (see .acall/.vcall playlist).
        async call(number, file, kind) {
            // Batch 54: the library's WASM engine needs a FULL JID — bare
            // digits throw `invalid jid` before dialling (see toCallJid).
            // `digits` stays the human-readable form for logs; `targetJid`
            // is what the library receives and what call.target / peerJid
            // carry.
            const digits = digitsOnly(number);
            const targetJid = toCallJid(number);
            if (!targetJid) throw new Error('Invalid phone number.');
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            const media = buildCallOptions(file, kind).media;
            // Batch 15 (video playback): the README usage documents an
            // `autoDowngrade` option on the call options — "drop to audio
            // when the peer turns every camera off" — and the library
            // DEFAULTS it to true when omitted (VoipCall: `opts.autoDowngrade
            // === undefined ? true : !!opts.autoDowngrade`). With the
            // default, the moment the peer's camera goes off the library
            // calls stopVideoMidCall() on our video track and the peer
            // stops seeing our video — audio keeps playing. Run #96 showed
            // exactly that: ffmpeg video stopped mid-call (tSec ~13) while
            // audio continued to user_ended. Our video must keep playing
            // regardless of the peer's camera, so pass false everywhere a
            // call is created (call/callMany/accept). Audio calls are
            // unaffected: the library only downgrades video items.
            // Batch 16 (outbound video not rendering on the peer, run #101):
            // the outgoing video path never sends the peer a video-state
            // stanza. The library's accept path arms `startVideoOnFirst`
            // (VoipCall._advance -> coordinator.startVideoMidCall ->
            // session.startVideoMidCall -> UpgradeRequestV2 stanza, dec
            // H264, voip_settings=video) whenever a call is answered with
            // video, but `voip.call()` never passes the flag, so an outgoing
            // .videocall announces video ONLY in the offer stanza. The local
            // chain is proven clean to the socket (encoder -> packetizer ->
            // SRTP -> SCTP broadcast at full rate, SACKs returning, no flush
            // signature in call 2), and the peer's client demonstrably
            // reacts to our video-state stanzas (run #96: stopVideoMidCall
            // sent Stopped and the peer's video stopped too) — so the one
            // video signal our side omits is the prime suspect for the peer
            // never opening its remote-video surface. Arm it for video
            // dials only; audio items never trigger it (the library gates
            // on next.kind === 'video'). If the live test still shows no
            // video with this stanza, the break is relay-side (host-bound).
            // Batch 27: free a stale manager slot before dialing — the
            // adapter's live count and the library's activeCallCount can
            // disagree (a manager session whose peer vanished without a
            // terminate), and voip.call() throws "max concurrent calls
            // reached" at manager.startCall even though the adapter
            // counts 0 live.
            await reconcileCallSlots(voip, new Set([...live].map((c) => c.callId)), { firstSeen: offerSeenAt, log });
            // Batch 55: pre-flight keying check — the two cases the WASM
            // host fails with identically (no LID / no devices) surface
            // honestly here instead of as 'call setup failed' after the
            // dial starts. Any other pre-flight problem (e.g. the lookup
            // itself throwing) must never veto a dial the engine could
            // still complete.
            try {
              await preflightCallKeys(sock, targetJid, log);
            } catch (e) {
              if (e?.message === 'No known LID for the call peer' || e?.message === 'No callable devices for the peer') throw e;
              log(`[VOIP-KEY] preflight probe failed (${e?.message || e}) — dialling anyway`);
            }
            // Batch 32: snapshot the loop flag at creation — the library
            // freezes #loop at construction, so the audio_finished
            // listener must read this value, never the live setting.
            const looping = settings.loopMedia;
            // Batch 58: a keying failure retries once with refreshed
            // keys (fresh LID + fresh devices + force-primed sessions)
            // — dialOnceWithKeyRetry, same options, same media. The
            // retry dials the fresh LID, so the engine skips its own
            // cached PN->LID lookup.
            const dialOpts = {
                loop: settings.loopMedia,
                autoDowngrade: false,
                startVideoOnFirst: kind === 'video',
            };
            const call = await dialOnceWithKeyRetry(sock, targetJid,
                (jid) => voip.call(jid, media, resolutionFor(kind), dialOpts), log);
            // Batch 22: prefer the FNA relay for outgoing calls (see
            // preferFnaRelayForOutgoing) — must run before the offer ack
            // arrives and the library picks its non-FNA default.
            preferFnaRelayForOutgoing(voip, call.callId);
            const meta = { startedAt: Date.now(), isVideo: kind === 'video', direction: 'outgoing', peerJid: targetJid, safetyTimer: null };
            callMeta.set(call.callId, meta);
            track(augmentCall(call, targetJid, log, onCallEnded, { isLooping: () => looping }));
            armSafetyTimer(call, meta);
            maybeAutoRecord(call, meta);
            log(`dialling ${digits} (${kind || 'audio'}) callId=${call.callId}${Array.isArray(media) ? ` playlist(${media.length} items)` : ''}${kind === 'video' ? ' [video upgrade stanza armed]' : ''}`);
            return call;
        },

        // Dial several numbers at once (base .call-many). Returns the
        // callMany result list [{ jid, call } | { jid, error }] with the
        // successful calls tracked + augmented like call().
        async callMany(targets, file, kind) {
            // Batch 54: same JID normalisation as call() (see toCallJid) —
            // the library receives full JIDs. The returned `jid` stays the
            // DIGITS (display form, e.g. `.call-many` prints it), while
            // peerJid / call.target carry the full JID. Pairs dedupe by
            // JID, so `94740711462` + `0740711462` dial once, not twice.
            const pairs = [...new Map((Array.isArray(targets) ? targets : [targets])
                .map((t) => [toCallJid(t), digitsOnly(t)])
                .filter(([jid]) => jid))];
            if (!pairs.length) throw new Error('callMany needs at least one target.');
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            // Batch 55: per-target pre-flight (see adapter.call) — a
            // target with no LID / no devices fails honestly as its own
            // { jid, error } entry instead of failing the whole
            // multi-dial inside the engine. Other targets still dial.
            const preflight = await Promise.all(pairs.map(async ([jid, digits]) => {
              try { await preflightCallKeys(sock, jid, log); return { jid, digits, ok: true }; }
              catch (e) {
                if (e?.message === 'No known LID for the call peer' || e?.message === 'No callable devices for the peer') {
                  return { jid, digits, ok: false, error: e };
                }
                log(`[VOIP-KEY] preflight probe failed for ${digits} (${e?.message || e}) — dialling anyway`);
                return { jid, digits, ok: true };
              }
            }));
            const preflightFailed = preflight.filter(p => !p.ok).map(p => ({ jid: p.digits, error: p.error }));
            const jidList = preflight.filter(p => p.ok).map(p => p.jid);
            if (!jidList.length) return preflightFailed;
            const media = buildCallOptions(file, kind).media;
            // Batch 32: snapshot the loop flag at creation (see adapter.call).
            const looping = settings.loopMedia;
            const settled = await voip.callMany(jidList, media, resolutionFor(kind), { loop: settings.loopMedia, autoDowngrade: false, startVideoOnFirst: kind === 'video' });
            // Batch 58: per-entry keying retry — an entry the engine
            // failed to key gets ONE refresh + single-target re-dial
            // (dialOnceWithKeyRetry); other entries and other error
            // kinds are untouched. A successful retry replaces the
            // entry's error with the live call.
            for (const entry of settled) {
              if (entry.call || !isKeyingError(entry.error)) continue;
              try {
                entry.call = await dialOnceWithKeyRetry(sock, entry.jid,
                  (jid) => voip.call(jid, media, resolutionFor(kind), { loop: settings.loopMedia, autoDowngrade: false, startVideoOnFirst: kind === 'video' }), log);
                entry.error = undefined;
              } catch (re) {
                entry.error = re;
              }
            }
            const dialled = settled.map((entry) => {
                // entry.jid is the full JID we passed in; show digits.
                const digits = pairs.find(([jid]) => jid === entry.jid)?.[1] || digitsOnly(entry.jid);
                if (entry.call) {
                    // Batch 22: FNA relay preference, outgoing only (see adapter.call).
                    preferFnaRelayForOutgoing(voip, entry.call.callId);
                    const meta = { startedAt: Date.now(), isVideo: kind === 'video', direction: 'outgoing', peerJid: entry.jid, safetyTimer: null };
                    callMeta.set(entry.call.callId, meta);
                    track(augmentCall(entry.call, entry.jid, log, onCallEnded, { isLooping: () => looping }));
                    armSafetyTimer(entry.call, meta);
                    maybeAutoRecord(entry.call, meta);
                    return { jid: digits, call: entry.call };
                }
                return { jid: digits, error: entry.error };
            });
            return [...dialled, ...preflightFailed];
        },

        // MULTI-DIAL, not a group call (see file header). Dials every group
        // member except the bot itself as a separate 1:1 call, all at once,
        // playing the same media. Returns a GroupCallHandle; inspect
        // `.results` for the per-member outcome — members beyond the
        // maxConcurrentCalls capacity come back as { jid, error } and are
        // NOT dialled. Throws only when the group has no other members.
        // `file` may be a single path/URL or a playlist array (same media
        // plays on every member's call).
        async callGroup(groupJid, file, kind) {
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            if (!groupJid || !String(groupJid).endsWith('@g.us')) throw new Error('callGroup needs a group JID (...@g.us).');
            const metadata = await sock.groupMetadata(groupJid);
            const bare = (jid) => String(jid || '').split(':')[0].split('@')[0];
            const selfIds = new Set([
                bare(sock.authState?.creds?.me?.id || sock.user?.id),
                bare(sock.authState?.creds?.me?.lid || sock.user?.lid),
            ].filter(Boolean));
            const participants = (metadata?.participants || [])
                .map((participant) => participant.phoneNumber || participant.id)
                .filter((jid) => jid && !selfIds.has(bare(jid)));
            if (!participants.length) throw new Error('No other members to call in this group.');
            // LID-only members cannot be dialled by digits — resolve them
            // back to a PN first; skip the member when that fails.
            const numbers = [];
            for (const pid of participants) {
                if (String(pid).endsWith('@lid')) {
                    try {
                        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(pid);
                        if (pn) numbers.push(digitsOnly(pn));
                        else log(`callGroup: skipping LID-only member ${pid} (no PN mapping)`);
                    } catch (e) {
                        log(`callGroup: skipping LID-only member ${pid}: ${e?.message || e}`);
                    }
                } else {
                    numbers.push(digitsOnly(pid));
                }
            }
            const uniqueNumbers = [...new Set(numbers.filter(Boolean))];
            if (!uniqueNumbers.length) throw new Error('No diallable phone numbers in this group.');
            const media = buildCallOptions(file, kind).media;
            console.log(`[GCALL] Multi-dial (NOT a group call): calling ${uniqueNumbers.length} member(s) of ${groupJid} as separate 1:1 calls (capacity ${voip.maxConcurrentCalls})`);
            const results = await adapter.callMany(uniqueNumbers, media, kind);
            const dialled = results.filter(r => r.call).length;
            console.log(`[GCALL] Multi-dial result: ${dialled}/${uniqueNumbers.length} member(s) dialled${dialled < uniqueNumbers.length ? ` — ${uniqueNumbers.length - dialled} not dialled (capacity ${voip.maxConcurrentCalls}; raise CALL_LIMIT / config.voip.maxConcurrentCalls to dial more)` : ''}`);
            return new GroupCallHandle(groupJid, results, log);
        },

        // Answer an incoming one-to-one offer on silence, exactly as the
        // old adapter did: the caller is answered immediately and
        // playIncoming() swaps real media in once it has been prepared.
        // SYNCHRONOUS by design (index.js calls it without await):
        // returns a PendingCall that forwards the real VoipCall once the
        // async accept resolves. Dnuz's accept with no media plays
        // 'silence', so the caller hears nothing until playIncoming().
        acceptIncoming({ id, from, isVideo = false, noAutoEnd = false } = {}) {
            if (!id) throw new Error('Incoming call has no call id.');
            if (adapter.activeCount() >= voip.maxConcurrentCalls) {
                throw new Error('Another call is already active.');
            }
            const pending = new PendingCall(id, from, (async () => {
                // Batch 27: the offer may have been born acceptBlocked (the
                // slot was full when it arrived) or the slot may be stuck
                // on a stale manager session. Free stale slots first, then
                // wait briefly for the unblock — if the offer is still not
                // acceptable, throw the honest error: the PendingCall emits
                // 'error' + 'ended', and the caller must not convert or
                // play media for a dead call.
                await reconcileCallSlots(voip, new Set([...live].map((c) => c.callId)), { firstSeen: offerSeenAt, log });
                // Batch 53: findRingingCall reads the coordinator on the
                // JS engine and voip.incoming on the WASM engine (no
                // coordinator there) — a coordinator-only lookup threw
                // "Unknown call" for every WASM accept.
                const info = findRingingCall(voip, id);
                if (!info) throw new Error(`Unknown call ${id}.`);
                if (!info.canAccept && !(await waitForCanAccept(voip, id, 3000))) {
                    throw new Error(`Call ${id} cannot be accepted right now.`);
                }
                // Batch 15: autoDowngrade:false — same reason as call():
                // the peer's camera going off must never stop our video.
                // (This accept plays 'silence', so the library's video
                // downgrade cannot fire on its playlist item today; the
                // option is passed anyway so no future media swap can be
                // downgraded either.)
                const call = await voip.accept(id, undefined, undefined, { autoDowngrade: false });
                const meta = { startedAt: Date.now(), isVideo: !!isVideo, direction: 'incoming', peerJid: from || call.target || null, safetyTimer: null };
                callMeta.set(call.callId, meta);
                // Batch 32: incoming media plays once by construction
                // (accept plays 'silence'; playIncoming swaps media in via
                // loadAudio/loadVideo, with no loop option), so the
                // audio_finished listener's isLooping stays at its default
                // (false) here — only noAutoEnd is threaded (the screener
                // plays several prompts on one call and must not be cut).
                track(augmentCall(call, from, log, onCallEnded, { noAutoEnd }));
                armSafetyTimer(call, meta);
                maybeAutoRecord(call, meta);
                log(`incoming call accepted (silence): ${id} from ${from || '?'}${isVideo ? ' [video]' : ''}`);
                return call;
            })(), log);
            return pending;
        },

        // Async incoming-answer convenience: same as acceptIncoming() but
        // resolves to the real VoipCall once the accept completes (or to the
        // ended PendingCall if the accept failed — check `._ended`). A
        // never-settling accept is ended (hangup) after timeoutMs instead
        // of hanging the caller forever (batch 27).
        async acceptIncomingAsync(opts = {}, timeoutMs = 15000) {
            const pending = adapter.acceptIncoming(opts);
            const outcome = await awaitPendingAccept(pending, timeoutMs);
            if (outcome.ok) return outcome.call;
            if (!pending._ended) { try { await pending.hangup(); } catch {} }
            return pending;
        },

        // Answer a ringing offer WITH media (the .accept plugin path).
        // `media` overrides the configured default (videoUrl/audioUrl);
        // silence when neither is set.
        async acceptOffer(callId, media) {
            const offer = callId
                ? adapter.incoming.find((o) => o.callId === callId || o.callId.startsWith(callId))
                : adapter.incoming[adapter.incoming.length - 1];
            if (!offer) throw new Error(`No ringing call${callId ? ` with ID "${callId}"` : ''}.`);
            // Batch 27: same stale-slot reconcile + canAccept check as
            // acceptIncoming — the manual path must fail honestly too.
            await reconcileCallSlots(voip, new Set([...live].map((c) => c.callId)), { firstSeen: offerSeenAt, log });
            // Batch 53: same findRingingCall as acceptIncoming (see there).
            const offerInfo = findRingingCall(voip, offer.callId);
            if (!offerInfo) throw new Error(`No ringing call with ID "${offer.callId}".`);
            if (!offerInfo.canAccept && !(await waitForCanAccept(voip, offer.callId, 3000))) {
                throw new Error(`Call ${offer.callId} cannot be accepted right now.`);
            }
            const chosenMedia = media
                || (offer.isVideo ? settings.videoUrl : settings.audioUrl)
                || 'silence';
            // Batch 32: snapshot the loop flag at creation (see adapter.call).
            const looping = settings.loopMedia;
            const call = await voip.accept(offer.callId, chosenMedia, settings.resolution, {
                loop: settings.loopMedia,
                autoDowngrade: false,
            });
            const meta = { startedAt: Date.now(), isVideo: offer.isVideo, direction: 'incoming', peerJid: offer.jid, safetyTimer: null };
            callMeta.set(call.callId, meta);
            track(augmentCall(call, offer.jid, log, onCallEnded, { isLooping: () => looping }));
            armSafetyTimer(call, meta);
            maybeAutoRecord(call, meta);
            recordHistory({ callId: call.callId, direction: 'incoming', peerJid: offer.jid, isVideo: offer.isVideo, status: 'answered', durationSec: 0, endReason: 'manual-accept' });
            log(`offer accepted with media: ${offer.callId} from ${offer.jid}${offer.isVideo ? ' [video]' : ''}`);
            return call;
        },

        // Reject a ringing offer (the .reject plugin path).
        async rejectOffer(callId) {
            const offer = callId
                ? adapter.incoming.find((o) => o.callId === callId || o.callId.startsWith(callId))
                : adapter.incoming[adapter.incoming.length - 1];
            if (!offer) throw new Error('No ringing call found.');
            await voip.reject(offer.callId);
            recordHistory({ callId: offer.callId, direction: 'incoming', peerJid: offer.jid, isVideo: offer.isVideo, status: 'rejected', durationSec: 0, endReason: 'manual' });
            return true;
        },

        // Swap real media into an already-answered incoming call (the
        // old playIncoming() contract). Uses the Dnuz coordinator's media
        // loaders directly: for video, loadVideo + loadAudio + start the
        // video mid-call; for audio, loadAudio only. `file` may be a
        // single local path/URL or an array (only the FIRST item is
        // loaded — the screener plays prompts one at a time). Returns
        // false when the call already ended or the coordinator is
        // unavailable.
        async playIncoming(call, file, isVideo = false) {
            if (!call || call._ended) return false;
            const first = Array.isArray(file) ? file[0] : file;
            if (!first) return false;
            // If this is a PendingCall whose accept has not resolved yet,
            // wait briefly for it (media prep usually takes longer than
            // the accept anyway). If the accept failed, _ended is true.
            if (call._ready && !call._real) {
                await Promise.race([
                    call._ready,
                    new Promise(r => setTimeout(r, 5000)),
                ]);
                if (call._ended) return false;
            }
            const real = call._real || call;
            if (!real || real._ended) return false;
            const callId = real.callId || real.id;
            if (!callId) return false;
            // Batch 53: WASM engine (0.2.4 default) has no coordinator —
            // the Voip object itself carries the media loaders. Load the
            // file through them, then enable the video track. The old
            // code returned false here, so incoming calls got silence
            // only on the WASM engine.
            if (!voip.coordinator) {
                let local;
                try {
                    local = await resolveMediaFile(first, isVideo ? 'video' : 'audio');
                } catch (e) {
                    log(`playIncoming: media resolve failed (${callId}):`, e?.message || e);
                    return false;
                }
                try {
                    if (isVideo) {
                        await voip.loadVideo(callId, local);
                        await voip.loadAudio(callId, local);
                        await voip.setVideoEnabled(callId, true);
                    } else {
                        await voip.loadAudio(callId, local);
                    }
                    log(`incoming call media playing: ${callId} (${isVideo ? 'video' : 'audio'}) [wasm]`);
                    return true;
                } catch (e) {
                    log(`playIncoming failed (${callId}):`, e?.message || e);
                    return false;
                }
            }
            const coordinator = voip.coordinator;
            let local;
            try {
                local = await resolveMediaFile(first, isVideo ? 'video' : 'audio');
            } catch (e) {
                log(`playIncoming: media resolve failed (${callId}):`, e?.message || e);
                return false;
            }
            try {
                if (isVideo) {
                    await coordinator.loadVideo(callId, local);
                    await coordinator.loadAudio(callId, local);
                    await coordinator.startVideoMidCall(callId);
                } else {
                    await coordinator.loadAudio(callId, local);
                }
                log(`incoming call media playing: ${callId} (${isVideo ? 'video' : 'audio'})`);
                return true;
            } catch (e) {
                log(`playIncoming failed (${callId}):`, e?.message || e);
                return false;
            }
        },

        // Load/swap audio into a live call (.play-audio plugin path).
        async playAudio(callId, source) {
            const call = findLiveCall(callId);
            if (!call || call._ended) return false;
            const local = await resolveMediaFile(source, 'audio');
            await voip.loadAudio(call.callId, local);
            return true;
        },

        // Load/swap video into a live call (.play-video plugin path).
        async playVideo(callId, source) {
            const call = findLiveCall(callId);
            if (!call || call._ended) return false;
            const local = await resolveMediaFile(source, 'video');
            await voip.loadVideo(call.callId, local);
            await voip.loadAudio(call.callId, local);
            // Batch 53: WASM engine has no coordinator — enable the
            // video track through the Voip object (startVideo on the
            // WasmVoipCall). JS engine keeps startVideoMidCall. The old
            // code called voip.coordinator.startVideoMidCall with no
            // guard, so it THREW on the WASM engine.
            if (voip.coordinator) await voip.coordinator.startVideoMidCall(call.callId);
            else await voip.setVideoEnabled(call.callId, true);
            return true;
        },

        // Preload + verify a default media URL (.set-audio/.set-video).
        async preloadMedia(source, kind) {
            const local = await resolveMediaFile(source, kind);
            return local;
        },

        // Register a locally-held media buffer under a URL (.link upload).
        // Batch 11: .link already holds the exact bytes it just uploaded to
        // file.dnuz.top; persisting them here (same filename scheme as
        // resolveMediaFile, same fileCache key) means preloadMedia and
        // dial-time playback find the file locally and never re-download
        // it — so a bot-minted URL works even when the host 403s the
        // runner's download. The file genuinely exists locally (the same
        // bytes that were uploaded); nothing is faked. Best-effort: returns
        // the local path, or null when the buffer/kind is unusable.
        registerCachedMedia(source, buffer, kind) {
            try {
                if (!isUrl(source) || !buffer?.length) return null;
                if (kind !== 'audio' && kind !== 'video') return null;
                fs.mkdirSync(TMP_DIR, { recursive: true });
                const ext = path.extname(new URL(source).pathname) || (kind === 'video' ? '.mp4' : '.audio');
                const hash = Buffer.from(source).toString('hex').slice(-16);
                const file = path.resolve(TMP_DIR, `voip_media_${hash}${ext}`);
                fs.writeFileSync(file, buffer);
                cacheMediaFile(source, file);
                return file;
            } catch {
                return null;
            }
        },

        async hangup(callId) {
            if (!callId) {
                await Promise.allSettled([...live].map((call) => { try { return call.hangup?.(); } catch { return null; } }));
                return true;
            }
            const call = [...live].find((c) => c.callId === callId || c.id === callId);
            if (call) {
                await call.hangup();
                return true;
            }
            // Ringing incoming offer the adapter never tracked as live.
            try {
                await voip.hangup(callId);
                return true;
            } catch {
                return false;
            }
        },

        async reject(callId, from) {
            // Dnuz sockets expose sock.rejectCall(callId, callFrom).
            // Fall back to the Voip coordinator reject.
            if (typeof sock.rejectCall === 'function' && callId && from) {
                try {
                    await sock.rejectCall(callId, from);
                    recordHistory({ callId, direction: 'incoming', peerJid: from, isVideo: false, status: 'rejected', durationSec: 0, endReason: 'manual' });
                    return true;
                } catch (e) {
                    log(`sock.rejectCall failed (${callId}):`, e?.message || e);
                }
            }
            if (callId) {
                try {
                    await voip.rejectCall(callId);
                    recordHistory({ callId, direction: 'incoming', peerJid: from || null, isVideo: false, status: 'rejected', durationSec: 0, endReason: 'manual' });
                    return true;
                } catch (e) {
                    log(`voip.rejectCall failed (${callId}):`, e?.message || e);
                }
            }
            return adapter.hangup(callId);
        },

        // Mute the bot's mic on a live call.
        async mute(callId, value = true) {
            const call = findLiveCall(callId);
            if (!call || call._ended) return false;
            try {
                await call.mute(value);
                return true;
            } catch (e) {
                log(`mute failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        // Silence media playback (mute mic + stop the video track;
        // un-silencing resumes both). Returns the new silenced state.
        async silent(callId, value) {
            const call = findLiveCall(callId);
            if (!call || call._ended) return false;
            try {
                return await call.silent(value);
            } catch (e) {
                log(`silent failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        // Re-assert video on a live call (asks the peer; the peer must accept).
        // Batch 20: the old code returned true immediately when the call was
        // dialled as video (callMeta.isVideo) — so `.upgrade-video` was a
        // NO-OP (reporting success) on exactly the calls that need it:
        // outgoing .videocalls where the peer hears audio but sees no video.
        // The library's startVideoMidCall re-sends the UpgradeRequestV2
        // stanza (dec=H264) and re-enables the video engine (streams are
        // re-created if a peer reject nulled them), so re-asserting is
        // always safe to attempt, on audio and video calls alike.
        async upgradeToVideo(callId) {
            const call = findLiveCall(callId);
            if (!call || call._ended) return false;
            try {
                if (typeof call.upgradeToVideo === 'function') {
                    await call.upgradeToVideo();
                } else if (voip.coordinator) {
                    await voip.coordinator.startVideoMidCall(call.callId);
                } else {
                    return false;
                }
                const meta = callMeta.get(call.callId);
                if (meta) meta.isVideo = true;
                // Batch 22: a manual re-assert supersedes any pending auto
                // re-assert — mark the call done and cancel its timer so
                // the auto path never fires a second upgrade right after.
                call._autoVideoReassertDone = true;
                if (call._autoVideoReassertTimer) { clearTimeout(call._autoVideoReassertTimer); call._autoVideoReassertTimer = null; }
                logDiag(`[VOIP-VIDEO] call ${call.callId || ''}: video upgrade re-asserted (UpgradeRequestV2 re-sent, engine re-enabled)`);
                return true;
            } catch (e) {
                log(`upgradeToVideo failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        // Send an emoji reaction on a live call.
        async react(callId, emoji = '👍') {
            const call = findLiveCall(callId);
            if (!call || call._ended) return false;
            try {
                const res = call.react(emoji);
                return res !== false;
            } catch (e) {
                log(`react failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        async raiseHand(callId, value = true) {
            const call = findLiveCall(callId);
            if (!call || call._ended) return false;
            try {
                await call.raiseHand(value);
                return true;
            } catch (e) {
                log(`raiseHand failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        async shareScreen(callId, value = true) {
            const call = findLiveCall(callId);
            if (!call || call._ended) return false;
            try {
                await call.shareScreen(value);
                return true;
            } catch (e) {
                log(`shareScreen failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        // --- recording ---------------------------------------------------
        startRecording(callId, opts = {}) {
            const call = findLiveCall(callId);
            if (!call || call._ended) throw new Error('No active call to record.');
            const meta = callMeta.get(call.callId) || {};
            const targetJid = opts.targetJid || getRecordingTargetJid(meta.peerJid || call.target);
            const rec = startRecording(call, {
                isVideo: opts.isVideo ?? !!meta.isVideo,
                direction: opts.direction || meta.direction || 'outgoing',
                peerJid: opts.peerJid || meta.peerJid || call.target,
                targetJid,
                sock,
                dir: opts.dir || RECORDINGS_DIR,
                ffmpegPath: ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg',
                footer: opts.footer || '',
                // Batch 9: autoStop:false — see maybeAutoRecord.
                autoStop: false,
            });
            recordingMeta.set(call.callId, {
                startedAt: meta.startedAt || Date.now(),
                peerJid: opts.peerJid || meta.peerJid || call.target,
                direction: opts.direction || meta.direction || 'outgoing',
                isVideo: opts.isVideo ?? !!meta.isVideo,
                targetJid,
            });
            return rec;
        },

        stopRecording(callId) {
            return stopRecording(callId);
        },

        async stopAndSendRecording(callId, opts = {}) {
            // Batch 9: the library's stopAndSendRecording builds the card
            // itself (raw peer number, no time). Finalise with the
            // library's stopRecording (ffmpeg/mux unchanged) but send with
            // the adapter's own caption: resolved peer + call start time
            // (Asia/Colombo). The returned result carries peerLabel +
            // startedAt so .stoprec can report the same facts.
            const meta = recordingMeta.get(callId);
            recordingMeta.delete(callId);
            // Batch 25: capture the recorder's own byte counters BEFORE
            // stopRecording finalises — the library's result carries only
            // the final file size, not what the recorder actually wrote.
            // [VOIP-REC] + [VOIP-RX] together separate the three layers:
            // RX frames 0 + recorder bytes 0 = nothing arrived (relay /
            // transport); RX frames > 0 + recorder bytes 0 = frames
            // arrived but were dropped before the file; recorder bytes
            // > 0 + tiny file = the peer sent near-empty media (black /
            // silent) or the mux failed.
            // Batch 32: capture the RX frame counts the same way —
            // augmentCall mirrors them onto the call object, and rec.call
            // is the VoipCall the recorder was started on.
            const rec = getRecording(callId);
            const recAudioBytes = rec?.audioBytes || 0;
            const recVideoBytes = rec?.videoBytes || 0;
            const rxAudioFrames = Number(rec?.call?._rxAudioFrames) || 0;
            const rxVideoFrames = Number(rec?.call?._rxVideoFrames) || 0;
            const result = await stopRecording(callId);
            if (!result) {
                logDiag(`[VOIP-REC] call ${callId}: no recording was running (recorder audioBytes=${recAudioBytes} videoBytes=${recVideoBytes})`);
                return null;
            }
            // Batch 32: attach the discriminators to the result so the
            // unavailable card can say which layer failed (see
            // buildRecordingUnavailable) — the card is the only surface
            // the user sees, the run log is not.
            result.rxAudioFrames = rxAudioFrames;
            result.rxVideoFrames = rxVideoFrames;
            result.recAudioBytes = recAudioBytes;
            result.recVideoBytes = recVideoBytes;
            logDiag(`[VOIP-REC] call ${callId}: ${result.kind || '?'} ${result.direction || meta?.direction || '?'} duration=${result.durationSec || 0}s size=${result.sizeBytes || 0}B recorder audioBytes=${recAudioBytes} videoBytes=${recVideoBytes} rxAudioFrames=${rxAudioFrames} rxVideoFrames=${rxVideoFrames} file=${result.filePath ? 'yes' : 'no'}${result.errorReason ? ` reason=${result.errorReason}` : ''}`);
            const to = opts.targetJid || result.targetJid;
            if (!sock?.sendMessage || !to) return result;
            const startedAt = meta?.startedAt
                || (result.durationSec ? Date.now() - result.durationSec * 1000 : Date.now());
            const identity = await resolvePeerIdentity(sock, result.peerJid || meta?.peerJid || null);
            result.peerLabel = peerLabel(identity);
            result.startedAt = startedAt;
            const footer = opts.footer || '';
            if (!result.filePath) {
                const msg = buildRecordingUnavailable(result, identity, startedAt, footer);
                await sock.sendMessage(to, { text: msg }).catch(() => {});
                return result;
            }
            const caption = buildRecordingCaption(result, identity, startedAt, footer);
            try {
                if (result.kind === 'video') {
                    try {
                        await sock.sendMessage(to, {
                            video: { url: result.filePath },
                            mimetype: 'video/mp4',
                            caption,
                        });
                    } catch {
                        await sock.sendMessage(to, {
                            document: { url: result.filePath },
                            mimetype: 'video/mp4',
                            fileName: path.basename(result.filePath),
                            caption,
                        });
                    }
                } else {
                    await sock.sendMessage(to, {
                        audio: { url: result.filePath },
                        mimetype: 'audio/mpeg',
                        ptt: false,
                    });
                    await sock.sendMessage(to, { text: caption });
                }
            } finally {
                if (opts.keepFile === false) {
                    try { fs.unlinkSync(result.filePath); } catch {}
                }
            }
            return result;
        },

        isRecording(callId) {
            return isRecording(callId);
        },

        getActiveRecordingIds() {
            return getActiveRecordingIds();
        },

        listRecordings(dir = RECORDINGS_DIR, limit = 10) {
            return listRecordings(dir, limit);
        },

        // Batch 25: cache status for .call-media (README: "active media
        // URLs & cache status"). Each configured default reports whether
        // its file is already on disk (preloaded / dialled before) or
        // still needs a download at dial time.
        getMediaCacheStatus() {
            const entry = (kind, url) => {
                const file = url ? fileCache.get(url) : null;
                const cached = !!(file && fs.existsSync(file));
                let sizeBytes = 0;
                try { sizeBytes = cached ? fs.statSync(file).size : 0; } catch {}
                return { kind, url: url || '', cached, sizeBytes };
            };
            return [entry('audio', settings.audioUrl), entry('video', settings.videoUrl)];
        },

        // --- call links ----------------------------------------------------
        async createCallLink(media = 'audio') {
            if (typeof sock.createCallLink !== 'function') {
                throw new Error('This Baileys build has no createCallLink.');
            }
            const type = String(media).toLowerCase() === 'video' ? 'video' : 'audio';
            const token = await sock.createCallLink(type);
            return { token, media: type, url: `https://call.whatsapp.com/${type === 'video' ? 'video' : 'voice'}/${token}` };
        },

        // --- incoming-offer listening ---------------------------------------
        // index.js registers its handler here; the adapter's wrapper above
        // (blocklist + mode filter) runs first and only forwards allowed
        // offers. Returns an unsubscribe function.
        onIncoming(listener) {
            if (typeof listener !== 'function') return () => {};
            ensureIncomingSubscription();
            incomingListeners.add(listener);
            return () => { incomingListeners.delete(listener); };
        },

        on(event, listener) {
            // Batch 53: voip.on THROWS in WASM mode (no coordinator —
            // "Call listen() before subscribing to voip events"). The
            // one event the adapter's callers need is 'call_incoming':
            // route it to voip.onIncoming (works on both engines).
            // Anything else with no coordinator gets a clear error
            // instead of a crash from inside the library. Note: this
            // subscribes to the library's RAW incoming events, bypassing
            // the adapter's blocklist/mode filter wrapper (use
            // adapter.onIncoming for filtered offers) — no caller in the
            // tree uses adapter.on today.
            if (event === 'call_incoming') return voip.onIncoming(listener);
            if (!voip.coordinator) throw new Error(`VoIP event '${event}' is not available on the WASM engine (no coordinator); use adapter.onIncoming for incoming calls.`);
            return voip.on(event, listener);
        },

        off(event, listener) {
            // voip.off is safe with no coordinator (it returns early);
            // 'call_incoming' has no voip.on subscription to remove.
            if (event === 'call_incoming') return () => {};
            return voip.off(event, listener);
        },

        // Inbound audio for a live call: a Readable of PCM s16le mono
        // 16 kHz (the screener's recorder source), fed by the call's
        // 'inbound_audio' events. Dnuz emits Float32Array chunks — they
        // are converted to s16le with the library's own float32ToPcm16;
        // s16le Buffers pass through unchanged. `call` may be a
        // PendingCall (its _real is used once the accept resolves).
        inboundStream(call, jid) {
            const real = call?._real || call;
            if (!real || typeof real.on !== 'function') return null;
            const stream = new Readable({ read() {} });
            const onAudio = (pcm) => {
                if (call._ended || real._ended) return;
                if (!pcm || !pcm.length) return;
                try {
                    let buf;
                    if (Buffer.isBuffer(pcm)) buf = pcm;
                    else if (pcm instanceof Int16Array) buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
                    else buf = float32ToPcm16(pcm);
                    if (buf?.length) stream.push(buf);
                } catch {}
            };
            const onEnded = () => {
                try { real.off?.('inbound_audio', onAudio); } catch {}
                stream.push(null);
            };
            const onError = (error) => {
                try { real.off?.('inbound_audio', onAudio); } catch {}
                stream.destroy(error instanceof Error ? error : new Error(String(error)));
            };
            real.on('inbound_audio', onAudio);
            real.once('ended', onEnded);
            real.once('error', onError);
            stream.once('close', () => {
                try { real.off?.('inbound_audio', onAudio); } catch {}
                try { real.off?.('ended', onEnded); } catch {}
                try { real.off?.('error', onError); } catch {}
            });
            return stream;
        },

        // Reconnect cleanup: hang up every live call, then discard the
        // adapter. The adapter MUST be discarded after this — a reconnect
        // creates a new socket, and each socket gets its own Voip.
        async end() {
            for (const meta of callMeta.values()) {
                if (meta?.safetyTimer) clearTimeout(meta.safetyTimer);
            }
            callMeta.clear();
            historyRing.length = 0;
            incomingListeners.clear();
            offerSeenAt.clear();
            try { await voip.end(); } catch {}
            try { controller.stop(); } catch {}
            live.clear();
            if (CURRENT_ADAPTER === adapter) CURRENT_ADAPTER = null;
        },
    };

    CURRENT_ADAPTER = adapter;
    return adapter;
}

export { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES };
