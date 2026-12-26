// Zero MD — Facebook video download (DARK-KNIGHT API).
//
// .fb <facebook video URL> → detail card → four direct options:
//                             SD / HD / Audio / Voice Note (one card, one tap).
//                             Audio + Voice Note extract the track from the
//                             best quality (HD when available) via ffmpeg.
//
// API: DK `facebook` v1 primary (HD 720p + SD 360p, no key) with DK
// `facebookv3` fallback (same qualities, real title/metadata). Both
// live-verified Dec 24, 2026 with a real public video. The old Shaggy
// API is gone (401 without a key, broken with it) — batch 40 removed it.
//
// SECOND-TAP SAFE BY DESIGN (see SECOND-TAP-AUDIT.md): one stable flowId per
// flow, created once at fetch and kept across every stage transition. Flow
// snapshots are keyed by flowId (cinesubz.js rememberMenuFlow pattern),
// taps are routed by `fb:<flowId>:...`, the busy flag is ALWAYS reset in a
// `finally`, the session is NEVER deleted after a download, and the
// promptId check is skipped when the flowId matches. Button ids are
// self-describing (`fb:<flowId>:deliver:<quality>:<video|audio|voice|document>`)
// so a tap on an older delivery card still delivers that card's own quality.
// Downloaded mp4 + extracted mp3 are cached in the flow, so tapping several
// formats does NOT re-download the video.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getPluginSessionKey } from '../lib/plugin-session.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = 'https://my-d-k-x-apis-web.netlify.app/api/download';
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

// Fetch a media file directly (fbcdn link), with validation.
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-fb-'));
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-fb-'));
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

// Per-flow download cache: { [quality]: { video?: Buffer, audio?: Buffer } }.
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
async function cachedVideo(ctx, flow, quality) {
  const cache = flowCache(flow);
  const entry = cache[quality] || (cache[quality] = {});
  if (entry.video) return entry.video;
  const item = flow.item;
  const variant = item.variants.find(v => v.quality === quality);
  if (!variant) throw new Error('Invalid quality selection.');
  try {
    const media = await downloadMedia(variant.url, 'video');
    entry.video = media.buffer;
  } catch (e) {
    // Primary (v1) links are snapcdn token links — one can go stale
    // between the card and the tap. Retry once via the v3 fallback and
    // keep the fresh link, so later taps use it too. Only a dead link or
    // a failed fetch retries — a limit/validation error fails straight.
    const retryable = /Media host HTTP [45]\d\d|fetch failed|terminated|aborted|timed out|ECONN/i.test(e?.message || '');
    if (item.source === 'facebookv3' || !item.url || !retryable) throw e;
    const fresh = parseResult(await api('facebookv3', { url: item.url }), item.url, 'facebookv3');
    const freshVariant = fresh.variants.find(v => v.quality === quality);
    if (!freshVariant) throw e;
    const media = await downloadMedia(freshVariant.url, 'video');
    entry.video = media.buffer;
    variant.url = freshVariant.url;
    item.source = 'facebookv3';
  }
  persistCache(ctx, flow);
  return entry.video;
}
async function cachedAudio(ctx, flow, quality) {
  const cache = flowCache(flow);
  const entry = cache[quality] || (cache[quality] = {});
  if (entry.audio) return entry.audio;
  const video = await cachedVideo(ctx, flow, quality);
  entry.audio = await extractAudio(video);
  persistCache(ctx, flow);
  return entry.audio;
}

