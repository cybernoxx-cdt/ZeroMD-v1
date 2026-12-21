// Zero MD — Pornhub search + carousel results + quality buttons.
// API: Tenuka (my-d-k-x-apis-web.netlify.app), NO key required.
//   Search:   GET /api/search/pornhub?query=<q>
//             -> { status, total, result: [{ title, url, duration, views, thumbnail }] }
//   Download: GET /api/download/pornhubv2?id=<viewkey>
//             -> { status, result: { video_id, title, duration: "911s",
//                  is_hd, is_vr, downloads: [{ quality, format: "hls", url }] } }
// The download links are HLS master.m3u8 playlists, NOT direct MP4s —
// WhatsApp cannot play an .m3u8, so delivery remuxes the stream to MP4
// with ffmpeg (stream copy, no re-encode) and sends the file from disk.
// If the direct remux fails (the runner's ffmpeg network stack is what
// the CDN refuses), the fallback downloads the HLS segments with Node
// fetch and muxes the local files — ffmpeg never touches the network.
// fMP4 streams (init.mp4 + .m4s) are handled via the concat protocol.
// The GitHub Actions runner does NOT ship ffmpeg, so the plugin uses a
// system ffmpeg when present and otherwise downloads a static build
// (BtbN, johnvansickle fallback) into os.tmpdir() once per runner.
// The CDN requires a browser User-Agent AND a Pornhub Referer — bare
// requests 403, which is why the carousel thumbnails never verified
// before: thumbnails are now downloaded as Buffers (with those headers)
// and handed to the carousel directly, bypassing the referer-less probe.
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCarousel, carouselCard, verifyImageUrl } from '../lib/carousel.js';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
// Quick-reply buttons cap — matches the proven .mode buttons (4 quick
// replies render). More options than this fall back to the native list.
const MAX_QUICK_REPLY_BUTTONS = 4;

// Bottom branding for this plugin (owner's word, 2026-12-16): the brand
// appears exactly ONCE per message, as the last line of the body/caption.
// Footers are left empty — the brand was showing twice (body + footer).
const BRAND_LINE = '> *🍌 𝗪𝗮𝗹𝗮 𝗗𝗼𝘄𝗻𝗹𝗼𝗮𝗱𝗲𝗿 💦*';

const API_BASE = (process.env.PH_API_BASE || 'https://my-d-k-x-apis-web.netlify.app').replace(/\/+$/, '');
const TTL = 15 * 60 * 1000;
// WhatsApp document cap (2 GiB). Read dynamically so tests can lower it.
const maxBytes = () => {
  const v = Number(process.env.PH_MAX_BYTES || 0);
  return Number.isFinite(v) && v > 0 ? v : 2147483648;
};
const sessions = new Map();
let sequence = 0;

// MULTI-SELECTION: downloads must NOT hold the session busy flag — a
// download is tracked per action here, so only the SAME download is
// deduped while every other tap on the menu still works in parallel.
const inFlightDownloads = new Set(); // `${flowId}:fmt:${n}` currently downloading

// Download endpoint, re-called at delivery time for a FRESH link — the
// stored CDN link may have expired between the quality card and the tap
// (signed links, ~2h validity).
const SEARCH_ENDPOINT = '/api/search/pornhub';
const DOWNLOAD_ENDPOINT = '/api/download/pornhubv2';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PH_REFERER = 'https://www.pornhub.com/';

