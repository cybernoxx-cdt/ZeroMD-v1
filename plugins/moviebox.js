// Zero MD — MovieBox movies & series: search carousel, details card,
// TRAILER download only.
//
// `.moviebox <title>` searches the MovieBox catalogue (ShaggyTech
// moviebox API), shows every result in a carousel, then a details card
// with a single `🎬 Trailer` button. Tapping it downloads the trailer
// MP4 and sends it as a playable video.
//
// Honest limit, verified field-by-field against the real Details JSON
// (Avatar, 2026-12-15): the ONLY direct video file link in Details is
// `trailer.url` — a real MP4 (~12.6 MB). There is NO full-movie
// download URL anywhere in Details: `movieResolutions` are numbers
// only (360/480/720/1080, no stream URL), `hasResource: true` carries
// no stream URL, and every other URL is an image or a detail page.
// The full-movie stream lives behind a separate upstream
// `/subject/play` call that could not be tested from here. So this
// plugin offers search + details + trailer only, and the details card
// says so plainly — like `.tdl`'s "Preview only" note. No fake
// full-movie button.
//
// APIs (base https://free.shaggytech.online/api/proxy/v1/moviebox,
// key from SHAGGY_API_KEY / SHAGGYTECH_API_KEY, same secret as .tdl):
//   GET /search?q=<q>&api_key=<key>
//     → { status, success, result: { results: [{ subjectId, title,
//         type, subjectType, detailPath, url, description,
//         releaseDate, year, durationText, genre, genres, imdbRating,
//         cover, country, hasResource }], counts, pager } }
//   GET /details?url=<detailPath>&api_key=<key>
//     → { status, success, result: { subjectId, title, type,
//         detailPath, url, description, releaseDate, year,
//         durationText, genre, genres, imdbRating, cover, country,
//         hasResource, subtitles, trailer: { url, duration, cover },
//         stills, cast, dubs, seasons,
//         movieResolutions: [{ resolution, episodes }],
//         totalEpisodes, source } }
//   GET /trending?page=1&limit=18&api_key=<key>
//     → same result shape as search.
//
// Multi-selection safety (same pattern as .cz / .pupil): every menu is
// stored as a snapshot under its flowId (`menuFlows`), and a tap
// resolves against the flowId embedded in its button id — never against
// the rotated current session. A busy flag on the flow makes a second
// tap on the same button a no-op instead of a double delivery. A tap on
// an unknown/expired flowId gets a short "search again" reply, not a
// crash. Trailer buttons carry a `t` in their id
// (`moviebox:<flowId>:t`) so a tap on an old search carousel can never
// be mistaken for a trailer pick on the details card (and vice versa).

import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCarousel, carouselCard } from '../lib/carousel.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { smartTruncateTitle, fullTitleDescription } from '../lib/native-list-titles.js';
const BASE = 'https://free.shaggytech.online/api/proxy/v1/moviebox';
const KEY = process.env.SHAGGY_API_KEY || process.env.SHAGGYTECH_API_KEY || '';
const MAX_BYTES = 120 * 1024 * 1024;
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
const POWERED_BY = 'ᴩᴏᴡᴇʀᴅ ʙy ꜱᴀᴠᴇᴍᴅʀᴀ ᴅᴀᴍᴩʀɪyᴀ';

function isPrivateOrReservedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]') return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false; // non-IP hostnames are checked by protocol elsewhere
  if (m.slice(1).some(n => Number(n) > 255)) return true;
  const [a, b] = m.slice(1).map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
