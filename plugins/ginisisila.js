// Zero MD — Ginisisila cartoons (Sinhala-dubbed cartoon episodes).
// API: Supun ginisisila endpoints, verified live Dec 20 via the
// custom.supunofc connector (same SUPUN_API_KEY as Wal Katha/Tamil):
//   /search, /info, /download, /direct
// Source site is ginisisilacartoon.net (LakvisionTV cartoons, Hiru TV /
// Derana TV). Search returns 20 results/page; thumbnails are all the
// SAME YouTube channel avatar, so NO carousel — native menu + numbered
// text list instead.
// HONEST LIMIT (proven live Dec 20 on 5 episodes, re-probed Dec 20
// on 3 fresh Ben 10 episodes): every episode has 1 server, host
// bysezoxexe.com, type iframe, directUrl ALWAYS null,
// whatsappSupported false, note "Host requires player CAPTCHA /
// Proof-of-Work verification". There is NO direct video file to
// download — picking an episode shows its info card + a Download
// button; the tap calls /download then /direct and sends the server
// name + the watch/embed link as text, with a note that the host asks
// for a CAPTCHA in the browser. Never a fake download.
// Flow: search -> native menu + numbered text list + Next/Prev buttons
// -> pick an episode -> poster + details + related list -> tap a related
// episode -> its info card; Download button on the info card -> tap
// calls /download (fresh), then /direct as the second step -> the
// server name + the watch/embed link as text, with a note that the host
// asks for a CAPTCHA in the browser. The host page itself is a JS
// single-page app ("Byse Frontend", 2.9 KB shell, zero .mp4/.m3u8
// references) — the video URL only appears after JS runs + the
// CAPTCHA/proof-of-work, so no direct file can be pulled with a plain
// fetch, and none is ever claimed.
// quote ANY message this plugin sent (list, nav buttons, info image,
// related menu) — each is tracked with its stage — so a second pick
// from the same menu works. The same pick arriving twice is deduped
// per-action (inFlight); the session is never held busy during a
// delivery.
// Requires SUPUN_API_KEY in the runtime environment (GitHub secret).
import { Button } from '@dnuzi/baileys';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { downloadWithRetry, formatBytes, MAX_BYTES, sanitizeFileName } from './dl.js';
import { unlink } from 'node:fs/promises';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { smartTruncateTitle, fullTitleDescription } from '../lib/native-list-titles.js';
const API_BASE = process.env.SUPUN_API_BASE || 'https://supunofc.site/api/ginisisila/movie';
const API_KEY = process.env.SUPUN_API_KEY || '';
const TTL = 15 * 60 * 1000;
const PAGE_SIZE = 10;
const MAX_RELATED = 9;
const sessions = new Map();
// Per-action in-flight picks: keyed `${sessionId}:${stage}:${index}`
// so only the SAME pick is deduped — a different pick from the same
// menu proceeds immediately.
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
  if (prev?.relatedById && !merged.relatedById) merged.relatedById = prev.relatedById;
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
  // sub-path (…/ginisisila/movie) and hits the site homepage (HTTP 200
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

export function parseSearch(body) {
  const r = body?.result;
  const list = Array.isArray(r?.results) ? r.results : Array.isArray(r) ? r : [];
  const items = list.slice(0, PAGE_SIZE).map((item, i) => ({
    id: clean(item?.id, 30) || String(i + 1),
    title: clean(item?.title, 150) || 'Ginisisila cartoon ' + (i + 1),
    url: safeHttps(item?.url),
    thumbnail: safeHttps(item?.thumbnail),
    channel: clean(item?.channel, 40),
    channelUrl: safeHttps(item?.channelUrl),
    postedBy: clean(item?.postedBy, 40),
    views: clean(item?.views, 20)
  }));
  const page = Number(r?.page) || 1;
  const totalPages = Number(r?.totalPages) || page;
  const total = Number(r?.count) || items.length;
  return { items, page, totalPages, total, hasMore: page < totalPages };
}

