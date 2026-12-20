// Zero MD — 4K Wallpaper search (ShaggyTech Unsplash API).
//
// .wallpaper <query>  → search carousel → detail card → Photo / Document 4K.
// .4k <query>         → same (alias).
//
// The Document option sends the SAME full-resolution bytes as the Photo
// (uhd_4k, 3840w, q=90) as a document — original bytes, no quality drop.
//
// SECOND-TAP SAFE BY DESIGN (see SECOND-TAP-AUDIT.md): one stable flowId per
// flow, created once at search and kept across every stage transition.
// Flow snapshots are keyed by flowId (cinesubz.js rememberMenuFlow pattern),
// taps are routed by `wp:<flowId>:...`, the busy flag is ALWAYS reset in a
// `finally`, the session is NEVER deleted after a download, and the
// promptId check is skipped when the flowId matches. Button ids are
// self-describing (`wp:<flowId>:dl:<resultIndex>:<photo|document>`) so a tap
// on an older detail card still delivers that card's own wallpaper.
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCarousel, carouselCard } from '../lib/carousel.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = 'https://free.shaggytech.online/api/proxy/v1';
const API_KEY = process.env.SHAGGY_API_KEY || process.env.SHAGGYTECH_API_KEY || '';
const TTL = 30 * 60 * 1000;
const MAX_BYTES = 120 * 1024 * 1024;
const FOOTER = '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
const sessions = new Map(); // chat key -> current flow
const menuFlows = new Map(); // chat key -> Map(flowId -> flow snapshot)
let flowSequence = 0;

const clean = (v, max = 180) => String(v ?? '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);
const boldFont = (t) => String(t || '').replace(/[A-Za-z0-9]/g, (c) => {
  const code = c.charCodeAt(0);
  if (code >= 65 && code <= 90) return String.fromCodePoint(0x1D5D4 + code - 65);
  if (code >= 97 && code <= 122) return String.fromCodePoint(0x1D5EE + code - 97);
  return String.fromCodePoint(0x1D7EC + code - 48);
});
const fmtNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('en-US') : clean(v, 24);
};

function sessionKey(ctx) { return getPluginSessionKey(ctx); }
function getSession(ctx) {
  const session = sessions.get(sessionKey(ctx));
  if (!session || Date.now() - session.at > TTL) { sessions.delete(sessionKey(ctx)); return null; }
  session.at = Date.now();
  return session;
}
// Stable flowId: a new id is generated ONLY for a genuinely new flow.
// Stage transitions keep the same flowId — rotating it is the second-tap bug.
function setSession(ctx, value) {
  const flowId = Number.isInteger(value?.flowId) ? value.flowId : ++flowSequence;
  const session = { ...value, flowId, promptIds: value?.promptIds || [], busy: false, at: Date.now() };
  sessions.set(sessionKey(ctx), session);
  rememberMenuFlow(ctx, session);
  return session;
}
function rememberMenuFlow(ctx, session) {
  if (!session || !Number.isInteger(session.flowId)) return;
  const key = sessionKey(ctx);
  let flows = menuFlows.get(key);
  if (!flows) menuFlows.set(key, flows = new Map());
  flows.set(session.flowId, { ...session, busy: false, at: Date.now() });
  for (const [id, flow] of flows) if (Date.now() - flow.at > TTL) flows.delete(id);
  while (flows.size > 30) flows.delete(flows.keys().next().value);
}
function getMenuFlow(ctx, flowId) {
  const flow = menuFlows.get(sessionKey(ctx))?.get(Number(flowId));
  if (!flow || Date.now() - flow.at > TTL) return null;
  return flow;
}
function updateMenuFlow(ctx, flowId, patch) {
  const flows = menuFlows.get(sessionKey(ctx));
  const flow = flows?.get(Number(flowId));
  if (flow) flows.set(Number(flowId), { ...flow, ...patch, at: Date.now() });
}
function recordPrompt(ctx, flow, sent) {
  const id = sent?.key?.id;
  if (!id) return;
  const promptIds = [...new Set([...(flow.promptIds || []), id])].slice(-10);
  updateMenuFlow(ctx, flow.flowId, { promptIds });
  const current = getSession(ctx);
  if (current?.flowId === flow.flowId) current.promptIds = promptIds;
}

