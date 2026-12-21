// Zero MD — Tamil movie search + download (Supun tamilmovies API).
// All 8 endpoints, verified live Dec 19 via the custom.supunofc
// connector (same SUPUN_API_KEY as Wal Katha):
//   /home, /popular, /latest, /search, /movie, /movie/full, /series, /dl
// Source site is tamilmovies.download. /dl resolves the short links
// (wire12.com) to direct MP4s on a CDN (finalUrl + fileName + verified).
// Flow: search/latest -> ONE native-menu message (list text + native
// rows + PAGES rows; the numbered text list lives in the same message —
// no separate nav-buttons message) -> pick a movie -> ONE details
// message (poster header + details + quality buttons in a single
// Button send) -> pick a quality -> the resolved link is HEAD-checked
// first (a dead CDN file never starts a fake download; a fresh /dl
// re-resolve and the movie's other qualities are tried before giving
// up) -> direct MP4, streamed to disk, sent as a document. ONE status
// message covers the whole delivery (checking → downloading → done /
// failed / limit), edited in place — progress and the result never
// arrive as separate messages.
// Second-selection fix (Wal Katha pattern): a number reply may quote ANY
// message this plugin sent (list, nav buttons, details, quality buttons)
// — each is tracked with its stage — so picking a second movie or a
// second quality from the same menu works. The same pick arriving twice
// is deduped per-action (inFlight); the session is never held busy
// during a delivery.
// Size: WhatsApp documents cap at 2 GB. A quality over 2 GB is NOT
// faked — the direct download link is sent as text instead, so the user
// can still get it. Files up to 2 GB are streamed to disk (dl.js
// downloadWithRetry) and sent as a document with a progress message.
// Requires SUPUN_API_KEY in the runtime environment (GitHub secret).
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { downloadWithRetry, formatBytes, MAX_BYTES, parseDlUrl, sanitizeFileName } from './dl.js';
import { smartTruncateTitle, fullTitleDescription } from '../lib/native-list-titles.js';
import { unlink } from 'node:fs/promises';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = process.env.SUPUN_API_BASE || 'https://supunofc.site/api/tamilmovies';
const API_KEY = process.env.SUPUN_API_KEY || '';
const TTL = 15 * 60 * 1000;
const PAGE_SIZE = 10;
const MAX_QUALITY_BUTTONS = 4;
const PROGRESS_EDIT_MIN_MS = 5000;
const PROGRESS_EDIT_MIN_PCT = 5;
const sessions = new Map();
// Per-action in-flight picks (multi-selection): keyed
// `${sessionId}:${stage}:${index}` so only the SAME pick is deduped —
// a different pick from the same menu proceeds immediately.
const inFlight = new Set();
let sequence = 0;

const clean = (v, max = 180) => String(v ?? '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

const keyOf = c => getPluginSessionKey(c);

const safeHttps = value => {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : '';
  } catch { return ''; }
};

