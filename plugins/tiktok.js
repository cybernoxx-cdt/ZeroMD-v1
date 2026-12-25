// Zero MD — TikTok search + download (ShaggyTech social API).
//
// .tiktok <name>  → search carousel → detail card → Video HD / No Watermark /
//                    Audio / Voice Note / Document, all from the same card.
// .tiktok <url>   → same detail card straight from the download endpoint.
//
// SECOND-TAP SAFE BY DESIGN (see SECOND-TAP-AUDIT.md): one stable flowId per
// flow, created once at search/fetch and kept across every stage transition.
// Flow snapshots are keyed by flowId (cinesubz.js rememberMenuFlow pattern),
// taps are routed by `tt:<flowId>:...`, the busy flag is ALWAYS reset in a
// `finally`, the session is NEVER deleted after a download, and the
// promptId check is skipped when the flowId matches (a tap may quote any
// prompt sent for that flow). Button ids are self-describing
// (`tt:<flowId>:dl:<resultIndex>:<format>`) so a tap on an older detail
// card still delivers that card's own video.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCarousel, carouselCard } from '../lib/carousel.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = 'https://free.shaggytech.online/api/proxy/v1/social';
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
const fmtDuration = (seconds) => {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
};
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
  // Direct mode (Eli-routed, batch 50): zero emoji reacts — only the
  // Complete sticker (✅) may fire. Standalone flows pass
  // direct=undefined, so their reacts are unchanged.
  if (ctx.direct && emoji !== '✅') return;
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key); return; }
  try { await ctx.sock.sendMessage(ctx.jid, { react: { text: emoji, key: ctx.m.key } }); } catch {}
}

// --- media validation (lesson from the 0.01s-video bug) ---
function isMediaBuffer(buffer, kind) {
  if (!buffer || buffer.length < 12) return false;
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return true; // mp4 / m4a / mov
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return kind === 'video'; // webm / mkv
  if (kind === 'audio') {
    if (buffer.toString('ascii', 0, 3) === 'ID3') return true;
    if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true; // mp3 frame sync
    if (buffer.toString('ascii', 0, 4) === 'OggS') return true;
  }
  return false;
}
function isImageBuffer(buffer) {
  if (!buffer || buffer.length < 4) return false;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true; // jpeg
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true; // png
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return true;
  if (buffer.toString('ascii', 0, 4) === 'GIF8') return true;
  return false;
}