async function react(ctx, emoji) {
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key); return; }
  try { await ctx.sock.sendMessage(ctx.jid, { react: { text: emoji, key: ctx.m.key } }); } catch {}
}

// --- image validation ---
function isJpegBuffer(buffer) {
  return !!buffer && buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

// Fetch a wallpaper image (Unsplash CDN), with validation.
// Only JPEG is accepted — anything else is rejected with a clear error.
async function downloadImage(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { throw new Error('Invalid download URL.'); }
  if (u.protocol !== 'https:') throw new Error('Unsafe download URL blocked.');
  const response = await fetch(u.toString(), {
    headers: { accept: 'image/*,application/octet-stream,*/*', 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000)
  });
  if (!response.ok) throw new Error('Media host HTTP ' + response.status);
  if (new URL(response.url || u.toString()).protocol !== 'https:') throw new Error('Unsafe media redirect blocked.');
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('text/html') || type.includes('json')) throw new Error('Media host returned a webpage instead of an image.');
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw new Error('Image file exceeds the 120 MB limit.');
  if (!response.body) throw new Error('Empty media response.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const b = Buffer.from(chunk);
    total += b.length;
    if (total > MAX_BYTES) throw new Error('Image file exceeds the 120 MB limit.');
    chunks.push(b);
  }
  const buffer = Buffer.concat(chunks, total);
  if (buffer.length < 128) throw new Error('Downloaded image file is invalid.');
  if (!isJpegBuffer(buffer)) throw new Error('The downloaded file is not a valid JPEG image.');
  return { buffer, type };
}

async function fetchThumbnail(url) {
  if (!url) return null;
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { accept: 'image/*', 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' } });
    if (!response.ok || !(response.headers.get('content-type') || '').toLowerCase().startsWith('image/')) return null;
    const size = Number(response.headers.get('content-length') || 0);
    if (size > 6 * 1024 * 1024) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.length && buffer.length <= 6 * 1024 * 1024 ? buffer : null;
  } catch { return null; }
}

async function apiSearch(query, page = 1) {
  if (!API_KEY) throw new Error('The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(API_BASE + '/unsplash/search');
  url.searchParams.set('q', query);
  url.searchParams.set('page', String(page));
  url.searchParams.set('limit', '15');
  url.searchParams.set('orientation', 'landscape');
  url.searchParams.set('order_by', 'relevant');
  url.searchParams.set('only_4k', 'true');
  url.searchParams.set('api_key', API_KEY);
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw new Error('ShaggyTech API HTTP ' + response.status);
  const data = await response.json().catch(() => null);
  if (!data || data.success === false || data.status === false) {
    throw new Error(clean(data?.message || data?.error || 'API request failed', 220));
  }
  return data;
}

function parseSearch(payload) {
  const list = Array.isArray(payload?.results) ? payload.results : [];
  const total = Number(payload?.total_available) || 0;
  const shown = Number(payload?.count) || list.length;
  const results = list.slice(0, 10).map(item => {
    const wp = item.wallpapers || {};
    return {
      id: String(item.id || ''),
      slug: clean(item.slug || item.id || 'wallpaper', 120).replace(/[^a-zA-Z0-9-_]/g, '-'),
      title: clean(item.title || item.description || '4K Wallpaper', 160),
      description: clean(item.description || '', 200),
      resolution: clean(item.resolution || ((item.width && item.height) ? item.width + 'x' + item.height : ''), 24),
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      is4k: item.is_4k !== false,
      likes: item.likes ?? '',
      photographer: clean(item.photographer?.name || '', 70),
      username: clean(item.photographer?.username || '', 70),
      pageUrl: typeof item.page_url === 'string' && /^https:\/\//i.test(item.page_url) ? item.page_url : '',
      // Full-resolution 4K file (3840w, q=90) — used for BOTH Photo and
      // Document, byte-identical, so the document has no quality drop.
      uhd4k: typeof wp.uhd_4k === 'string' && /^https:\/\//i.test(wp.uhd_4k) ? wp.uhd_4k : (typeof item.download_url === 'string' && /^https:\/\//i.test(item.download_url) ? item.download_url : ''),
      // Fast 1080w preview for the carousel card + detail card header.
      preview: typeof wp.regular === 'string' && /^https:\/\//i.test(wp.regular) ? wp.regular : (typeof wp.small === 'string' && /^https:\/\//i.test(wp.small) ? wp.small : '')
    };
  }).filter(v => v.uhd4k && v.preview);
  return { results, total, shown };
}

const wpHelpText = (ctx) => [
  '╭━━━〔 🖼️ ' + boldFont('ZERO MD WALLPAPER') + ' 〕━━━╮', '',
  '🔎 *Search:* `' + ctx.prefix + 'wallpaper <name>`',
  '🖼️ *On the detail card:* Photo or Document 4K (same full-quality file)', '',
  '> ✦ Zero MD'
].join('\n');

async function sendCard(ctx, flow, body, buttons) {
  const item = flow.results?.[flow.selectedIndex] || flow.results?.[0];
  const thumbnail = await fetchThumbnail(item?.preview || '');
  const nativeFlow = buttons.map(b => ({ text: b.text, id: 'wp:' + flow.flowId + ':' + b.id }));
  let sent;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid,
      { ...(thumbnail ? { image: thumbnail, mimetype: 'image/jpeg', caption: body } : { text: body }), footer: FOOTER, nativeFlow },
      { quoted: ctx.m });
  } catch (error) {
    console.warn('[WP CARD] Card failed; retrying text buttons:', error?.message || error);
    sent = await ctx.sock.sendMessage(ctx.jid, { text: body, footer: FOOTER, nativeFlow }, { quoted: ctx.m });
  }
  recordPrompt(ctx, flow, sent);
  return sent;
}

