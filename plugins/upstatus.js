// Zero MD — WhatsApp Status uploader
// Reply to an image/video with: .upstatus Your title here
//
// Method (§6, batch 13, Dec 21 — upstream #2794 / PR #2841):
//   sock.sendStatus({ image|video, caption,
//     contextInfo: { featureEligibilities: { canBeReshared: true } } },
//     { statusJidList: lidList,
//       additionalAttributes: { addressing_mode: 'lid' } })
// The audience is resolved PN→LID first (lib/status-resolve.js,
// PR #2841's resolveStatusJidList — unmapped PNs throw, never mixed),
// then a USync pre-flight aborts on zero devices instead of sending a
// doomed stanza. sendStatus forwards into sendMessage('status@broadcast',
// ...) with broadcast:true. 479 has NO verified Baileys fix on LID
// accounts — the §6 method is the best-supported attempt, not a proven
// fix (its core was tried on upstream rc14 and still 479'd). If the
// owner-only LID retry also 479s, the Baileys-side method is exhausted.
// ONE send for the whole audience. statusJidList is the delivery list:
// WhatsApp accepts the stanza but shows it to nobody if the list is
// wrong/empty, so the list must be real contacts + the owner numbers
// (always included, so the tester can see it) + the bot's own LID.
// Video statuses are max 90 seconds (WhatsApp Help Center, Nov 2026);
// longer videos are split into 90s parts. WhatsApp re-encodes status
// media server-side — there is no HD/original-quality status.
//
// Verification: relayMessage only writes the stanza to the socket
// (sendNode is fire-and-forget), so a resolved sendMessage proves
// NOTHING. After every send this plugin waits for the server <ack>
// for the message id (sock.waitForMessage, same mechanism query()
// uses). Only a clean ack counts as success — then a ✅ react and
// nothing else. No ack / ack with an error = ❌ react + short error.
// There is deliberately NO success message.
//
// 400 ROOT CAUSE (Dec 2026, live): WhatsApp nacks a status stanza
// with <ack error="400"/> when the sender-key identity's addressing
// domain disagrees with the audience's domain (Baileys #2794/#2841;
// same failure documented in Amarula + the queen-senaya fork, which
// fixes it by aligning the addressing mode with statusJidList).
// Dnuz 0.2.3 src/socket/messages-send.js:629 (and :670) defaults
// the mode to 'lid' when nothing sets addressing_mode (no group
// metadata exists for status) — so the sender key is distributed
// under meLid while the whole audience/devices are PN. The Dec 14 fix
// forced PN addressing ({ addressing_mode: 'pn' } + PN audience) and
// cured the 400 — but on a LID-migrated account the PN audience's
// USync device lists come back empty, the fan-out collapses to zero
// participants, and the server rejects the stanza with 479 instead.
// The §6 method below (batch 13) flips both halves together — all-LID
// audience + addressing_mode 'lid' — so the mode always matches the
// audience's identity type. A non-LID account keeps the old PN path
// (resolveStatusAudience returns mode 'pn' when there is no meLid).
import { downloadContentFromMessage } from '@dnuzi/baileys';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { buildOwnerOnlyLidAudience, preflightStatusDevices, resolveStatusAudience } from '../lib/status-resolve.js';
// WhatsApp status video: re-encode to WhatsApp-safe H.264/AAC (max
// 1080x1920, CRF 18) with a real thumbnail + dimensions. Raw document
// videos (HEVC/TikTok exports) render black on the sender's own status.
// Longer than 90s splits into 90s parts posted in order.
const STATUS_VIDEO_MAX_SECONDS = 90;
const STATUS_ACK_TIMEOUT_MS = 25000;

