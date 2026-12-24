// Zero MD — CineSubz TV quality picker + real WhatsApp MP4 document delivery
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCineSubzVideo, isUnknownText, sanitizeCineSubzSize, sanitizeCineSubzName, probeCineSubzUrl, formatCineSubzBytes } from '../lib/cinesubz-delivery.js';
import { sendCarousel, carouselCard } from '../lib/carousel.js';
import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const BASE = 'https://mochi-apis.koyeb.app/api/movie/cinesubz';
const KEY = process.env.MOCHI_API_KEY || process.env.DNUZ_API_KEY || process.env.CINESUBZ_API_KEY || '';
// Quick-reply buttons cap — matches the proven .mode buttons (4 quick
// replies render). More options than this fall back to the native list.
const MAX_QUICK_REPLY_BUTTONS = 4;
// One footer for every .cz card/message (batch 15 rebrand): the repeated
// '✦ Zero MD' body lines are gone — the message footer carries it, and
// plain-text messages carry this line instead.
const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
const sessions = new Map();
// Keep recent menu snapshots independently from the currently displayed flow.
const menuFlows = new Map();
let flowSequence = 0;
const TTL = 30 * 60 * 1000;
const cancelledSeasons = new Set(); // session keys whose delivery was cancelled (P7)
const clean = (v, n = 180) => String(v ?? '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&#8217;|&#039;/g, "'").replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const bold = v => '*' + clean(v, 450) + '*';
const validPage = value => {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && (u.hostname === 'cinesubz.net' || u.hostname.endsWith('.cinesubz.net'));
  } catch { return false; }
};
function isPrivateOrReservedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]') return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false; // non-IP hostnames are checked by protocol + allowlist elsewhere
  const [a, b] = m.slice(1).map(Number);
  if (m.slice(1).some(n => Number(n) > 255)) return true;
  return a === 0 || a === 10 || a === 127 || a === 169 && b === 254 ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || a >= 224 ||
    (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || b === 51 || b === 100)) ||
    (a === 203 && b === 0 && Number(m[3]) === 113);
}
export function isPrivateOrReservedHostPublic(hostname) { return isPrivateOrReservedHost(hostname); }
const validDirect = value => {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && !isPrivateOrReservedHost(u.hostname);
  } catch { return false; }
};
const sessionKey = c => getPluginSessionKey(c);
function getSession(c) {
  const key = sessionKey(c), session = sessions.get(key);
  if (!session || Date.now() - session.at > TTL) { sessions.delete(key); return null; }
  session.at = Date.now();
  return session;
}
function setSession(c, value) {
  // Keep the current menu's flow ID while toggling busy/state flags.
  // A new ID is generated only when a genuinely new menu session is created.
  const flowId = Number.isInteger(value?.flowId) ? value.flowId : ++flowSequence;
  sessions.set(sessionKey(c), { ...value, flowId, at: Date.now() });
  if (sessions.size > 1000) {
    const oldest = [...sessions].sort((a, b) => a[1].at - b[1].at).slice(0, 200);
    for (const [key] of oldest) sessions.delete(key);
  }
}
function rememberMenuFlow(c, session, promptId) {
  if (!session || !Number.isInteger(session.flowId) || !promptId) return;
  const key = sessionKey(c);
  let flows = menuFlows.get(key);
  if (!flows) menuFlows.set(key, flows = new Map());
  flows.set(session.flowId, { ...session, promptId, busy: false, at: Date.now() });
  for (const [id, flow] of flows) if (Date.now() - flow.at > TTL) flows.delete(id);
  while (flows.size > 30) flows.delete(flows.keys().next().value);
}
function getMenuFlow(c, flowId) {
  const flows = menuFlows.get(sessionKey(c));
  const flow = flows?.get(Number(flowId));
  if (!flow || Date.now() - flow.at > TTL) {
    flows?.delete(Number(flowId));
    return null;
  }
  return flow;
}
function getMenuFlowByPrompt(c, promptId) {
  if (!promptId) return null;
  const flows = menuFlows.get(sessionKey(c));
  if (!flows) return null;
  for (const flow of flows.values()) if (flow.promptId === promptId && Date.now() - flow.at <= TTL) return flow;
  return null;
}
function updateMenuFlow(c, flowId, patch) {
  const flow = getMenuFlow(c, flowId);
  if (flow) menuFlows.get(sessionKey(c)).set(Number(flowId), { ...flow, ...patch, at: Date.now() });
}
async function react(c, emoji) {
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(c.sock, c.jid, c.m.key); return; }
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}
const say = (c, text) => c.reply(text);
async function prompt(c, text) {
  const before = getSession(c);
  const flowId = before?.flowId;
  const sent = await say(c, text);
  const current = getSession(c);
  if (current && current.flowId === flowId) {
    setSession(c, { ...current, promptId: sent?.key?.id || null, busy: false });
    rememberMenuFlow(c, current, sent?.key?.id);
  }
  return sent;
}