// Static ffmpeg builds (linux64). Tried in order when no system ffmpeg
// is found. ~80 MB each, downloaded once per runner into os.tmpdir().
const FFMPEG_SOURCES = [
  { url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz', kind: 'btbn' },
  { url: 'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz', kind: 'johnvansickle' }
];
let ffmpegPath = null; // cached resolved ffmpeg binary for this process
let ffmpegPromise = null; // in-flight setup, so parallel deliveries share one download

const clean = (v, max = 180) => String(v ?? '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

const keyOf = c => getPluginSessionKey(c);

const safeHttps = value => {
  try {
    const u = new URL(String(value || ''));
    // Plain http links are upgraded to https instead of being dropped —
    // the API sometimes returns http thumbnails and CDN links.
    if (u.protocol === 'http:') {
      u.protocol = 'https:';
      if (u.port === '80') u.port = '';
    }
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : '';
  } catch { return ''; }
};

// http(s) both allowed — the HLS stream and thumbnails are fetched with
// explicit browser headers (and, for the stream, by ffmpeg); the URL
// comes from the trusted API, and upgrading a loopback http URL to https
// would break it (no TLS on the test server). Page URLs stay https-only.
const safeHttp = value => {
  try {
    const u = new URL(String(value || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.toString() : '';
  } catch { return ''; }
};

const formatBytes = n => {
  if (!n || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? Math.round(v) : v.toFixed(1)) + ' ' + units[i];
};

// "911s" -> 911, "15:11" -> 911, 911 -> 911, garbage -> 0.
function parseDurationSec(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  const s = String(value || '').trim();
  const secs = s.match(/^(\d+(?:\.\d+)?)s?$/);
  if (secs) return Math.round(Number(secs[1]));
  const parts = s.split(':').map(Number);
  if (parts.length >= 2 && parts.every(n => Number.isFinite(n))) {
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }
  return 0;
}

function viewkeyFromUrl(value) {
  try {
    const v = new URL(String(value || '')).searchParams.get('viewkey');
    return v && /^[A-Za-z0-9]+$/.test(v) ? v : '';
  } catch { return ''; }
}

function save(map, key, value) {
  // Keep the current menu's id on stage transitions — minting a new id on
  // every save was the second-tap bug (menu rows carry the old id).
  // A new id is generated only when no id is passed (new search).
  // Prompt tracking is carried across saves too (Tamil lesson: dropping
  // it orphans every quoted reply).
  const prev = map.get(key);
  const id = Number.isInteger(value?.id) ? value.id : ++sequence;
  const merged = { ...value, id, at: Date.now() };
  if (prev?.promptStages && !merged.promptStages) merged.promptStages = prev.promptStages;
  if (prev?.promptId && !merged.promptId) merged.promptId = prev.promptId;
  map.set(key, merged);
  if (map.size > 400) {
    for (const [k, v] of map) if (Date.now() - v.at > TTL) map.delete(k);
    while (map.size > 400) map.delete(map.keys().next().value);
  }
}

function get(map, key) {
  const v = map.get(key);
  if (!v || Date.now() - v.at > TTL) { map.delete(key); return null; }
  v.at = Date.now();
  return v;
}

const say = (c, text) => c.reply(text);

async function react(c, emoji) {
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(c.sock, c.jid, c.m.key); return; }
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}

async function api(endpoint, params) {
  const url = new URL(API_BASE.replace(/\/+$/, '') + endpoint);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': BROWSER_UA },
    signal: AbortSignal.timeout(45000),
    redirect: 'follow'
  });
  const raw = await response.text();
  let body;
  try { body = JSON.parse(raw); }
  catch { throw new Error('The API did not return a JSON response (HTTP ' + response.status + ').'); }
  if (!response.ok || body?.status === false || body?.success === false || body?.error) {
    throw new Error(clean(body?.message || body?.error || 'API HTTP ' + response.status, 220));
  }
  if (body?.status !== true && body?.success !== true) {
    throw new Error('The API response status is not true.');
  }
  return body;
}

function nativeRows(session, rows, title, buttonText = 'Choose Option') {
  return [{
    text: buttonText,
    sections: [{
      title,
      rows: rows.slice(0, 10).map((row, i) => ({
        // Row ids are self-describing (result:/fmt:) so a tap on an older
        // menu resolves its own item even after the session moved on.
        id: 'ph:' + session.id + ':' + (row.id || (i + 1)),
        rowId: 'ph:' + session.id + ':' + (row.id || (i + 1)),
        title: clean(row.title, 24),
        description: clean(row.description || '', 72)
      }))
    }]
  }];
}

// Every message the plugin sends is tracked with its stage, so a
// number reply quoting ANY of them routes to that message's stage —
// not just the latest prompt. (Wal Katha lesson: after picking one
// result, picking a second from the same menu got no response because
// the reply quoted the carousel, not the latest prompt.)
function trackPromptId(c, messageId, stage) {
  if (!messageId) return;
  const s = get(sessions, keyOf(c));
  if (!s) return;
  if (!s.promptStages) s.promptStages = new Map();
  if (s.promptStages.size > 20) s.promptStages.delete(s.promptStages.keys().next().value);
  s.promptStages.set(messageId, stage);
}

async function sendNative(c, text, session, rows, title, buttonText, stage) {
  const payload = {
    text,
    footer: '', // brand appears once only, in the body
    nativeFlow: nativeRows(session, rows, title, buttonText)
  };
  const sent = await c.sock.sendMessage(c.jid, payload, { quoted: c.m });
  const current = get(sessions, keyOf(c));
  if (current?.id === session.id && sent?.key?.id) {
    sessions.set(keyOf(c), { ...current, promptId: sent.key.id, at: Date.now() });
    trackPromptId(c, sent.key.id, stage || session.mode);
  }
  return sent;
}

function getContextInfo(message) {
  let current = message || {};
  for (let i = 0; i < 8 && current; i++) {
    const context = current.extendedTextMessage?.contextInfo ||
      current.imageMessage?.contextInfo || current.videoMessage?.contextInfo ||
      current.documentMessage?.contextInfo || current.buttonsResponseMessage?.contextInfo ||
      current.templateButtonReplyMessage?.contextInfo || current.listResponseMessage?.contextInfo ||
      current.interactiveResponseMessage?.contextInfo || {};
    if (context.stanzaId) return context;
    current = current.ephemeralMessage?.message || current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message || current.documentWithCaptionMessage?.message ||
      current.editedMessage?.message;
  }
  return {};
}

// Thumbnail may arrive under any of these fields — the search API is
// not consistent about the name. First valid URL wins. http is allowed
// here (the thumbnail is fetched with browser headers, and the test
// server is plain http on loopback); the URL-fallback cards still
// require https (see validThumb).
function pickThumb(item) {
  for (const field of ['thumbnail', 'thumb', 'image', 'poster', 'cover', 'img']) {
    const url = safeHttp(item?.[field]);
    if (url) return url;
  }
  return '';
}

function parseSearch(body) {
  const list = Array.isArray(body?.result) ? body.result : [];
  return list.slice(0, 10).map((item, i) => {
    const url = safeHttps(item?.url);
    const duration = clean(item?.duration, 20);
    const views = clean(item?.views, 20);
    const meta = [duration, views ? views + ' views' : ''].filter(Boolean).join(' • ');
    return {
      title: clean(item?.title, 150) || 'Pornhub result ' + (i + 1),
      url,
      viewkey: viewkeyFromUrl(url),
      thumb: pickThumb(item),
      thumbBuf: null, // filled by fetchThumbBuffer after the search
      duration,
      views,
      meta: clean(meta, 100) || 'Select this result'
    };
  });
}

function parseDownloads(body) {
  const result = body?.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { options: [], title: '', durationSec: 0 };
  const list = Array.isArray(result.downloads) ? result.downloads : [];
  const durationSec = parseDurationSec(result.duration);
  const options = [];
  for (const entry of list) {
    const url = safeHttp(entry?.url);
    if (!url) continue;
    const quality = clean(entry?.quality, 10);
    if (!/^\d{3,4}$/.test(quality)) continue;
    options.push({
      quality,
      label: quality + 'p',
      format: clean(entry?.format, 10) || 'hls',
      url,
      durationSec
    });
  }
  // Highest quality first.
  options.sort((a, b) => Number(b.quality) - Number(a.quality));
  return { options: options.slice(0, 6), title: clean(result.title, 150), durationSec };
}

function safePhPage(value) {
  const url = safeHttps(value);
  if (!url) return '';
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'pornhub.com' || host === 'www.pornhub.com' || host.endsWith('.pornhub.com')
      ? url
      : '';
  } catch { return ''; }
}

