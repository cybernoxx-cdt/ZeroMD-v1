// Zero MD — PupilVideo Sinhala dubbed movies: search carousel, details
// card with quality buttons, VERIFIED local-file MP4 document delivery.
//
// `.pupil <movie name>` searches the PupilVideo catalogue (ShaggyTech
// pupilvideo API), shows every result in a carousel, then a details
// card with the download options as quality buttons. Tapping an option
// delivers the movie through the Pupil-local verified delivery below:
// the file is downloaded to disk FIRST (streaming, Range resume,
// retries with a fresh signed URL) and VERIFIED (byte count against the
// server-declared total, MP4/MKV magic) before WhatsApp ever sees it,
// then uploaded from the local file — so a truncated download is
// retried, never sent. The old URL-straight-to-Baileys path could
// silently send a truncated file: Baileys trusts stream-end as
// "complete" with no size check, and a Drive Worker that ends a chunked
// response early produces exactly the "download stalls halfway, then
// document no longer available" failure.
// The size limit is WhatsApp's own 2 GB document limit, not the bot's
// 120 MB in-memory limit, so a 700 MB movie is fine. The dl API is
// called at delivery time so the signed token in the download URL is
// fresh, and re-called for a fresh URL on every download retry.
//
// APIs (base https://free.shaggytech.online/api/proxy/v1/pupilvideo,
// key from SHAGGY_API_KEY / SHAGGYTECH_API_KEY, same secret as .tdl):
//   GET /search?query=<q>&api_key=<key>
//     → { status, total, results: [{ title, url, thumbnail, categories,
//         published, updated, summary, has_downloads }] }
//   GET /info?url=<encoded blogspot URL>&api_key=<key>
//     → { status, result: { title, url, thumbnail, description,
//         published, year, duration, imdb, categories,
//         downloads: [{ label, host, type, quality, size, url }] } }
//   GET /dl?url=<encoded blogspot URL>&api_key=<key>
//     → { status, title, url, thumbnail, filename, size,
//         download_url, stream_url,
//         downloads: [{ label, host, type, quality, size, url,
//                       filename, stream_url, download_url }] }
//
// Multi-selection safety (same pattern as .cz): every menu is stored
// as a snapshot under its flowId (`menuFlows`), and a tap resolves
// against the flowId embedded in its button id — never against the
// rotated current session. A busy flag on the flow makes a second tap
// on the same button a no-op instead of a double delivery. A tap on
// an unknown/expired flowId gets a short "search again" reply, not a
// crash. Quality buttons carry a `q` in their id (`pupil:<flowId>:q<n>`)
// so a tap on an old search carousel can never be mistaken for a
// quality pick on the details card (and vice versa).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCarousel, carouselCard } from '../lib/carousel.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const BASE = 'https://free.shaggytech.online/api/proxy/v1/pupilvideo';
const KEY = process.env.SHAGGY_API_KEY || process.env.SHAGGYTECH_API_KEY || '';
const MAX_WHATSAPP_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const sessions = new Map();
// Keep recent menu snapshots independently from the currently displayed flow.
const menuFlows = new Map();
let flowSequence = 0;
const TTL = 30 * 60 * 1000;

const clean = (v, n = 180) => String(v ?? '')
  .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
  .replace(/&#8217;|&#039;/g, "'")
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, n);
const bold = v => '*' + clean(v, 450) + '*';
// Credit line used under the short download messages.
const POWERED_BY = 'ᴩᴏᴡᴇʀᴇᴅ ʙy ꜱᴀᴠᴇɴᴅʀᴀ ᴅᴀᴍᴩʀɪyᴀ';

function isPrivateOrReservedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]') return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false; // non-IP hostnames are checked by protocol + allowlist elsewhere
  if (m.slice(1).some(n => Number(n) > 255)) return true;
  const [a, b] = m.slice(1).map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
const validPupilUrl = value => {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && (u.hostname === 'pupilvideo.blogspot.com' || u.hostname.endsWith('.pupilvideo.blogspot.com'));
  } catch { return false; }
};
function validImage(value) {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && !isPrivateOrReservedHost(u.hostname) &&
      !/\.(?:mp4|mkv|mp3|zip|pdf)(?:$|[?#])/i.test(u.pathname + u.search);
  } catch { return false; }
}

const sessionKey = c => getPluginSessionKey(c);
export function getSession(c) {
  const key = sessionKey(c), session = sessions.get(key);
  if (!session || Date.now() - session.at > TTL) { sessions.delete(key); return null; }
  session.at = Date.now();
  return session;
}
export function setSession(c, value) {
  // Keep the current menu's flow ID while toggling busy/state flags.
  // A new ID is generated only when a genuinely new menu session is created.
  const flowId = Number.isInteger(value?.flowId) ? value.flowId : ++flowSequence;
  sessions.set(sessionKey(c), { ...value, flowId, at: Date.now() });
  if (sessions.size > 1000) {
    const oldest = [...sessions].sort((a, b) => a[1].at - b[1].at).slice(0, 200);
    for (const [key] of oldest) sessions.delete(key);
  }
}
export function rememberMenuFlow(c, session, promptId) {
  if (!session || !Number.isInteger(session.flowId) || !promptId) return;
  const key = sessionKey(c);
  let flows = menuFlows.get(key);
  if (!flows) menuFlows.set(key, flows = new Map());
  flows.set(session.flowId, { ...session, promptId, busy: false, at: Date.now() });
  for (const [id, flow] of flows) if (Date.now() - flow.at > TTL) flows.delete(id);
  while (flows.size > 30) flows.delete(flows.keys().next().value);
}
export function getMenuFlow(c, flowId) {
  const flows = menuFlows.get(sessionKey(c));
  const flow = flows?.get(Number(flowId));
  if (!flow || Date.now() - flow.at > TTL) {
    flows?.delete(Number(flowId));
    return null;
  }
  return flow;
}
export function updateMenuFlow(c, flowId, patch) {
  const flow = getMenuFlow(c, flowId);
  if (flow) menuFlows.get(sessionKey(c)).set(Number(flowId), { ...flow, ...patch, at: Date.now() });
}

async function react(c, emoji) {
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(c.sock, c.jid, c.m.key); return; }
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}
const say = (c, text) => c.reply(text);

