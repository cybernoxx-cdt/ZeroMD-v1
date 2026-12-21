// Zero MD — Status SONG uploader (.ssong, separate from .upstatus)
// .upstatus is the plain HD status upload (photo/video, no quality drop).
// .ssong is the song version (his instruction, 2026-12-15): search a song
// via the .song API, take the FIRST result (no selection), download the
// mp3 and post it as a video status — reply to a photo (photo + song),
// reply to a video (same video, audio replaced with the song), or no
// reply (song thumbnail cover + song). Success = ✅ react only.
// The status send is the same §6 mechanism as .upstatus: ONE send
// for the whole audience, server-ack gate (waitForMessage, 25s), the
// PN audience resolved to all-LID + addressing_mode 'lid' (batch 13),
// 90s split, and the 479 owner-only LID retry (see .upstatus for the
// full method notes).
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
  // graph). Live failure Dec 21 ~11:35 (.upstatus; same pattern here).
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
// driving the whole plugin — same shape as .upstatus's sendStatusPart.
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
  name: 'ssong', aliases: ['statussong', 'songstatus'],
  desc: 'Post a song as a status (first search result, no selection) — photo + song, video + song, or cover + song',
  ownerOnly: true,
  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo, config } = ctx;
    // Self mode is fully silent for non-owners (the dispatcher also drops
    // these before the plugin runs); never reply here.
    if (!isOwner && !isSudo) return;
    const context = getContext(m?.message);
    const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
    // Args = the SONG name. No song name = usage (the plain HD upload is
    // .upstatus, a separate plugin — .ssong always needs a song).
    const query = titleFrom(args);
    if (!query) return reply('🎵 *STATUS SONG*\n\n`.ssong <song name>` — the first search result is used, no selection needed.\n\n`.ssong lelena` (reply to a photo) — photo + song\n`.ssong kuddah` (reply to a video) — same video, audio replaced with the song\n`.ssong lelena` (no reply) — song thumbnail cover + song\n\nPlain photo/video status (no song) is `.upstatus` — a separate plugin.');
    if (media?.type === 'document') return reply('❌ This document is not an image/video. A PDF or other document cannot be uploaded as a photo/video status.');
    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      const owners = config?.owners || [];
      const viewers = await getViewers(sock, owners);
      if (!viewers.length) {
        throw new Error('No Status audience found yet (no synced contacts or groups). Add the bot to a group or chat with contacts first, then try again.');
      }
      // Batch 13 (§6): resolve the PN audience to all-LID (unmapped PNs
      // throw — never a mixed list), then USync pre-flight: zero devices
      // aborts instead of sending a doomed stanza. This runs BEFORE the
      // song search/download so a doomed send fails fast.
      const { lidList, meLid, addressingMode } = await resolveStatusAudience(sock, viewers);
      const preflightDevices = await preflightStatusDevices(sock, lidList);
      console.log(`[UPSTATUS] §6 audience: ${lidList.length} LID viewers, addressing_mode '${addressingMode}', USync devices: ${preflightDevices ? preflightDevices.length : 'unknown (pre-flight errored, ack will decide)'}`);
      let kind = media?.type || null; // 'image' | 'video' | null
      let mime = media ? String(media.node.mimetype || (media.type === 'image' ? 'image/jpeg' : 'video/mp4')) : 'video/mp4';
      let title = '';
      let parts;
      {
        // Song flow: search, take the FIRST result, download the mp3,
        // build a video with it — no selection menu anywhere.
        const song = await searchFirstSong(query);
        const audio = await downloadSongMp3(song.url);
        title = song.title + (song.channel ? ' — ' + song.channel : '');
        let videoBuffer;
        let videoSeconds;
        if (media?.type === 'image') {
          const imageBuffer = await download(media.node, media.downloadType || media.type);
          ({ buffer: videoBuffer, seconds: videoSeconds } = await makePhotoSongVideo(imageBuffer, audio));
        } else if (media?.type === 'video') {
          const videoBufferIn = await download(media.node, media.downloadType || media.type);
          ({ buffer: videoBuffer, seconds: videoSeconds } = await mergeVideoAudio(videoBufferIn, audio));
        } else {
          let cover = null;
          if (song.thumbnail) cover = await fetchThumbnail(song.thumbnail).catch(() => null);
          if (cover) ({ buffer: videoBuffer, seconds: videoSeconds } = await makePhotoSongVideo(cover, audio));
          else ({ buffer: videoBuffer, seconds: videoSeconds } = await makeColorSongVideo(audio));
        }
        kind = 'video';
        parts = await prepareVideo(videoBuffer, videoSeconds);
      }
      const caption = title ? { caption: title } : {};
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
        const partPayload = kind === 'image'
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
export { prepareVideo, searchFirstSong, downloadSongMp3, makePhotoSongVideo, mergeVideoAudio, makeColorSongVideo, parseSearchResults, isAudioBuffer, isImageBuffer };