const safeHttp = value => {
  try {
    const u = new URL(String(value || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.toString() : '';
  } catch { return ''; }
};

function save(map, key, value) {
  const prev = map.get(key);
  const id = Number.isInteger(value?.id) ? value.id : ++sequence;
  // Carry the prompt tracking across stage transitions — dropping it
  // orphans every quoted reply (the same class of bug as re-minting
  // the menu id: a reply quoting the list would no longer resolve).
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

// Bottom branding for this plugin — exactly ONCE per message,
// at the very bottom, in small caps (same line as Wal Katha).
const BRAND_LINE = '> ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';

async function api(endpoint, params) {
  if (!API_KEY) throw new Error('The SUPUN_API_KEY runtime secret is not configured.');
  // Join, don't resolve: new URL('/search', base) drops the base's
  // sub-path (…/tamilmovies) and hits the site homepage (HTTP 200 HTML).
  const url = new URL(API_BASE.replace(/\/+$/, '') + endpoint);
  url.searchParams.set('apikey', API_KEY);
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const response = await fetch(url, {
    // Cloudflare 1010 on this host blocks Python-urllib's signature;
    // a real Chrome UA passes (verified live Dec 19).
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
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
  if (body?.success !== true) {
    throw new Error('The API response status is not true.');
  }
  return body;
}

// "1.5 GB" / "3.4GB" / "600 MB" / "900 KB" -> bytes; null if unknown.
export function parseSizeBytes(value) {
  const m = String(value || '').trim().match(/^([\d.,]+)\s*([KMGT]B?)?$/i);
  if (!m) return null;
  const num = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (m[2] || 'B').toUpperCase();
  const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[unit] || 1;
  return Math.round(num * mult);
}

export function parseItems(body) {
  const list = Array.isArray(body?.items) ? body.items : [];
  return list.slice(0, PAGE_SIZE).map((item, i) => ({
    title: clean(item?.title, 150) || 'Tamil movie ' + (i + 1),
    url: safeHttps(item?.url),
    poster: safeHttps(item?.poster),
    type: clean(item?.type, 20) || 'Movie',
    year: Number(item?.year) || 0,
    duration: clean(item?.duration, 20),
    quality: Array.isArray(item?.quality) ? item.quality.map(q => clean(q, 12)).filter(Boolean) : [],
    genres: Array.isArray(item?.genres) ? item.genres.map(g => clean(g, 20)).filter(Boolean) : [],
    directors: Array.isArray(item?.directors) ? item.directors.map(d => clean(d, 40)).filter(Boolean) : []
  }));
}

export function parseInfo(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const downloads = Array.isArray(r.downloads) ? r.downloads.map((d, i) => ({
    index: i,
    title: clean(d?.title, 150),
    quality: clean(d?.quality, 20) || 'best',
    size: clean(d?.size, 20),
    sizeBytes: parseSizeBytes(d?.size),
    language: clean(d?.language, 30),
    shortUrl: safeHttps(d?.shortUrl)
  })).filter(d => d.shortUrl) : [];
  return {
    type: clean(r.type, 20) || 'movie',
    title: clean(r.title, 150) || 'Tamil movie',
    url: safeHttps(r.url),
    poster: safeHttps(r.poster),
    description: clean(r.description, 400),
    rating: Number(r.rating?.value) || 0,
    year: Number(r.year) || 0,
    releaseDate: clean(r.releaseDate, 20),
    duration: clean(r.duration, 20),
    genres: Array.isArray(r.genres) ? r.genres.map(g => clean(g, 20)).filter(Boolean) : [],
    stars: Array.isArray(r.stars) ? r.stars.map(s => clean(s, 40)).filter(Boolean).slice(0, 8) : [],
    directors: Array.isArray(r.directors) ? r.directors.map(d => clean(d, 40)).filter(Boolean) : [],
    downloads,
    episodes: Array.isArray(r.episodes) ? r.episodes : []
  };
}

// /dl result: resolved[] (one per download option, with the direct
// finalUrl), best (the API's pick), links (quality -> direct URL map).
export function parseDl(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const norm = e => ({
    shortUrl: safeHttps(e?.shortUrl),
    quality: clean(e?.quality, 20) || 'best',
    size: clean(e?.size, 20),
    sizeBytes: parseSizeBytes(e?.size),
    language: clean(e?.language, 30),
    title: clean(e?.title, 150),
    // http(s) both allowed — downloadWithRetry does the SSRF/host
    // validation (public host only); the .dl plugin accepts http too.
    finalUrl: safeHttp(e?.finalUrl),
    fileName: clean(e?.fileName, 150),
    verified: e?.verified === true
  });
  return {
    resolved: Array.isArray(r.resolved) ? r.resolved.map(norm).filter(e => e.finalUrl) : [],
    best: r.best ? norm(r.best) : null,
    links: (r.links && typeof r.links === 'object' && !Array.isArray(r.links)) ? r.links : {}
  };
}

// Match the picked downloads[] option to its resolved direct link.
// shortUrl is unique per option (quality labels repeat — e.g. three
// "1440p" entries — so never match by quality alone). Fallbacks:
// quality + size, then the API's best pick.
export function resolveChoice(info, dl, index) {
  const picked = info?.downloads?.[index];
  if (!picked || !dl) return null;
  const byShort = dl.resolved.find(e => e.shortUrl && e.shortUrl === picked.shortUrl);
  if (byShort) return { ...byShort, picked };
  const byQualitySize = dl.resolved.find(e =>
    e.quality === picked.quality && e.sizeBytes && picked.sizeBytes && e.sizeBytes === picked.sizeBytes);
  if (byQualitySize) return { ...byQualitySize, picked };
  const byQuality = dl.resolved.find(e => e.quality === picked.quality);
  if (byQuality) return { ...byQuality, picked };
  if (dl.best?.finalUrl) return { ...dl.best, picked };
  return null;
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

// Record a message id this plugin sent, with the stage it belongs to
// ('results' | 'quality'), so a later number reply quoting it
// is routed to the right stage. Keeps the last 20.
function trackPromptId(c, id, stage) {
  if (!id) return;
  const s = get(sessions, keyOf(c));
  if (!s) return;
  if (!s.promptStages) s.promptStages = new Map();
  s.promptStages.set(String(id), stage);
  while (s.promptStages.size > 20) s.promptStages.delete(s.promptStages.keys().next().value);
}

// Multi-section native list (jilhub pattern): result rows chunked into
// sections of 10; pagination rows live in their own PAGES section.
function nativeRows(session, rows, navRows, buttonText = 'Choose Movie') {
  const sections = [];
  for (let start = 0; start < rows.length; start += 10) {
    const chunk = rows.slice(start, start + 10);
    sections.push({
      title: 'RESULTS ' + (start + 1) + '-' + (start + chunk.length),
      rows: chunk.map((row, i) => ({
        // Row ids are self-describing so a tap on an older menu still resolves.
        id: 'tm:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
        rowId: 'tm:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
        // One shared rule (lib/native-list-titles.js): the title is
        // shortened at a word boundary, the FULL title rides in the
        // description — so the whole movie name is always visible.
        title: smartTruncateTitle(row.title),
        description: clean(row.description || '', 72)
      }))
    });
  }
  if (navRows.length) {
    sections.push({
      title: 'PAGES',
      rows: navRows.map(row => ({
        id: 'tm:' + session.id + ':' + row.id,
        rowId: 'tm:' + session.id + ':' + row.id,
        title: smartTruncateTitle(row.title),
        description: clean(row.description || '', 72)
      }))
    });
  }
  return [{ text: buttonText, sections }];
}

function buildResultRows(items) {
  return items.map((item, i) => ({
    id: 'result:' + (i + 1),
    // No "N. " prefix in the row title — the number lives in the
    // numbered text list; the row title is the movie title alone, so
    // the full 24 characters are the name itself.
    title: item.title,
    description: fullTitleDescription(item.title,
      [item.year || '', item.duration || '', (item.quality || []).join('/')]
        .filter(Boolean).join(' · ') || item.type)
  }));
}

function buildNavRows(page, hasMore) {
  const rows = [];
  if (page > 1) rows.push({ id: 'prev', title: '← Prev Page', description: 'Back to page ' + (page - 1) });
  if (hasMore) rows.push({ id: 'next', title: 'Next Page →', description: 'Go to page ' + (page + 1) });
  return rows;
}

function listText(items, page, total, query, source) {
  const head = source === 'latest' ? 'Latest Tamil Movies'
    : source === 'popular' ? 'Popular Tamil Movies'
    : 'Tamil Movies — `' + query + '`';
  const lines = ['🎬 *' + head.toUpperCase() + '*', '', '*Page ' + page + '* · *Total ' + total + '*', ''];
  items.forEach((item, i) => {
    const meta = [item.year || '', item.duration || '', (item.quality || []).join('/')].filter(Boolean).join(' · ');
    lines.push((i + 1) + '. `' + clean(item.title, 90) + '`' + (meta ? ' — ' + meta : ''));
  });
  lines.push(
    '',
    'Tap a movie in the menu, or reply with the movie number — pick as many as you like.',
    'Reply `next` for the next page' + (page > 1 ? ', `prev` to go back' : '') + '.',
    '',
    BRAND_LINE
  );
  return lines.join('\n');
}

async function sendNative(c, text, session, rows, navRows, buttonText) {
  const payload = {
    text,
    footer: '',
    nativeFlow: nativeRows(session, rows, navRows, buttonText)
  };
  const sent = await c.sock.sendMessage(c.jid, payload, { quoted: c.m });
  const current = get(sessions, keyOf(c));
  if (current?.id === session.id && sent?.key?.id) {
    sessions.set(keyOf(c), { ...current, promptId: sent.key.id, at: Date.now() });
  }
  trackPromptId(c, sent?.key?.id, 'results');
  return sent;
}

function detailsCaption(info) {
  const lines = ['🎬 *' + clean(info.title, 140) + '*'];
  const meta = [];
  if (info.year) meta.push('📅 *Year:* `' + info.year + '`');
  if (info.duration) meta.push('⏱ *Duration:* `' + info.duration + '`');
  if (info.rating) meta.push('⭐ *Rating:* `' + info.rating + '/10`');
  if (info.genres.length) meta.push('🎭 *Genres:* `' + info.genres.join(', ') + '`');
  if (info.directors.length) meta.push('🎥 *Director:* `' + info.directors.join(', ') + '`');
  if (info.stars.length) meta.push('🌟 *Cast:* `' + info.stars.slice(0, 5).join(', ') + '`');
  if (meta.length) lines.push(meta.join('\n'));
  if (info.description) lines.push('', '_' + info.description + '_');
  lines.push('');
  if (info.downloads.length) {
    lines.push('*Download — pick a quality:*');
    info.downloads.forEach((d, i) => {
      lines.push((i + 1) + '. `' + d.quality + '`' + (d.size ? ' — `' + d.size + '`' : '') + (d.language ? ' — ' + d.language : ''));
    });
    lines.push('', 'Tap a quality button, or reply with the quality number.');
    lines.push('To pick another movie, tap it in the list above.');
  } else {
    lines.push('😕 No download options found for this movie.');
  }
  lines.push('', BRAND_LINE);
  return lines.join('\n');
}

function progressText(seen, total, startedAt, label) {
  const elapsed = Math.max(1, Date.now() - startedAt);
  const speed = seen / (elapsed / 1000);
  const speedText = formatBytes(speed) + '/s';
  const head = '⬇️ *Downloading…*' + (label ? ' `(' + label + ')`' : '');
  if (total) {
    const pct = Math.min(100, Math.round((seen / total) * 100));
    const filled = Math.round(pct / 10);
    const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
    const eta = speed > 0 ? ' • `ETA ' + formatDuration(((total - seen) / speed) * 1000) + '`' : '';
    return head + '\n\n`' + bar + ' ' + pct + '%`\n`' + formatBytes(seen) + ' / ' + formatBytes(total) + '` • `' + speedText + '`' + eta;
  }
  return head + '\n\n`' + formatBytes(seen) + '` downloaded • `' + speedText + '`';
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ' + (s % 60) + 's';
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
}

async function fetchResults(source, query, page) {
  let body;
  if (source === 'latest') body = await api('/latest', { page });
  else if (source === 'popular') body = await api('/popular');
  else if (source === 'home') body = await api('/home', { page });
  else body = await api('/search', { q: query, pages: page });
  const items = parseItems(body);
  const total = Number(body?.count ?? body?.total) || items.length;
  const lastPage = Number(body?.lastPage) || page;
  return { items, total, hasMore: page < lastPage };
}

async function showResults(c, source, query, page) {
  const { items, total, hasMore } = await fetchResults(source, query, page);
  if (!items.length) {
    await say(c, '😕 No Tamil movies found' + (query ? ' for `' + clean(query, 80) + '`' : '') + ' on page ' + page + '.');
    return null;
  }
  // Keep the session id across pages — the menu rows carry it, so a
  // re-minted id would orphan every tap on the new menu (the old
  // second-tap bug).
  const prev = get(sessions, keyOf(c));
  save(sessions, keyOf(c), { id: prev?.id, mode: 'results', items, query, page, source, hasMore, total });
  const session = get(sessions, keyOf(c));
  await sendNative(c, listText(items, page, total, query, source), session, buildResultRows(items), buildNavRows(page, hasMore), 'Select Movie');
  return session;
}

async function showDetails(c, session, item) {
  await react(c, '⏳');
  const body = await api('/movie', { url: item.url });
  const info = parseInfo(body);
  if (!info) {
    await say(c, '❌ The API did not return the movie details.');
    return null;
  }
  save(sessions, keyOf(c), {
    id: session.id, mode: 'quality', items: session.items, query: session.query,
    page: session.page, source: session.source, hasMore: session.hasMore, total: session.total,
    item, info, downloads: info.downloads
  });
  const current = get(sessions, keyOf(c));
  const caption = detailsCaption(info);
  // ONE message: poster as the header, details + quality list as the
  // body, quality options as quick-reply buttons (Button supports an
  // image header — the same shape CineSubz already uses for quality
  // pickers). No second "quality buttons" message. The poster is
  // downloaded once into a Buffer first (Button fetches an image URL
  // itself at send time, so a dead poster URL would fail the whole
  // combined send); if the poster is unavailable the Button still goes
  // out with body + buttons, and the plain poster/text message is the
  // last fallback — the caption still lists the qualities, so number
  // replies keep working either way.
  let posterBuffer = null;
  if (info.poster) {
    try {
      const imageUrl = new URL(info.poster);
      if (imageUrl.protocol !== 'https:') throw new Error('Poster URL must use HTTPS');
      const response = await fetch(imageUrl, {
        headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) throw new Error('Poster HTTP ' + response.status);
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.toLowerCase().startsWith('image/')) throw new Error('Poster response was not an image');
      posterBuffer = Buffer.from(await response.arrayBuffer());
      if (!posterBuffer.length || posterBuffer.length > 8 * 1024 * 1024) throw new Error('Poster is empty or exceeds 8 MB');
    } catch { posterBuffer = null; }
  }
  if (info.downloads.length) {
    try {
      const btn = new Button(c.sock).setBody(caption).setFooter('');
      // Dnuz Button.setImage() stores the URL verbatim (no internal
      // upload), so the poster Buffer is pre-uploaded first; a failed
      // upload must not kill the buttons — they send without an image.
      if (posterBuffer) {
        try {
          const img = await prepareButtonImage(c.sock, posterBuffer);
          btn.setImage(img.url, img);
        } catch { /* bad poster — send the buttons without an image */ }
      }
      info.downloads.slice(0, MAX_QUALITY_BUTTONS).forEach((d, i) => {
        btn.reply('📥 ' + d.quality + (d.size ? ' • ' + d.size : ''), 'tm:' + current.id + ':q:' + (i + 1));
      });
      const sent = await btn.send(c.jid, { quoted: c.m });
      trackPromptId(c, sent?.key?.id, 'quality');
      return current;
    } catch {}
  }
  if (info.poster) {
    try {
      const sent = await c.sock.sendMessage(c.jid, { image: { url: info.poster }, caption }, { quoted: c.m });
      trackPromptId(c, sent?.key?.id, 'quality');
    } catch {
      const sent = await say(c, caption);
      trackPromptId(c, sent?.key?.id, 'quality');
    }
  } else {
    const sent = await say(c, caption);
    trackPromptId(c, sent?.key?.id, 'quality');
  }
  return current;
}

// Over the 2 GB WhatsApp document cap — do NOT fake a send. A nice
// LIMIT OVERLOAD message with the direct link, so the user can still
// get the file themselves.
function limitOverloadText(fileName, sizeBytes, finalUrl) {
  const lines = [
    '╭━━━〔 ⚠️ *LIMIT OVERLOAD* 〕━━━╮',
    '',
    '📄 *File:* `' + clean(fileName, 90) + '`',
    '📦 *Size:* `' + formatBytes(sizeBytes) + '`',
    '📏 *Limit:* `2 GB`',
    '',
    '_This file is too big to send on WhatsApp._',
    '_Download it directly from the link below:_',
    '',
    '🔗 ' + finalUrl,
    '',
    BRAND_LINE
  ];
  return lines.join('\n');
}

// Loopback hosts only exist in tests (the mock server) — public CDN
// links are never loopback, so this never weakens the live SSRF check.
function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch { return false; }
}

// HEAD pre-check for a resolved download link. Returns 'live' | 'dead' |
// 'unknown'. 404/410 = the file is gone from the CDN (dead). 2xx = live.
// Anything else (405, 403, network error, timeout) = unknown — the GET
// decides, so a flaky HEAD never blocks a working link.
async function checkLinkLive(url, allowPrivate) {
  const parsed = parseDlUrl(url, { allowPrivate });
  if (!parsed) return 'dead';
  try {
    const res = await fetch(parsed, {
      method: 'HEAD',
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: '*/*'
      },
      signal: AbortSignal.timeout(10000)
    });
    await res.body?.cancel?.().catch(() => {});
    if (res.status === 404 || res.status === 410) return 'dead';
    if (res.ok) return 'live';
    return 'unknown';
  } catch { return 'unknown'; }
}

async function deliverQuality(c, session, index) {
  const info = session.info;
  const picked = info?.downloads?.[index];
  if (!picked) {
    await say(c, '❌ Invalid quality selection.');
    return true;
  }
  const actionKey = session.id + ':q:' + (index + 1);
  if (inFlight.has(actionKey)) return true;
  inFlight.add(actionKey);
  // ONE status message for the whole delivery — created first, then edited
  // through every state (checking → downloading → done / failed / limit),
  // so progress and the result never arrive as separate messages.
  let statusMsg = null;
  const editStatus = async (text) => {
    try {
      if (!statusMsg) statusMsg = await c.sock.sendMessage(c.jid, { text }, { quoted: c.m });
      else await c.sock.sendMessage(c.jid, { text, edit: statusMsg.key });
    } catch {}
  };
  try {
    await react(c, '⏳');
    await editStatus('⏳ *Checking download link…*');
    // The /dl response is resolved live at tap time — but the file it
    // points at may since have been deleted from the CDN, and the API's
    // `verified` flag does not re-check liveness. Proven live Dec 20:
    // Jailer 2's two cdn.file00.com files both 404 ("Not Found") while
    // the same host serves other movies fine — the files are gone, the
    // host is not down. Never start a "Downloading… 0%" on a dead link.
    let dl = parseDl(await api('/dl', { url: info.url }));
    let choice = resolveChoice(info, dl, index);
    if (!choice?.finalUrl) {
      await editStatus('❌ *Tamil Movie Failed*\nThe API did not return a download link for `' + picked.quality + '`.\n\nTry another quality.');
      return true;
    }
    let live = await checkLinkLive(choice.finalUrl, isLoopbackUrl(choice.finalUrl));
    // Dead link? Re-resolve once — the source may have re-uploaded it
    // under a new URL since the last resolution.
    if (live === 'dead') {
      try {
        const fresh = parseDl(await api('/dl', { url: info.url }));
        const freshChoice = resolveChoice(info, fresh, index);
        if (freshChoice?.finalUrl && freshChoice.finalUrl !== choice.finalUrl) {
          dl = fresh;
          choice = freshChoice;
          live = await checkLinkLive(choice.finalUrl, isLoopbackUrl(choice.finalUrl));
        }
      } catch {}
    }
    // Still dead? Try the movie's other qualities — same quality label
    // first, then smallest file first. A dead pick no longer kills the
    // delivery when another quality of the same movie is still on the
    // server; the user is told which quality was sent instead.
    let switched = null;
    if (live === 'dead') {
      const others = (dl.resolved || [])
        .filter(e => e.finalUrl && e.finalUrl !== choice.finalUrl)
        .sort((a, b) => {
          const aSame = a.quality === picked.quality ? 0 : 1;
          const bSame = b.quality === picked.quality ? 0 : 1;
          if (aSame !== bSame) return aSame - bSame;
          return (a.sizeBytes || Infinity) - (b.sizeBytes || Infinity);
        });
      for (const e of others) {
        const s = await checkLinkLive(e.finalUrl, isLoopbackUrl(e.finalUrl));
        if (s === 'live' || s === 'unknown') { choice = e; switched = e; live = s; break; }
      }
    }
    if (live === 'dead') {
      // Every resolved link for this movie is gone from the CDN. No code
      // can download a file that no longer exists — say so plainly
      // instead of faking a download start and failing after it.
      await editStatus('❌ *Tamil Movie Failed*\nThe download links for `' + clean(info.title, 90) + '` are no longer available on the server (HTTP 404).\n\nTry another movie, or check again later — the source may re-upload it.');
      return true;
    }
    const deliveredQuality = switched ? switched.quality : picked.quality;
    const fileName = sanitizeFileName(choice.fileName || (info.title + ' (' + deliveredQuality + ').mp4'), info.title);
    const sizeBytes = choice.sizeBytes || picked.sizeBytes;
    // Over the 2 GB WhatsApp document cap — do NOT fake a send. The
    // direct link goes as text so the user can still get the file.
    if (sizeBytes && sizeBytes > MAX_BYTES) {
      await editStatus(limitOverloadText(fileName, sizeBytes, choice.finalUrl));
      return true;
    }
    let lastEditAt = 0;
    let lastPct = -1;
    const onProgress = (seen, totalBytes, startedAt) => {
      const now = Date.now();
      const pct = totalBytes ? Math.min(100, Math.round((seen / totalBytes) * 100)) : -1;
      const due = totalBytes
        ? (now - lastEditAt >= PROGRESS_EDIT_MIN_MS && pct - lastPct >= PROGRESS_EDIT_MIN_PCT)
        : (now - lastEditAt >= PROGRESS_EDIT_MIN_MS);
      if (!due) return;
      lastEditAt = now;
      lastPct = pct;
      void editStatus(progressText(seen, totalBytes, startedAt, deliveredQuality));
    };
    let dlFile = null;
    try {
      dlFile = await downloadWithRetry(choice.finalUrl, { onProgress, allowPrivate: isLoopbackUrl(choice.finalUrl) });
    } catch (e) {
      if (e?.message === 'LIMIT_OVER' || e?.declared) {
        await editStatus(limitOverloadText(fileName, Number(e.declared) || sizeBytes || 0, choice.finalUrl));
        return true;
      }
      throw e;
    }
    try {
      const qualityLine = switched
        ? deliveredQuality + (switched.size ? ' • ' + switched.size : '') + ' _(picked `' + picked.quality + (picked.size ? ' • ' + picked.size : '') + '` was unavailable)_'
        : deliveredQuality;
      const caption = '🎬 *' + clean(info.title, 140) + '*\n🎥 *Quality:* `' + qualityLine + '`\n📦 *Size:* `' + formatBytes(dlFile.size) + '`\n\n' + BRAND_LINE;
      await c.sock.sendMessage(c.jid, {
        document: { url: dlFile.path }, mimetype: 'video/mp4', fileName, caption
      }, { quoted: c.m });
      await editStatus('✅ *Done* — `' + clean(fileName, 80) + '` (`' + formatBytes(dlFile.size) + '`)');
      await react(c, '✅');
    } finally {
      if (dlFile?.path) await unlink(dlFile.path).catch(() => {});
    }
    return true;
  } catch (error) {
    console.error('[TAMIL] Quality:', error?.message || error);
    await editStatus('❌ *Tamil Movie Failed*\n' + clean(error?.message || 'Unknown error', 220));
    return true;
  } finally {
    inFlight.delete(actionKey);
  }
}

export default {
  name: 'tamil',
  aliases: ['tmovie', 'tamilmovie'],
  desc: 'Search Tamil movies and download them by quality',
  category: 'download',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const key = keyOf(c);
    const raw = clean(c.text, 140);
    let query = '';
    let page = 1;
    let source = 'search';
    if (!raw) {
      source = 'latest';
    } else if (raw.toLowerCase() === 'popular') {
      source = 'popular';
    } else if (raw.toLowerCase() === 'latest') {
      source = 'latest';
    } else {
      query = raw;
      if (raw.includes('|')) {
        const parts = raw.split('|').map(s => s.trim());
        query = parts[0] || '';
        const p = parseInt(parts[1], 10);
        if (Number.isFinite(p) && p >= 1) page = p;
      }
      if (!query) source = 'latest';
    }
    try {
      await react(c, '🔎');
      await showResults(c, source, query, page);
    } catch (error) {
      console.error('[TAMIL] Search:', error?.message || error);
      await say(c, '❌ *Tamil Movie Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  },

  async onMessage(c) {
    const key = keyOf(c);
    const session = get(sessions, key);
    if (!session) return false;
    const value = String(c.text || '').trim();
    const context = getContextInfo(c.m?.message);

    // Button taps carry their own routing id (tm:<id>:...) — do not
    // reject a tap on an older menu. Only plain-text replies are pinned,
    // and only to a message THIS plugin sent (any stage it belongs to).
    if (!/^tm:\d+:/.test(value) && context.stanzaId && session.promptStages && !session.promptStages.has(context.stanzaId)) {
      return false;
    }
    // The stage a plain-text reply belongs to: the message it quotes,
    // else the session's current mode.
    const replyStage = (context.stanzaId && session.promptStages?.get(context.stanzaId)) || session.mode;

    // Pagination taps (tm:<id>:next / tm:<id>:prev) and text replies.
    const pageMatch = value.match(/^tm:(\d+):(next|prev)$/);
    if (pageMatch || (replyStage === 'results' && /^(next|prev)$/i.test(value))) {
      if (pageMatch && Number(pageMatch[1]) !== session.id) return false;
      const dir = pageMatch ? pageMatch[2] : value.toLowerCase();
      const nextPage = Math.max(1, (session.page || 1) + (dir === 'next' ? 1 : -1));
      if (nextPage === session.page) return true;
      try {
        await react(c, '🔎');
        await showResults(c, session.source, session.query, nextPage);
        return true;
      } catch (error) {
        console.error('[TAMIL] Page:', error?.message || error);
        await say(c, '❌ *Tamil Movie Failed*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      }
    }

    // Movie pick: native row tap (tm:<id>:result:N) or number reply
    // in the results stage.
    const resultMatch = value.match(/^tm:(\d+):result:(\d{1,2})$/);
    if (resultMatch || (replyStage === 'results' && /^\d{1,2}$/.test(value))) {
      if (resultMatch && Number(resultMatch[1]) !== session.id) return false;
      const index = Number(resultMatch ? resultMatch[2] : value) - 1;
      const item = session.items?.[index];
      if (!item) {
        await say(c, '❌ Invalid movie selection.');
        return true;
      }
      // Multi-selection: a different pick proceeds immediately; only
      // the SAME pick is deduped while it runs.
      const actionKey = session.id + ':result:' + (index + 1);
      if (inFlight.has(actionKey)) return true;
      inFlight.add(actionKey);
      try {
        await showDetails(c, session, item);
        return true;
      } catch (error) {
        console.error('[TAMIL] Details:', error?.message || error);
        await say(c, '❌ *Tamil Movie Failed*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      } finally {
        inFlight.delete(actionKey);
      }
    }

    // Quality pick: quick-reply tap (tm:<id>:q:N) or number reply
    // in the quality stage.
    const qualityMatch = value.match(/^tm:(\d+):q:(\d{1,2})$/);
    if (qualityMatch || (replyStage === 'quality' && /^\d{1,2}$/.test(value))) {
      if (qualityMatch && Number(qualityMatch[1]) !== session.id) return false;
      if (session.mode !== 'quality' || !session.info) return false;
      const index = Number(qualityMatch ? qualityMatch[2] : value) - 1;
      return deliverQuality(c, session, index);
    }

    return false;
  }
};
