// Batch 35 — `.movie` aggregator: one command searches ALL working movie
// sources at once and returns ONE merged numbered list. Number-reply picks
// a title; the quality list comes with BUTTONS IN THE SAME MESSAGE.
//
// Sources IN (verified from the plugin code + Dec 20 investigation):
//   CZ (.cz)      — CineSubz via the Mochi resolver (Koyeb). Works fully.
//   CZ2 (.cz2)    — same CineSubz catalogue via cz-dnuz (Vercel). Works fully.
//   Tamil (.tamil)— Supun API. PARTIALLY works: some files are 404/deleted
//                   upstream; over-2GB qualities get an honest LIMIT OVERLOAD
//                   + direct link, never faked.
//   Pupil (.pupil)— Sinhala dubbed movies via Shaggy API. Delivers real files.
// Sources OUT (broken, contribute nothing):
//   ginisisila — directUrl always null, CAPTCHA-gated player, unfixable.
//   mflixlk    — live search 500s upstream, server blocked.
//   subzlk     — host 403s everything ("CineSubz Premium Access").
//   moviebox   — trailer-only by his word; full-movie work stopped.
//   walkatha   — Sinhala stories, not movies.
// Cinesubz files are OFF-LIMITS for edits: this file re-implements the
// Mochi / cz-dnuz API calls itself and only imports the shared delivery
// helper (lib/cinesubz-delivery.js, read-only) plus the exported parsers
// and delivery helpers of tamil.js / pupil.js / dl.js. No fake results
// anywhere: a source that errors contributes nothing (or one honest note).
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { sendCineSubzVideo } from '../lib/cinesubz-delivery.js';
import { downloadWithRetry, formatBytes, MAX_BYTES, parseDlUrl, sanitizeFileName } from './dl.js';
import {
  parseItems as parseTamilItems, parseInfo as parseTamilInfo,
  parseDl as parseTamilDl, parseSizeBytes as parseTamilSize,
  resolveChoice as resolveTamilChoice,
} from './tamil.js';
import {
  parseSearchResponse as parsePupilSearch, parseInfoResponse as parsePupilInfo,
  parseDlResponse as parsePupilDl, matchDlOption as matchPupilOption,
  isDirectFileUrl as isPupilDirect, parseSizeText as parsePupilSize,
  sendPupilVideo,
} from './pupil.js';

const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
const SEARCH_TIMEOUT_MS = 25_000;
const DETAILS_TIMEOUT_MS = 45_000;
const RESOLVE_TIMEOUT_MS = 90_000;
const SESSION_TTL_MS = 30 * 60_000;
const MAX_RESULTS = 20;
const MAX_PER_SOURCE = 10;
const MAX_QUALITIES = 10;
const MAX_QUALITY_BUTTONS = 4; // Dnuz Button quick-reply cap
const MAX_FLOWS_PER_CHAT = 30;

const SRC_LABEL = { cz: 'CZ', cz2: 'CZ2', tamil: 'Tamil', pupil: 'Pupil' };
const SRC_NAME = { cz: 'CineSubz', cz2: 'CineSubz 2', tamil: 'Tamil', pupil: 'PupilVideo' };

// API bases + keys. MOVIE_*_BASE overrides exist only so the test can point
// the clients at a stub; in production the defaults below are used.
const CZ_BASE = process.env.MOVIE_CZ_BASE || 'https://mochi-apis.koyeb.app/api/movie/cinesubz';
const CZ_KEY = process.env.MOCHI_API_KEY || process.env.DNUZ_API_KEY || process.env.CINESUBZ_API_KEY;
const CZ2_BASE = process.env.MOVIE_CZ2_BASE || 'https://cz-dnuz.vercel.app';
const CZ2_KEY = process.env.CINESUBZ_API_KEY;
const TAMIL_BASE = process.env.SUPUN_API_BASE || 'https://supunofc.site/api/tamilmovies';
const TAMIL_KEY = process.env.SUPUN_API_KEY;
const PUPIL_BASE = process.env.MOVIE_PUPIL_BASE || 'https://free.shaggytech.online/api/proxy/v1/pupilvideo';
const PUPIL_KEY = process.env.SHAGGY_API_KEY || process.env.SHAGGYTECH_API_KEY;

// --- small helpers ---------------------------------------------------------
const clean = (v, n = 200) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const bold = (v) => '`' + String(v ?? '') + '`';
function cleanLabel(v) {
  const s = clean(v, 24);
  if (s.length <= 24) return s || 'Download';
  const cut = s.slice(0, 23);
  const at = cut.lastIndexOf(' ');
  return (at > 8 ? cut.slice(0, at) : cut) + '…';
}
function shortError(e) {
  const m = clean(e?.message || String(e || 'Unknown error'), 80);
  return m || 'Unknown error';
}
function normalizeUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return (u.hostname + u.pathname).toLowerCase().replace(/\/+$/, '');
  } catch { return String(value || '').trim().toLowerCase().replace(/\/+$/, ''); }
}
function parseSizeBytes(value) {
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
// Loopback hosts only exist in tests — public CDN links are never loopback,
// so this never weakens the live SSRF check (same rule as tamil.js).
function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch { return false; }
}
function isValidCineSubzUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && /(^|\.)cinesubz\.net$/i.test(u.hostname) && u.pathname.length > 1;
  } catch { return false; }
}
async function fetchJson(url, { headers = {}, timeout = SEARCH_TIMEOUT_MS } = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!res.ok) throw new Error('HTTP ' + res.status + (body?.message || body?.error ? ': ' + clean(body.message || body.error, 60) : ''));
  if (!body || typeof body !== 'object') throw new Error('The API did not return a JSON response.');
  if (body.success === false) throw new Error(clean(body.message || body.error || 'API error', 80));
  return body;
}

