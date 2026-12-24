// Zero MD — WhatsApp Status uploader
// Reply to an image/video with: .upstatus Your title here
//
// Method (batch 31, Dec 24 — FULL REWRITE of the old §6 path, batch 13):
//   The old lib/status-resolve.js is DELETED. The send path now lives in
//   the shared lib/status-send.js (also used by .ssong).
//   Deep research verdict (Dec 24 2026): NO verified Baileys code path
//   posts a status from a LID-migrated account — #2794 stale-closed,
//   PR #2841 closed unmerged, upstream 7.3.0 has no status fix and no
//   sendStatus, @dnuzi 0.2.3 has no status fix. This is the cleanest
//   best-supported attempt + honest error reporting + decisive
//   instrumentation — NOT a guaranteed fix. Expected to possibly still
//   479 on this LID account; the live test decides. If it 479s, the
//   remaining option is the whatsmeow transport.
//   The ONE axis §6 never tried: an all-LID audience (PR #2841's
//   PN→LID resolution, unmapped PNs throw) with NO addressing_mode
//   attribute on the stanza. §6 forced the 'lid' value; #2794 trial 3
//   (all-LID + forced 'lid') 479'd; a JaWa note says a status stanza
//   carrying an addressing_mode attribute is itself rejected with 479.
//   The installed @dnuzi/baileys 0.2.3 (verified in source): sendStatus
//   is a thin wrapper requiring a non-empty statusJidList; relayMessage
//   appends the list verbatim; addressing_mode is set by the library
//   ONLY for groups, so the stanza carries none — while the sender-key
//   identity still defaults to meLid. sendMessage does NOT await the
//   server ack (swallowed by the library), so every send is gated on
//   waitForServerAck — no ack, no success.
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
import { downloadContentFromMessage } from '@dnuzi/baileys';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { buildOwnerOnlyLidAudience, preflightStatusDevices, resolveStatusAudience, sendStatusPart } from '../lib/status-send.js';
import { getStatusAudience } from '../lib/status-audience.js';
// WhatsApp status video: re-encode to WhatsApp-safe H.264/AAC (max
// 1080x1920, CRF 18) with a real thumbnail + dimensions. Raw document
// videos (HEVC/TikTok exports) render black on the sender's own status.
// Longer than 90s splits into 90s parts posted in order.
const STATUS_VIDEO_MAX_SECONDS = 90;

// Probe a BUILT status video part (batch 36): duration + dimensions
// straight from the file that will actually be uploaded, so the
// claimed `seconds`/width/height can never disagree with the bytes.
// Returns null when the probe fails — the caller falls back to the
// planned values, never throws for a probe.
async function probeBuiltVideo(file) {
  const mod = await import('ffprobe-static');
  const ffprobe = mod.default?.path || mod.path;
  if (!ffprobe) return null;
  const out = await new Promise((resolve, reject) => {
    const child = spawn(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout }));
  });
  if (out.code !== 0) return null;
  try {
    const info = JSON.parse(out.stdout);
    const video = (info.streams || []).find((s) => s.codec_type === 'video');
    const duration = Number(info.format?.duration);
    if (!Number.isFinite(duration)) return null;
    return { duration, width: video?.width ? Number(video.width) : undefined, height: video?.height ? Number(video.height) : undefined };
  } catch { return null; }
}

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
  // Batch 36: probes keep the FULL stderr. run() truncates to the last
  // 4000 chars, which drops the Duration line on inputs with many
  // streams / heavy metadata — a 7s many-streams input then probed as
  // 90s (the hint fallback) and the part was claimed as 90s for a 7s
  // file, which the client refuses to play.
  const probeRun = (args) => new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err += d.toString(); });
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
    const probe = await probeRun(['-i', input]);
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
      // Batch 36: claim the BUILT file's own duration/dimensions, never
      // the input probe's — a claimed 90s for a 7s file is what the
      // client refuses to play ("Couldn't play this video"). A part
      // whose built file is < 1s is past the end of the source: stop,
      // never post an empty part. A built file shorter than planned
      // (by > 0.5s) means the source is exhausted: stop after it.
      const built = await probeBuiltVideo(output).catch(() => null);
      const builtSeconds = built && Number.isFinite(built.duration) ? built.duration : null;
      if (builtSeconds !== null && builtSeconds < 1) break;
      const claimedSeconds = builtSeconds !== null ? Math.round(builtSeconds) : Math.round(partSeconds);
      await run(['-y', '-v', 'error', '-ss', String(start + Math.min(1, claimedSeconds / 2)), '-i', input,
        '-frames:v', '1', '-vf', 'scale=270:-2', '-q:v', '5', thumbPath]);
      const info = await probeRun(['-i', output]);
      const dim = info.err.match(/Video:.*? (\d{2,5})x(\d{2,5})/);
      parts.push({
        buffer: await fs.readFile(output),
        jpegThumbnail: await fs.readFile(thumbPath).catch(() => undefined),
        width: built?.width || (dim ? Number(dim[1]) : undefined),
        height: built?.height || (dim ? Number(dim[2]) : undefined),
        seconds: claimedSeconds,
      });
      if (builtSeconds !== null && builtSeconds < partSeconds - 0.5) break;
    }
    if (!parts.length) throw new Error('Status video encode produced no playable part.');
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
// Batch 36: the status audience comes from the shared
// lib/status-audience.js (privacy setting is the authority — see
// that file). The old local getViewers/normalizePn are deleted.

