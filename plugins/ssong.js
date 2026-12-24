// Zero MD — Status SONG uploader (.ssong, separate from .upstatus)
// .upstatus is the plain HD status upload (photo/video, no quality drop).
// .ssong is the song version (his instruction, 2026-12-15): search a song
// via the .song API, take the FIRST result (no selection), download the
// mp3 and post it as a video status — reply to a photo (photo + song),
// reply to a video (same video, audio replaced with the song), or no
// reply (song thumbnail cover + song). Success = ✅ react only.
// The status send is the same batch-31 mechanism as .upstatus: ONE send
// for the whole audience, server-ack gate (waitForMessage, 25s), the
// PN audience resolved to all-LID with NO addressing_mode attribute
// on the stanza (see lib/status-send.js for the full method notes),
// 90s split, and the 479 owner-only LID retry.
//
// Batch 34 (Dec 24, his order with a voice-note-status screenshot):
// TWO ways in, TWO styles out, picked on buttons.
//   - Search a song (.ssong <query>) OR reply to a song/audio with
//     .ssong (no query) — the replied audio IS the song.
//   - Both flows show the same two style buttons before anything is
//     uploaded: (a) 🎙️ Audio only — a voice-note status, NO image,
//     exactly like his screenshot; (b) 🖼️ With image — the current
//     video style (photo/video/cover/colour build, unchanged).
//   - The search result comes as a button message carrying the song's
//     THUMBNAIL as the header image + the song NAME. The reply flow's
//     card shows the derived title (no thumbnail exists — none is faked).
//   - TITLE RULE: every uploaded part's caption is the plain normal
//     song title — the old "(1/4)" part numbering (old line 538) is
//     GONE from all paths. Audio statuses carry NO caption at all:
//     WAProto IAudioMessage has no caption field (verified in the
//     installed library, WAProto/index.d.ts) — a caption would be
//     dropped by protobuf encoding. Style A renders exactly like his
//     screenshot (waveform, no title below — the screenshot itself has
//     no title). The title lives in the selection card, and for video
//     style, as the plain caption.
// Audio-status facts (installed @dnuzi/baileys 0.2.3, source-read):
//   - sock.sendStatus has NO content-type restriction
//     (socket-builder.js:128) — an audio payload flows through
//     sendMessage('status@broadcast', ...) exactly like video, so the
//     batch-31 sendStatusPart passes it through with the same ack gate
//     + 479 retry. No audio variant of the send path was needed.
//   - Audio mimetype default is 'audio/ogg; codecs=opus' and the
//     library does NOT transcode — the plugin converts to opus with
//     ffmpeg (the bot's established libopus pattern) and splits at
//     60s: the app-side voice-status cap (the app records max 60s
//     voice statuses). No cap constant exists in the library — stated
//     honestly; the live test decides.
//   - prepareWAMessageMedia auto-computes duration + waveform for
//     ptt:true audio and backgroundArgb when options.backgroundColor
//     is set (message-compose.js:506-509, 545) — sendStatusPart
//     forwards opts.backgroundColor, and Style A passes the dark
//     background from his screenshot (#111111, same as the colour
//     song video). The payload deliberately omits `seconds` so the
//     library computes duration itself (which also forces it to keep
//     the original file for the waveform computation).
import { downloadContentFromMessage, Button } from '@dnuzi/baileys';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { buildOwnerOnlyLidAudience, preflightStatusDevices, resolveStatusAudience, sendStatusPart } from '../lib/status-send.js';
import { getStatusAudience } from '../lib/status-audience.js';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { FOOTER } from '../lib/call-menus.js';
// WhatsApp status video: re-encode to WhatsApp-safe H.264/AAC (max
// 1080x1920, CRF 18) with a real thumbnail + dimensions. Raw document
// videos (HEVC/TikTok exports) render black on the sender's own status.
// Longer than 90s splits into 90s parts posted in order.
const STATUS_VIDEO_MAX_SECONDS = 90;
// WhatsApp status audio (voice-note form): 60s parts. The app-side
// voice-status recording cap; no library constant proves it — the live
// test decides whether the server accepts 60s audio parts.
export const STATUS_AUDIO_MAX_SECONDS = 60;
// Dark background for audio statuses (the screenshot's background,
// same 0x111111 as the colour song video). Forwarded through
// sendStatusPart into the sendStatus options; the library turns it
// into backgroundArgb on the audioMessage.
const AUDIO_STATUS_BACKGROUND = '#111111';
// Pending style choice: 60s, same shape as .saudio's session
// (one pending choice per session; a new .ssong replaces the old one).
const PENDING_TTL_MS = 60000;
export const SSONG_PENDING = globalThis.__zeroMdSsongPending ||= new Map();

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
  // graph). Live failure Dec 21 ~11:35 (.upstatus; same pattern here).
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
        console.warn(`[SSONG] part ${i}: audio filter failed, retrying with accurate seek`);
        enc = await run(['-y', '-v', 'error', '-i', input, '-ss', String(start), '-t', String(STATUS_VIDEO_MAX_SECONDS),
          ...videoArgs, ...audioArgs, ...tail]);
        if (enc.code === 0) return enc;
        console.warn(`[SSONG] part ${i}: audio filter still failing, retrying video-only`);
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