async function sendResultsCarousel(ctx, flow, input, results, total, shown) {
  const thumbs = await Promise.all(results.map(v => fetchThumbnail(v.preview)));
  const cards = [];
  results.forEach((v, i) => {
    const image = thumbs[i];
    if (!image) return;
    cards.push(carouselCard({
      image,
      caption: '🖼️ *' + clean(v.title, 70) + '*\n👤 *' + (v.photographer || 'Unsplash') + '*  •  📐 *' + (v.resolution || '4K') + '*  •  ❤️ *' + fmtNum(v.likes) + '*',
      buttonText: '▶ Select',
      buttonId: 'wp:' + flow.flowId + ':result:' + (i + 1)
    }));
  });
  if (cards.length < 2) return null;
  const body = [
    '╭━━━〔 🔎 ' + boldFont('4K WALLPAPER') + ' 〕━━━╮', '',
    '🖼️ *' + clean(input, 90) + '*',
    '📦 *' + results.length + ' results found*' + (total ? ' (' + shown + ' of ' + fmtNum(total) + ')' : ''), '',
    '👉 *Swipe the cards and tap Select:*'
  ].join('\n');
  const sent = await sendCarousel(ctx.sock, ctx.jid, { body, footer: FOOTER, cards }, ctx.m);
  if (!sent) return null;
  recordPrompt(ctx, flow, sent);
  return sent;
}

