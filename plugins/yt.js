import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCarousel, carouselCard } from '../lib/carousel.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = 'https://free.shaggytech.online/api/proxy/v1/yt';
const API_KEY = process.env.SHAGGY_API_KEY || process.env.SHAGGYTECH_API_KEY || '';
// Batch 51 — Supun is now the PRIMARY YouTube source (live-probed
// Dec 25, real song "Kusum Asana": search 200 in ~2.2s, ytmp3 200 in
// ~3.6s, ytmp4 200 in ~3.4s) and ShaggyTech is the LAST-RESORT
// fallback only. Three ShaggyTech 502/504s in ~11 minutes (song 504,
// profile pic 502, movie 502) proved a single ShaggyTech call must
// never be the only path. Key = SUPUN_API_KEY, sent as the `apikey`
// query param — same pattern as plugins/baiscopes.js.
const SUPUN_BASE = process.env.SUPUN_API_BASE || 'https://supunofc.site/api';
const SUPUN_KEY = process.env.SUPUN_API_KEY || '';
// Batch 58 — boot line (presence ONLY, never values): the next run log
// shows whether the runner actually has the keys, so a future
// all-sources-down failure is diagnosable without guessing. Before
// this batch nothing logged key presence at boot (batch 55 verified
// only that the workflow sets the env NAMES).
console.log(`[YT SOURCES] supun=${SUPUN_KEY ? 'yes' : 'no'} shaggy=${API_KEY ? 'yes' : 'no'} ytdl-lite=yes`);
const TTL = 12 * 60 * 1000;
const MAX_BYTES = 120 * 1024 * 1024;
const sessions = new Map();

const clean = (v, max = 180) => String(v ?? '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

function youtubeUrl(value) {
  try {
    const u = new URL(String(value || '').trim());
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0];
      return /^[\w-]{11}$/.test(id || '') ? 'https://www.youtube.com/watch?v=' + id : null;
    }
    if (!['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) return null;
    const id = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|embed)\/([\w-]{11})/)?.[1];
    return /^[\w-]{11}$/.test(id || '') ? 'https://www.youtube.com/watch?v=' + id : null;
  } catch { return null; }
}

function walk(value, visit, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  visit(value);
  if (Array.isArray(value)) value.forEach(v => walk(v, visit, seen));
  else Object.values(value).forEach(v => walk(v, visit, seen));
}

function parseResults(payload) {
  const found = [];
  walk(payload, item => {
    if (Array.isArray(item)) return;
    const title = item.title || item.name || item.videoTitle;
    const id = item.videoId || item.video_id || item.id;
    const rawThumb = item.thumbnail || item.thumbnail_url || item.thumbnailUrl || item.image || item.cover || item.thumbnails;
    const thumbnail = Array.isArray(rawThumb) ? (rawThumb.at(-1)?.url || rawThumb.at(-1)) : (typeof rawThumb === 'object' && rawThumb ? rawThumb.url || rawThumb.src : rawThumb);
    const raw = item.url || item.link || item.video_url || item.videoUrl || item.watchUrl;
    let url = youtubeUrl(raw);
    if (!url && typeof id === 'string' && /^[\w-]{11}$/.test(id)) {
      url = 'https://www.youtube.com/watch?v=' + id;
    }
    if (title && url) found.push({
      title: clean(title, 160),
      channel: clean(item.channel || item.author || item.uploader || item.artist || 'YouTube', 70),
      duration: clean(item.duration || item.length || item.timestamp || '', 20),
      views: clean(item.views || item.viewCount || item.view_count || '', 24),
      ago: clean(item.ago || item.publishedAt || item.uploadDate || item.published || '', 24),
      thumbnail: typeof thumbnail === 'string' && /^https:\/\//i.test(thumbnail) ? thumbnail : '',
      url
    });
  });
  return [...new Map(found.map(v => [v.url, v])).values()].slice(0, 10);
}

