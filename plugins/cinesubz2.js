// Zero MD — CineSubz v1.1.0 API plugin
// Separate command: .cz2 | Does not modify the legacy .cz plugin.
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCineSubzVideo, sanitizeCineSubzSize } from '../lib/cinesubz-delivery.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const BASE = 'https://cz-dnuz.vercel.app';
const API_KEY = process.env.CINESUBZ_API_KEY || '';
const TTL = 30 * 60 * 1000;
const sessions = new Map();
let sequence = 0;
// One footer for every .cz2 card/message (batch 15 rebrand): the repeated
// '✦ Zero MD' body lines are gone — the message footer carries it, and
// plain-text messages carry this line instead.
const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';

const clean = (value, max = 180) => String(value ?? '')
  .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
  .replace(/&#8217;|&#039;/g, "'")
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);
const bold = value => '*' + clean(value, 300) + '*';
const say = (c, text) => c.reply(text);
async function react(c, emoji) {
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(c.sock, c.jid, c.m.key); return; }
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}
const sessionKey = c => getPluginSessionKey(c);

function getSession(c) {
  const key = sessionKey(c);
  const value = sessions.get(key);
  if (!value || Date.now() - value.at > TTL) {
    sessions.delete(key);
    return null;
  }
  value.at = Date.now();
  return value;
}
function setSession(c, value) {
  // Keep the current flow's id on stage transitions — minting a new id on
  // every call was the second-tap bug (menu buttons carry the old id).
  // A new id is generated only for a genuinely new search (no id passed).
  const id = Number.isInteger(value?.id) ? value.id : ++sequence;
  sessions.set(sessionKey(c), { ...value, id, at: Date.now() });
  if (sessions.size > 800) {
    const oldest = [...sessions.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 150);
    for (const [key] of oldest) sessions.delete(key);
  }
}
// Fields every menu of a flow needs: a tap on an older menu must still
// resolve its own items even after the session moved on to a later stage.
function keepFlow(c) {
  const s = getSession(c) || {};
  return { items: s.items, seasons: s.seasons, season: s.season, choices: s.choices };
}
async function prompt(c, text) {
  const session = getSession(c);
  const id = session?.id;
  const sent = await say(c, text);
  const current = getSession(c);
  if (current && current.id === id) {
    sessions.set(sessionKey(c), { ...current, promptId: sent?.key?.id || null, at: Date.now() });
  }
  return sent;
}

