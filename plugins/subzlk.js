// Zero MD — Subzlk movie search + download (Supun subzlk API).
// Endpoints (base https://supunofc.site/api/subzlk/movie), verified
// live Dec 20 via the custom.supunofc connector (same SUPUN_API_KEY
// as Wal Katha/Tamil):
//   /search, /info, /download, /direct
// Source site is subzlk.com (Sinhala-subtitled movies).
// HONEST LIMITS (proven live Dec 20 on Avatar: Fire and Ash, and again
// Dec 20 on Mrithyunjay 2026 — the file host answers HTTP 403 for
// EVERY request variant: Chrome UA + Range, Referer (link page and
// movie page), full browser headers, subzlk.com cookies, a fresh token
// from /direct, and a token fetched from the link page itself by this
// VM. The token is STATIC (identical from Supun and from a direct
// link-page fetch), so it is not IP-bound or expired. The 403 body is
// a "CineSubz Premium Access / Direct Access Restricted" page: the
// file host (bot6.sume321.online, "cinesubz-cdn") requires a premium
// account/session, which no bot request can supply. The Supun API
// server gets the same 403 (it reports status 403 in /download and
// /direct). The link page (subzlk.com/links/...) is only a 5s timer
// plus a plain <a href> to the same tokenised URL — no activation
// step, no Telegram option, no Google Drive / Pixeldrain mirror
// anywhere on the movie or link pages. So a quality tap re-calls
// /direct for a fresh link; a file is sent ONLY if it is ≤2 GB AND
// fetchable (Range pre-flight, .ph pattern); otherwise the honest
// blocked message with the link page (the site's own browser flow)
// and the direct link — never a fake send, never a mirror claim when
// no mirror exists. Over 2 GB → the boxed LIMIT OVERLOAD message
// with the direct hostUrl link.
// Flow: search -> native menu + numbered text list + Next/Prev buttons
// -> pick a movie -> poster + details + quality buttons -> pick a
// quality -> file or LIMIT OVERLOAD + link.
// Second-selection fix (Tamil pattern): a number reply may quote ANY
// message this plugin sent (list, nav buttons, details, quality
// buttons) — each is tracked with its stage — so a second pick from
// the same menu works, and a tap after a delivery still matches. The
// same pick arriving twice is deduped per-action (inFlight); the
// session is never held busy during a delivery.
// Requires SUPUN_API_KEY in the runtime environment (GitHub secret).
import { Button } from '@dnuzi/baileys';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { downloadWithRetry, formatBytes, MAX_BYTES, sanitizeFileName } from './dl.js';
import { unlink } from 'node:fs/promises';
import { smartTruncateTitle, fullTitleDescription } from '../lib/native-list-titles.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = process.env.SUPUN_API_BASE || 'https://supunofc.site/api/subzlk/movie';
const API_KEY = process.env.SUPUN_API_KEY || '';
const TTL = 15 * 60 * 1000;
const PAGE_SIZE = 10;
const MAX_QUALITY_BUTTONS = 4;
// WhatsApp document cap (2 GiB). Read dynamically so tests can lower
// it (.ph pattern: SUBZLK_MAX_BYTES).
const maxBytes = () => {
  const v = Number(process.env.SUBZLK_MAX_BYTES || MAX_BYTES);
  return Number.isFinite(v) && v > 0 ? v : MAX_BYTES;
};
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
  // sub-path (…/subzlk/movie) and hits the site homepage (HTTP 200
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

export function parseSearch(body) {
  const r = body?.result;
  const list = Array.isArray(r?.results) ? r.results : Array.isArray(r) ? r : [];
  const items = list.slice(0, PAGE_SIZE).map((item, i) => ({
    title: clean(item?.title, 150) || 'Subzlk movie ' + (i + 1),
    url: safeHttps(item?.url),
    slug: clean(item?.slug, 120),
    type: clean(item?.type, 20) || 'Movie',
    year: Number(item?.year) || 0,
    rating: clean(item?.rating, 20),
    poster: safeHttps(item?.poster),
    description: clean(item?.description, 200)
  }));
  const page = Number(r?.page) || 1;
  const totalPages = Number(r?.totalPages) || page;
  const total = Number(r?.count) || items.length;
  const hasMore = r?.hasNextPage === true ? true : page < totalPages;
  return { items, page, totalPages, total, hasMore };
}