async function promptWithButtons(c, text, labels = [], cards = [], options = {}) {
  const before = getSession(c), flowId = before?.flowId;
  // Build the native selector independently from poster delivery.
  const sections = Array.isArray(options.sections) ? options.sections.map(section => ({
    title: clean(section.title, 40),
    rows: (section.rows || []).slice(0, 10).map((row, index) => ({
      id: row.id,
      title: clean(String(index + 1) + '. Select', 24),
      description: clean([row.title, row.description].filter(Boolean).join(' • '), 72)
    }))
  })).filter(section => section.rows.length) : [];
  const rows = labels.slice(0, 10).map((label, i) => {
    const value = String(label).replace(/^\d+\.\s*/, ''), parts = value.split(' — ');
    return { id: `cz:${flowId}:${i + 1}`, title: clean(`${i + 1}. ${parts[0]}`, 24), description: clean(parts.slice(1).join(' — ') || value, 72) };
  });
  const nativeFlow = sections.length ? [{ text: options.buttonText || 'Select Title', sections }] : rows.length ? [{ text: options.buttonText || 'Select Title', sections: [{ title: options.sectionTitle || 'Available Options', rows }] }] : [];

  // Download the poster once. It is reused by the combined send and, if
  // that fails, by the old two-message fallback below.
  let posterBuffer = null, posterMime = 'image/jpeg';
  if (options.image) {
    try {
      const imageUrl = new URL(options.image);
      if (imageUrl.protocol !== 'https:') throw new Error('Poster URL must use HTTPS');
      const response = await fetch(imageUrl, {
        headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0 (compatible; CineSubzBot/1.0)' },
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) throw new Error('Poster HTTP ' + response.status);
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.toLowerCase().startsWith('image/')) throw new Error('Poster response was not an image');
      posterBuffer = Buffer.from(await response.arrayBuffer());
      posterMime = contentType.split(';')[0] || 'image/jpeg';
      if (!posterBuffer.length || posterBuffer.length > 8 * 1024 * 1024) throw new Error('Poster is empty or exceeds 8 MB');
    } catch (error) {
      console.warn('[CINESUBZ POSTER] Poster unavailable; native selector will still be sent:', clean(error.message, 140));
      posterBuffer = null;
    }
  }

  let sent;
  // Quality pickers (options.buttons): send the options as quick-reply
  // buttons (MB.Button) instead of a native list, when the count fits.
  // A button tap arrives as interactiveResponseMessage with params.id =
  // the row id, which plainReply already routes to choose(). More options
  // than the cap, or a failed button send, fall through to the native
  // list below — nothing breaks.
  if (!sent && options.buttons && rows.length && rows.length <= MAX_QUICK_REPLY_BUTTONS && !sections.length) {
    try {
      const btn = new Button(c.sock).setBody(text).setFooter(FOOTER);
      // Dnuz Button.setImage() stores the URL verbatim (no internal
      // upload), so the poster Buffer is pre-uploaded first; a failed
      // upload must not kill the buttons — they send without an image.
      if (posterBuffer) {
        try {
          const img = await prepareButtonImage(c.sock, posterBuffer);
          btn.setImage(img.url, img);
        } catch { /* bad poster — buttons still send without an image */ }
      }
      for (const row of rows) {
        const base = String(row.title || '').replace(/^\d+\.\s*/, '');
        const desc = String(row.description || '');
        const label = desc && base !== desc && !base.includes(desc) && !desc.includes(base) ? base + ' • ' + desc : base;
        btn.reply(clean(label, 24), row.id);
      }
      sent = await btn.send(c.jid, { quoted: c.m });
    } catch (buttonError) {
      console.warn('[CINESUBZ BUTTONS] Quick-reply buttons failed; falling back to native list:', clean(buttonError.message, 140));
      sent = null;
    }
  }

  // Combined single message: poster as the interactive header, `text` as the
  // caption body, selector as nativeFlow. Installed Elaina 1.4.7
  // (src/Utils/messages.js, generateWAMessageContent): the nativeFlow branch
  // builds the header from the prepared image ONLY when the payload has
  // `caption` and NO `text` — a `text` field would drop the header. (The
  // movie-quality stage used this shape too before batch 15; sendInfoCard
  // now uses ButtonV2 quick-replies with a classic-list fallback instead.)
  if (nativeFlow.length && posterBuffer) {
    try {
      sent = await c.sock.sendMessage(c.jid, {
        image: posterBuffer,
        mimetype: posterMime,
        caption: text,
        footer: FOOTER,
        nativeFlow
      }, { quoted: c.m });
    } catch (combinedError) {
      console.warn('[CINESUBZ MENU] Combined poster+selector failed; falling back to two messages:', clean(combinedError.message, 140));
      sent = null;
    }
  }

  // Fallback (unchanged old behaviour): poster as its own image message,
  // then the selector message.
  if (!sent && posterBuffer) {
    try {
      await c.sock.sendMessage(c.jid, {
        image: posterBuffer,
        mimetype: posterMime,
        caption: text
      }, { quoted: c.m });
    } catch (error) {
      console.warn('[CINESUBZ POSTER] Poster send failed; native selector will still be sent:', clean(error.message, 140));
    }
  }

  if (!sent && nativeFlow.length) {
    try {
      sent = await c.sock.sendMessage(c.jid, {
        text: options.image ? '👇 Select a title from the menu below.' : text,
        footer: FOOTER,
        nativeFlow,
        ...(cards.length ? { cards: cards.slice(0, 10) } : {})
      }, { quoted: c.m });
    } catch (nativeError) {
      console.warn('[CINESUBZ MENU] Native selector failed; using numbered fallback:', clean(nativeError.message, 140));
    }
  }
  if (!sent) {
    const optionRows = sections.length ? sections.flatMap(section => section.rows) : rows;
    const optionsText = optionRows.map(row =>
      row.title + (row.description ? ' — ' + row.description : '')
    );
    sent = await c.sock.sendMessage(c.jid, {
      text: [text, '', ...optionsText, '', 'Reply with the number to select.'].join('\n'),
      footer: FOOTER
    }, { quoted: c.m });
  }
  const current = getSession(c);
  if (current && current.flowId === flowId) {
    current.promptId = sent?.key?.id || null;
    current.busy = false;
    rememberMenuFlow(c, current, sent?.key?.id);
  }
  return sent;
}
async function api(endpoint, params = {}) {
  if (!KEY) throw new Error('Configure the MOCHI_API_KEY secret in the hosting environment secrets.');
  const url = new URL(BASE + '/' + endpoint);
  for (const [key, value] of Object.entries(params)) if (value != null && value !== '') url.searchParams.set(key, String(value));
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'GOD-VOIP-MD-CineSubz/5.0', Authorization: 'Bearer ' + KEY },
    signal: AbortSignal.timeout(90000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.success === false || body.status === false) {
    throw new Error(clean(body?.message || body?.error || 'API HTTP ' + response.status));
  }
  return body.data || {};
}
function numbered(items, render) {
  return items.map((item, i) => '*' + (i + 1) + '.* ' + render(item)).join('\n');
}
function qualityLabel(option) {
  if (typeof option === 'string') return clean(option, 130);
  return clean(option?.info || option?.quality || option?.name || option?.type || option?.label || 'Available quality', 130);
}
function qualityKey(option) {
  const label = qualityLabel(option);
  const match = label.match(/(2160|1440|1080|720|576|480|360|240)\s*p?/i);
  return match ? match[1] + 'p' : label.toLowerCase().split(/[•|]/)[0].trim();
}
function qualityRank(option) {
  const match = qualityKey(option).match(/\d+/);
  return match ? Number(match[0]) : 0;
}
function sizeLabel(option) {
  const label = qualityLabel(option);
  const match = label.match(/\b\d+(?:\.\d+)?\s*(?:GB|MB|KB)\b/i);
  return match ? match[0] : '';
}
function formatSearch(query, movies, tvs) {
  return ['*╭━━〔 🎬 CINESUBZ SEARCH 〕━━╮*', '', '🔎 *Search:* ' + bold(query), '📦 *Results:* ' + bold(movies.length + tvs.length), '', 'Choose a title from the native list below.', '⏳ Expires in 30 minutes'].join('\n');
}
function pageUrlOf(value) {
  if (!value || typeof value !== 'object') return '';
  for (const candidate of [value.url, value.link, value.page_url, value.pageUrl, value.episode_url, value.episodeUrl, value.href]) {
    if (validPage(candidate)) return candidate;
  }
  return '';
}
function listFrom(data, keys) {
  for (const key of keys) if (Array.isArray(data?.[key])) return data[key];
  return [];
}
function makeTvMenu(data) {
  const sourceSeasons = listFrom(data, ['seasons']).length
    ? data.seasons
    : listFrom(data?.tvshow, ['seasons']).length
      ? data.tvshow.seasons
      : listFrom(data?.series, ['seasons']).length
        ? data.series.seasons
        : listFrom(data?.tv, ['seasons']);
  const seasons = sourceSeasons.map((season, i) => {
    const sourceEpisodes = listFrom(season, ['episodes', 'items', 'results']);
    const episodes = sourceEpisodes
      .map(ep => ({ ...ep, url: pageUrlOf(ep) }))
      .filter(ep => validPage(ep.url));
    return { ...season, season_no: season.season_no ?? season.season ?? season.number ?? i + 1, episodes };
  }).filter(season => season.episodes.length);
  const choices = [];
  const lines = ['*╭━━〔 📺 CINESUBZ TV SERIES 〕━━╮*', '', bold(data.title || 'TV Series'), ''];
  for (let si = 0; si < seasons.length; si++) {
    const season = seasons[si];
    lines.push('*━━━ ' + bold('SEASON ' + season.season_no) + ' ━━━*');
    choices.push({ type: 'bulk', seasonIndex: si });
    lines.push('*' + choices.length + '.* 📦 ' + bold('Season ' + season.season_no + ' — All Episodes'));
    for (let ei = 0; ei < season.episodes.length; ei++) {
      const episode = season.episodes[ei];
      choices.push({ type: 'episode', episode, seasonIndex: si });
      lines.push('*' + choices.length + '.* 🎞️ ' + bold('Episode ' + (episode.episode_no ?? ei + 1)) + (episode.title ? ' — ' + bold(episode.title) : ''));
    }
    lines.push('');
  }
  lines.push('*━━━━━━━━━━━━━━━━━━━━*', '1️⃣ Select Season All to choose quality for every episode', '🎬 Select an episode to choose its own quality', '↪️ Reply with a menu number', '⏳ Expires in 30 minutes');
  return { seasons, choices, text: lines.join('\n') };
}
async function search(c, query, filter = 'all') {
  if (!query) return say(c, '*Usage: .cz Movie or TV Series Name*');
  const data = await api('search', { q: query, filter });
  const movies = (data.movies || []).filter(x => validPage(x.url)), tvs = (data.tvshows || []).filter(x => validPage(x.url));
  const items = [...movies.map(x => ({ ...x, kind: 'movie' })), ...tvs.map(x => ({ ...x, kind: 'tv' }))].slice(0, 10);
  if (!items.length) return say(c, '*😕 No results found. Try another title.*');
  setSession(c, { mode: 'search', items });
  const visibleMovies = items.filter(x => x.kind === 'movie'), visibleTvs = items.filter(x => x.kind === 'tv');
  // Carousel attempt: one card per title with its poster. A card tap sends
  // id `cz:<flowId>:<n>`, which plainReply() already parses. Fewer than 2
  // posters, or a failed carousel send, falls back to the existing native
  // list flow below — same results, same ids, same next steps.
  const flowId = getSession(c).flowId;
  const cards = [];
  for (let i = 0; i < items.length; i++) {
    const poster = imageFrom([items[i]]);
    if (!poster || !validImage(poster)) continue;
    cards.push(carouselCard({
      image: { url: poster },
      caption: (items[i].kind === 'tv' ? '📺 ' : '🎬 ') + clean(items[i].title, 70) +
        (items[i].year ? '\n📅 ' + clean(items[i].year, 20) : ''),
      buttonText: '▶ Select',
      buttonId: 'cz:' + flowId + ':' + (i + 1)
    }));
  }
  if (cards.length >= 2) {
    const sent = await sendCarousel(c.sock, c.jid,
      { body: formatSearch(data.query || query, visibleMovies, visibleTvs), footer: FOOTER, cards }, c.m);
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
  const sections = [{ title: '🎬 MOVIES', rows: visibleMovies.map(item => ({ id: `cz:${flowId}:${items.indexOf(item) + 1}`, title: item.title, description: item.year ? String(item.year) : 'Movie' })) }, { title: '📺 TV SERIES', rows: visibleTvs.map(item => ({ id: `cz:${flowId}:${items.indexOf(item) + 1}`, title: item.title, description: 'TV Series' })) }];
  return promptWithButtons(c, formatSearch(data.query || query, visibleMovies, visibleTvs), [], [], { image: 'https://file.dnuz.top/f2fuok.jpeg', buttonText: 'Select Title', sections });
}

function firstValue(objects, keys) {
  for (const object of objects) {
    if (!object || typeof object !== 'object') continue;
    for (const key of keys) {
      const value = object[key];
      if (value != null && value !== '' && !(Array.isArray(value) && !value.length)) return value;
    }
  }
  return '';
}
function imageFrom(objects) {
  const keys = /^(poster|poster_url|posterUrl|image|image_url|imageUrl|thumbnail|thumbnail_url|thumbnailUrl|cover|cover_url|coverUrl|backdrop|backdrop_url|backdropUrl|thumb|img|banner)$/i;
  const seen = new Set();
  const walk = (value, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 4 || seen.has(value)) return '';
    seen.add(value);
    for (const [key, child] of Object.entries(value)) {
      if (keys.test(key)) {
        const candidate = typeof child === 'string' ? child : (child?.url || child?.src || '');
        if (validImage(candidate)) return candidate;
      }
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') {
        const found = walk(child, depth + 1);
        if (found) return found;
      }
    }
    return '';
  };
  for (const object of objects) {
    const found = walk(object);
    if (found) return found;
  }
  return '';
}
function validImage(value) {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && !isPrivateOrReservedHost(u.hostname) && !/\.(?:mp4|mkv|mp3|zip|pdf)(?:$|[?#])/i.test(u.pathname + u.search);
  } catch { return false; }
}
async function pagePoster(pageUrl) {
  if (!validPage(pageUrl)) return '';
  try {
    const response = await fetch(pageUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GOD-VOIP-MD/1.0)', Accept: 'text/html' },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return '';
    const html = (await response.text()).slice(0, 500000);
    const patterns = [
      /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
      /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match && validImage(match[1])) return match[1];
    }
  } catch {}
  return '';
}
// Scraped CineSubz descriptions often carry download-promo sentences
// ("Download in 720p quality", "Join our Telegram channel"). The old
// noisyOverview regex dropped the WHOLE description when it contained the
// bare words season/episode/quality — which real descriptions almost always
// do — so the poster card lost its description entirely (f9af369 regressed
// this; before it, every description was shown). Instead, drop only the
// promo sentences and keep the real description.
function cleanOverview(text) {
  if (!text) return '';
  const promo = /download|telegram|watch\s+online|online\s+watch|cinesubz|join\s+(?:our\s+)?channel|\b\d{3,4}p\b/i;
  const sentences = String(text).split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
  const kept = sentences.filter(s => !promo.test(s));
  let out = kept.join(' ').trim();
  if (!out) {
    // Single-sentence description carrying one promo word: strip the promo
    // clause instead of losing the whole description.
    out = String(text).replace(/[^.!?,;]*\b(?:download|telegram)\b[^.!?,;]*/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!out || promo.test(out)) return '';
  }
  // Guard against punctuation-only residue (e.g. a lone '.' left after
  // stripping a single promo sentence).
  if (!/[A-Za-z0-9]/.test(out)) return '';
  return out;
}
function detailText(data, item, kind) {
  const sources = [data, data?.details, data?.movie, data?.tvshow, data?.series, item];
  const title = clean(firstValue(sources, ['title', 'name', 'original_title']) || item?.title || (kind === 'tv' ? 'TV Series' : 'Movie'), 160);
  const year = firstValue(sources, ['year', 'release_year', 'releaseDate', 'release_date', 'first_air_date']);
  const rating = firstValue(sources, ['rating', 'imdb_rating', 'imdbRating', 'vote_average', 'imdb']);
  const genre = firstValue(sources, ['genres', 'genre', 'categories']);
  const description = firstValue(sources, ['description', 'overview', 'plot', 'synopsis', 'story']);
  const runtime = firstValue(sources, ['runtime', 'duration', 'time']);
  const status = firstValue(sources, ['status']);
  const seasons = firstValue(sources, ['total_seasons', 'season_count']);
  const genreText = Array.isArray(genre) ? genre.map(x => typeof x === 'object' ? x.name : x).join(', ') : genre;
  const lines = [kind === 'tv' ? '*📺 TV SERIES DETAILS*' : '*🎬 MOVIE DETAILS*', '', '*' + title + '*'];
  if (year) lines.push('📅 *Year:* ' + clean(year, 40));
  if (rating) lines.push('⭐ *Rating:* ' + clean(rating, 40));
  if (genreText) lines.push('🎭 *Genre:* ' + clean(genreText, 160));
  if (runtime) lines.push('⏱️ *Runtime:* ' + clean(runtime, 50));
  if (status) lines.push('📌 *Status:* ' + clean(status, 50));
  if (seasons || (kind === 'tv' && Array.isArray(data?.seasons))) lines.push('📚 *Seasons:* ' + clean(seasons || data.seasons.length, 20));
  const overview = cleanOverview(clean(description, 900));
  if (overview) lines.push('', '📝 *Overview:*', overview.slice(0, 650));
  const language = firstValue(sources, ['language', 'audio_language', 'subtitle_language']);
  const network = firstValue(sources, ['network', 'channel']);
  if (language) lines.push('🌐 *Language:* ' + clean(language, 60));
  if (network && kind === 'tv') lines.push('📡 *Network:* ' + clean(network, 60));
  return lines.join('\n');
}
async function sendInfoCard(c, data, item, kind, extra = '', buttonLabels = []) {
  const sources = [data, data?.details, data?.movie, data?.tvshow, data?.series, item];
  const caption = detailText(data, item, kind) + (extra ? '\n\n' + extra : '');
  const imageUrl = imageFrom(sources) || await pagePoster(item?.url), flowId = getSession(c)?.flowId;
  const rows = buttonLabels.slice(0, 10).map((label, i) => { const parts = String(label).split(' — '); return { id: `cz:${flowId}:${i + 1}`, title: clean(parts[0], 24), description: clean(parts.slice(1).join(' — ') || label, 72) }; });
  // Download the poster once (same pattern as promptWithButtons): Dnuz
  // Button.setImage() stores the URL verbatim (no internal upload), so a
  // raw poster URL makes WhatsApp's server drop the stanza silently while
  // btn.send() still resolves — the Dec 21 stall. Pre-upload it, and send
  // without an image when the poster cannot be fetched or uploaded.
  let posterBuffer = null, posterMime = 'image/jpeg';
  if (imageUrl) {
    try {
      const imageURL = new URL(imageUrl);
      if (imageURL.protocol !== 'https:') throw new Error('Poster URL must use HTTPS');
      const response = await fetch(imageURL, {
        headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0 (compatible; CineSubzBot/1.0)' },
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) throw new Error('Poster HTTP ' + response.status);
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.toLowerCase().startsWith('image/')) throw new Error('Poster response was not an image');
      posterBuffer = Buffer.from(await response.arrayBuffer());
      posterMime = contentType.split(';')[0] || 'image/jpeg';
      if (!posterBuffer.length || posterBuffer.length > 8 * 1024 * 1024) throw new Error('Poster is empty or exceeds 8 MB');
    } catch (error) {
      console.warn('[CINESUBZ POSTER] Poster unavailable; quality card will send without it:', clean(error.message, 140));
      posterBuffer = null;
    }
  }
  // Quality as quick-reply buttons (same as the episode/season pickers):
  // when the option count fits, the poster + caption + quality buttons go
  // in ONE MB.Button message. A tap routes through plainReply to choose().
  // More options, or a failed button send, fall through to the classic
  // list below — nothing breaks.
  let sent;
  if (rows.length && rows.length <= MAX_QUICK_REPLY_BUTTONS) {
    try {
      const btn = new Button(c.sock).setBody(caption).setFooter(FOOTER);
      if (posterBuffer) {
        try {
          const img = await prepareButtonImage(c.sock, posterBuffer);
          btn.setImage(img.url, img);
        } catch { /* bad poster — buttons still send without an image */ }
      }
      for (const row of rows) {
        const base = String(row.title || '').replace(/^\d+\.\s*/, '');
        const desc = String(row.description || '');
        const label = desc && base !== desc && !base.includes(desc) && !desc.includes(base) ? base + ' • ' + desc : base;
        btn.reply(clean(label, 24), row.id);
      }
      sent = await btn.send(c.jid, { quoted: c.m });
    } catch (buttonError) {
      console.warn('[CINESUBZ BUTTONS] Movie quality buttons failed; falling back to classic list:', clean(buttonError.message, 140));
      sent = null;
    }
  }
  // Classic list (more options, or the buttons failed): a lone .select()
  // is downgraded to a listMessage by Button.build() — the oldest native
  // list format, the one that renders on iOS and any device (a nativeFlow
  // single_select drops silently on some devices). Rows carry both `id`
  // and `rowId`: the classic list echoes `rowId` back on tap, and
  // plainReply reads it. The poster goes first as its own image message
  // (a list has no header image).
  if (!sent && rows.length) {
    try {
      if (posterBuffer) {
        try { await c.sock.sendMessage(c.jid, { image: posterBuffer, mimetype: posterMime }, { quoted: c.m }); } catch {}
      }
      const listSections = [{ title: 'Download Options', rows: rows.map(r => ({ title: r.title, description: r.description, id: r.id, rowId: r.id })) }];
      const listBtn = new Button(c.sock).setTitle('CineSubz').setBody(caption).setFooter(FOOTER).select('Select Quality', listSections);
      sent = await listBtn.send(c.jid, { quoted: c.m });
    } catch (listError) {
      console.warn('[CINESUBZ LIST] Classic list failed; falling back to numbered text:', clean(listError.message, 140));
      sent = null;
    }
  }
  // Numbered-text fallback (most compatible): caption + numbered options.
  // With a poster but no options, the poster goes with the caption (the
  // old payload's behaviour for the no-qualities card).
  if (!sent) {
    const optionText = rows.map((r, i) => '*' + (i + 1) + '.* ' + r.title + (r.description ? ' — ' + r.description : '')).join('\n');
    let text = caption;
    if (optionText) text += '\n\n' + optionText + '\n\nReply with the number to select.';
    else if (!posterBuffer) text += '\n\n🖼️ *Poster image is not available from the source.*';
    try {
      sent = posterBuffer
        ? await c.sock.sendMessage(c.jid, { image: posterBuffer, mimetype: posterMime, caption: text }, { quoted: c.m })
        : await c.sock.sendMessage(c.jid, { text, footer: FOOTER }, { quoted: c.m });
    } catch (fallbackError) {
      console.warn('[CINESUBZ INFO] Poster caption failed; sending text only:', clean(fallbackError.message, 140));
      sent = await c.sock.sendMessage(c.jid, { text, footer: FOOTER }, { quoted: c.m });
    }
  }
  const current = getSession(c);
  if (current && sent?.key?.id) {
    current.promptId = sent.key.id;
    current.busy = false;
    rememberMenuFlow(c, current, sent.key.id);
  }
  return !!sent;
}