// --- API ---------------------------------------------------------------
async function api(endpoint, params = {}) {
  if (!KEY) throw new Error('The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(BASE + '/' + endpoint);
  for (const [key, value] of Object.entries(params)) if (value != null && value !== '') url.searchParams.set(key, String(value));
  url.searchParams.set('api_key', KEY);
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Zero-MD/1.0' },
    signal: AbortSignal.timeout(90000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.status === false) {
    throw new Error(clean(body?.message || body?.error || 'API HTTP ' + response.status));
  }
  return body;
}

// --- response parsing (pure; mock-tested) -------------------------------
export function parseSearchResponse(body) {
  const list = Array.isArray(body?.results) ? body.results : [];
  return list
    .filter(r => r && typeof r === 'object' && typeof r.title === 'string' && r.title.trim() && typeof r.url === 'string' && validPupilUrl(r.url))
    .map(r => ({
      title: clean(r.title, 200),
      url: r.url,
      thumbnail: typeof r.thumbnail === 'string' ? r.thumbnail : '',
      categories: Array.isArray(r.categories) ? r.categories.filter(x => typeof x === 'string') : [],
      published: r.published || '',
      updated: r.updated || '',
      summary: clean(r.summary || '', 400),
      has_downloads: r.has_downloads !== false
    }));
}
export function parseInfoResponse(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || typeof r.title !== 'string') return null;
  return {
    title: clean(r.title, 200),
    url: typeof r.url === 'string' ? r.url : '',
    thumbnail: typeof r.thumbnail === 'string' ? r.thumbnail : '',
    description: clean(r.description || '', 500),
    published: r.published || '',
    year: r.year != null ? clean(String(r.year), 20) : '',
    duration: r.duration != null ? clean(String(r.duration), 40) : '',
    imdb: r.imdb != null ? clean(String(r.imdb), 20) : '',
    categories: Array.isArray(r.categories) ? r.categories.filter(x => typeof x === 'string') : [],
    downloads: (Array.isArray(r.downloads) ? r.downloads : [])
      .filter(d => d && typeof d === 'object')
      .map(d => ({
        label: clean(d.label || '', 160),
        host: clean(d.host || '', 40),
        type: clean(d.type || '', 20),
        quality: d.quality != null ? clean(String(d.quality), 20) : '',
        size: clean(d.size || '', 20),
        url: typeof d.url === 'string' ? d.url : ''
      }))
  };
}
export function parseDlResponse(body) {
  if (!body || typeof body !== 'object') return null;
  const downloads = (Array.isArray(body.downloads) ? body.downloads : [])
    .filter(d => d && typeof d === 'object')
    .map(d => ({
      label: clean(d.label || '', 160),
      host: clean(d.host || '', 40),
      type: clean(d.type || '', 20),
      quality: d.quality != null ? clean(String(d.quality), 20) : '',
      size: clean(d.size || '', 20),
      url: typeof d.url === 'string' ? d.url : '',
      filename: clean(d.filename || '', 200),
      stream_url: typeof d.stream_url === 'string' ? d.stream_url : '',
      download_url: typeof d.download_url === 'string' ? d.download_url : ''
    }));
  return {
    title: clean(body.title || '', 200),
    url: typeof body.url === 'string' ? body.url : '',
    thumbnail: typeof body.thumbnail === 'string' ? body.thumbnail : '',
    filename: clean(body.filename || '', 200),
    size: clean(body.size || '', 20),
    download_url: typeof body.download_url === 'string' ? body.download_url : '',
    stream_url: typeof body.stream_url === 'string' ? body.stream_url : '',
    downloads
  };
}
// Find the dl entry for the option the user picked on the details card:
// same file URL first, then same label, then same host + type.
export function matchDlOption(dl, option) {
  if (!dl || !option) return null;
  const list = dl.downloads || [];
  return list.find(d => option.url && d.url && d.url === option.url)
    || list.find(d => option.label && d.label && d.label === option.label)
    || list.find(d => option.host && d.host && d.host === option.host && option.type && d.type && d.type === option.type)
    || null;
}
// A direct file URL Baileys can fetch as media. Telegram post links
// (t.me) are not files — they need the Telegram app, not an upload.
export function isDirectFileUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (host === 't.me' || host === 'telegram.me' || host.endsWith('.t.me')) return false;
    if (isPrivateOrReservedHost(host)) return false;
    return true;
  } catch { return false; }
}
// Button ids: `pupil:<flowId>:<n>` (search result) and
// `pupil:<flowId>:q<n>` (quality option on the details card).
export function parseButtonId(value) {
  const m = String(value || '').trim().match(/^pupil:(\d+):(?:q(\d{1,3})|(\d{1,3}))$/);
  if (!m) return null;
  return { flowId: Number(m[1]), kind: m[2] ? 'quality' : 'result', index: Number(m[2] || m[3]) };
}
export function optionTitle(opt) {
  const base = String(opt?.quality || opt?.host || 'Download');
  const size = String(opt?.size || '');
  return clean([base, size].filter(Boolean).join(' • '), 24) || 'Download';
}
export function optionDescription(opt) {
  return clean(opt?.label || [opt?.host, opt?.type, opt?.size].filter(Boolean).join(' • '), 72) || 'Download option';
}
export function detailCaption(info) {
  const lines = ['*🎬 PUPILVIDEO*', '', '*' + clean(info.title || 'Movie', 160) + '*'];
  if (info.year) lines.push('📅 *Year:* ' + clean(info.year, 20));
  if (info.categories?.length) lines.push('🎭 *Categories:* ' + clean(info.categories.join(', '), 160));
  if (info.duration) lines.push('⏱️ *Duration:* ' + clean(info.duration, 40));
  if (info.imdb) lines.push('⭐ *IMDb:* ' + clean(info.imdb, 20));
  const summary = clean(info.description || '', 600);
  if (summary) lines.push('', '📝 *About:*', summary.slice(0, 500));
  lines.push('', '⬇️ *Choose a download option below.*', '⏳ Expires in 30 minutes', '*✦ Zero MD*');
  return lines.join('\n');
}
export function formatSearch(query, results) {
  return ['*╭━━〔 🎬 PUPILVIDEO SEARCH 〕━━╮*', '', '🔎 *Search:* ' + bold(query), '📦 *Results:* ' + bold(results.length), '', 'Choose a title from the carousel below.', '⏳ Expires in 30 minutes', '*✦ Zero MD*'].join('\n');
}
export function buildSearchCards(results, flowId) {
  const cards = [];
  for (let i = 0; i < results.length; i++) {
    const thumb = results[i].thumbnail;
    if (!thumb || !validImage(thumb)) continue;
    cards.push(carouselCard({
      image: { url: thumb },
      caption: '🎬 ' + clean(results[i].title, 70) +
        (results[i].categories?.length ? '\n🎭 ' + clean(results[i].categories.slice(0, 3).join(', '), 60) : ''),
      buttonText: '▶ Select',
      buttonId: 'pupil:' + flowId + ':' + (i + 1)
    }));
  }
  return cards;
}

// --- poster fetch (search-list fallback only) ----------------------------
async function fetchImage(imageUrl) {
  try {
    const u = new URL(imageUrl);
    if (u.protocol !== 'https:') return null;
    const response = await fetch(u, {
      headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0 (compatible; Zero-MD/1.0)' },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) return null;
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().startsWith('image/')) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > 8 * 1024 * 1024) return null;
    return { buffer, mime: contentType.split(';')[0] || 'image/jpeg' };
  } catch { return null; }
}

