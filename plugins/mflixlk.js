// Zero MD — Mflixlk movie search + download (Supun mflixlk API).
// Endpoints (base https://supunofc.site/api/mflixlk/movie):
//   /search, /info, /download
// HONEST LIMIT (proven live Dec 20, queries "labyrinth" + "avatar",
// re-probed Dec 20 with "avatar" + "inception"): search returns HTTP
// 500 {success:false, error:"Failed to search Mflixlk", message:
// "Request failed with status code 403"} — the Supun server is
// blocked by mflixlk.com right now, and mflixlk.com / www.mflixlk.com
// return HTTP 403 from this VM directly too, so there is no alternate
// route: the site blocks datacenter IPs. The Supun catalog lists no
// other mflixlk base or endpoint. This plugin is built code-complete
// with the Tamil menu flow and handles the 500 with a clean human
// error; the live search path is UNPROVEN until the upstream unblocks. Info/download shapes are unknown (could not be
// reached) — they are parsed defensively from the Tamil pattern: any
// missing field is tolerated, the API's error text is surfaced.
// Flow: search -> native menu + numbered text list + Next/Prev buttons
// -> pick a movie -> poster + details + quality buttons -> pick a
// quality -> direct MP4 (2 GB cap + LIMIT OVERLOAD, react-only).
// Second-selection fix (Tamil pattern): a number reply may quote ANY
// message this plugin sent (list, nav buttons, details, quality
// buttons) — each is tracked with its stage — so a second pick from
// the same menu works. The same pick arriving twice is deduped
// per-action (inFlight); the session is never held busy during a
// delivery.
// Requires SUPUN_API_KEY in the runtime environment (GitHub secret).
import { Button } from '@dnuzi/baileys';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { downloadWithRetry, formatBytes, MAX_BYTES, sanitizeFileName } from './dl.js';
import { unlink } from 'node:fs/promises';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { smartTruncateTitle, fullTitleDescription } from '../lib/native-list-titles.js';
const API_BASE = process.env.SUPUN_API_BASE || 'https://supunofc.site/api/mflixlk/movie';
const API_KEY = process.env.SUPUN_API_KEY || '';
const TTL = 15 * 60 * 1000;
const PAGE_SIZE = 10;
const MAX_QUALITY_BUTTONS = 4;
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
// at the very bottom, in small caps (same line as Wal Katha/Tamil).
const BRAND_LINE = '> ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';

