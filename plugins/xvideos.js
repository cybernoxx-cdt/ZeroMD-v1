// Zero MD — XVideos search + carousel results + quality buttons.
// API response parser follows the user's supplied SASA DEV JSON contract.
// Requires SASA_DEV_API_KEY in the runtime environment.
import { Button } from '@dnuzi/baileys';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCarousel, carouselCard, verifyImageUrl } from '../lib/carousel.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
// Quick-reply buttons cap — matches the proven .mode buttons (4 quick
// replies render). More options than this fall back to the native list.
const MAX_QUICK_REPLY_BUTTONS = 4;

// Bottom branding for this plugin (owner's word, 2026-12-16): the brand
// appears exactly ONCE per message, as the last line of the body/caption.
// Footers are left empty — the brand was showing twice (body + footer).
const BRAND_LINE = '> *🍌 𝗪𝗮𝗹𝗮 𝗗𝗼𝘄𝗻𝗹𝗼𝗮𝗱𝗲𝗿 💦*';

const API_BASE = 'https://sasa-dev-api.xyz';
const API_KEY = process.env.SASA_DEV_API_KEY || '';
const TTL = 15 * 60 * 1000;
const MAX_MEDIA_BYTES = 180 * 1024 * 1024;
const sessions = new Map();
let sequence = 0;

// MULTI-SELECTION: downloads must NOT hold the session busy flag — a
// download is tracked per action here, so only the SAME download is
// deduped while every other tap on the menu still works in parallel.
const inFlightDownloads = new Set(); // `${flowId}:fmt:${n}` currently downloading

// Download endpoint, re-called at delivery time for a FRESH link — the
// stored CDN link may have expired between the quality card and the tap.
const DOWNLOAD_ENDPOINT = '/api/media/xv/download';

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