// --- search --------------------------------------------------------------
async function search(c, query) {
  if (!query) return say(c, '*Usage: .pupil Movie Name*');
  const body = await api('search', { query });
  const results = parseSearchResponse(body);
  if (!results.length) return say(c, '*😕 No results found. Try another title.*');
  setSession(c, { mode: 'search', items: results, query });
  const flowId = getSession(c).flowId;
  // Carousel attempt: one card per result with its poster. A card tap
  // sends id `pupil:<flowId>:<n>`. Fewer than 2 posters, or a failed
  // carousel send, falls back to the native list below — same results,
  // same ids, same next steps.
  const cards = buildSearchCards(results, flowId);
  if (cards.length >= 2) {
    const sent = await sendCarousel(c.sock, c.jid,
      { body: formatSearch(query, results), footer: '✦ Zero MD', cards }, c.m);
    if (sent) {
      const current = getSession(c);
      if (current) {
        current.promptId = sent?.key?.id || null;
        current.busy = false;
        rememberMenuFlow(c, current, sent.key.id);
      }
      return sent;
    }
  }
  return sendSearchList(c, query, results, flowId);
}

async function sendSearchList(c, query, results, flowId) {
  const sections = [];
  for (let start = 0; start < results.length; start += 10) {
    const chunk = results.slice(start, start + 10);
    sections.push({
      title: 'Results ' + (start + 1) + '–' + (start + chunk.length),
      rows: chunk.map((item, j) => ({
        id: 'pupil:' + flowId + ':' + (start + j + 1),
        title: clean((start + j + 1) + '. ' + item.title, 24),
        description: clean(item.categories.slice(0, 3).join(', ') || item.summary, 72)
      }))
    });
  }
  const text = formatSearch(query, results);
  const nativeFlow = [{ text: 'Select Title', sections }];
  const firstThumb = results.find(r => validImage(r.thumbnail))?.thumbnail || '';
  let sent = null;
  const poster = firstThumb ? await fetchImage(firstThumb) : null;
  if (poster) {
    try {
      sent = await c.sock.sendMessage(c.jid, {
        image: poster.buffer, mimetype: poster.mime, caption: text,
        footer: '✦ Zero MD', nativeFlow
      }, { quoted: c.m });
    } catch (error) {
      console.warn('[PUPIL MENU] Poster+list failed; sending list only:', clean(error.message, 140));
      sent = null;
    }
  }
  if (!sent) {
    sent = await c.sock.sendMessage(c.jid, { text, footer: '✦ Zero MD', nativeFlow }, { quoted: c.m });
  }
  const current = getSession(c);
  if (current && sent?.key?.id) {
    current.promptId = sent.key.id;
    current.busy = false;
    rememberMenuFlow(c, current, sent.key.id);
  }
  return sent;
}

// --- details card ----------------------------------------------------------
async function openMovie(c, item) {
  const body = await api('info', { url: item.url });
  const info = parseInfoResponse(body);
  if (!info) throw new Error('Could not read the movie details.');
  const previous = getSession(c) || {};
  setSession(c, { ...previous, mode: 'movie', title: info.title || item.title, url: item.url, thumbnail: info.thumbnail, info, downloads: info.downloads });
  if (!info.downloads.length) {
    await sendDetailsCard(c, info, []);
    return say(c, '*❌ No download options found for this movie.*');
  }
  return sendDetailsCard(c, info, info.downloads.slice(0, 10));
}

async function sendDetailsCard(c, info, options) {
  const flowId = getSession(c)?.flowId;
  const rows = options.map((opt, i) => ({ id: 'pupil:' + flowId + ':q' + (i + 1), title: optionTitle(opt), description: optionDescription(opt) }));
  const nativeFlow = rows.length ? [{ text: 'Select Download', sections: [{ title: 'Download Options', rows }] }] : [];
  const caption = detailCaption(info);
  const imageUrl = validImage(info.thumbnail) ? info.thumbnail : '';
  let sent = null;
  // Combined single message: poster as the interactive header, caption
  // as the body, quality list as nativeFlow (same shape .cz uses).
  if (imageUrl) {
    try {
      sent = await c.sock.sendMessage(c.jid, {
        image: { url: imageUrl }, caption, footer: '✦ Zero MD',
        ...(nativeFlow.length ? { nativeFlow } : {})
      }, { quoted: c.m });
    } catch (error) {
      console.warn('[PUPIL DETAILS] Poster card failed; sending text card:', clean(error.message, 140));
      sent = null;
    }
  }
  if (!sent) {
    sent = await c.sock.sendMessage(c.jid, {
      text: caption + (imageUrl ? '' : '\n\n🖼️ *Poster image is not available from the source.*'),
      footer: '✦ Zero MD', ...(nativeFlow.length ? { nativeFlow } : {})
    }, { quoted: c.m });
  }
  const current = getSession(c);
  if (current && sent?.key?.id) {
    current.promptId = sent.key.id;
    current.busy = false;
    rememberMenuFlow(c, current, sent.key.id);
  }
  return sent;
}

// --- verified large-file delivery (Pupil-local, no new files) -----------
// WHY: the old path passed the Drive Worker URL straight to Baileys as
// `document: { url }`. Baileys fetches it with `getHttpStream` (plain
// fetch, NO timeout, NO size check) and encrypts it with
// `encryptedStream`, which reads the stream to the end and trusts
// stream-end as "the file is complete": it computes fileLength and the
// SHA-256 of *whatever bytes arrived*, with no check against the server's
// declared Content-Length. Verified live on Node 24: when an upstream
// ends a chunked (no Content-Length) response cleanly after partial
// data, undici raises NO error — the consumer sees a clean end with a
// truncated file. (With a declared Content-Length, undici DOES raise,
// so that case fails loudly.) A Drive Worker that cuts the stream early
// — signed-token expiry (`t=<unix-ts>.<sig>`), worker timeout, network
// drop — can therefore make Baileys encrypt, upload and SEND a truncated
// movie as if it were complete. On the recipient's phone the download
// then stalls part-way and WhatsApp reports the document as "no longer
// available". This block removes that whole class: download to disk
// first (streaming, never in RAM), RESUME with Range, RETRY with a
// FRESH signed URL, VERIFY (byte count + video magic) before WhatsApp
// ever sees it, upload from the local file, delete the temp file always.
// A failure is an honest short error, never a corrupt send.
// `.cz` is untouched — it still uses lib/cinesubz-delivery.js. This
// block imports no sharp and no other repo helper, so the plugin stays
// testable in a bare checkout with no node_modules.
const DL_MAX_ATTEMPTS = 4;
const DL_STALL_MS = 90 * 1000; // no data at all for this long = dead connection
const DL_ATTEMPT_TIMEOUT_MS = 60 * 60 * 1000; // hard cap per attempt (a slow 763 MB fetch is fine)
const DL_UPLOAD_ATTEMPTS = 3;
const DL_SIZE_TEXT_TOLERANCE = 0.05; // ±5% when only the "763.5 MB" text is available (decimal vs binary units)
const DL_DISK_MARGIN_BYTES = 256 * 1024 * 1024;
const DL_MAX_THUMBNAIL_BYTES = 100 * 1024;