// --- thumbnails ----------------------------------------------------------
// The CDN 403s bare requests and referer-less browser requests alike —
// a Chrome UA + Pornhub Referer is required. The carousel's own probe
// sends no Referer, so URL cards fail verification and the carousel
// falls back to the native list with no thumbnails at all. Downloading
// each thumbnail as a Buffer (with the right headers) and handing the
// bytes to the carousel bypasses the probe entirely — Buffer cards pass
// through unverified. Best-effort per thumbnail; a failure just drops
// that card, never the search.
//
// LIVE LESSON (Dec 19 ~23:58): some cards rendered broken on the phone —
// "This image isn't available because something is wrong with the image
// file." The old Accept header asked for avif/webp FIRST, so the CDN
// served WebP thumbnails and WhatsApp's carousel renderer cannot decode
// WebP. Only JPEG/PNG bytes are ever handed to the carousel now: the
// Accept header asks JPEG/PNG only, AND the bytes are checked by magic
// (FF D8 = JPEG, 89 50 4E 47 = PNG) before they are used.
async function fetchThumbBuffer(url) {
  if (!url) return null;
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'image/jpeg,image/png,image/*;q=0.8',
        'user-agent': BROWSER_UA,
        referer: PH_REFERER
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok || !response.body) return null;
    const type = (response.headers.get('content-type') || '').toLowerCase();
    if (!type.startsWith('image/')) return null;
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      const part = Buffer.from(chunk);
      total += part.length;
      if (total > 2 * 1024 * 1024) return null;
      chunks.push(part);
    }
    if (!total) return null;
    const buffer = Buffer.concat(chunks, total);
    const isJpeg = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
    const isPng = buffer.length >= 8 && buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG';
    if (!isJpeg && !isPng) return null; // WebP/AVIF/video — WhatsApp carousel cannot render it
    return buffer;
  } catch { return null; }
}

// --- carousel search -----------------------------------------------------
function formatSearch(query, results) {
  return '🔎 *PORNHUB SEARCH*\n\n🔎 *Query:* `' + clean(query, 120) + '`\n📦 *Results:* ' + results.length +
    '\n\nSelect a video below.\n⏳ Expires in 15 minutes\n\n' + BRAND_LINE;
}

function validThumb(value) {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' &&
      !/\.(?:mp4|mkv|mp3|zip|pdf)(?:$|[?#])/i.test(u.pathname + u.search);
  } catch { return false; }
}

function buildSearchCards(results, flowId) {
  const cards = [];
  for (let i = 0; i < results.length; i++) {
    // Buffer first (verified bytes, no probe); URL fallback is probed
    // by the carousel and dropped if it cannot be verified.
    const image = results[i].thumbBuf || (results[i].thumb && validThumb(results[i].thumb) ? { url: results[i].thumb } : null);
    if (!image) continue;
    const meta = results[i].meta && results[i].meta !== 'Select this result' ? results[i].meta : '';
    cards.push(carouselCard({
      image,
      caption: '🎬 ' + clean(results[i].title, 70) + (meta ? '\n' + clean(meta, 60) : ''),
      buttonText: '▶ Select',
      buttonId: 'ph:' + flowId + ':result:' + (i + 1)
    }));
  }
  return cards;
}

// og:image fallback: when a result has no API thumbnail, fetch its video
// page and take the og:image. Best-effort, ~8s per page. A failure for
// one result never breaks the search — it just skips that card.
async function fetchOgImage(pageUrl) {
  try {
    // Full browser headers — adult sites block the bot server's
    // datacenter IP / non-browser UA, which is why the carousel was
    // falling back to the native list live.
    const response = await fetch(pageUrl, {
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        'user-agent': BROWSER_UA,
        referer: PH_REFERER
      },
      signal: AbortSignal.timeout(8000),
      redirect: 'follow'
    });
    if (!response.ok) return '';
    const head = (await response.text()).slice(0, 262144);
    const m = head.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i)
      || head.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
    const raw = (m?.[1] || '').trim();
    if (!raw) return '';
    const resolved = safeHttps(new URL(raw, pageUrl).toString());
    if (!resolved) return '';
    // og:image may carry query params (?w=640) — only the pathname must
    // not be a video/file download.
    try {
      const u = new URL(resolved);
      if (/\.(?:mp4|mkv|mp3|zip|pdf)$/i.test(u.pathname)) return '';
    } catch { return ''; }
    // The og:image URL was unverified until now — a dead/blocked link
    // would poison the whole carousel at send time, so verify it
    // actually serves an image before letting it become a thumbnail.
    return (await verifyImageUrl(resolved)) ? resolved : '';
  } catch { return ''; }
}

// Fill thumbnails for results that have none, via og:image on the video
// page, in parallel. Only called when the API thumbs alone cannot build
// >= 2 cards, so the common case stays fast. Never throws.
async function enrichThumbs(results) {
  const missing = results.filter(r => !r.thumb && r.url);
  if (!missing.length) return;
  const found = await Promise.allSettled(missing.map(r => fetchOgImage(r.url)));
  found.forEach((res, k) => {
    if (res.status === 'fulfilled' && res.value) missing[k].thumb = res.value;
  });
}

async function sendSearchList(c, session, query, results) {
  // Same results, same ids as the carousel — the full title rides in the
  // row description (up to 72 chars) so it stays readable.
  const rows = results.map((item, i) => ({
    id: 'result:' + (i + 1),
    title: (i + 1) + '. ' + item.title,
    description: item.title
  }));
  return sendNative(c, formatSearch(query, results), session, rows, 'SEARCH RESULTS', 'Select Video', 'results');
}