async function resultsList(ctx, flow, input, results, total, shown) {
  const body = [
    '╭━━━〔 🔎 ' + boldFont('4K WALLPAPER') + ' 〕━━━╮', '',
    '🖼️ *' + clean(input, 90) + '*',
    '📦 *' + results.length + ' results found*' + (total ? ' (' + shown + ' of ' + fmtNum(total) + ')' : ''), '',
    ...results.map((v, i) => '*' + (i + 1) + '.* 🖼️ *' + clean(v.title, 70) + '*\n     👤 *' + (v.photographer || 'Unsplash') + '*  •  📐 *' + (v.resolution || '4K') + '*  •  ❤️ *' + fmtNum(v.likes) + '*'),
    '', '👇 *Select a result below:*'
  ].join('\n');
  const thumbnail = await fetchThumbnail(results[0]?.preview || '');
  const rows = results.map((v, i) => ({
    id: 'wp:' + flow.flowId + ':result:' + (i + 1),
    title: clean((i + 1) + '. ' + v.title, 24),
    description: clean([v.photographer, v.resolution].filter(Boolean).join(' • '), 72)
  }));
  const nativeFlow = [{ text: '🖼️ SELECT WALLPAPER', sections: [{ title: '🖼️ SEARCH RESULTS', rows }] }];
  let sent;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid,
      { ...(thumbnail ? { image: thumbnail, mimetype: 'image/jpeg', caption: body } : { text: body }), footer: FOOTER, nativeFlow },
      { quoted: ctx.m });
  } catch (error) {
    console.warn('[WP LIST] List failed; retrying text list:', error?.message || error);
    sent = await ctx.sock.sendMessage(ctx.jid, { text: body, footer: FOOTER, nativeFlow }, { quoted: ctx.m });
  }
  recordPrompt(ctx, flow, sent);
  return sent;
}

async function detailCard(ctx, flow, index) {
  const item = flow.results[index];
  if (!item) return ctx.reply('❌ Invalid selection.');
  const lines = [
    '┌ *🖼️ 4K WALLPAPER 🖼️* ┐', '',
    '┌ *WALLPAPER INFO* ┐',
    '🖼️ *Title:* ' + item.title,
    '👤 *Photographer:* ' + (item.photographer || 'Unsplash') + (item.username ? ' (@' + item.username + ')' : '')
  ];
  if (item.resolution) lines.push('📐 *Resolution:* ' + item.resolution);
  if (item.likes !== '' && item.likes != null) lines.push('❤️ *Likes:* ' + fmtNum(item.likes));
  if (item.pageUrl) lines.push('🔗 *Url:* ' + item.pageUrl);
  lines.push('', '© Powered By Zero MD', '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱');
  // Build the update from the stored snapshot so the in-flight busy flag
  // (set by onMessage) is preserved until the finally resets it.
  const stored = getMenuFlow(ctx, flow.flowId) || flow;
  const next = { ...stored, stage: 'detail', selectedIndex: index };
  updateMenuFlow(ctx, flow.flowId, next);
  const current = getSession(ctx);
  if (current?.flowId === flow.flowId) sessions.set(sessionKey(ctx), { ...current, ...next, at: Date.now() });
  return sendCard(ctx, { ...flow, selectedIndex: index }, lines.join('\n'), [
    { id: 'dl:' + index + ':photo', text: '🖼️ Photo' },
    { id: 'dl:' + index + ':document', text: '📄 Document 4K' }
  ]);
}

// Per-flow download cache: { [index]: Buffer } — the same uhd_4k bytes feed
// both Photo and Document, so the second tap never re-downloads.
function flowCache(flow) {
  if (!flow.cache || typeof flow.cache !== 'object') flow.cache = {};
  return flow.cache;
}
function persistCache(ctx, flow) {
  const cache = flowCache(flow);
  updateMenuFlow(ctx, flow.flowId, { cache });
  const current = getSession(ctx);
  if (current?.flowId === flow.flowId) sessions.set(sessionKey(ctx), { ...current, cache, at: Date.now() });
}
async function cachedImage(ctx, flow, index) {
  const cache = flowCache(flow);
  if (cache[index]) return cache[index];
  const item = flow.results[index];
  if (!item || !item.uhd4k) throw new Error('No 4K download link for this wallpaper.');
  const image = await downloadImage(item.uhd4k);
  cache[index] = image.buffer;
  persistCache(ctx, flow);
  return cache[index];
}