function titleFrom(args) {
  return (Array.isArray(args) ? args.join(' ') : String(args || '')).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}
export default {
  name: 'upstatus', aliases: ['ups', 'statusup'],
  desc: 'Upload a replied photo/video to WhatsApp Status with a title',
  category: 'media',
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
      const { audience: viewers } = await getStatusAudience(sock, owners);
      if (!viewers.length) {
        throw new Error('No Status audience found yet (no synced contacts or groups). Add the bot to a group or chat with contacts first, then try again.');
      }
      // Batch 31: resolve the PN audience to all-LID (unmapped PNs
      // throw — never a mixed list), then USync pre-flight: zero devices
      // aborts instead of sending a doomed stanza. This runs BEFORE the
      // encode so a doomed send fails fast. The send carries NO
      // addressing_mode attribute — the one axis §6 never tried.
      const { lidList, meLid } = await resolveStatusAudience(sock, viewers);
      const preflightDevices = await preflightStatusDevices(sock, lidList);
      console.log(`[UPSTATUS] audience: ${lidList.length} LID viewers, addressing=none, USync devices: ${preflightDevices ? preflightDevices.length : 'unknown (pre-flight errored, ack will decide)'}`);
      const seconds = Number(media.node.seconds || 0);
      const parts = media.type === 'video'
        ? await prepareVideo(buffer, seconds)
        : [{ buffer }];
      // ONE send for the whole audience per part (the old code sent one
      // status per 120-person chunk, i.e. duplicate statuses). Only an
      // EMFILE/ENFILE error splits the audience in halves, and every
      // send is gated on the server ack — no ack, no success.
      // 479 (SMAX_INVALID) RETRY (batch 31): on a 479, retry the SAME part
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
          await sendStatusPart(sock, partPayload, lidList, { usyncDevices: preflightDevices ? preflightDevices.length : null });
        } catch (error) {
          if (error?.ackError === '479' && minimalViewers && lidList.length > minimalViewers.length) {
            console.log('[UPSTATUS] Full audience rejected (479), retrying owner-only:', minimalViewers.length, 'viewers');
            try {
              const retryDevices = await preflightStatusDevices(sock, minimalViewers);
              await sendStatusPart(sock, partPayload, minimalViewers, { usyncDevices: retryDevices ? retryDevices.length : null });
              console.log('[UPSTATUS] Owner-only retry acked — status posted to owner + self only; the full audience contains a stale device.');
            } catch (retryError) {
              if (retryError?.ackError === '479' || /zero devices/i.test(retryError?.message || '')) {
                throw new Error('WhatsApp rejected the status upload (server error 479 — stanza validation; the batch-31 all-LID + no-addressing_mode method + owner-only retry also failed, so no Baileys-side fix is left — post from the phone app).');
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
// (sendStatusPart lives in lib/status-send.js since batch 31.)
export { prepareVideo };