// ---- Status song: the song comes from the .song API (ShaggyTech) ----
// .upstatus <song name> searches YouTube, takes the FIRST result (no
// selection menu — his instruction), downloads the mp3, and posts it as
// a video status: photo + song, video + song, or (no reply) the song's
// thumbnail cover + song. The caption is the song title. The video is
// built with FFmpeg, then split at 90s by prepareVideo like any video.
const SHAGGY_API_BASE = 'https://free.shaggytech.online/api/proxy/v1/yt';
const SHAGGY_API_KEY = process.env.SHAGGY_API_KEY || process.env.SHAGGYTECH_API_KEY || '';
const MAX_SONG_BYTES = 120 * 1024 * 1024;

function walk(value, visit, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  visit(value);
  if (Array.isArray(value)) value.forEach(v => walk(v, visit, seen));
  else Object.values(value).forEach(v => walk(v, visit, seen));
}
const cleanText = (v, max = 160) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function shaggyApi(endpoint, params) {
  if (!SHAGGY_API_KEY) throw new Error('The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(SHAGGY_API_BASE + '/' + endpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set('api_key', SHAGGY_API_KEY);
  const response = await fetch(url, {
    headers: { accept: 'application/json, audio/*, video/*, application/octet-stream', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(endpoint === 'search' ? 35000 : 90000),
  });
  if (!response.ok) throw new Error('ShaggyTech API HTTP ' + response.status);
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('json') || type.includes('text/plain')) {
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The API did not return a valid JSON response.'); }
    if (data?.success === false || data?.result?.success === false || data?.status === false) {
      throw new Error(cleanText(data.message || data.error || data.result?.message || 'API request failed', 220));
    }
    return { data, buffer: null };
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_SONG_BYTES) throw new Error('The API media exceeds the size limit.');
  return { data: null, buffer };
}

function parseSearchResults(payload) {
  const found = [];
  walk(payload, item => {
    if (Array.isArray(item)) return;
    const title = item.title || item.name || item.videoTitle;
    const id = item.videoId || item.video_id || item.id;
    const rawThumb = item.thumbnail || item.thumbnail_url || item.thumbnailUrl || item.image || item.cover || item.thumbnails;
    const thumbnail = Array.isArray(rawThumb) ? (rawThumb.at(-1)?.url || rawThumb.at(-1)) : (typeof rawThumb === 'object' && rawThumb ? rawThumb.url || rawThumb.src : rawThumb);
    const raw = item.url || item.link || item.video_url || item.videoUrl || item.watchUrl;
    let url = null;
    if (typeof raw === 'string' && /^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(raw)) url = raw;
    if (!url && typeof id === 'string' && /^[\w-]{11}$/.test(id)) url = 'https://www.youtube.com/watch?v=' + id;
    if (title && url) found.push({
      title: cleanText(title, 160),
      channel: cleanText(item.channel || item.author || item.uploader || item.artist || 'YouTube', 70),
      duration: cleanText(item.duration || item.length || item.timestamp || '', 20),
      thumbnail: typeof thumbnail === 'string' && /^https:\/\//i.test(thumbnail) ? thumbnail : '',
      url,
    });
  });
  return [...new Map(found.map(v => [v.url, v])).values()].slice(0, 10);
}

function isAudioBuffer(buffer) {
  if (!buffer || buffer.length < 12) return false;
  if (buffer.toString('ascii', 0, 3) === 'ID3') return true;
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true; // mp3 frame sync
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return true; // m4a
  return false;
}
function isImageBuffer(buffer) {
  if (!buffer || buffer.length < 4) return false;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true; // jpeg
  if (buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') return true;
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return true;
  return false;
}

// True when the buffer is already an Opus-in-Ogg stream (a WhatsApp
// voice note, or an opus file). The OpusHead packet starts at byte 28
// of the first Ogg page (27-byte page header + 1-byte segment table).
export function isOpusBuffer(buffer) {
  if (!buffer || buffer.length < 36) return false;
  if (buffer.toString('ascii', 0, 4) !== 'OggS') return false;
  return buffer.subarray(0, 100).toString('ascii').includes('OpusHead');
}

async function downloadSongMp3(sourceUrl) {
  const result = await shaggyApi('mp3', { url: sourceUrl });
  if (result.buffer) {
    if (isImageBuffer(result.buffer) || !isAudioBuffer(result.buffer)) throw new Error('The API returned a file that is not a valid audio file.');
    return result.buffer;
  }
  // Find the real download URL (same scoring as yt.js: download keys win,
  // thumbnails/ytimg never count — a thumbnail as "audio" would be silent).
  const downloadKey = /^(download_?url|download|direct_?url|file_?url|media_?url)$/i;
  const imageKey = /^(thumbnail|thumbnail_?url|image|image_?url|cover|cover_?url|poster|poster_?url|banner|thumb|img)$/i;
  const imageExt = /\.(?:jpe?g|png|webp|gif|bmp|svg|avif|jfif)(?:$|[?#])/i;
  const mediaExt = /\.(?:mp3|m4a|aac|ogg|opus|wav|flac)(?:$|[?#])/i;
  const urls = [];
  walk(result.data, item => {
    if (Array.isArray(item)) return;
    for (const [key, value] of Object.entries(item)) {
      if (typeof value !== 'string' || !/^https:\/\//i.test(value)) continue;
      let u;
      try { u = new URL(value); } catch { continue; }
      if (u.protocol !== 'https:') continue;
      if (imageKey.test(key)) continue;
      if (/ytimg\.com$/i.test(u.hostname)) continue;
      if (imageExt.test(u.pathname + u.search)) continue;
      let score = 0;
      if (mediaExt.test(u.pathname + u.search)) score += 5;
      if (downloadKey.test(key)) score += 3;
      else if (/^(url|link)$/i.test(key)) score += 1;
      urls.push({ value: u.toString(), score });
    }
  });
  urls.sort((a, b) => b.score - a.score);
  const link = urls[0]?.value;
  if (!link) throw new Error('No audio download URL found in the API response.');
  const response = await fetch(link, {
    headers: { accept: 'audio/*,application/octet-stream,*/*', 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error('Audio host HTTP ' + response.status);
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('text/html') || type.includes('json')) throw new Error('Audio host returned a webpage instead of audio.');
  if (type.startsWith('image/')) throw new Error('Audio host returned an image instead of audio.');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length < 128) throw new Error('Downloaded audio file is invalid.');
  if (isImageBuffer(buffer) || !isAudioBuffer(buffer)) throw new Error('The download link returned a file that is not a valid audio file.');
  return buffer;
}

async function searchFirstSong(query) {
  const response = await shaggyApi('search', { q: query });
  if (!response.data) throw new Error('Search API returned media instead of JSON.');
  const results = parseSearchResults(response.data);
  if (!results.length) throw new Error('No song found for "' + query + '". Try another name.');
  return results[0]; // first result, no selection — his instruction
}

async function getFfmpeg() {
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg unavailable for status video.');
  return ffmpeg;
}
async function getFfprobe() {
  const mod = await import('ffprobe-static');
  const ffprobe = mod.default?.path || mod.path;
  if (!ffprobe) throw new Error('FFprobe unavailable for status video.');
  return ffprobe;
}
// Probe a BUILT status video part (batch 36): duration + dimensions
// straight from the file that will actually be uploaded, so the
// claimed `seconds`/width/height can never disagree with the bytes.
// Returns null when the probe fails — the caller falls back to the
// planned values, never throws for a probe.
async function probeBuiltVideo(file) {
  const ffprobe = await getFfprobe();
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
// Voice-note status waveform, computed IN THE PLUGIN (batch 36).
// Why: the library computes the waveform ONLY by spawning bare
// `ffmpeg` from PATH (utils/media.js getAudioWaveform ->
// decodeChannel0WithFfmpeg -> spawn('ffmpeg', ...)); on spawn error
// it resolves undefined and the built audioMessage carries waveform:
// null. The GitHub Actions runner ships NO ffmpeg (no install step
// in the workflow), so every audio status left the runner
// waveform-less and the phone rendered the black "Voice Note"
// placeholder with no waveform and no duration. The plugin decodes
// each Opus part with the bot's BUNDLED ffmpeg-static (mono f32le
// @16kHz) and builds the 64-byte waveform with the library's own
// algorithm (foundation/audio-samples.js waveformFromSamples,
// replicated verbatim so the format matches: 64 buckets, mean of
// abs values, normalised by the max, scaled 0-100, floored).
// Passing `waveform` + `seconds` in the payload makes the library
// skip its own computation (message-compose.js:
// requiresWaveformProcessing is false when waveform is defined) and
// pass both fields straight through to the audioMessage.
function waveformFromSamples(rawData, samples = 64) {
  const blockSize = Math.floor(rawData.length / samples);
  const filtered = [];
  for (let i = 0; i < samples; i++) {
    const blockStart = blockSize * i;
    let sum = 0;
    for (let j = 0; j < blockSize; j++) sum += Math.abs(rawData[blockStart + j]);
    filtered.push(sum / blockSize);
  }
  const multiplier = Math.pow(Math.max(...filtered), -1);
  return new Uint8Array(filtered.map((n) => n * multiplier).map((n) => Math.floor(100 * n)));
}
async function computeAudioWaveform(ffmpeg, opusFile) {
  const pcm = await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-v', 'error', '-i', opusFile, '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error('waveform decode exit ' + code))));
  });
  if (!pcm.length || pcm.length % 4 !== 0) throw new Error('waveform decode produced no samples');
  const samples = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
  return Buffer.from(waveformFromSamples(samples, 64));
}
function ffmpegRun(ffmpeg, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err = (err + d.toString()).slice(-4000); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, err }));
  });
}
function probeDuration(stderrText) {
  const m = String(stderrText || '').match(/Duration: (\d+):(\d+):([\d.]+)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}
const SONG_VIDEO_FILTER = "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,format=yuv420p";

// Photo + song: the photo loops for the song's length, as a 1080x1920 video.
async function makePhotoSongVideo(imageBuffer, audioBuffer) {
  const ffmpeg = await getFfmpeg();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-status-song-'));
  try {
    const image = path.join(dir, 'cover.jpg');
    const audio = path.join(dir, 'song.mp3');
    const output = path.join(dir, 'song-video.mp4');
    await fs.writeFile(image, imageBuffer);
    await fs.writeFile(audio, audioBuffer);
    const audioSeconds = probeDuration((await ffmpegRun(ffmpeg, ['-i', audio])).err);
    if (!audioSeconds || audioSeconds <= 0) throw new Error('Could not read the song length.');
    const seconds = Math.min(audioSeconds, 600);
    const enc = await ffmpegRun(ffmpeg, ['-y', '-v', 'error', '-loop', '1', '-framerate', '30', '-i', image,
      '-i', audio, '-t', String(seconds),
      '-vf', SONG_VIDEO_FILTER,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-af', 'aresample=44100:async=1', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', output]);
    if (enc.code !== 0) throw new Error('Song video encode failed: ' + enc.err.slice(-200));
    return { buffer: await fs.readFile(output), seconds };
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// Video + song: keep the video, replace its audio with the song.
async function mergeVideoAudio(videoBuffer, audioBuffer) {
  const ffmpeg = await getFfmpeg();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-status-song-'));
  try {
    const video = path.join(dir, 'input.mp4');
    const audio = path.join(dir, 'song.mp3');
    const output = path.join(dir, 'merged.mp4');
    await fs.writeFile(video, videoBuffer);
    await fs.writeFile(audio, audioBuffer);
    const videoSeconds = probeDuration((await ffmpegRun(ffmpeg, ['-i', video])).err);
    const audioSeconds = probeDuration((await ffmpegRun(ffmpeg, ['-i', audio])).err);
    if (!videoSeconds || !audioSeconds) throw new Error('Could not read the video/song length.');
    const seconds = Math.min(videoSeconds, audioSeconds);
    const enc = await ffmpegRun(ffmpeg, ['-y', '-v', 'error', '-i', video, '-i', audio,
      '-map', '0:v:0', '-map', '1:a:0', '-t', String(seconds),
      '-c:v', 'copy', '-af', 'aresample=44100:async=1', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', output]);
    if (enc.code !== 0) throw new Error('Song merge failed: ' + enc.err.slice(-200));
    return { buffer: await fs.readFile(output), seconds };
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// Song only (no reply media): the song's thumbnail as the cover image.
async function fetchThumbnail(thumbnailUrl) {
  const res = await fetch(thumbnailUrl, {
    headers: { 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return isImageBuffer(buf) ? buf : null;
}

// Song only, no usable thumbnail: a dark background + song.
async function makeColorSongVideo(audioBuffer) {
  const ffmpeg = await getFfmpeg();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-status-song-'));
  try {
    const audio = path.join(dir, 'song.mp3');
    const output = path.join(dir, 'song-video.mp4');
    await fs.writeFile(audio, audioBuffer);
    const audioSeconds = probeDuration((await ffmpegRun(ffmpeg, ['-i', audio])).err);
    if (!audioSeconds || audioSeconds <= 0) throw new Error('Could not read the song length.');
    const seconds = Math.min(audioSeconds, 600);
    const enc = await ffmpegRun(ffmpeg, ['-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x111111:s=1080x1920:d=' + String(seconds),
      '-i', audio, '-t', String(seconds),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-af', 'aresample=44100:async=1', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', output]);
    if (enc.code !== 0) throw new Error('Song video encode failed: ' + enc.err.slice(-200));
    return { buffer: await fs.readFile(output), seconds };
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// Audio-only style: the song as Opus voice-note parts, 60s each.
// The library does NOT transcode (its audio mimetype is opus and it
// uploads as-is), so every part is encoded here with the bot's
// established libopus settings (48kHz mono, 64k, `-application audio`
// — a song, not a voice call). An already-opus input (a replied voice
// note) goes through the same encode so every part is a clean 60s cut.
export async function prepareAudioParts(audioBuffer, secondsHint) {
  if (!Buffer.isBuffer(audioBuffer) || !audioBuffer.length) throw new Error('No audio to post as a status.');
  const ffmpeg = await getFfmpeg();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-status-audio-'));
  try {
    const input = path.join(dir, 'input.audio');
    await fs.writeFile(input, audioBuffer);
    const probe = await ffmpegRun(ffmpeg, ['-i', input]);
    const seconds = probeDuration(probe.err) || Number(secondsHint || 0) || STATUS_AUDIO_MAX_SECONDS;
    if (!seconds || seconds <= 0) throw new Error('Could not read the song length.');
    const parts = [];
    for (let start = 0, i = 1; start < seconds; start += STATUS_AUDIO_MAX_SECONDS, i++) {
      const partSeconds = Math.min(STATUS_AUDIO_MAX_SECONDS, seconds - start);
      // A trailing remainder under 1s is encoder padding (an Opus part
      // cut at exactly 60s probes as ~60.04s), not content — uploading
      // it would post a near-empty phantom part. Fold it away.
      if (partSeconds < 1 && i > 1) break;
      const output = path.join(dir, 'part' + i + '.ogg');
      const enc = await ffmpegRun(ffmpeg, ['-y', '-v', 'error', '-ss', String(start), '-i', input,
        '-t', String(STATUS_AUDIO_MAX_SECONDS),
        '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '64k',
        '-application', 'audio', '-f', 'ogg', output]);
      if (enc.code !== 0) throw new Error('Status audio encode failed: ' + enc.err.slice(-200));
      const buffer = await fs.readFile(output);
      if (buffer.toString('ascii', 0, 4) !== 'OggS') throw new Error('Status audio encode produced a non-Opus file.');
      // Batch 36: the waveform the phone renders (see the helper above).
      // Best-effort — if the decode fails the part still goes out (the
      // library then tries its own computation, i.e. the old behaviour),
      // never fail the whole upload for a waveform.
      const waveform = await computeAudioWaveform(ffmpeg, output).catch((e) => {
        console.warn('[SSONG] waveform compute failed, sending without:', e?.message || e);
        return undefined;
      });
      parts.push({ buffer, seconds: Math.round(partSeconds), mimetype: 'audio/ogg; codecs=opus', ptt: true, waveform });
    }
    return parts;
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// Title for a REPLIED song: the message's caption first, then its file
// name (extension stripped), then the honest fallback. A plain
// audioMessage/voice note carries NO title field in the proto (no
// caption, no fileName) — so a bare voice note is just "Voice Note".
// The title is shown on the style card and, for video style, as the
// plain caption; an audio status has no caption field at all.
export function deriveReplyTitle(node) {
  const caption = cleanText(node?.caption, 160);
  if (caption) return caption;
  const fileName = String(node?.fileName || '').trim();
  if (fileName) return fileName.replace(/\.[^.]+$/, '').trim() || 'Voice Note';
  return 'Voice Note';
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
  if (inner.audioMessage) return { type: 'audio', node: inner.audioMessage };
  if (inner.documentMessage) {
    const node = inner.documentMessage;
    const mime = String(node.mimetype || '').toLowerCase();
    // Documents use WhatsApp's document media key/type even when their MIME is image/* or video/*.
    if (mime.startsWith('image/')) return { type: 'image', downloadType: 'document', node };
    if (mime.startsWith('video/')) return { type: 'video', downloadType: 'document', node };
    if (mime.startsWith('audio/')) return { type: 'audio', downloadType: 'document', node };
    return { type: 'document', node };
  }
  return null;
}
// Test seam (batch-12 pattern): the media download goes through this
// binding so the test can stub it; production always uses the real
// downloadContentFromMessage. __setDownloadContentForTests returns a
// restore function.
let downloadContentImpl = downloadContentFromMessage;
export function __setDownloadContentForTests(fn) {
  const prev = downloadContentImpl;
  downloadContentImpl = typeof fn === 'function' ? fn : downloadContentFromMessage;
  return () => { downloadContentImpl = prev; };
}
async function download(node, type) {
  if (!node?.url && !node?.directPath) throw new Error('Media download path not found.');
  const stream = await downloadContentImpl(node, type);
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

// ---- Batch 34: style-choice card + pending choice ------------------------
// One pending choice per session (.saudio pattern): the key is the chat
// + the sender, so a tap from another chat — or another person — can
// never spend somebody else's choice. A new .ssong replaces the old
// pending choice; an unpicked choice expires after 60s and never
// uploads anything.
function sessionKey(ctx) {
  const m = ctx.m || {};
  return String(ctx.jid) + ':' + String(m.key?.participant || m.key?.participantAlt || m.key?.remoteJid || ctx.jid);
}
function clearPending(token) {
  const old = SSONG_PENDING.get(token);
  if (old?.timer) clearTimeout(old.timer);
  SSONG_PENDING.delete(token);
}
function storePending(ctx, token, entry) {
  for (const [t, e] of SSONG_PENDING) {
    if (e.senderKey === entry.senderKey && e.jid === entry.jid) clearPending(t);
  }
  entry.expiresAt = Date.now() + PENDING_TTL_MS;
  entry.timer = setTimeout(() => {
    if (SSONG_PENDING.get(token) === entry) {
      SSONG_PENDING.delete(token);
      ctx.sock.sendMessage(ctx.jid, { text: '⌛ Song style choice expired. Run `.ssong <song name>` (or reply to a song with `.ssong`) again.' }, { quoted: ctx.m }).catch(() => {});
    }
  }, PENDING_TTL_MS);
  entry.timer.unref?.();
  SSONG_PENDING.set(token, entry);
}

// The style-choice card: thumbnail header (search only) + song name,
// exactly two style buttons. Pure — no sends — so the test can verify
// the card without driving the socket.
export function buildStyleCard({ token, title, channel, durationText, sourceLabel, thumbnailBuffer }) {
  const lines = [
    '╭━━━〔 🎵 STATUS SONG 〕━━━╮',
    '',
    `*Title:* \`${cleanText(title, 160) || 'Song'}\``,
  ];
  if (channel) lines.push(`*Channel:* \`${cleanText(channel, 70)}\``);
  if (durationText) lines.push(`*Length:* \`${cleanText(durationText, 20)}\``);
  if (sourceLabel) lines.push(`*Source:* \`${cleanText(sourceLabel, 80)}\``);
  lines.push('', '_Pick how to post it:_', '', FOOTER);
  return {
    body: lines.join('\n'),
    rows: [
      { label: '🎙️ Audio only', description: 'Voice-note status, no image', id: `.ssong pick audio ${token}` },
      { label: '🖼️ With image', description: 'Video status with image', id: `.ssong pick video ${token}` },
    ],
    thumbnailBuffer: thumbnailBuffer || null,
  };
}

// Send the card: Button quick replies (2 rows fit), nativeFlow list if
// they fail, plain-text numbered fallback with the pick commands typed
// out (the .bconnect pattern). A thumbnail that cannot be pre-uploaded
// never blocks the buttons — the card sends without the image instead.
async function sendStyleMenu(ctx, card) {
  let img = null;
  if (card.thumbnailBuffer) {
    try { img = await prepareButtonImage(ctx.sock, card.thumbnailBuffer); }
    catch (e) { console.log('[SSONG] Thumbnail pre-upload failed, sending buttons without an image:', e?.message || e); }
  }
  try {
    const btn = new Button(ctx.sock).setBody(card.body).setFooter(FOOTER);
    if (img) btn.setImage(img.url, img);
    for (const row of card.rows) btn.reply(row.label, row.id);
    await btn.send(ctx.jid, { quoted: ctx.m });
    return true;
  } catch (e) {
    console.log('[SSONG] Quick-reply buttons failed, falling back to list:', e?.message || e);
  }
  try {
    await ctx.sock.sendMessage(ctx.jid, {
      text: card.body,
      footer: FOOTER,
      nativeFlow: [{
        text: 'Select a style',
        sections: [{ title: 'STYLE', rows: card.rows.map((r) => ({
          title: r.label, id: r.id, rowId: r.id, description: r.description || '',
        })) }],
      }],
    }, { quoted: ctx.m });
    return true;
  } catch (e) {
    console.log('[SSONG] Native list failed, falling back to text:', e?.message || e);
  }
  const lines = card.rows.map((r, i) => `${i + 1}. ${r.label} — reply with \`${r.id}\``);
  await ctx.sock.sendMessage(ctx.jid, { text: `${card.body}\n\n${lines.join('\n')}` }, { quoted: ctx.m });
  return true;
}

// Probe an audio buffer's length (ffmpeg -i stderr). Used for the
// reply-flow card label; the split itself re-probes inside
// prepareAudioParts so a wrong hint can never mis-split.
async function probeAudioSeconds(audioBuffer) {
  try {
    const ffmpeg = await getFfmpeg();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-status-probe-'));
    try {
      const input = path.join(dir, 'input.audio');
      await fs.writeFile(input, audioBuffer);
      return probeDuration((await ffmpegRun(ffmpeg, ['-i', input])).err);
    } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  } catch { return 0; }
}

// Search flow: search, take the FIRST result, show the style card.
// Nothing is downloaded or uploaded until the owner taps a style.
async function startSearchFlow(ctx, query, media) {
  await ctx.sock.sendMessage(ctx.jid, { react: { text: '⏳', key: ctx.m.key } }).catch(() => {});
  const song = await searchFirstSong(query);
  const title = song.title + (song.channel ? ' — ' + song.channel : '');
  let thumbnailBuffer = null;
  if (song.thumbnail) thumbnailBuffer = await fetchThumbnail(song.thumbnail).catch(() => null);
  const token = randomBytes(4).toString('hex');
  const visualMedia = (media?.type === 'image' || media?.type === 'video') ? media : null;
  storePending(ctx, token, {
    kind: 'search', jid: ctx.jid, senderKey: sessionKey(ctx),
    song, title, media: visualMedia,
  });
  const card = buildStyleCard({
    token, title: song.title, channel: song.channel,
    durationText: song.duration || '', thumbnailBuffer,
  });
  await sendStyleMenu(ctx, card);
}

// Reply flow: the replied audio IS the song. Download it now (so the
// pending choice holds real audio, not a quoted reference that may go
// stale), derive its title, show the same style card — no thumbnail,
// none is faked.
async function startReplyFlow(ctx, media) {
  await ctx.sock.sendMessage(ctx.jid, { react: { text: '⏳', key: ctx.m.key } }).catch(() => {});
  const audioBuffer = await download(media.node, media.downloadType || 'audio');
  if (isImageBuffer(audioBuffer) || !isAudioBuffer(audioBuffer)) {
    throw new Error('The replied message is not a valid audio file.');
  }
  const title = deriveReplyTitle(media.node);
  const nodeSeconds = Number(media.node?.seconds) || 0;
  const seconds = nodeSeconds > 0 ? nodeSeconds : await probeAudioSeconds(audioBuffer);
  const isVoiceNote = media.node?.ptt === true;
  const token = randomBytes(4).toString('hex');
  storePending(ctx, token, {
    kind: 'reply', jid: ctx.jid, senderKey: sessionKey(ctx),
    audioBuffer, title, seconds,
  });
  const card = buildStyleCard({
    token, title,
    sourceLabel: (isVoiceNote ? 'Voice note' : 'Audio') + (seconds > 0 ? ' · ' + formatDuration(seconds) : ''),
  });
  await sendStyleMenu(ctx, card);
}

// The tap: `.ssong pick <audio|video> <token>` — arrives as command
// text from the button (extractCommandText), so it routes back here
// as a normal command. The pending entry is CONSUMED before the
// upload starts, so a double-tap can never upload twice; a failed
// upload means the choice is gone and the owner re-runs .ssong.
async function handlePick(ctx, args) {
  const style = String(args[1] || '').toLowerCase();
  const token = String(args[2] || '').trim();
  if ((style !== 'audio' && style !== 'video') || !token) {
    return ctx.reply('🎵 *STATUS SONG*\n\nPick a style by tapping a button on the song card, or run `.ssong <song name>` (or reply to a song with `.ssong`) again.');
  }
  const entry = SSONG_PENDING.get(token);
  if (!entry) {
    return ctx.reply('⌛ That song choice expired or is unknown. Run `.ssong <song name>` (or reply to a song with `.ssong`) again to pick a style.');
  }
  // A tap from another chat (or another sender) spends nothing and
  // leaves the entry alone for its own chat. Silent — like the
  // dispatcher's silent drops for non-owners.
  if (entry.jid !== ctx.jid || entry.senderKey !== sessionKey(ctx)) return;
  if (Date.now() > entry.expiresAt) {
    clearPending(token);
    return ctx.reply('⌛ That song choice expired. Run `.ssong <song name>` (or reply to a song with `.ssong`) again to pick a style.');
  }
  clearPending(token);
  await uploadPending(ctx, entry, style);
}

// Upload a consumed pending choice in the picked style.
// Audience resolution + pre-flight happen HERE (at tap time), not when
// the card was shown — a 60s-old audience would be stale. The send
// loop is the batch-31 path verbatim: one send per part for the whole
// audience, ack-gated, 479 owner-only retry. TITLE RULE: a video
// part's caption is the plain normal song title on EVERY part — the
// old "(i/N)" suffix is gone. An audio part carries NO caption (the
// proto has no caption field for audio).
async function uploadPending(ctx, entry, style) {
  const { sock, jid, m, config } = ctx;
  try {
    await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
    const owners = config?.owners || [];
    const { audience: viewers } = await getStatusAudience(sock, owners);
    if (!viewers.length) {
      throw new Error('No Status audience found yet (no synced contacts or groups). Add the bot to a group or chat with contacts first, then try again.');
    }
    // Batch 31: resolve the PN audience to all-LID (unmapped PNs
    // throw — never a mixed list), then USync pre-flight: zero devices
    // aborts instead of sending a doomed stanza. This runs at tap time
    // so a doomed send fails fast. The send carries NO addressing_mode
    // attribute — the one axis §6 never tried.
    const { lidList, meLid } = await resolveStatusAudience(sock, viewers);
    const preflightDevices = await preflightStatusDevices(sock, lidList);
    console.log(`[UPSTATUS] audience: ${lidList.length} LID viewers, addressing=none, USync devices: ${preflightDevices ? preflightDevices.length : 'unknown (pre-flight errored, ack will decide)'}`);
    const title = entry.title || '';
    const caption = title ? { caption: title } : {};
    let parts;
    if (style === 'audio') {
      const audio = entry.kind === 'reply' ? entry.audioBuffer : await downloadSongMp3(entry.song.url);
      parts = (await prepareAudioParts(audio, entry.seconds || null))
        .map((p) => ({ ...p, kind: 'audio' }));
    } else {
      const audio = entry.kind === 'reply' ? entry.audioBuffer : await downloadSongMp3(entry.song.url);
      let videoBuffer;
      let videoSeconds;
      if (entry.kind === 'search' && entry.media?.type === 'image') {
        const imageBuffer = await download(entry.media.node, entry.media.downloadType || entry.media.type);
        ({ buffer: videoBuffer, seconds: videoSeconds } = await makePhotoSongVideo(imageBuffer, audio));
      } else if (entry.kind === 'search' && entry.media?.type === 'video') {
        const videoBufferIn = await download(entry.media.node, entry.media.downloadType || entry.media.type);
        ({ buffer: videoBuffer, seconds: videoSeconds } = await mergeVideoAudio(videoBufferIn, audio));
      } else {
        let cover = null;
        if (entry.kind === 'search' && entry.song.thumbnail) cover = await fetchThumbnail(entry.song.thumbnail).catch(() => null);
        if (cover) ({ buffer: videoBuffer, seconds: videoSeconds } = await makePhotoSongVideo(cover, audio));
        else ({ buffer: videoBuffer, seconds: videoSeconds } = await makeColorSongVideo(audio));
      }
      parts = (await prepareVideo(videoBuffer, videoSeconds))
        .map((p) => ({ ...p, kind: 'video' }));
    }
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
      const partPayload = part.kind === 'audio'
        ? { audio: part.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true, waveform: part.waveform, seconds: part.seconds }
        : {
            video: part.buffer, mimetype: 'video/mp4', gifPlayback: false,
            jpegThumbnail: part.jpegThumbnail, width: part.width, height: part.height, seconds: part.seconds,
            ...caption,
          };
      const sendOpts = {
        usyncDevices: preflightDevices ? preflightDevices.length : null,
        ...(part.kind === 'audio' ? { backgroundColor: AUDIO_STATUS_BACKGROUND } : {}),
      };
      try {
        await sendStatusPart(sock, partPayload, lidList, sendOpts);
      } catch (error) {
        if (error?.ackError === '479' && minimalViewers && lidList.length > minimalViewers.length) {
          console.log('[UPSTATUS] Full audience rejected (479), retrying owner-only:', minimalViewers.length, 'viewers');
          try {
            const retryDevices = await preflightStatusDevices(sock, minimalViewers);
            await sendStatusPart(sock, partPayload, minimalViewers, {
              ...sendOpts, usyncDevices: retryDevices ? retryDevices.length : null,
            });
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
    return ctx.reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
  }
}

export default {
  name: 'ssong', aliases: ['statussong', 'songstatus'],
  desc: 'Post a song as a status — search or reply to a song, then pick audio-only (voice note) or with-image (video)',
  category: 'media',
  ownerOnly: true,
  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo, config } = ctx;
    // Self mode is fully silent for non-owners (the dispatcher also drops
    // these before the plugin runs); never reply here.
    if (!isOwner && !isSudo) return;
    // The style tap arrives as command text (`.ssong pick <style>
    // <token>`) — route it before anything else.
    if (Array.isArray(args) && args[0] === 'pick') return handlePick(ctx, args);
    const context = getContext(m?.message);
    const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
    // No song name: reply to a song/audio uploads THAT song (new,
    // batch 34); anything else is usage. A query always means search
    // (a quoted audio is ignored then — the search result is the song).
    const query = titleFrom(args);
    if (!query) {
      if (media?.type === 'audio') {
        try { await startReplyFlow(ctx, media); return; }
        catch (error) {
          await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
          return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
        }
      }
      if (media?.type === 'document') return reply('❌ This document is not an image/video/audio. A PDF or other document cannot be uploaded as a status.');
      return reply('🎵 *STATUS SONG*\n\n`.ssong <song name>` — search a song, then pick a style:\n🎙️ Audio only — voice-note status, no image\n🖼️ With image — video status with image\n\n`.ssong` (reply to a song/audio) — upload THAT song, then pick a style.\n\n`.ssong lelena` (reply to a photo) — photo + song\n`.ssong kuddah` (reply to a video) — same video, audio replaced with the song\n\nPlain photo/video status (no song) is `.upstatus` — a separate plugin.');
    }
    if (media?.type === 'document') return reply('❌ This document is not an image/video. A PDF or other document cannot be uploaded as a photo/video status.');
    try {
      await startSearchFlow(ctx, query, media);
      return;
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
    }
  }
};

// Named exports for testing only — the loader reads .default.
export { prepareVideo, searchFirstSong, downloadSongMp3, makePhotoSongVideo, mergeVideoAudio, makeColorSongVideo, parseSearchResults, isAudioBuffer, isImageBuffer };