// Fetch a media file directly (TikTok CDN link), with validation.
// Never returns an image as media — throws a clear error instead.
async function downloadMedia(url, kind) {
  let u;
  try { u = new URL(String(url || '')); } catch { throw new Error('Invalid download URL.'); }
  if (u.protocol !== 'https:') throw new Error('Unsafe download URL blocked.');
  const response = await fetch(u.toString(), {
    headers: { accept: kind === 'audio' ? 'audio/*,application/octet-stream,*/*' : 'video/mp4,application/octet-stream,*/*', 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(180000)
  });
  if (!response.ok) throw new Error('Media host HTTP ' + response.status);
  if (new URL(response.url || u.toString()).protocol !== 'https:') throw new Error('Unsafe media redirect blocked.');
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (type.includes('text/html') || type.includes('json')) throw new Error('Media host returned a webpage instead of a media file.');
  if (type.startsWith('image/')) throw new Error('Media host returned an image instead of a ' + kind + ' file.');
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw new Error('Media file exceeds the 120 MB limit.');
  if (!response.body) throw new Error('Empty media response.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const b = Buffer.from(chunk);
    total += b.length;
    if (total > MAX_BYTES) throw new Error('Media file exceeds the 120 MB limit.');
    chunks.push(b);
  }
  const buffer = Buffer.concat(chunks, total);
  if (buffer.length < 128) throw new Error('Downloaded media file is invalid.');
  if (isImageBuffer(buffer)) throw new Error('The download link returned an image instead of a ' + kind + ' file.');
  if (!isMediaBuffer(buffer, kind)) throw new Error('The downloaded file is not a valid ' + kind + ' file.');
  return { buffer, type };
}

async function makeVoice(buffer) {
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg binary unavailable.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-tt-'));
  const input = path.join(dir, 'audio.mp3');
  const output = path.join(dir, 'voice.ogg');
  try {
    await fs.writeFile(input, buffer);
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, ['-y', '-v', 'error', '-i', input, '-vn',
        '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1',
        '-application', 'voip', output], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', d => { err = (err + d.toString()).slice(-1800); });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('Audio conversion failed: ' + clean(err, 250))));
    });
    const voice = await fs.readFile(output);
    if (voice.toString('ascii', 0, 4) !== 'OggS') throw new Error('Invalid voice-note output.');
    return voice;
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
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

async function api(endpoint, params) {
  if (!API_KEY) throw new Error('The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
  const url = new URL(API_BASE + '/' + endpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set('api_key', API_KEY);
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw new Error('ShaggyTech API HTTP ' + response.status);
  const data = await response.json().catch(() => null);
  if (!data || data.success === false || data.status === false) {
    throw new Error(clean(data?.message || data?.error || data?.result?.error || 'API request failed', 220));
  }
  return data;
}

// --- DKX TikTok fallback (batch 51) ----------------------------------------
// ShaggyTech is the primary TikTok backend; when it 502/504s, the DKX
// aiodl endpoint (no key, live-verified Dec 24, the same one `.aiodl`
// uses) is tried next — the request never dies on the first failure.
// Eli still routes TikTok to `.tiktok` (user order Dec 25 ~17:28);
// the fallback lives INSIDE this plugin, so the router is unchanged.
// A photo post still has no video: DKX image options are ignored,
// never faked as a video — the audio track is the honest delivery.
const DKX_BASE = process.env.AIODL_BASE || 'https://my-d-k-x-apis-web.netlify.app';
function dkxTikTokOptions(body, variant) {
  if (variant === 'aiodl') {
    const data = body?.result?.data;
    if (!data || typeof data !== 'object') return null;
    const downloads = Array.isArray(data.downloads) ? data.downloads : [];
    return {
      title: clean(data.title || '', 160) || null,
      thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : '',
      duration: data.duration || '',
      options: downloads.map(d => ({ label: d?.label || d?.quality || 'Download', url: d?.url, kind: String(d?.type || data.kind || 'video').toLowerCase() })),
    };
  }
  const r = body?.result;
  if (!r || typeof r !== 'object') return null;
  const medias = Array.isArray(r.medias) ? r.medias : [];
  return {
    title: clean(r.title || '', 160) || null,
    thumbnail: typeof r.thumbnail === 'string' ? r.thumbnail : '',
    duration: r.duration || '',
    options: medias.map(m => ({ label: m?.quality || 'Download', url: m?.download_url, kind: /mp3|m4a|ogg|opus/i.test(String(m?.extension || '')) ? 'audio' : 'video' })),
  };
}
async function dkxTikTok(url) {
  let lastError = null;
  for (const variant of ['aiodl', 'aiodlv1']) {
    try {
      const apiUrl = new URL(DKX_BASE.replace(/\/+$/, '') + '/api/download/' + variant);
      apiUrl.searchParams.set('url', url);
      const res = await fetch(apiUrl.toString(), {
        headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error('DKX ' + variant + ' HTTP ' + res.status);
      if (!body || body.status === false) throw new Error(clean(body?.message || body?.error || 'DKX API error', 100));
      const parsed = dkxTikTokOptions(body, variant);
      const options = (parsed?.options || []).filter(o => typeof o.url === 'string' && /^https?:\/\//i.test(o.url));
      if (!options.length) throw new Error('DKX ' + variant + ' returned no downloads for this link.');
      const videoOpts = options.filter(o => o.kind !== 'audio');
      const audioOpt = options.find(o => o.kind === 'audio');
      const hdOpt = videoOpts.find(o => /hd/i.test(o.label)) || videoOpts[0];
      const sdOpt = videoOpts.find(o => /sd/i.test(o.label)) || videoOpts[0];
      return {
        title: parsed.title || 'TikTok Video',
        author: '', nickname: 'TikTok',
        thumbnail: typeof parsed.thumbnail === 'string' && /^https?:\/\//i.test(parsed.thumbnail) ? parsed.thumbnail : '',
        durationSec: 0, views: '', likes: '', comments: '', shares: '',
        url,
        download: sdOpt?.url || '',
        downloadHd: hdOpt?.url || '',
        watermark: '',
        music: audioOpt?.url || '',
        musicTitle: '',
      };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('DKX TikTok fallback failed.');
}
// ShaggyTech first, DKX next. Both down -> the DKX error is the honest
// result (it is the last source tried).
async function fetchTikTokDownload(input) {
  try {
    const data = await api('tiktok', { url: input });
    return parseDownload(data);
  } catch (e) {
    console.log('[TT DKX] ShaggyTech failed, trying DKX:', e?.message || e);
    return dkxTikTok(input);
  }
}

function parseSearch(payload) {
  const list = Array.isArray(payload?.result) ? payload.result : [];
  return list.slice(0, 10).map(item => ({
    id: String(item.id || ''),
    title: clean(item.title || item.description || 'TikTok Video', 160),
    author: clean(item.author || '', 70),
    nickname: clean(item.nickname || item.author || 'TikTok', 70),
    thumbnail: typeof item.thumbnail === 'string' && /^https:\/\//i.test(item.thumbnail) ? item.thumbnail : '',
    durationSec: Number(item.duration) || 0,
    views: item.views ?? '',
    likes: item.likes ?? '',
    comments: item.comments ?? '',
    shares: item.shares ?? '',
    url: typeof item.url === 'string' && /^https:\/\//i.test(item.url) ? item.url : '',
    download: item.download || '',
    downloadHd: item.download_hd || item.download || '',
    watermark: item.watermark || '',
    music: item.music || '',
    musicTitle: clean(item.music_title || '', 80)
  })).filter(v => v.url || v.download);
}

function parseDownload(payload) {
  const r = payload?.result || {};
  const author = r.author || {};
  const stats = r.stats || {};
  const dl = r.downloads || {};
  return {
    id: String(r.id || ''),
    title: clean(r.title || 'TikTok Video', 160),
    author: clean(author.unique_id || author.nickname || '', 70),
    nickname: clean(author.nickname || author.unique_id || 'TikTok', 70),
    thumbnail: typeof r.cover === 'string' && /^https:\/\//i.test(r.cover) ? r.cover : '',
    durationSec: Number(r.duration) || 0,
    views: stats.views ?? '',
    likes: stats.likes ?? '',
    comments: stats.comments ?? '',
    shares: stats.shares ?? '',
    url: typeof r.url === 'string' && /^https:\/\//i.test(r.url) ? r.url : '',
    download: dl.no_watermark || dl.hd || '',
    downloadHd: dl.hd || dl.no_watermark || '',
    watermark: dl.watermark || '',
    music: (r.music && r.music.url) || dl.audio || '',
    musicTitle: clean((r.music && r.music.title) || '', 80)
  };
}

function isTiktokUrl(value) {
  try {
    const u = new URL(String(value || '').trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    return ['tiktok.com', 'vt.tiktok.com', 'vm.tiktok.com'].includes(host);
  } catch { return false; }
}

const ttHelpText = (ctx) => [
  '╭━━━〔 🎵 ' + boldFont('ZERO MD TIKTOK') + ' 〕━━━╮', '',
  '🔎 *Search:* `' + ctx.prefix + 'tiktok <name>`',
  '🔗 *By URL:* `' + ctx.prefix + 'tiktok https://www.tiktok.com/@user/video/123…`', '',
  '🎬 *On the detail card:* Video HD / No Watermark / Audio / Voice Note / Document', '',
  '> ✦ Zero MD'
].join('\n');

async function sendCard(ctx, flow, body, buttons) {
  const item = flow.results?.[flow.selectedIndex] || flow.results?.[0];
  const thumbnail = await fetchThumbnail(item?.thumbnail || '');
  const nativeFlow = buttons.map(b => ({ text: b.text, id: 'tt:' + flow.flowId + ':' + b.id }));
  let sent;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid,
      { ...(thumbnail ? { image: thumbnail, mimetype: 'image/jpeg', caption: body } : { text: body }), footer: FOOTER, nativeFlow },
      { quoted: ctx.m });
  } catch (error) {
    console.warn('[TT CARD] Card failed; retrying text buttons:', error?.message || error);
    sent = await ctx.sock.sendMessage(ctx.jid, { text: body, footer: FOOTER, nativeFlow }, { quoted: ctx.m });
  }
  recordPrompt(ctx, flow, sent);
  return sent;
}

async function sendResultsCarousel(ctx, flow, input, results) {
  const thumbs = await Promise.all(results.map(v => fetchThumbnail(v.thumbnail)));
  const cards = [];
  results.forEach((v, i) => {
    const image = thumbs[i];
    if (!image) return;
    cards.push(carouselCard({
      image,
      caption: '🎬 *' + clean(v.title, 70) + '*\n👤 *' + (v.nickname || v.author || 'TikTok') + '*  •  ⏱️ *' + fmtDuration(v.durationSec) + '*  •  👁️ *' + fmtNum(v.views) + '*',
      buttonText: '▶ Select',
      buttonId: 'tt:' + flow.flowId + ':result:' + (i + 1)
    }));
  });
  if (cards.length < 2) return null;
  const body = [
    '╭━━━〔 🔎 ' + boldFont('TIKTOK SEARCH') + ' 〕━━━╮', '',
    '🎵 *' + clean(input, 90) + '*',
    '📦 *' + results.length + ' results found*', '',
    '👉 *Swipe the cards and tap Select:*'
  ].join('\n');
  const sent = await sendCarousel(ctx.sock, ctx.jid, { body, footer: FOOTER, cards }, ctx.m);
  if (!sent) return null;
  recordPrompt(ctx, flow, sent);
  return sent;
}

async function resultsList(ctx, flow, input, results) {
  const body = [
    '╭━━━〔 🔎 ' + boldFont('TIKTOK SEARCH') + ' 〕━━━╮', '',
    '🎵 *' + clean(input, 90) + '*',
    '📦 *' + results.length + ' results found*', '',
    ...results.map((v, i) => '*' + (i + 1) + '.* 🎬 *' + clean(v.title, 70) + '*\n     👤 *' + (v.nickname || v.author || 'TikTok') + '*  •  ⏱️ *' + fmtDuration(v.durationSec) + '*  •  👁️ *' + fmtNum(v.views) + '*'),
    '', '👇 *Select a result below:*'
  ].join('\n');
  const thumbnail = await fetchThumbnail(results[0]?.thumbnail || '');
  const rows = results.map((v, i) => ({
    id: 'tt:' + flow.flowId + ':result:' + (i + 1),
    title: clean((i + 1) + '. ' + (v.nickname || v.author || 'TikTok'), 24),
    description: clean(v.title, 72)
  }));
  const nativeFlow = [{ text: '🎬 SELECT VIDEO', sections: [{ title: '🎬 SEARCH RESULTS', rows }] }];
  let sent;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid,
      { ...(thumbnail ? { image: thumbnail, mimetype: 'image/jpeg', caption: body } : { text: body }), footer: FOOTER, nativeFlow },
      { quoted: ctx.m });
  } catch (error) {
    console.warn('[TT LIST] List failed; retrying text list:', error?.message || error);
    sent = await ctx.sock.sendMessage(ctx.jid, { text: body, footer: FOOTER, nativeFlow }, { quoted: ctx.m });
  }
  recordPrompt(ctx, flow, sent);
  return sent;
}

function detailButtons(item) {
  const buttons = [];
  if (item.downloadHd) buttons.push({ id: 'dl:__IDX__:hd', text: '🎬 Video HD' });
  if (item.download) buttons.push({ id: 'dl:__IDX__:nowm', text: '🎬 No Watermark' });
  if (item.music) {
    buttons.push({ id: 'dl:__IDX__:audio', text: '🎵 Audio' });
    buttons.push({ id: 'dl:__IDX__:voice', text: '🎙️ Voice Note' });
  }
  if (item.download) buttons.push({ id: 'dl:__IDX__:document', text: '📄 Document' });
  return buttons;
}

async function detailCard(ctx, flow, index) {
  const item = flow.results[index];
  if (!item) return ctx.reply('❌ Invalid selection.');
  const lines = [
    '┌ *🎵 TIKTOK DL 🎵* ┐', '',
    '┌ *VIDEO INFO* ┐',
    '🎵 *Title:* ' + item.title,
    '👤 *Author:* ' + (item.nickname || item.author) + (item.author && item.nickname !== item.author ? ' (@' + item.author + ')' : '')
  ];
  if (item.durationSec) lines.push('⏱️ *Time:* ' + fmtDuration(item.durationSec));
  if (item.views !== '' && item.views != null) lines.push('👁️ *Views:* ' + fmtNum(item.views));
  if (item.likes !== '' && item.likes != null) lines.push('❤️ *Likes:* ' + fmtNum(item.likes));
  if (item.comments !== '' && item.comments != null) lines.push('💬 *Comments:* ' + fmtNum(item.comments));
  if (item.musicTitle) lines.push('🎵 *Music:* ' + item.musicTitle);
  if (item.url) lines.push('🔗 *Url:* ' + item.url);
  lines.push('', '© Powered By Zero MD', '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱');
  const buttons = detailButtons(item).map(b => ({ ...b, id: b.id.replace('__IDX__', String(index)) }));
  // Build the update from the stored snapshot so the in-flight busy flag
  // (set by onMessage) is preserved until the finally resets it.
  const stored = getMenuFlow(ctx, flow.flowId) || flow;
  const next = { ...stored, stage: 'detail', selectedIndex: index };
  updateMenuFlow(ctx, flow.flowId, next);
  const current = getSession(ctx);
  if (current?.flowId === flow.flowId) sessions.set(sessionKey(ctx), { ...current, ...next, at: Date.now() });
  return sendCard(ctx, { ...flow, selectedIndex: index }, lines.join('\n'), buttons);
}

async function deliver(ctx, flow, index, format) {
  const item = flow.results[index];
  if (!item) { await ctx.reply('❌ Invalid selection.'); return; }
  await react(ctx, '⏳');
  const name = clean(item.title, 80).replace(/[\\/:*?"<>|]/g, '_') || 'tiktok-video';
  const caption = '╭━━━〔 ✨ ' + boldFont('ZERO MD') + ' 〕━━━╮\n\n🎬 *' + item.title + '*\n👤 *' + (item.nickname || item.author || 'TikTok') + '*\n\n> ✦ Zero MD';
  try {
    if (format === 'hd' || format === 'nowm') {
      const url = format === 'hd' ? (item.downloadHd || item.download) : item.download;
      if (!url) throw new Error('No video download link for this video.');
      const media = await downloadMedia(url, 'video');
      await ctx.sock.sendMessage(ctx.jid, { video: media.buffer, mimetype: 'video/mp4', fileName: name + '.mp4', caption }, { quoted: ctx.m });
    } else if (format === 'document') {
      if (!item.download) throw new Error('No video download link for this video.');
      const media = await downloadMedia(item.download, 'video');
      await ctx.sock.sendMessage(ctx.jid, { document: media.buffer, mimetype: 'video/mp4', fileName: name + '.mp4', caption }, { quoted: ctx.m });
    } else if (format === 'audio') {
      if (!item.music) throw new Error('No audio track for this video.');
      const media = await downloadMedia(item.music, 'audio');
      await ctx.sock.sendMessage(ctx.jid, { audio: media.buffer, mimetype: 'audio/mpeg', fileName: name + '.mp3', caption, ptt: false }, { quoted: ctx.m });
    } else if (format === 'voice') {
      if (!item.music) throw new Error('No audio track for this video.');
      const media = await downloadMedia(item.music, 'audio');
      const voice = await makeVoice(media.buffer);
      await ctx.sock.sendMessage(ctx.jid, { audio: voice, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: ctx.m });
    } else {
      await ctx.reply('❌ Invalid format selection.');
      return;
    }
    await react(ctx, '✅');
  } catch (e) {
    console.error('[TT DOWNLOAD]', e?.stack || e);
    await react(ctx, '❌');
    await ctx.reply('❌ *TikTok download failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

// --- Eli direct delivery (batch 50) ---------------------------------------
// Eli never asks the user to choose: the format comes from Eli's parsed
// intent (ctx.eliIntent: { media, quality }), never from a card.
//   audio asked -> the music track, directly (format 'audio').
//   video asked / nothing asked -> best video ('hd'); 'low' quality ->
//     the no-watermark download ('nowm').
//   No video at all (photo post) -> the audio track with an honest
//     "no video" note, or an honest error when there is no audio
//     either. The ShaggyTech tiktok endpoint exposes no slide/image
//     download, so a photo post's slides are NOT faked as a video.
// Standalone `.tiktok` never sets ctx.direct, so its card flow is
// unchanged.
async function runDirect(ctx, input) {
  const intent = ctx.eliIntent || {};
  try {
    if (!isTiktokUrl(input)) {
      return ctx.reply('❌ *TikTok direct download needs a TikTok link.*');
    }
    const item = await fetchTikTokDownload(input);
    const flow = { results: [item], selectedIndex: 0 };
    if (intent.media === 'audio') {
      if (item.music) return deliver(ctx, flow, 0, 'audio');
      await ctx.reply('No separate audio track for this TikTok — sending the video instead.');
    }
    const format = intent.quality === 'low' ? 'nowm' : 'hd';
    const url = format === 'hd' ? (item.downloadHd || item.download) : (item.download || item.downloadHd);
    if (!url) {
      if (item.music) {
        await ctx.reply('This TikTok post has no video — sending its audio.');
        return deliver(ctx, flow, 0, 'audio');
      }
      return ctx.reply('❌ *No video or audio found for this TikTok link.*');
    }
    return deliver(ctx, flow, 0, format);
  } catch (e) {
    console.error('[TT DIRECT]', e?.stack || e);
    // No ❌ react in direct mode (the react() gate drops it) — honest
    // error text only.
    return ctx.reply('❌ *TikTok download failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

const tiktokPlugin = {
  name: 'tiktok',
  aliases: ['tt', 'ts', 'tiktokdl', 'ttdl'],
  desc: 'Search TikTok and download video HD / no-watermark / audio / voice note / document',
  category: 'social',
  ownerOnly: false,

  async run(ctx) {
    const input = clean(ctx.text, 240);
    if (!input) return ctx.reply(ttHelpText(ctx));
    if (!API_KEY) return ctx.reply('⚠️ The SHAGGY_API_KEY GitHub Actions Secret is not configured.');
    if (ctx.direct) return runDirect(ctx, input);
    try {
      await react(ctx, '🔎');
      if (isTiktokUrl(input)) {
        const item = await fetchTikTokDownload(input);
        if (!item.download && !item.downloadHd) return ctx.reply('❌ *No downloadable video found for this link.*');
        const flow = setSession(ctx, { stage: 'detail', results: [item], selectedIndex: 0 });
        return detailCard(ctx, flow, 0);
      }
      if (/^https?:\/\//i.test(input)) return ctx.reply('❌ Please provide a valid TikTok video URL or a search name.');
      const data = await api('tiktok-search', { q: input });
      const results = parseSearch(data);
      if (!results.length) return ctx.reply('😕 *No results found.*\nTry another search term.');
      const flow = setSession(ctx, { stage: 'search', results });
      const shown = await sendResultsCarousel(ctx, flow, input, results);
      if (shown) return shown;
      return resultsList(ctx, flow, input, results);
    } catch (e) {
      console.error('[TT SEARCH]', e?.stack || e);
      await react(ctx, '❌');
      return ctx.reply('❌ *TikTok search failed*\n' + clean(e?.message || 'Unknown error', 220));
    }
  },

  async onMessage(ctx) {
    const match = String(ctx.text || '').trim().match(/^tt:(\d+):(.+)$/);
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
        if (!flow.results?.[index] || !['hd', 'nowm', 'audio', 'voice', 'document'].includes(format)) {
          await ctx.reply('❌ Invalid format selection.');
          return true;
        }
        // Session is deliberately NOT deleted after a download, so another
        // format on the same card stays tappable.
        await deliver(ctx, flow, index, format);
        return true;
      }
      return false;
    } catch (e) {
      console.error('[TT TAP]', e?.stack || e);
      await react(ctx, '❌');
      await ctx.reply('❌ *TikTok failed*\n' + clean(e?.message || 'Unknown error', 220));
      return true;
    } finally {
      // Busy is ALWAYS reset — no branch can stall later taps.
      updateMenuFlow(ctx, flowId, { busy: false });
      const cur = getSession(ctx);
      if (cur?.flowId === flowId && cur.busy) sessions.set(sessionKey(ctx), { ...cur, busy: false, at: Date.now() });
    }
  }
};

export default tiktokPlugin;
