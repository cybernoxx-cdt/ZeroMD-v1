// Zero MD catalog search helper. API responses are treated as untrusted data.
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCompleteReaction } from './reaction-stickers.js';
const TTL = 15 * 60 * 1000;
const sessions = new Map();
const clean = (v, max = 180) => String(v ?? '').replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const list = value => Array.isArray(value) ? value : [];
const pickArray = (obj, keys) => {
  if (Array.isArray(obj)) return obj;
  for (const key of keys) if (Array.isArray(obj?.[key])) return obj[key];
  return [];
};
const validHttps = value => {
  try { const u = new URL(String(value || '')); return u.protocol === 'https:'; } catch { return false; }
};
async function api(base, endpoint, params = {}) {
  const url = new URL(endpoint, base + '/');
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const res = await fetch(url, { headers: { accept: 'application/json, text/plain, */*', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 'accept-language': 'en-US,en;q=0.9', 'cache-control': 'no-cache', pragma: 'no-cache', referer: base + '/' }, signal: AbortSignal.timeout(25000) });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.success === false || data.status === false || data.error) {
    throw new Error(clean(data?.message || data?.error || `API returned HTTP ${res.status}`, 220));
  }
  return data.data && typeof data.data === 'object' ? data.data : data;
}
const keyFor = c => getPluginSessionKey(c);

const MAX_CATALOG_FILE_BYTES = 200 * 1024 * 1024;
function safeFileName(value, fallback = 'download.bin') {
  const name = clean(value || fallback, 150).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  return name || fallback;
}
function filenameFromHeaders(disposition = '') {
  const utf8 = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8) { try { return decodeURIComponent(utf8[1].replace(/^["']|["']$/g, '')); } catch {} }
  const plain = disposition.match(/filename="?([^";]+)"?/i);
  return plain?.[1] || '';
}
async function downloadCatalogFile(url, suggestedName) {
  if (!validHttps(url)) throw new Error('Download URL must use HTTPS.');
  const response = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36', accept: '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000)
  });
  if (!response.ok) throw new Error('File host returned HTTP ' + response.status);
  const finalUrl = new URL(response.url || url);
  if (finalUrl.protocol !== 'https:') throw new Error('File host redirected to an unsafe URL.');
  const type = (response.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  if (type.includes('text/html') || type.includes('application/json')) throw new Error('The download host returned a webpage/API response, not the actual file.');
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_CATALOG_FILE_BYTES) throw new Error('File is larger than the 200 MB WhatsApp delivery limit.');
  if (!response.body) throw new Error('The download host returned an empty response.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const part = Buffer.from(chunk);
    total += part.length;
    if (total > MAX_CATALOG_FILE_BYTES) throw new Error('File exceeded the 200 MB WhatsApp delivery limit while downloading.');
    chunks.push(part);
  }
  if (!total) throw new Error('Downloaded file is empty.');
  const dispositionName = filenameFromHeaders(response.headers.get('content-disposition') || '');
  let pathName = finalUrl.pathname.split('/').pop() || '';
  try { pathName = decodeURIComponent(pathName); } catch {}
  const fileName = safeFileName(dispositionName || suggestedName || pathName, 'download.bin');
  return { buffer: Buffer.concat(chunks, total), fileName, mimetype: type || 'application/octet-stream', size: total };
}
async function sendCatalogFile(ctx, url, title, suggestedName) {
  await ctx.sock.sendMessage(ctx.jid, { react: { text: '⬇️', key: ctx.m.key } }).catch(() => {});
  const file = await downloadCatalogFile(url, suggestedName);
  await ctx.sock.sendMessage(ctx.jid, {
    document: file.buffer,
    mimetype: file.mimetype,
    fileName: file.fileName,
    caption: `╭━━〔 ✦ Zero MD 〕━━╮\n\n📦 *${clean(title, 140)}*\n💾 *Size:* ${(file.size / 1048576).toFixed(1)} MB\n✅ File downloaded and attached.\n\n✦ Zero MD`
  }, { quoted: ctx.m });
  return file;
}