// --- quality card (thumbnail + caption + quality buttons) ----------------
async function sendQualityCard(c, session, title, options) {
  const caption = '🎬 *' + clean(title, 140) + '*\n\n' +
    '🎥 *Qualities:* `' + options.map(o => o.label).join('`, `') + '`\n\n' +
    'Choose a quality below.\n⏳ Expires in 15 minutes\n\n' + BRAND_LINE;
  const rows = options.map((option, i) => ({
    id: 'fmt:' + (i + 1),
    title: option.label,
    description: 'Send as playable video'
  }));
  // Quality as quick-reply buttons (same as the cz movie-quality card):
  // one button per quality, ids use the same fmt scheme onMessage routes.
  // More options than the cap fall back to the native list below.
  if (rows.length && rows.length <= MAX_QUICK_REPLY_BUTTONS) {
    // A bad thumbnail must never kill the buttons: setImage is wrapped
    // on its own, and if the send still throws (image unfetchable) the
    // buttons are retried ONCE without the image. The native list below
    // is only a last resort.
    // Dnuz Button.setImage() stores the URL verbatim (no internal
    // upload), so a thumbnail Buffer is pre-uploaded via
    // prepareButtonImage; a URL string is passed through as-is.
    const buildButton = async (withImage) => {
      const btn = new Button(c.sock).setBody(caption).setFooter('');
      if (withImage && (session.thumbBuf || session.thumb)) {
        try {
          if (session.thumbBuf) {
            const img = await prepareButtonImage(c.sock, session.thumbBuf);
            btn.setImage(img.url, img);
          } else {
            btn.setImage(session.thumb);
          }
        }
        catch { /* bad thumbnail — send the buttons without an image */ }
      }
      for (const row of rows) {
        btn.reply(clean(row.title, 24), 'ph:' + session.id + ':' + row.id);
      }
      return btn;
    };
    const recordPrompt = (sent) => {
      const current = get(sessions, keyOf(c));
      if (current?.id === session.id && sent?.key?.id) {
        sessions.set(keyOf(c), { ...current, promptId: sent.key.id, at: Date.now() });
        trackPromptId(c, sent.key.id, 'formats');
      }
    };
    try {
      const sent = await (await buildButton(true)).send(c.jid, { quoted: c.m });
      recordPrompt(sent);
      return sent;
    } catch (error) {
      console.warn('[PH BUTTONS] Quality buttons with image failed; retrying without image:', clean(error?.message || error, 140));
    }
    try {
      const sent = await (await buildButton(false)).send(c.jid, { quoted: c.m });
      recordPrompt(sent);
      return sent;
    } catch (error) {
      console.warn('[PH BUTTONS] Quality buttons failed; falling back to native list:', clean(error?.message || error, 140));
    }
  }
  return sendNative(c, caption, session, rows, 'QUALITY', 'Choose Quality', 'formats');
}

// --- ffmpeg (HLS -> MP4 remux) -------------------------------------------
function runCapture(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => { if (!done) { done = true; resolve(result); } };
    let child;
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { return finish({ ok: false, code: -1 }); }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ ok: false, code: -1 }); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); finish({ ok: false, code: -1 }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ ok: code === 0, code }); });
  });
}

// System ffmpeg first; otherwise download a static build once per runner.
// Never throws — returns the ffmpeg path, or '' when setup failed.
async function ensureFfmpeg() {
  if (ffmpegPath) return ffmpegPath;
  if (ffmpegPromise) return ffmpegPromise;
  ffmpegPromise = (async () => {
    const sys = await runCapture('ffmpeg', ['-version'], 10000);
    if (sys.ok) { ffmpegPath = 'ffmpeg'; return ffmpegPath; }
    const dir = join(tmpdir(), 'zero-md-ffmpeg');
    try { await mkdir(dir, { recursive: true }); } catch {}
    for (const source of FFMPEG_SOURCES) {
      try {
        const archive = join(dir, 'ffmpeg.tar.xz');
        const response = await fetch(source.url, {
          headers: { 'user-agent': BROWSER_UA },
          redirect: 'follow',
          signal: AbortSignal.timeout(180000)
        });
        if (!response.ok || !response.body) continue;
        await pipeline(response.body, createWriteStream(archive));
        const extractDir = join(dir, 'extract');
        await rm(extractDir, { recursive: true, force: true });
        await mkdir(extractDir, { recursive: true });
        // --no-same-owner: the BtbN tarball is owned by uid 1001; without
        // this, tar exits 2 ("Cannot change ownership") on root runners
        // even though the files extract fine — and the old code treated
        // that exit code as a failed setup, killing the static path.
        // The binary's presence (not tar's exit code) is the real test.
        const tar = await runCapture('tar', ['--no-same-owner', '-xJf', archive, '-C', extractDir], 120000);
        const found = await findFfmpegBinary(extractDir);
        if (!found) {
          console.warn('[PH FFMPEG] Static build (' + source.kind + '): no ffmpeg binary after extract (tar ok: ' + tar.ok + ').');
          continue;
        }
        await chmod(found, 0o755);
        const check = await runCapture(found, ['-version'], 10000);
        if (!check.ok) continue;
        ffmpegPath = found;
        console.log('[PH FFMPEG] using static build: ' + found + ' (' + source.kind + ')');
        return ffmpegPath;
      } catch (error) {
        console.warn('[PH FFMPEG] Static build failed (' + source.kind + '):', clean(error?.message || error, 140));
      }
    }
    return '';
  })();
  return ffmpegPromise;
}

async function findFfmpegBinary(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name === 'ffmpeg') return full;
    }
  }
  return '';
}

// Over the 2 GB WhatsApp document cap — do NOT fake a send. A nice
// LIMIT OVERLOAD message with the stream link + the page URL, so the
// user can still watch the video themselves.
function limitOverloadText(fileName, sizeBytes, streamUrl, pageUrl) {
  const lines = [
    '╭━━━〔 ⚠️ *LIMIT OVERLOAD* 〕━━━╮',
    '',
    '📄 *File:* `' + clean(fileName, 90) + '`',
    '📦 *Size:* `' + formatBytes(sizeBytes) + '`',
    '📏 *Limit:* `2 GB`',
    '',
    '_This file is too big to send on WhatsApp._',
    '_Watch it directly from the links below:_',
    '',
    '🔗 ' + streamUrl,
    pageUrl ? '🎬 ' + pageUrl : '',
    '',
    BRAND_LINE
  ];
  return lines.filter(l => l !== '').join('\n');
}