async function api(endpoint, params) {
  if (!API_KEY) throw new Error('The SASA_DEV_API_KEY runtime secret is not configured.');
  const url = new URL(endpoint, API_BASE);
  url.searchParams.set('apikey', API_KEY);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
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

function nativeRows(session, rows, title, buttonText = 'Choose Option') {
  return [{
    text: buttonText,
    sections: [{
      title,
      rows: rows.slice(0, 10).map((row, i) => ({
        // Row ids are self-describing (result:/fmt:) so a tap on an older
        // menu resolves its own item even after the session moved on.
        id: 'xv:' + session.id + ':' + (row.id || (i + 1)),
        rowId: 'xv:' + session.id + ':' + (row.id || (i + 1)),
        title: clean(row.title, 24),
        description: clean(row.description || '', 72)
      }))
    }]
  }];
}

async function sendNative(c, text, session, rows, title, buttonText) {
  const payload = {
    text,
    footer: '', // brand appears once only, in the body
    nativeFlow: nativeRows(session, rows, title, buttonText)
  };
  const sent = await c.sock.sendMessage(c.jid, payload, { quoted: c.m });
  const current = get(sessions, keyOf(c));
  if (current?.id === session.id && sent?.key?.id) {
    sessions.set(keyOf(c), { ...current, promptId: sent.key.id, at: Date.now() });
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

/** Derive a readable title from an XVideos URL slug when API title is empty. */
function titleFromUrl(url) {
  try {
    const path = new URL(url).pathname;
    // /video.xxxxx/slug_here or /video12345/slug
    const parts = path.split('/').filter(Boolean);
    const slug = parts[parts.length - 1] || parts[parts.length - 2] || '';
    return slug
      .replace(/[_+]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'XVideos video';
  } catch {
    return 'XVideos video';
  }
}

/** Pull quality label from CDN path (video_360p.mp4 → 360p). */
function qualityLabel(url, index) {
  try {
    const path = new URL(url).pathname.toLowerCase();
    const m = path.match(/video[_-]?(\d+p)/i) || path.match(/(\d+p)\.mp4/i);
    if (m) return m[1].toUpperCase();
  } catch {}
  return 'MP4 Q' + (index + 1);
}

// Thumbnail may arrive under any of these fields — the SASA DEV search
// API is not consistent about the name. First valid https URL wins.
function pickThumb(item) {
  for (const field of ['thumb', 'thumbnail', 'image', 'poster', 'cover', 'img']) {
    const url = safeHttps(item?.[field]);
    if (url) return url;
  }
  return '';
}

function parseSearch(body) {
  const list = Array.isArray(body?.result) ? body.result : [];
  return list.slice(0, 10).map((item, i) => {
    const url = safeHttps(item?.url);
    const apiTitle = clean(item?.title, 150);
    const title = apiTitle || (url ? titleFromUrl(url) : 'XVideos result ' + (i + 1));
    return {
      title,
      url,
      thumb: pickThumb(item),
      meta: 'Select this result'
    };
  });
}

function parseDownloads(body) {
  const result = body?.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return [];
  const mp4 = Array.isArray(result.mp4) ? result.mp4 : [];
  const options = [];
  mp4.forEach((link, i) => {
    const url = safeHttps(link);
    if (!url) return;
    options.push({
      quality: qualityLabel(url, i).toLowerCase(),
      url,
      source: 'direct',
      label: qualityLabel(url, i)
    });
  });
  // Prefer higher numbers first if detectable
  options.sort((a, b) => {
    const na = parseInt(a.label, 10) || 0;
    const nb = parseInt(b.label, 10) || 0;
    return nb - na;
  });
  return options.slice(0, 6);
}

function safeXvPage(value) {
  const url = safeHttps(value);
  if (!url) return '';
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'xvideos.com' || host === 'www.xvideos.com' || host.endsWith('.xvideos.com')
      ? url
      : '';
  } catch { return ''; }
}

async function downloadMedia(url) {
  const safe = safeHttps(url);
  if (!safe) throw new Error('The download URL is not a valid HTTPS link.');
  const response = await fetch(safe, {
    headers: {
      accept: 'video/mp4, application/octet-stream, */*',
      'user-agent': 'GOD-VOIP-MD/1.0',
      referer: 'https://www.xvideos.com/'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000)
  });
  if (!response.ok) throw new Error('Media server HTTP ' + response.status);
  const finalUrl = new URL(response.url || safe);
  if (finalUrl.protocol !== 'https:') throw new Error('Unsafe media redirect rejected.');
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('text/html') || type.includes('application/json')) {
    throw new Error('The media link expired or was blocked — the server returned a webpage instead of a video file. Try another quality.');
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_MEDIA_BYTES) {
    throw new Error('The file exceeds the 180 MB limit. Pick a lower quality.');
  }
  if (!response.body) throw new Error('The media response body is empty.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const part = Buffer.from(chunk);
    total += part.length;
    if (total > MAX_MEDIA_BYTES) throw new Error('The file exceeds the 180 MB limit. Pick a lower quality.');
    chunks.push(part);
  }
  if (!total) throw new Error('The downloaded media file is empty.');
  const buffer = Buffer.concat(chunks, total);
  const isMp4 = buffer.length >= 8 && buffer.toString('ascii', 4, 8) === 'ftyp';
  if (!isMp4 && !type.includes('video/')) {
    throw new Error('The server did not return valid video media — the download link may have expired. Try another quality.');
  }
  return { buffer, size: total };
}

// --- carousel search -----------------------------------------------------
function formatSearch(query, results) {
  return '🔎 *XVIDEOS SEARCH*\n\n🔎 *Query:* `' + clean(query, 120) + '`\n📦 *Results:* ' + results.length +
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
    const thumb = results[i].thumb;
    if (!thumb || !validThumb(thumb)) continue;
    const meta = results[i].meta && results[i].meta !== 'Select this result' ? results[i].meta : '';
    cards.push(carouselCard({
      image: { url: thumb },
      caption: '🎬 ' + clean(results[i].title, 70) + (meta ? '\n' + clean(meta, 60) : ''),
      buttonText: '▶ Select',
      buttonId: 'xv:' + flowId + ':result:' + (i + 1)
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
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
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
  return sendNative(c, formatSearch(query, results), session, rows, 'SEARCH RESULTS', 'Select Video');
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
    const buildButton = (withImage) => {
      const btn = new Button(c.sock).setBody(caption).setFooter('');
      if (withImage && session.thumb) {
        try { btn.setImage(session.thumb); }
        catch { /* bad thumbnail — send the buttons without an image */ }
      }
      for (const row of rows) {
        btn.reply(clean(row.title, 24), 'xv:' + session.id + ':' + row.id);
      }
      return btn;
    };
    const recordPrompt = (sent) => {
      const current = get(sessions, keyOf(c));
      if (current?.id === session.id && sent?.key?.id) {
        sessions.set(keyOf(c), { ...current, promptId: sent.key.id, at: Date.now() });
      }
    };
    try {
      const sent = await buildButton(true).send(c.jid, { quoted: c.m });
      recordPrompt(sent);
      return sent;
    } catch (error) {
      console.warn('[XV BUTTONS] Quality buttons with image failed; retrying without image:', clean(error?.message || error, 140));
    }
    try {
      const sent = await buildButton(false).send(c.jid, { quoted: c.m });
      recordPrompt(sent);
      return sent;
    } catch (error) {
      console.warn('[XV BUTTONS] Quality buttons failed; falling back to native list:', clean(error?.message || error, 140));
    }
  }
  return sendNative(c, caption, session, rows, 'QUALITY', 'Choose Quality');
}

// Fresh download URL at delivery time: the stored CDN link may have
// expired between the quality card and the tap (signed links). Re-call
// the download API for this video and take the matching quality's fresh
// link; fall back to the stored link when the fresh call fails.
// Never throws.
async function freshDownloadUrl(session, option, optionIndex) {
  if (!session.sourceUrl) return option.url;
  try {
    const body = await api(DOWNLOAD_ENDPOINT, { url: session.sourceUrl });
    const fresh = parseDownloads(body);
    const match = fresh.find(o => o.label === option.label) || fresh[optionIndex];
    if (match?.url) return match.url;
  } catch (error) {
    console.warn('[XV FRESH] Fresh URL failed; using stored link:', clean(error?.message || error, 140));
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
    try {
      const url = await freshDownloadUrl(session, attempt.option, attempt.index);
      const file = await downloadMedia(url);
      const safeName = clean(session.title, 90).replace(/[\\/:*?"<>|]/g, '_') || 'xvideos-video';
      const caption = '🎬 *' + clean(session.title, 140) + '*\n🎥 *Quality:* `' + attempt.option.label +
        '`\n💾 *Size:* `' + (file.size / 1048576).toFixed(1) + ' MB`\n' + BRAND_LINE;
      await c.sock.sendMessage(c.jid, {
        video: file.buffer,
        mimetype: 'video/mp4',
        fileName: safeName + '.mp4',
        caption
      }, { quoted: c.m });
      await react(c, '✅');
      return;
    } catch (error) {
      lastError = error;
      console.warn('[XV DELIVER] Quality failed:', clean(error?.message || error, 140));
    }
  }
  throw lastError || new Error('The download failed.');
}

export default {
  name: 'xv',
  aliases: ['xvideos', 'xvsearch', 'xvid'],
  desc: 'XVideos search with carousel results and quality buttons',
  category: 'adult18',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const key = keyOf(c);
    const query = clean(c.text, 120);
    if (!query) {
      return say(c, '🔎 *XVIDEOS SEARCH*\n\nUsage: ' + c.prefix + 'xv <query>\n\n' + BRAND_LINE);
    }

    try {
      await react(c, '🔎');
      const body = await api('/api/media/xv/search', { q: query });
      const results = parseSearch(body);
      if (!results.length) return say(c, '😕 No results found.');
      save(sessions, key, { mode: 'results', results, query });
      const session = get(sessions, key);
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
          }
          return sent;
        }
      }
      return sendSearchList(c, session, query, results);
    } catch (error) {
      console.error('[XV] Search:', error?.message || error);
      await say(c, '❌ *XVideos Search Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  },

  async onMessage(c) {
    const key = keyOf(c);
    const session = get(sessions, key);
    if (!session) return false;
    const value = String(c.text || '').trim();
    const context = getContextInfo(c.m?.message);

    // Button taps carry their own routing id (xv:<id>:result:/fmt:) — do
    // not reject a tap on an older menu. Only plain-text replies are pinned
    // to the latest prompt.
    if (!/^xv:\d+:/.test(value) && context.stanzaId && session.promptId && context.stanzaId !== session.promptId) {
      return false;
    }

    if (session.mode === 'await_url') {
      const page = safeXvPage(value);
      if (!page) {
        if (/^https?:\/\//i.test(value)) {
          await say(c, '❌ Give an XVideos page URL only.');
          return true;
        }
        return false;
      }
      session.sourceUrl = page;
      session.mode = 'resolving';
      session.at = Date.now();
      try {
        const body = await api('/api/media/xv/download', { url: page });
        const options = parseDownloads(body);
        if (!options.length) {
          return say(c, '❌ The API did not return any mp4 links.');
        }
        const title = clean(body?.result?.title, 150) || session.title || titleFromUrl(page);
        save(sessions, key, {
          id: session.id,
          mode: 'formats',
          title,
          thumb: session.thumb || '',
          sourceUrl: page,
          options,
          results: session.results
        });
        const current = get(sessions, key);
        return sendQualityCard(c, current, current.title, current.options);
      } catch (error) {
        console.error('[XV] Resolve:', error?.message || error);
        await say(c, '❌ Download resolve failed: ' + clean(error?.message || 'Unknown error', 220));
        return true;
      }
    }

    const match = value.match(/^xv:(\d+):(?:(result|fmt):)?(\d{1,2})$/);
    if (!match && !/^\d{1,2}$/.test(value)) return false;
    if (match && Number(match[1]) !== session.id) return false;

    const kind = match?.[2];
    const index = Number(match ? match[3] : value) - 1;
    const mode = kind === 'result' ? 'results' : kind === 'fmt' ? 'formats' : session.mode;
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
        console.error('[XV] Delivery:', error?.stack || error);
        await say(c, '❌ *XVideos Error*\n' + clean(error?.message || 'Unknown error', 220));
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
            query: session.query,
            results: session.results
          });
          await say(c,
            '⚠️ The search API did not return a URL for this result.\n\n*' +
            clean(item.title, 140) +
            '*\n\nReply with the public XVideos page URL of this video.'
          );
          return true;
        }
        const page = safeXvPage(item.url);
        if (!page) {
          await say(c, '❌ The search result has no valid XVideos page URL.');
          return true;
        }
        const body = await api('/api/media/xv/download', { url: page });
        const options = parseDownloads(body);
        if (!options.length) {
          await say(c, '❌ The API did not return download options.');
          return true;
        }
        const title = clean(body?.result?.title, 150) || item.title;
        save(sessions, key, {
          id: session.id,
          mode: 'formats',
          title,
          thumb: item.thumb,
          sourceUrl: page,
          options,
          results: session.results
        });
        const current = get(sessions, key);
        await sendQualityCard(c, current, current.title, current.options);
        return true;
      }

      return false;
    } catch (error) {
      console.error('[XV] Selection:', error?.stack || error);
      await say(c, '❌ *XVideos Error*\n' + clean(error?.message || 'Unknown error', 220));
      return true;
    } finally {
      const current = get(sessions, key);
      if (current?.busy) sessions.set(key, { ...current, busy: false, at: Date.now() });
    }
  }
};