export function parseInfo(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const related = Array.isArray(r.related) ? r.related.slice(0, MAX_RELATED).map((item, i) => ({
    id: clean(item?.id, 30) || String(i + 1),
    title: clean(item?.title, 150) || 'Related episode ' + (i + 1),
    url: safeHttps(item?.url),
    thumbnail: safeHttps(item?.thumbnail)
  })).filter(x => x.url) : [];
  return {
    id: clean(r.id, 30),
    title: clean(r.title, 150) || 'Ginisisila cartoon',
    url: safeHttps(r.url),
    poster: safeHttps(r.poster),
    views: clean(r.views, 30),
    channel: clean(r.channel, 40),
    channelUrl: safeHttps(r.channelUrl),
    category: clean(r.category, 80),
    postedInfo: clean(r.postedInfo, 120),
    description: clean(r.description, 400),
    embedUrl: safeHttps(r.embedUrl),
    relatedCount: Number(r.relatedCount) || related.length,
    related
  };
}

export function parseDownloads(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return [];
  const list = Array.isArray(r.downloads) ? r.downloads : [];
  return list.map((d, i) => ({
    index: i,
    server: clean(d?.server, 40) || 'Server ' + (i + 1),
    embedPageUrl: safeHttps(d?.embedPageUrl),
    hostUrl: safeHttp(d?.hostUrl),
    type: clean(d?.type, 20),
    host: clean(d?.host, 60),
    code: clean(d?.code, 40),
    title: clean(d?.title, 150),
    posterUrl: safeHttps(d?.posterUrl),
    embedFrameUrl: safeHttp(d?.embedFrameUrl),
    directUrl: safeHttp(d?.directUrl),
    whatsappSupported: d?.whatsappSupported === true,
    captchaRequired: d?.captchaRequired === true,
    note: clean(d?.note, 200)
  }));
}