async function api(endpoint, params = {}, { keyRequired = true, timeout = 60000 } = {}) {
  if (keyRequired && !API_KEY) {
    throw new Error('The CINESUBZ_API_KEY GitHub Secret is not configured. Go to GitHub → Settings → Secrets and variables → Actions.');
  }
  const url = new URL(BASE + endpoint);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const headers = { Accept: 'application/json', 'User-Agent': 'GOD-VOIP-MD-CineSubz2/1.1.0' };
  if (keyRequired) headers['x-api-key'] = API_KEY;
  let response;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(timeout), redirect: 'follow' });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timed? ?out|abort/i.test(error?.message || '')) {
        throw new Error('CineSubz API timeout (' + Math.round(timeout / 1000) + 's) at ' + endpoint + '. The API server is slow; try again shortly.');
      }
      throw error;
    }
    if (![500, 502, 503, 504].includes(response.status) || attempt === 2) break;
    await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
  }
  const raw = await response.text();
  let body;
  try { body = JSON.parse(raw); } catch { throw new Error('The CineSubz API did not return a valid JSON response (HTTP ' + response.status + ').'); }
  if (!response.ok || body?.success === false || body?.status === false || body?.error) {
    const message = body?.message || body?.error?.message || body?.error || 'API request failed';
    throw new Error(clean(message, 220) + ' (HTTP ' + response.status + ')');
  }
  return body;
}
function rootData(body) {
  return body?.data ?? body?.result ?? body?.results ?? body;
}
function objectsDeep(value, output = [], depth = 0, seen = new Set()) {
  if (!value || typeof value !== 'object' || depth > 7 || seen.has(value)) return output;
  seen.add(value);
  if (!Array.isArray(value)) output.push(value);
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    if (child && typeof child === 'object') objectsDeep(child, output, depth + 1, seen);
  }
  return output;
}
function arraysByKeys(value, keys) {
  const wanted = new Set(keys.map(x => x.toLowerCase()));
  for (const object of objectsDeep(value)) {
    for (const [key, child] of Object.entries(object)) {
      if (wanted.has(key.toLowerCase()) && Array.isArray(child) && child.length) return child;
    }
  }
  return [];
}
function firstText(objects, keys) {
  for (const object of objects) {
    if (!object || typeof object !== 'object') continue;
    for (const key of keys) {
      const value = object[key];
      if (typeof value === 'string' || typeof value === 'number') {
        if (String(value).trim()) return String(value);
      }
    }
  }
  return '';
}
function safeHttp(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return '';
    const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ip) {
      const [a, b] = ip.slice(1).map(Number);
      if (ip.slice(1).some(n => n > 255) || a === 0 || a === 10 || a === 127 ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || a >= 224) return '';
    }
    return url.toString();
  } catch { return ''; }
}
function pageUrl(item) {
  if (typeof item === 'string') return safeHttp(item);
  if (!item || typeof item !== 'object') return '';
  for (const key of ['page_url', 'pageUrl', 'detail_url', 'detailUrl', 'episode_url', 'episodeUrl', 'download_page', 'downloadPage', 'href', 'link', 'url']) {
    const url = safeHttp(item[key]);
    if (url) return url;
  }
  return '';
}
function titleOf(item) {
  return clean(firstText([item], ['title', 'name', 'show_title', 'movie_title', 'original_title']) || 'Untitled', 150);
}
function normaliseRecords(list, kind) {
  const seen = new Set();
  return list.map(item => {
    if (typeof item === 'string') return { title: item, url: safeHttp(item), kind };
    const url = pageUrl(item);
    return { ...item, title: titleOf(item), url, kind };
  }).filter(item => item.url && !seen.has(item.url) && seen.add(item.url)).slice(0, 15);
}
function searchRecords(data) {
  const movies = normaliseRecords(arraysByKeys(data, ['movies', 'movie_results', 'movieResults']), 'movie');
  const shows = normaliseRecords(arraysByKeys(data, ['tvshows', 'tv_shows', 'shows', 'series', 'tv_results']), 'tv');
  if (movies.length || shows.length) return { movies, shows };
  const generic = Array.isArray(data) ? data : arraysByKeys(data, ['results', 'items', 'data', 'list']);
  const records = normaliseRecords(generic, 'movie');
  return {
    movies: records.filter(x => !/tv|series|show/i.test(String(x.type || x.category || ''))),
    shows: records.filter(x => /tv|series|show/i.test(String(x.type || x.category || '')))
  };
}
function qualityName(item) {
  if (typeof item === 'string') return clean(item, 120);
  return clean(firstText([item], ['quality', 'label', 'name', 'resolution', 'title', 'type', 'info']) || 'Available quality', 120);
}
function qualityKey(item) {
  const label = qualityName(item);
  const match = label.match(/(2160|1440|1080|720|576|480|360|240)\s*p?/i);
  return match ? match[1] + 'p' : label.toLowerCase();
}
function sizeOf(item) {
  if (!item || typeof item !== 'object') return '';
  const direct = firstText([item], ['file_size', 'filesize', 'size', 'fileSize', 'filesize_text']);
  if (direct) return clean(direct, 40);
  const bytes = Number(item.size_bytes || item.bytes || item.content_length || 0);
  if (bytes > 0) return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  return '';
}
function directUrlFrom(data) {
  const keys = ['direct_url', 'directUrl', 'mp4_url', 'mp4Url', 'cdn_url', 'cdnUrl', 'download_url', 'downloadUrl', 'file_url', 'fileUrl', 'src'];
  for (const object of objectsDeep(data)) {
    for (const key of keys) {
      const url = safeHttp(object[key]);
      if (url && (/\.(mp4|m4v)(?:$|[?#])/i.test(url) || /cdn|storage|stream|media/i.test(new URL(url).hostname))) return url;
    }
  }
  for (const object of objectsDeep(data)) {
    for (const key of ['url', 'link', 'href']) {
      const url = safeHttp(object[key]);
      if (url && /\.(mp4|m4v)(?:$|[?#])/i.test(url)) return url;
    }
  }
  return '';
}
function qualityRecords(data) {
  const list = Array.isArray(data) ? data : arraysByKeys(data, ['qualities', 'downloads', 'download_options', 'downloadOptions', 'options', 'links', 'servers', 'players', 'files']);
  const seen = new Set();
  return list.map(item => {
    if (typeof item === 'string') return { quality: item, url: safeHttp(item) };
    return {
      ...item,
      quality: qualityName(item),
      url: pageUrl(item),
      size: sizeOf(item)
    };
  }).filter(item => (item.url || item.quality) && !seen.has(qualityKey(item)) && seen.add(qualityKey(item))).slice(0, 20);
}
function seasonRecords(data) {
  const seasons = arraysByKeys(data, ['seasons']);
  return seasons.map((season, index) => {
    const episodes = arraysByKeys(season, ['episodes', 'items', 'results']);
    return {
      ...season,
      number: firstText([season], ['season_number', 'season_no', 'season', 'number']) || String(index + 1),
      title: titleOf(season),
      episodes: episodes.map((episode, i) => ({
        ...episode,
        number: firstText([episode], ['episode_number', 'episode_no', 'number']) || String(i + 1),
        title: titleOf(episode),
        url: pageUrl(episode)
      })).filter(ep => ep.url)
    };
  }).filter(season => season.episodes.length);
}
function numbered(list, render) {
  return list.map((item, index) => '*' + (index + 1) + '.* ' + render(item)).join('\n');
}
function posterFrom(item) {
  const keys = ['poster', 'poster_url', 'posterUrl', 'image', 'image_url', 'imageUrl', 'thumbnail', 'thumbnail_url', 'thumbnailUrl', 'cover', 'cover_url'];
  for (const object of objectsDeep(item)) {
    for (const key of keys) {
      const value = object?.[key];
      const candidate = typeof value === 'string' ? value : value?.url || value?.src || '';
      const url = safeHttp(candidate);
      if (url && !/\.(mp4|mkv|mp3|zip|pdf)(?:$|[?#])/i.test(url)) return url;
    }
  }
  return '';
}
async function promptWithButtons(c, text, labels = [], cards = [], options = {}) {
  const session = getSession(c), id = session?.id;
  const sections = Array.isArray(options.sections) ? options.sections.map(section => ({ title: clean(section.title, 40), rows: (section.rows || []).slice(0, 10).map((row, index) => ({ id: row.id, title: clean(String(index + 1) + '. Select', 24), description: clean([row.title, row.description].filter(Boolean).join(' • '), 72) })) })).filter(section => section.rows.length) : [];
  const rows = labels.slice(0, 10).map((label, index) => {
    const value = String(label).replace(/^\d+\.\s*/, ''), parts = value.split(' — ');
    // Menu kind in the row id: a tap routes by the menu it came from, not
    // by the session's current mode (see replySelection).
    return { id: 'cz2:' + id + ':' + (options.menuKind || 'pick') + ':' + (index + 1), title: clean((index + 1) + '. ' + parts[0], 24), description: clean(parts.slice(1).join(' — ') || value, 72) };
  });
  const nativeFlow = sections.length ? [{ text: options.buttonText || 'Select Title', sections }] : rows.length ? [{ text: options.buttonText || 'Select Title', sections: [{ title: options.sectionTitle || 'Available Options', rows }] }] : [];
  const payload = { ...(options.image ? { image: { url: options.image }, caption: text } : { text }), footer: FOOTER, ...(nativeFlow.length ? { nativeFlow } : {}), ...(cards.length ? { cards: cards.slice(0, 10) } : {}) };
  let sent;
  try { sent = await c.sock.sendMessage(c.jid, payload, { quoted: c.m }); }
  catch (error) {
    console.warn('[CINESUBZ2 MENU] Interactive payload unavailable; sending numbered fallback:', clean(error.message, 120));
    const optionRows = sections.length ? sections.flatMap(section => section.rows) : rows;
    const optionsText = optionRows.map((row, index) =>
      (index + 1) + '. ' + row.title + (row.description ? ' — ' + row.description : '')
    );
    sent = await c.sock.sendMessage(c.jid, { text: [text, '', ...optionsText, '', 'Reply with the number to select.'].join('\n'), footer: FOOTER }, { quoted: c.m });
  }
  const current = getSession(c); if (current && current.id === id) sessions.set(sessionKey(c), { ...current, promptId: sent?.key?.id || null, at: Date.now() });
  return sent;
}
function searchMenu(query, movies, shows) {
  return ['*╭━━〔 🎬 CINESUBZ 2 SEARCH 〕━━╮*', '', '🔎 *Search:* ' + bold(query), '📦 *Results:* ' + bold(movies.length + shows.length), '', 'Choose a title from the native list below.', '⏳ Expires in 30 minutes'].join('\n');
}
async function search(c, query, filter = 'all', page = 1) {
  if (!query && filter === 'all') return say(c, 'Usage: *.cz2 movie name*');
  const params = { page }; if (query) params.q = query;
  const endpoint = filter === 'movies' ? '/api/movies' : filter === 'tvshows' ? '/api/tvshows' : filter.startsWith('genre:') ? '/api/genre/' + encodeURIComponent(filter.slice(6)) : '/api/search';
  const body = await api(endpoint, params), { movies, shows } = searchRecords(rootData(body));
  const items = [...movies, ...shows].slice(0, 10);
  if (!items.length) return say(c, '*😕 No results. Try another search.*');
  setSession(c, { mode: 'results', items });
  const labels = items.map((item, index) => (index + 1) + '. ' + (item.kind === 'tv' ? '📺 ' : '🎬 ') + item.title);
  const visibleMovies = items.filter(item => item.kind === 'movie'), visibleShows = items.filter(item => item.kind === 'tv');
  const current = getSession(c);
  const sections = [{ title: '🎬 MOVIES', rows: visibleMovies.map(item => ({ id: 'cz2:' + current.id + ':results:' + (items.indexOf(item) + 1), title: item.title, description: item.year ? String(item.year) : 'Movie' })) }, { title: '📺 TV SERIES', rows: visibleShows.map(item => ({ id: 'cz2:' + current.id + ':results:' + (items.indexOf(item) + 1), title: item.title, description: 'TV Series' })) }];
  return promptWithButtons(c, searchMenu(query || (filter === 'movies' ? 'Movies' : filter === 'tvshows' ? 'TV Shows' : filter.slice(6)), visibleMovies, visibleShows), [], [], { image: 'https://file.dnuz.top/f2fuok.jpeg', buttonText: 'Select Title', sections });
}
async function openDetails(c, item) {
  const flowId = getSession(c)?.id; // stage transitions keep this flow's id
  const body = await api('/api/detail', { url: item.url, resolveDownloads: 'true' }, { timeout: 90000 });
  const data = rootData(body), objects = objectsDeep(data);
  const title = firstText(objects, ['title', 'name']) || item.title;
  const year = firstText(objects, ['year', 'release_year', 'release_date', 'releaseDate']);
  const rating = firstText(objects, ['imdb_rating', 'rating', 'imdbRating', 'vote_average']);
  const overview = firstText(objects, ['overview', 'description', 'plot', 'synopsis']);
  const posterRaw = firstText(objects, ['poster', 'poster_url', 'posterUrl', 'image', 'image_url', 'thumbnail']);
  const poster = safeHttp(posterRaw) || 'https://file.dnuz.top/f2fuok.jpeg';
  const lines = ['*╭━━〔 🎬 CINESUBZ 2 DETAILS 〕━━╮*', '', bold(title)];
  if (year) lines.push('📅 *Year:* ' + clean(year, 40));
  if (rating) lines.push('⭐ *Rating:* ' + clean(rating, 30));
  const overviewText = clean(overview, 900);
  const noisyOverview = /online\s*watch|direct\s*download|telegram\s*download|\\?\s*(?:quality|season|episode)/i.test(overviewText);
  if (overviewText && !noisyOverview) lines.push('', '📝 *Overview:*', overviewText.slice(0, 600));
  const language = firstText(objects, ['language', 'audio_language', 'subtitle_language']);
  const duration = firstText(objects, ['duration', 'runtime', 'episode_runtime']);
  const status = firstText(objects, ['status', 'series_status']);
  const genres = firstText(objects, ['genres', 'genre', 'category']);
  const seasonCount = firstText(objects, ['total_seasons', 'season_count', 'number_of_seasons']);
  if (duration) lines.push('⏱️ *Duration:* ' + clean(duration, 50));
  if (language) lines.push('🌐 *Language:* ' + clean(language, 60));
  if (genres) lines.push('🎭 *Genre:* ' + clean(Array.isArray(genres) ? genres.join(', ') : genres, 100));
  if (status) lines.push('📌 *Status:* ' + clean(status, 50));
  if (item.kind === 'tv' && seasonCount) lines.push('📚 *Seasons:* ' + clean(seasonCount, 20));
  let qualities = [];
  if (item.kind !== 'tv') {
    qualities = qualityRecords(data);
    if (!qualities.length) {
      for (const endpoint of ['/api/qualities', '/api/all-downloads', '/api/player', '/api/player-resolveall']) {
        try { const fallback = await api(endpoint, { url: item.url }); qualities = qualityRecords(rootData(fallback)); if (qualities.length) break; }
        catch (error) { console.error('[CINESUBZ2 QUALITY DISCOVERY]', endpoint, clean(error.message, 140)); }
      }
    }
    if (qualities.length) {
      qualities = qualities.slice(0, 9);
      lines.push('', '*⬇️ SELECT DOWNLOAD QUALITY*', 'Choose a resolution from the list below.');
      setSession(c, { ...keepFlow(c), id: flowId, mode: 'qualities', title, sourceUrl: item.url, qualities, detailText: lines.join('\n'), detailPoster: poster, hasDetailsOption: true });
    } else lines.push('', '❌ Download qualities are not available.');
  }
  const session = getSession(c);
  const rows = item.kind !== 'tv' && qualities.length
    ? [...qualities.map((q, i) => ({ id: 'cz2:' + session.id + ':quality:' + (i + 1), title: clean('🎥 ' + q.quality, 24), description: clean(q.size || 'File size unavailable', 72) })), { id: 'cz2:' + session.id + ':details', title: 'ℹ️ Movie Details Card', description: 'View full movie information' }]
    : [];
  const nativeFlow = rows.length ? [{ text: 'Select Quality', sections: [{ title: 'Download Options', rows }] }] : [];
  let sent;
  try { sent = await c.sock.sendMessage(c.jid, { image: { url: poster }, caption: lines.join('\n'), footer: FOOTER, ...(nativeFlow.length ? { nativeFlow } : {}) }, { quoted: c.m }); }
  catch (error) { sent = await c.sock.sendMessage(c.jid, { text: lines.join('\n'), footer: FOOTER, ...(nativeFlow.length ? { nativeFlow } : {}) }, { quoted: c.m }); }
  const current = getSession(c);
  if (current && sent?.key?.id) sessions.set(sessionKey(c), { ...current, promptId: sent.key.id, at: Date.now() });
  if (item.kind === 'tv') {
    const seasons = seasonRecords(data);
    if (!seasons.length) return say(c, '*❌ This series has no seasons/episodes in the API response.*');
    setSession(c, { ...keepFlow(c), id: flowId, mode: 'tv', title, seasons, choices: seasons });
    const currentTv = getSession(c);
    const rows = seasons.slice(0, 10).map((season, index) => ({ id: 'cz2:' + currentTv.id + ':season:' + (index + 1), title: 'Season ' + clean(season.number, 8), description: season.episodes.length + ' Episodes' }));
    return promptWithButtons(c, '*📺 ' + bold(title) + '*\n\nChoose a season to view its episodes.', [], [], { buttonText: 'Select Season', sections: [{ title: '📺 SEASONS', rows }] });
  }
  return true;
}
function qualityMenu(title, qualities) {
  return ['*╭━━〔 🎥 SELECT QUALITY 〕━━╮*', '', bold(title), '', 'Choose a resolution from the list below.'].join('\n');
}
async function episodeQualities(c, episode, title) {
  const body = await api('/api/episode', { url: episode.url }, { timeout: 60000 });
  let qualities = qualityRecords(rootData(body));
  if (!qualities.length) {
    for (const endpoint of ['/api/qualities', '/api/player', '/api/player-resolveall', '/api/all-downloads']) {
      try { const fallback = await api(endpoint, { url: episode.url }); qualities = qualityRecords(rootData(fallback)); if (qualities.length) break; }
      catch (error) { console.error('[CINESUBZ2 EPISODE QUALITY]', endpoint, clean(error.message, 140)); }
    }
  }
  if (!qualities.length) return say(c, '*❌ No qualities for this episode.*');
  setSession(c, { ...keepFlow(c), id: getSession(c)?.id, mode: 'qualities', title: title + ' — S' + (episode.seasonNumber || '') + 'E' + episode.number, sourceUrl: episode.url, qualities: qualities.slice(0, 10) });
  return promptWithButtons(c, qualityMenu(episode.title, qualities), qualities.slice(0, 10).map(q => '🎥 ' + q.quality + ' — ' + (q.size || 'File size unavailable')), [], { buttonText: 'Select Quality', sectionTitle: 'Download Options', menuKind: 'quality' });
}
async function resolveSelected(c, session, selected) {
  const quality = selected.quality || qualityName(selected);
  const source = selected.url || session.sourceUrl;
  if (!source) throw new Error('Quality source URL not found.');
  // Use the selected quality exactly; never silently fall back to a lower resolution.
  const params = { url: source, quality };
  let body = await api('/api/player-resolve', params);
  let direct = directUrlFrom(rootData(body));
  if (!direct) {
    body = await api('/api/player', params);
    direct = directUrlFrom(rootData(body));
  }
  if (!direct) {
    body = await api('/api/player-resolveall', { url: source });
    const options = qualityRecords(rootData(body));
    const exact = options.find(item => qualityKey(item) === qualityKey(selected));
    if (exact) direct = directUrlFrom(exact) || safeHttp(exact.url);
  }
  if (!direct) {
    body = await api('/api/download', { url: source });
    direct = directUrlFrom(rootData(body));
  }
  if (!direct) throw new Error('The API did not return a direct MP4 link for the selected quality ' + quality + '.');
  // Batch 42: a literal "Unknown" size from the API must never reach the
  // caption — fall back to the size in the quality label, else ''.
  return { url: direct, quality, size: sanitizeCineSubzSize(selected.size || sizeOf(selected), selected.quality || qualityName(selected)), name: clean(session.title || 'CineSubz Video', 100) };
}
async function sendSelected(c, session, selected) {
  await say(c, '⏳ *' + bold(session.title) + '*\n🎥 Quality: ' + bold(selected.quality) + '\n🔗 Resolving direct MP4 link…');
  const media = await resolveSelected(c, session, selected);
  const fileName = clean(media.name, 90).replace(/[\\/:*?"<>|]/g, '_') + '.mp4';
  const caption = '🎬 *' + clean(session.title, 140) + '*\n🎥 *Quality:* ' + clean(media.quality, 100) +
    (media.size ? '\n💾 *Size:* ' + clean(media.size, 50) : '') + '\n' + FOOTER;
  // Batch 42: the old code reacted ⬆️ even when the upload failed — the lib
  // already sent the honest failure text, so the react must match the result.
  const delivery = await sendCineSubzVideo(c.sock, c.jid, c.m, media, fileName, caption, session.detailPoster || posterFrom(session));
  await react(c, delivery.sent ? '⬆️' : '⚠️');
  return delivery;
}
// One season-episode attempt: resolve + send. Batch 42 retry target.
async function attemptEpisodeDelivery(c, session, entry, quality) {
  const exact = entry.qualities.find(item => qualityKey(item) === qualityKey(quality));
  if (!exact) throw new Error('Selected quality is unavailable; no downgrade made.');
  const episodeSession = { title: session.title + ' — S' + session.season.number + 'E' + entry.episode.number, sourceUrl: exact.url || entry.episode.url };
  const media = await resolveSelected(c, episodeSession, exact);
  const filename = clean(episodeSession.title, 90).replace(/[\\/:*?"<>|]/g, '_') + '.mp4';
  const delivery = await sendCineSubzVideo(c.sock, c.jid, c.m, media, filename, '📺 *' + clean(session.title, 120) + '*\n🎞️ Episode: ' + clean(entry.episode.number, 8) + '\n🎥 Quality: ' + clean(media.quality, 80) + '\n' + FOOTER, session.detailPoster || posterFrom(entry.episode));
  return delivery;
}
async function prepareSeason(c, session, season) {
  const list = season.episodes;
  const lines = ['*📦 Checking Season ' + clean(season.number, 8) + ' qualities…*'];
  await say(c, lines.join('\n'));
  const prepared = [];
  for (const episode of list) {
    try {
      const body = await api('/api/episode', { url: episode.url }, { timeout: 60000 });
      const qualities = qualityRecords(rootData(body));
      if (qualities.length) prepared.push({ episode, qualities });
    } catch (error) {
      console.error('[CINESUBZ2 EPISODE]', clean(error.message, 160));
    }
  }
  if (!prepared.length) return say(c, '*❌ No download qualities found for this season.*');
  const common = prepared[0].qualities.filter(q => prepared.every(entry => entry.qualities.some(other => qualityKey(other) === qualityKey(q))));
  if (!common.length) return say(c, '*❌ No common quality for all episodes.*');
  setSession(c, { ...keepFlow(c), id: getSession(c)?.id, mode: 'bulk', title: session.title, season, prepared, qualities: common });
  return promptWithButtons(c, qualityMenu(session.title + ' — Season ' + season.number, common), common.slice(0, 10).map(q => '🎥 ' + q.quality + ' — ' + (q.size || 'File size unavailable')), [], { buttonText: 'Select Quality', sectionTitle: 'Download Options', menuKind: 'bulkquality' });
}
async function deliverSeason(c, session, quality) {
  let sent = 0;
  const failed = [];
  await say(c, '📦 *Season ' + clean(session.season.number, 8) + ' delivery starting…*\n🎥 Quality: ' + bold(quality.quality) + '\n📺 Episodes: ' + session.prepared.length);
  for (const entry of session.prepared) {
    // Batch 42: one attempt + one retry of the WHOLE attempt (resolve +
    // send); a too-large file is never retried.
    let delivery = null, lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        delivery = await attemptEpisodeDelivery(c, session, entry, quality);
        if (delivery.sent || delivery.tooLarge) break;
      } catch (error) {
        lastError = error;
        delivery = null;
      }
    }
    if (delivery?.sent) sent++;
    else if (delivery) failed.push('E' + entry.episode.number + ': ' + (delivery.tooLarge ? 'File exceeds 2 GB' : delivery.badLink ? 'Download link did not return a video file' : 'WhatsApp upload failed'));
    else failed.push('E' + entry.episode.number + ': ' + clean(lastError?.message || 'Failed', 120));
  }
  const report = ['*📦 SEASON DELIVERY REPORT*', '🎥 Quality: ' + bold(quality.quality), '✅ Sent: ' + sent + '/' + session.prepared.length];
  if (failed.length) report.push('❌ Failed: ' + failed.length, ...failed.slice(0, 12).map(x => '• ' + x));
  report.push(FOOTER);
  await react(c, '⬆️');
  await say(c, report.join('\n'));
}
async function showEpisodePage(c, session, page = 0) {
  const pageSize = 8;
  const start = page * pageSize;
  const pageEpisodes = session.season.episodes.slice(start, start + pageSize);
  const choices = [
    ...(page === 0 ? [{ type: 'bulk', season: session.season }] : []),
    ...pageEpisodes.map(episode => ({ type: 'episode', episode, season: session.season }))
  ];
  const hasNext = start + pageSize < session.season.episodes.length;
  if (hasNext) choices.push({ type: 'next', page: page + 1 });
  setSession(c, { ...keepFlow(c), id: getSession(c)?.id, mode: 'tv_episodes', title: session.title, season: session.season, choices, page });
  const current = getSession(c);
  const rows = choices.map((choice, index) => choice.type === 'bulk'
    ? { id: 'cz2:' + current.id + ':bulk:' + (index + 1), title: '📦 All Episodes', description: 'Download complete season' }
    : choice.type === 'next'
      ? { id: 'cz2:' + current.id + ':next:' + (index + 1), title: '➡️ More Episodes', description: 'Continue to next episode list' }
      : { id: 'cz2:' + current.id + ':episode:' + (index + 1), title: 'Episode ' + clean(choice.episode.number, 8), description: clean(choice.episode.title || 'Select episode', 70) });
  return promptWithButtons(c, '*📺 ' + bold(session.title) + ' — Season ' + clean(session.season.number, 8) + '*\n\nChoose an episode or download the complete season.', [], [], { buttonText: 'Select Episode', sections: [{ title: '🎞️ EPISODES ' + (page + 1), rows }] });
}
async function choose(c, number, kind = null) {
  const session = getSession(c);
  if (!session) return false;
  await react(c, '⬇️');
  // Route by the menu kind named in the button id when present; a plain
  // typed number (or an old-style id) still routes by the current mode
  // (latest menu), as before.
  const route = kind === 'results' ? 'results'
    : kind === 'season' ? 'tv'
    : kind === 'episode' || kind === 'bulk' || kind === 'next' ? 'tv_episodes'
    : kind === 'quality' ? 'qualities'
    : kind === 'bulkquality' ? 'bulk'
    : kind === 'details' ? 'details'
    : session.mode;
  if (route === 'details') {
    const caption = (session.detailText || ('*🎬 ' + bold(session.title) + '*')) + '\n\n' + FOOTER;
    await c.sock.sendMessage(c.jid, { image: { url: session.detailPoster || 'https://file.dnuz.top/f2fuok.jpeg' }, caption }, { quoted: c.m });
    return true;
  }
  if (route === 'results') {
    const item = session.items?.[number - 1];
    if (!item) return say(c, '*❌ Invalid result number.*'), true;
    await openDetails(c, item);
    return true;
  }
  if (route === 'tv') {
    const season = session.seasons?.[number - 1];
    if (!season) return say(c, '*❌ Invalid season number.*'), true;
    return showEpisodePage(c, { title: session.title, season }, 0);
  }
  if (route === 'tv_episodes') {
    const choice = session.choices?.[number - 1];
    if (!choice) return say(c, '*❌ Invalid episode number.*'), true;
    if (choice.type === 'next') return showEpisodePage(c, session, choice.page);
    if (choice.type === 'bulk') await prepareSeason(c, session, choice.season);
    else await episodeQualities(c, { ...choice.episode, seasonNumber: choice.season.number }, session.title);
    return true;
  }
  if (route === 'qualities') {
    // Legacy number-10 details row, for plain-number replies.
    if (!kind && session.hasDetailsOption && number === 10) {
      const caption = (session.detailText || ('*🎬 ' + bold(session.title) + '*')) + '\n\n' + FOOTER;
      await c.sock.sendMessage(c.jid, { image: { url: session.detailPoster || 'https://file.dnuz.top/f2fuok.jpeg' }, caption }, { quoted: c.m });
      return true;
    }
    const selected = session.qualities?.[number - 1];
    if (!selected) return say(c, '*❌ Invalid quality number.*'), true;
    await sendSelected(c, session, selected);
    return true;
  }
  if (route === 'bulk') {
    const selected = session.qualities?.[number - 1];
    if (!selected) return say(c, '*❌ Invalid quality number.*'), true;
    await deliverSeason(c, session, selected);
    return true;
  }
  return false;
}
async function replySelection(c, value) {
  const session = getSession(c);
  if (!session) return false;
  // Button ids are self-describing (results:/season:/episode:/quality:/...)
  // so a tap on an older menu routes by the menu it came from, not by the
  // session's CURRENT mode — the old code routed every numbered tap by
  // mode, so tapping result 2 on the search menu after picking result 1
  // downloaded result 1's quality 2 instead of showing result 2.
  const button = value.match(/^cz2:(\d+):([a-z]+)(?::(\d{1,3}))?$/);
  const legacy = !button && value.match(/^cz2:(\d+):(\d{1,3})$/);
  if (button && Number(button[1]) !== session.id) return false;
  if (legacy && Number(legacy[1]) !== session.id) return false;
  if (!button && !legacy && !/^\d{1,3}$/.test(value)) return false;

  // Baileys/WhatsApp may omit quoted stanza metadata on self-chat replies,
  // and some message types wrap contextInfo differently. The active session
  // is already scoped to this chat (and participant in groups), so only reject
  // a reply when WhatsApp supplies a stanzaId that points to another prompt.
  let message = c.m?.message || {};
  let context = {};
  for (let i = 0; i < 8 && message; i++) {
    context =
      message.extendedTextMessage?.contextInfo ||
      message.imageMessage?.contextInfo ||
      message.videoMessage?.contextInfo ||
      message.documentMessage?.contextInfo ||
      message.buttonsResponseMessage?.contextInfo ||
      message.templateButtonReplyMessage?.contextInfo ||
      message.listResponseMessage?.contextInfo ||
      message.interactiveResponseMessage?.contextInfo ||
      {};
    if (context.stanzaId) break;
    const next = message.ephemeralMessage?.message ||
      message.viewOnceMessage?.message ||
      message.viewOnceMessageV2?.message ||
      message.documentWithCaptionMessage?.message ||
      message.editedMessage?.message;
    if (!next) break;
    message = next;
  }
  // Button taps carry their own routing id, so the promptId check must not
  // reject a tap on an older menu (its stanzaId quotes that older menu).
  // Only plain-number replies are pinned to the latest prompt.
  if (!button && !legacy && context.stanzaId && session.promptId && context.stanzaId !== session.promptId) return false;
  if (session.busy) return true;
  sessions.set(sessionKey(c), { ...session, busy: true, at: Date.now() });
  try { return await choose(c, button ? Number(button[3] || 0) : legacy ? Number(legacy[2]) : Number(value), button ? button[2] : null); }
  catch (error) {
    console.error('[CINESUBZ2]', error?.stack || error);
    await say(c, '*❌ CineSubz 2 error:* ' + bold(error.message || 'Unknown error'));
    return true;
  } finally {
    const current = getSession(c);
    if (current?.busy) sessions.set(sessionKey(c), { ...current, busy: false, at: Date.now() });
  }
}
function helpText() {
  return [
    '*╭━━〔 🍿 CINESUBZ 2 〕━━╮*', '',
    '*.cz2 Avatar* — Search movies & TV shows',
    '*.cz2 home* — Trending/home data',
    '*.cz2 movies [page]* — Movie catalog',
    '*.cz2 tvshows [page]* — TV catalog',
    '*.cz2 genre action [page]* — Browse genre',
    '*.cz2 status* — API live status',
    '',
    '🎬 Tap Select Title and choose a result',
    '📺 Select a season or episode',
    '🎥 Tap Select Quality to choose resolution',
    '📥 Receive direct MP4 documents',
    FOOTER
  ].join('\n');
}
export default {
  name: 'cinesubz2',
  aliases: ['cz2'],
  desc: 'CineSubz v1.1.0 API — search, details, seasons, qualities and direct MP4 downloads',
  category: 'movie',
  ownerOnly: true,
  async onMessage(context) {
    let value = String(context.text || '').trim();
    let message = context.m?.message || {};
    for (let i = 0; i < 8 && message; i++) {
      const interactive = message.interactiveResponseMessage?.nativeFlowResponseMessage;
      if (interactive?.paramsJson) {
        try {
          const params = JSON.parse(interactive.paramsJson);
          const selected = params.id || params.row_id || params.selected_row_id || params.selectedRowId || params.button_id;
          if (selected) { value = String(selected).trim(); break; }
        } catch {}
      }
      const selected = message.listResponseMessage?.singleSelectReply?.selectedRowId ||
        message.buttonsResponseMessage?.selectedButtonId ||
        message.templateButtonReplyMessage?.selectedId;
      if (selected) { value = String(selected).trim(); break; }
      message = message.ephemeralMessage?.message || message.viewOnceMessage?.message ||
        message.viewOnceMessageV2?.message || message.documentWithCaptionMessage?.message ||
        message.editedMessage?.message;
      if (!message) break;
    }
    return replySelection(context, value);
  },
  async run(c) {
    const raw = String(c.text || '').trim();
    const parts = raw.split(/\s+/).filter(Boolean);
    const first = (parts[0] || '').toLowerCase();
    try {
      if (!raw || first === 'help') return say(c, helpText());
      if (first === 'status') {
        const body = await api('/status/live', {}, { keyRequired: false });
        const data = rootData(body);
        const lines = ['*📡 CINESUBZ API STATUS*', ''];
        for (const object of objectsDeep(data).slice(0, 8)) {
          for (const [key, value] of Object.entries(object)) {
            if (['string', 'number', 'boolean'].includes(typeof value)) lines.push('• *' + clean(key, 40) + ':* ' + clean(value, 100));
          }
        }
        return say(c, lines.slice(0, 22).join('\n') + '\n\n' + FOOTER);
      }
      if (first === 'home') {
        const body = await api('/api/home');
        const data = rootData(body);
        const { movies, shows } = searchRecords(data);
        const items = [...movies, ...shows];
        if (!items.length) return say(c, '*No browseable results from the home endpoint.*');
        setSession(c, { mode: 'results', items });
        return promptWithButtons(c, searchMenu('Trending / Home', movies, shows), items.slice(0, 10).map((item, index) => (index + 1) + '. ' + (item.kind === 'tv' ? '📺 ' : '🎬 ') + item.title), [], { image: '${banner}', buttonText: 'Select Title', sectionTitle: 'Trending / Home', menuKind: 'results' });
      }
      if (first === 'movies' || first === 'movie') return search(c, '', 'movies', Number(parts[1]) > 0 ? Number(parts[1]) : 1);
      if (first === 'tvshows' || first === 'tv' || first === 'shows') return search(c, '', 'tvshows', Number(parts[1]) > 0 ? Number(parts[1]) : 1);
      if (first === 'genre') {
        const slug = clean(parts[1] || '', 60).toLowerCase().replace(/[^a-z0-9-]/g, '');
        if (!slug) return say(c, 'Usage: *.cz2 genre action [page]*');
        return search(c, '', 'genre:' + slug, Number(parts[2]) > 0 ? Number(parts[2]) : 1);
      }
      if (/^\d{1,3}$/.test(first)) return replySelection(c, first);
      return search(c, raw);
    } catch (error) {
      console.error('[CINESUBZ2 COMMAND]', error?.stack || error);
      return say(c, '*❌ CineSubz 2 error:* ' + bold(error.message || 'Unknown error'));
    }
  }
};