// Remux an HLS stream to MP4 (stream copy, no re-encode) on disk.
// onProgress(percent) is called throttled by the caller. Throws on
// failure; throws an error with .code === 'LIMIT_OVER' when the output
// crosses the WhatsApp cap mid-remux (kill-switch).
async function remuxHls(hlsUrl, outPath, { durationSec = 0, onProgress = null } = {}) {
  const ffmpeg = await ensureFfmpeg();
  if (!ffmpeg) throw new Error('The video converter (ffmpeg) could not be set up on the server. Try again later.');
  // Disk guard: the remuxed file can approach the 2 GB cap, so the
  // temp dir needs the cap plus headroom before starting.
  try {
    const { bavail, bsize } = await statfs(tmpdir());
    if (bavail * bsize < maxBytes() + 256 * 1024 * 1024) {
      throw new Error('Not enough free disk space on the server to download this video.');
    }
  } catch (error) {
    if (error?.message?.includes('disk space')) throw error;
    // statfs unsupported — continue without the guard.
  }
  const headers = 'User-Agent: ' + BROWSER_UA + '\r\nReferer: ' + PH_REFERER + '\r\n';
  // Pre-flight: fetch the first kilobyte of the playlist from Node
  // with the same headers ffmpeg will use. If the CDN blocks this
  // server's IP (datacenter IPs are often flagged), fail here with a
  // clear message instead of a cryptic ffmpeg error — and prove
  // whether the stream is reachable before the remux starts.
  try {
    const probe = await fetch(hlsUrl, {
      method: 'GET',
      headers: {
        'user-agent': BROWSER_UA,
        referer: PH_REFERER,
        range: 'bytes=0-1023'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000)
    });
    if (!probe.ok && probe.status !== 206) {
      throw new Error('The video host refused the stream (HTTP ' + probe.status + '). Try another quality.');
    }
    await probe.arrayBuffer().catch(() => {});
  } catch (error) {
    if (error?.message?.includes('refused the stream')) throw error;
    throw new Error('The video host could not be reached from the bot server. Try another quality.');
  }
  const args = [
    '-hide_banner', '-loglevel', 'info',
    '-headers', headers,
    '-i', hlsUrl,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c', 'copy', '-movflags', '+faststart',
    '-y', outPath
  ];
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { return reject(new Error('Could not start the video converter: ' + clean(error?.message || error, 140))); }
    let stderr = '';
    let limitHit = false;
    let finished = false;
    const finish = (error) => { if (finished) return; finished = true; clearInterval(watchdog); clearTimeout(timer); error ? reject(error) : resolve(); };
    // Kill-switch: poll the output file; crossing the cap mid-remux
    // stops the conversion instead of filling the disk.
    const watchdog = setInterval(async () => {
      try {
        const info = await stat(outPath);
        if (info.size > maxBytes()) {
          limitHit = true;
          try { child.kill('SIGKILL'); } catch {}
        }
      } catch { /* file not created yet */ }
    }, 2000);
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(new Error('The video took too long to convert (15 min limit). Try a lower quality.'));
    }, 15 * 60 * 1000);
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr = (stderr + text).slice(-4000);
      if (onProgress && durationSec > 0) {
        const matches = [...text.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
        if (matches.length) {
          const last = matches[matches.length - 1];
          const seconds = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
          onProgress(Math.min(99, Math.floor(seconds / durationSec * 100)));
        }
      }
    });
    child.on('error', (error) => finish(new Error('The video converter failed to start: ' + clean(error?.message || error, 140))));
    child.on('close', async (code) => {
      if (limitHit) {
        const error = new Error('LIMIT_OVER');
        error.code = 'LIMIT_OVER';
        return finish(error);
      }
      if (code !== 0) {
        // Last 2 non-empty stderr lines, any content — the old filter
        // only kept lines matching /error|403|.../ and the live failure
        // showed an empty tail, so the real ffmpeg error was invisible.
        const tail = clean(stderr.split('\n').map(l => l.trim()).filter(Boolean).slice(-2).join(' '), 200);
        return finish(new Error('The video stream could not be converted.' + (tail ? ' ' + tail : '') + ' Try another quality.'));
      }
      try {
        const info = await stat(outPath);
        if (!info.size) return finish(new Error('The converted video file is empty. Try another quality.'));
        if (info.size > maxBytes()) {
          const error = new Error('LIMIT_OVER');
          error.code = 'LIMIT_OVER';
          error.declared = info.size;
          return finish(error);
        }
        finish(null);
      } catch (error) {
        finish(new Error('Could not read the converted video file: ' + clean(error?.message || error, 140)));
      }
    });
  });
}