const dlLog = (logger, level, message) => {
  try {
    if (typeof logger?.[level] === 'function') logger[level]('[PUPIL DELIVERY] ' + message);
    else if (typeof logger === 'function') logger('[PUPIL DELIVERY] ' + message);
    else console[level === 'error' ? 'error' : 'log']('[PUPIL DELIVERY] ' + message);
  } catch {}
};

// Same units as the old parseCineSubzSize: MB/GB are decimal (1000-based),
// MiB/GiB are binary (1024-based). "763.5 MB" = 763,500,000.
export function parseSizeText(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  const text = String(value ?? '').trim();
  if (!text) return 0;
  const match = text.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(bytes?|b|kb|kib|mb|mib|gb|gib|tb|tib)?/i);
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = (match[2] || 'bytes').toLowerCase();
  const powers = { b: 1, byte: 1, bytes: 1, kb: 1000, kib: 1024, mb: 1000 ** 2, mib: 1024 ** 2, gb: 1000 ** 3, gib: 1024 ** 3, tb: 1000 ** 4, tib: 1024 ** 4 };
  return amount * (powers[unit] || 1);
}

const dlFileSize = p => { try { return fs.statSync(p).size; } catch { return 0; } };
const dlRemoveQuietly = p => { try { fs.rmSync(p, { force: true }); } catch {} };
const dlRandomId = () => crypto.randomBytes(6).toString('hex');
// SHA-256 of a local file, streamed (never loaded into memory) — used
// to prove the file WhatsApp actually received is the file on disk.
const dlFileSha256 = filePath => new Promise((resolve, reject) => {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  stream.on('error', reject);
  stream.on('data', chunk => hash.update(chunk));
  stream.on('end', () => resolve(hash.digest('hex')));
});
// fileLength in a sent proto message can be a number, a numeric string,
// or a protobuf Long — normalise it to a plain number (0 = unreadable).
const dlNormFileLength = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') { const n = Number(value); return Number.isFinite(n) ? n : 0; }
  if (value && typeof value.toNumber === 'function') { try { return value.toNumber(); } catch { return 0; } }
  if (value && typeof value.low === 'number') return value.low >>> 0;
  return 0;
};
// fileSha256 in a sent proto message is a Uint8Array/Buffer — to hex.
const dlNormSha256Hex = value => {
  try {
    if (!value) return '';
    if (typeof value === 'string') return value.toLowerCase();
    return Buffer.from(value).toString('hex');
  } catch { return ''; }
};
const dlIsAuthStatus = status => status === 401 || status === 403;
const dlIsPermanentStatus = status => status === 404 || status === 410;

function dlTotalFromContentRange(range) {
  const m = String(range || '').match(/\/(\d+)\s*$/);
  return m ? Number(m[1]) : 0;
}
function dlStartFromContentRange(range) {
  const m = String(range || '').match(/^bytes\s+(\d+)-/i);
  return m ? Number(m[1]) : NaN;
}
// Real video container, not an HTML error page: MP4 starts with a box
// length then "ftyp", MKV starts with the EBML header 1A 45 DF A3.
export function looksLikeVideo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return false;
  if (buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) return true; // ftyp
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return true; // EBML
  return false;
}

function dlFreeDiskBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch { return -1; } // unknown: do not block the download on the guard
}