function validImage(value) {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && !isPrivateOrReservedHost(u.hostname) &&
      !/\.(?:mp4|mkv|mp3|zip|pdf)(?:$|[?#])/i.test(u.pathname + u.search);
  } catch { return false; }
}
// The only direct file URL this API ever hands out. Trailer MP4s live
// on the aoneroom CDN; anything else (detail page, image, t.me) is not
// a file Baileys can fetch as media.
export function isDirectFileUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (u.protocol !== 'https:') return false;
    if (isPrivateOrReservedHost(u.hostname)) return false;
    return true;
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
// Search / trending: results live at result.results (an object), not at
// result itself — the task brief's `result: [...]` shape was wrong.
export function parseSearchResponse(body) {
  const raw = body?.result;
  const list = Array.isArray(raw?.results) ? raw.results
    : Array.isArray(raw) ? raw : [];
  return list
    .filter(r => r && typeof r === 'object' && typeof r.title === 'string' && r.title.trim() &&
      (typeof r.detailPath === 'string' && r.detailPath.trim() || typeof r.url === 'string' && r.url.trim()))
    .map(r => ({
      title: clean(r.title, 200),
      type: clean(r.type || '', 20),
      detailPath: typeof r.detailPath === 'string' && r.detailPath.trim()
        ? r.detailPath.trim()
        : String(r.url || '').split('/detail/')[1] || '',
      url: typeof r.url === 'string' ? r.url : '',
      description: clean(r.description || '', 400),
      year: r.year != null ? clean(String(r.year), 20) : '',
      durationText: r.durationText != null ? clean(String(r.durationText), 40) : '',
      genre: clean(r.genre || '', 160),
      imdbRating: r.imdbRating != null ? clean(String(r.imdbRating), 20) : '',
      cover: typeof r.cover === 'string' ? r.cover : '',
      hasResource: r.hasResource === true
    }));
}
export function parseDetailsResponse(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || typeof r.title !== 'string') return null;
  const trailer = r.trailer && typeof r.trailer === 'object' ? r.trailer : null;
  return {
    title: clean(r.title, 200),
    type: clean(r.type || '', 20),
    detailPath: typeof r.detailPath === 'string' ? r.detailPath : '',
    url: typeof r.url === 'string' ? r.url : '',
    description: clean(r.description || '', 500),
    year: r.year != null ? clean(String(r.year), 20) : '',
    durationText: r.durationText != null ? clean(String(r.durationText), 40) : '',
    genre: clean(r.genre || '', 160),
    imdbRating: r.imdbRating != null ? clean(String(r.imdbRating), 20) : '',
    cover: typeof r.cover === 'string' ? r.cover : '',
    hasResource: r.hasResource === true,
    // The ONLY direct video file link in Details. Everything else that
    // looks like a download — movieResolutions (numbers only, no URL),
    // hasResource (a boolean, no URL) — is deliberately NOT surfaced
    // as a download option.
    trailerUrl: typeof trailer?.url === 'string' ? trailer.url : '',
    trailerDuration: trailer?.duration != null ? Number(trailer.duration) : 0,
    trailerCover: typeof trailer?.cover === 'string' ? trailer.cover : '',
    resolutions: (Array.isArray(r.movieResolutions) ? r.movieResolutions : [])
      .map(x => Number(x?.resolution)).filter(n => Number.isFinite(n) && n > 0),
    totalEpisodes: r.totalEpisodes != null ? Number(r.totalEpisodes) : null,
    seasons: Array.isArray(r.seasons) ? r.seasons.length : 0
  };
}
// Button ids: `moviebox:<flowId>:<n>` (search result) and
// `moviebox:<flowId>:t` (trailer on the details card).
export function parseButtonId(value) {
  const m = String(value || '').trim().match(/^moviebox:(\d+):(?:t|(\d{1,3}))$/);
  if (!m) return null;
  return { flowId: Number(m[1]), kind: m[2] ? 'result' : 'trailer', index: m[2] ? Number(m[2]) : 0 };
}
export function formatSearch(query, results, trending = false) {
  return ['*╭━━〔 🎬 MOVIEBOX ' + (trending ? 'TRENDING' : 'SEARCH') + ' 〕━━╮*', '',
    trending ? '🔥 *Trending now*' : '🔎 *Search:* ' + bold(query),
    '📦 *Results:* ' + bold(results.length), '',
    'Choose a title from the carousel below.', '⏳ Expires in 30 minutes', '*✦ Zero MD*'].join('\n');
}
export function detailCaption(info) {
  const lines = ['*🎬 MOVIEBOX*', '', '*' + clean(info.title || 'Movie', 160) + '*'];
  const meta = [];
  if (info.year) meta.push('📅 ' + clean(info.year, 20));
  if (info.imdbRating) meta.push('⭐ ' + clean(info.imdbRating, 20));
  if (info.durationText) meta.push('⏱️ ' + clean(info.durationText, 40));
  if (info.type) meta.push('🎞️ ' + clean(info.type, 20));
  if (meta.length) lines.push(meta.join(' • '));
  if (info.genre) lines.push('🎭 *Genre:* ' + clean(info.genre, 160));
  const about = clean(info.description || '', 600);
  if (about) lines.push('', '📝 *About:*', about.slice(0, 500));
  // Honest limit, on the card itself: no full-movie download exists in
  // this API — only the trailer. Never pretend otherwise.
  lines.push('', '⚠️ *Full movie download is not available from this API — only the trailer can be downloaded.*');
  if (info.trailerUrl) lines.push('🎬 *Tap `Trailer` below to get the trailer video.*');
  else lines.push('🎬 *No trailer is available for this title.*');
  lines.push('⏳ Expires in 30 minutes', '*✦ Zero MD*');
  return lines.join('\n');
}
export function buildSearchCards(results, flowId) {
  const cards = [];
  for (let i = 0; i < results.length; i++) {
    const thumb = results[i].cover;
    if (!thumb || !validImage(thumb)) continue;
    cards.push(carouselCard({
      image: { url: thumb },
      caption: '🎬 ' + clean(results[i].title, 70) +
        (results[i].year ? '\n📅 ' + clean(results[i].year, 20) : '') +
        (results[i].genre ? '\n🎭 ' + clean(results[i].genre, 60) : ''),
      buttonText: '▶ Select',
      buttonId: 'moviebox:' + flowId + ':' + (i + 1)
    }));
  }
  return cards;
}