// --- HLS segment-download fallback ---------------------------------------
// LIVE LESSON (Dec 20 ~00:17): the direct remux STILL failed on the
// runner even with a working static ffmpeg and a reachable playlist —
// the same video remuxes fine from this VM with the same binary. The
// runner's ffmpeg network stack (its own TLS fingerprint, GitHub
// datacenter IP) is what the CDN refuses, while Node's fetch (browser
// UA + Referer, browser-like TLS) reaches the same URLs fine. So when
// the direct remux fails, the plugin downloads the HLS segments itself
// with Node fetch and muxes the LOCAL files with ffmpeg — ffmpeg never
// touches the network. Same 2 GB cap, same temp cleanup.
// Parse an .m3u8 playlist: a master returns the best variant URL; a
// media playlist returns the segment URLs + total duration + the fMP4
// init segment URL (#EXT-X-MAP) when present.
export function parseHlsPlaylist(text, baseUrl) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  let bestVariant = null;
  let bestBandwidth = -1;
  let initUrl = null;
  const segments = [];
  let durationSec = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const bw = Number((line.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
      const next = lines[i + 1];
      if (next && !next.startsWith('#') && bw >= bestBandwidth) {
        bestBandwidth = bw;
        bestVariant = new URL(next, baseUrl).href;
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const uri = (line.match(/URI="([^"]+)"/) || [])[1];
      if (uri) initUrl = new URL(uri, baseUrl).href;
    } else if (line.startsWith('#EXTINF:')) {
      durationSec += Number((line.match(/#EXTINF:([\d.]+)/) || [])[1] || 0);
      const next = lines[i + 1];
      if (next && !next.startsWith('#')) segments.push(new URL(next, baseUrl).href);
    }
  }
  if (bestVariant) return { variantUrl: bestVariant, segments: [], durationSec: 0, initUrl: null };
  return { variantUrl: null, segments, durationSec, initUrl };
}

async function fetchHlsText(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': BROWSER_UA, referer: PH_REFERER },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error('The video host refused the stream (HTTP ' + response.status + ').');
  return response.text();
}

// Download every segment of an HLS stream with Node fetch into dir.
// Returns { files, durationSec, initFile }. The fMP4 init segment
// (#EXT-X-MAP) is downloaded FIRST as init.mp4 — fMP4 fragments (.m4s)
// cannot be decoded without it. Enforces the 2 GB cap as it goes.
export async function downloadHlsSegments(hlsUrl, dir) {
  await mkdir(dir, { recursive: true });
  let playlist = await fetchHlsText(hlsUrl);
  let parsed = parseHlsPlaylist(playlist, hlsUrl);
  if (parsed.variantUrl) {
    playlist = await fetchHlsText(parsed.variantUrl);
    parsed = parseHlsPlaylist(playlist, parsed.variantUrl);
  }
  if (!parsed.segments.length) throw new Error('The video stream has no segments to download.');
  let initFile = null;
  if (parsed.initUrl) {
    const response = await fetch(parsed.initUrl, {
      headers: { 'user-agent': BROWSER_UA, referer: PH_REFERER },
      redirect: 'follow',
      signal: AbortSignal.timeout(60000)
    });
    if (!response.ok || !response.body) throw new Error('The video init segment failed to download (HTTP ' + (response?.status || 'no response') + ').');
    initFile = join(dir, 'init.mp4');
    const out = createWriteStream(initFile);
    for await (const chunk of response.body) {
      const part = Buffer.from(chunk);
      if (!out.write(part)) await new Promise(r => out.once('drain', r));
    }
    await new Promise((resolve, reject) => { out.end(() => resolve()); out.on('error', reject); });
  }
  const files = [];
  let total = 0;
  const CONCURRENCY = 4;
  for (let i = 0; i < parsed.segments.length; i += CONCURRENCY) {
    const batch = parsed.segments.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async (segUrl, j) => {
      const response = await fetch(segUrl, {
        headers: { 'user-agent': BROWSER_UA, referer: PH_REFERER },
        redirect: 'follow',
        signal: AbortSignal.timeout(60000)
      });
      if (!response.ok || !response.body) throw new Error('A video segment failed to download (HTTP ' + (response?.status || 'no response') + ').');
      const file = join(dir, 'seg-' + String(i + j).padStart(5, '0') + '.ts');
      let size = 0;
      const out = createWriteStream(file);
      for await (const chunk of response.body) {
        const part = Buffer.from(chunk);
        size += part.length;
        if (!out.write(part)) await new Promise(r => out.once('drain', r));
      }
      await new Promise((resolve, reject) => { out.end(() => resolve()); out.on('error', reject); });
      return { file, size };
    }));
    for (const r of results) {
      total += r.size;
      if (total > maxBytes()) {
        const error = new Error('LIMIT_OVER');
        error.code = 'LIMIT_OVER';
        error.declared = total;
        throw error;
      }
      files.push(r.file);
    }
  }
  return { files, durationSec: parsed.durationSec, initFile };
}

// Compact ffmpeg runner for the local mux: no progress parsing, no disk
// watchdog (the segments are already capped on disk), same error shape
// as the direct remux.
function runFfmpegQuiet(ffmpeg, args, outPath) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { return reject(new Error('Could not start the video converter: ' + clean(error?.message || error, 140))); }
    let stderr = '';
    let finished = false;
    const finish = (error) => { if (finished) return; finished = true; clearTimeout(timer); error ? reject(error) : resolve(); };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(new Error('The video took too long to convert (15 min limit). Try a lower quality.'));
    }, 15 * 60 * 1000);
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
    child.on('error', (error) => finish(new Error('The video converter failed to start: ' + clean(error?.message || error, 140))));
    child.on('close', async (code) => {
      if (code !== 0) {
        const tail = clean(stderr.split('\n').map(l => l.trim()).filter(Boolean).slice(-2).join(' '), 200);
        return finish(new Error('The video stream could not be converted.' + (tail ? ' ' + tail : '') + ' Try another quality.'));
      }
      try {
        const info = await stat(outPath);
        if (!info.size) return finish(new Error('The converted video file is empty. Try another quality.'));
        if (info.size > maxBytes()) {
          const error = new Error('LIMIT_OVER');
          error.code = 'LIMIT_OVER';
          error.declared = info.size;
          return finish(error);
        }
        finish(null);
      } catch (error) {
        finish(new Error('Could not read the converted video file: ' + clean(error?.message || error, 140)));
      }
    });
  });
}

