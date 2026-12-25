// Zero MD — Instagram reel / post download (WhiteShadow API).
//
// .ig <instagram URL> → ONE detail card (thumbnail + short caption +
// format buttons) → Video / Audio / Voice Note / Document (reel) or
// Photo / Document (image).
//
// SECOND-TAP SAFE BY DESIGN (see SECOND-TAP-AUDIT.md): one stable flowId
// per flow, created once at fetch and kept across every stage transition.
// Flow snapshots are keyed by flowId (cinesubz.js rememberMenuFlow
// pattern), taps are routed by `ig:<flowId>:...`, the busy flag is ALWAYS
// reset in a `finally`, the session is NEVER deleted after a download, and
// the promptId check is skipped when the flowId matches. Downloaded video
// + extracted audio + downloaded image are cached in the flow, so tapping
// several formats does NOT re-download.
//
// API: https://whiteshadow-x-api.onrender.com/api/download/ig
//   ?url=<instagram URL>&apitoken=<WHITESHADOW_APITOKEN>
// Response: { success, creator, input, result: [{ type, url }, ...] }
//   type is 'video' or 'image'. A carousel returns several items — the
//   first video (preferring a real .mp4 link) is delivered, and the count
//   is shown on the detail card. After a successful download the bot only
//   reacts ✅ — no message is sent.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getPluginSessionKey } from '../lib/plugin-session.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = 'https://whiteshadow-x-api.onrender.com/api/download';
const API_KEY = process.env.WHITESHADOW_APITOKEN || process.env.WHITESHADOW_API_TOKEN || process.env.WHITE_SHADOW_API_TOKEN || '';
const TTL = 30 * 60 * 1000;
const MAX_BYTES = 120 * 1024 * 1024;
const FOOTER = '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
// Credit line used under the short captions.
const POWERED_BY = 'ᴩᴏᴡᴇʀᴅ ʙy ꜱᴀᴠᴇᴍᴅʀᴀ ᴅᴀᴍᴩʀɪyᴀ';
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
  // Batch 54: Eli-routed direct delivery is silent — no 🔎/⏳/❌ emoji
  // reacts (download silence); only the ✅ Complete sticker stays.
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
function imageMime(buffer) {
  if (!buffer) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
  if (buffer.toString('ascii', 0, 4) === 'RIFF') return 'image/webp';
  if (buffer.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  return 'image/jpeg';
}
function imageExt(buffer) {
  const mime = imageMime(buffer);
  return mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : '.jpg';
}

// Fetch a media file directly (CDN link), with validation.
// Never returns an image as video/audio — throws a clear error instead.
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

// Fetch an image file directly, with validation.
async function downloadImage(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { throw new Error('Invalid image URL.'); }
  if (u.protocol !== 'https:') throw new Error('Unsafe image URL blocked.');
  const response = await fetch(u.toString(), {
    headers: { accept: 'image/*', 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw new Error('Image host HTTP ' + response.status);
  if (new URL(response.url || u.toString()).protocol !== 'https:') throw new Error('Unsafe image redirect blocked.');
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw new Error('Image exceeds the 120 MB limit.');
  if (!response.body) throw new Error('Empty image response.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const b = Buffer.from(chunk);
    total += b.length;
    if (total > MAX_BYTES) throw new Error('Image exceeds the 120 MB limit.');
    chunks.push(b);
  }
  const buffer = Buffer.concat(chunks, total);
  if (!isImageBuffer(buffer)) throw new Error('The download link returned a non-image file.');
  return buffer;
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

// Extract the audio track from an mp4 buffer as MP3 (for the Audio button).
async function extractAudio(mp4Buffer) {
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg binary unavailable.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-ig-'));
  const input = path.join(dir, 'video.mp4');
  const output = path.join(dir, 'audio.mp3');
  try {
    await fs.writeFile(input, mp4Buffer);
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, ['-y', '-v', 'error', '-i', input, '-vn',
        '-c:a', 'libmp3lame', '-q:a', '4', output], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', d => { err = (err + d.toString()).slice(-1800); });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('Audio extraction failed: ' + clean(err, 250))));
    });
    const audio = await fs.readFile(output);
    if (!isMediaBuffer(audio, 'audio')) throw new Error('Invalid audio track extracted.');
    return audio;
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// Convert an mp3 buffer to an Opus voice note (same as tiktok.js makeVoice).
async function makeVoice(buffer) {
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg binary unavailable.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-ig-'));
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

// Per-flow download cache: { video?: Buffer, audio?: Buffer, image?: Buffer }.
// The cache object is shared by reference across the session and its flow
// snapshots (all copies spread the same object), so mutating it in place
// is visible everywhere — tapping several formats never re-downloads.
function flowCache(flow) {
  if (!flow.cache || typeof flow.cache !== 'object') flow.cache = {};
  return flow.cache;
}
// Persist the (shared-reference) cache object into both the flow snapshot
// and the current session, so the next tap finds it either way.
function persistCache(ctx, flow) {
  const cache = flowCache(flow);
  updateMenuFlow(ctx, flow.flowId, { cache });
  const current = getSession(ctx);
  if (current?.flowId === flow.flowId) sessions.set(sessionKey(ctx), { ...current, cache, at: Date.now() });
}
async function cachedVideo(ctx, flow) {
  const cache = flowCache(flow);
  if (cache.video) return cache.video;
  const media = await downloadMedia(flow.item.url, 'video');
  cache.video = media.buffer;
  persistCache(ctx, flow);
  return cache.video;
}
async function cachedAudio(ctx, flow) {
  const cache = flowCache(flow);
  if (cache.audio) return cache.audio;
  const video = await cachedVideo(ctx, flow);
  cache.audio = await extractAudio(video);
  persistCache(ctx, flow);
  return cache.audio;
}
async function cachedImage(ctx, flow) {
  const cache = flowCache(flow);
  if (cache.image) return cache.image;
  cache.image = await downloadImage(flow.item.url);
  persistCache(ctx, flow);
  return cache.image;
}

async function api(endpoint, params) {
  if (!API_KEY) throw new Error('The WHITESHADOW_APITOKEN GitHub Actions Secret is not configured.');
  const url = new URL(API_BASE + '/' + endpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set('apitoken', API_KEY);
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw new Error('WhiteShadow API HTTP ' + response.status);
  const data = await response.json().catch(() => null);
  if (!data || data.success === false || data.status === false) {
    throw new Error(clean(data?.message || data?.error || data?.result?.error || 'API request failed', 220));
  }
  return data;
}

function isInstagramUrl(value) {
  try {
    const u = new URL(String(value || '').trim());
    if (u.protocol !== 'https:') return false;
    // instagram.com + any subdomain (www, m, …) and instagr.am.
    const host = u.hostname.toLowerCase();
    if (host !== 'instagram.com' && host !== 'instagr.am' && !host.endsWith('.instagram.com')) return false;
    // reel / post / reels / tv ANYWHERE in the path — covers plain links
    // (/reel/<id>), share links (/share/reel/<id>) and profile links
    // (/<username>/reel/<id>) — plus the newer bare share link
    // (/share/<shortcode>, no type segment at all). Profile, story and
    // explore links are out.
    return /\/(reel|reels|p|tv)\/[^/]+/i.test(u.pathname) ||
      /^\/share\/[^/]+/i.test(u.pathname);
  } catch { return false; }
}

const igHelpText = (ctx) => [
  '> 📸 *Instagram Download*',
  '> `' + ctx.prefix + 'ig <instagram reel / post URL>`',
  '',
  '🎬 *Reel:* Video / Audio / Voice Note / Document',
  '🖼️ *Photo:* Photo / Document',
  '',
  POWERED_BY
].join('\n');

// --- WhiteShadow result parsing ------------------------------------------
// Response shape (from the owner): { success, creator, input,
// result: [{ type: 'video'|'image', url }, ...] }. A carousel returns
// several items; the first video (preferring a real .mp4 link, since the
// API can list a .jpg cover first) is delivered, and the count is shown
// on the detail card.
function httpsUrl(v) {
  return typeof v === 'string' && /^https:\/\//i.test(v.trim()) ? v.trim() : '';
}
function pickString(obj, fields) {
  if (!obj || typeof obj !== 'object') return '';
  for (const field of fields) {
    const v = obj[field];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (v && typeof v === 'object' && typeof v.username === 'string' && v.username.trim()) return v.username.trim();
  }
  return '';
}
function detectType(cand, url) {
  const t = String(cand?.type || cand?.media_type || cand?.__typename || cand?.kind || '').toLowerCase();
  if (cand?.is_video === true || /video|reel|clip|igtv/.test(t)) return 'video';
  if (/image|photo|picture|carousel|sidecar/.test(t)) return 'image';
  if (/\.mp4(\?|$)/i.test(url)) return 'video';
  if (/\.(jpe?g|png|webp|gif)(\?|$)/i.test(url)) return 'image';
  return 'video'; // reels are the common case — downloadMedia validates anyway
}
function parseResult(payload) {
  const r = payload?.result;
  const list = Array.isArray(r) ? r : (r && typeof r === 'object' ? [r] : []);
  const items = list
    .map(c => {
      if (!c || typeof c !== 'object') return null;
      const url = httpsUrl(c.url) || httpsUrl(c.download) || '';
      if (!url) return null;
      const rawType = String(c.type || '').toLowerCase();
      const type = rawType === 'image' ? 'image' : rawType === 'video' ? 'video' : detectType(c, url);
      return {
        url,
        type,
        title: clean(pickString(c, ['title', 'caption', 'description']) || (type === 'video' ? 'Instagram Reel' : 'Instagram Photo'), 160),
        author: clean(pickString(c, ['username', 'author', 'owner']) || 'Instagram', 70),
        thumbnail: httpsUrl(c.thumbnail) || httpsUrl(c.cover) || (type === 'image' ? url : ''),
        durationSec: Number(c.duration) || 0
      };
    })
    .filter(Boolean);
  if (!items.length) {
    throw new Error('No downloadable media found in the API response.');
  }
  // Prefer a real .mp4 video link when several video items are returned
  // (the API can list a .jpg cover first — the filename sits inside the
  // rapidcdn token, so match .mp4 anywhere in the URL, not just at the end).
  const video = items.find(i => i.type === 'video' && /\.mp4/i.test(i.url))
    || items.find(i => i.type === 'video');
  const first = video || items[0];
  return { ...first, mediaCount: items.length };
}

// --- cards -----------------------------------------------------------------
async function sendCard(ctx, flow, body, buttons) {
  const thumbnail = await fetchThumbnail(flow.item?.thumbnail || '');
  const nativeFlow = buttons.map(b => ({ text: b.text, id: 'ig:' + flow.flowId + ':' + b.id }));
  let sent;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid,
      { ...(thumbnail ? { image: thumbnail, mimetype: 'image/jpeg', caption: body } : { text: body }), footer: FOOTER, nativeFlow },
      { quoted: ctx.m });
  } catch (error) {
    console.warn('[IG CARD] Card failed; retrying text buttons:', error?.message || error);
    sent = await ctx.sock.sendMessage(ctx.jid, { text: body, footer: FOOTER, nativeFlow }, { quoted: ctx.m });
  }
  recordPrompt(ctx, flow, sent);
  return sent;
}

function detailCaption(item, sourceUrl) {
  const kind = item.type === 'video' ? '🎬 Reel' : '🖼️ Photo';
  const lines = [
    '> ' + (item.type === 'video' ? '🎬' : '🖼️') + ' *' + clean(item.title, 120) + '*',
    '> `' + kind + ' • @' + clean(item.author, 60) + '`'
  ];
  if (item.mediaCount > 1) lines.push('> `📦 ' + item.mediaCount + ' media found — showing the first`');
  if (sourceUrl) lines.push('> `🔗 ' + clean(sourceUrl, 80) + '`');
  lines.push('', POWERED_BY);
  return lines.join('\n');
}

async function detailCard(ctx, flow) {
  const item = flow.item;
  const buttons = item.type === 'video'
    ? [
        { id: 'deliver:video', text: '🎬 Video' },
        { id: 'deliver:audio', text: '🎵 Audio' },
        { id: 'deliver:voice', text: '🎙️ Voice Note' },
        { id: 'deliver:document', text: '📄 Document' }
      ]
    : [
        { id: 'deliver:photo', text: '🖼️ Photo' },
        { id: 'deliver:document', text: '📄 Document' }
      ];
  return sendCard(ctx, flow, detailCaption(item, flow.sourceUrl), buttons);
}

function deliveryCaption(item, formatLabel) {
  return '> ' + (item.type === 'video' ? '🎬' : '🖼️') + ' *' + clean(item.title, 120) + '*\n' +
    '> `' + formatLabel + ' • @' + clean(item.author, 60) + '`\n\n' + POWERED_BY;
}

async function deliver(ctx, flow, format) {
  const item = flow.item;
  if (!item) { await ctx.reply('❌ Invalid selection.'); return; }
  await react(ctx, '⏳');
  const name = clean(item.title, 80).replace(/[\\/:*?"<>|]/g, '_') || 'instagram';
  try {
    if (format === 'video') {
      if (item.type !== 'video') throw new Error('This post has no video.');
      const video = await cachedVideo(ctx, flow);
      await ctx.sock.sendMessage(ctx.jid, { video, mimetype: 'video/mp4', fileName: name + '.mp4', caption: deliveryCaption(item, '🎬 Video') }, { quoted: ctx.m });
    } else if (format === 'document') {
      if (item.type === 'video') {
        const video = await cachedVideo(ctx, flow);
        await ctx.sock.sendMessage(ctx.jid, { document: video, mimetype: 'video/mp4', fileName: name + '.mp4', caption: deliveryCaption(item, '🎬 Video') }, { quoted: ctx.m });
      } else {
        const image = await cachedImage(ctx, flow);
        await ctx.sock.sendMessage(ctx.jid, { document: image, mimetype: imageMime(image), fileName: name + imageExt(image), caption: deliveryCaption(item, '🖼️ Photo') }, { quoted: ctx.m });
      }
    } else if (format === 'audio') {
      if (item.type !== 'video') throw new Error('This post has no audio track.');
      const audio = await cachedAudio(ctx, flow);
      await ctx.sock.sendMessage(ctx.jid, { audio, mimetype: 'audio/mpeg', fileName: name + '.mp3', caption: deliveryCaption(item, '🎵 Audio'), ptt: false }, { quoted: ctx.m });
    } else if (format === 'voice') {
      if (item.type !== 'video') throw new Error('This post has no audio track.');
      const audio = await cachedAudio(ctx, flow);
      const voice = await makeVoice(audio);
      await ctx.sock.sendMessage(ctx.jid, { audio: voice, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: ctx.m });
    } else if (format === 'photo') {
      if (item.type !== 'image') throw new Error('This post has no photo.');
      const image = await cachedImage(ctx, flow);
      await ctx.sock.sendMessage(ctx.jid, { image, mimetype: imageMime(image), caption: deliveryCaption(item, '🖼️ Photo') }, { quoted: ctx.m });
    } else {
      await ctx.reply('❌ Invalid format selection.');
      return;
    }
    await react(ctx, '✅');
  } catch (e) {
    console.error('[IG DOWNLOAD]', e?.stack || e);
    await react(ctx, '❌');
    await ctx.reply('❌ *Instagram download failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

const instagramPlugin = {
  name: 'instagram',
  aliases: ['ig', 'igdl', 'insta'],
  desc: 'Download an Instagram reel or photo as video, audio, voice note, photo or document',
  category: 'social',
  ownerOnly: false,

  async run(ctx) {
    const input = clean(ctx.text, 240);
    if (!input) return ctx.reply(igHelpText(ctx));
    if (!API_KEY) return ctx.reply('⚠️ The WHITESHADOW_APITOKEN GitHub Actions Secret is not configured.');
    if (!isInstagramUrl(input)) return ctx.reply('❌ Please provide a valid Instagram reel or post URL.');
    try {
      await react(ctx, '🔎');
      const data = await api('ig', { url: input });
      const item = parseResult(data);
      const flow = setSession(ctx, { stage: 'detail', item, sourceUrl: input });
      if (ctx.direct) {
        // Batch 54: Eli-routed direct delivery — no detail card, no
        // format menu (aiodl cannot fetch IG video at all, so Eli
        // routes IG here, never to .aiodl). Video item: audio asked ->
        // audio, else video. Image item: the photo — an audio ask on
        // a photo has no track to extract, so the photo goes with an
        // honest note instead.
        const wantAudio = ctx.eliIntent?.media === 'audio';
        if (item.type === 'video') return deliver(ctx, flow, wantAudio ? 'audio' : 'video');
        const out = await deliver(ctx, flow, 'photo');
        if (wantAudio) await ctx.reply('🎵 _This post has no audio track — sending the photo instead._');
        return out;
      }
      return detailCard(ctx, flow);
    } catch (e) {
      console.error('[IG FETCH]', e?.stack || e);
      await react(ctx, '❌');
      return ctx.reply('❌ *Instagram download failed*\n' + clean(e?.message || 'Unknown error', 220));
    }
  },

  async onMessage(ctx) {
    const match = String(ctx.text || '').trim().match(/^ig:(\d+):(.+)$/);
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
      if (action.startsWith('deliver:')) {
        const format = action.split(':')[1];
        if (!['video', 'audio', 'voice', 'document', 'photo'].includes(format)) {
          await ctx.reply('❌ Invalid format selection.');
          return true;
        }
        // Session is deliberately NOT deleted after a download, so another
        // format on the same card stays tappable.
        await deliver(ctx, flow, format);
        return true;
      }
      return false;
    } catch (e) {
      console.error('[IG TAP]', e?.stack || e);
      await react(ctx, '❌');
      await ctx.reply('❌ *Instagram failed*\n' + clean(e?.message || 'Unknown error', 220));
      return true;
    } finally {
      // Busy is ALWAYS reset — no branch can stall later taps.
      updateMenuFlow(ctx, flowId, { busy: false });
      const cur = getSession(ctx);
      if (cur?.flowId === flowId && cur.busy) sessions.set(sessionKey(ctx), { ...cur, busy: false, at: Date.now() });
    }
  }
};

export default instagramPlugin;