async function prepareVideo(buffer, secondsHint) {
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg unavailable for status video.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-status-'));
  const input = path.join(dir, 'input.media');
  await fs.writeFile(input, buffer);
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err = (err + d.toString()).slice(-4000); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, err }));
  });
  // The probe stderr is already captured — reuse it: does the input actually
  // have an audio stream? A silent video must encode video-only (the old
  // code always passed -c:a/-ar, so the auto-inserted audio resampler graph
  // could fail with "Error reinitializing filters!" (EINVAL -22) on inputs
  // whose audio stream is odd (WhatsApp re-encodes with edit-list/priming
  // discontinuities; the first frame after the fast seek can poison the
  // graph). Live failure Dec 21 ~11:35.
  const hasAudioStream = (probeErr) => probeErr.split('\n')
    .some((l) => /Stream #\d+:\d+/.test(l) && /: Audio:/.test(l));
  const isFilterError = (err) => /reinitializing filters|Error while filtering|Invalid argument|filter graph/i.test(err);
  const VF = "scale='min(1080,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2";
  try {
    const probe = await run(['-i', input]);
    const durMatch = probe.err.match(/Duration: (\d+):(\d+):([\d.]+)/);
    const seconds = durMatch
      ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
      : Number(secondsHint || 0) || STATUS_VIDEO_MAX_SECONDS;
    const hasAudio = hasAudioStream(probe.err);
    // One part, with a retry ladder. Attempt 1 is the old path but with an
    // explicit resampler (-af aresample=44100:async=1) instead of the bare
    // -ar flag, so the audio graph is configured deterministically.
    // Attempt 2 (filter error only): accurate seek (-ss after -i) so the
    // first audio frame cannot poison the graph. Attempt 3 (filter error
    // only): drop the audio leg entirely — a silent status video is valid.
    const encodePart = async (output, start, i) => {
      const videoArgs = ['-vf', VF, '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p'];
      const audioArgs = hasAudio ? ['-af', 'aresample=44100:async=1', '-c:a', 'aac', '-b:a', '160k'] : ['-an'];
      const tail = ['-movflags', '+faststart', output];
      let enc = await run(['-y', '-v', 'error', '-ss', String(start), '-i', input, '-t', String(STATUS_VIDEO_MAX_SECONDS),
        ...videoArgs, ...audioArgs, ...tail]);
      if (enc.code === 0) return enc;
      if (hasAudio && isFilterError(enc.err)) {
        console.warn(`[UPSTATUS] part ${i}: audio filter failed, retrying with accurate seek`);
        enc = await run(['-y', '-v', 'error', '-i', input, '-ss', String(start), '-t', String(STATUS_VIDEO_MAX_SECONDS),
          ...videoArgs, ...audioArgs, ...tail]);
        if (enc.code === 0) return enc;
        console.warn(`[UPSTATUS] part ${i}: audio filter still failing, retrying video-only`);
        enc = await run(['-y', '-v', 'error', '-ss', String(start), '-i', input, '-t', String(STATUS_VIDEO_MAX_SECONDS),
          ...videoArgs, '-an', ...tail]);
        if (enc.code === 0) return enc;
      }
      return enc;
    };
    const parts = [];
    for (let start = 0, i = 1; start < seconds; start += STATUS_VIDEO_MAX_SECONDS, i++) {
      const output = path.join(dir, 'part' + i + '.mp4');
      const thumbPath = path.join(dir, 'thumb' + i + '.jpg');
      const partSeconds = Math.min(STATUS_VIDEO_MAX_SECONDS, seconds - start);
      const enc = await encodePart(output, start, i);
      if (enc.code !== 0) throw new Error('Status video encode failed: ' + enc.err.slice(-200));
      await run(['-y', '-v', 'error', '-ss', String(start + Math.min(1, partSeconds / 2)), '-i', input,
        '-frames:v', '1', '-vf', 'scale=270:-2', '-q:v', '5', thumbPath]);
      const info = await run(['-i', output]);
      const dim = info.err.match(/Video:.*? (\d{2,5})x(\d{2,5})/);
      parts.push({
        buffer: await fs.readFile(output),
        jpegThumbnail: await fs.readFile(thumbPath).catch(() => undefined),
        width: dim ? Number(dim[1]) : undefined,
        height: dim ? Number(dim[2]) : undefined,
        seconds: Math.round(partSeconds),
      });
    }
    return parts;
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
function unwrap(message) {
  let current = message || {};
  for (let i = 0; i < 10; i++) {
    const next = current.ephemeralMessage?.message || current.viewOnceMessageV2?.message || current.viewOnceMessage?.message || current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}
function getContext(message) {
  const inner = unwrap(message);
  for (const type of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage', 'audioMessage']) {
    const context = inner?.[type]?.contextInfo;
    if (context?.quotedMessage) return context;
  }
  return null;
}
function getMedia(message) {
  const inner = unwrap(message);
  if (inner.imageMessage) return { type: 'image', node: inner.imageMessage };
  if (inner.videoMessage) return { type: 'video', node: inner.videoMessage };
  if (inner.documentMessage) {
    const node = inner.documentMessage;
    const mime = String(node.mimetype || '').toLowerCase();
    // Documents use WhatsApp's document media key/type even when their MIME is image/* or video/*.
    if (mime.startsWith('image/')) return { type: 'image', downloadType: 'document', node };
    if (mime.startsWith('video/')) return { type: 'video', downloadType: 'document', node };
    return { type: 'document', node };
  }
  return null;
}
async function download(node, type) {
  if (!node?.url && !node?.directPath) throw new Error('Media download path not found.');
  const stream = await downloadContentFromMessage(node, type);
  const chunks = []; let total = 0;
  for await (const part of stream) {
    total += part.length;
    if (total > MAX_MEDIA_BYTES) throw new Error('The media file exceeds the 100 MB limit.');
    chunks.push(Buffer.from(part));
  }
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new Error('The media file is empty.');
  return buffer;
}
const normalizePn = (jid) => {
  const value = String(jid || '').trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return value + '@s.whatsapp.net';
  if (!value.endsWith('@s.whatsapp.net')) return null;
  return value.split(':')[0].split('@')[0] + '@s.whatsapp.net';
};
// statusJidList IS the delivery list: omitted/empty = invisible. Build it
// from every PN we can prove — synced contacts, group participants, the
// owner numbers (always, so the tester can see the status), and our own
// JID (so it appears in My Status). The account's real Status privacy
// list is applied on top: whitelist = only those people, blacklist =
// everyone except those. The count is never printed anywhere — it is
// not a guarantee of who can see it (WhatsApp also enforces the
// account's privacy setting server-side).
async function getViewers(sock, owners) {
  const own = normalizePn(sock.user?.id || sock.user?.phoneNumber);
  const jids = new Set(own ? [own] : []);
  for (const owner of owners || []) {
    const pn = normalizePn(owner);
    if (pn) jids.add(pn);
  }
  const source = sock.contacts || sock.store?.contacts || {};
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  for (const [jid, contact] of entries) {
    for (const candidate of [contact?.phoneNumber, contact?.id, contact?.jid, jid]) {
      const pn = normalizePn(candidate);
      if (pn) jids.add(pn);
    }
  }
  try {
    const groups = await sock.groupFetchAllParticipating();
    for (const group of Object.values(groups || {})) {
      for (const participant of group?.participants || []) {
        const pn = normalizePn(participant.phoneNumber || participant.id);
        if (pn) jids.add(pn);
      }
    }
  } catch (error) {
    console.warn('[UPSTATUS] Group participant harvest failed:', error?.message || error);
  }
  try {
    const result = await sock.query({
      tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'status' },
      content: [{ tag: 'privacy', attrs: {} }]
    });
    const findList = (node) => {
      if (!node || typeof node !== 'object') return null;
      if (node.tag === 'list') return node;
      for (const child of node.content || []) { const found = findList(child); if (found) return found; }
      return null;
    };
    const list = findList(result);
    const type = list?.attrs?.type;
    const listed = new Set((list?.content || []).map(u => normalizePn(u.attrs?.jid)).filter(Boolean));
    if (type === 'whitelist' && listed.size) {
      for (const jid of [...jids]) if (jid !== own && !listed.has(jid)) jids.delete(jid);
      for (const jid of listed) jids.add(jid);
    } else if (type === 'blacklist') {
      for (const jid of listed) if (jid !== own) jids.delete(jid);
    }
    console.log('[UPSTATUS] Status privacy:', type || 'contacts', '| audience:', jids.size);
  } catch (error) {
    console.warn('[UPSTATUS] Status privacy query failed, using harvested audience:', error?.message || error);
  }
  return [...jids];
}
// Wait for the server <ack> for a sent message stanza. sendMessage only
// proves the stanza was written to the socket — the ack is the only
// bot-side proof WhatsApp accepted the status. An ack carrying an error
// attribute, or no ack within the timeout, means it was NOT posted.
async function waitForServerAck(sock, messageId) {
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
// Send one status part to the resolved audience. Module-level (and
// exported for tests) so the §6 send options are verifiable without
// driving the whole plugin. Dnuz sock.sendStatus(content, {
// statusJidList, ...options }) — the audience goes in
// options.statusJidList; sendStatus forwards the options (incl.
// additionalAttributes) into sendMessage('status@broadcast', ...) with
// broadcast:true. The addressing_mode MUST match the audience (§6):
// 'lid' for the all-LID list, 'pn' for the legacy PN list on a non-LID
// account. Every send is gated on the server ack — no ack, no success.
export async function sendStatusPart(sock, payload, audience, addressingMode) {
  try {
    const sent = await sock.sendStatus(
      { ...payload, contextInfo: { featureEligibilities: { canBeReshared: true } } },
      { statusJidList: audience, additionalAttributes: { addressing_mode: addressingMode } });
    const id = sent?.key?.id;
    if (!id) throw new Error('WhatsApp returned no message key for the status upload.');
    await waitForServerAck(sock, id);
    console.log('[UPSTATUS] Status part posted, server acked id:', id);
    return sent;
  } catch (error) {
    if (/EMFILE|ENFILE|too many open files/i.test(error?.message || '') && audience.length > 10) {
      const half = Math.ceil(audience.length / 2);
      console.warn('[UPSTATUS] EMFILE with audience', audience.length, '- retrying in halves');
      await sendStatusPart(sock, payload, audience.slice(0, half), addressingMode);
      await new Promise(r => setTimeout(r, 1500));
      return sendStatusPart(sock, payload, audience.slice(half), addressingMode);
    }
    throw error;
  }
}
function titleFrom(args) {
  return (Array.isArray(args) ? args.join(' ') : String(args || '')).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}
export default {
  name: 'upstatus', aliases: ['ups', 'statusup'],
  desc: 'Upload a replied photo/video to WhatsApp Status with a title',
  ownerOnly: true,
  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo, config } = ctx;
    // Self mode is fully silent for non-owners (the dispatcher also drops
    // these before the plugin runs); never reply here.
    if (!isOwner && !isSudo) return;
    const context = getContext(m?.message);
    const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
    if (!media) return reply('📤 *STATUS UPLOADER*\n\nReply to a photo/video and send the command with a title.\n\nExamples:\n.upstatus My New Photo\n.upstatus Night Vibes 🌙\n\nImage/video files sent as documents are also supported.');
    if (media.type === 'document') return reply('❌ This document is not an image/video. A PDF or other document cannot be uploaded as a photo/video status.');
    const title = titleFrom(args);
    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      const buffer = await download(media.node, media.downloadType || media.type);
      const mime = String(media.node.mimetype || (media.type === 'image' ? 'image/jpeg' : 'video/mp4'));
      const caption = title ? { caption: title } : {};
      const owners = config?.owners || [];
      const viewers = await getViewers(sock, owners);
      if (!viewers.length) {
        throw new Error('No Status audience found yet (no synced contacts or groups). Add the bot to a group or chat with contacts first, then try again.');
      }
      // Batch 13 (§6): resolve the PN audience to all-LID (unmapped PNs
      // throw — never a mixed list), then USync pre-flight: zero devices
      // aborts instead of sending a doomed stanza. This runs BEFORE the
      // encode so a doomed send fails fast.
      const { lidList, meLid, addressingMode } = await resolveStatusAudience(sock, viewers);
      const preflightDevices = await preflightStatusDevices(sock, lidList);
      console.log(`[UPSTATUS] §6 audience: ${lidList.length} LID viewers, addressing_mode '${addressingMode}', USync devices: ${preflightDevices ? preflightDevices.length : 'unknown (pre-flight errored, ack will decide)'}`);
      const seconds = Number(media.node.seconds || 0);
      const parts = media.type === 'video'
        ? await prepareVideo(buffer, seconds)
        : [{ buffer }];
      // ONE send for the whole audience per part (the old code sent one
      // status per 120-person chunk, i.e. duplicate statuses). Only an
      // EMFILE/ENFILE error splits the audience in halves, and every
      // send is gated on the server ack — no ack, no success.
      // 479 (SMAX_INVALID) RETRY (§6): on a 479, retry the SAME part
      // with the all-LID owner-only audience (own LID + owner LIDs): if
      // that acks, the status IS posted (visible to the owner + in My
      // Status) and the full audience was the problem. If it also 479s,
      // the Baileys-side method is exhausted — no fake success.
      const minimalViewers = await buildOwnerOnlyLidAudience(sock, owners, meLid).catch((e) => {
        console.log('[UPSTATUS] Owner-only LID audience unresolvable, retry disabled:', e?.message || e);
        return null;
      });
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const partPayload = media.type === 'image'
          ? { image: part.buffer, mimetype: mime, ...caption }
          : { video: part.buffer, mimetype: 'video/mp4', gifPlayback: false,
              jpegThumbnail: part.jpegThumbnail, width: part.width, height: part.height, seconds: part.seconds,
              ...(parts.length > 1 ? { caption: (title ? title + ' ' : '') + '(' + (i + 1) + '/' + parts.length + ')' } : caption) };
        try {
          await sendStatusPart(sock, partPayload, lidList, addressingMode);
        } catch (error) {
          if (error?.ackError === '479' && minimalViewers && lidList.length > minimalViewers.length) {
            console.log('[UPSTATUS] Full audience rejected (479), retrying owner-only:', minimalViewers.length, 'viewers');
            try {
              await preflightStatusDevices(sock, minimalViewers);
              await sendStatusPart(sock, partPayload, minimalViewers, addressingMode);
              console.log('[UPSTATUS] Owner-only retry acked — status posted to owner + self only; the full audience contains a stale device.');
            } catch (retryError) {
              if (retryError?.ackError === '479' || /zero devices/i.test(retryError?.message || '')) {
                throw new Error('WhatsApp rejected the status upload (server error 479 — stanza validation; the §6 all-LID method + owner-only retry also failed, so no Baileys-side fix is left — post from the phone app).');
              }
              throw retryError;
            }
          } else {
            throw error;
          }
        }
      }
      // Success = ✅ react only. Never a success message, never an
      // audience count, never a quality claim.
      await sendCompleteReaction(sock, jid, m.key);
      return;
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
    }
  }
};

// Named exports for testing only — the loader reads .default.
// (sendStatusPart is exported by its own declaration above.)
export { prepareVideo };