// Mux already-downloaded segments into an MP4 (ffmpeg reads LOCAL
// files only — no network). fMP4 streams (init segment present) use the
// concat PROTOCOL with the init segment first — the concat demuxer
// cannot probe bare .m4s fragments. MPEG-TS uses the concat demuxer
// list, which re-syncs across segments.
async function muxLocalSegments(files, outPath, initFile = null) {
  const ffmpeg = await ensureFfmpeg();
  if (!ffmpeg) throw new Error('The video converter (ffmpeg) could not be set up on the server. Try again later.');
  let args;
  let listDir = null;
  if (initFile) {
    // concat protocol: init.mp4 first, then the fragments in order.
    args = [
      '-hide_banner', '-loglevel', 'info',
      '-i', 'concat:' + [initFile, ...files].join('|'),
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c', 'copy', '-movflags', '+faststart',
      '-y', outPath
    ];
    await runFfmpegQuiet(ffmpeg, args, outPath);
    return;
  }
  const dir = join(tmpdir(), 'ph-seglist-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  await mkdir(dir, { recursive: true });
  listDir = dir;
  const listPath = join(dir, 'list.txt');
  try {
    await writeFile(listPath, files.map(f => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n') + '\n');
    args = [
      '-hide_banner', '-loglevel', 'info',
      '-f', 'concat', '-safe', '0', '-i', listPath,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c', 'copy', '-movflags', '+faststart',
      '-y', outPath
    ];
    await runFfmpegQuiet(ffmpeg, args, outPath);
  } finally {
    await rm(listDir, { recursive: true, force: true }).catch(() => {});
  }
}

// Full segment fallback: download the HLS segments with Node fetch,
// mux the local files. Test-only force flag: PH_FORCE_SEGMENTS=1.
async function remuxHlsSegments(hlsUrl, outPath) {
  const segDir = join(tmpdir(), 'ph-segdl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
  try {
    const { files, initFile } = await downloadHlsSegments(hlsUrl, segDir);
    await muxLocalSegments(files, outPath, initFile);
  } finally {
    await rm(segDir, { recursive: true, force: true }).catch(() => {});
  }
}

// Fresh download URL at delivery time: the stored CDN link may have
// expired between the quality card and the tap (signed links). Re-call
// the download API for this video and take the matching quality's fresh
// link; fall back to the stored link when the fresh call fails.
// Never throws.
async function freshDownloadUrl(session, option, optionIndex) {
  if (!session.viewkey) return option.url;
  try {
    const body = await api(DOWNLOAD_ENDPOINT, { id: session.viewkey });
    const { options: fresh } = parseDownloads(body);
    const match = fresh.find(o => o.label === option.label) || fresh[optionIndex];
    if (match?.url) return match.url;
  } catch (error) {
    console.warn('[PH FRESH] Fresh URL failed; using stored link:', clean(error?.message || error, 140));
  }
  return option.url;
}

async function deliver(c, session, option, optionIndex) {
  // A failed quality auto-tries the NEXT quality option once before
  // giving up — never silently send nothing.
  const attempts = [{ option, index: optionIndex }];
  const next = session.options?.[optionIndex + 1];
  if (next) attempts.push({ option: next, index: optionIndex + 1 });
  let lastError = null;
  for (const attempt of attempts) {
    const safeName = (clean(session.title, 90).replace(/[\\/:*?"<>|]/g, '_') || 'pornhub-video');
    const outPath = join(tmpdir(), 'ph-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.mp4');
    // No "Downloading..." message (his word Dec 19 ~23:58) — the tap
    // already got a ⏳ react in onMessage, and the send gets a ✅.
    // Progress is tracked silently; nothing is posted while converting.
    try {
      const url = await freshDownloadUrl(session, attempt.option, attempt.index);
      if (process.env.PH_FORCE_SEGMENTS === '1') {
        await remuxHlsSegments(url, outPath);
      } else {
        try {
          await remuxHls(url, outPath, {
            durationSec: attempt.option.durationSec || session.durationSec || 0
          });
        } catch (directError) {
          // Same-network failures (host unreachable / refused, disk,
          // over-cap) would fail identically in the fallback — skip it
          // and keep the clearer error.
          const msg = directError?.message || '';
          if (/could not be reached|refused the stream|not enough free disk|LIMIT_OVER/.test(msg) || directError?.code === 'LIMIT_OVER') throw directError;
          console.warn('[PH FALLBACK] Direct remux failed, trying segment download:', clean(msg, 120));
          await remuxHlsSegments(url, outPath);
        }
      }
      const info = await stat(outPath);
      const caption = '🎬 *' + clean(session.title, 140) + '*\n🎥 *Quality:* `' + attempt.option.label +
        '`\n💾 *Size:* `' + formatBytes(info.size) + '`\n' + BRAND_LINE;
      await c.sock.sendMessage(c.jid, {
        video: { url: outPath },
        mimetype: 'video/mp4',
        fileName: safeName + '.mp4',
        caption
      }, { quoted: c.m });
      await react(c, '✅');
      return;
    } catch (error) {
      lastError = error;
      if (error?.code === 'LIMIT_OVER' || error?.message === 'LIMIT_OVER') {
        const size = Number(error?.declared) || 0;
        await say(c, limitOverloadText(safeName + '.mp4', size, attempt.option.url, session.sourceUrl || ''));
        return;
      }
      console.warn('[PH DELIVER] Quality failed:', clean(error?.message || error, 140));
    } finally {
      try { await rm(outPath, { force: true }); } catch {}
    }
  }
  throw lastError || new Error('The download failed.');
}

export default {
  name: 'ph',
  aliases: ['pornhub', 'phsearch', 'phub'],
  desc: 'Pornhub search with carousel results and quality buttons',
  category: 'adult18',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const key = keyOf(c);
    const query = clean(c.text, 120);
    if (!query) {
      return say(c, '🔎 *PORNHUB SEARCH*\n\nUsage: ' + c.prefix + 'ph <query>\n\n' + BRAND_LINE);
    }

    try {
      await react(c, '🔎');
      const body = await api(SEARCH_ENDPOINT, { query });
      const results = parseSearch(body);
      if (!results.length) return say(c, '😕 No results found.');
      save(sessions, key, { mode: 'results', results, query });
      const session = get(sessions, key);
      // Thumbnails as Buffers: the CDN 403s referer-less requests, so
      // the carousel's own probe would reject every URL card. Download
      // them here (parallel, best-effort) and hand the bytes over.
      await Promise.allSettled(results.map(async (r) => {
        if (r.thumb) r.thumbBuf = await fetchThumbBuffer(r.thumb);
      }));
      // Carousel attempt: one card per result with its thumbnail. If the
      // API thumbs alone cannot build >= 2 cards, fill the missing ones
      // via og:image on the video pages (best-effort, parallel). Fewer
      // than 2 posters, or a failed carousel send, falls back to the
      // native list below — same results, same ids.
      let cards = buildSearchCards(results, session.id);
      if (cards.length < 2) {
        await enrichThumbs(results);
        cards = buildSearchCards(results, session.id);
      }
      if (cards.length >= 2) {
        const sent = await sendCarousel(c.sock, c.jid,
          { body: formatSearch(query, results), footer: '', cards }, c.m);
        if (sent) {
          const current = get(sessions, key);
          if (current?.id === session.id && sent?.key?.id) {
            sessions.set(key, { ...current, promptId: sent.key.id, at: Date.now() });
            trackPromptId(c, sent.key.id, 'results');
          }
          return sent;
        }
      }
      return sendSearchList(c, session, query, results);
    } catch (error) {
      console.error('[PH] Search:', error?.message || error);
      await say(c, '❌ *Pornhub Search Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  },

  async onMessage(c) {
    const key = keyOf(c);
    const session = get(sessions, key);
    if (!session) return false;
    const value = String(c.text || '').trim();
    const context = getContextInfo(c.m?.message);

    // A number reply quoting a plugin-sent message routes to that
    // message's stage (results / formats) — not just the latest prompt.
    // Button taps carry their own routing id and are never pinned.
    // Non-number text (e.g. a page URL in await_url mode) is never
    // pinned either — its ask message is not a tracked prompt.
    const quoted = context.stanzaId || null;
    let replyStage = session.mode;
    if (/^\d{1,2}$/.test(value) && quoted && session.promptStages) {
      if (!session.promptStages.has(quoted)) return false;
      replyStage = session.promptStages.get(quoted);
    }

    if (session.mode === 'await_url') {
      const page = safePhPage(value);
      if (!page) {
        if (/^https?:\/\//i.test(value)) {
          await say(c, '❌ Give a Pornhub page URL only.');
          return true;
        }
        return false;
      }
      const viewkey = viewkeyFromUrl(page);
      if (!viewkey) {
        await say(c, '❌ That Pornhub URL has no video id.');
        return true;
      }
      session.sourceUrl = page;
      session.viewkey = viewkey;
      session.mode = 'resolving';
      session.at = Date.now();
      try {
        const body = await api(DOWNLOAD_ENDPOINT, { id: viewkey });
        const { options, title, durationSec } = parseDownloads(body);
        if (!options.length) {
          return say(c, '❌ The API did not return any download options.');
        }
        save(sessions, key, {
          id: session.id,
          mode: 'formats',
          title: title || session.title,
          thumb: session.thumb || '',
          thumbBuf: session.thumbBuf || null,
          sourceUrl: page,
          viewkey,
          durationSec,
          options,
          results: session.results
        });
        const current = get(sessions, key);
        return sendQualityCard(c, current, current.title, current.options);
      } catch (error) {
        console.error('[PH] Resolve:', error?.message || error);
        await say(c, '❌ Download resolve failed: ' + clean(error?.message || 'Unknown error', 220));
        return true;
      }
    }

    // Button ids are self-describing (result:/fmt:) so a tap on an older
    // menu resolves its own item even after the session moved on.
    const match = value.match(/^ph:(\d+):(?:(result|fmt):)?(\d{1,2})$/);
    if (!match && !/^\d{1,2}$/.test(value)) return false;
    if (match && Number(match[1]) !== session.id) return false;

    const kind = match?.[2];
    const index = Number(match ? match[3] : value) - 1;
    const mode = kind === 'result' ? 'results' : kind === 'fmt' ? 'formats' : replyStage;
    // DOWNLOAD (quality tap) — multi-selection: runs WITHOUT holding the
    // session busy flag, so other taps on the same menu keep working while
    // this download runs. Only the SAME download action is deduped.
    if (mode === 'formats') {
      const option = session.options?.[index];
      if (!option) {
        await say(c, '❌ Invalid quality selection.');
        return true;
      }
      const dlKey = session.id + ':fmt:' + (index + 1);
      if (inFlightDownloads.has(dlKey)) {
        await say(c, '⏳ *Already downloading this one…*\nPlease wait, it will arrive shortly.');
        return true;
      }
      inFlightDownloads.add(dlKey);
      // Snapshot the session at tap time — it may move on while this
      // download runs (another result tap replaces the options).
      const snapshot = { ...session };
      try {
        await react(c, '⏳');
        await deliver(c, snapshot, option, index);
      } catch (error) {
        console.error('[PH] Delivery:', error?.stack || error);
        await say(c, '❌ *Pornhub Error*\n' + clean(error?.message || 'Unknown error', 220));
      } finally {
        inFlightDownloads.delete(dlKey);
      }
      return true;
    }

    // NAVIGATION (result tap) — a short busy only while the next card is
    // being sent, never across a download.
    if (session.busy) return true;
    sessions.set(key, { ...session, busy: true, at: Date.now() });

    try {
      if (mode === 'results') {
        const item = session.results[index];
        if (!item) {
          await say(c, '❌ Invalid result selection.');
          return true;
        }
        await react(c, '⏳');
        if (!item.url) {
          save(sessions, key, {
            id: session.id,
            mode: 'await_url',
            title: item.title,
            thumb: item.thumb || '',
            thumbBuf: item.thumbBuf || null,
            query: session.query,
            results: session.results
          });
          await say(c,
            '⚠️ The search API did not return a URL for this result.\n\n*' +
            clean(item.title, 140) +
            '*\n\nReply with the public Pornhub page URL of this video. The download API will then resolve the qualities.'
          );
          return true;
        }
        const page = safePhPage(item.url);
        if (!page) {
          await say(c, '❌ The search result has no valid Pornhub page URL.');
          return true;
        }
        const viewkey = item.viewkey || viewkeyFromUrl(page);
        if (!viewkey) {
          await say(c, '❌ The search result has no video id.');
          return true;
        }
        const body = await api(DOWNLOAD_ENDPOINT, { id: viewkey });
        const { options, title, durationSec } = parseDownloads(body);
        if (!options.length) {
          await say(c, '❌ The API did not return download options.');
          return true;
        }
        save(sessions, key, {
          id: session.id,
          mode: 'formats',
          title: title || item.title,
          thumb: item.thumb,
          thumbBuf: item.thumbBuf || null,
          sourceUrl: page,
          viewkey,
          durationSec,
          options,
          results: session.results
        });
        const current = get(sessions, key);
        await sendQualityCard(c, current, current.title, current.options);
        return true;
      }

      return false;
    } catch (error) {
      console.error('[PH] Selection:', error?.stack || error);
      await say(c, '❌ *Pornhub Error*\n' + clean(error?.message || 'Unknown error', 220));
      return true;
    } finally {
      const current = get(sessions, key);
      if (current?.busy) sessions.set(key, { ...current, busy: false, at: Date.now() });
    }
  }
};
