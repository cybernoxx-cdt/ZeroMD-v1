// Zero MD — Jilhub search + direct stream delivery (no quality menu).
// API response parser follows the user's supplied SASA DEV JSON contract.
// Requires SASA_DEV_API_KEY in the runtime environment.
import { Button } from '@dnuzi/baileys';
import { getPluginSessionKey } from '../lib/plugin-session.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = 'https://sasa-dev-api.xyz';
const API_KEY = process.env.SASA_DEV_API_KEY || '';
const TTL = 15 * 60 * 1000;
const MAX_MEDIA_BYTES = 180 * 1024 * 1024;
const sessions = new Map();
// Per-action in-flight downloads (multi-selection): keyed `${flowId}:${action}`
// so only the SAME download is deduped — downloads never hold the session
// busy flag, and other taps on the same menu keep working in parallel.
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

function save(map, key, value) {
  // Keep the current menu's id on stage transitions — minting a new id on
  // every save was the second-tap bug (menu rows carry the old id).
  // A new id is generated only when no id is passed (new search).
  const id = Number.isInteger(value?.id) ? value.id : ++sequence;
  map.set(key, { ...value, id, at: Date.now() });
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

// Bottom branding for this plugin only (Wala Downloader) — the brand line
// appears exactly ONCE per message, as the last line of the body/caption.
// Footers carry no brand text (the name was showing twice).
const BRAND_LINE = '> *🍌 𝗪𝗮𝗹𝗮 𝗗𝗼𝘄𝗻𝗹𝗼𝗮𝗱𝗲𝗿 💦*';

async function api(endpoint, params) {
  if (!API_KEY) throw new Error('The SASA_DEV_API_KEY runtime secret is not configured.');
  const url = new URL(endpoint, API_BASE);
  url.searchParams.set('apikey', API_KEY);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'GOD-VOIP-MD/1.0' },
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

// Multi-section native list (pupil.js pattern): result rows chunked into
// sections of 10 so ALL results on the page are reachable; pagination rows
// live in their own PAGES section.
function nativeRows(session, rows, navRows, buttonText = 'Choose Option') {
  const sections = [];
  for (let start = 0; start < rows.length; start += 10) {
    const chunk = rows.slice(start, start + 10);
    sections.push({
      title: 'RESULTS ' + (start + 1) + '-' + (start + chunk.length),
      rows: chunk.map((row, i) => ({
        // Row ids are self-describing so a tap on an older menu still resolves.
        id: 'jil:' + session.id + ':' + (row.id || (start + i + 1)),
        rowId: 'jil:' + session.id + ':' + (row.id || (start + i + 1)),
        title: clean(row.title, 24),
        description: clean(row.description || '', 72)
      }))
    });
  }
  if (navRows.length) {
    sections.push({
      title: 'PAGES',
      rows: navRows.map(row => ({
        id: 'jil:' + session.id + ':' + row.id,
        rowId: 'jil:' + session.id + ':' + row.id,
        title: clean(row.title, 24),
        description: clean(row.description || '', 72)
      }))
    });
  }
  return [{ text: buttonText, sections }];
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
  return sent;
}

// All Videos lives OUTSIDE the native menu — a separate quick-reply button
// message directly below it. One tap downloads every video on this page.
async function sendAllVideosButton(c, session) {
  const btn = new Button(c.sock)
    .setBody('📥 *Download all videos on this page*\n\n' + BRAND_LINE)
    .setFooter('')
    .reply('📥 All Videos', 'jil:' + session.id + ':all');
  return btn.send(c.jid, { quoted: c.m });
}

// Row title is short; the description carries the FULL title + duration so
// the title stays readable in the native list.
function buildResultRows(results) {
  return results.map((item, i) => ({
    id: 'result:' + (i + 1),
    title: (i + 1) + '. ' + item.title,
    description: clean(item.title + (item.duration ? ' · ' + item.duration : ''), 72)
  }));
}

function buildNavRows(page, hasMore) {
  const rows = [];
  if (page > 1) rows.push({ id: 'prev', title: '← Prev Page', description: 'Back to page ' + (page - 1) });
  if (hasMore) rows.push({ id: 'next', title: 'Next Page →', description: 'Go to page ' + (page + 1) });
  return rows;
}

function searchText(query, page, total) {
  return '🔎 *JILHUB SEARCH*\n\n`' + query + '`\n\n*Page ' + page + '* · *Total ' + total + '*\n\nSelect a video — it downloads directly, no quality menu.\n⏳ Expires in 15 minutes\n\n' + BRAND_LINE;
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

function parseSearch(body) {
  // Nested: body.result.results[]
  const block = body?.result && typeof body.result === 'object' ? body.result : {};
  const list = Array.isArray(block.results) ? block.results : [];
  return list.slice(0, 24).map((item, i) => ({
    title: clean(item?.title, 150) || 'Jilhub result ' + (i + 1),
    url: safeHttps(item?.url),
    thumb: safeHttps(item?.thumb),
    duration: clean(item?.duration, 20),
    meta: clean(item?.duration ? item.duration + ' · select' : 'Select this result', 72)
  }));
}

function parseDownload(body) {
  const result = body?.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const download = safeHttps(result.download);
  if (!download) return null;
  return {
    title: clean(result.title, 150) || 'Jilhub video',
    image: safeHttps(result.image),
    duration: clean(result.duration, 20),
    quality: clean(result.quality, 20) || 'best',
    url: download,
    note: clean(result.note, 200)
  };
}

function safeJilPage(value) {
  // The search API returns page URLs in more than one form, and the narrow
  // jilhub.org-only check rejected every result — the All Videos batch then
  // silently skipped all of them and reported "could not download any
  // video". Any valid https URL is accepted; the dl API resolves the
  // actual stream from it.
  return safeHttps(value);
}

// Resolve a video page URL to a download link via the dl API.
// NOTE: do NOT pass `raw: 1` here. On the SASA DEV API `raw=1` means
// "redirect to the raw media file", so the API answers with an HTTP
// redirect instead of JSON — and this helper expects JSON. The fetch
// follows the redirect to a media host the bot server cannot reach, so
// every dl call threw "fetch failed" (run #910: All Videos failed for
// every video on the page). Without `raw` the API returns the JSON
// { result: { download, title, image, duration, quality } } that
// parseDownload reads, and downloadMedia() fetches the file itself —
// the same shape the working ph/xv download endpoints use.
async function resolveDownload(page) {
  try {
    const body = await api('/api/media/jilhub/dl', { url: page });
    return parseDownload(body);
  } catch (error) {
    // Log the exact request (key redacted) so a live failure shows what
    // was actually fetched. Never log the API key.
    console.error('[JILHUB] dl failed:', 'GET /api/media/jilhub/dl?apikey=[redacted]&url=' +
      encodeURIComponent(page), '|', error?.message || error);
    throw error;
  }
}

async function downloadMedia(url) {
  const safe = safeHttps(url);
  if (!safe) throw new Error('The download URL is not a valid HTTPS link.');
  const response = await fetch(safe, {
    headers: {
      accept: 'video/mp4, application/octet-stream, */*',
      'user-agent': 'GOD-VOIP-MD/1.0',
      referer: 'https://jilhub.org/'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000)
  });
  if (!response.ok) throw new Error('Media server HTTP ' + response.status);
  const finalUrl = new URL(response.url || safe);
  if (finalUrl.protocol !== 'https:') throw new Error('Unsafe media redirect rejected.');
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('text/html') || type.includes('application/json')) {
    throw new Error('The stream URL returned a webpage/API response instead of a video file.');
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_MEDIA_BYTES) {
    throw new Error('The file exceeds the 180 MB limit.');
  }
  if (!response.body) throw new Error('The media response body is empty.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const part = Buffer.from(chunk);
    total += part.length;
    if (total > MAX_MEDIA_BYTES) throw new Error('The file exceeds the 180 MB limit.');
    chunks.push(part);
  }
  if (!total) throw new Error('The downloaded media file is empty.');
  const buffer = Buffer.concat(chunks, total);
  const isMp4 = buffer.length >= 8 && buffer.toString('ascii', 4, 8) === 'ftyp';
  if (!isMp4 && !type.includes('video/')) {
    throw new Error('The server did not return valid video media.');
  }
  return { buffer, size: total };
}

async function deliver(c, session, dl, opts = {}) {
  const file = await downloadMedia(dl.url);
  const safeName = clean(dl.title || session.title, 90).replace(/[\\/:*?"<>|]/g, '_') || 'jilhub-video';
  const caption = '🎬 *' + clean(dl.title || session.title, 140) + '*\n🎥 *Quality:* ' +
    (dl.quality || 'best') + (dl.duration ? '\n⏱ *Duration:* ' + dl.duration : '') +
    '\n💾 *Size:* ' + (file.size / 1048576).toFixed(1) + ' MB\n' + BRAND_LINE;
  // Default: send as playable video. If you want document-only, change to document.
  await c.sock.sendMessage(c.jid, {
    video: file.buffer,
    mimetype: 'video/mp4',
    fileName: safeName + '.mp4',
    caption
  }, { quoted: c.m });
  // Single download reacts ✅ itself; the All Videos batch passes
  // { react: false } and reacts once when the whole batch finishes.
  if (opts.react !== false) await react(c, '✅');
}

export default {
  name: 'jilhub',
  aliases: ['jil', 'jilsearch', 'jh'],
  desc: 'Jilhub search with native result menu and direct stream delivery',
  category: 'adult18',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const key = keyOf(c);
    // Support: .jilhub query   or   .jilhub query | page
    const raw = clean(c.text, 140);
    if (!raw) {
      return say(c, '🔎 *JILHUB SEARCH*\n\nUsage:\n`' +
        c.prefix + 'jilhub <query>`\n`' +
        c.prefix + 'jilhub <query> | <page>`\n\nDefault page is 1.\n\n' + BRAND_LINE);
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
      return say(c, '🔎 *JILHUB SEARCH*\n\nUsage:\n`' + c.prefix + 'jilhub <query>`\n`' + c.prefix + 'jilhub <query> | <page>`\n\nDefault page is 1.\n\n' + BRAND_LINE);
    }

    try {
      await react(c, '🔎');
      const body = await api('/api/media/jilhub/search', { q: query, page });
      const results = parseSearch(body);
      if (!results.length) return say(c, '😕 No search results found on page ' + page + '.');

      const block = body?.result || {};
      const hasMore = !!block.hasMore;
      const total = Number(block.total) || results.length;

      save(sessions, key, { mode: 'results', results, query, page, hasMore, total });
      const session = get(sessions, key);

      await sendNative(c, searchText(query, page, total), session, buildResultRows(results), buildNavRows(page, hasMore), 'Select Video');
      await sendAllVideosButton(c, session);
    } catch (error) {
      console.error('[JILHUB] Search:', error?.message || error);
      await say(c, '❌ *Jilhub Search Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  },

  async onMessage(c) {
    const key = keyOf(c);
    const session = get(sessions, key);
    if (!session) return false;
    const value = String(c.text || '').trim();
    const context = getContextInfo(c.m?.message);

    // Button taps carry their own routing id (jil:<id>:result:) — do not
    // reject a tap on an older menu. Only plain-text replies are pinned
    // to the latest prompt.
    if (!/^jil:\d+:/.test(value) && context.stanzaId && session.promptId && context.stanzaId !== session.promptId) {
      return false;
    }

    if (session.mode === 'await_url') {
      const page = safeJilPage(value);
      if (!page) {
        if (/^https?:\/\//i.test(value)) {
          await say(c, '❌ Give a valid video page URL only.');
          return true;
        }
        return false;
      }
      session.sourceUrl = page;
      session.mode = 'resolving';
      session.at = Date.now();
      try {
        const dl = await resolveDownload(page);
        if (!dl) return say(c, '❌ The API did not return a download/stream link.');
        await deliver(c, session, dl);
        return true;
      } catch (error) {
        console.error('[JILHUB] Resolve:', error?.message || error);
        await say(c, '❌ Download resolve failed: ' + clean(error?.message || 'Unknown error', 220));
        return true;
      }
    }

    // Pagination taps (jil:<id>:next / jil:<id>:prev) — re-run the search
    // for the next/previous page with the same query.
    const pageMatch = value.match(/^jil:(\d+):(next|prev)$/);
    if (pageMatch) {
      if (Number(pageMatch[1]) !== session.id) return false;
      if (session.busy) return true;
      sessions.set(key, { ...session, busy: true, at: Date.now() });
      try {
        const nextPage = Math.max(1, (session.page || 1) + (pageMatch[2] === 'next' ? 1 : -1));
        const body = await api('/api/media/jilhub/search', { q: session.query, page: nextPage });
        const results = parseSearch(body);
        if (!results.length) {
          await say(c, '😕 No search results found on page ' + nextPage + '.');
          return true;
        }
        const block = body?.result || {};
        const hasMore = !!block.hasMore;
        const total = Number(block.total) || results.length;
        save(sessions, key, { id: session.id, mode: 'results', results, query: session.query, page: nextPage, hasMore, total });
        const current = get(sessions, key);
        await sendNative(c, searchText(session.query, nextPage, total), current, buildResultRows(results), buildNavRows(nextPage, hasMore), 'Select Video');
        await sendAllVideosButton(c, current);
        return true;
      } catch (error) {
        console.error('[JILHUB] Page:', error?.stack || error);
        await say(c, '❌ *Jilhub Error*\n' + clean(error?.message || 'Unknown error', 220));
        return true;
      } finally {
        const current = get(sessions, key);
        if (current?.busy) sessions.set(key, { ...current, busy: false, at: Date.now() });
      }
    }

    // All Videos tap (jil:<id>:all) — download every video on the
    // current page, one by one, in order. A failed video is skipped and
    // the batch continues; ✅ reacts once when the whole batch finishes.
    const allMatch = value.match(/^jil:(\d+):all$/);
    if (allMatch) {
      if (Number(allMatch[1]) !== session.id) return false;
      const actionKey = session.id + ':all';
      if (inFlight.has(actionKey)) return true;
      inFlight.add(actionKey);
      try {
        // Instant feedback — the batch can take minutes, so react first.
        await react(c, '⏳');
        const results = session.results || [];
        if (!results.length) {
          await say(c, '😕 No videos on this page.');
          return true;
        }
        let sent = 0;
        let dlFailed = 0;
        for (const item of results) {
          try {
            const page = safeJilPage(item.url);
            if (!page) {
              console.error('[JILHUB] All: skip (no page URL):', clean(item?.title, 80));
              continue;
            }
            let dl;
            try {
              dl = await resolveDownload(page);
            } catch (error) {
              // One fresh retry before skipping this video.
              console.error('[JILHUB] All: dl retry:', clean(item?.title, 80), error?.message || error);
              try {
                dl = await resolveDownload(page);
              } catch (retryError) {
                dlFailed++;
                console.error('[JILHUB] All: dl failed:', clean(item?.title, 80), retryError?.message || retryError);
                continue;
              }
            }
            if (!dl) {
              console.error('[JILHUB] All: skip (no download link):', clean(item?.title, 80));
              continue;
            }
            await deliver(c, { ...session, title: item.title }, dl, { react: false });
            sent++;
          } catch (error) {
            console.error('[JILHUB] All:', clean(item?.title, 80), error?.message || error);
          }
        }
        if (sent === 0) {
          // Name the cause: if the dl API itself failed for every video,
          // say so — the download service did not respond.
          if (dlFailed > 0) {
            await say(c, '❌ *Jilhub Error*\nThe Jilhub download service did not respond. Please try again later.');
          } else {
            await say(c, '❌ *Jilhub Error*\nCould not download any video on this page.');
          }
        } else {
          await react(c, '✅');
        }
        return true;
      } finally {
        inFlight.delete(actionKey);
      }
    }

    const match = value.match(/^jil:(\d+):(?:(result):)?(\d{1,2})$/);
    if (!match && !/^\d{1,2}$/.test(value)) return false;
    if (match && Number(match[1]) !== session.id) return false;

    const kind = match?.[2];
    const index = Number(match ? match[3] : value) - 1;
    // Multi-selection: downloads do NOT hold the session busy flag — only
    // the SAME download action is deduped, so other taps on the same menu
    // keep working while a download runs.
    const actionKey = session.id + ':result:' + (index + 1);
    if (inFlight.has(actionKey)) return true;
    inFlight.add(actionKey);

    try {
      const mode = kind === 'result' ? 'results' : session.mode;

      if (mode === 'results') {
        const item = session.results[index];
        if (!item) {
          await say(c, '❌ Invalid result selection.');
          return true;
        }
        if (!item.url) {
          save(sessions, key, {
            id: session.id,
            mode: 'await_url',
            title: item.title,
            query: session.query,
            results: session.results
          });
          await say(c,
            '⚠️ The search API did not return a URL for this result.\n\n*' +
            clean(item.title, 140) +
            '*\n\nReply with the public video page URL of this video.'
          );
          return true;
        }
        const page = safeJilPage(item.url);
        if (!page) {
          await say(c, '❌ The search result has no valid video page URL.');
          return true;
        }

        // Instant feedback while the download runs.
        await react(c, '⏳');
        const dl = await resolveDownload(page);
        if (!dl) {
          await say(c, '❌ The API did not return a download/stream link.');
          return true;
        }
        // Single stream — no quality menu, deliver immediately
        await deliver(c, { ...session, title: item.title }, dl);
        return true;
      }

      return false;
    } catch (error) {
      console.error('[JILHUB] Selection:', error?.stack || error);
      await say(c, '❌ *Jilhub Error*\n' + clean(error?.message || 'Unknown error', 220));
      return true;
    } finally {
      inFlight.delete(actionKey);
    }
  }
};