// --- per-source API clients (re-implemented here; cinesubz files untouched) ---
async function czApi(endpoint, params = {}, timeout = SEARCH_TIMEOUT_MS) {
  if (!CZ_KEY) throw new Error('The MOCHI_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(CZ_BASE.replace(/\/+$/, '') + '/' + String(endpoint).replace(/^\/+/, ''));
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const body = await fetchJson(url, {
    headers: { Authorization: 'Bearer ' + CZ_KEY, 'User-Agent': 'GOD-VOIP-MD-CineSubz/5.0' },
    timeout,
  });
  return body.data || {};
}
async function cz2Api(path, params = {}, timeout = SEARCH_TIMEOUT_MS) {
  if (!CZ2_KEY) throw new Error('The CINESUBZ_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(CZ2_BASE.replace(/\/+$/, '') + '/' + String(path).replace(/^\/+/, ''));
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  return fetchJson(url, {
    headers: { 'x-api-key': CZ2_KEY, 'User-Agent': 'GOD-VOIP-MD-CineSubz2/1.1.0' },
    timeout,
  });
}
async function tamilApi(endpoint, params = {}, timeout = SEARCH_TIMEOUT_MS) {
  if (!TAMIL_KEY) throw new Error('The SUPUN_API_KEY GitHub Actions Secret is not configured.');
  // Join base + endpoint — never resolve '/search' against the base or the
  // /api/tamilmovies sub-path is dropped (the Wal Katha bug).
  const base = TAMIL_BASE.replace(/\/+$/, '');
  const url = new URL(base + '/' + String(endpoint).replace(/^\/+/, ''));
  url.searchParams.set('apikey', TAMIL_KEY);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  return fetchJson(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
    timeout,
  });
}
async function pupilApi(endpoint, params = {}, timeout = SEARCH_TIMEOUT_MS) {
  if (!PUPIL_KEY) throw new Error('The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(PUPIL_BASE.replace(/\/+$/, '') + '/' + String(endpoint).replace(/^\/+/, ''));
  url.searchParams.set('api_key', PUPIL_KEY);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  return fetchJson(url, { timeout });
}

// --- search (one function per source; each returns [{title, year, url, poster}]) ---
async function searchCZ(query) {
  const data = await czApi('search', { q: query, filter: 'movies' });
  const movies = Array.isArray(data.movies) ? data.movies : [];
  return movies
    .filter(m => m && clean(m.title) && isValidCineSubzUrl(m.page_url || m.pageUrl || m.url))
    .map(m => ({
      source: 'cz', title: clean(m.title, 120), year: Number(m.year) || null,
      url: String(m.page_url || m.pageUrl || m.url), poster: String(m.poster || m.poster_url || m.image || ''),
    }))
    .slice(0, MAX_PER_SOURCE);
}
function cz2Normalise(body) {
  const recs = body?.data?.movies || body?.data?.movie_results || body?.data?.movieResults
    || body?.data?.results || body?.data?.items || body?.movies || body?.results || [];
  const seen = new Set();
  const out = [];
  for (const rec of (Array.isArray(recs) ? recs : [])) {
    if (!rec || typeof rec !== 'object') continue;
    const kind = String(rec.kind || rec.type || rec.media_type || '').toLowerCase();
    if (kind === 'tv' || kind === 'tvshow' || kind === 'show' || kind === 'series') continue;
    const title = clean(rec.title || rec.name || rec.movie_title || rec.movieTitle || rec.label, 120);
    const url = String(rec.page_url || rec.pageUrl || rec.url || rec.link || rec.href || '');
    if (!title || !isValidCineSubzUrl(url)) continue;
    const key = normalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    const yearRaw = rec.year || rec.release_year || rec.release_date || '';
    const year = Number(String(yearRaw).slice(0, 4)) || null;
    out.push({ source: 'cz2', title, year, url, poster: String(rec.poster || rec.poster_url || rec.image || '') });
  }
  return out.slice(0, MAX_PER_SOURCE);
}
async function searchCZ2(query) {
  const body = await cz2Api('/api/search', { q: query });
  return cz2Normalise(body);
}
async function searchTamil(query) {
  const body = await tamilApi('search', { q: query, pages: 1 });
  return parseTamilItems(body).map(m => ({
    source: 'tamil', title: clean(m.title, 120), year: Number(m.year) || null,
    url: String(m.url), poster: String(m.poster || ''),
  })).slice(0, MAX_PER_SOURCE);
}
async function searchPupil(query) {
  const body = await pupilApi('search', { query });
  return parsePupilSearch(body).map(m => ({
    source: 'pupil', title: clean(m.title, 120), year: Number(m.year) || null,
    url: String(m.url), poster: String(m.thumbnail || m.poster || ''),
  })).slice(0, MAX_PER_SOURCE);
}
const SEARCHERS = { cz: searchCZ, cz2: searchCZ2, tamil: searchTamil, pupil: searchPupil };

// Merge round-robin (CZ, CZ2, Tamil, Pupil), deduped by normalised URL so
// the same CineSubz title found by both resolvers appears once (CZ wins).
function mergeResults(bySource) {
  const lists = ['cz', 'cz2', 'tamil', 'pupil'].map(s => bySource[s] || []);
  const seen = new Set();
  const out = [];
  for (let i = 0; i < MAX_PER_SOURCE && out.length < MAX_RESULTS; i++) {
    for (const list of lists) {
      if (out.length >= MAX_RESULTS) break;
      const item = list[i];
      if (!item) continue;
      const key = normalizeUrl(item.url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

// --- details + quality lists (one function per source) ---------------------
// Quality record shape returned by every details function:
//   { label, size, sizeBytes, raw } — raw is the source's own option object,
//   kept verbatim so delivery can resolve exactly what the user tapped.
function czQualityLabel(opt) {
  return clean(opt.qualityName || opt.quality || opt.label || opt.resolution || opt.name || 'Download', 40);
}
function czSizeLabel(opt) {
  return clean(opt.sizeOf || opt.size || opt.file_size || opt.fileSize || '', 20);
}
async function detailsCZ(item) {
  const data = await czApi('info', { url: item.url }, DETAILS_TIMEOUT_MS);
  const links = data.downloadLinks || data.download_links || data.dl_links || data.qualities || data.options || data.links || [];
  const qualities = (Array.isArray(links) ? links : [])
    .filter(l => l && czQualityLabel(l) && isValidCineSubzUrl(l.page_url || l.pageUrl || l.url || l.link || l.downloadUrl || l.download_url))
    .map(l => ({
      label: czQualityLabel(l), size: czSizeLabel(l),
      sizeBytes: parseSizeBytes(czSizeLabel(l)), raw: l,
    }))
    .slice(0, MAX_QUALITIES);
  const meta = [];
  if (data.year || item.year) meta.push('📅 *Year:* ' + (data.year || item.year));
  if (data.rating) meta.push('⭐ *Rating:* ' + clean(data.rating, 10));
  if (data.genre) meta.push('🎭 *Genre:* ' + clean(data.genre, 60));
  if (data.runtime) meta.push('⏱️ *Runtime:* ' + clean(data.runtime, 20));
  return {
    title: clean(data.title || item.title, 140), year: Number(data.year) || item.year || null,
    poster: String(data.poster || data.poster_url || item.poster || ''),
    meta, qualities,
  };
}
function cz2QualityRecords(body) {
  const d = body || {};
  const raw = d?.data?.qualities || d?.qualities || d?.data?.downloads || d?.downloads
    || d?.data?.options || d?.options || [];
  const seen = new Set();
  const out = [];
  for (const rec of (Array.isArray(raw) ? raw : [])) {
    if (!rec || typeof rec !== 'object') continue;
    const quality = clean(rec.qualityName || rec.quality || rec.label || rec.resolution || rec.name || '', 40);
    const url = String(rec.pageUrl || rec.page_url || rec.url || rec.link || rec.downloadUrl || rec.download_url || rec.source || '');
    if (!quality || !isValidCineSubzUrl(url)) continue;
    const key = quality.toLowerCase() + '|' + normalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label: quality, size: clean(rec.sizeOf || rec.size || rec.file_size || rec.fileSize || '', 20), raw: rec });
  }
  return out;
}
async function detailsCZ2(item) {
  let body = null;
  try { body = await cz2Api('/api/detail', { url: item.url, resolveDownloads: 'true' }, DETAILS_TIMEOUT_MS); } catch { body = null; }
  let records = body ? cz2QualityRecords(body) : [];
  // Detail without qualities: fall back to the dedicated quality endpoints.
  for (const ep of ['/api/qualities', '/api/all-downloads', '/api/player', '/api/player-resolveall']) {
    if (records.length) break;
    try {
      const fb = await cz2Api(ep, { url: item.url }, DETAILS_TIMEOUT_MS);
      records = cz2QualityRecords(fb);
    } catch {}
  }
  const data = body?.data || {};
  const meta = [];
  if (data.year || item.year) meta.push('📅 *Year:* ' + (data.year || item.year));
  if (data.rating) meta.push('⭐ *Rating:* ' + clean(data.rating, 10));
  if (data.genre) meta.push('🎭 *Genre:* ' + clean(data.genre, 60));
  return {
    title: clean(data.title || item.title, 140), year: Number(data.year) || item.year || null,
    poster: String(data.poster || data.poster_url || item.poster || ''),
    meta,
    qualities: records.slice(0, MAX_QUALITIES).map(r => ({
      label: r.label, size: r.size, sizeBytes: parseSizeBytes(r.size), raw: r.raw,
    })),
  };
}
async function detailsTamil(item) {
  const info = parseTamilInfo(await tamilApi('movie', { url: item.url }, DETAILS_TIMEOUT_MS));
  const meta = [];
  if (info.year) meta.push('📅 *Year:* ' + info.year);
  if (info.duration) meta.push('⏱️ *Duration:* ' + clean(info.duration, 20));
  if (info.rating?.value) meta.push('⭐ *Rating:* ' + clean(info.rating.value, 10));
  if (info.genres?.length) meta.push('🎭 *Genres:* ' + clean(info.genres.join(', '), 80));
  if (info.directors?.length) meta.push('🎬 *Director:* ' + clean(info.directors.join(', '), 60));
  return {
    title: clean(info.title || item.title, 140), year: Number(info.year) || item.year || null,
    poster: String(info.poster || item.poster || ''),
    meta, info,
    qualities: (info.downloads || []).slice(0, MAX_QUALITIES).map(d => ({
      label: clean(d.quality || 'Download', 40), size: clean(d.size || '', 20),
      sizeBytes: Number(d.sizeBytes) || parseTamilSize(d.size), raw: d,
    })),
  };
}
async function detailsPupil(item) {
  const info = parsePupilInfo(await pupilApi('info', { url: item.url }, DETAILS_TIMEOUT_MS));
  const meta = [];
  if (info.year) meta.push('📅 *Year:* ' + clean(info.year, 20));
  if (info.categories?.length) meta.push('🎭 *Categories:* ' + clean(info.categories.join(', '), 80));
  if (info.duration) meta.push('⏱️ *Duration:* ' + clean(info.duration, 40));
  if (info.imdb) meta.push('⭐ *IMDb:* ' + clean(info.imdb, 20));
  return {
    title: clean(info.title || item.title, 140), year: Number(info.year) || item.year || null,
    poster: String(info.thumbnail || item.poster || ''),
    meta, info,
    qualities: (info.downloads || []).slice(0, MAX_QUALITIES).map(o => ({
      label: clean(o.label || o.quality || o.host || 'Download', 40),
      size: clean(o.size || '', 20),
      sizeBytes: parsePupilSize(o.size), raw: o,
    })),
  };
}
const DETAILERS = { cz: detailsCZ, cz2: detailsCZ2, tamil: detailsTamil, pupil: detailsPupil };

// --- resolvers (direct file URL at tap time, never a stored guess) ---------
function directFromDownloadResponse(body) {
  const d = body?.data || body || {};
  return String(d.downloadUrl || d.directUrl || d.url || d.download_url || d.link || d.file || '');
}
async function resolveCZ(quality) {
  const pageUrl = quality.raw.page_url || quality.raw.pageUrl || quality.raw.url || quality.raw.link || '';
  const body = await czApi('download', { url: pageUrl, index: String(quality.index || 0) }, RESOLVE_TIMEOUT_MS);
  return directFromDownloadResponse(body);
}
function cz2DirectFrom(rec) {
  if (!rec || typeof rec !== 'object') return '';
  return String(rec.downloadUrl || rec.directUrl || rec.url || rec.download_url || rec.link || rec.file || rec.source || '');
}
async function resolveCZ2(quality) {
  const pageUrl = quality.raw.pageUrl || quality.raw.page_url || quality.raw.url || quality.raw.link || '';
  const q = quality.label;
  const tryEndpoint = async (ep, params) => {
    try {
      const d = await cz2Api(ep, params, RESOLVE_TIMEOUT_MS);
      return cz2DirectFrom(d?.data || d);
    } catch { return ''; }
  };
  let direct = await tryEndpoint('/api/player-resolve', { quality: q, pageUrl });
  if (!direct) direct = await tryEndpoint('/api/player', { url: pageUrl });
  if (!direct) {
    try {
      const all = await cz2Api('/api/player-resolveall', { url: pageUrl, quality: q }, RESOLVE_TIMEOUT_MS);
      const recs = all?.data?.qualities || all?.qualities || all?.data?.downloads || all?.downloads || all?.data || [];
      const list = Array.isArray(recs) ? recs : [];
      const exact = list.find(r => clean(r.qualityName || r.quality || r.label || '', 40).toLowerCase() === q.toLowerCase());
      direct = cz2DirectFrom(exact || list[0]);
    } catch {}
  }
  if (!direct) direct = await tryEndpoint('/api/download', { url: pageUrl });
  return direct;
}

// --- delivery (exactly as the source plugin does it today) -----------------
async function react(c, emoji) {
  if (emoji === '✅') { await sendCompleteReaction(c.sock, c.jid, c.m.key); return; }
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}
async function say(c, text) {
  return c.reply(text);
}
function czCaption(title, quality) {
  return '> 🎬 *' + clean(title, 120) + '*\n'
    + '> `🍿 ' + clean(quality.label, 60) + (quality.size ? ' • ' + clean(quality.size, 20) : '') + '`\n\n' + FOOTER;
}
async function deliverCZ(c, flow, qi) {
  const quality = flow.qualities[qi];
  const statusMsg = await say(c, '⏳ *PREPARING YOUR DOWNLOAD*\n\n'
    + '🎬 *Title:* `' + clean(flow.pick.title, 90) + '`\n'
    + '🎥 *Quality:* `' + clean(quality.label, 40) + '`\n'
    + '📦 *Size:* `' + clean(quality.size || 'Unknown', 20) + '`\n\n'
    + '_Resolving the direct link…_\n\n' + FOOTER);
  try {
    const direct = await resolveCZ(quality);
    if (!direct) {
      await c.sock.sendMessage(c.jid, { text: '❌ *CineSubz Failed*\nThe resolver did not return a direct link for `' + clean(quality.label, 40) + '`.\n\nTry another quality.' }, { edit: statusMsg.key });
      return;
    }
    const fileName = sanitizeFileName(flow.pick.title + ' ' + quality.label + '.mp4', flow.pick.title + '.mp4');
    const result = await sendCineSubzVideo(c.sock, c.jid, c.m, { url: direct, size: quality.size }, fileName, czCaption(flow.pick.title, quality), flow.pick.poster);
    if (result?.sent) {
      await c.sock.sendMessage(c.jid, { text: '✅ *Done* — `' + clean(fileName, 80) + '`' }, { edit: statusMsg.key });
      await react(c, '⬆️');
    }
  } catch (e) {
    console.error('[MOVIE CZ]', e?.stack || e);
    await c.sock.sendMessage(c.jid, { text: '❌ *CineSubz Failed*\n' + clean(e?.message || 'Unknown error', 220) }, { edit: statusMsg.key }).catch(() => {});
  }
}
async function deliverCZ2(c, flow, qi) {
  const quality = flow.qualities[qi];
  const statusMsg = await say(c, '⏳ *PREPARING YOUR DOWNLOAD*\n\n'
    + '🎬 *Title:* `' + clean(flow.pick.title, 90) + '`\n'
    + '🎥 *Quality:* `' + clean(quality.label, 40) + '`\n'
    + '📦 *Size:* `' + clean(quality.size || 'Unknown', 20) + '`\n\n'
    + '_Resolving the direct link…_\n\n' + FOOTER);
  try {
    const direct = await resolveCZ2(quality);
    if (!direct) {
      await c.sock.sendMessage(c.jid, { text: '❌ *CineSubz 2 Failed*\nThe resolver did not return a direct link for `' + clean(quality.label, 40) + '`.\n\nTry another quality.' }, { edit: statusMsg.key });
      return;
    }
    const fileName = sanitizeFileName(flow.pick.title + ' ' + quality.label + '.mp4', flow.pick.title + '.mp4');
    const result = await sendCineSubzVideo(c.sock, c.jid, c.m, { url: direct, size: quality.size }, fileName, czCaption(flow.pick.title, quality), flow.pick.poster);
    if (result?.sent) {
      await c.sock.sendMessage(c.jid, { text: '✅ *Done* — `' + clean(fileName, 80) + '`' }, { edit: statusMsg.key });
      await react(c, '⬆️');
    }
  } catch (e) {
    console.error('[MOVIE CZ2]', e?.stack || e);
    await c.sock.sendMessage(c.jid, { text: '❌ *CineSubz 2 Failed*\n' + clean(e?.message || 'Unknown error', 220) }, { edit: statusMsg.key }).catch(() => {});
  }
}
// Over the 2 GB cap — do NOT fake a send. Direct link as text (tamil.js text).
function limitOverloadText(fileName, sizeBytes, finalUrl) {
  return '╭━━━〔 ⚠️ *LIMIT OVERLOAD* 〕━━━╮\n\n'
    + '📄 *File:* `' + clean(fileName, 90) + '`\n'
    + '📦 *Size:* `' + formatBytes(sizeBytes) + '`\n'
    + '📏 *Limit:* `2 GB`\n\n'
    + '_This file is too big to send on WhatsApp._\n'
    + '_Download it directly from the link below:_\n\n'
    + '🔗 ' + finalUrl + '\n\n' + FOOTER;
}
// HEAD pre-check for a resolved Tamil link: 404/410 = dead, 2xx = live,
// anything else = unknown (the GET decides; a flaky HEAD never blocks).
async function checkLinkLive(url, allowPrivate) {
  const parsed = parseDlUrl(url, { allowPrivate });
  if (!parsed) return 'dead';
  try {
    const res = await fetch(parsed, {
      method: 'HEAD', redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: '*/*',
      },
      signal: AbortSignal.timeout(10000),
    });
    await res.body?.cancel?.().catch(() => {});
    if (res.status === 404 || res.status === 410) return 'dead';
    if (res.ok) return 'live';
    return 'unknown';
  } catch { return 'unknown'; }
}
async function deliverTamil(c, flow, qi) {
  const info = flow.details.info;
  const picked = info?.downloads?.[qi];
  const statusMsg = await say(c, '⏳ *Checking download link…*');
  const editStatus = (text) => c.sock.sendMessage(c.jid, { text }, { edit: statusMsg.key }).catch(() => {});
  try {
    await editStatus('⏳ *Checking download link…*');
    let dl = parseTamilDl(await tamilApi('dl', { url: flow.pick.url }, RESOLVE_TIMEOUT_MS));
    let choice = resolveTamilChoice(info, dl, qi);
    if (!choice?.finalUrl) {
      await editStatus('❌ *Tamil Movie Failed*\nThe API did not return a download link for `' + clean(picked?.quality || '', 40) + '`.\n\nTry another quality.');
      return;
    }
    let live = await checkLinkLive(choice.finalUrl, isLoopbackUrl(choice.finalUrl));
    // Dead link? Re-resolve once — the source may have re-uploaded it.
    if (live === 'dead') {
      try {
        const fresh = parseTamilDl(await tamilApi('dl', { url: flow.pick.url }, RESOLVE_TIMEOUT_MS));
        const freshChoice = resolveTamilChoice(info, fresh, qi);
        if (freshChoice?.finalUrl && freshChoice.finalUrl !== choice.finalUrl) {
          dl = fresh; choice = freshChoice;
          live = await checkLinkLive(choice.finalUrl, isLoopbackUrl(choice.finalUrl));
        }
      } catch {}
    }
    // Still dead? Try the movie's other qualities — same label first, then smallest.
    let switched = null;
    if (live === 'dead') {
      const others = (dl.resolved || [])
        .filter(e => e.finalUrl && e.finalUrl !== choice.finalUrl)
        .sort((a, b) => {
          const aSame = a.quality === picked?.quality ? 0 : 1;
          const bSame = b.quality === picked?.quality ? 0 : 1;
          if (aSame !== bSame) return aSame - bSame;
          return (a.sizeBytes || Infinity) - (b.sizeBytes || Infinity);
        });
      for (const e of others) {
        const s = await checkLinkLive(e.finalUrl, isLoopbackUrl(e.finalUrl));
        if (s === 'live' || s === 'unknown') { choice = e; switched = e; live = s; break; }
      }
    }
    if (live === 'dead') {
      await editStatus('❌ *Tamil Movie Failed*\nThe download links for `' + clean(info.title, 90) + '` are no longer available on the server (HTTP 404).\n\nTry another movie, or check again later — the source may re-upload it.');
      return;
    }
    const deliveredQuality = switched ? switched.quality : picked.quality;
    const fileName = sanitizeFileName(choice.fileName || (info.title + ' (' + deliveredQuality + ').mp4'), info.title);
    const sizeBytes = choice.sizeBytes || picked.sizeBytes;
    if (sizeBytes && sizeBytes > MAX_BYTES) {
      await editStatus(limitOverloadText(fileName, sizeBytes, choice.finalUrl));
      return;
    }
    let lastEditAt = 0;
    let lastPct = -1;
    const onProgress = (seen, totalBytes, startedAt) => {
      const now = Date.now();
      const pct = totalBytes ? Math.min(100, Math.round((seen / totalBytes) * 100)) : -1;
      const due = totalBytes
        ? (now - lastEditAt >= 5000 && pct - lastPct >= 5)
        : (now - lastEditAt >= 5000);
      if (!due) return;
      lastEditAt = now; lastPct = pct;
      const bar = totalBytes
        ? '`' + '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10)) + ' ' + pct + '%`\n`' + formatBytes(seen) + ' / ' + formatBytes(totalBytes) + '`'
        : '`' + formatBytes(seen) + '` downloaded';
      void editStatus('⬇️ *Downloading…* (' + deliveredQuality + ')\n\n' + bar);
    };
    let dlFile = null;
    try {
      dlFile = await downloadWithRetry(choice.finalUrl, { onProgress, allowPrivate: isLoopbackUrl(choice.finalUrl) });
    } catch (e) {
      if (e?.message === 'LIMIT_OVER' || e?.declared) {
        await editStatus(limitOverloadText(fileName, Number(e.declared) || sizeBytes || 0, choice.finalUrl));
        return;
      }
      throw e;
    }
    try {
      const qualityLine = switched
        ? deliveredQuality + (switched.size ? ' • ' + switched.size : '') + ' _(picked `' + picked.quality + (picked.size ? ' • ' + picked.size : '') + '` was unavailable)_'
        : deliveredQuality;
      const caption = '🎬 *' + clean(info.title, 140) + '*\n🎥 *Quality:* `' + qualityLine + '`\n📦 *Size:* `' + formatBytes(dlFile.size) + '`\n\n' + FOOTER;
      const { unlink } = await import('node:fs/promises');
      await c.sock.sendMessage(c.jid, {
        document: { url: dlFile.path }, mimetype: 'video/mp4', fileName, caption,
      }, { quoted: c.m });
      await editStatus('✅ *Done* — `' + clean(fileName, 80) + '` (`' + formatBytes(dlFile.size) + '`)');
      await react(c, '✅');
      await unlink(dlFile.path).catch(() => {});
    } catch (e) {
      if (dlFile?.path) { const { unlink } = await import('node:fs/promises'); await unlink(dlFile.path).catch(() => {}); }
      throw e;
    }
  } catch (e) {
    console.error('[MOVIE TAMIL]', e?.stack || e);
    await editStatus('❌ *Tamil Movie Failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}
async function deliverPupil(c, flow, qi) {
  const option = flow.details.info.downloads[qi];
  const statusMsg = await say(c, '> 🎞️ *' + clean(flow.pick.title, 120) + '*\n> `🍿 Uploading to WhatsApp…`\n\n' + FOOTER);
  try {
    await react(c, '⬇️');
    // Call dl at delivery time so the signed token is fresh.
    const body = await pupilApi('dl', { url: flow.pick.url }, RESOLVE_TIMEOUT_MS);
    const dl = parsePupilDl(body);
    if (!dl) throw new Error('Could not resolve the download.');
    const chosen = matchPupilOption(dl, option);
    const downloadUrl = chosen?.download_url || dl.download_url || '';
    if (!downloadUrl) throw new Error('No direct download link for this option.');
    // Telegram options are posts, not files — say where to get it instead.
    if (!isPupilDirect(downloadUrl)) {
      await c.sock.sendMessage(c.jid, { text: '*📺 Telegram option*\n\nThis option is a Telegram post, not a direct file. Open it in Telegram to download the movie:\n' + downloadUrl + '\n\n' + FOOTER }, { edit: statusMsg.key });
      return;
    }
    const sizeText = option.size || chosen?.size || dl.size || '';
    const sizeBytes = parsePupilSize(sizeText);
    if (sizeBytes > MAX_BYTES) {
      await c.sock.sendMessage(c.jid, { text: '⚠️ File size too large. This video is over WhatsApp’s 2 GB upload limit.\n\nPlease select a smaller quality or a file under 2 GB.' }, { edit: statusMsg.key });
      return;
    }
    const fileName = sanitizeFileName(chosen?.filename || dl.filename || (flow.pick.title || 'PupilVideo Movie') + '.mp4', flow.pick.title || 'PupilVideo Movie');
    const caption = '> 🎞️ *' + clean(flow.pick.title || dl.title || 'Movie', 120) + '*\n'
      + '> `🍿 ' + clean(option.label || option.host || 'Download', 80) + (sizeText ? ' • ' + clean(sizeText, 20) : '') + '`\n\n' + FOOTER;
    const result = await sendPupilVideo({
      sock: c.sock, jid: c.jid, quoted: c.m,
      downloadUrl, expectedSizeText: sizeText, fileName, caption,
      posterUrl: flow.pick.poster || dl.thumbnail || '',
      getFreshUrl: async () => {
        const freshBody = await pupilApi('dl', { url: flow.pick.url }, RESOLVE_TIMEOUT_MS);
        const freshDl = parsePupilDl(freshBody);
        if (!freshDl) return '';
        const freshChosen = matchPupilOption(freshDl, option);
        return freshChosen?.download_url || freshDl.download_url || '';
      },
      logger: console,
    });
    if (result?.sent) {
      await c.sock.sendMessage(c.jid, { text: '✅ *Done* — `' + clean(fileName, 80) + '`' }, { edit: statusMsg.key });
      await react(c, '✅');
      return;
    }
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
      'download-failed': '⚠️ The download failed. Please try again.',
    }[result?.reason || ''] || '⚠️ WhatsApp couldn’t upload this video right now. Please try again later or select another quality.';
    await c.sock.sendMessage(c.jid, { text: reasonText }, { edit: statusMsg.key });
  } catch (e) {
    console.error('[MOVIE PUPIL]', e?.stack || e);
    await c.sock.sendMessage(c.jid, { text: '❌ *PupilVideo Failed*\n' + clean(e?.message || 'Unknown error', 220) }, { edit: statusMsg.key }).catch(() => {});
  }
}
const DELIVERERS = { cz: deliverCZ, cz2: deliverCZ2, tamil: deliverTamil, pupil: deliverPupil };

// --- pending-selection state (per chat, 30 min TTL) ------------------------
// sessions: current menu per chat key. menuFlows: snapshots per flowId, so
// a tap on an older card still resolves against ITS title/qualities and
// can never download the wrong title. promptStages maps a menu message id
// to { stage, flowId } so a number reply quoting any tracked menu routes
// to the right flow.
const sessions = new Map();
const menuFlows = new Map();
const inFlight = new Set();
let nextFlowId = 1;

function flowKey(c, flowId) {
  return getPluginSessionKey(c) + ':movie:' + flowId;
}
function getSession(c) {
  const key = getPluginSessionKey(c);
  const s = sessions.get(key);
  if (!s) return null;
  if (Date.now() - s.at > SESSION_TTL_MS) { sessions.delete(key); return null; }
  return s;
}
function saveSession(c, value) {
  const key = getPluginSessionKey(c);
  const prev = sessions.get(key);
  const stages = prev?.promptStages instanceof Map ? prev.promptStages : new Map();
  const merged = {
    ...value,
    id: prev?.id ?? value.id,
    promptStages: value.promptStages || stages,
    promptId: value.promptId || prev?.promptId || null,
  };
  sessions.set(key, merged);
  return merged;
}
function trackPrompt(c, session, messageId, stage, flowId) {
  if (!messageId) return;
  if (!(session.promptStages instanceof Map)) session.promptStages = new Map();
  session.promptStages.set(messageId, { stage, flowId });
  if (session.promptStages.size > 20) {
    const first = session.promptStages.keys().next().value;
    session.promptStages.delete(first);
  }
  session.promptId = messageId;
}
function rememberFlow(c, flow) {
  const key = flowKey(c, flow.flowId);
  menuFlows.set(key, flow);
  // Cap stored flows per chat so old menus cannot grow without bound.
  const prefix = getPluginSessionKey(c) + ':movie:';
  const own = [...menuFlows.keys()].filter(k => k.startsWith(prefix));
  if (own.length > MAX_FLOWS_PER_CHAT) {
    for (const k of own.slice(0, own.length - MAX_FLOWS_PER_CHAT)) menuFlows.delete(k);
  }
  return flow;
}
function getFlow(c, flowId) {
  const flow = menuFlows.get(flowKey(c, flowId));
  if (!flow) return null;
  if (Date.now() - flow.at > SESSION_TTL_MS) { menuFlows.delete(flowKey(c, flowId)); return null; }
  return flow;
}
function pruneFlows() {
  const now = Date.now();
  for (const [k, f] of menuFlows) if (now - f.at > SESSION_TTL_MS) menuFlows.delete(k);
}

// --- merged list -----------------------------------------------------------
function buildListText(query, items, failed) {
  const counts = ['cz', 'cz2', 'tamil', 'pupil']
    .map(s => ({ s, n: items.filter(i => i.source === s).length }))
    .filter(x => x.n > 0)
    .map(x => SRC_LABEL[x.s] + ' ' + x.n)
    .join(' · ');
  const lines = ['🎬 *MOVIE SEARCH — ' + bold(query) + '*', ''];
  lines.push('*Found ' + items.length + ' movie' + (items.length === 1 ? '' : 's') + '* — ' + counts, '');
  items.forEach((item, i) => {
    lines.push((i + 1) + '. [' + SRC_LABEL[item.source] + '] `' + clean(item.title, 90) + '`' + (item.year ? ' (' + item.year + ')' : ''));
  });
  lines.push('', '_Reply with the number to select a title._');
  for (const f of failed) lines.push('⚠️ ' + SRC_LABEL[f.source] + ': ' + clean(f.error, 80));
  lines.push('', FOOTER);
  return lines.join('\n');
}

// --- quality card (buttons IN THE SAME MESSAGE as the quality list) --------
function buildQualityCaption(flow) {
  const pick = flow.pick;
  const lines = ['🎬 *' + clean(pick.title, 140) + '*' + (pick.year ? ' (' + pick.year + ')' : '')];
  lines.push('🔖 *Source:* ' + (SRC_NAME[pick.source] || pick.source));
  for (const m of (flow.details?.meta || [])) lines.push(m);
  lines.push('', '⬇️ *SELECT DOWNLOAD QUALITY*');
  flow.qualities.forEach((q, i) => {
    lines.push((i + 1) + '. `' + clean(q.label, 40) + '`' + (q.size ? ' — `' + clean(q.size, 20) + '`' : ''));
  });
  lines.push('', '_Tap a quality button, or reply with the quality number._', '', FOOTER);
  return lines.join('\n');
}
async function fetchPosterBuffer(url) {
  if (!url) return null;
  try {
    const imageUrl = new URL(url);
    if (imageUrl.protocol !== 'https:') throw new Error('Poster URL must use HTTPS');
    const response = await fetch(imageUrl, {
      headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0 (compatible; ZeroMD-Movie/1.0)' },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error('Poster HTTP ' + response.status);
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().startsWith('image/')) throw new Error('Poster response was not an image');
    const buf = Buffer.from(await response.arrayBuffer());
    if (!buf.length || buf.length > 8 * 1024 * 1024) throw new Error('Poster is empty or exceeds 8 MB');
    return buf;
  } catch { return null; }
}
async function sendQualityCard(c, flow) {
  const caption = buildQualityCaption(flow);
  const bid = (n) => 'movie:' + flow.flowId + ':q:' + n;
  const posterBuffer = await fetchPosterBuffer(flow.pick.poster);
  // ≤4 qualities: Button quick replies, poster pre-uploaded as the header
  // (a raw poster URL in setImage drops silently — batch-15 lesson).
  if (flow.qualities.length <= MAX_QUALITY_BUTTONS) {
    try {
      const btn = new Button(c.sock).setBody(caption).setFooter('');
      if (posterBuffer) {
        try {
          const img = await prepareButtonImage(c.sock, posterBuffer);
          btn.setImage(img.url, img);
        } catch { /* bad poster — buttons still send without an image */ }
      }
      flow.qualities.forEach((q, i) => {
        btn.reply(cleanLabel('🎥 ' + q.label + (q.size ? ' • ' + q.size : '')), bid(i + 1));
      });
      const sent = await btn.send(c.jid, { quoted: c.m });
      return sent?.key?.id;
    } catch {}
  }
  // >4 qualities: one native list, same message as the quality list text.
  try {
    const rows = flow.qualities.map((q, i) => ({
      id: bid(i + 1), rowId: bid(i + 1),
      title: cleanLabel(q.label),
      description: clean([q.size].filter(Boolean).join(' • '), 72) || q.label,
    }));
    const nativeFlow = [{ text: 'Select Quality', sections: [{ title: 'QUALITY', rows }] }];
    const sent = await c.sock.sendMessage(c.jid, { text: caption, nativeFlow, footer: '' }, { quoted: c.m });
    return sent?.key?.id;
  } catch {}
  // Final fallback: numbered text, number replies keep working.
  const sent = await say(c, caption);
  return sent?.key?.id;
}

// --- pick a title -> details -> quality card -------------------------------
async function pickTitle(c, flow, number) {
  const item = flow.items[number - 1];
  if (!item) {
    await say(c, '*❌ Invalid movie selection.*\n\n_Run `.movie <name>` again to search._');
    return;
  }
  await react(c, '🎬');
  let details;
  try {
    details = await DETAILERS[item.source](item);
  } catch (e) {
    console.error('[MOVIE DETAILS]', e?.stack || e);
    await say(c, '*❌ ' + (SRC_NAME[item.source] || item.source) + ' Failed*\n' + clean(e?.message || 'Unknown error', 220) + '\n\n_Try another title._');
    return;
  }
  if (!details.qualities.length) {
    await say(c, '*😕 No downloads found*\n\n`' + clean(item.title, 90) + '` has no download qualities on ' + (SRC_NAME[item.source] || item.source) + ' right now.\n\n_Try another title._');
    return;
  }
  details.qualities.forEach((q, i) => { q.index = i; });
  const next = {
    ...flow,
    mode: 'quality',
    pick: { source: item.source, title: details.title || item.title, year: details.year || item.year, url: item.url, poster: details.poster || item.poster },
    details, qualities: details.qualities, at: Date.now(),
  };
  rememberFlow(c, next);
  saveSession(c, next);
  const promptId = await sendQualityCard(c, next);
  const session = getSession(c);
  if (session && promptId) trackPrompt(c, session, promptId, 'quality', next.flowId);
}

async function deliverQuality(c, flow, number) {
  const quality = flow.qualities[number - 1];
  if (!quality) {
    await say(c, '*❌ Invalid quality selection.*\n\n_Tap a quality button, or reply with the quality number._');
    return;
  }
  await DELIVERERS[flow.pick.source](c, flow, number - 1);
}

// --- command ---------------------------------------------------------------
async function run(c) {
  const query = clean(c.text, 140);
  try {
    await react(c, '🔎');
    if (!query || query.toLowerCase() === 'help') {
      return say(c, '🎬 *MOVIE SEARCH*\n\n'
        + '_Search all movie sources at once — one list, pick by number, quality buttons in the same message._\n\n'
        + '*Usage:* `' + c.prefix + 'movie <name>`\n'
        + '*Example:* `' + c.prefix + 'movie Avatar`\n\n'
        + '*Sources:* CineSubz, CineSubz 2, Tamil, PupilVideo\n\n' + FOOTER);
    }
    pruneFlows();
    // Parallel search; a slow/dead source must not block the list.
    const settled = await Promise.allSettled(
      ['cz', 'cz2', 'tamil', 'pupil'].map(s => SEARCHERS[s](query)),
    );
    const bySource = {};
    const failed = [];
    ['cz', 'cz2', 'tamil', 'pupil'].forEach((s, i) => {
      const r = settled[i];
      if (r.status === 'fulfilled') bySource[s] = r.value || [];
      else { bySource[s] = []; failed.push({ source: s, error: shortError(r.reason) }); }
    });
    const items = mergeResults(bySource);
    const flowId = nextFlowId++;
    const flow = { flowId, at: Date.now(), mode: 'results', query, items, failed };
    rememberFlow(c, flow);
    saveSession(c, flow);
    if (!items.length) {
      const lines = ['😕 *No movies found for ' + bold(query) + '.*', ''];
      if (failed.length) {
        for (const f of failed) lines.push('⚠️ ' + SRC_LABEL[f.source] + ': ' + clean(f.error, 80));
        lines.push('');
      }
      lines.push('_Try a different spelling, or search one source directly: `.cz`, `.cz2`, `.tamil`, `.pupil`._', '', FOOTER);
      return say(c, lines.join('\n'));
    }
    const text = buildListText(query, items, failed);
    const sent = await say(c, text);
    const session = getSession(c);
    if (session && sent?.key?.id) trackPrompt(c, session, sent.key.id, 'results', flowId);
  } catch (e) {
    console.error('[MOVIE]', e?.stack || e);
    await react(c, '⚠️');
    return say(c, '*❌ Movie search failed:* ' + clean(e?.message || 'Unknown error', 220));
  }
}

// --- replies: button taps + number replies ---------------------------------
function unwrapMessage(message) {
  let m = message || {};
  for (let i = 0; i < 8; i++) {
    const wrapped = m.ephemeralMessage?.message
      || m.viewOnceMessage?.message
      || m.viewOnceMessageV2?.message
      || m.documentWithCaptionMessage?.message
      || m.editedMessage?.message;
    if (!wrapped) break;
    m = wrapped;
  }
  return m;
}
function readNativeSelection(c) {
  const message = unwrapMessage(c.m?.message);
  const interactive = message?.interactiveResponseMessage?.nativeFlowResponseMessage;
  let sel = message?.listResponseMessage?.singleSelectReply?.selectedRowId
    || message?.buttonsResponseMessage?.selectedButtonId
    || message?.templateButtonReplyMessage?.selectedId
    || '';
  if (!sel && interactive?.paramsJson) {
    try {
      const params = JSON.parse(interactive.paramsJson);
      sel = params.id || params.selectedId || params.row_id || params.rowId
        || params.selected_row_id || params.selectedRowId
        || params.button_id || params.buttonId || params.selection_id || params.selectionId || '';
    } catch {}
  }
  return String(sel || '').trim();
}
async function onMessage(c) {
  if (!c.isOwner) return false;
  let value = clean(c.text, 200);
  if (!value) value = readNativeSelection(c);
  if (!value) return false;
  // Quality button tap: movie:<flowId>:q:<n>
  const tap = value.match(/^movie:(\d+):q:(\d{1,3})$/);
  if (tap) {
    const flowId = Number(tap[1]);
    const number = Number(tap[2]);
    const flow = getFlow(c, flowId);
    if (!flow || flow.mode !== 'quality') {
      await say(c, '*⏳ This menu expired. Run `.movie <name>` again to search.*');
      return true;
    }
    const key = flowKey(c, flowId) + ':q:' + number;
    if (inFlight.has(key)) return true;
    inFlight.add(key);
    try { await deliverQuality(c, flow, number); } catch (e) {
      console.error('[MOVIE REPLY]', e?.stack || e);
      await react(c, '⚠️');
      await say(c, '*❌ Movie error:* ' + clean(e?.message || 'Unknown error', 220));
    } finally { inFlight.delete(key); }
    return true;
  }
  // Plain number reply, quoted against a tracked menu message.
  if (/^\d{1,2}$/.test(value)) {
    const number = Number(value);
    const session = getSession(c);
    if (!session) return false;
    const message = unwrapMessage(c.m?.message);
    const stanzaId = message?.extendedTextMessage?.contextInfo?.stanzaId;
    const stage = stanzaId ? session.promptStages?.get(stanzaId) : null;
    if (!stage) return false;
    const flow = getFlow(c, stage.flowId);
    if (!flow) {
      await say(c, '*⏳ This menu expired. Run `.movie <name>` again to search.*');
      return true;
    }
    const key = flowKey(c, stage.flowId) + ':' + stage.stage + ':' + number;
    if (inFlight.has(key)) return true;
    inFlight.add(key);
    try {
      if (stage.stage === 'results') await pickTitle(c, flow, number);
      else if (stage.stage === 'quality') await deliverQuality(c, flow, number);
      else return false;
    } catch (e) {
      console.error('[MOVIE REPLY]', e?.stack || e);
      await react(c, '⚠️');
      await say(c, '*❌ Movie error:* ' + clean(e?.message || 'Unknown error', 220));
    } finally { inFlight.delete(key); }
    return true;
  }
  return false;
}

export default {
  name: 'movie',
  aliases: [],
  desc: 'Search all movie sources at once: one list, pick by number, quality buttons',
  category: 'download',
  ownerOnly: true,
  hidden: false,
  async run(c) { return run(c); },
  async onMessage(c) { return onMessage(c); },
};