// One HTTP attempt: stream `url` into partPath (resuming at `offset` when
// the server honours Range), with a stall watchdog and a hard timeout.
// Returns { bytes, serverTotal, resumed }. Throws on HTTP/network/stall/
// timeout errors. The caller owns verification and retries.
async function dlDownloadAttempt({ url, partPath, offset, maxBytes, stallMs, timeoutMs, knownTotal, logger }) {
  const controller = new AbortController();
  let stallTimer = null;
  let totalTimer = null;
  let abortReason = '';
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      abortReason = 'stall';
      try { controller.abort(); } catch {}
    }, stallMs);
    if (typeof stallTimer.unref === 'function') stallTimer.unref();
  };
  totalTimer = setTimeout(() => {
    abortReason = 'timeout';
    try { controller.abort(); } catch {}
  }, timeoutMs);
  if (typeof totalTimer.unref === 'function') totalTimer.unref();

  try {
    const headers = { 'User-Agent': 'Zero-MD/1.0', Accept: '*/*' };
    if (offset > 0) headers.Range = 'bytes=' + offset + '-';
    armStall();
    const response = await fetch(url, {
      redirect: 'follow',
      headers,
      signal: controller.signal
    }).catch(error => {
      if (abortReason === 'stall') throw Object.assign(new Error('download stalled (no data for ' + Math.round(stallMs / 1000) + 's)'), { code: 'STALL', retryable: true });
      if (abortReason === 'timeout') throw Object.assign(new Error('download timed out after ' + Math.round(timeoutMs / 60000) + ' min'), { code: 'TIMEOUT', retryable: true });
      throw Object.assign(new Error('download failed: ' + (error?.message || error)), { code: 'NETWORK', retryable: true });
    });

    if (dlIsAuthStatus(response.status)) {
      try { await response.body?.cancel(); } catch {}
      throw Object.assign(new Error('HTTP ' + response.status + ' — download link expired or denied'), { code: 'AUTH', retryable: true, auth: true });
    }
    if (dlIsPermanentStatus(response.status)) {
      try { await response.body?.cancel(); } catch {}
      throw Object.assign(new Error('HTTP ' + response.status + ' — media link was not found or has expired'), { code: 'NOT_FOUND', retryable: false, permanent: true });
    }
    if (response.status === 416 && offset > 0) {
      const total = dlTotalFromContentRange(response.headers.get('content-range'));
      try { await response.body?.cancel(); } catch {}
      if (total > 0 && total === offset) return { bytes: offset, serverTotal: total, resumed: true, alreadyComplete: true };
      throw Object.assign(new Error('HTTP 416 — cannot resume this download'), { code: 'RANGE', retryable: true });
    }
    if (response.status !== 200 && response.status !== 206) {
      try { await response.body?.cancel(); } catch {}
      throw Object.assign(new Error('HTTP ' + response.status), { code: 'HTTP_' + response.status, retryable: response.status >= 500 });
    }

    // A server that ignores Range returns 200: restart from 0 instead of
    // appending the full file to an incomplete prefix.
    let append = offset > 0 && response.status === 206;
    let serverTotal = 0;
    if (append) {
      const range = response.headers.get('content-range') || '';
      const start = dlStartFromContentRange(range);
      serverTotal = dlTotalFromContentRange(range);
      if (!Number.isFinite(start) || start !== offset) append = false;
      // The file behind a refreshed signed URL must be the same file:
      // a different total means the resume prefix is for another file.
      if (append && knownTotal > 0 && serverTotal > 0 && serverTotal !== knownTotal) append = false;
    }
    if (!append) {
      offset = 0;
      serverTotal = Number(response.headers.get('content-length') || 0) || 0;
    }
    if (serverTotal > 0 && serverTotal > maxBytes) {
      try { await response.body?.cancel(); } catch {}
      throw Object.assign(new Error('file larger than the 2 GB WhatsApp limit'), { code: 'TOO_LARGE', retryable: false, permanent: true });
    }
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
      try { await response.body?.cancel(); } catch {}
      throw Object.assign(new Error('host returned an HTML page instead of a media file'), { code: 'HTML', retryable: false, permanent: true });
    }
    if (!response.body) throw new Error('empty response body');

    const out = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
    let received = 0;
    let firstChunk = null;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armStall(); // data arrived: the connection is alive
        if (!firstChunk && value?.length) firstChunk = Buffer.from(value.subarray(0, 8));
        received += value.length;
        if (offset + received > maxBytes) {
          await reader.cancel().catch(() => {});
          throw Object.assign(new Error('file larger than the 2 GB WhatsApp limit'), { code: 'TOO_LARGE', retryable: false, permanent: true });
        }
        if (!out.write(Buffer.from(value))) {
          // Wait for drain, removing the error listener when it fires so
          // repeated backpressure waits do not accumulate listeners.
          await new Promise((resolve, reject) => {
            const onError = err => { out.removeListener('drain', onDrain); reject(err); };
            const onDrain = () => { out.removeListener('error', onError); resolve(); };
            out.once('drain', onDrain);
            out.once('error', onError);
          });
        }
      }
      await new Promise((resolve, reject) => {
        out.once('error', reject);
        out.end(resolve);
      });
    } catch (error) {
      try { out.destroy(); } catch {}
      if (error?.code === 'TOO_LARGE' || error?.permanent) dlRemoveQuietly(partPath);
      if (error?.name === 'AbortError' || abortReason) {
        if (abortReason === 'stall') throw Object.assign(new Error('download stalled (no data for ' + Math.round(stallMs / 1000) + 's)'), { code: 'STALL', retryable: true });
        if (abortReason === 'timeout') throw Object.assign(new Error('download timed out after ' + Math.round(timeoutMs / 60000) + ' min'), { code: 'TIMEOUT', retryable: true });
      }
      throw error;
    }
    if (!received && !offset) throw Object.assign(new Error('empty response'), { code: 'EMPTY', retryable: true });
    // The first bytes must be a real video container, not an error page
    // that slipped past the content-type check.
    if (offset === 0 && firstChunk && !looksLikeVideo(firstChunk)) {
      dlRemoveQuietly(partPath);
      throw Object.assign(new Error('downloaded file is not a video (bad magic bytes)'), { code: 'BAD_FORMAT', retryable: false, permanent: true });
    }
    return { bytes: offset + received, serverTotal, resumed: append };
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (totalTimer) clearTimeout(totalTimer);
  }
}

// Download `url` to a temp file and VERIFY it before returning.
// Verification order: (1) server-declared total (Content-Length /
// Content-Range) — exact byte match required; (2) the caller's
// expectedBytes (from the dl size text, e.g. "763.5 MB") — within ±5%,
// for servers that stream chunked with no declared total; (3) if neither
// is available the file is UNVERIFIABLE and is never sent.
// Retries resume with Range; on auth errors (401/403) and on a size
// mismatch the next attempt uses a FRESH signed URL from getFreshUrl()
// (the old token may have expired mid-download).
// Returns { ok, filePath, bytes, verifiedBy, attempts, reason, error }.
// On ok:false the partial temp file is removed. On ok:true the caller
// owns filePath and must delete it after the upload.
export async function downloadVerifiedFile({
  url, expectedBytes = 0, maxBytes = MAX_WHATSAPP_FILE_BYTES,
  getFreshUrl = null, logger = null, tmpDir = os.tmpdir(),
  stallMs = DL_STALL_MS, timeoutMs = DL_ATTEMPT_TIMEOUT_MS,
  maxAttempts = DL_MAX_ATTEMPTS
} = {}) {
  if (!url || typeof url !== 'string') return { ok: false, bytes: 0, attempts: 0, reason: 'no-url', error: new Error('no download URL') };
  const id = dlRandomId();
  const finalPath = path.join(tmpDir, 'pupil-' + id + '.mp4');
  const partPath = finalPath + '.part';
  let currentUrl = url;
  // Server-declared total only (exact). The size text ("763.5 MB") is
  // approximate (rounded, decimal vs binary) and must NOT be used for
  // the exact resume-consistency check — it would defeat every resume.
  let knownTotal = 0;
  let lastError = null;
  let attempts = 0;
  let downloadedBytes = 0;
  let verifiedBy = '';

  // Disk guard: fail fast instead of filling the runner's disk mid-movie.
  const need = (expectedBytes > 0 ? expectedBytes : 1024 * 1024 * 1024) + DL_DISK_MARGIN_BYTES;
  const free = dlFreeDiskBytes(tmpDir);
  if (free >= 0 && free < need) {
    const msg = 'not enough free disk space to download this movie (' + Math.round(free / 1048576) + ' MB free, need ~' + Math.round(need / 1048576) + ' MB)';
    dlLog(logger, 'error', msg);
    return { ok: false, bytes: 0, attempts: 0, reason: 'no-space', error: new Error(msg) };
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    const offset = dlFileSize(partPath);
    try {
      const result = await dlDownloadAttempt({
        url: currentUrl, partPath, offset, maxBytes, stallMs, timeoutMs, knownTotal, logger
      });
      downloadedBytes = result.bytes;
      if (result.serverTotal > 0) knownTotal = result.serverTotal;
      // --- verification ---
      if (result.serverTotal > 0) {
        if (downloadedBytes === result.serverTotal) { verifiedBy = 'server'; break; }
        lastError = new Error('incomplete download: got ' + downloadedBytes + ' of ' + result.serverTotal + ' bytes');
        dlLog(logger, 'warn', 'attempt ' + attempt + ': ' + lastError.message + ' — retrying');
        if (downloadedBytes > result.serverTotal) dlRemoveQuietly(partPath);
      } else if (expectedBytes > 0) {
        const diff = Math.abs(downloadedBytes - expectedBytes) / expectedBytes;
        if (diff <= DL_SIZE_TEXT_TOLERANCE) { verifiedBy = 'size-text'; break; }
        lastError = new Error('incomplete download: got ' + downloadedBytes + ' bytes, expected ~' + expectedBytes + ' bytes');
        dlLog(logger, 'warn', 'attempt ' + attempt + ': ' + lastError.message + ' — retrying');
      } else {
        lastError = new Error('could not verify the download: server gave no file size');
        dlLog(logger, 'error', lastError.message);
        break;
      }
    } catch (error) {
      lastError = error;
      dlLog(logger, 'warn', 'attempt ' + attempt + ' failed: ' + (error?.message || error));
      if (error?.permanent || error?.code === 'TOO_LARGE') break;
      if (error?.code === 'BAD_FORMAT' || error?.code === 'HTML') break;
    }
    if (attempt >= maxAttempts) break;
    // Next attempt with a fresh signed URL: the old token may have
    // expired (401/403, or a mid-download cut). Refreshing is cheap and
    // always safe — the /dl call is re-run for the same movie/option.
    if (typeof getFreshUrl === 'function') {
      try {
        const fresh = await getFreshUrl();
        if (fresh && typeof fresh === 'string' && fresh !== currentUrl) {
          dlLog(logger, 'log', 'attempt ' + (attempt + 1) + ': using a fresh download URL');
          currentUrl = fresh;
        }
      } catch (error) {
        dlLog(logger, 'warn', 'could not refresh the download URL: ' + (error?.message || error));
      }
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(2000 * attempt, 8000)));
  }

  if (!verifiedBy) {
    dlRemoveQuietly(partPath);
    dlRemoveQuietly(finalPath);
    const reason = lastError?.code === 'TOO_LARGE' ? 'too-large'
      : lastError?.code === 'NOT_FOUND' ? 'not-found'
      : lastError?.code === 'AUTH' ? 'token-expired'
      : lastError?.code === 'BAD_FORMAT' || lastError?.code === 'HTML' ? 'bad-format'
      : /could not verify/.test(lastError?.message || '') ? 'unverifiable'
      : /incomplete download/.test(lastError?.message || '') ? 'size-mismatch'
      : 'download-failed';
    return { ok: false, bytes: downloadedBytes, attempts, reason, error: lastError };
  }
  try { fs.renameSync(partPath, finalPath); } catch (error) {
    return { ok: false, bytes: downloadedBytes, attempts, reason: 'download-failed', error };
  }
  // Final guard: the file on disk must be exactly what was verified.
  const onDisk = dlFileSize(finalPath);
  if (onDisk !== downloadedBytes || onDisk <= 0) {
    dlRemoveQuietly(finalPath);
    return { ok: false, bytes: downloadedBytes, attempts, reason: 'size-mismatch', error: new Error('verified size ' + downloadedBytes + ' but file on disk is ' + onDisk) };
  }
  dlLog(logger, 'log', 'downloaded ' + downloadedBytes + ' bytes, verified by ' + verifiedBy + ' (' + attempts + ' attempt' + (attempts > 1 ? 's' : '') + ')');
  return { ok: true, filePath: finalPath, bytes: downloadedBytes, verifiedBy, attempts };
}