// --- trailer download (same pattern as .tdl) ----------------------------
// MP4 check by magic bytes: 'ftyp' at offset 4. The 0.01s-video lesson
// — a JPEG must never be sent as a video.
export function isMp4Buffer(buffer) {
  return !!buffer && buffer.length >= 8 && buffer.toString('ascii', 4, 8) === 'ftyp';
}
async function downloadTrailer(link) {
  let url;
  try { url = new URL(link); } catch { throw new Error('The API returned an invalid trailer link.'); }
  if (url.protocol !== 'https:') throw new Error('Unsafe media link blocked.');
  const response = await fetch(url, {
    headers: { Accept: '*/*', 'User-Agent': 'Mozilla/5.0 ZeroMD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000)
  });
  if (!response.ok) throw new Error('Media host HTTP ' + response.status);
  if (new URL(response.url || link).protocol !== 'https:') throw new Error('Unsafe media redirect blocked.');
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('text/html') || type.includes('json')) throw new Error('Media host returned a webpage instead of a file.');
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw new Error('File exceeds the 120 MB limit.');
  if (!response.body) throw new Error('Empty media response.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const b = Buffer.from(chunk);
    total += b.length;
    if (total > MAX_BYTES) throw new Error('File exceeds the 120 MB limit.');
    chunks.push(b);
  }
  const buffer = Buffer.concat(chunks, total);
  if (buffer.length < 8 || !isMp4Buffer(buffer)) throw new Error('Downloaded trailer is not a valid MP4 file.');
  return buffer;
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

// --- search / trending ---------------------------------------------------
async function showResults(c, query, results, trending) {
  setSession(c, { mode: 'search', items: results, query: query || '', trending: !!trending });
  const flowId = getSession(c).flowId;
  // Carousel attempt: one card per result with its poster. A card tap
  // sends id `moviebox:<flowId>:<n>`. Fewer than 2 posters, or a failed
  // carousel send, falls back to the native list below — same results,
  // same ids, same next steps.
  const cards = buildSearchCards(results, flowId);
  if (cards.length >= 2) {
    const sent = await sendCarousel(c.sock, c.jid,
      { body: formatSearch(query, results, trending), footer: '✦ Zero MD', cards }, c.m);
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
  return sendSearchList(c, query, results, flowId, trending);
}

async function sendSearchList(c, query, results, flowId, trending) {
  const sections = [];
  for (let start = 0; start < results.length; start += 10) {
    const chunk = results.slice(start, start + 10);
    sections.push({
      title: 'Results ' + (start + 1) + '–' + (start + chunk.length),
      rows: chunk.map((item, j) => ({
        id: 'moviebox:' + flowId + ':' + (start + j + 1),
        // One shared rule (lib/native-list-titles.js): the title is
        // shortened at a word boundary, the FULL title rides in the
        // description — so the whole movie name is always visible.
        // No "N. " prefix in the row title — the number lives in the
        // numbered text list; the row title is the movie title alone.
        title: smartTruncateTitle(item.title),
        description: fullTitleDescription(item.title, [item.year, item.genre].filter(Boolean).join(' • ') || item.description)
      }))
    });
  }
  const text = formatSearch(query, results, trending);
  const nativeFlow = [{ text: 'Select Title', sections }];
  const firstCover = results.find(r => validImage(r.cover))?.cover || '';
  let sent = null;
  const poster = firstCover ? await fetchImage(firstCover) : null;
  if (poster) {
    try {
      sent = await c.sock.sendMessage(c.jid, {
        image: poster.buffer, mimetype: poster.mime, caption: text,
        footer: '✦ Zero MD', nativeFlow
      }, { quoted: c.m });
    } catch (error) {
      console.warn('[MOVIEBOX MENU] Poster+list failed; sending list only:', clean(error.message, 140));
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

async function search(c, query) {
  const body = await api('search', { q: query });
  const results = parseSearchResponse(body);
  if (!results.length) return say(c, '*😕 No results found. Try another title.*');
  return showResults(c, query, results, false);
}

async function trending(c) {
  const body = await api('trending', { page: 1, limit: 18 });
  const results = parseSearchResponse(body);
  if (!results.length) return say(c, '*😕 No trending titles right now. Try `.moviebox <title>` instead.*');
  return showResults(c, '', results, true);
}

// --- details card --------------------------------------------------------
async function openTitle(c, item) {
  const body = await api('details', { url: item.detailPath || item.url });
  const info = parseDetailsResponse(body);
  if (!info) throw new Error('Could not read the movie details.');
  const previous = getSession(c) || {};
  setSession(c, { ...previous, mode: 'details', title: info.title || item.title, detailPath: info.detailPath, info });
  return sendDetailsCard(c, info);
}

async function sendDetailsCard(c, info) {
  const flowId = getSession(c)?.flowId;
  const rows = info.trailerUrl
    ? [{ id: 'moviebox:' + flowId + ':t', title: '🎬 Trailer', description: 'Download the trailer video' }]
    : [];
  const nativeFlow = rows.length ? [{ text: 'Trailer', sections: [{ title: 'Trailer', rows }] }] : [];
  const caption = detailCaption(info);
  const imageUrl = validImage(info.cover) ? info.cover : '';
  let sent = null;
  // Combined single message: cover as the interactive header, caption
  // as the body, trailer list as nativeFlow (same shape .cz uses).
  if (imageUrl) {
    try {
      sent = await c.sock.sendMessage(c.jid, {
        image: { url: imageUrl }, caption, footer: '✦ Zero MD',
        ...(nativeFlow.length ? { nativeFlow } : {})
      }, { quoted: c.m });
    } catch (error) {
      console.warn('[MOVIEBOX DETAILS] Cover card failed; sending text card:', clean(error.message, 140));
      sent = null;
    }
  }
  if (!sent) {
    sent = await c.sock.sendMessage(c.jid, {
      text: caption + (imageUrl ? '' : '\n\n🖼️ *Cover image is not available from the source.*'),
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

// --- trailer delivery ----------------------------------------------------
function cleanFileName(name, fallback = 'MovieBox Trailer.mp4') {
  const base = String(name || '').split('/').pop().replace(/[\u0000-\u001f\u007f]/g, '').trim() || fallback;
  return clean(base, 150).replace(/[\\/:*?"<>|]/g, '_');
}

async function deliverTrailer(c, session) {
  const info = session.info || {};
  const trailerUrl = info.trailerUrl || '';
  if (!trailerUrl || !isDirectFileUrl(trailerUrl)) {
    return say(c, '*🎬 No trailer available for this title.*');
  }
  await react(c, '⬇️');
  // Short status message only: movie name in a quote, the upload line in
  // backticks, and the credit line below — no long PREPARING block.
  await say(c, '> 🎞️ *' + clean(session.title || 'Movie', 120) + '*\n> `🍿 Uploading trailer to WhatsApp…`\n\n' + POWERED_BY);
  const buffer = await downloadTrailer(trailerUrl);
  const fileName = cleanFileName((session.title || 'MovieBox Trailer') + ' - Trailer.mp4');
  // Short caption in the same style as the status message: movie name in
  // a quote, trailer label in backticks, credit line below.
  const caption = '> 🎞️ *' + clean(session.title || 'Movie', 120) + '*\n' +
    '> `🍿 Trailer`\n\n' + POWERED_BY;
  await c.sock.sendMessage(c.jid, {
    video: buffer, mimetype: 'video/mp4', fileName, caption
  }, { quoted: c.m });
  await react(c, '✅');
}

// --- selection -----------------------------------------------------------
async function choose(c, number, kind) {
  const session = getSession(c);
  if (!session) return false;
  if (session.mode === 'search') {
    if (kind !== 'result') {
      await say(c, '*❌ This menu is old. Run `.moviebox <title>` again to search.*');
      return true;
    }
    const item = session.items[number - 1];
    if (!item) { await say(c, '*❌ Invalid result number.*'); return true; }
    await react(c, '🎬');
    await openTitle(c, item);
    return true;
  }
  if (session.mode === 'details') {
    if (kind !== 'trailer') {
      await say(c, '*❌ This menu is old — tap `Trailer` on the details card, or run `.moviebox <title>` again.*');
      return true;
    }
    await deliverTrailer(c, session);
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
  // Not a MovieBox button — let the next plugin (or the router) handle it.
  const parsed = parseButtonId(value);
  if (!parsed) return false;
  const { flowId, kind, index } = parsed;
  // Resolve against the flowId embedded in the button id, never against
  // the rotated current session. An unknown/expired flow gets a short
  // "search again" reply, not a crash and not a wrong-menu action.
  const flow = getMenuFlow(c, flowId);
  if (!flow) {
    await say(c, '*⏳ This menu expired. Run `.moviebox <title>` again to search.*');
    return true;
  }
  // Second tap on the same button while the first is still working: no-op.
  if (flow.busy) return true;
  updateMenuFlow(c, flowId, { busy: true });
  setSession(c, { ...flow, busy: true });
  try {
    return await choose(c, index, kind);
  } catch (error) {
    console.error('[MOVIEBOX REPLY]', error?.stack || error);
    await react(c, '⚠️');
    await say(c, '*❌ MovieBox error:* ' + bold(error.message || 'Unknown error'));
    return true;
  } finally {
    updateMenuFlow(c, flowId, { busy: false });
    const current = getSession(c);
    if (current?.flowId === flowId && current.busy) setSession(c, { ...current, busy: false });
  }
}

export default {
  name: 'moviebox',
  aliases: ['mb', 'mbox'],
  category: 'download',
  ownerOnly: false,
  desc: 'MovieBox movies & series: search carousel, details card, trailer download',
  async onMessage(context) { return plainReply(context, context.text); },
  async run(c) {
    const raw = String(c.text || '').trim();
    // Defensive: strip a leading command word if the router ever passes it.
    const query = raw.replace(/^(moviebox|mbox|mb)(\s+|$)/i, '').trim();
    try {
      await react(c, '🔎');
      if (!KEY) throw new Error('The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
      if (query && query.toLowerCase() === 'help') {
        return say(c, '*🎬 MOVIEBOX*\n\n*.moviebox Movie Name* — Search movies & series\n*.moviebox* — Trending titles\n\n🎬 Pick a title from the carousel\n🎬 Tap `Trailer` on the details card to get the trailer video\n\n⚠️ *Full movie download is not available from this API — only the trailer can be downloaded.*\n\n*✦ Zero MD*');
      }
      if (!query) return trending(c);
      return search(c, query);
    } catch (error) {
      console.error('[MOVIEBOX]', error?.stack || error);
      await react(c, '⚠️');
      return say(c, '*❌ MovieBox error:* ' + bold(error.message || 'Unknown error'));
    }
  }
};