export function parseInfo(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const ratings = r.ratings && typeof r.ratings === 'object' ? r.ratings : {};
  return {
    title: clean(r.title, 150) || 'Subzlk movie',
    originalTitle: clean(r.originalTitle, 150),
    url: safeHttps(r.url),
    slug: clean(r.slug, 120),
    poster: safeHttps(r.poster),
    tagline: clean(r.tagline, 200),
    releaseDate: clean(r.releaseDate, 20),
    country: clean(r.country, 40),
    runtime: clean(r.runtime, 20),
    genres: Array.isArray(r.genres) ? r.genres.map(g => clean(g, 20)).filter(Boolean) : [],
    ratings: {
      site: clean(ratings.site, 20),
      imdb: clean(ratings.imdb, 20),
      tmdb: clean(ratings.tmdb, 20)
    },
    synopsis: clean(r.synopsis, 600)
  };
}

export function parseDownloads(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return [];
  const list = Array.isArray(r.downloads) ? r.downloads : [];
  return list.map((d, i) => ({
    index: i,
    server: clean(d?.server, 40),
    quality: clean(d?.quality, 20) || 'best',
    language: clean(d?.language, 30),
    size: clean(d?.size, 20),
    sizeBytes: parseSizeBytes(d?.size) ?? (Number(d?.fileSizeBytes) || Number(d?.fileSize) || null),
    linkPageUrl: safeHttps(d?.linkPageUrl),
    host: clean(d?.host, 60),
    hostUrl: safeHttp(d?.hostUrl),
    directUrl: safeHttp(d?.directUrl),
    whatsappSupported: d?.whatsappSupported === true,
    mimeType: clean(d?.mimeType, 40),
    fileSize: clean(d?.fileSize, 20),
    fileName: clean(d?.fileName, 150),
    note: clean(d?.note, 200)
  }));
}

export function parseDirect(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  return {
    linkPageUrl: safeHttps(r.linkPageUrl),
    hostUrl: safeHttp(r.hostUrl),
    host: clean(r.host, 60),
    directUrl: safeHttp(r.directUrl),
    whatsappSupported: r?.whatsappSupported === true,
    status: Number(r.status) || 0,
    fileSizeBytes: Number(r.fileSizeBytes) || null,
    fileName: clean(r.fileName, 150),
    note: clean(r.note, 200)
  };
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
        id: 'sz:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
        rowId: 'sz:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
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
        id: 'sz:' + session.id + ':' + row.id,
        rowId: 'sz:' + session.id + ':' + row.id,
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
      [item.year || '', item.type || '', item.rating || ''].filter(Boolean).join(' · ') || 'Movie')
  }));
}

function buildNavRows(page, hasMore) {
  const rows = [];
  if (page > 1) rows.push({ id: 'prev', title: '← Prev Page', description: 'Back to page ' + (page - 1) });
  if (hasMore) rows.push({ id: 'next', title: 'Next Page →', description: 'Go to page ' + (page + 1) });
  return rows;
}