// Poster as jpegThumbnail, exactly like .cz: ANY image format is
// resized to a 300x300 JPEG with sharp, so the poster always lands on
// the document where it says MP4. The old version only accepted a raw
// JPEG under 100 KB, so a WebP/PNG (or large) poster was silently
// skipped and WhatsApp showed a generic MP4 icon instead.
// A failure still only skips the thumbnail — the message sends fine.
async function dlFetchPosterThumbnail(posterUrl, logger) {
  if (!posterUrl || typeof posterUrl !== 'string') return undefined;
  try {
    const u = new URL(posterUrl);
    if (u.protocol !== 'https:') return undefined;
    const response = await fetch(u, {
      headers: { Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*' },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) return undefined;
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/')) return undefined;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) return undefined;
    const jpeg = await sharp(bytes, { failOn: 'none' })
      .rotate()
      .resize({ width: 300, height: 300, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 65, mozjpeg: true })
      .toBuffer();
    if (!jpeg.length || jpeg.length > DL_MAX_THUMBNAIL_BYTES) return undefined;
    return jpeg;
  } catch (error) {
    dlLog(logger, 'warn', 'poster thumbnail skipped: ' + (error?.message || error));
    return undefined;
  }
}

// Upload an already-verified local file to WhatsApp, streamed from disk
// (never loaded into memory). A transient upload failure is retried from
// the same local file — no re-download needed.
// Post-upload verification (Elaina 1.4.7 `prepareWAMessageMedia` /
// `encryptedStream` / `getWAUploadToServer` — official source): Baileys
// counts `fileLength` from whatever the stream delivers with NO check
// against an expected size, and the media upload is trusted as soon as
// the server returns a URL/directPath, with NO check the server stored
// the full file. So a short stream read or a cut upload can still send
// a message — and the recipient's download then stalls halfway and
// WhatsApp reports "document no longer available". This function closes
// that hole: the message declares the verified local size (`fileLength`
// overrides Baileys' computed value — `...uploadData` is spread after
// it in `prepareWAMessageMedia`), and after every send the returned
// message's `documentMessage.fileLength` AND `fileSha256` are checked
// against the local file. A definite mismatch is an upload failure and
// is retried; only a message whose media provably matches the local
// file counts as sent.
// Returns { sent, bytes, attempts, reason, error }.
export async function uploadVerifiedFile({
  sock, jid, quoted = null, filePath, fileName, caption,
  posterUrl = '', logger = null, maxAttempts = DL_UPLOAD_ATTEMPTS
} = {}) {
  const fileSizeBytes = dlFileSize(filePath);
  if (fileSizeBytes <= 0) return { sent: false, bytes: 0, attempts: 0, reason: 'empty-file', error: new Error('local file is empty or missing') };
  if (fileSizeBytes > MAX_WHATSAPP_FILE_BYTES) return { sent: false, bytes: fileSizeBytes, attempts: 0, reason: 'too-large', error: new Error('file is over WhatsApp’s 2 GB upload limit') };
  const jpegThumbnail = await dlFetchPosterThumbnail(posterUrl, logger);
  // Hash once, reuse for every attempt — the local file never changes.
  let localSha256Hex = '';
  try { localSha256Hex = await dlFileSha256(filePath); } catch (error) {
    dlLog(logger, 'warn', 'could not hash local file, upload verification will be size-only: ' + (error?.message || error));
  }
  let lastError = null;
  let verifyFailed = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const sent = await sock.sendMessage(jid, {
        document: { stream: fs.createReadStream(filePath) },
        mimetype: 'video/mp4',
        fileName,
        // Declare the verified size — overrides Baileys' stream-counted
        // value in the built message (see the header comment above).
        fileLength: fileSizeBytes,
        ...(jpegThumbnail ? { jpegThumbnail } : {}),
        caption
      }, quoted ? { quoted } : undefined);
      if (sent) {
        // Verify the media WhatsApp actually received matches the file
        // on disk. A definite mismatch means the upload was short and
        // must be retried — never report a broken document as sent.
        const doc = sent?.message?.documentMessage || null;
        const sentLength = doc ? dlNormFileLength(doc.fileLength) : 0;
        const sentSha = doc ? dlNormSha256Hex(doc.fileSha256) : '';
        const lengthMismatch = sentLength > 0 && sentLength !== fileSizeBytes;
        const shaMismatch = localSha256Hex && sentSha && sentSha !== localSha256Hex;
        if (lengthMismatch || shaMismatch) {
          verifyFailed = true;
          lastError = new Error('upload verification failed: WhatsApp received ' +
            (sentLength > 0 ? sentLength + ' bytes' : 'unknown size') +
            (shaMismatch ? ' with a different file hash' : '') +
            ', expected ' + fileSizeBytes + ' bytes');
          dlLog(logger, 'warn', 'upload attempt ' + attempt + ' failed verification: ' + lastError.message);
        } else {
          if (!doc || (!sentLength && !sentSha)) dlLog(logger, 'warn', 'upload attempt ' + attempt + ': sent message carried no media info to verify — accepting the send');
          dlLog(logger, 'log', 'uploaded ' + fileSizeBytes + ' bytes to WhatsApp (attempt ' + attempt + ')');
          return { sent: true, bytes: fileSizeBytes, attempts: attempt };
        }
      } else {
        lastError = new Error('sendMessage returned no message');
      }
    } catch (error) {
      lastError = error;
      dlLog(logger, 'warn', 'upload attempt ' + attempt + ' failed: ' + (error?.message || error));
    }
    if (attempt < maxAttempts) await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
  }
  return { sent: false, bytes: fileSizeBytes, attempts: maxAttempts, reason: verifyFailed ? 'upload-verify-failed' : 'upload-failed', error: lastError };
}

// Full Pupil delivery: verified download, then upload from the local
// file. The temp file is deleted afterwards — on success AND on failure.
// Returns { sent, bytes, verifiedBy, attempts, uploadAttempts, reason, error }.
export async function sendPupilVideo({
  sock, jid, quoted = null, downloadUrl, expectedSizeText = '',
  fileName, caption, posterUrl = '', getFreshUrl = null, logger = null,
  downloadOptions = {}, uploadOptions = {}
} = {}) {
  const expectedBytes = parseSizeText(expectedSizeText);
  if (expectedBytes > MAX_WHATSAPP_FILE_BYTES) {
    return { sent: false, bytes: expectedBytes, attempts: 0, reason: 'too-large', error: new Error('file is over WhatsApp’s 2 GB upload limit') };
  }
  const dl = await downloadVerifiedFile({
    url: downloadUrl, expectedBytes, getFreshUrl, logger, ...downloadOptions
  });
  if (!dl.ok) {
    dlLog(logger, 'error', 'delivery failed at download: ' + dl.reason + ' — ' + (dl.error?.message || ''));
    return { sent: false, bytes: dl.bytes, attempts: dl.attempts, reason: dl.reason, error: dl.error };
  }
  try {
    const up = await uploadVerifiedFile({
      sock, jid, quoted, filePath: dl.filePath, fileName, caption, posterUrl, logger, ...uploadOptions
    });
    if (!up.sent) {
      dlLog(logger, 'error', 'delivery failed at upload: ' + up.reason + ' — ' + (up.error?.message || ''));
      return { sent: false, bytes: dl.bytes, attempts: dl.attempts, uploadAttempts: up.attempts, reason: up.reason, error: up.error };
    }
    return { sent: true, bytes: dl.bytes, verifiedBy: dl.verifiedBy, attempts: dl.attempts, uploadAttempts: up.attempts };
  } finally {
    dlRemoveQuietly(dl.filePath);
    dlRemoveQuietly(dl.filePath + '.part');
  }
}

// --- delivery --------------------------------------------------------------
function cleanFileName(name, fallback = 'PupilVideo Movie.mp4') {
  const base = String(name || '').split('/').pop().replace(/[\u0000-\u001f\u007f]/g, '').trim() || fallback;
  return clean(base, 150).replace(/[\\/:*?"<>|]/g, '_');
}

async function deliverOption(c, session, option) {
  await react(c, '⬇️');
  // Short status message only: movie name in a quote, the upload line in
  // backticks, and the credit line below — no long PREPARING block.
  await say(c, '> 🎞️ *' + clean(session.title || 'Movie', 120) + '*\n> `🍿 Uploading to WhatsApp…`\n\n' + POWERED_BY);
  // Call dl at delivery time so the signed token in the download URL is fresh.
  const body = await api('dl', { url: session.url });
  const dl = parseDlResponse(body);
  if (!dl) throw new Error('Could not resolve the download.');
  const chosen = matchDlOption(dl, option);
  const downloadUrl = chosen?.download_url || dl.download_url || '';
  if (!downloadUrl) throw new Error('No direct download link for this option.');
  // Telegram options are posts, not files — Baileys cannot fetch a t.me
  // link as media. Tell the user where to get it instead of failing the
  // upload.
  if (!isDirectFileUrl(downloadUrl)) {
    return say(c, '*📺 Telegram option*\n\nThis option is a Telegram post, not a direct file. Open it in Telegram to download the movie:\n' + downloadUrl + '\n\n*✦ Zero MD*');
  }
  const sizeText = option.size || chosen?.size || dl.size || '';
  const sizeBytes = parseSizeText(sizeText);
  if (sizeBytes > MAX_WHATSAPP_FILE_BYTES) {
    return say(c, '⚠️ File size too large. This video is over WhatsApp’s 2 GB upload limit.\n\nPlease select a smaller quality or a file under 2 GB.');
  }
  const fileName = cleanFileName(chosen?.filename || dl.filename || (session.title || 'PupilVideo Movie') + '.mp4');
  // Short caption in the same style as the status message: movie name in
  // a quote, option + size in backticks, credit line below.
  const caption = '> 🎞️ *' + clean(session.title || dl.title || 'Movie', 120) + '*\n' +
    '> `🍿 ' + clean(option.label || option.host || 'Download', 80) + (sizeText ? ' • ' + clean(sizeText, 20) : '') + '`\n\n' +
    POWERED_BY;
  // Verified local delivery (Pupil-local functions above): the movie is
  // downloaded to disk and verified complete BEFORE it is uploaded to
  // WhatsApp. A truncated download is retried with a fresh signed URL
  // and never sent — the old URL-straight-to-Baileys path could silently
  // send a partial file, which is exactly the "download stalls halfway,
  // then document no longer available" failure. getFreshUrl re-calls
  // the dl API so a retry always uses a fresh signed token.
  const result = await sendPupilVideo({
    sock: c.sock, jid: c.jid, quoted: c.m,
    downloadUrl, expectedSizeText: sizeText, fileName, caption,
    posterUrl: session.thumbnail || dl.thumbnail || '',
    getFreshUrl: async () => {
      const freshBody = await api('dl', { url: session.url });
      const freshDl = parseDlResponse(freshBody);
      if (!freshDl) return '';
      const freshChosen = matchDlOption(freshDl, option);
      return freshChosen?.download_url || freshDl.download_url || '';
    },
    logger: console
  });
  if (result?.sent) {
    console.log('[PUPIL DELIVERY] sent ' + (result.bytes || 0) + ' bytes, verified by ' + (result.verifiedBy || '?') + ' (' + (result.attempts || 1) + ' download attempt' + ((result.attempts || 1) > 1 ? 's' : '') + ')');
    await react(c, '✅');
    return result;
  }
  // Honest short error — never a fake success, never a partial file.
  console.error('[PUPIL DELIVERY] failed: ' + (result?.reason || 'unknown') + ' — ' + (result?.error?.message || ''));
  const reasonText = {
    'too-large': '⚠️ File size too large. This video is over WhatsApp’s 2 GB upload limit.\n\nPlease select a smaller quality or a file under 2 GB.',
    'not-found': '⚠️ This download link has expired. Please search again and pick the movie once more.',
    'token-expired': '⚠️ The download link expired while downloading. Please try again — the bot will use a fresh link.',
    'size-mismatch': '⚠️ The download was incomplete, so the movie was not sent. Please try again.',
    'bad-format': '⚠️ The file from the source was not a valid video. Please try another option.',
    'unverifiable': '⚠️ The download could not be verified, so the movie was not sent. Please try again.',
    'no-space': '⚠️ The bot ran out of temporary space for this download. Please try again later.',
    'upload-failed': '⚠️ WhatsApp couldn’t upload this video right now. Please try again later or select another quality.',
    'upload-verify-failed': '⚠️ The upload to WhatsApp did not complete, so the movie was not sent. Please try again — the bot will re-upload it.',
    'download-failed': '⚠️ The download failed. Please try again.'
  }[result?.reason || ''] || '⚠️ WhatsApp couldn’t upload this video right now. Please try again later or select another quality.';
  await say(c, reasonText);
  return result;
}

// --- selection ---------------------------------------------------------------
async function choose(c, number, kind) {
  const session = getSession(c);
  if (!session) return false;
  if (session.mode === 'search') {
    if (kind !== 'result') {
      await say(c, '*❌ This menu is old. Run `.pupil <movie name>` again to search.*');
      return true;
    }
    const item = session.items[number - 1];
    if (!item) { await say(c, '*❌ Invalid result number.*'); return true; }
    await react(c, '🎬');
    await openMovie(c, item);
    return true;
  }
  if (session.mode === 'movie') {
    if (kind !== 'quality') {
      await say(c, '*❌ This menu is old — pick a download option on the details card, or run `.pupil <movie name>` again.*');
      return true;
    }
    const option = session.downloads[number - 1];
    if (!option) { await say(c, '*❌ Invalid option number.*'); return true; }
    await deliverOption(c, session, option);
    return true;
  }
  return false;
}

async function plainReply(c, text) {
  let value = String(text || '').trim();
  let message = c.m?.message || {};
  // Handle ephemeral / view-once wrappers before reading interactive replies.
  for (let i = 0; i < 8; i++) {
    const wrapped = message.ephemeralMessage?.message
      || message.viewOnceMessage?.message
      || message.viewOnceMessageV2?.message
      || message.documentWithCaptionMessage?.message
      || message.editedMessage?.message;
    if (!wrapped) break;
    message = wrapped;
  }
  const interactive = message?.interactiveResponseMessage?.nativeFlowResponseMessage;
  // Prefer the actual WhatsApp row/button ID over any parser-generated text.
  let nativeSelection = message?.listResponseMessage?.singleSelectReply?.selectedRowId
    || message?.buttonsResponseMessage?.selectedButtonId
    || message?.templateButtonReplyMessage?.selectedId
    || '';
  if (!nativeSelection && interactive?.paramsJson) {
    try {
      const params = JSON.parse(interactive.paramsJson);
      nativeSelection = params.id || params.selectedId || params.row_id || params.rowId || params.selected_row_id || params.selectedRowId || params.button_id || params.buttonId || params.selection_id || params.selectionId || '';
    } catch {}
  }
  if (nativeSelection) value = String(nativeSelection).trim();
  value = String(value || '').trim();
  // Not a PupilVideo button — let the next plugin (or the router) handle it.
  const parsed = parseButtonId(value);
  if (!parsed) return false;
  const { flowId, kind, index } = parsed;
  // Resolve against the flowId embedded in the button id, never against
  // the rotated current session. An unknown/expired flow gets a short
  // "search again" reply, not a crash and not a wrong-menu action.
  const flow = getMenuFlow(c, flowId);
  if (!flow) {
    await say(c, '*⏳ This menu expired. Run `.pupil <movie name>` again to search.*');
    return true;
  }
  // Second tap on the same button while the first is still working: no-op.
  if (flow.busy) return true;
  updateMenuFlow(c, flowId, { busy: true });
  setSession(c, { ...flow, busy: true });
  try {
    return await choose(c, index, kind);
  } catch (error) {
    console.error('[PUPIL REPLY]', error?.stack || error);
    await react(c, '⚠️');
    await say(c, '*❌ PupilVideo error:* ' + bold(error.message || 'Unknown error'));
    return true;
  } finally {
    updateMenuFlow(c, flowId, { busy: false });
    const current = getSession(c);
    if (current?.flowId === flowId && current.busy) setSession(c, { ...current, busy: false });
  }
}

export default {
  name: 'pupil',
  aliases: ['pupilvideo', 'pv'],
  category: 'download',
  ownerOnly: false,
  desc: 'PupilVideo Sinhala dubbed movies: search carousel, quality picker, video document delivery',
  async onMessage(context) { return plainReply(context, context.text); },
  async run(c) {
    const raw = String(c.text || '').trim();
    // Defensive: strip a leading command word if the router ever passes it.
    const query = raw.replace(/^(pupilvideo|pupil|pv)\s+/i, '').trim();
    try {
      await react(c, '🔎');
      if (!KEY) throw new Error('The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
      if (!query || query.toLowerCase() === 'help') {
        return say(c, '*🎬 PUPILVIDEO*\n\n*.pupil Movie Name* — Search Sinhala dubbed movies\n\n🎬 Pick a title from the carousel\n⬇️ Pick a download option from the details card\n📥 Movies are sent as video documents with the poster thumbnail\n\n*✦ Zero MD*');
      }
      return search(c, query);
    } catch (error) {
      console.error('[PUPIL]', error?.stack || error);
      await react(c, '⚠️');
      return say(c, '*❌ PupilVideo error:* ' + bold(error.message || 'Unknown error'));
    }
  }
};