// Pick the real media download URL from a ShaggyTech JSON response.
//
// BUG (fixed here): the old picker scored every `url` key equally, so the
// FIRST score-2 candidate won — and the API's `info.thumbnails[]` (five
// `url` keys, e.g. i.ytimg.com/.../default.jpg) come BEFORE
// `result.downloadUrl` in the JSON. The bot downloaded the thumbnail JPEG,
// `downloadMedia` only rejected text/html + json, and `transcodeVideo`
// turned the single JPEG into a 1-frame ~0.04s "video" (the 0:01 video
// users saw). The same class of bug hit mp3 when the API answered JSON.
//
// The picker now: skips image URLs entirely (image extensions, ytimg
// hosts, thumbnail/image keys) and scores real media files highest — a
// media extension (+5) plus a download-ish key (+3) beats a bare `url`.
function findMediaUrl(payload, kind = 'video') {
  const downloadKey = /^(download_?url|download|direct_?url|file_?url|media_?url)$/i;
  const imageKey = /^(thumbnail|thumbnail_?url|image|image_?url|cover|cover_?url|poster|poster_?url|banner|thumb|img)$/i;
  const imageExt = /\.(?:jpe?g|png|webp|gif|bmp|svg|avif|jfif)(?:$|[?#])/i;
  const mediaExt = kind === 'audio'
    ? /\.(?:mp3|m4a|aac|ogg|opus|wav|flac)(?:$|[?#])/i
    : /\.(?:mp4|webm|mov|mkv|m4v)(?:$|[?#])/i;
  const urls = [];
  walk(payload, item => {
    if (Array.isArray(item)) return;
    for (const [key, value] of Object.entries(item)) {
      if (typeof value !== 'string' || !/^https:\/\//i.test(value) || youtubeUrl(value)) continue;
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
      urls.push({ key, value: u.toString(), score });
    }
  });
  urls.sort((a, b) => b.score - a.score);
  for (const item of urls) return item.value;
  return null;
}

// Magic-byte check: is this buffer really the media kind we asked for?
// Catches a thumbnail/image (or HTML page) that slipped through as a
// "download" before FFmpeg turns it into a 1-frame video.
function isMediaBuffer(buffer, kind) {
  if (!buffer || buffer.length < 12) return false;
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return true; // mp4 / m4a / mov
  // EBML: WebM video AND .weba audio (Opus in WebM — what Supun's
  // ytmp3 returns). Both are valid containers for their kind; audio
  // is transcoded to mp3 before delivery, video passes through.
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return true; // webm / mkv / weba
  if (kind === 'audio') {
    if (buffer.toString('ascii', 0, 3) === 'ID3') return true;
    if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true; // mp3 frame sync
    if (buffer.toString('ascii', 0, 4) === 'OggS') return true;
  }
  return false;
}

function isImageBuffer(buffer) {
  if (!buffer || buffer.length < 4) return false;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true; // jpeg
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true; // png
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return true;
  if (buffer.toString('ascii', 0, 4) === 'GIF8') return true;
  return false;
}

async function api(endpoint, params) {
  if (!API_KEY) throw new Error('The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(API_BASE + '/' + endpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set('api_key', API_KEY);
  const response = await fetch(url, {
    headers: { accept: 'application/json, audio/*, video/*, application/octet-stream', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(endpoint === 'search' ? 35000 : 90000)
  });
  if (!response.ok) throw new Error('ShaggyTech API HTTP ' + response.status);
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('json') || type.includes('text/plain')) {
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('The API did not return a valid JSON response.'); }
    if (data?.success === false || data?.result?.success === false || data?.status === false) {
      throw new Error(clean(data.message || data.error || data.result?.message || 'API request failed', 220));
    }
    return { data, buffer: null, type };
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_BYTES) throw new Error('The API media exceeds the size limit.');
  return { data: null, buffer, type };
}

// --- Supun YouTube (batch 51: PRIMARY source) ------------------------------
// Endpoints (live-probed Dec 25): /youtube/search, /ytmp3/dl,
// /ytmp4/dl. The download JSON is `result.downloads[]` with
// { quality, ext, size, success, downloadUrl } — the googlevideo
// links expire, so they are fetched immediately, never cached.
// Audio arrives as .weba (Opus in WebM); deliver() sends audio as
// audio/mpeg + .mp3, so it is transcoded first (libmp3lame).
async function supunFetch(endpoint, params) {
  if (!SUPUN_KEY) throw new Error('The SUPUN_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(SUPUN_BASE + '/' + endpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set('apikey', SUPUN_KEY);
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('Supun API HTTP ' + response.status);
  const data = await response.json().catch(() => null);
  if (!data || data.success === false || data.status === false) {
    throw new Error(clean(data?.message || data?.error || 'Supun API request failed', 220));
  }
  return data;
}
async function supunSearch(q) {
  const data = await supunFetch('youtube/search', { q, limit: '5' });
  const results = parseResults(data);
  if (!results.length) throw new Error('Supun search returned no results.');
  return results;
}
function pickSupunDownload(data, wantQuality) {
  const list = Array.isArray(data?.result?.downloads) ? data.result.downloads : [];
  if (!list.length) return null;
  const want = String(wantQuality || '').toLowerCase();
  const exact = list.find(d => d?.success === true && String(d.quality || '').toLowerCase() === want);
  if (exact) return exact;
  return list.find(d => d?.success === true) || null;
}
async function supunDownload(source, kind, quality) {
  const endpoint = kind === 'audio' ? 'ytmp3/dl' : 'ytmp4/dl';
  const q = kind === 'audio' ? '128' : (String(quality || '720p').replace(/[^0-9]/g, '') || '720') + 'p';
  const data = await supunFetch(endpoint, { url: source, quality: q });
  const entry = pickSupunDownload(data, q);
  if (!entry?.downloadUrl) throw new Error('Supun returned no download link.');
  const response = await fetch(entry.downloadUrl, {
    headers: { accept: kind === 'audio' ? 'audio/*,application/octet-stream,*/*' : 'video/mp4,application/octet-stream,*/*', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error('Supun media host HTTP ' + response.status);
  if (new URL(response.url || entry.downloadUrl).protocol !== 'https:') throw new Error('Unsafe media redirect blocked.');
  let buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_BYTES) throw new Error('Supun media is empty or exceeds the size limit.');
  if (kind === 'audio' && !isMp3Buffer(buffer)) buffer = await toMp3(buffer);
  return { buffer, type: kind === 'audio' ? 'audio/mpeg' : 'video/mp4' };
}
function isMp3Buffer(buffer) {
  if (!buffer || buffer.length < 4) return false;
  if (buffer.toString('ascii', 0, 3) === 'ID3') return true;
  return buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
}

// --- per-source trace (batch 55) ------------------------------------------
// The Dec 26 11:59/12:01 live failure proved the old logs are not enough:
// song AND video both died with the API-neutral "Could not download that
// song/video right now" while every source works from this VM (Supun
// search 200/2.4s + ytmp3 200/3.2s + googlevideo 206, ytdl-lite search
// 1.4s + ytmp3 9.4s, all probed Dec 26). The next live failure must NAME
// the failing source + step instead of hiding behind "try again in a
// bit": every source attempt records { stage, source, ms, ok, status,
// detail }, and directDownload logs ONE summary line on total failure.
// The user-facing reply stays API-neutral; this log is console-only.
function httpStatusOf(err) {
  const m = String(err?.message || err || '').match(/HTTP (\d{3})/);
  return m ? Number(m[1]) : null;
}
function newYtTrace(kind, input) {
  return { kind, input: String(input || '').slice(0, 80), startedAt: Date.now(), attempts: [] };
}
function traceAttempt(trace, stage, source, startedAt, err) {
  if (!trace) return;
  trace.attempts.push({
    stage, source, ms: Date.now() - startedAt, ok: !err,
    status: err ? httpStatusOf(err) : 200,
    detail: err ? String(err?.message || err).slice(0, 160) : 'ok',
  });
}
function traceSummary(trace) {
  if (!trace) return;
  const parts = trace.attempts.map(a =>
    `${a.stage}:${a.source}=${a.ok ? 'ok' : 'FAIL' + (a.status ? ' HTTP ' + a.status : '')}/${a.ms}ms${a.ok ? '' : ' ' + a.detail}`);
  console.log(`[YT TRACE] ${trace.kind} "${trace.input}" FAILED (${Date.now() - trace.startedAt}ms): ${parts.join(' | ') || 'no source was tried'}`);
}

// Batch 55 — every ffmpeg spawn gets a kill timeout. The three converters
// below used to await the child forever: a hung ffmpeg on the runner
// stalls the request with NO reply at all (no error, no fallback, the
// user just waits). A timeout rejects, so the chain falls through to the
// next source (toMp3) or the original file (transcodeVideo).
const FFMPEG_TIMEOUT_MS = 120000;
export function spawnWithTimeout(cmd, args, label, timeoutMs = FFMPEG_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(label + ' timed out after ' + Math.round(timeoutMs / 1000) + 's'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stderr.on('data', d => { err = (err + d.toString()).slice(-1500); });
    child.once('error', e => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    child.once('close', code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(label + ' failed: ' + clean(err, 220)));
    });
  });
}
async function toMp3(buffer) {
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg binary unavailable.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-yt-'));
  const input = path.join(dir, 'audio.weba');
  const output = path.join(dir, 'audio.mp3');
  try {
    await fs.writeFile(input, buffer);
    await spawnWithTimeout(ffmpeg, ['-y', '-v', 'error', '-i', input, '-vn', '-c:a', 'libmp3lame', '-q:a', '4', output], 'MP3 conversion');
    const out = await fs.readFile(output);
    if (!out.length || out.length > MAX_BYTES) throw new Error('Converted MP3 is empty or exceeds 120 MB.');
    return out;
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// --- ytdl-lite (batch 53: NEW PRIMARY download source) ------------------
// ytdl-lite 1.0.2 — thin client over ytdl-neww.vercel.app/api/v2 (a
// third-party Vercel API, same trust class as Supun/DKX: it returns
// tokenized links that expire, so they are fetched immediately, never
// cached). Live-probed Dec 26 from this VM: ytmp3(url,'128') -> real
// MP3_128 in 19.3s, ytmp4(url,'720') -> real 720p MP4 in 11.2s. It is
// SLOWER than Supun (~3.6s) but needs NO key, so it is the new first
// try: ytdl-lite -> Supun -> ShaggyTech. Search stays Supun-first.
let ytdlLiteImpl = null;
export function __setYtdlLite(mock) { ytdlLiteImpl = mock; }
async function fetchYtdlMedia(url, kind) {
  const response = await fetch(url, {
    headers: { accept: kind === 'audio' ? 'audio/*,application/octet-stream,*/*' : 'video/mp4,application/octet-stream,*/*', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error('ytdl-lite media host HTTP ' + response.status);
  if (new URL(response.url || url).protocol !== 'https:') throw new Error('Unsafe media redirect blocked.');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_BYTES) throw new Error('ytdl-lite media is empty or exceeds the size limit.');
  if (kind === 'audio' && !isMp3Buffer(buffer)) return toMp3(buffer);
  return buffer;
}
async function ytdlLiteDownload(source, kind, quality) {
  const lib = ytdlLiteImpl || await import('ytdl-lite');
  if (kind === 'audio') {
    // Batch 55: ytdl-lite's own default timeout is 30s and the Dec 26
    // probe took 19.3s for ytmp3 — tight on a slow runner. Give the
    // primary source 60s per attempt (the lib supports opts.timeout).
    const out = await lib.ytmp3(source, '128', { timeout: 60000 });
    if (!out?.downloadUrl) throw new Error('ytdl-lite returned no download link.');
    return { buffer: await fetchYtdlMedia(out.downloadUrl, 'audio'), type: 'audio/mpeg' };
  }
  const q = String(quality || '720p').toLowerCase();
  const qArg = q === 'best' ? 'best' : (q.replace(/[^0-9]/g, '') || '720');
  const out = await lib.ytmp4(source, qArg, { timeout: 60000 });
  if (!out?.downloadUrl) throw new Error('ytdl-lite returned no download link.');
  return { buffer: await fetchYtdlMedia(out.downloadUrl, 'video'), type: 'video/mp4' };
}

async function downloadMedia(source, kind, quality, trace) {
  // Batch 58 — fail fast with a NAMED error if the caller passed no
  // video URL (batch 50's Eli direct path did exactly that for every
  // search-by-name request: ytdl-lite then threw its own "A YouTube
  // URL or search query is required" and Supun was called with
  // url=undefined and 500'd). A missing source must never reach an API.
  if (!source || typeof source !== 'string' || !/^https?:\/\//i.test(source)) {
    throw new Error('No video URL from search result.');
  }
  // Batch 53: ytdl-lite FIRST, Supun second, ShaggyTech last-resort. A
  // failure from one source tries the next — it never ends the request
  // on the first failure. When every configured source fails, the last
  // error is the honest result.
  const t = trace || newYtTrace(kind === 'audio' ? 'song' : 'video', source);
  let startedAt = Date.now();
  try {
    const lite = await ytdlLiteDownload(source, kind, quality);
    if (isImageBuffer(lite.buffer) || !isMediaBuffer(lite.buffer, kind)) throw new Error('ytdl-lite returned a file that is not a valid ' + kind + ' file.');
    traceAttempt(t, 'download', 'ytdl-lite', startedAt, null);
    return lite;
  } catch (e) {
    traceAttempt(t, 'download', 'ytdl-lite', startedAt, e);
    console.log('[YT YTDL] download failed, trying Supun:', e?.message || e);
    if (!SUPUN_KEY && !API_KEY) throw e;
  }
  // Batch 51: Supun second, ShaggyTech last-resort. A 502/504 from one
  // source tries the next — it never ends the request on the first
  // failure. When no Supun key is configured the ShaggyTech path is
  // the only one, and its error is the honest result.
  if (SUPUN_KEY) {
    startedAt = Date.now();
    try {
      const sup = await supunDownload(source, kind, quality);
      if (isImageBuffer(sup.buffer) || !isMediaBuffer(sup.buffer, kind)) throw new Error('Supun returned a file that is not a valid ' + kind + ' file.');
      traceAttempt(t, 'download', 'supun', startedAt, null);
      return sup;
    } catch (e) {
      traceAttempt(t, 'download', 'supun', startedAt, e);
      console.log('[YT SUPUN] download failed, trying ShaggyTech:', e?.message || e);
      if (!API_KEY) throw e;
    }
  }
  startedAt = Date.now();
  try {
    const result = await api(kind === 'audio' ? 'mp3' : 'mp4', { url: source });
    if (result.buffer) {
      // The API answered with raw media bytes: verify they are really media,
      // not an image the endpoint returned by mistake.
      if (isImageBuffer(result.buffer) || !isMediaBuffer(result.buffer, kind)) throw new Error('The API returned a file that is not a valid ' + kind + ' file.');
      traceAttempt(t, 'download', 'shaggytech', startedAt, null);
      return result;
    }
    const link = findMediaUrl(result.data, kind);
    if (!link) throw new Error('No media download URL found in the API response.');
    const response = await fetch(link, {
      headers: { accept: kind === 'audio' ? 'audio/*,application/octet-stream,*/*' : 'video/mp4,application/octet-stream,*/*',
        'user-agent': 'Mozilla/5.0 ZeroMD/1.0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(180000)
    });
    if (!response.ok) throw new Error('Media host HTTP ' + response.status);
    if (new URL(response.url || link).protocol !== 'https:') throw new Error('Unsafe media redirect blocked.');
    const type = (response.headers.get('content-type') || '').toLowerCase();
    if (type.includes('text/html') || type.includes('json')) throw new Error('Media host returned a webpage instead of a media file.');
    if (type.startsWith('image/')) throw new Error('Media host returned an image instead of a ' + kind + ' file.');
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_BYTES) throw new Error('Media file exceeds the 120 MB limit.');
    if (!response.body) throw new Error('Empty media response.');
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      const b = Buffer.from(chunk);
      total += b.length;
      if (total > MAX_BYTES) throw new Error('Media file exceeds the 120 MB limit.');
      chunks.push(b);
    }
    const buffer = Buffer.concat(chunks, total);
    if (buffer.length < 128) throw new Error('Downloaded media file is invalid.');
    // Never send a thumbnail as a "video": a JPEG fed to FFmpeg becomes a
    // 1-frame 0.04s clip. Fail loudly instead.
    if (isImageBuffer(buffer)) throw new Error('The download link returned an image instead of a ' + kind + ' file. Please try another quality.');
    if (!isMediaBuffer(buffer, kind)) throw new Error('The downloaded file is not a valid ' + kind + ' file.');
    traceAttempt(t, 'download', 'shaggytech', startedAt, null);
    return { buffer, type };
  } catch (e) {
    traceAttempt(t, 'download', 'shaggytech', startedAt, e);
    throw e;
  }
}

async function makeVoice(buffer) {
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg binary unavailable.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-yt-'));
  const input = path.join(dir, 'audio.mp3');
  const output = path.join(dir, 'voice.ogg');
  try {
    await fs.writeFile(input, buffer);
    await spawnWithTimeout(ffmpeg, ['-y', '-v', 'error', '-i', input, '-vn',
      '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1',
      '-application', 'voip', output], 'Audio conversion');
    return await fs.readFile(output);
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function fetchThumbnail(url) {
  if (!url) return null;
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { accept: 'image/*', 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' } });
    if (!response.ok || !(response.headers.get('content-type') || '').toLowerCase().startsWith('image/')) return null;
    const size = Number(response.headers.get('content-length') || 0);
    if (size > 6 * 1024 * 1024) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.length && buffer.length <= 6 * 1024 * 1024 ? buffer : null;
  } catch { return null; }
}
function youtubeThumbnail(url) {
  const normalized = youtubeUrl(url);
  if (!normalized) return '';
  const id = new URL(normalized).searchParams.get('v');
  return 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg';
}
async function transcodeVideo(buffer, quality) {
  // Last line of defence against the 0.01s-video bug: a still image fed to
  // FFmpeg produces a 1-frame clip. Refuse it here instead of sending it.
  if (isImageBuffer(buffer) || !isMediaBuffer(buffer, 'video')) throw new Error('Source file is not a valid video file.');
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg binary unavailable.');
  const heights = { '360p': 360, '480p': 480, '720p': 720, '1080p': 1080 };
  const height = heights[quality] || 720;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-yt-'));
  const input = path.join(dir, 'input.media');
  const output = path.join(dir, 'output.mp4');
  try {
    await fs.writeFile(input, buffer);
    await spawnWithTimeout(ffmpeg, ['-y', '-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=-2:\'min(ih,' + height + ')\'', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', '-f', 'mp4', output], 'MP4 conversion');
    const converted = await fs.readFile(output);
    if (!converted.length || converted.length > MAX_BYTES) throw new Error('Converted MP4 is empty or exceeds 120 MB.');
    return converted;
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

function setSession(ctx, data) {
  const key = getPluginSessionKey(ctx);
  const s = { ...data, flowId: Number.isInteger(data?.flowId) ? data.flowId : ++flowSequence, at: Date.now(), promptId: null, busy: false };
  sessions.set(key, s);
  rememberMenuFlow(ctx, s);
  for (const [k, v] of sessions) if (Date.now() - v.at > TTL) sessions.delete(k);
  return s;
}
function getSession(ctx) {
  const key = getPluginSessionKey(ctx);
  const s = sessions.get(key);
  if (!s || Date.now() - s.at > TTL) { sessions.delete(key); return null; }
  return s;
}
// SECOND-TAP SAFE (see SECOND-TAP-AUDIT.md): one stable flowId per flow.
// Stage transitions keep the same flowId — rotating it on every stage was
// the bug (buttons carry the old id, onMessage silently returned false).
// Flow snapshots are keyed by flowId (cinesubz.js rememberMenuFlow
// pattern); button ids are self-describing (tiktok.js style), so a tap on
// ANY card of a flow resolves its own item — no session is ever deleted
// after a download, and busy is ALWAYS reset in a finally.
// MULTI-SELECTION (the busy fix): a download must NOT block the whole
// flow. `busy` is only for navigation (sending the next card, which is
// fast). Downloads are tracked per-action in `inFlightDownloads` — only
// the SAME download action is deduped, so the user can tap another
// result/format/quality while one download is still running. Without
// this, a slow video download held `busy` for minutes and every other
// tap on the menu was silently swallowed (the "no response" bug).
const inFlightDownloads = new Set(); // `${flowId}:${action}` currently downloading
const menuFlows = new Map(); // chat key -> Map(flowId -> flow snapshot)
let flowSequence = 0;
function rememberMenuFlow(ctx, session) {
  if (!session || !Number.isInteger(session.flowId)) return;
  const key = getPluginSessionKey(ctx);
  let flows = menuFlows.get(key);
  if (!flows) menuFlows.set(key, flows = new Map());
  flows.set(session.flowId, { ...session, busy: false, at: Date.now() });
  for (const [id, flow] of flows) if (Date.now() - flow.at > TTL) flows.delete(id);
  while (flows.size > 30) flows.delete(flows.keys().next().value);
}
function getMenuFlow(ctx, flowId) {
  const flows = menuFlows.get(getPluginSessionKey(ctx));
  const flow = flows?.get(Number(flowId));
  if (!flow || Date.now() - flow.at > TTL) { flows?.delete(Number(flowId)); return null; }
  return flow;
}
function updateMenuFlow(ctx, flowId, patch) {
  const flows = menuFlows.get(getPluginSessionKey(ctx));
  const flow = flows?.get(Number(flowId));
  if (flow) flows.set(Number(flowId), { ...flow, ...patch, at: Date.now() });
}
function recordPrompt(ctx, flow, sent) {
  const id = sent?.key?.id;
  if (!id) return;
  updateMenuFlow(ctx, flow.flowId, { promptId: id });
  const current = getSession(ctx);
  if (current?.flowId === flow.flowId) current.promptId = id;
}
// Resolve the item a button refers to. Buttons are self-describing and
// carry a 1-based result index; idx 0 (or no results) means the flow's own
// direct-URL item. This makes every card tappable even after the flow
// moved on — the old card still delivers its own item.
function itemFor(s, idx) {
  const r = s.results?.[idx - 1];
  if (r) return { source: r.url, title: r.title, channel: r.channel, duration: r.duration, views: r.views, ago: r.ago || '', thumbnail: r.thumbnail || youtubeThumbnail(r.url) };
  if ((idx === 0 || !s.results) && s.source) {
    return { source: s.source, title: s.title, channel: s.channel, duration: s.duration, views: s.views, ago: s.ago || '', thumbnail: s.thumbnail || youtubeThumbnail(s.source) };
  }
  return null;
}
const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
const boldFont = (t) => String(t || '').replace(/[A-Za-z0-9]/g, (c) => {
  const code = c.charCodeAt(0);
  if (code >= 65 && code <= 90) return String.fromCodePoint(0x1D5D4 + code - 65);
  if (code >= 97 && code <= 122) return String.fromCodePoint(0x1D5EE + code - 97);
  return String.fromCodePoint(0x1D7EC + code - 48);
});
const metaLine = (v) => [v.channel ? '👤 *' + v.channel + '*' : '', v.duration ? '⏱️ *' + v.duration + '*' : '', v.views ? '👁️ *' + v.views + '*' : ''].filter(Boolean).join('  •  ');

async function sendCard(ctx, flow, item, body, buttons) {
  const thumbnail = await fetchThumbnail(item?.thumbnail || (item?.source ? youtubeThumbnail(item.source) : ''));
  const nativeFlow = buttons.map(b => ({ text: b.text, id: 'yt:' + flow.flowId + ':' + b.id }));
  let sent;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid,
      { ...(thumbnail ? { image: thumbnail, mimetype: 'image/jpeg', caption: body } : { text: body }), footer: FOOTER, nativeFlow },
      { quoted: ctx.m });
  } catch (error) {
    console.warn('[YT CARD] Card failed; retrying text buttons:', error?.message || error);
    sent = await ctx.sock.sendMessage(ctx.jid, { text: body, footer: FOOTER, nativeFlow }, { quoted: ctx.m });
  }
  recordPrompt(ctx, flow, sent);
  return sent;
}
async function sendList(ctx, flow, item, body, rows, title, button) {
  const thumbnail = await fetchThumbnail(item?.thumbnail || (item?.source ? youtubeThumbnail(item.source) : ''));
  const nativeFlow = [{ text: button, sections: [{ title, rows: rows.map(row => ({
    id: 'yt:' + flow.flowId + ':' + row.id, title: clean(row.title, 24), description: clean(row.description || '', 72)
  })) }] }];
  let sent;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid,
      { ...(thumbnail ? { image: thumbnail, mimetype: 'image/jpeg', caption: body } : { text: body }), footer: FOOTER, nativeFlow },
      { quoted: ctx.m });
  } catch (error) {
    console.warn('[YT LIST] Card failed; retrying text list:', error?.message || error);
    sent = await ctx.sock.sendMessage(ctx.jid, { text: body, footer: FOOTER, nativeFlow }, { quoted: ctx.m });
  }
  recordPrompt(ctx, flow, sent);
  return sent;
}
// Carousel search results. Returns the sent message, or null when the
// carousel could not be shown (too few thumbnails, or the client/library
// rejected it) — the caller then falls back to the native list.
async function sendResultsCarousel(ctx, flow, input, results) {
  const thumbs = await Promise.all(results.map(v => fetchThumbnail(v.thumbnail || youtubeThumbnail(v.url))));
  const cards = [];
  results.forEach((v, i) => {
    const image = thumbs[i];
    if (!image) return;
    cards.push(carouselCard({
      image,
      caption: '🎬 *' + clean(v.title, 70) + '*\n' + (metaLine(v) || '👤 *YouTube*'),
      buttonText: '▶ Select',
      buttonId: 'yt:' + flow.flowId + ':result:' + (i + 1)
    }));
  });
  if (cards.length < 2) return null;
  const body = [
    '╭━━━〔 🔎 ' + boldFont('YOUTUBE SEARCH') + ' 〕━━━╮', '',
    '🎵 *' + clean(input, 90) + '*',
    '📦 *' + results.length + ' results found*', '',
    '👉 *Swipe the cards and tap Select:*'
  ].join('\n');
  const sent = await sendCarousel(ctx.sock, ctx.jid, { body, footer: FOOTER, cards }, ctx.m);
  if (!sent) return null;
  recordPrompt(ctx, flow, sent);
  return sent;
}
async function react(ctx, emoji) {
  // Direct mode (Eli-routed, batch 50): zero emoji reacts — only the
  // Complete sticker (✅) may fire. Standalone flows pass
  // direct=undefined, so their reacts are unchanged.
  if (ctx.direct && emoji !== '✅') return;
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key); return; }
  try { await ctx.sock.sendMessage(ctx.jid, { react: { text: emoji, key: ctx.m.key } }); } catch {}
}
function kindCard(ctx, flow, item, idx) {
  const body = [
    '╭━━━〔 🎧 ' + boldFont('YOUTUBE DOWNLOAD') + ' 〕━━━╮', '',
    '🎬 *' + item.title + '*',
    metaLine(item) || '🔗 *YouTube*', '',
    '👇 *Choose what you want:*'
  ].join('\n');
  return sendCard(ctx, flow, item, body, [
    { id: 'kind:' + idx + ':audio', text: '🎵 Audio' },
    { id: 'kind:' + idx + ':video', text: '🎬 Video' }
  ]);
}

// SONG DL card — bold labels, code values, italic hint. The footer is NOT
// a body line: it is the shared native FOOTER constant below
// (`ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ`), sent as the message's `footer:` field by
// sendCard/sendList/carousel — once per card, never repeated in the body.
// Three delivery buttons: Voice Note (ptt), Audio (regular audio),
// Document (MP3 document).
function songInfoCard(ctx, flow, item, idx) {
  const lines = [
    '╭━━━〔 🎶 ' + boldFont('SONG DL') + ' 〕━━━╮', '',
    '🎵 *Title:* `' + item.title + '`'
  ];
  if (item.duration) lines.push('⏱️ *Time:* `' + item.duration + '`');
  if (item.views) lines.push('👁️ *Views:* `' + item.views + '`');
  if (item.ago) lines.push('🌐 *Ago:* `' + item.ago + '`');
  if (item.channel) lines.push('👤 *Channel:* `' + item.channel + '`');
  lines.push('🔗 *Url:* ' + item.source, '', '_Pick a format below to download_');
  return sendCard(ctx, flow, item, lines.join('\n'), [
    { id: 'dl:' + idx + ':audio:voice', text: '🎙️ Voice Note' },
    { id: 'dl:' + idx + ':audio:audio', text: '🎵 Audio' },
    { id: 'dl:' + idx + ':audio:document', text: '📄 Document' }
  ]);
}
// VIDEO DL card — same style as the song card: bold labels, code values,
// italic hint. Footer is the shared native FOOTER constant (see the song
// card comment), not a body line. 'options' opens the quality card; 'menu'
// replies with the .yt help card (handled in onMessage).
function videoInfoCard(ctx, flow, item, idx) {
  const lines = [
    '╭━━━〔 🎥 ' + boldFont('VIDEO DL') + ' 〕━━━╮', '',
    '🎵 *Title:* `' + item.title + '`'
  ];
  if (item.duration) lines.push('⏱️ *Time:* `' + item.duration + '`');
  if (item.views) lines.push('👁️ *Views:* `' + item.views + '`');
  if (item.ago) lines.push('🌐 *Ago:* `' + item.ago + '`');
  if (item.channel) lines.push('👤 *Channel:* `' + item.channel + '`');
  lines.push('🔗 *Url:* ' + item.source, '', '_Tap Select Options to choose a quality_');
  return sendCard(ctx, flow, item, lines.join('\n'), [
    { id: 'dl:' + idx + ':video:options', text: '📋 Select Options' },
    { id: 'dl:' + idx + ':video:menu', text: '🏠 Main Menu' }
  ]);
}
function qualityCard(ctx, flow, item, idx) {
  return sendCard(ctx, flow, item, [
    '╭━━━〔 🎬 ' + boldFont('VIDEO QUALITY') + ' 〕━━━╮', '',
    '🎬 *' + item.title + '*', metaLine(item), '',
    '👇 *Choose output quality:*'
  ].filter(Boolean).join('\n'), ['360p', '480p', '720p', '1080p'].map(q => ({ id: 'quality:' + idx + ':' + q, text: '🎞️ ' + q })));
}
function resultsCard(ctx, flow, input, results) {
  const lines = results.map((v, i) =>
    '*' + (i + 1) + '.* 🎬 *' + clean(v.title, 70) + '*\n' +
    '     ' + (metaLine(v) || '👤 *YouTube*'));
  const body = [
    '╭━━━〔 🔎 ' + boldFont('YOUTUBE SEARCH') + ' 〕━━━╮', '',
    '🎵 *' + clean(input, 90) + '*',
    '📦 *' + results.length + ' results found*', '',
    lines.join('\n\n'), '',
    '👇 *Select a result below:*'
  ].join('\n');
  const rows = results.map((v, i) => ({
    id: 'result:' + (i + 1), title: (i + 1) + '. ' + v.title, description: [v.channel, v.duration].filter(Boolean).join(' • ')
  }));
  return sendList(ctx, flow, results[0], body, rows, '🎬 SEARCH RESULTS', '🎬 SELECT VIDEO');
}
const ytHelpText = (ctx) => [
  '╭━━━〔 🎧 ' + boldFont('YOUTUBE') + ' 〕━━━╮', '',
  '🔎 *Search:* `' + ctx.prefix + 'yt <song or video name>`',
  '🔗 *URL:* `' + ctx.prefix + 'yt https://youtu.be/VIDEO_ID`', '',
  '🎵 *Direct audio:* `' + ctx.prefix + 'song <name / URL>`',
  '🎬 *Direct video:* `' + ctx.prefix + 'video <name / URL>`', '',
  'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ'
].join('\n');
// Reaction-only progress: no SEARCHING / DOWNLOADING messages any more.
// ⏳ while working, ✅ when the file is sent, ❌ + error box on failure.
async function deliver(ctx, s, kind, format, trace) {
  await react(ctx, '⏳');
  const media = await downloadMedia(s.source, kind, s.quality || (kind === 'audio' ? '128' : '720p'), trace);
  const name = clean(s.title, 80).replace(/[\\/:*?"<>|]/g, '_') || 'youtube-media';
  const caption = '🎬 *' + s.title + '*\n' + (metaLine(s) ? metaLine(s) + '\n' : '') + '\nᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
  if (kind === 'audio' && format === 'voice') {
    const voice = await makeVoice(media.buffer);
    await ctx.sock.sendMessage(ctx.jid, { audio: voice, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: ctx.m });
  } else if (kind === 'audio' && format === 'audio') {
    // Regular audio message (plays inline, NOT a voice note).
    await ctx.sock.sendMessage(ctx.jid, { audio: media.buffer, mimetype: 'audio/mpeg', fileName: name + '.mp3', caption, ptt: false }, { quoted: ctx.m });
  } else if (kind === 'audio') {
    await ctx.sock.sendMessage(ctx.jid, { document: media.buffer, mimetype: 'audio/mpeg', fileName: name + '.mp3', caption }, { quoted: ctx.m });
  } else {
    let compatible;
    const transcodeAt = Date.now();
    try {
      compatible = await transcodeVideo(media.buffer, s.quality || '720p');
      traceAttempt(trace, 'transcode', 'ffmpeg', transcodeAt, null);
    } catch (e) {
      traceAttempt(trace, 'transcode', 'ffmpeg', transcodeAt, e);
      console.warn('[YT TRANSCODE] Falling back to original file:', e?.message || e); compatible = media.buffer;
    }
    if (format === 'video') {
      await ctx.sock.sendMessage(ctx.jid, { video: compatible, mimetype: 'video/mp4', fileName: name + '.mp4', caption }, { quoted: ctx.m });
    } else {
      await ctx.sock.sendMessage(ctx.jid, { document: compatible, mimetype: 'video/mp4', fileName: name + '.mp4', caption }, { quoted: ctx.m });
    }
  }
  await react(ctx, '✅');
}
// --- ytdl-lite search (batch 54: the keyless middle source) ----------------
// ytdl-lite 1.0.2 exports `search(q, limit)` (live-probed Dec 26 from
// this VM: 'kusum asana' -> the exact song, video XYjhP3Sya48, in
// ~2.5s, no key). Its result shape parses through the same
// parseResults() Supun's does. The title can carry mojibake from the
// upstream (a display-only wart — the videoId/URL is what matters).
async function ytdlLiteSearch(q) {
  const lib = ytdlLiteImpl || await import('ytdl-lite');
  // Batch 55: search(query, opts) — the 2nd arg is an OPTS object, not a
  // limit number. The old `search(q, 5)` worked only by accident (limit
  // defaulted to 10). Pass the real opts, with the same 60s timeout as
  // the download calls (the lib default is 30s).
  const results = await lib.search(q, { limit: 5, timeout: 60000 });
  const parsed = parseResults(results);
  if (!parsed.length) throw new Error('ytdl-lite search returned no results.');
  return parsed;
}
async function searchYouTube(ctx, input, trace) {
  await react(ctx, '🔎');
  const t = trace || newYtTrace('search', input);
  // Batch 54: Supun FIRST (fast, ~2s), ytdl-lite second (keyless —
  // the Dec 26 live 502 proved the old Supun -> ShaggyTech chain dies
  // the moment Supun fails on the runner), ShaggyTech last-resort.
  // A 502/504 from one source tries the next — it never ends the
  // request on the first failure.
  if (SUPUN_KEY) {
    let startedAt = Date.now();
    try {
      const results = await supunSearch(input);
      traceAttempt(t, 'search', 'supun', startedAt, null);
      return results;
    } catch (e) {
      traceAttempt(t, 'search', 'supun', startedAt, e);
      console.log('[YT SUPUN] search failed, trying ytdl-lite:', e?.message || e);
    }
  }
  let startedAt = Date.now();
  try {
    const results = await ytdlLiteSearch(input);
    traceAttempt(t, 'search', 'ytdl-lite', startedAt, null);
    return results;
  } catch (e) {
    traceAttempt(t, 'search', 'ytdl-lite', startedAt, e);
    console.log('[YT YTDL] search failed, trying ShaggyTech:', e?.message || e);
    if (!API_KEY) throw e;
  }
  startedAt = Date.now();
  try {
    const response = await api('search', { q: input });
    if (!response.data) throw new Error('Search API returned media instead of JSON.');
    const results = parseResults(response.data);
    traceAttempt(t, 'search', 'shaggytech', startedAt, results.length ? null : new Error('ShaggyTech search returned no results.'));
    return results;
  } catch (e) {
    traceAttempt(t, 'search', 'shaggytech', startedAt, e);
    throw e;
  }
}
async function directDownload(ctx, input, kind) {
  const label = kind === 'audio' ? '🎵 ' + boldFont('SONG DOWNLOADER') : '🎬 ' + boldFont('VIDEO DOWNLOADER');
  if (!input) return ctx.reply('╭━━━〔 ' + label + ' 〕━━━╮\n\n' +
    (kind === 'audio'
      ? '🎵 *By name:* `' + ctx.prefix + 'song <song name>`\n🔗 *By URL:* `' + ctx.prefix + 'song https://youtu.be/VIDEO_ID`'
      : '🎬 *By name:* `' + ctx.prefix + 'video <video name>`\n🔗 *By URL:* `' + ctx.prefix + 'video https://youtu.be/VIDEO_ID`') +
    '\n\nᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ');
  // Batch 53: no key guard here — ytdl-lite needs no key, so a direct
  // URL download works even with neither key configured; a name search
  // still needs a key (search stays Supun-first) and fails honestly
  // inside searchYouTube when none is set.
  // Batch 55: one trace per direct request — search + download attempts
  // for every source, so the runner log names the failing source + step
  // on total failure (see traceSummary).
  const trace = newYtTrace(kind, input);
  try {
    // Direct mode (Eli-routed, batch 50): NO info card, NO search
    // carousel, NO quality menu — auto-pick and deliver the file.
    //   URL -> that video/song directly.
    //   search text -> first result directly.
    //   audio -> regular audio message ('audio'); video -> playable
    //     video ('video'). Quality from Eli's parsed intent:
    //     'hd' -> 1080p, 'low' -> 360p, none mentioned -> 720p
    //     (the standalone default). Standalone .song/.video/.yt never
    //     set ctx.direct, so their flows are unchanged.
    if (ctx.direct) {
      const quality = ctx.eliIntent?.quality === 'hd' ? '1080p'
        : ctx.eliIntent?.quality === 'low' ? '360p' : '720p';
      const direct = youtubeUrl(input);
      if (direct) {
        const item = { source: direct, title: kind === 'audio' ? 'YouTube Song' : 'YouTube Video', channel: '', duration: '', views: '', ago: '', thumbnail: youtubeThumbnail(direct), quality };
        // Batch 58 — `return await`, not bare `return`: a bare return
        // adopts the promise, so a deliver() rejection bypasses this
        // try/catch entirely — no [YT DIRECT], no [YT TRACE], and the
        // error surfaces in eli.js runDownstream instead (that is why
        // the user never sent a [YT TRACE] line for the Dec 26 failures:
        // it was never printed on this path).
        return await deliver(ctx, item, kind, kind === 'audio' ? 'audio' : 'video', trace);
      }
      if (/^https?:\/\//i.test(input)) return ctx.reply('❌ Please provide a valid YouTube URL.');
      const results = await searchYouTube(ctx, input, trace);
      if (!results.length) return ctx.reply('😕 *No results found.*\nTry another name.');
      // Batch 58 — parseResults() returns { ..., url } (field name `url`),
      // but deliver()/downloadMedia() read `s.source`. The old code spread
      // the result as-is, so source was ALWAYS undefined for a search-by-
      // name request: ytdl-lite rejected it ("A YouTube URL or search
      // query is required"), Supun got url=undefined (HTTP 500), and
      // ShaggyTech got undefined too — every Eli song/video by name
      // failed since batch 50 while URL downloads (built with
      // `source: direct`) worked. Map url -> source here, like the
      // standalone pick path does (yt.js:552).
      const first = { ...results[0], source: results[0].url, quality: results[0].quality || quality };
      return await deliver(ctx, first, kind, kind === 'audio' ? 'audio' : 'video', trace);
    }
    const direct = youtubeUrl(input);
    if (direct) {
      const item = { source: direct, title: kind === 'audio' ? 'YouTube Song' : 'YouTube Video', channel: '', duration: '', views: '', ago: '', thumbnail: youtubeThumbnail(direct) };
      const s = setSession(ctx, { ...item, stage: kind === 'audio' ? 'format' : 'videocard', kind });
      return kind === 'audio' ? songInfoCard(ctx, s, item, 0) : videoInfoCard(ctx, s, item, 0);
    }
    if (/^https?:\/\//i.test(input)) return ctx.reply('❌ Please provide a valid YouTube URL.');
    const results = await searchYouTube(ctx, input);
    if (!results.length) return ctx.reply('😕 *No results found.*\nTry another name.');
    const s = setSession(ctx, { stage: 'search', presetKind: kind, results });
    const shown = await sendResultsCarousel(ctx, s, input, results);
    if (shown) return shown;
    return resultsCard(ctx, s, input, results);
  } catch (e) {
    console.error('[YT DIRECT]', e?.stack || e);
    // Batch 55: the summary names every source tried + the step that
    // failed (search vs download vs transcode) — the next live failure
    // is diagnosable from the runner log alone.
    traceSummary(trace);
    await react(ctx, '❌');
    // Batch 54: Eli-routed (ctx.direct) failures are API-neutral — the
    // user must never see a backend's name or HTTP code (`ShaggyTech
    // API HTTP 502` was the Dec 26 live failure). The raw error stays
    // in the console log above for diagnosis. Standalone .song/.video
    // keep their existing error text.
    if (ctx.direct) {
      return ctx.reply(kind === 'audio'
        ? '❌ *Could not download that song right now.*\n_Please try again in a bit._'
        : '❌ *Could not download that video right now.*\n_Please try again in a bit._');
    }
    return ctx.reply('❌ *Download failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

const ytPlugin = {
  name: 'yt',
  aliases: ['youtube', 'ytdl', 'ytsearch'],
  desc: 'Search YouTube and download audio or video with buttons',
  category: 'media',
  ownerOnly: false,

  async run(ctx) {
    const input = clean(ctx.text, 240);
    if (!input) return ctx.reply(ytHelpText(ctx));
    if (!API_KEY && !SUPUN_KEY) return ctx.reply('⚠️ Neither the SHAGGY_API_KEY nor the SUPUN_API_KEY GitHub Actions Secret is configured.');
    const direct = youtubeUrl(input);
    if (direct) {
      const item = { source: direct, title: 'YouTube Media', channel: '', duration: '', views: '', ago: '', thumbnail: youtubeThumbnail(direct) };
      const s = setSession(ctx, { ...item, stage: 'kind' });
      return kindCard(ctx, s, item, 0);
    }
    if (/^https?:\/\//i.test(input)) return ctx.reply('❌ Please provide a valid YouTube URL.');
    try {
      const results = await searchYouTube(ctx, input);
      if (!results.length) return ctx.reply('😕 *No results found.*\nTry another search term.');
      const s = setSession(ctx, { stage: 'search', results });
      const shown = await sendResultsCarousel(ctx, s, input, results);
      if (shown) return shown;
      return resultsCard(ctx, s, input, results);
    } catch (e) {
      console.error('[YT SEARCH]', e?.message || e);
      await react(ctx, '❌');
      return ctx.reply('❌ *YouTube search failed*\n' + clean(e?.message || 'Unknown error', 220));
    }
  },

  async onMessage(ctx) {
    const match = String(ctx.text || '').trim().match(/^yt:(\d+):(.+)$/);
    if (!match) return false;
    const flowId = Number(match[1]);
    // Route by flowId through the flow snapshot — a tap on ANY card of a
    // flow finds its own snapshot, so old menus stay tappable. No promptId
    // pinning: a tap may quote any prompt of the flow (or none).
    let s = getMenuFlow(ctx, flowId);
    if (!s) {
      const current = getSession(ctx);
      if (current?.flowId === flowId) s = current;
    }
    if (!s) return false;
    const action = match[2];
    const key = getPluginSessionKey(ctx);

    // DOWNLOAD actions — multi-selection: these run WITHOUT holding the
    // flow `busy` flag, so the user can tap another result/format/quality
    // while a download is still running. Only the SAME download action is
    // deduped (inFlightDownloads); a different format or a different
    // result starts its own download in parallel.
    const dlAudio = action.match(/^dl:(\d+):audio:(voice|audio|document)$/);
    const dlVideo = action.match(/^dl:(\d+):video:(360p|480p|720p|1080p):(video|document)$/);
    if (dlAudio || dlVideo) {
      const dlKey = flowId + ':' + action;
      if (inFlightDownloads.has(dlKey)) {
        await ctx.reply('⏳ *Already downloading this one…*\nPlease wait, it will arrive shortly.');
        return true;
      }
      const m = dlAudio || dlVideo;
      const item = itemFor(s, Number(m[1]));
      if (!item) { await ctx.reply('❌ Invalid selection.'); return true; }
      inFlightDownloads.add(dlKey);
      try {
        if (dlAudio) await deliver(ctx, { ...item, kind: 'audio' }, 'audio', m[2]);
        else await deliver(ctx, { ...item, kind: 'video', quality: m[2] }, 'video', m[3]);
      } catch (e) {
        console.error('[YT DOWNLOAD]', e?.stack || e);
        await react(ctx, '❌');
        await ctx.reply('❌ *YouTube download failed*\n' + clean(e?.message || 'Unknown error', 220));
      } finally {
        inFlightDownloads.delete(dlKey);
      }
      return true;
    }

    // NAVIGATION actions (result / kind / options / menu / quality):
    // hold the flow `busy` flag only while the next card is being sent
    // (fast) — never across a download, so a download in flight does not
    // swallow these taps.
    if (s.busy) return true;
    updateMenuFlow(ctx, flowId, { busy: true });
    const current = getSession(ctx);
    if (current?.flowId === flowId) sessions.set(key, { ...current, busy: true, at: Date.now() });
    try {
      // Search result — stage-independent: the results live in the flow
      // snapshot, so tapping result 2 on the same carousel works even after
      // result 1 was already selected.
      if (action.startsWith('result:')) {
        const idx = Number(action.split(':')[1]);
        const item = itemFor(s, idx);
        if (!item) { await ctx.reply('❌ Invalid search selection.'); return true; }
        if (s.presetKind === 'audio') { await songInfoCard(ctx, s, item, idx); return true; }
        if (s.presetKind === 'video') { await videoInfoCard(ctx, s, item, idx); return true; }
        await kindCard(ctx, s, item, idx);
        return true;
      }
      let m = action.match(/^kind:(\d+):(audio|video)$/);
      if (m) {
        const idx = Number(m[1]);
        const item = itemFor(s, idx);
        if (!item) { await ctx.reply('❌ Invalid selection.'); return true; }
        if (m[2] === 'audio') await songInfoCard(ctx, s, item, idx);
        else await videoInfoCard(ctx, s, item, idx);
        return true;
      }
      m = action.match(/^dl:(\d+):video:(options|menu)$/);
      if (m) {
        const idx = Number(m[1]);
        const item = itemFor(s, idx);
        if (!item) { await ctx.reply('❌ Invalid selection.'); return true; }
        if (m[2] === 'options') await qualityCard(ctx, s, item, idx);
        else await ctx.reply(ytHelpText(ctx));
        return true;
      }
      m = action.match(/^quality:(\d+):(360p|480p|720p|1080p)$/);
      if (m) {
        const idx = Number(m[1]);
        const quality = m[2];
        const item = itemFor(s, idx);
        if (!item) { await ctx.reply('❌ Invalid selection.'); return true; }
        await sendCard(ctx, s, item, [
          '╭━━━〔 🎬 ' + boldFont('VIDEO DELIVERY') + ' 〕━━━╮', '',
          '🎬 *' + item.title + '*',
          '🎞️ *Quality:* *' + quality + '*', '',
          '👇 *Choose delivery format:*'
        ].join('\n'), [
          { id: 'dl:' + idx + ':video:' + quality + ':video', text: '▶️ Playable Video' },
          { id: 'dl:' + idx + ':video:' + quality + ':document', text: '📄 Video Document' }
        ]);
        return true;
      }
      return false;
    } catch (e) {
      console.error('[YT DOWNLOAD]', e?.stack || e);
      await react(ctx, '❌');
      await ctx.reply('❌ *YouTube download failed*\n' + clean(e?.message || 'Unknown error', 220));
      return true;
    } finally {
      // Busy is ALWAYS reset — no branch can stall later taps.
      updateMenuFlow(ctx, flowId, { busy: false });
      const cur = getSession(ctx);
      if (cur?.flowId === flowId && cur.busy) sessions.set(key, { ...cur, busy: false, at: Date.now() });
    }
  }
};

export { downloadMedia };

export default [
  ytPlugin,
  {
    name: 'song',
    aliases: ['mp3', 'ytaudio', 'play'],
    desc: 'Download a song directly as MP3 by name or YouTube URL',
    category: 'media',
    ownerOnly: false,
    async run(ctx) { return directDownload(ctx, clean(ctx.text, 240), 'audio'); }
  },
  {
    name: 'video',
    aliases: ['mp4', 'ytvideo'],
    desc: 'Download a video directly as MP4 by name or YouTube URL',
    category: 'media',
    ownerOnly: false,
    async run(ctx) { return directDownload(ctx, clean(ctx.text, 240), 'video'); }
  }
];