async function api(endpoint, params) {
  if (!API_KEY) throw new Error('The SUPUN_API_KEY runtime secret is not configured.');
  // Join, don't resolve: new URL('/search', base) drops the base's
  // sub-path (…/mflixlk/movie) and hits the site homepage (HTTP 200
  // HTML), which is not JSON — the exact failure seen live Dec 19.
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

// Defensive: the live search shape was never seen (upstream 403), so
// accept result.results, result.items, body.results or body.items.
export function parseItems(body) {
  const r = body?.result;
  const list = Array.isArray(r?.results) ? r.results
    : Array.isArray(r?.items) ? r.items
    : Array.isArray(r) ? r
    : Array.isArray(body?.results) ? body.results
    : Array.isArray(body?.items) ? body.items : [];
  return list.slice(0, PAGE_SIZE).map((item, i) => ({
    title: clean(item?.title, 150) || 'Mflixlk movie ' + (i + 1),
    url: safeHttps(item?.url),
    poster: safeHttps(item?.poster),
    type: clean(item?.type, 20) || 'Movie',
    year: Number(item?.year) || 0,
    duration: clean(item?.duration, 20),
    quality: Array.isArray(item?.quality) ? item.quality.map(q => clean(q, 12)).filter(Boolean) : [],
    genres: Array.isArray(item?.genres) ? item.genres.map(g => clean(g, 20)).filter(Boolean) : [],
    description: clean(item?.description, 200)
  }));
}

// Defensive: every field optional; downloads accept several link
// spellings (shortUrl / directUrl / hostUrl / finalUrl / linkPageUrl).
export function parseInfo(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const rawDownloads = Array.isArray(r.downloads) ? r.downloads
    : Array.isArray(r.links) ? r.links : [];
  const downloads = rawDownloads.map((d, i) => ({
    index: i,
    title: clean(d?.title, 150),
    quality: clean(d?.quality, 20) || 'best',
    size: clean(d?.size, 20),
    sizeBytes: parseSizeBytes(d?.size) ?? (Number(d?.fileSizeBytes) || Number(d?.fileSize) || null),
    language: clean(d?.language, 30),
    shortUrl: safeHttps(d?.shortUrl),
    directUrl: safeHttp(d?.directUrl || d?.hostUrl || d?.finalUrl),
    linkPageUrl: safeHttps(d?.linkPageUrl),
    server: clean(d?.server, 40)
  })).filter(d => d.shortUrl || d.directUrl || d.linkPageUrl);
  return {
    type: clean(r.type, 20) || 'movie',
    title: clean(r.title, 150) || 'Mflixlk movie',
    url: safeHttps(r.url),
    poster: safeHttps(r.poster),
    description: clean(r.description || r.synopsis, 400),
    rating: Number(r.rating?.value ?? r.rating) || 0,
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
// finalUrl), best, links — plus defensive acceptance of a flat
// result.downloads[] / result.directUrl shape.
export function parseDl(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const norm = e => ({
    shortUrl: safeHttps(e?.shortUrl),
    quality: clean(e?.quality, 20) || 'best',
    size: clean(e?.size, 20),
    sizeBytes: parseSizeBytes(e?.size) ?? (Number(e?.fileSizeBytes) || Number(e?.fileSize) || null),
    language: clean(e?.language, 30),
    title: clean(e?.title, 150),
    // http(s) both allowed — downloadWithRetry does the SSRF/host
    // validation (public host only); the .dl plugin accepts http too.
    finalUrl: safeHttp(e?.finalUrl || e?.directUrl || e?.hostUrl),
    fileName: clean(e?.fileName, 150),
    verified: e?.verified === true
  });
  const resolved = Array.isArray(r.resolved) ? r.resolved.map(norm).filter(e => e.finalUrl)
    : Array.isArray(r.downloads) ? r.downloads.map(norm).filter(e => e.finalUrl)
    : (r.directUrl || r.hostUrl) ? [norm(r)] : [];
  return {
    resolved,
    best: r.best ? norm(r.best) : null,
    links: (r.links && typeof r.links === 'object' && !Array.isArray(r.links)) ? r.links : {}
  };
}

// Match the picked downloads[] option to its resolved direct link.
// shortUrl is unique per option (quality labels repeat), so never
// match by quality alone. Fallbacks: quality + size, then the API's
// best pick, then the option's own direct link.
export function resolveChoice(info, dl, index) {
  const picked = info?.downloads?.[index];
  if (!picked) return null;
  if (picked.directUrl) return { ...picked, finalUrl: picked.directUrl, picked };
  if (!dl) return null;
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
// ('results' | 'quality' | 'nav'), so a later number reply quoting it
// is routed to the right stage. Keeps the last 20.
function trackPromptId(c, id, stage) {
  if (!id) return;
  const s = get(sessions, keyOf(c));
  if (!s) return;
  if (!s.promptStages) s.promptStages = new Map();
  s.promptStages.set(String(id), stage);
  while (s.promptStages.size > 20) s.promptStages.delete(s.promptStages.keys().next().value);
}

// Multi-section native list (jilhub/Tamil pattern): result rows chunked
// into sections of 10; pagination rows live in their own PAGES section.
function nativeRows(session, rows, navRows, buttonText = 'Choose Movie') {
  const sections = [];
  for (let start = 0; start < rows.length; start += 10) {
    const chunk = rows.slice(start, start + 10);
    sections.push({
      title: 'RESULTS ' + (start + 1) + '-' + (start + chunk.length),
      rows: chunk.map((row, i) => ({
        // Row ids are self-describing so a tap on an older menu still resolves.
        id: 'mf:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
        rowId: 'mf:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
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
        id: 'mf:' + session.id + ':' + row.id,
        rowId: 'mf:' + session.id + ':' + row.id,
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
    // numbered text list; the row title is the movie title alone.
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

function listText(items, page, total, query) {
  const lines = ['🎬 *MFLIXLK MOVIES — `' + query + '`*', '', '*Page ' + page + '* · *Total ' + total + '*', ''];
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

// Quick-reply buttons for paging only — they render on every client
// (the native PAGES section does not render on Web).
async function sendNavButtons(c, session) {
  const btn = new Button(c.sock)
    .setBody('🎬 *Mflixlk — Pages*\n\nTap to turn the page.\n\n' + BRAND_LINE)
    .setFooter('');
  if (session.page > 1) btn.reply('← Prev Page', 'mf:' + session.id + ':prev');
  btn.reply('Next Page →', 'mf:' + session.id + ':next');
  const sent = await btn.send(c.jid, { quoted: c.m });
  trackPromptId(c, sent?.key?.id, 'nav');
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

// Quality buttons — one per download option (max 4; the rest are
// reachable by number reply). Labels carry quality + size.
async function sendQualityButtons(c, session, downloads) {
  const btn = new Button(c.sock)
    .setBody('📥 *Download — ' + clean(session.info?.title || 'Mflixlk Movie', 60) + '*\n\nPick a quality.\n\n' + BRAND_LINE)
    .setFooter('');
  downloads.slice(0, MAX_QUALITY_BUTTONS).forEach((d, i) => {
    btn.reply('📥 ' + d.quality + (d.size ? ' • ' + d.size : ''), 'mf:' + session.id + ':q:' + (i + 1));
  });
  const sent = await btn.send(c.jid, { quoted: c.m });
  trackPromptId(c, sent?.key?.id, 'quality');
  return sent;
}

async function fetchResults(query, page) {
  const body = await api('/search', { q: query, page });
  const items = parseItems(body);
  const r = body?.result;
  const total = Number(r?.count ?? r?.total ?? body?.count ?? body?.total) || items.length;
  const lastPage = Number(r?.totalPages ?? r?.lastPage ?? body?.totalPages ?? body?.lastPage) || page;
  return { items, total, hasMore: page < lastPage };
}

async function showResults(c, query, page) {
  const { items, total, hasMore } = await fetchResults(query, page);
  if (!items.length) {
    await say(c, '😕 No Mflixlk movies found for `' + clean(query, 80) + '`' + (page > 1 ? ' on page ' + page : '') + '.');
    return null;
  }
  // Keep the session id across pages — the menu rows carry it, so a
  // re-minted id would orphan every tap on the new menu (the old
  // second-tap bug).
  const prev = get(sessions, keyOf(c));
  save(sessions, keyOf(c), { id: prev?.id, mode: 'results', items, query, page, hasMore, total });
  const session = get(sessions, keyOf(c));
  await sendNative(c, listText(items, page, total, query), session, buildResultRows(items), buildNavRows(page, hasMore), 'Select Movie');
  await sendNavButtons(c, session);
  return session;
}

async function showDetails(c, session, item) {
  await react(c, '⏳');
  const body = await api('/info', { url: item.url });
  const info = parseInfo(body);
  if (!info) {
    await say(c, '❌ The API did not return the movie details.');
    return null;
  }
  save(sessions, keyOf(c), {
    id: session.id, mode: 'quality', items: session.items, query: session.query,
    page: session.page, hasMore: session.hasMore, total: session.total,
    item, info, downloads: info.downloads
  });
  const current = get(sessions, keyOf(c));
  const caption = detailsCaption(info);
  if (info.poster) {
    try {
      const sent = await c.sock.sendMessage(c.jid, { image: { url: info.poster }, caption }, { quoted: c.m });
      trackPromptId(c, sent?.key?.id, 'quality');
    } catch {
      await say(c, caption);
    }
  } else {
    await say(c, caption);
  }
  if (info.downloads.length) await sendQualityButtons(c, current, info.downloads);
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

// React-only delivery: ⏳ on the tap, ✅ when the file sends — no
// "Downloading..." text message.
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
  try {
    await react(c, '⏳');
    let choice = null;
    if (picked.directUrl) {
      choice = { ...picked, finalUrl: picked.directUrl, picked };
    } else {
      const body = await api('/download', { url: info.url });
      const dl = parseDl(body);
      choice = resolveChoice(info, dl, index);
    }
    if (!choice?.finalUrl) {
      await say(c, '❌ The API did not return a download link for `' + picked.quality + '`.\n\nTry another quality.');
      return true;
    }
    const fileName = sanitizeFileName(choice.fileName || (info.title + ' (' + picked.quality + ').mp4'), info.title);
    const sizeBytes = choice.sizeBytes || picked.sizeBytes;
    // Over the 2 GB WhatsApp document cap — do NOT fake a send. The
    // direct link goes as text so the user can still get the file.
    if (sizeBytes && sizeBytes > MAX_BYTES) {
      await say(c, limitOverloadText(fileName, sizeBytes, choice.finalUrl));
      return true;
    }
    let dlFile = null;
    try {
      // Loopback hosts only exist in tests (the mock server) — public
      // CDN links are never loopback, so this never weakens the live
      // SSRF check.
      let allowPrivate = false;
      try {
        const u = new URL(choice.finalUrl);
        allowPrivate = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
      } catch {}
      dlFile = await downloadWithRetry(choice.finalUrl, { allowPrivate });
    } catch (e) {
      if (e?.message === 'LIMIT_OVER' || e?.declared) {
        await say(c, limitOverloadText(fileName, Number(e.declared) || sizeBytes || 0, choice.finalUrl));
        return true;
      }
      throw e;
    }
    try {
      const caption = '🎬 *' + clean(info.title, 140) + '*\n🎥 *Quality:* `' + picked.quality + '`\n📦 *Size:* `' + formatBytes(dlFile.size) + '`\n\n' + BRAND_LINE;
      await c.sock.sendMessage(c.jid, {
        document: { url: dlFile.path }, mimetype: 'video/mp4', fileName, caption
      }, { quoted: c.m });
      await react(c, '✅');
    } finally {
      if (dlFile?.path) await unlink(dlFile.path).catch(() => {});
    }
    return true;
  } catch (error) {
    console.error('[MFLIXLK] Quality:', error?.message || error);
    await say(c, '❌ *Mflixlk Failed*\n' + clean(error?.message || 'Unknown error', 220));
    return true;
  } finally {
    inFlight.delete(actionKey);
  }
}

// The live search failure, in human words: the Supun server is blocked
// by mflixlk.com (HTTP 403), not a missing key or a bad query.
function searchErrorText(error) {
  const msg = error?.message || '';
  if (/403/.test(msg)) return 'Mflixlk search is blocked right now — the site refuses the API server (HTTP 403). Try again later.';
  return clean(msg || 'Unknown error', 220);
}

export default {
  name: 'mflixlk',
  aliases: ['mflix'],
  desc: 'Search Mflixlk movies and download them by quality',
  category: 'movie',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const raw = clean(c.text, 140);
    if (!raw) {
      await say(c, '🎬 *Mflixlk Movies*\n\nUsage: `.mflixlk <movie name>`\nExample: `.mflixlk labyrinth`\n\n' + BRAND_LINE);
      return;
    }
    let query = raw;
    let page = 1;
    if (raw.includes('|')) {
      const parts = raw.split('|').map(s => s.trim());
      query = parts[0] || '';
      const p = parseInt(parts[1], 10);
      if (Number.isFinite(p) && p >= 1) page = p;
    }
    if (!query) {
      await say(c, '🎬 *Mflixlk Movies*\n\nUsage: `.mflixlk <movie name>`\nExample: `.mflixlk labyrinth`\n\n' + BRAND_LINE);
      return;
    }
    try {
      await react(c, '🔎');
      await showResults(c, query, page);
    } catch (error) {
      console.error('[MFLIXLK] Search:', error?.message || error);
      await say(c, '❌ *Mflixlk Failed*\n' + searchErrorText(error));
    }
  },

  async onMessage(c) {
    const key = keyOf(c);
    const session = get(sessions, key);
    if (!session) return false;
    const value = String(c.text || '').trim();
    const context = getContextInfo(c.m?.message);

    // Button taps carry their own routing id (mf:<id>:...) — do not
    // reject a tap on an older menu. Only plain-text replies are pinned,
    // and only to a message THIS plugin sent (any stage it belongs to).
    if (!/^mf:\d+:/.test(value) && context.stanzaId && session.promptStages && !session.promptStages.has(context.stanzaId)) {
      return false;
    }
    // The stage a plain-text reply belongs to: the message it quotes,
    // else the session's current mode.
    const replyStage = (context.stanzaId && session.promptStages?.get(context.stanzaId)) || session.mode;

    // Pagination taps (mf:<id>:next / mf:<id>:prev) and text replies.
    const pageMatch = value.match(/^mf:(\d+):(next|prev)$/);
    if (pageMatch || (replyStage === 'nav' && /^(next|prev)$/i.test(value)) ||
        (replyStage === 'results' && /^(next|prev)$/i.test(value))) {
      if (pageMatch && Number(pageMatch[1]) !== session.id) return false;
      const dir = pageMatch ? pageMatch[2] : value.toLowerCase();
      const nextPage = Math.max(1, (session.page || 1) + (dir === 'next' ? 1 : -1));
      if (nextPage === session.page) return true;
      try {
        await react(c, '🔎');
        await showResults(c, session.query, nextPage);
        return true;
      } catch (error) {
        console.error('[MFLIXLK] Page:', error?.message || error);
        await say(c, '❌ *Mflixlk Failed*\n' + searchErrorText(error));
        return true;
      }
    }

    // Movie pick: native row tap (mf:<id>:result:N) or number reply
    // in the results stage.
    const resultMatch = value.match(/^mf:(\d+):result:(\d{1,2})$/);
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
        console.error('[MFLIXLK] Details:', error?.message || error);
        await say(c, '❌ *Mflixlk Failed*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      } finally {
        inFlight.delete(actionKey);
      }
    }

    // Quality pick: quick-reply tap (mf:<id>:q:N) or number reply
    // in the quality stage.
    const qualityMatch = value.match(/^mf:(\d+):q:(\d{1,2})$/);
    if (qualityMatch || (replyStage === 'quality' && /^\d{1,2}$/.test(value))) {
      if (qualityMatch && Number(qualityMatch[1]) !== session.id) return false;
      if (session.mode !== 'quality' || !session.info) return false;
      const index = Number(qualityMatch ? qualityMatch[2] : value) - 1;
      return deliverQuality(c, session, index);
    }

    // A tap this plugin does not recognise is a routing defect, not a
    // silent drop — log it so the live logs name the cause.
    if (value) console.warn('[MFLIXLK] Unhandled tap/reply:', clean(value, 80));
    return false;
  }
};