export function parseDirect(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  return {
    host: clean(r.host, 60),
    code: clean(r.code, 40),
    title: clean(r.title, 150),
    posterUrl: safeHttps(r.posterUrl),
    hostUrl: safeHttp(r.hostUrl),
    embedFrameUrl: safeHttp(r.embedFrameUrl),
    directUrl: safeHttp(r.directUrl),
    whatsappSupported: r?.whatsappSupported === true,
    captchaRequired: r?.captchaRequired === true,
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
// ('results' | 'related' | 'nav' | 'download'), so a later number reply
// quoting it is routed to the right stage. Keeps the last 20.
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
function nativeRows(session, rows, navRows, buttonText = 'Choose Episode', sectionLabel = 'RESULTS') {
  const sections = [];
  for (let start = 0; start < rows.length; start += 10) {
    const chunk = rows.slice(start, start + 10);
    sections.push({
      title: sectionLabel + ' ' + (start + 1) + '-' + (start + chunk.length),
      rows: chunk.map((row, i) => ({
        // Row ids are self-describing so a tap on an older menu still resolves.
        id: 'gn:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
        rowId: 'gn:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
        // One shared rule (lib/native-list-titles.js): the title is
        // shortened at a word boundary, the FULL title rides in the
        // description — so the whole episode name is always visible.
        title: smartTruncateTitle(row.title),
        description: clean(row.description || '', 72)
      }))
    });
  }
  if (navRows.length) {
    sections.push({
      title: 'PAGES',
      rows: navRows.map(row => ({
        id: 'gn:' + session.id + ':' + row.id,
        rowId: 'gn:' + session.id + ':' + row.id,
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
    // numbered text list; the row title is the episode title alone.
    title: item.title,
    description: fullTitleDescription(item.title,
      [item.channel || '', item.views ? item.views + ' views' : ''].filter(Boolean).join(' · ') || 'Cartoon episode')
  }));
}

function buildNavRows(page, hasMore) {
  const rows = [];
  if (page > 1) rows.push({ id: 'prev', title: '← Prev Page', description: 'Back to page ' + (page - 1) });
  if (hasMore) rows.push({ id: 'next', title: 'Next Page →', description: 'Go to page ' + (page + 1) });
  return rows;
}

function listText(items, page, total, query) {
  const lines = ['🎬 *GINISISILA CARTOONS — `' + query + '`*', '', '*Page ' + page + '* · *Total ' + total + '*', ''];
  items.forEach((item, i) => {
    const meta = [item.channel || '', item.views ? item.views + ' views' : ''].filter(Boolean).join(' · ');
    lines.push((i + 1) + '. `' + clean(item.title, 90) + '`' + (meta ? ' — ' + meta : ''));
  });
  lines.push(
    '',
    'Tap an episode in the menu, or reply with the episode number — pick as many as you like.',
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
    .setBody('🎬 *Ginisisila — Pages*\n\nTap to turn the page.\n\n' + BRAND_LINE)
    .setFooter('');
  if (session.page > 1) btn.reply('← Prev Page', 'gn:' + session.id + ':prev');
  btn.reply('Next Page →', 'gn:' + session.id + ':next');
  const sent = await btn.send(c.jid, { quoted: c.m });
  trackPromptId(c, sent?.key?.id, 'nav');
  return sent;
}

function detailsCaption(info) {
  const lines = ['🎬 *' + clean(info.title, 140) + '*'];
  const meta = [];
  if (info.channel) meta.push('📺 *Channel:* `' + info.channel + '`');
  if (info.views) meta.push('👁 *Views:* `' + info.views + '`');
  if (info.category) meta.push('🗂 *Category:* `' + info.category + '`');
  if (info.postedInfo) meta.push('📅 *Posted:* `' + info.postedInfo + '`');
  if (meta.length) lines.push(meta.join('\n'));
  if (info.description) lines.push('', '_' + info.description + '_');
  lines.push('');
  if (info.related.length) {
    lines.push('*Related episodes — reply with a number, or tap one in the menu below:*');
    info.related.forEach((r, i) => lines.push((i + 1) + '. `' + clean(r.title, 90) + '`'));
    lines.push('');
  }
  lines.push('Tap ⬇️ Download below for the download link.');
  lines.push('', BRAND_LINE);
  return lines.join('\n');
}

// Related-episodes native menu: rows carry the episode id, so a tap on
// an older related menu still resolves to the right episode.
async function sendRelatedMenu(c, session, info) {
  if (!info.related.length) return null;
  const rows = info.related.map((r) => ({
    id: 'rel:' + r.id,
    title: r.title,
    // Full title in the description — the row title is smart-truncated.
    description: fullTitleDescription(r.title, '')
  }));
  const textLines = ['🎬 *RELATED EPISODES*', ''];
  info.related.forEach((r, i) => textLines.push((i + 1) + '. `' + clean(r.title, 90) + '`'));
  textLines.push('', 'Tap an episode, or reply with its number.', '', BRAND_LINE);
  const payload = {
    text: textLines.join('\n'),
    footer: '',
    nativeFlow: nativeRows(session, rows, [], 'Choose Episode', 'RELATED')
  };
  const sent = await c.sock.sendMessage(c.jid, payload, { quoted: c.m });
  trackPromptId(c, sent?.key?.id, 'related');
  return sent;
}

// Download button — one quick reply carrying the episode id.
async function sendDownloadButton(c, session, episodeId, title) {
  const btn = new Button(c.sock)
    .setBody('⬇️ *Download — ' + clean(title, 60) + '*\n\nTap to get the download link.\n\n' + BRAND_LINE)
    .setFooter('');
  btn.reply('⬇️ Download Episode', 'gn:' + session.id + ':dl:' + episodeId);
  const sent = await btn.send(c.jid, { quoted: c.m });
  trackPromptId(c, sent?.key?.id, 'download');
  return sent;
}

async function fetchResults(query, page) {
  const body = await api('/search', { q: query, page });
  const { items, totalPages, total, hasMore } = parseSearch(body);
  return { items, total, hasMore, totalPages };
}

async function showResults(c, query, page) {
  const { items, total, hasMore } = await fetchResults(query, page);
  if (!items.length) {
    await say(c, '😕 No cartoons found for `' + clean(query, 80) + '`' + (page > 1 ? ' on page ' + page : '') + '.');
    return null;
  }
  // Keep the session id across pages — the menu rows carry it, so a
  // re-minted id would orphan every tap on the new menu (the old
  // second-tap bug).
  const prev = get(sessions, keyOf(c));
  save(sessions, keyOf(c), { id: prev?.id, mode: 'results', items, query, page, hasMore, total });
  const session = get(sessions, keyOf(c));
  await sendNative(c, listText(items, page, total, query), session, buildResultRows(items), buildNavRows(page, hasMore), 'Select Episode');
  await sendNavButtons(c, session);
  return session;
}

async function showDetails(c, session, item) {
  await react(c, '⏳');
  const body = await api('/info', { url: item.url });
  const info = parseInfo(body);
  if (!info) {
    await say(c, '❌ The API did not return the episode details.');
    return null;
  }
  // Accumulate related episodes by id so a tap on an older related
  // menu still resolves (the related list is replaced on every info
  // card, but the ids stay stable).
  const prev = get(sessions, keyOf(c));
  const relatedById = new Map(prev?.relatedById || []);
  relatedById.set(info.id || item.id, { id: info.id || item.id, title: info.title, url: info.url || item.url });
  for (const r of info.related) relatedById.set(r.id, { id: r.id, title: r.title, url: r.url });
  save(sessions, keyOf(c), {
    id: session.id, mode: 'details', items: session.items, query: session.query,
    page: session.page, hasMore: session.hasMore, total: session.total,
    currentItem: item, info, related: info.related, relatedById
  });
  const current = get(sessions, keyOf(c));
  const caption = detailsCaption(info);
  let imageSent = false;
  if (info.poster) {
    try {
      const sent = await c.sock.sendMessage(c.jid, { image: { url: info.poster }, caption }, { quoted: c.m });
      trackPromptId(c, sent?.key?.id, 'related');
      imageSent = true;
    } catch (error) {
      console.error('[GINI] Poster:', error?.message || error);
    }
  }
  if (!imageSent) {
    await say(c, caption);
  }
  await sendRelatedMenu(c, current, info);
  await sendDownloadButton(c, current, info.id || item.id, info.title);
  await react(c, '✅');
  return current;
}

// Download tap: calls /download (fresh), then /direct as the second
// step, and sends the server name + the watch/embed link as text —
// never a fake download. The host gives no direct video file (CAPTCHA
// / Proof-of-Work; the host page is a JS SPA with no .mp4/.m3u8 in its
// shell). If a directUrl ever appears, it is pre-flighted and sent as
// a file under the 2 GB cap instead — the probe is the real test, not
// the API's whatsappSupported flag (which has never been seen true
// live, so gating on it would discard a working link).
async function deliverDownload(c, session, episodeId) {
  const episode = session.relatedById?.get(episodeId)
    || (session.items || []).find(i => i.id === episodeId)
    || session.currentItem;
  if (!episode?.url) {
    await say(c, '❌ Could not find that episode.');
    return true;
  }
  const actionKey = session.id + ':dl:' + episodeId;
  if (inFlight.has(actionKey)) return true;
  inFlight.add(actionKey);
  try {
    await react(c, '⏳');
    const dlBody = await api('/download', { url: episode.url });
    const downloads = parseDownloads(dlBody);
    // Second step: /direct for the freshest server/link. A failure
    // here must not lose the /download result — it is only a refresh.
    let direct = null;
    try {
      direct = parseDirect(await api('/direct', { url: episode.url }));
    } catch (error) {
      console.warn('[GINI] Direct refresh failed; using /download result:', clean(error?.message || error, 120));
    }
    const directUrl = direct?.directUrl || downloads.find(d => d.directUrl)?.directUrl || '';
    if (directUrl) {
      // Any real directUrl is worth a pre-flight, even when the API
      // does not flag it whatsappSupported — a working Range probe is
      // the real test, and the flag has never been seen true live.
      // pre-flight the file, then stream it under the 2 GB cap.
      let ok = false;
      try {
        const probe = await fetch(directUrl, {
          method: 'GET',
          headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', range: 'bytes=0-1023' },
          redirect: 'follow',
          signal: AbortSignal.timeout(20000)
        });
        ok = probe.ok || probe.status === 206;
        await probe.arrayBuffer().catch(() => {});
      } catch { ok = false; }
      if (ok) {
        let dlFile = null;
        try {
          let allowPrivate = false;
          try {
            const u = new URL(directUrl);
            allowPrivate = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
          } catch {}
          dlFile = await downloadWithRetry(directUrl, { allowPrivate });
        } catch (e) {
          if (e?.message === 'LIMIT_OVER' || e?.declared) {
            await say(c, limitOverloadText(sanitizeFileName(episode.title + '.mp4', episode.title), Number(e.declared) || 0, directUrl));
            return true;
          }
          throw e;
        }
        try {
          const caption = '🎬 *' + clean(episode.title, 140) + '*\n\n' + BRAND_LINE;
          await c.sock.sendMessage(c.jid, {
            document: { url: dlFile.path }, mimetype: 'video/mp4',
            fileName: sanitizeFileName(episode.title + '.mp4', episode.title), caption
          }, { quoted: c.m });
          await react(c, '✅');
        } finally {
          if (dlFile?.path) await unlink(dlFile.path).catch(() => {});
        }
        return true;
      }
    }
    const first = downloads[0] || null;
    const server = first?.server || direct?.host || '—';
    const link = first?.embedPageUrl || direct?.embedFrameUrl || direct?.hostUrl
      || first?.hostUrl || session.info?.embedUrl || episode.url;
    const note = first?.note || direct?.note || '';
    const captcha = first?.captchaRequired || direct?.captchaRequired;
    const lines = [
      '⬇️ *Download — ' + clean(episode.title, 140) + '*',
      '',
      '🖥 *Server:* `' + clean(server, 60) + '`',
      '🔗 ' + link,
      ''
    ];
    if (note) lines.push('_' + note + '_', '');
    if (captcha) {
      lines.push('_The video host asks for a CAPTCHA in the browser, so the file cannot be fetched directly — open the link to watch._', '');
    }
    lines.push(BRAND_LINE);
    await say(c, lines.join('\n'));
    return true;
  } catch (error) {
    console.error('[GINI] Download:', error?.message || error);
    await say(c, '❌ *Ginisisila Failed*\n' + clean(error?.message || 'Unknown error', 220));
    return true;
  } finally {
    inFlight.delete(actionKey);
  }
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

export default {
  name: 'ginisisila',
  aliases: ['gini'],
  desc: 'Search Ginisisila cartoons and download Sinhala-dubbed episodes',
  category: 'movie',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const raw = clean(c.text, 140);
    if (!raw) {
      await say(c, '🎬 *Ginisisila Cartoons*\n\nUsage: `.ginisisila <cartoon name>`\nExample: `.ginisisila Ben 10`\n\n' + BRAND_LINE);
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
      await say(c, '🎬 *Ginisisila Cartoons*\n\nUsage: `.ginisisila <cartoon name>`\nExample: `.ginisisila Ben 10`\n\n' + BRAND_LINE);
      return;
    }
    try {
      await react(c, '🔎');
      await showResults(c, query, page);
    } catch (error) {
      console.error('[GINI] Search:', error?.message || error);
      await say(c, '❌ *Ginisisila Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  },

  async onMessage(c) {
    const key = keyOf(c);
    const session = get(sessions, key);
    if (!session) return false;
    const value = String(c.text || '').trim();
    const context = getContextInfo(c.m?.message);

    // Button taps carry their own routing id (gn:<id>:...) — do not
    // reject a tap on an older menu. Only plain-text replies are pinned,
    // and only to a message THIS plugin sent (any stage it belongs to).
    if (!/^gn:\d+:/.test(value) && context.stanzaId && session.promptStages && !session.promptStages.has(context.stanzaId)) {
      return false;
    }
    // The stage a plain-text reply belongs to: the message it quotes,
    // else the session's current mode. A bare number after an info card
    // picks a related episode (that is the numbered list on screen).
    let replyStage = (context.stanzaId && session.promptStages?.get(context.stanzaId)) || session.mode;
    if (replyStage === 'details') replyStage = 'related';

    // Pagination taps (gn:<id>:next / gn:<id>:prev) and text replies.
    const pageMatch = value.match(/^gn:(\d+):(next|prev)$/);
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
        console.error('[GINI] Page:', error?.message || error);
        await say(c, '❌ *Ginisisila Failed*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      }
    }

    // Episode pick: native row tap (gn:<id>:result:N) or number reply
    // in the results stage.
    const resultMatch = value.match(/^gn:(\d+):result:(\d{1,2})$/);
    if (resultMatch || (replyStage === 'results' && /^\d{1,2}$/.test(value))) {
      if (resultMatch && Number(resultMatch[1]) !== session.id) return false;
      const index = Number(resultMatch ? resultMatch[2] : value) - 1;
      const item = session.items?.[index];
      if (!item) {
        await say(c, '❌ Invalid episode selection.');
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
        console.error('[GINI] Details:', error?.message || error);
        await say(c, '❌ *Ginisisila Failed*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      } finally {
        inFlight.delete(actionKey);
      }
    }

    // Related pick: native row tap (gn:<id>:rel:<episodeId>) or number
    // reply in the related stage (quoting the info image or the related
    // menu — both carry the related list).
    const relatedMatch = value.match(/^gn:(\d+):rel:([A-Za-z0-9_-]+)$/);
    if (relatedMatch || (replyStage === 'related' && /^\d{1,2}$/.test(value))) {
      if (relatedMatch && Number(relatedMatch[1]) !== session.id) return false;
      let episode = null;
      if (relatedMatch) {
        episode = session.relatedById?.get(relatedMatch[2]) || null;
      } else {
        const index = Number(value) - 1;
        const rel = session.related?.[index];
        if (rel) episode = session.relatedById?.get(rel.id) || rel;
      }
      if (!episode?.url) {
        await say(c, '❌ Invalid episode selection.');
        return true;
      }
      const actionKey = session.id + ':rel:' + episode.id;
      if (inFlight.has(actionKey)) return true;
      inFlight.add(actionKey);
      try {
        await showDetails(c, session, episode);
        return true;
      } catch (error) {
        console.error('[GINI] Related:', error?.message || error);
        await say(c, '❌ *Ginisisila Failed*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      } finally {
        inFlight.delete(actionKey);
      }
    }

    // Download tap: quick-reply button (gn:<id>:dl:<episodeId>).
    const dlMatch = value.match(/^gn:(\d+):dl:([A-Za-z0-9_-]+)$/);
    if (dlMatch) {
      if (Number(dlMatch[1]) !== session.id) return false;
      return deliverDownload(c, session, dlMatch[2]);
    }

    // A tap this plugin does not recognise is a routing defect, not a
    // silent drop — log it so the live logs name the cause.
    if (value) console.warn('[GINI] Unhandled tap/reply:', clean(value, 80));
    return false;
  }
};