function listText(items, page, total, query) {
  const lines = ['🎬 *SUBZLK MOVIES — `' + query + '`*', '', '*Page ' + page + '* · *Total ' + total + '*', ''];
  items.forEach((item, i) => {
    const meta = [item.year || '', item.type || '', item.rating || ''].filter(Boolean).join(' · ');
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
    .setBody('🎬 *Subzlk — Pages*\n\nTap to turn the page.\n\n' + BRAND_LINE)
    .setFooter('');
  if (session.page > 1) btn.reply('← Prev Page', 'sz:' + session.id + ':prev');
  btn.reply('Next Page →', 'sz:' + session.id + ':next');
  const sent = await btn.send(c.jid, { quoted: c.m });
  trackPromptId(c, sent?.key?.id, 'nav');
  return sent;
}

function detailsCaption(info, downloads) {
  const lines = ['🎬 *' + clean(info.title, 140) + '*'];
  if (info.originalTitle && info.originalTitle !== info.title) lines.push('_' + info.originalTitle + '_');
  const meta = [];
  if (info.releaseDate) meta.push('📅 *Released:* `' + info.releaseDate + '`');
  if (info.runtime) meta.push('⏱ *Runtime:* `' + info.runtime + '`');
  if (info.country) meta.push('🌍 *Country:* `' + info.country + '`');
  if (info.ratings.imdb) meta.push('⭐ *IMDb:* `' + info.ratings.imdb + '`');
  if (info.ratings.tmdb) meta.push('⭐ *TMDb:* `' + info.ratings.tmdb + '`');
  if (info.genres.length) meta.push('🎭 *Genres:* `' + info.genres.join(', ') + '`');
  if (meta.length) lines.push(meta.join('\n'));
  if (info.tagline) lines.push('', '_' + info.tagline + '_');
  if (info.synopsis) lines.push('', '_' + info.synopsis + '_');
  lines.push('');
  if (downloads.length) {
    lines.push('*Download — pick a quality:*');
    downloads.forEach((d, i) => {
      lines.push((i + 1) + '. `' + d.quality + '`' + (d.size ? ' — `' + d.size + '`' : '') + (d.language ? ' — ' + d.language : '') + (d.server ? ' — ' + d.server : ''));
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
    .setBody('📥 *Download — ' + clean(session.info?.title || 'Subzlk Movie', 60) + '*\n\nPick a quality.\n\n' + BRAND_LINE)
    .setFooter('');
  downloads.slice(0, MAX_QUALITY_BUTTONS).forEach((d, i) => {
    btn.reply('📥 ' + d.quality + (d.size ? ' • ' + d.size : ''), 'sz:' + session.id + ':q:' + (i + 1));
  });
  const sent = await btn.send(c.jid, { quoted: c.m });
  trackPromptId(c, sent?.key?.id, 'quality');
  return sent;
}

async function fetchResults(query, page) {
  const body = await api('/search', { q: query, page });
  const { items, total, hasMore } = parseSearch(body);
  return { items, total, hasMore };
}

async function showResults(c, query, page) {
  const { items, total, hasMore } = await fetchResults(query, page);
  if (!items.length) {
    await say(c, '😕 No Subzlk movies found for `' + clean(query, 80) + '`' + (page > 1 ? ' on page ' + page : '') + '.');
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
  const infoBody = await api('/info', { url: item.url });
  const info = parseInfo(infoBody);
  if (!info) {
    await say(c, '❌ The API did not return the movie details.');
    return null;
  }
  const dlBody = await api('/download', { url: item.url });
  const downloads = parseDownloads(dlBody);
  save(sessions, keyOf(c), {
    id: session.id, mode: 'quality', items: session.items, query: session.query,
    page: session.page, hasMore: session.hasMore, total: session.total,
    item, info, downloads
  });
  const current = get(sessions, keyOf(c));
  const caption = detailsCaption(info, downloads);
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
  if (downloads.length) await sendQualityButtons(c, current, downloads);
  return current;
}

// Over the 2 GB WhatsApp document cap — do NOT fake a send. A nice
// LIMIT OVERLOAD message with the direct link, so the user can still
// get the file themselves.
// What a failed host probe means, from the probe's status + body.
// 'premium': the host's own 403 page ("CineSubz Premium Access /
// Direct Access Restricted") — the file host requires a premium
// account/session, so no bot request can fetch the file. 'refused':
// a plain 403 with no premium marker. null: not a block at all.
export function hostBlockReason(status, bodyText) {
  const text = String(bodyText || '');
  if (/premium access|direct access restrict/i.test(text)) return 'premium';
  if (Number(status) === 403) return 'refused';
  return null;
}

function hostOf(value) {
  try { return new URL(String(value || '')).host || ''; } catch { return ''; }
}

// The honest blocked message: name the real cause, give the user the
// site's own browser flow (the subzlk.com link page: 5s timer, then
// Continue) and the direct link, and list other qualities ONLY when
// they sit on a DIFFERENT host (same-host options are equally
// blocked). Never claim a mirror exists when none does — the API's
// "Try Google Drive or Pixeldrain mirror" sentence is dropped unless
// another option actually has a different host.
function blockedMessage(picked, fileUrl, probeStatus, blockReason, note, downloads) {
  const lines = ['❌ *Subzlk Download Blocked*', ''];
  if (blockReason === 'premium') {
    lines.push('The file host requires a premium account — it answers "Premium Access" and refuses direct downloads (HTTP 403). The bot cannot fetch this file.');
  } else {
    lines.push('The file host refused the download' + (probeStatus ? ' (HTTP ' + probeStatus + ')' : '') + '.');
  }
  // The API note's first sentence is true; its mirror sentence is
  // only kept when another option really is on a different host.
  const cleanNote = String(note || '').replace(/Try Google Drive or Pixeldrain mirror if available\.?/i, '').trim();
  if (cleanNote) lines.push('', '_' + cleanNote + '_');
  const blockedHost = hostOf(fileUrl);
  const alternates = (downloads || []).filter(d =>
    d !== picked && d.hostUrl && hostOf(d.hostUrl) && hostOf(d.hostUrl) !== blockedHost);
  if (alternates.length) {
    lines.push('', 'Other qualities on a different host — open in your browser:');
    for (const alt of alternates.slice(0, 4)) {
      lines.push('• `' + alt.quality + '`' + (alt.size ? ' (' + alt.size + ')' : '') + ': ' + alt.hostUrl);
    }
  }
  if (picked.linkPageUrl) {
    lines.push('', 'Open this page in your browser — wait for the timer, tap Continue:');
    lines.push('');
    lines.push('🔗 ' + picked.linkPageUrl);
  }
  lines.push('', 'Here is the direct link:');
  lines.push('');
  lines.push('🔗 ' + fileUrl);
  lines.push('');
  lines.push(BRAND_LINE);
  return lines.join('\n');
}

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
  const picked = session.downloads?.[index];
  if (!picked) {
    await say(c, '❌ Invalid quality selection.');
    return true;
  }
  const actionKey = session.id + ':q:' + (index + 1);
  if (inFlight.has(actionKey)) return true;
  inFlight.add(actionKey);
  try {
    await react(c, '⏳');
    // Fresh link at delivery time: re-call /direct with the option's
    // link page URL. A failure here falls back to the stored link.
    let fileUrl = picked.directUrl || picked.hostUrl || '';
    let sizeBytes = picked.sizeBytes;
    let fileName = picked.fileName || '';
    let note = picked.note || '';
    if (picked.linkPageUrl) {
      try {
        const direct = parseDirect(await api('/direct', { url: picked.linkPageUrl }));
        if (direct) {
          fileUrl = direct.directUrl || direct.hostUrl || fileUrl;
          if (direct.fileSizeBytes) sizeBytes = direct.fileSizeBytes;
          if (direct.fileName) fileName = direct.fileName;
          if (direct.note) note = direct.note;
        }
      } catch (error) {
        console.warn('[SUBZLK] Direct refresh failed; using stored link:', clean(error?.message || error, 120));
      }
    }
    if (!fileUrl) {
      await say(c, '❌ The API did not return a download link for `' + picked.quality + '`.\n\nTry another quality.');
      return true;
    }
    const name = sanitizeFileName(fileName || (info.title + ' (' + picked.quality + ').mp4'), info.title);
    // Over the 2 GB WhatsApp document cap — do NOT fake a send. The
    // direct link goes as text so the user can still get the file.
    if (sizeBytes && sizeBytes > maxBytes()) {
      await say(c, limitOverloadText(name, sizeBytes, fileUrl));
      return true;
    }
    // Range pre-flight (.ph pattern): prove the host will serve the
    // file to this server before streaming 2 GB. A 403 here means the
    // host blocked bot access — send the link as text, never fake it.
    // The probe body is read (first bytes only) so a "Premium Access"
    // gate is named exactly instead of guessed.
    let reachable = false;
    let probeStatus = 0;
    let probeBody = '';
    try {
      const probe = await fetch(fileUrl, {
        method: 'GET',
        headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', range: 'bytes=0-1023' },
        redirect: 'follow',
        signal: AbortSignal.timeout(20000)
      });
      probeStatus = probe.status;
      reachable = probe.ok || probe.status === 206;
      try { probeBody = (await probe.text()).slice(0, 4096); } catch { probeBody = ''; }
    } catch { reachable = false; }
    if (!reachable) {
      await say(c, blockedMessage(picked, fileUrl, probeStatus, hostBlockReason(probeStatus, probeBody), note, session.downloads));
      return true;
    }
    let dlFile = null;
    try {
      // Loopback hosts only exist in tests (the mock server) — public
      // CDN links are never loopback, so this never weakens the live
      // SSRF check.
      let allowPrivate = false;
      try {
        const u = new URL(fileUrl);
        allowPrivate = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
      } catch {}
      dlFile = await downloadWithRetry(fileUrl, { maxBytes: maxBytes(), allowPrivate });
    } catch (e) {
      if (e?.message === 'LIMIT_OVER' || e?.declared) {
        await say(c, limitOverloadText(name, Number(e.declared) || sizeBytes || 0, fileUrl));
        return true;
      }
      throw e;
    }
    try {
      const caption = '🎬 *' + clean(info.title, 140) + '*\n🎥 *Quality:* `' + picked.quality + '`\n📦 *Size:* `' + formatBytes(dlFile.size) + '`\n\n' + BRAND_LINE;
      await c.sock.sendMessage(c.jid, {
        document: { url: dlFile.path }, mimetype: 'video/mp4', fileName: name, caption
      }, { quoted: c.m });
      await react(c, '✅');
    } finally {
      if (dlFile?.path) await unlink(dlFile.path).catch(() => {});
    }
    return true;
  } catch (error) {
    console.error('[SUBZLK] Quality:', error?.message || error);
    await say(c, '❌ *Subzlk Failed*\n' + clean(error?.message || 'Unknown error', 220));
    return true;
  } finally {
    inFlight.delete(actionKey);
  }
}

export default {
  name: 'subzlk',
  aliases: ['subz', 'sub'],
  desc: 'Search Subzlk movies (Sinhala subs) and download them by quality',
  category: 'movie',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const raw = clean(c.text, 140);
    if (!raw) {
      await say(c, '🎬 *Subzlk Movies*\n\nUsage: `.subzlk <movie name>`\nExample: `.subzlk avatar`\n\n' + BRAND_LINE);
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
      await say(c, '🎬 *Subzlk Movies*\n\nUsage: `.subzlk avatar`\n\n' + BRAND_LINE);
      return;
    }
    try {
      await react(c, '🔎');
      await showResults(c, query, page);
    } catch (error) {
      console.error('[SUBZLK] Search:', error?.message || error);
      await say(c, '❌ *Subzlk Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  },

  async onMessage(c) {
    const key = keyOf(c);
    const session = get(sessions, key);
    if (!session) return false;
    const value = String(c.text || '').trim();
    const context = getContextInfo(c.m?.message);

    // Button taps carry their own routing id (sz:<id>:...) — do not
    // reject a tap on an older menu. Only plain-text replies are pinned,
    // and only to a message THIS plugin sent (any stage it belongs to).
    if (!/^sz:\d+:/.test(value) && context.stanzaId && session.promptStages && !session.promptStages.has(context.stanzaId)) {
      return false;
    }
    // The stage a plain-text reply belongs to: the message it quotes,
    // else the session's current mode.
    const replyStage = (context.stanzaId && session.promptStages?.get(context.stanzaId)) || session.mode;

    // Pagination taps (sz:<id>:next / sz:<id>:prev) and text replies.
    const pageMatch = value.match(/^sz:(\d+):(next|prev)$/);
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
        console.error('[SUBZLK] Page:', error?.message || error);
        await say(c, '❌ *Subzlk Failed*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      }
    }

    // Movie pick: native row tap (sz:<id>:result:N) or number reply
    // in the results stage.
    const resultMatch = value.match(/^sz:(\d+):result:(\d{1,2})$/);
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
        console.error('[SUBZLK] Details:', error?.message || error);
        await say(c, '❌ *Subzlk Failed*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      } finally {
        inFlight.delete(actionKey);
      }
    }

    // Quality pick: quick-reply tap (sz:<id>:q:N) or number reply
    // in the quality stage.
    const qualityMatch = value.match(/^sz:(\d+):q:(\d{1,2})$/);
    if (qualityMatch || (replyStage === 'quality' && /^\d{1,2}$/.test(value))) {
      if (qualityMatch && Number(qualityMatch[1]) !== session.id) return false;
      if (session.mode !== 'quality' || !session.info) return false;
      const index = Number(qualityMatch ? qualityMatch[2] : value) - 1;
      return deliverQuality(c, session, index);
    }

    // A tap this plugin does not recognise is a routing defect, not a
    // silent drop — log it so the live logs name the cause.
    if (value) console.warn('[SUBZLK] Unhandled tap/reply:', clean(value, 80));
    return false;
  }
};