async function openMovie(c, item) {
  const data = await api('info', { url: item.url });
  const rawLinks = [data?.downloadLinks, data?.download_links, data?.dl_links, data?.qualities, data?.options, data?.links].find(value => Array.isArray(value) && value.length) || [];
  const links = rawLinks.map(option => typeof option === 'string' ? option : ({ ...option, link: optionPageUrl(option) })).filter(option => !!optionPageUrl(option));
  setSession(c, { mode: 'movie', title: data.title || item.title, links, detailData: data, detailItem: item, detailRowIndex: Math.min(links.length, 9) + 1 });
  if (links.length) {
    const qualityText = '*⬇️ SELECT DOWNLOAD QUALITY*\nChoose a resolution from the list below.';
    const labels = [...links.slice(0, 9).map(option => `🎥 ${qualityLabel(option)} — ${sizeLabel(option) || 'File size unavailable'}`), 'ℹ️ Movie Details Card'];
    return sendInfoCard(c, data, item, 'movie', qualityText, labels);
  }
  await sendInfoCard(c, data, item, 'movie'); return say(c, '*❌ No download qualities found for this movie.*');
}
async function openTv(c, item) {
  const [tvResult, infoResult] = await Promise.allSettled([api('tv', { url: item.url }), api('info', { url: item.url })]);
  if (tvResult.status !== 'fulfilled') throw tvResult.reason;
  const data = tvResult.value || {}, info = infoResult.status === 'fulfilled' ? infoResult.value || {} : {};
  const merged = { ...info, ...data, title: data.title || info.title || item.title }, menu = makeTvMenu(merged);
  if (!menu.choices.length) { await sendInfoCard(c, merged, item, 'tv'); return say(c, '*❌ No valid seasons or episodes found.*'); }
  // Poster + details are resolved once here (same resolution sendInfoCard
  // uses) and carried in the session, so the season page can send them
  // together with the selector in ONE message instead of two.
  const posterUrl = imageFrom([merged, info, item]) || await pagePoster(item?.url);
  const detailsText = detailText(merged, item, 'tv');
  setSession(c, { mode: 'tv_seasons', seasons: menu.seasons, title: merged.title, page: 0, posterUrl, detailsText });
  if (menu.seasons.length === 1) {
    // Single season: go straight to the episode page — it now carries
    // the poster + details + episode menu in ONE message, so no separate
    // details card is sent.
    return showEpisodePage(c, merged.title, menu.seasons, 0, 0);
  }
  return showSeasonPage(c, merged.title, menu.seasons, 0);
}
async function showSeasonPage(c, title, seasons, page = 0) {
  const pageSize = 9, start = page * pageSize;
  const visible = seasons.slice(start, start + pageSize);
  const choices = visible.map((season, index) => ({ type: 'season', seasonIndex: start + index }));
  if (start + pageSize < seasons.length) choices.push({ type: 'next', page: page + 1 });
  // Carry the poster + details forward so pagination ('More Seasons')
  // keeps sending the combined single message.
  const previous = getSession(c);
  setSession(c, { mode: 'tv_seasons', title, seasons, choices, page, posterUrl: previous?.posterUrl || '', detailsText: previous?.detailsText || '' });
  const labels = choices.map(choice => choice.type === 'next'
    ? '➡️ More Seasons'
    : `📺 Season ${seasons[choice.seasonIndex].season_no} — ${seasons[choice.seasonIndex].episodes.length} Episodes`);
  const detailsText = previous?.detailsText || '';
  const caption = detailsText
    ? detailsText + '\n\n📺 *Choose a season.*'
    : '*📺 ' + bold(title) + '*\n\nChoose a season.';
  return promptWithButtons(c, caption, labels, [], { image: previous?.posterUrl || undefined, buttonText: 'Select Season', sectionTitle: 'Available Seasons' });
}
async function showEpisodePage(c, title, seasons, seasonIndex, page = 0) {
  const season = seasons[seasonIndex];
  if (!season) return say(c, '*❌ Season not found.*');
  const pageSize = 8, start = page * pageSize;
  const visible = season.episodes.slice(start, start + pageSize);
  const choices = [];
  if (page === 0) choices.push({ type: 'bulk', seasonIndex });
  for (const episode of visible) choices.push({ type: 'episode', episode, seasonIndex });
  if (start + pageSize < season.episodes.length) choices.push({ type: 'next', seasonIndex, page: page + 1 });
  // Carry the poster + details forward so the episode list sends them
  // together with the selector in ONE message (poster + native menu),
  // and pagination ('More Episodes') keeps doing the same.
  const previous = getSession(c);
  setSession(c, { mode: 'tv_episodes', title, seasons, seasonIndex, season, choices, page, posterUrl: previous?.posterUrl || '', detailsText: previous?.detailsText || '' });
  const labels = choices.map(choice => choice.type === 'bulk'
    ? `📦 Season ${season.season_no} — All Episodes`
    : choice.type === 'next'
      ? '➡️ More Episodes'
      : `🎞️ Episode ${choice.episode.episode_no ?? '—'} — ${choice.episode.title || 'Select episode'}`);
  const pageCount = Math.max(1, Math.ceil(season.episodes.length / pageSize));
  const episodeText = '*📺 ' + bold(title) + ' — Season ' + clean(season.season_no, 12) + '*\n\nEpisodes ' + (start + 1) + '–' + Math.min(start + visible.length, season.episodes.length) + ' of ' + season.episodes.length + ' (Page ' + (page + 1) + '/' + pageCount + ').';
  const detailsText = previous?.detailsText || '';
  const caption = (page === 0 && detailsText)
    ? detailsText + '\n\n' + episodeText
    : episodeText;
  return promptWithButtons(c, caption, labels, [], { image: previous?.posterUrl || undefined, buttonText: 'Select Episode', sectionTitle: 'Season ' + season.season_no });
}
function optionPageUrl(option) {
  if (typeof option === 'string') return validPage(option) ? option : '';
  if (!option || typeof option !== 'object') return '';
  for (const candidate of [option.link, option.url, option.page_url, option.pageUrl, option.download_page, option.downloadPage, option.href]) {
    if (validPage(candidate)) return candidate;
  }
  return '';
}
function episodeQualityOptions(data) {
  const candidates = [
    data?.dl_links, data?.downloadLinks, data?.download_links,
    data?.qualities, data?.options, data?.links,
    data?.episode?.dl_links, data?.episode?.downloadLinks
  ];
  const source = candidates.find(value => Array.isArray(value) && value.length) || [];
  return source
    .filter(option => option && typeof option === 'object')
    .map(option => ({ ...option, link: optionPageUrl(option) }))
    .filter(option => validPage(option.link));
}
async function getEpisodeOptions(episode) {
  const episodeUrl = pageUrlOf(episode);
  if (!validPage(episodeUrl)) throw new Error('Invalid episode page URL');
  const data = await api('episode', { url: episodeUrl });
  const options = episodeQualityOptions(data);
  return { data, options };
}
async function openEpisode(c, episode, title) {
  const result = await getEpisodeOptions(episode);
  if (!result.options.length) return say(c, '*❌ No download qualities found for this episode.*');
  setSession(c, { mode: 'episode_quality', title: title || result.data.title || episode.title || 'Episode', episode, options: result.options });
  const lines = ['*╭━━〔 🎞️ SELECT EPISODE QUALITY 〕━━╮*', '', bold(result.data.title || episode.title || 'Episode'), '', 'Choose a resolution from the list below.'];
  return promptWithButtons(c, lines.join('\n'), result.options.slice(0, 10).map(option => `🎥 ${qualityLabel(option)} — ${sizeLabel(option) || 'File size unavailable'}`), [], { buttonText: 'Select Quality', sectionTitle: 'Download Options', buttons: true });
}
async function resolveDirect(option, type = 'episode') {
  const pageUrl = optionPageUrl(option);
  if (!validPage(pageUrl)) throw new Error('Invalid download page URL');
  const data = await api('download', { url: pageUrl, type });
  const candidates = [
    data?.dl_links, data?.downloadLinks, data?.download_links,
    data?.links, data?.downloads, data?.servers
  ];
  const source = candidates.find(Array.isArray) || [];
  const links = source.map(item => {
    if (typeof item === 'string') return { url: item, type: '' };
    return {
      ...item,
      url: item?.url || item?.link || item?.download_url || item?.downloadUrl || item?.direct_url || item?.directUrl || ''
    };
  }).filter(item => validDirect(item.url));
  const single = data?.downloadUrl || data?.download_url || data?.directUrl || data?.direct_url || data?.url;
  if (validDirect(single)) links.unshift({ url: single, type: 'direct' });
  if (!links.length) throw new Error('Download API did not return a valid direct media URL');
  const preferred = links.find(x => /direct/i.test(x.type || x.server || '')) || links[0];
  return {
    url: preferred.url,
    // Alternate links for the one-retry path in deliverSeason/downloadOne.
    alternates: links.filter(x => x.url !== preferred.url).map(x => x.url),
    // Batch 42: the API returns the literal string "Unknown" for name/size
    // on some downloads — sanitize it here so no "Unknown.mp4" or
    // "Size: Unknown" ever reaches a caption or a filename. An unknown
    // name falls back to '' — the callers construct a proper name from the
    // episode/movie context they hold (sendMedia / downloadOne).
    name: sanitizeCineSubzName(data.name || data.title, ''),
    size: sanitizeCineSubzSize(data.size || preferred.size, qualityLabel(option)),
    quality: qualityLabel(option)
  };
}
function deliveryReason(delivery) {
  if (!delivery) return 'Failed';
  if (delivery.tooLarge) return 'File exceeds 2 GB';
  if (delivery.badLink) return 'Download link did not return a video file';
  if (delivery.error) return clean(delivery.error.message || 'Failed', 100);
  return 'WhatsApp upload failed';
}
async function sendMedia(c, media, episode, index, total, seriesTitle = 'CineSubz Series', posterUrl = '') {
  const epNo = episode.episode_no ?? index + 1;
  const epTitle = clean(episode.title || 'Episode ' + epNo, 90);
  // A usable API name wins; "Unknown" (or the quality label itself, which
  // resolveDirect falls back to) is not a filename — construct one from the
  // series + episode, which is always known here.
  const stem = String(media?.name || '').replace(/\.mp4$/i, '').trim();
  const knownName = !isUnknownText(stem) && stem !== String(media?.quality || '').trim() ? stem : '';
  const constructed = clean(seriesTitle || 'CineSubz Series', 60) + ' - Episode ' + epNo + (epTitle && epTitle !== 'Episode ' + epNo ? ' - ' + clean(epTitle, 60) : '');
  const baseName = knownName || constructed;
  const fileName = clean(baseName + '.mp4', 150).replace(/[\\/:*?"<>|]/g, '_');
  // Size: label size first (resolveDirect already sanitized it); when the
  // data carries no size at all, fall back to the downloaded file's actual
  // bytes via a best-effort probe — never "Unknown".
  let sizeText = sanitizeCineSubzSize(media?.size, media?.quality);
  if (!sizeText && media?.url) {
    try { sizeText = formatCineSubzBytes((await probeCineSubzUrl(media.url)).bytes); } catch {}
  }
  const caption = '📺 *' + clean(seriesTitle || 'CineSubz Series', 100) + '*\n' +
    '🎞️ *Episode ' + epNo + ':* ' + epTitle + '\n' +
    '🎥 *Quality:* ' + clean(media.quality, 100) + '\n' +
    (sizeText ? '💾 *Size:* ' + clean(sizeText, 40) + '\n' : '') +
    (total > 1 ? '📦 *Episode:* ' + (index + 1) + '/' + total + '\n' : '') +
    FOOTER;
  // Try WhatsApp document delivery first. Large remote files can fail during
  // Baileys upload; preserve a usable download link instead of leaving the
  // user with only the "Preparing" status message.
  // The delivery result is returned (batch 42): callers must check
  // delivery.sent — a failed upload is NOT a sent episode.
  return await sendCineSubzVideo(c.sock, c.jid, c.m, { ...media, size: sizeText || media.size }, fileName, caption, posterUrl || imageFrom([episode]));
}
// One episode attempt: resolve (or reuse an alternate link from a previous
// attempt) + send. Returns { media, delivery }. Throws when the quality is
// unavailable or the resolve itself fails.
async function attemptEpisode(c, session, item, quality, i, total, prevMedia = null) {
  const option = selectEpisodeOption(item, quality);
  if (!option) throw new Error('selected quality ' + quality.label + ' is not available; skipped to avoid sending a different quality');
  let media;
  if (prevMedia?.alternates?.length) {
    media = { ...prevMedia, url: prevMedia.alternates[0], alternates: prevMedia.alternates.slice(1) };
  } else {
    media = await resolveDirect(option, 'episode');
  }
  const delivery = await sendMedia(c, media, item.episode, i, total, session.title, imageFrom([item.data, item.episode]));
  return { media, delivery };
}
async function downloadOne(c, session, option) {
  await react(c, '⬇️');
  const title = clean(session.title || option?.title || 'Episode', 140);
  const quality = clean(qualityLabel(option), 120);
  const size = sizeLabel(option);
  const statusLines = [
    '⏳ *PREPARING YOUR DOWNLOAD*',
    '',
    '🎬 *Title:* ' + title,
    '🎥 *Quality:* ' + quality,
    ...(size ? ['💾 *File size:* ' + clean(size, 30)] : []),
    '',
    '📤 Uploading the MP4 file to WhatsApp…',
    'Please wait while the upload is being completed.',
    '',
    FOOTER
  ];
  await say(c, statusLines.join('\n'));
  const type = session.mode === 'movie_quality' ? 'movie' : 'episode';
  // One attempt + one retry (alternate link first, else a fresh resolve).
  // Batch 42: a failed upload used to react ⬆️ as if it had sent.
  const sendOnce = async prevMedia => {
    const media = prevMedia?.alternates?.length
      ? { ...prevMedia, url: prevMedia.alternates[0], alternates: prevMedia.alternates.slice(1) }
      : await resolveDirect(option, type);
    if (session.mode === 'movie_quality') {
      const fileName = clean(String(sanitizeCineSubzName(media.name, session.title || 'CineSubz Movie')).replace(/\.mp4$/i, ''), 150) + '.mp4';
      const caption = '🎬 *' + clean(session.title, 120) + '*\n🎥 *Quality:* ' + clean(media.quality, 100) + '\n' + FOOTER;
      return { media, delivery: await sendCineSubzVideo(c.sock, c.jid, c.m, media, fileName, caption, imageFrom([session.detailData, session.detailData?.details, session.detailData?.movie, session.detailItem])) };
    }
    return { media, delivery: await sendMedia(c, media, session.episode, 0, 1, session.title, imageFrom([session.detailData, session.detailItem, session.episode])) };
  };
  let outcome;
  try { outcome = await sendOnce(null); } catch (error) { outcome = { media: null, delivery: null, error }; }
  if (!outcome.delivery?.sent && outcome.delivery?.tooLarge !== true) {
    try { outcome = await sendOnce(outcome.media); } catch (error) { outcome = { media: outcome.media, delivery: null, error }; }
  }
  // The lib already sent the honest failure text; the react must not claim
  // success for a file that never arrived.
  await react(c, outcome.delivery?.sent ? '⬆️' : '⚠️');
}
async function mapLimit(items, limit, worker) {
  const output = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      try { output[i] = await worker(items[i], i); }
      catch (error) { output[i] = { error: clean(error.message || 'Failed') }; }
    }
  }));
  return output;
}
function bulkQualityOptions(episodesWithOptions) {
  const sets = episodesWithOptions.map(item => new Set(item.options.map(qualityKey)));
  if (!sets.length) return [];
  // Only offer qualities that exist for every episode. Never advertise
  // a quality that would require silently downgrading individual episodes.
  const keys = [...sets[0]].filter(key => sets.every(set => set.has(key)));
  return keys.map(key => {
    const matching = episodesWithOptions.flatMap(item => item.options).find(option => qualityKey(option) === key);
    return { key, label: qualityLabel(matching), rank: qualityRank(matching) };
  }).sort((a, b) => b.rank - a.rank);
}
async function prepareSeason(c, session, seasonIndex) {
  const season = session.seasons?.[seasonIndex];
  if (!season) return say(c, '*❌ Season not found.*');
  await react(c, '📦');
  await say(c, '🔎 *Checking available qualities for Season ' + clean(season.season_no, 10) + '…*\n📺 Episodes: *' + season.episodes.length + '*');
  const episodeData = await mapLimit(season.episodes, 4, async episode => {
    try {
      const result = await getEpisodeOptions(episode);
      return { episode, data: result.data, options: result.options };
    } catch (error) {
      // Batch 42: keep the failed episode in the list (with its error) so
      // the delivery report totals the whole season and names it — the old
      // code dropped it here, so a missing episode was invisible.
      return { episode, error: clean(error.message || 'Failed') };
    }
  });
  const ready = episodeData.filter(x => x && !x.error && x.options.length);
  if (!ready.length) return say(c, '*❌ Could not find download qualities for this season.*');
  const qualities = bulkQualityOptions(ready);
  if (!qualities.length) return say(c, '*❌ No common download quality is available.*');
  // Batch 42: store the FULL episode list (including prepare-time failures)
  // — deliverSeason totals the whole season and retries the failed lookups.
  setSession(c, { mode: 'bulk_quality', title: session.title, season, episodeData, failedEpisodes: episodeData.length - ready.length, qualities });
  const lines = ['*╭━━〔 📦 SEASON QUALITY MENU 〕━━╮*', '', bold(session.title), '📺 *Season:* ' + bold(season.season_no), '🎞️ *Episodes ready:* ' + bold(ready.length + '/' + season.episodes.length), '', '*Choose quality for all episodes:*'];
  lines.push(numbered(qualities, q => '🎥 ' + bold(q.label)));
  lines.push('', '↪️ Tap a quality button or reply directly to THIS menu', '⚠️ Files will be sent one by one');
  return promptWithButtons(c, lines.join('\n'), qualities.map(q => `🎥 ${q.label}`), [], { buttons: true });
}
function selectEpisodeOption(item, quality) {
  // Exact quality only: no automatic downgrade to a lower resolution/source.
  return item.options.find(option => qualityKey(option) === quality.key) || null;
}
async function deliverSeason(c, session, quality) {
  const total = session.episodeData.length;
  const cancelKey = sessionKey(c);
  const startAt = Math.max(0, Math.min(total, Number(session.lastDelivered || session.cancelledAt || 0)));
  cancelledSeasons.delete(cancelKey);
  await react(c, '⬇️');
  await say(c, '📦 *Starting Season ' + clean(session.season.season_no, 10) + ' MP4 delivery…*\n🎥 Quality: ' + bold(quality.label) + '\n📺 Remaining files: *' + (total - startAt) + '/' + total + '*\n\nFiles are sent one by one. Keep the chat open.');
  let sent = 0, failed = [];
  for (let i = startAt; i < total; i++) {
    if (cancelledSeasons.has(cancelKey)) {
      setSession(c, { ...session, mode: 'bulk_quality', cancelledAt: i, sent });
      await say(c, '*⏹️ Season delivery cancelled.*\n✅ Sent: *' + sent + '/' + total + '*\nReply with the quality number again to resume from episode ' + (i + 1) + '.');
      return;
    }
    const item = session.episodeData[i];
    const epLabel = 'Episode ' + clean(item.episode.episode_no ?? i + 1, 8);
    // Prepare-time failure: retry the quality lookup once, here at delivery
    // time, before giving up on the episode.
    if (item.error && !item.options?.length) {
      try {
        const result = await getEpisodeOptions(item.episode);
        if (!result.options.length) throw new Error('No download qualities found for this episode');
        item.options = result.options; item.data = result.data; delete item.error;
      } catch (error) {
        failed.push(epLabel + ': could not load qualities (' + clean(error.message || 'Failed', 100) + ')');
        setSession(c, { ...session, mode: 'bulk_quality', sentSoFar: sent, lastDelivered: i + 1 });
        if (i < total - 1) await new Promise(resolve => setTimeout(resolve, 1200));
        continue;
      }
    }
    // One attempt + one retry (alternate link first, else a fresh resolve).
    // Batch 42: the old code counted sent++ unconditionally after
    // sendMedia(), so a failed upload was reported as sent and the episode
    // silently never arrived.
    let outcome;
    try { outcome = await attemptEpisode(c, session, item, quality, i, total); }
    catch (error) { outcome = { media: null, delivery: null, error }; }
    if (!outcome.delivery?.sent && outcome.delivery?.tooLarge !== true) {
      try { outcome = await attemptEpisode(c, session, item, quality, i, total, outcome.media); }
      catch (error) { outcome = { media: outcome.media, delivery: null, error }; }
    }
    if (outcome.delivery?.sent) {
      sent++;
      await react(c, '📤');
    } else {
      failed.push(epLabel + ': ' + (outcome.error ? clean(outcome.error.message || 'Failed', 100) : deliveryReason(outcome.delivery)));
    }
    // Persist progress so a cancelled/restarted delivery can resume (P7).
    setSession(c, { ...session, mode: 'bulk_quality', sentSoFar: sent, lastDelivered: i + 1 });
    // Small pause reduces WhatsApp upload throttling without slowing API lookups.
    if (i < total - 1) await new Promise(resolve => setTimeout(resolve, 1200));
  }
  await react(c, failed.length ? '⚠️' : '✅');
  const summary = ['*╭━━〔 📦 SEASON DELIVERY REPORT 〕━━╮*', '📺 *Season:* ' + bold(session.season.season_no), '🎥 *Quality:* ' + bold(quality.label), '✅ *Sent:* ' + bold(sent + '/' + total)];
  if (failed.length) summary.push('❌ *Failed:* ' + bold(failed.length), ...failed.slice(0, 15).map(x => '• ' + x));
  summary.push(FOOTER);
  await say(c, summary.join('\n'));
}
async function choose(c, number) {
  const session = getSession(c);
  if (!session) return false;
  if (session.mode === 'search') {
    const item = session.items[number - 1];
    if (!item) { await say(c, '*❌ Invalid result number.*'); return true; }
    await react(c, item.kind === 'tv' ? '📺' : '🎬');
    if (item.kind === 'tv') await openTv(c, item);
    else await openMovie(c, item);
    return true;
  }
  if (session.mode === 'tv_seasons') {
    const choice = session.choices[number - 1];
    if (!choice) { await say(c, '*❌ Invalid season selection.*'); return true; }
    if (choice.type === 'next') return showSeasonPage(c, session.title, session.seasons, choice.page);
    return showEpisodePage(c, session.title, session.seasons, choice.seasonIndex, 0);
  }
  if (session.mode === 'tv_episodes') {
    const choice = session.choices[number - 1];
    if (!choice) { await say(c, '*❌ Invalid episode selection.*'); return true; }
    if (choice.type === 'next') return showEpisodePage(c, session.title, session.seasons, choice.seasonIndex, choice.page);
    if (choice.type === 'bulk') return prepareSeason(c, session, choice.seasonIndex);
    await react(c, '🎞️');
    await openEpisode(c, choice.episode, session.title);
    return true;
  }
  if (session.mode === 'movie' && number === (session.detailRowIndex || 10)) { await sendInfoCard(c, session.detailData || {}, session.detailItem || { title: session.title }, 'movie'); return true; }
  if (session.mode === 'episode_quality' || session.mode === 'movie') {
    const option = session.options?.[number - 1] || session.links?.[number - 1];
    if (!option) { await say(c, '*❌ Invalid quality number.*'); return true; }
    await downloadOne(c, { ...session, mode: session.mode === 'movie' ? 'movie_quality' : session.mode }, option);
    return true;
  }
  if (session.mode === 'bulk_quality') {
    const quality = session.qualities[number - 1];
    if (!quality) { await say(c, '*❌ Invalid quality number.*'); return true; }
    await deliverSeason(c, session, quality);
    return true;
  }
  return false;
}
async function plainReply(c, text) {
  let value = String(text || '').trim();
  let state = getSession(c);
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
  if (!value) {
    value = message?.listResponseMessage?.singleSelectReply?.selectedRowId
      || message?.buttonsResponseMessage?.selectedButtonId
      || message?.templateButtonReplyMessage?.selectedId
      || '';
    if (!value && interactive?.paramsJson) {
      try {
        const params = JSON.parse(interactive.paramsJson);
        value = params.id || params.selectedId || params.row_id || params.rowId || params.selected_row_id || params.selectedRowId || params.button_id || params.buttonId || params.selection_id || params.selectionId || '';
      } catch {}
    }
  }
  value = String(value || '').trim();
  const contextInfo = message?.extendedTextMessage?.contextInfo
    || message?.imageMessage?.contextInfo
    || message?.videoMessage?.contextInfo
    || message?.documentMessage?.contextInfo
    || message?.listResponseMessage?.contextInfo
    || message?.buttonsResponseMessage?.contextInfo
    || message?.templateButtonReplyMessage?.contextInfo
    || message?.interactiveResponseMessage?.contextInfo
    || {};
  const repliedTo = contextInfo.stanzaId;

  if (/^cancel$/i.test(value)) {
    if (state && state.mode === 'bulk_quality') {
      cancelledSeasons.add(sessionKey(c));
      await say(c, '*⏹️ Cancelling season delivery…*');
      return true;
    }
    return false;
  }

  // Native-flow button IDs carry the active flow ID. Numeric replies still
  // require the exact current menu message, preventing stale selections.
  const buttonMatch = value.match(/^cz:(\d+):(\d{1,3})$/);
  let selectedNumber = 0;
  let selectedFlowId = 0;
  if (buttonMatch) {
    selectedFlowId = Number(buttonMatch[1]);
    state = getMenuFlow(c, selectedFlowId) || state;
    if (!state || selectedFlowId !== state.flowId) return false;
    selectedNumber = Number(buttonMatch[2]);
  } else {
    if (!/^\d{1,3}$/.test(value)) return false;
    const menuState = getMenuFlowByPrompt(c, repliedTo);
    if (menuState) state = menuState;
    if (!state || !state.promptId || repliedTo !== state.promptId) return false;
    selectedFlowId = state.flowId;
    selectedNumber = Number(value);
  }
  if (!state || state.busy || getMenuFlow(c, selectedFlowId)?.busy) return true;

  updateMenuFlow(c, selectedFlowId, { busy: true });
  setSession(c, { ...state, busy: true });
  try {
    return await choose(c, selectedNumber);
  } catch (error) {
    console.error('[CINESUBZ REPLY]', error?.stack || error);
    await react(c, '⚠️');
    await say(c, '*❌ CineSubz error:* ' + bold(error.message || 'Unknown error'));
    return true;
  } finally {
    updateMenuFlow(c, selectedFlowId, { busy: false });
    const current = getSession(c);
    if (current?.flowId === selectedFlowId && current.busy) setSession(c, { ...current, busy: false });
  }
}
export default {
  name: 'cinesubz',
  aliases: ['cz', 'cs', 'cinesearch'],
  desc: 'CineSubz movies, TV seasons, quality selection and MP4 document downloads',
  category: 'movie',
  ownerOnly: true,
  async onMessage(context) { return plainReply(context, context.text); },
  async run(c) {
    const raw = String(c.text || '').trim();
    const parts = raw.split(/\s+/).filter(Boolean);
    const first = (parts[0] || '').toLowerCase();
    try {
      await react(c, '🔎');
      if (!KEY) throw new Error('The MOCHI_API_KEY secret is not configured in the hosting environment.');
      if (!raw || first === 'help') {
        return say(c, '*🎬 CINESUBZ COMMANDS*\n\n*.cz Movie Name* — Search movies and TV series\n*.cz tv Series Name* — Search TV series\n*.cz movie Movie Name* — Search movies only\n\n📺 Select a season or episode by number\n🎥 Select quality by number\n📥 MP4 files are sent directly to WhatsApp\n\n' + FOOTER);
      }
      if (first === 'movie' || first === 'movies') return search(c, parts.slice(1).join(' '), 'movies');
      if (['tv', 'show', 'tvshow'].includes(first)) return search(c, parts.slice(1).join(' '), 'tvshows');
      if (/^\d+$/.test(first)) return choose(c, Number(first));
      return search(c, raw, 'all');
    } catch (error) {
      console.error('[CINESUBZ]', error?.stack || error);
      await react(c, '⚠️');
      return say(c, '*❌ CineSubz error:* ' + bold(error.message || 'Unknown error'));
    }
  }
};