function save(c, value) {
  const key = keyFor(c);
  sessions.set(key, { ...value, at: Date.now() });
  if (sessions.size > 500) {
    for (const [k, v] of sessions) if (Date.now() - v.at > TTL) sessions.delete(k);
    while (sessions.size > 500) sessions.delete(sessions.keys().next().value);
  }
}
function get(c) {
  const key = keyFor(c), value = sessions.get(key);
  if (!value || Date.now() - value.at > TTL) { sessions.delete(key); return null; }
  value.at = Date.now();
  return value;
}
function label(item, i) {
  const value = typeof item === 'string' ? item : item?.title || item?.name || item?.appName || item?.gameName || 'Untitled item';
  return `*${i + 1}.* ${clean(value, 140)}`;
}
function itemUrl(item) {
  const u = item?.url || item?.link || item?.pageUrl || item?.downloadPageUrl;
  return validHttps(u) ? u : '';
}
function makeFileLines(files) {
  return files.map((f, i) => `*${i + 1}.* ${clean(f?.fileName || f?.name || f?.title || f?.quality || 'Download file', 100)}${f?.size ? ' — ' + clean(f.size, 30) : ''}`).join('\n');
}
export function createCatalogPlugin({ name, aliases = [], description, base, searchEndpoint, searchParam = 'q', fixedEndpoint, fixedParam, mode = 'app', category = 'download' }) {
  async function run(ctx) {
    const query = ctx.text.trim();
    if (!query) return ctx.reply(`╭━━〔 ✦ Zero MD 〕━━╮\n\n🔎 *${name.toUpperCase()} SEARCH*\n\nUsage: ${ctx.prefix}${name} <name>\nExample: ${ctx.prefix}${name} ${name === 'oldgame' ? 'taxi racer' : name === 'modgame' ? 'gta san andreas' : 'spotify'}\n\n⏳ Search sessions expire in 15 minutes.\n╰━━━━━━━━━━━━━━━━━━━━╯`);
    try {
      let data, items;
      if (mode === 'modgame') {
        // The shared /search endpoint mixes apps and games. Use the dedicated
        // /games catalogue and filter locally so app results can never appear.
        const pages = [];
        for (let page = 1; page <= 5; page++) {
          const pageData = await api(base, 'games', { page });
          const pageItems = pickArray(pageData, ['items', 'results', 'games', 'data']);
          if (!pageItems.length) break;
          pages.push(...pageItems);
          const totalPages = Number(pageData.totalPages || pageData.total_pages || pageData.pagination?.totalPages || pageData.pagination?.total_pages || 0);
          if (totalPages && page >= totalPages) break;
          if (pageItems.length < 10) break;
        }
        const terms = query.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
        const ranked = pages.map((item, index) => {
          const title = String(item?.title || item?.name || item?.gameName || item?.appName || '');
          const haystack = [title, item?.description, item?.category, item?.genre, item?.platform].filter(Boolean).join(' ').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ');
          const hits = terms.filter(term => haystack.includes(term)).length;
          const exact = terms.length && terms.every(term => haystack.includes(term));
          return { item, index, hits, exact };
        }).filter(x => x.hits > 0).sort((a, b) => Number(b.exact) - Number(a.exact) || b.hits - a.hits || a.index - b.index);
        items = ranked.map(x => x.item).slice(0, 10);
      } else {
        data = fixedEndpoint
          ? await api(base, fixedEndpoint, { [fixedParam]: 1 })
          : await api(base, searchEndpoint, { [searchParam]: query, page: 1 });
        items = pickArray(data, ['items', 'results', 'apps', 'games', 'data']);
      }
      if (!items.length) return ctx.reply(mode === 'modgame'
        ? '❌ No matching Android games found in the games catalogue. Try the full game name.'
        : '❌ No results found. Try another search phrase.');
      save(ctx, { step: 'results', items, query, mode });
      return ctx.reply(`╭━━〔 ${mode === 'oldgame' ? '🎮 OLD PC GAMES' : mode === 'modgame' ? '🎮 MOD GAMES' : '📱 MOD APK'} 〕━━╮\n\n🔎 *Search:* ${clean(query, 100)}\n📦 *Results:* ${items.length}\n\n${items.slice(0, 10).map(label).join('\n')}\n\n↪️ Reply with a result number.\n⏳ Expires in 15 minutes\n\n✦ Zero MD`);
    } catch (e) {
      // The legacy PC-game search endpoint can be blocked by its upstream
      // source (HTTP 403). Fall back to the API's platform catalogue.
      if (mode === 'oldgame' && /403|forbidden/i.test(e.message)) {
        try {
          const catalogue = await api(base, 'platforms');
          const platforms = pickArray(catalogue, ['platforms', 'items', 'results', 'systems']);
          if (platforms.length) {
            save(ctx, { step: 'platforms', platforms, query, mode, fallbackBrowse: true });
            return ctx.reply(`⚠️ Search source blocked this query.\n\n🎮 *Browse by platform instead:*\n${platforms.slice(0, 20).map(label).join('\n')}\n\n↪️ Reply with a platform number.\n✦ Zero MD`);
          }
        } catch (fallbackError) {
          return ctx.reply(`⚠️ Old-game search is blocked (HTTP 403), and platform fallback failed: ${clean(fallbackError.message, 180)}`);
        }
      }
      return ctx.reply(`⚠️ Search failed: ${clean(e.message, 220)}\nPlease try again later.`);
    }
  }
  async function onMessage(ctx) {
    const s = get(ctx);
    if (!s) return false;
    const text = String(ctx.text || '').trim();
    if (!/^\d{1,3}$/.test(text)) return false;
    const n = Number(text);
    if (s.step === 'results') {
      const item = s.items[n - 1];
      if (!item) { await ctx.reply('❌ Invalid number. Reply with a number shown in the latest menu.'); return true; }
      const url = itemUrl(item);
      if (!url) { await ctx.reply('❌ This result does not contain a valid HTTPS page URL.'); return true; }
      try {
        const info = await api(base, mode === 'oldgame' ? 'info' : 'information', { url });
        const title = clean(info.title || info.name || item.title || item.name || 'Download', 140);
        if (mode === 'oldgame') {
          const platforms = pickArray(info, ['platforms', 'platform', 'systems']);
          const files = pickArray(info, ['files', 'downloads', 'links']);
          if (platforms.length) {
            save(ctx, { ...s, step: 'platforms', info, title, platforms });
            await ctx.reply(`🎮 *${title}*\n\nChoose a platform:\n${platforms.slice(0, 20).map(label).join('\n')}\n\nReply with a platform number.`);
            return true;
          }
          if (files.length) {
            save(ctx, { ...s, step: 'files', info, title, files });
            await ctx.reply(`🎮 *${title}*\n\nChoose a file:\n${makeFileLines(files.slice(0, 20))}\n\nReply with a file number.`);
            return true;
          }
          await ctx.reply(`🎮 *${title}*\nNo downloadable files were returned by the API.`);
          return true;
        }
        const downloadPageUrl = info.downloadPageUrl || item.url || url;
        const dl = await api(base, 'dl', { url: downloadPageUrl });
        const downloadUrl = dl.downloadUrl || dl.url || dl.link;
        if (!validHttps(downloadUrl)) throw new Error('The API did not return a valid HTTPS download link.');
        save(ctx, { step: 'done', items: [], mode });
        const suggestedName = info.fileName || info.filename || item.fileName || item.filename || (title.replace(/[^a-z0-9._-]+/gi, '_') + (mode === 'modgame' ? '.apk' : '.apk'));
        try {
          await sendCatalogFile(ctx, downloadUrl, title, suggestedName);
          await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key);
        } catch (fileError) {
          await ctx.reply(`⚠️ *File delivery failed:* ${clean(fileError.message, 220)}\\n\\n⬇️ *Direct download link:*\\n${downloadUrl}\\n\\n⚠️ Install APKs only from sources you trust.\\n✦ Zero MD`);
        }
        return true;
      } catch (e) { await ctx.reply(`⚠️ Could not load this result: ${clean(e.message, 220)}`); return true; }
    }
    if (s.step === 'platforms') {
      const platform = s.platforms[n - 1];
      if (!platform) { await ctx.reply('❌ Invalid platform number.'); return true; }
      try {
        let files = pickArray(platform, ['files', 'downloads', 'links']);
        const platformName = typeof platform === 'string' ? platform : platform.name || platform.platform || platform.title;
        if (!files.length) {
          const data = await api(base, 'platform', { name: platformName, page: 1 });
          const games = pickArray(data, ['items', 'results', 'games', 'files', 'downloads']);
          if (!games.length) throw new Error('No games/files were returned for this platform.');
          if (s.fallbackBrowse || games.some(g => g?.url || g?.link || g?.pageUrl)) {
            save(ctx, { ...s, step: 'results', items: games, title: platformName, selectedPlatform: platform });
            await ctx.reply(`🕹️ *${clean(platformName, 80)}*\n\nGames found: ${games.length}\n${games.slice(0, 20).map(label).join('\n')}\n\n↪️ Reply with a game number.`);
            return true;
          }
          files = games;
        }
        if (!files.length) throw new Error('No files were returned for this platform.');
        save(ctx, { ...s, step: 'files', selectedPlatform: platform, files });
        await ctx.reply(`🕹️ *${clean(platformName || 'Platform', 80)}*\n\nChoose a file:\n${makeFileLines(files.slice(0, 20))}\n\nReply with a file number.`);
      } catch (e) { await ctx.reply(`⚠️ Platform lookup failed: ${clean(e.message, 200)}`); }
      return true;
    }
    if (s.step === 'files') {
      const file = s.files[n - 1];
      if (!file) { await ctx.reply('❌ Invalid file number.'); return true; }
      const url = itemUrl(file);
      if (!url) { await ctx.reply('❌ This file has no valid HTTPS URL.'); return true; }
      try {
        const dl = await api(base, 'dl', { url });
        const downloadUrl = dl.downloadUrl || dl.url || dl.link;
        if (!validHttps(downloadUrl)) throw new Error('The API did not return a valid HTTPS download link.');
        save(ctx, { ...s, step: 'done' });
        const gameTitle = clean(s.title, 140);
        const gameFileName = file.fileName || file.filename || file.name || file.title || gameTitle.replace(/[^a-z0-9._-]+/gi, '_');
        try {
          await sendCatalogFile(ctx, downloadUrl, gameTitle, gameFileName);
          await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key);
        } catch (fileError) {
          await ctx.reply(`⚠️ *Game file delivery failed:* ${clean(fileError.message, 220)}\\n\\n⬇️ *Direct download:*\\n${downloadUrl}\\n\\n✦ Zero MD`);
        }
      } catch (e) { await ctx.reply(`⚠️ Download lookup failed: ${clean(e.message, 220)}`); }
      return true;
    }
    return false;
  }
  return { name, aliases, desc: description, category, ownerOnly: false, async run(ctx) { await run(ctx); }, async onMessage(ctx) { return onMessage(ctx); } };
}