async function api(endpoint, params) {
  const url = new URL(API_BASE + '/' + endpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Zero-MD/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw new Error('DARK-KNIGHT API HTTP ' + response.status);
  const data = await response.json().catch(() => null);
  if (!data || data.success === false || data.status === false) {
    throw new Error(clean(data?.message || data?.error || data?.result?.error || 'API request failed', 220));
  }
  return data;
}

// Duration comes back in three shapes across the DK endpoints: seconds
// (number), '124s', or 'M:SS' ('2:04'). Normalise all three to seconds.
function parseDuration(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  const s = String(value || '').trim();
  if (!s) return 0;
  const secMatch = s.match(/^(\d+(?:\.\d+)?)\s*s$/i);
  if (secMatch) return Math.round(Number(secMatch[1]));
  const parts = s.split(':').map(Number);
  if (parts.length >= 2 && parts.every(n => Number.isFinite(n))) {
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }
  const n = Number(s);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

// Map a DK quality label to the plugin's 'HD' / 'SD' (anything else —
// e.g. v3's Mp3 audio link — is not a video variant and is dropped).
function normQuality(v) {
  const q = String(v?.quality || '').toLowerCase();
  const t = String(v?.type || '').toLowerCase();
  if (t === 'hd' || /720p/.test(q) || q.includes('(hd)')) return 'HD';
  if (t === 'sd' || /360p/.test(q) || q.includes('(sd)')) return 'SD';
  return '';
}

// Fetch from v1, fall back to v3 when v1 errors OR answers with no
// downloadable video (a 200 with result:null is still a miss).
async function fetchFacebook(input) {
  let lastError = null;
  for (const endpoint of ['facebook', 'facebookv3']) {
    try {
      const data = await api(endpoint, { url: input });
      const item = parseResult(data, input, endpoint);
      if (item.variants.length) return item;
      lastError = new Error('No downloadable video found for this link.');
    } catch (e) { lastError = e; }
  }
  throw lastError || new Error('Facebook download failed');
}

function isFacebookUrl(value) {
  try {
    const u = new URL(String(value || '').trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    return ['facebook.com', 'fb.watch', 'm.facebook.com', 'web.facebook.com'].includes(host);
  } catch { return false; }
}

const fbHelpText = (ctx) => [
  '╭━━━〔 📘 ' + boldFont('ZERO MD FACEBOOK') + ' 〕━━━╮', '',
  '🔗 *Download:* `' + ctx.prefix + 'fb <facebook video URL>`', '',
  '🎬 *On the detail card:* SD / HD / Audio / Voice Note', '',
  '> ✦ Zero MD'
].join('\n');

function parseResult(payload, sourceUrl = '', source = '') {
  const r = payload?.result || {};
  if (r.ok === false || r.error) throw new Error(clean(r.error || 'Facebook download failed', 220));
  // v1: result.videos[] {quality: '720p (HD)' | '360p (SD)', url}
  // v3: result.downloads.links[] {quality: '720p' | '360p' | 'Mp3', type, url}
  const raw = [
    ...(Array.isArray(r.videos) ? r.videos : []),
    ...(Array.isArray(r.downloads?.links) ? r.downloads.links : [])
  ];
  const variants = raw
    .map(v => ({ quality: normQuality(v), url: v?.url }))
    // Batch 57: accept http(s) here — the download layer enforces
    // safety (.fb downloadMedia requires https; aiodl's downloadWithRetry
    // allows http only for loopback). Requiring https here would drop
    // every loopback test URL and any legitimate http media link.
    .filter(v => v.quality && typeof v.url === 'string' && /^https?:\/\//i.test(v.url))
    .filter((v, i, arr) => arr.findIndex(x => x.quality === v.quality) === i);
  const meta = r.metadata || {};
  return {
    title: clean(r.title || meta.title || 'Facebook Video', 160),
    uploader: clean(meta.author || r.uploader || 'Facebook', 70),
    durationSec: parseDuration(r.duration ?? meta.duration),
    thumbnail: typeof (r.image || r.downloads?.thumbnail) === 'string' && /^https:\/\//i.test(r.image || r.downloads?.thumbnail) ? (r.image || r.downloads.thumbnail) : '',
    url: typeof sourceUrl === 'string' && /^https:\/\//i.test(sourceUrl) ? sourceUrl : '',
    source,
    variants
  };
}

async function sendCard(ctx, flow, body, buttons) {
  const thumbnail = await fetchThumbnail(flow.item?.thumbnail || '');
  const nativeFlow = buttons.map(b => ({ text: b.text, id: 'fb:' + flow.flowId + ':' + b.id }));
  let sent;
  try {
    sent = await ctx.sock.sendMessage(ctx.jid,
      { ...(thumbnail ? { image: thumbnail, mimetype: 'image/jpeg', caption: body } : { text: body }), footer: FOOTER, nativeFlow },
      { quoted: ctx.m });
  } catch (error) {
    console.warn('[FB CARD] Card failed; retrying text buttons:', error?.message || error);
    sent = await ctx.sock.sendMessage(ctx.jid, { text: body, footer: FOOTER, nativeFlow }, { quoted: ctx.m });
  }
  recordPrompt(ctx, flow, sent);
  return sent;
}

async function detailCard(ctx, flow) {
  const item = flow.item;
  const lines = [
    '┌ *📘 FACEBOOK DL 📘* ┐', '',
    '┌ *VIDEO INFO* ┐',
    '🎵 *Title:* ' + item.title,
    '👤 *Uploader:* ' + item.uploader
  ];
  if (item.durationSec) lines.push('⏱️ *Time:* ' + fmtDuration(item.durationSec));
  if (item.url) lines.push('🔗 *Url:* ' + item.url);
  lines.push('', '© Powered By Zero MD', '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱');
  // Four direct options on one card — no second step, no extra message.
  const buttons = [];
  if (item.variants.some(v => v.quality === 'SD')) buttons.push({ id: 'sd', text: '🎬 SD' });
  if (item.variants.some(v => v.quality === 'HD')) buttons.push({ id: 'hd', text: '🎬 HD' });
  buttons.push({ id: 'audio', text: '🎵 Audio' });
  buttons.push({ id: 'voice', text: '🎙️ Voice Note' });
  return sendCard(ctx, flow, lines.join('\n'), buttons);
}

// Best quality for Audio / Voice Note (audio is extracted from the video).
function bestQuality(flow) {
  if (flow.item.variants.some(v => v.quality === 'HD')) return 'HD';
  if (flow.item.variants.some(v => v.quality === 'SD')) return 'SD';
  return flow.item.variants[0]?.quality || '';
}

async function deliver(ctx, flow, action) {
  const item = flow.item;
  let quality;
  let format;
  if (action === 'sd' || action === 'hd') {
    quality = action.toUpperCase();
    format = 'video';
  } else if (action === 'audio' || action === 'voice') {
    quality = bestQuality(flow);
    format = action;
  } else {
    await ctx.reply('❌ Invalid selection.');
    return;
  }
  const variant = item.variants.find(v => v.quality === quality);
  if (!variant) { await ctx.reply('❌ Invalid quality selection.'); return; }
  await react(ctx, '⏳');
  const name = clean(item.title, 80).replace(/[\\/:*?"<>|]/g, '_') || 'facebook-video';
  const caption = '╭━━━〔 ✨ ' + boldFont('ZERO MD') + ' 〕━━━╮\n\n🎬 *' + item.title + '*\n🎞️ *Quality:* *' + quality + '*\n\n> ✦ Zero MD';
  try {
    // The mp4 is downloaded once per quality and cached in the flow; the
    // audio track is extracted once from it and cached too.
    if (format === 'video') {
      const video = await cachedVideo(ctx, flow, quality);
      await ctx.sock.sendMessage(ctx.jid, { video, mimetype: 'video/mp4', fileName: name + '.mp4', caption }, { quoted: ctx.m });
    } else if (format === 'audio') {
      const audio = await cachedAudio(ctx, flow, quality);
      await ctx.sock.sendMessage(ctx.jid, { audio, mimetype: 'audio/mpeg', fileName: name + '.mp3', caption, ptt: false }, { quoted: ctx.m });
    } else if (format === 'voice') {
      const audio = await cachedAudio(ctx, flow, quality);
      const voice = await makeVoice(audio);
      await ctx.sock.sendMessage(ctx.jid, { audio: voice, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: ctx.m });
    } else {
      await ctx.reply('❌ Invalid format selection.');
      return;
    }
    await react(ctx, '✅');
  } catch (e) {
    console.error('[FB DOWNLOAD]', e?.stack || e);
    await react(ctx, '❌');
    await ctx.reply('❌ *Facebook download failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

const facebookPlugin = {
  name: 'fb',
  aliases: ['facebook', 'fbdl'],
  desc: 'Download a Facebook video — SD, HD, Audio or Voice Note, straight from one card',
  category: 'social',
  ownerOnly: false,

  async run(ctx) {
    const input = clean(ctx.text, 240);
    if (!input) return ctx.reply(fbHelpText(ctx));
    if (!isFacebookUrl(input)) return ctx.reply('❌ Please provide a valid Facebook video URL.');
    try {
      await react(ctx, '🔎');
      const item = await fetchFacebook(input);
      if (!item.variants.length) return ctx.reply('❌ *No downloadable video found for this link.*');
      const flow = setSession(ctx, { stage: 'detail', item, quality: null });
      return detailCard(ctx, flow);
    } catch (e) {
      console.error('[FB FETCH]', e?.stack || e);
      await react(ctx, '❌');
      return ctx.reply('❌ *Facebook download failed*\n' + clean(e?.message || 'Unknown error', 220));
    }
  },

  async onMessage(ctx) {
    const match = String(ctx.text || '').trim().match(/^fb:(\d+):(.+)$/);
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
      // Four direct options on the detail card: sd / hd / audio / voice.
      if (['sd', 'hd', 'audio', 'voice'].includes(action)) {
        // Session is deliberately NOT deleted after a download, so another
        // option on the same card stays tappable.
        await deliver(ctx, flow, action);
        return true;
      }
      return false;
    } catch (e) {
      console.error('[FB TAP]', e?.stack || e);
      await react(ctx, '❌');
      await ctx.reply('❌ *Facebook failed*\n' + clean(e?.message || 'Unknown error', 220));
      return true;
    } finally {
      // Busy is ALWAYS reset — no branch can stall later taps.
      updateMenuFlow(ctx, flowId, { busy: false });
      const cur = getSession(ctx);
      if (cur?.flowId === flowId && cur.busy) sessions.set(sessionKey(ctx), { ...cur, busy: false, at: Date.now() });
    }
  }
};

export { parseResult, parseDuration, fetchFacebook };

export default facebookPlugin;