async function deliver(ctx, flow, index, format) {
  const item = flow.results[index];
  if (!item) { await ctx.reply('❌ Invalid selection.'); return; }
  await react(ctx, '⏳');
  const fileName = (item.slug || 'wallpaper') + '-4k-wallpaper.jpg';
  const caption = '╭━━━〔 ✨ ' + boldFont('ZERO MD') + ' 〕━━━╮\n\n🖼️ *' + item.title + '*\n👤 *' + (item.photographer || 'Unsplash') + '*  •  📐 *' + (item.resolution || '4K') + '*\n\n> ✦ Zero MD';
  try {
    const image = await cachedImage(ctx, flow, index);
    if (format === 'photo') {
      await ctx.sock.sendMessage(ctx.jid, { image, mimetype: 'image/jpeg', caption }, { quoted: ctx.m });
    } else if (format === 'document') {
      await ctx.sock.sendMessage(ctx.jid, { document: image, mimetype: 'image/jpeg', fileName, caption }, { quoted: ctx.m });
    } else {
      await ctx.reply('❌ Invalid format selection.');
      return;
    }
    await react(ctx, '✅');
  } catch (e) {
    console.error('[WP DOWNLOAD]', e?.stack || e);
    await react(ctx, '❌');
    await ctx.reply('❌ *Wallpaper download failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

const wallpaperPlugin = {
  name: 'wallpaper',
  aliases: ['4k'],
  desc: 'Search 4K wallpapers and download as photo or full-quality document',
  category: 'download',
  ownerOnly: false,

  async run(ctx) {
    const input = clean(ctx.text, 240) || '4k wallpaper';
    if (!API_KEY) return ctx.reply('⚠️ The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
    try {
      await react(ctx, '🔎');
      const data = await apiSearch(input, 1);
      const { results, total, shown } = parseSearch(data);
      if (!results.length) return ctx.reply('😕 *No results found.*\nTry another search term.');
      const flow = setSession(ctx, { stage: 'search', query: input, results });
      const shownCarousel = await sendResultsCarousel(ctx, flow, input, results, total, shown);
      if (shownCarousel) return shownCarousel;
      return resultsList(ctx, flow, input, results, total, shown);
    } catch (e) {
      console.error('[WP SEARCH]', e?.stack || e);
      await react(ctx, '❌');
      return ctx.reply('❌ *Wallpaper search failed*\n' + clean(e?.message || 'Unknown error', 220));
    }
  },

  async onMessage(ctx) {
    const match = String(ctx.text || '').trim().match(/^wp:(\d+):(.+)$/);
    if (!match) return false;
    const flowId = Number(match[1]);
    let flow = getMenuFlow(ctx, flowId);
    if (!flow) {
      const s = getSession(ctx);
      if (s?.flowId === flowId) flow = s;
    }
    if (!flow) return false;
    // flowId match is sufficient routing: do NOT pin promptId strictly —
    // a tap may quote any prompt sent for this flow (or none).
    if (flow.busy) return true;
    const action = match[2];
    updateMenuFlow(ctx, flowId, { busy: true });
    const current = getSession(ctx);
    if (current?.flowId === flowId) sessions.set(sessionKey(ctx), { ...current, busy: true, at: Date.now() });
    try {
      if (action.startsWith('result:')) {
        const index = Number(action.split(':')[1]) - 1;
        if (!flow.results?.[index]) { await ctx.reply('❌ Invalid search selection.'); return true; }
        await detailCard(ctx, flow, index);
        return true;
      }
      if (action.startsWith('dl:')) {
        const parts = action.split(':');
        const index = Number(parts[1]);
        const format = parts[2];
        if (!flow.results?.[index] || !['photo', 'document'].includes(format)) {
          await ctx.reply('❌ Invalid format selection.');
          return true;
        }
        // Session is deliberately NOT deleted after a download, so the
        // other format on the same card stays tappable.
        await deliver(ctx, flow, index, format);
        return true;
      }
      return false;
    } catch (e) {
      console.error('[WP TAP]', e?.stack || e);
      await react(ctx, '❌');
      await ctx.reply('❌ *Wallpaper failed*\n' + clean(e?.message || 'Unknown error', 220));
      return true;
    } finally {
      // Busy is ALWAYS reset — no branch can stall later taps.
      updateMenuFlow(ctx, flowId, { busy: false });
      const cur = getSession(ctx);
      if (cur?.flowId === flowId && cur.busy) sessions.set(sessionKey(ctx), { ...cur, busy: false, at: Date.now() });
    }
  }
};

export default wallpaperPlugin;
