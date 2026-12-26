// Batch 39 — NEW `.aiodl` all-in-one downloader (DKX API, no key).
//
// `.aiodl <url>` auto-detects Facebook / TikTok / X / Instagram, fetches
// the DKX aiodl family (live-verified Dec 24 evening, research report
// `research_notes/api-exploration-20261224-1900/report.md` §4), shows
// quality buttons IN THE SAME MESSAGE, and downloads IMMEDIATELY when a
// quality is tapped.
//
// Wiring (verified live, all free, one `?url=` param, no key):
//   primary  base `aiodl`   — FB HD/SD/Audio, TikTok Video+Audio, X HD,
//                            IG images. (mediadownloader engine.)
//   fallback `aiodlv3`      — FB sd/hd as DIRECT fbcdn links, X 320p/540p/
//                            720p (best X), TikTok hd.
//   TikTok quality `aiodlv1` — HD/SD No Watermark + real sizes, direct
//                            tiktokcdn links (best TikTok variant).
// NEVER used: aiodlv2 (500 everywhere), aiodlv4 (HTTP 200, result:null),
// aiodlv5 (500 everywhere, getdl.space backend).
//
// CRITICAL — savefbs token links expire fast: a ~30-min-old base-`aiodl`
// token link 400d, while a freshly fetched one downloaded a valid MP4.
// The plugin therefore NEVER caches or shows a link for later use: the
// download runs in the same run as the tap, and if the stored link fails
// the API is re-fetched fresh once and the SAME quality is retried on
// the fresh link. Pending flows live in memory only, short TTL (15 min).
//
// YouTube is covered by NO aiodl variant (6/6 failed) and DK has no
// YouTube download endpoint at all — YouTube URLs get an honest
// "not supported" reply pointing at `.song` / `.video`, never a fake
// attempt. Instagram video is currently 500 upstream on every variant
// tested — it fails honestly too. 2 GB cap: over cap gets an honest
// LIMIT OVERLOAD message + the direct link, never faked (the `.tamil`
// pattern). No fake results anywhere.
import { Button } from '@dnuzi/baileys';
import { promises as fsp } from 'node:fs';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { fetchFacebook } from './facebook.js';
import { downloadWithRetry, formatBytes, MAX_BYTES, sanitizeFileName, detectFileKind } from './dl.js';

const DKX_BASE = process.env.AIODL_BASE || 'https://my-d-k-x-apis-web.netlify.app';
const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
const API_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 3000;
const FLOW_TTL_MS = 15 * 60_000; // short on purpose — token links expire fast
const MAX_FLOWS_PER_CHAT = 30;
const MAX_OPTIONS = 10;
const MAX_QUALITY_BUTTONS = 4; // Dnuz Button quick-reply cap
const VIDEO_MEDIA_MAX = 100 * 1024 * 1024;
const AUDIO_MEDIA_MAX = 16 * 1024 * 1024;
const IMAGE_MEDIA_MAX = 16 * 1024 * 1024;

const PLATFORM_LABEL = { facebook: 'Facebook', tiktok: 'TikTok', x: 'X', instagram: 'Instagram', youtube: 'YouTube' };
// Fallback order per platform. Instagram has no working fallback variant
// (v1 500s on IG video too; v3 untested on IG) — base only, fail honestly.
const VARIANTS = {
  facebook: ['aiodl', 'aiodlv3'],
  tiktok: ['aiodl', 'aiodlv1', 'aiodlv3'],
  x: ['aiodl', 'aiodlv3'],
  instagram: ['aiodl'],
};

// --- small helpers ---------------------------------------------------------
const clean = (v, n = 200) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
function cleanLabel(v) {
  const s = clean(v, 24);
  if (s.length <= 24) return s || 'Download';
  const cut = s.slice(0, 23);
  const at = cut.lastIndexOf(' ');
  return (at > 8 ? cut.slice(0, at) : cut) + '…';
}
function shortError(e) {
  const m = clean(e?.message || String(e || 'Unknown error'), 80);
  return m || 'Unknown error';
}
function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch { return false; }
}
function isHttpsUrl(value) {
  try { return new URL(String(value || '')).protocol === 'https:'; } catch { return false; }
}

// --- platform auto-detect --------------------------------------------------
// The link is sent to the API exactly as the user gave it — no
// normalisation that rewrites the path (short links included).
const PLATFORM_HOSTS = {
  youtube: ['youtube.com', 'youtu.be', 'music.youtube.com', 'youtube-nocookie.com'],
  facebook: ['facebook.com', 'fb.watch', 'm.facebook.com', 'web.facebook.com', 'fb.com'],
  tiktok: ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'],
  x: ['x.com', 'twitter.com', 'mobile.twitter.com'],
  instagram: ['instagram.com', 'instagr.am'],
};
export function detectPlatform(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  for (const [key, hosts] of Object.entries(PLATFORM_HOSTS)) {
    if (hosts.some(h => host === h || host.endsWith('.' + h))) return key;
  }
  return null;
}

// --- option normalisation --------------------------------------------------
// One normalised shape for every variant: { label, url, kind, size }.
// Labels are the display names the card shows; the sort is best quality
// first (HD before SD, video before audio) so button 1 is the best pick.
function kindFromType(type, parentKind) {
  const t = String(type || parentKind || '').toLowerCase();
  if (t === 'audio') return 'audio';
  if (t === 'image') return 'image';
  return 'video';
}
function kindFromExtension(ext, rec) {
  const e = String(ext || '').toLowerCase().replace(/^\./, '');
  if (['mp3', 'm4a', 'ogg', 'opus', 'flac', 'wav'].includes(e)) return 'audio';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(e)) return 'image';
  if (rec && rec.audio_available === true && rec.video_available === false) return 'audio';
  return 'video';
}
function normalizeLabel(raw) {
  const s = String(raw || '').trim();
  const low = s.toLowerCase();
  if (/audio/.test(low) && !/video/.test(low)) return 'Audio';
  const dl = s.match(/^download\s*\((hd|sd)\)/i);
  if (dl) return dl[1].toUpperCase();
  if (/^hd\s+no\s+watermark$/i.test(s)) return 'HD No Watermark';
  if (/^sd\s+no\s+watermark$/i.test(s)) return 'SD No Watermark';
  if (/^video$/i.test(s)) return 'Video';
  if (/^hd$/i.test(s)) return 'HD';
  if (/^sd$/i.test(s)) return 'SD';
  const res = s.match(/^(\d{3,4})p$/i);
  if (res) return res[1] + 'p';
  if (/^download image$/i.test(s)) return 'Image';
  if (/^image(\s*\d*)?$/i.test(s)) return 'Image';
  return cleanLabel(s);
}
function rankOf(opt) {
  if (opt.kind === 'audio') return -1;
  const l = String(opt.label || '').toLowerCase();
  const res = l.match(/(\d{3,4})p/);
  if (res) return Number(res[1]);
  if (/\bhd\b/.test(l)) return 720;
  if (/\bsd\b/.test(l)) return 360;
  if (l === 'video') return 720;
  if (l.startsWith('image')) return 0;
  return 500;
}
export function normalizeOptions(rawOptions) {
  const seen = new Set();
  const out = [];
  for (const o of (Array.isArray(rawOptions) ? rawOptions : [])) {
    if (!o || typeof o.url !== 'string' || !/^https?:\/\//i.test(o.url)) continue;
    if (seen.has(o.url)) continue;
    seen.add(o.url);
    out.push({ label: normalizeLabel(o.label), url: o.url, kind: o.kind || 'video', size: String(o.size || '') });
  }
  // Repeated "Download Image" labels become Image 1, Image 2, … in order.
  // Idempotent: an already-numbered 'Image N' is stripped back to 'Image'
  // first, so re-normalising never produces 'Image 1 1'.
  let imageNo = 0;
  for (const o of out) if (o.label === 'Image') o.label = 'Image ' + (++imageNo);
  out.sort((a, b) => rankOf(b) - rankOf(a));
  return out.slice(0, MAX_OPTIONS);
}

// --- variant parsers (shapes differ per variant — three parsers, not one) -
// Base `aiodl`: result.data.downloads[] { label, url, quality, type },
// parent kind on result.data.kind. Titles/duration are null here.
export function parseBaseResult(body) {
  const data = body?.result?.data;
  if (!data || typeof data !== 'object') return null;
  const downloads = Array.isArray(data.downloads) ? data.downloads : [];
  const options = normalizeOptions(downloads.map(d => ({
    label: d?.label || d?.quality || 'Download',
    url: d?.url,
    kind: kindFromType(d?.type, data.kind),
    size: '',
  })));
  if (!options.length) return null;
  return {
    title: clean(data.title || '', 160) || null,
    thumbnail: isHttpsUrl(data.thumbnail) ? String(data.thumbnail) : '',
    duration: clean(data.duration || '', 20) || '',
    platform: clean(data.platform || '', 20) || '',
    kind: clean(data.kind || '', 20) || '',
    options,
  };
}
// `aiodlv1` / `aiodlv3`: result.medias[] { quality, extension, size,
// download_url }. aiodlv4 returns result:null despite status:true —
// that parses to null here, i.e. broken, not empty.
export function parseMediasResult(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object') return null;
  const medias = Array.isArray(r.medias) ? r.medias : [];
  const options = normalizeOptions(medias.map(m => ({
    label: m?.quality || 'Download',
    url: m?.download_url,
    kind: kindFromExtension(m?.extension, m),
    size: m?.size || '',
  })));
  if (!options.length) return null;
  return {
    title: clean(r.title || '', 160) || null,
    thumbnail: isHttpsUrl(r.thumbnail) ? String(r.thumbnail) : '',
    duration: clean(r.duration || '', 20) || '',
    platform: clean(r.source || '', 20) || '',
    kind: '',
    options,
  };
}

// --- DKX API client --------------------------------------------------------
// One retry after a short delay on 500/busy or a network failure — the
// "Server is busy now" errors are the upstream backend under load, and a
// single 500 is not proof the endpoint is dead. A null/empty result is
// NOT retried: it means the variant cannot do this link.
async function fetchVariant(variant, url) {
  const apiUrl = new URL(DKX_BASE.replace(/\/+$/, '') + '/api/download/' + variant);
  apiUrl.searchParams.set('url', url);
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(apiUrl.toString(), {
        headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 ZeroMD/1.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { body = null; }
      if (!res.ok) {
        const errText = body && typeof body.error === 'string' ? body.error
          : body?.error?.message || body?.message || '';
        throw new Error('DKX ' + variant + ' HTTP ' + res.status + (errText ? ': ' + clean(errText, 80) : ''));
      }
      if (!body || typeof body !== 'object') throw new Error('DKX ' + variant + ' did not return a JSON response.');
      if (body.status === false) throw new Error(clean(body.message || body.error || 'DKX API error', 100));
      const parsed = variant === 'aiodl' ? parseBaseResult(body) : parseMediasResult(body);
      if (!parsed) throw new Error('DKX ' + variant + ' returned no downloads for this link.');
      return { variant, ...parsed };
    } catch (e) {
      lastError = e;
      const msg = String(e?.message || '');
      const retryable = /HTTP 5\d\d|Server is busy|fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|aborted/i.test(msg);
      if (!retryable || attempt === 2) throw e;
      await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
    }
  }
  throw lastError;
}

// Try the platform's variants in order; the first that yields options wins.
// Batch 57 — Facebook: the DKX aiodl family shares ONE backend, so when
// BOTH variants 500 ("Server is busy now") the .fb plugin's DK
// facebook/facebookv3 endpoints (a different code path — live-verified
// Dec 26 on the exact failing share link: aiodl 500, facebook 200 with
// 720p/360p snapcdn links) are the fallback. Other platforms have no
// equivalent — they fail honestly. The /share/r/ link is passed as-is:
// the facebook endpoint accepts it (verified live on that exact link).
async function fetchFacebookFallback(url) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const item = await fetchFacebook(url);
      const options = normalizeOptions((item.variants || []).map(v => ({
        label: v.quality, url: v.url, kind: 'video', size: '',
      })));
      if (!options.length) throw new Error('No downloadable video found for this link.');
      const dur = Number(item.durationSec) || 0;
      return {
        variant: 'facebook',
        title: item.title || null,
        thumbnail: item.thumbnail || '',
        duration: dur ? Math.floor(dur / 60) + ':' + String(dur % 60).padStart(2, '0') : '',
        platform: '',
        kind: '',
        options,
      };
    } catch (e) {
      lastError = e;
      const msg = String(e?.message || '');
      const retryable = /HTTP 5\d\d|Server is busy|fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|aborted/i.test(msg);
      if (!retryable || attempt === 2) throw e;
      await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
    }
  }
  throw lastError;
}

async function resolveOptions(platform, url) {
  const variants = VARIANTS[platform] || [];
  const errors = [];
  for (const variant of variants) {
    try {
      const found = await fetchVariant(variant, url);
      return { ...found, platform };
    } catch (e) { errors.push(variant + ': ' + shortError(e)); }
  }
  if (platform === 'facebook') {
    try {
      const found = await fetchFacebookFallback(url);
      return { ...found, platform };
    } catch (e) { errors.push('facebook: ' + shortError(e)); }
  }
  const err = new Error('No working downloader for this link right now.'
    + (errors.length ? ' (' + errors.join('; ') + ')' : ''));
  err.errors = errors;
  throw err;
}
// Same option after a fresh re-fetch: same normalised label + kind first,
// else the same kind at the same position, else nothing.
function matchFreshOption(freshOptions, option) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const byLabel = (freshOptions || []).find(o => o.kind === option.kind && norm(o.label) === norm(option.label));
  if (byLabel) return byLabel;
  const sameKind = (freshOptions || []).filter(o => o.kind === option.kind);
  return sameKind[0] || null;
}

// --- pending-selection state (per chat, 15 min TTL) ------------------------
// sessions: current menu per chat key. menuFlows: snapshots per flowId, so
// a tap on an older card still resolves against ITS options and can never
// download the wrong file. promptStages maps a menu message id to
// { stage, flowId } so a number reply quoting any tracked menu routes to
// the right flow. (The .movie pattern, single stage.)
const sessions = new Map();
const menuFlows = new Map();
const inFlight = new Set();
let nextFlowId = 1;

function flowKey(c, flowId) {
  return getPluginSessionKey(c) + ':aiodl:' + flowId;
}
function getSession(c) {
  const key = getPluginSessionKey(c);
  const s = sessions.get(key);
  if (!s) return null;
  if (Date.now() - s.at > FLOW_TTL_MS) { sessions.delete(key); return null; }
  return s;
}
function saveSession(c, value) {
  const key = getPluginSessionKey(c);
  const prev = sessions.get(key);
  const stages = prev?.promptStages instanceof Map ? prev.promptStages : new Map();
  const merged = {
    ...value,
    id: prev?.id ?? value.id,
    promptStages: value.promptStages || stages,
    promptId: value.promptId || prev?.promptId || null,
  };
  sessions.set(key, merged);
  return merged;
}
function trackPrompt(c, session, messageId, stage, flowId) {
  if (!messageId) return;
  if (!(session.promptStages instanceof Map)) session.promptStages = new Map();
  session.promptStages.set(messageId, { stage, flowId });
  if (session.promptStages.size > 20) {
    const first = session.promptStages.keys().next().value;
    session.promptStages.delete(first);
  }
  session.promptId = messageId;
}
function rememberFlow(c, flow) {
  const key = flowKey(c, flow.flowId);
  menuFlows.set(key, flow);
  const prefix = getPluginSessionKey(c) + ':aiodl:';
  const own = [...menuFlows.keys()].filter(k => k.startsWith(prefix));
  if (own.length > MAX_FLOWS_PER_CHAT) {
    for (const k of own.slice(0, own.length - MAX_FLOWS_PER_CHAT)) menuFlows.delete(k);
  }
  return flow;
}
function getFlow(c, flowId) {
  const flow = menuFlows.get(flowKey(c, flowId));
  if (!flow) return null;
  if (Date.now() - flow.at > FLOW_TTL_MS) { menuFlows.delete(flowKey(c, flowId)); return null; }
  return flow;
}
function pruneFlows() {
  const now = Date.now();
  for (const [k, f] of menuFlows) if (now - f.at > FLOW_TTL_MS) menuFlows.delete(k);
}

// --- messages --------------------------------------------------------------
async function react(c, emoji) {
  if (emoji === '✅') { await sendCompleteReaction(c.sock, c.jid, c.m.key); return; }
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}
function helpText(ctx) {
  return '⬇️ *ALL-IN-ONE DOWNLOADER*\n\n'
    + '_Download a video, audio or image from Facebook, TikTok, X or Instagram — pick a quality, the file arrives._\n\n'
    + '*Usage:* `' + ctx.prefix + 'aiodl <link>`\n'
    + '*Example:* `' + ctx.prefix + 'aiodl https://www.facebook.com/.../videos/123/`\n\n'
    + '*Platforms:* Facebook, TikTok, X, Instagram\n'
    + '*Not supported:* YouTube (use `.song` / `.video` instead)\n'
    + '*Max size:* `2 GB`\n\n' + FOOTER;
}
function buildCardText(flow) {
  const lines = ['⬇️ *ALL-IN-ONE DOWNLOADER*', ''];
  lines.push('🔗 *Platform:* ' + (PLATFORM_LABEL[flow.platform] || flow.platform));
  if (flow.title) lines.push('🎵 *Title:* ' + clean(flow.title, 140));
  if (flow.duration) lines.push('⏱️ *Duration:* ' + clean(flow.duration, 20));
  lines.push('', '⬇️ *SELECT QUALITY*');
  flow.options.forEach((o, i) => {
    lines.push((i + 1) + '. `' + clean(o.label, 40) + '`' + (o.size ? ' — `' + clean(o.size, 20) + '`' : ''));
  });
  lines.push('', '_Tap a quality button, or reply with the number._', '', FOOTER);
  return lines.join('\n');
}
async function fetchPosterBuffer(url) {
  if (!url) return null;
  try {
    const imageUrl = new URL(url);
    if (imageUrl.protocol !== 'https:') throw new Error('Poster URL must use HTTPS');
    const response = await fetch(imageUrl, {
      headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0 (compatible; ZeroMD-Aiodl/1.0)' },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error('Poster HTTP ' + response.status);
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().startsWith('image/')) throw new Error('Poster response was not an image');
    const buf = Buffer.from(await response.arrayBuffer());
    if (!buf.length || buf.length > 8 * 1024 * 1024) throw new Error('Poster is empty or exceeds 8 MB');
    return buf;
  } catch { return null; }
}
async function sendQualityCard(c, flow) {
  const caption = buildCardText(flow);
  const bid = (n) => 'aiodl:' + flow.flowId + ':q:' + n;
  const posterBuffer = await fetchPosterBuffer(flow.thumbnail);
  // ≤4 options: Button quick replies, poster pre-uploaded as the header
  // (a raw poster URL in setImage drops silently — batch-15 lesson).
  if (flow.options.length <= MAX_QUALITY_BUTTONS) {
    try {
      const btn = new Button(c.sock).setBody(caption).setFooter('');
      if (posterBuffer) {
        try {
          const img = await prepareButtonImage(c.sock, posterBuffer);
          btn.setImage(img.url, img);
        } catch { /* bad poster — buttons still send without an image */ }
      }
      flow.options.forEach((o, i) => {
        btn.reply(cleanLabel('🎥 ' + o.label + (o.size ? ' • ' + o.size : '')), bid(i + 1));
      });
      const sent = await btn.send(c.jid, { quoted: c.m });
      return sent?.key?.id;
    } catch (e) {
      console.warn('[AIODL CARD] Button failed; falling back to list:', e?.message || e);
    }
  }
  // >4 options: one native list, same message as the quality list text.
  try {
    const rows = flow.options.map((o, i) => ({
      id: bid(i + 1), rowId: bid(i + 1),
      title: cleanLabel(o.label),
      description: clean(o.size || o.label, 72),
    }));
    const nativeFlow = [{ text: 'Select Quality', sections: [{ title: 'QUALITY', rows }] }];
    const sent = await c.sock.sendMessage(c.jid, { text: caption, nativeFlow, footer: '' }, { quoted: c.m });
    return sent?.key?.id;
  } catch {}
  // Final fallback: numbered text, number replies keep working.
  const sent = await c.reply(caption);
  return sent?.key?.id;
}

// Over the 2 GB cap — do NOT fake a send. Direct link as text.
function limitText(fileName, sizeBytes, directUrl) {
  return '╭━━━〔 ⚠️ *LIMIT OVERLOAD* 〕━━━╮\n\n'
    + '📄 *File:* `' + clean(fileName, 90) + '`\n'
    + '📦 *Size:* `' + formatBytes(sizeBytes) + '`\n'
    + '📏 *Limit:* `2 GB`\n\n'
    + '_This file is too big to send on WhatsApp._\n'
    + '_Download it directly from the link below:_\n\n'
    + '🔗 ' + directUrl + '\n\n' + FOOTER;
}

// --- download + delivery ---------------------------------------------------
// Download the picked option NOW, in this run. On any non-limit failure
// the link may be an expired token — re-fetch the API fresh once and
// retry the SAME quality on the fresh link. LIMIT_OVER is never retried:
// the file is genuinely too big, a fresh link has the same size.
async function downloadOption(flow, option) {
  try {
    return await downloadWithRetry(option.url, { allowPrivate: isLoopbackUrl(option.url) });
  } catch (e) {
    if (e?.message === 'LIMIT_OVER' || e?.declared) throw e;
    const fresh = await resolveOptions(flow.platform, flow.sourceUrl);
    const freshOption = matchFreshOption(fresh.options, option);
    if (!freshOption || freshOption.url === option.url) throw e;
    return await downloadWithRetry(freshOption.url, { allowPrivate: isLoopbackUrl(freshOption.url) });
  }
}
async function sendFile(c, flow, option, dl) {
  const head = Buffer.alloc(Math.min(dl.size, 8192));
  const fh = await fsp.open(dl.path, 'r');
  try { await fh.read(head, 0, head.length, 0); } finally { await fh.close(); }
  const detected = detectFileKind(head, '');
  const ext = detected.ext || (option.kind === 'audio' ? 'mp3' : option.kind === 'image' ? 'jpg' : 'mp4');
  const base = flow.title || (PLATFORM_LABEL[flow.platform] || 'Download') + ' ' + (option.kind === 'audio' ? 'Audio' : option.kind === 'image' ? 'Image' : 'Video');
  const fileName = sanitizeFileName(base + ' (' + option.label + ').' + ext, 'download.' + ext);
  const caption = '⬇️ *' + clean(flow.title || base, 140) + '*\n'
    + '🎞️ *Quality:* `' + clean(option.label, 40) + '`\n'
    + '📦 *Size:* `' + formatBytes(dl.size) + '`\n\n' + FOOTER;
  const sendOpts = { quoted: c.m };
  if (detected.kind === 'video' && dl.size <= VIDEO_MEDIA_MAX) {
    await c.sock.sendMessage(c.jid, { video: { url: dl.path }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
  } else if (detected.kind === 'audio' && dl.size <= AUDIO_MEDIA_MAX) {
    await c.sock.sendMessage(c.jid, { audio: { url: dl.path }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
  } else if (detected.kind === 'image' && dl.size <= IMAGE_MEDIA_MAX) {
    await c.sock.sendMessage(c.jid, { image: { url: dl.path }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
  } else {
    await c.sock.sendMessage(c.jid, { document: { url: dl.path }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
  }
  return { fileName, size: dl.size };
}
// Batch 46 (Dec 24 user order): NO Downloading status message, NO
// progress bar, NO "Done" text. The download runs silently after a
// quality tap; completion is the Complete sticker react ONLY (react '✅'
// routes to sendCompleteReaction, batch 17). Failures still get an honest
// error TEXT reply — there is no status message to edit any more.
async function deliverOption(c, flow, number) {
  const option = flow.options[number - 1];
  if (!option) {
    await c.reply('*❌ Invalid quality selection.*\n\n_Tap a quality button, or reply with the quality number._');
    return;
  }
  let tmpPath = null;
  try {
    await react(c, '⏳');
    const dl = await downloadOption(flow, option);
    tmpPath = dl.path;
    await sendFile(c, flow, option, dl);
    await react(c, '✅');
  } catch (e) {
    console.error('[AIODL DOWNLOAD]', e?.stack || e);
    await react(c, '❌');
    if (e?.message === 'LIMIT_OVER' || e?.declared) {
      const sizeBytes = Number(e.declared) || 0;
      const base = flow.title || (PLATFORM_LABEL[flow.platform] || 'Download') + ' Video';
      const fileName = sanitizeFileName(base + ' (' + option.label + ').mp4', 'download.mp4');
      await c.reply(limitText(fileName, sizeBytes, option.url));
      return;
    }
    await c.reply('❌ *Download failed*\n' + clean(e?.message || 'Unknown error', 220));
  } finally {
    if (tmpPath) await fsp.unlink(tmpPath).catch(() => {});
  }
}

// --- direct delivery (Eli-routed, batch 50) --------------------------------
// Eli never asks the user to choose. `intent` is Eli's parsed intent
// ({ media, quality }) — see plugins/eli.js parseIntent.
//   video asked / nothing asked -> the best video option only
//     ('hd' is the same pick; 'low' -> the lowest-quality video).
//   audio asked -> the audio option only; when the post has no
//     separate audio track, the best video instead (the caller says
//     so honestly — deliverDirect knows).
//   No video at all (TikTok photo post: slides + audio) -> ALL
//     options, i.e. every slide plus the audio.
// Standalone `.aiodl` never sets c.direct, so its quality menu is
// unchanged.
export function pickDirectOptions(options, intent) {
  const opts = Array.isArray(options) ? options : [];
  const videos = opts.filter(o => o.kind === 'video');
  const audios = opts.filter(o => o.kind === 'audio');
  if (intent?.media === 'audio') {
    if (audios.length) return [audios[0]];
    if (videos.length) return [videos[0]];
    return [...opts];
  }
  if (videos.length) {
    if (intent?.quality === 'low') return [videos[videos.length - 1]];
    return [videos[0]];
  }
  return [...opts];
}

async function deliverDirect(c, platform, input, intent) {
  try {
    const found = await resolveOptions(platform, input);
    const flow = {
      flowId: nextFlowId++, at: Date.now(), platform,
      sourceUrl: input, variant: found.variant,
      title: found.title, thumbnail: found.thumbnail,
      duration: found.duration, options: found.options,
    };
    const picked = pickDirectOptions(flow.options, intent);
    const hasVideo = picked.some(o => o.kind === 'video');
    const hasAudio = picked.some(o => o.kind === 'audio');
    if (intent?.media === 'audio' && !hasAudio && hasVideo) {
      await c.reply('No separate audio track for this post — sending the video instead.');
    } else if (!hasVideo) {
      await c.reply('This post has no video — sending its slides + audio.');
    }
    let current = picked[0];
    const tmpPaths = [];
    try {
      for (const option of picked) {
        current = option;
        const dl = await downloadOption(flow, option);
        tmpPaths.push(dl.path);
        await sendFile(c, flow, option, dl);
      }
      await react(c, '✅'); // Complete sticker only — no emoji reacts in direct mode
    } catch (e) {
      console.error('[AIODL DIRECT]', e?.stack || e);
      if (e?.message === 'LIMIT_OVER' || e?.declared) {
        const sizeBytes = Number(e.declared) || 0;
        const base = flow.title || (PLATFORM_LABEL[flow.platform] || 'Download') + ' Video';
        const fileName = sanitizeFileName(base + ' (' + (current?.label || 'Download') + ').mp4', 'download.mp4');
        await c.reply(limitText(fileName, sizeBytes, current?.url || input));
        return;
      }
      await c.reply('❌ *Download failed*\n' + clean(e?.message || 'Unknown error', 220));
    } finally {
      for (const p of tmpPaths) await fsp.unlink(p).catch(() => {});
    }
  } catch (e) {
    console.error('[AIODL DIRECT]', e?.stack || e);
    await c.reply('❌ *Download failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

// --- command ---------------------------------------------------------------
async function run(c) {
  const input = clean(c.text, 2048).split(/\s+/)[0] || '';
  if (!input) return c.reply(helpText(c));
  const platform = detectPlatform(input);
  if (!platform) return c.reply('❌ *Unsupported link*\n\n_Send a Facebook, TikTok, X or Instagram link._\n\n' + helpText(c));
  if (platform === 'youtube') {
    return c.reply('❌ *YouTube is not supported by this downloader*\n\n_The all-in-one API has no working YouTube download right now — every variant fails on YouTube links._\n\n_Use `' + c.prefix + 'song <name>` for audio or `' + c.prefix + 'video <name>` for video instead._\n\n' + FOOTER);
  }
  // Direct mode (Eli-routed): skip the 🔎 react, the flow/menu state
  // and the quality card entirely — auto-pick and deliver.
  if (c.direct) {
    pruneFlows();
    await deliverDirect(c, platform, input, c.eliIntent || null);
    return;
  }
  try {
    await react(c, '🔎');
    pruneFlows();
    const found = await resolveOptions(platform, input);
    const flow = {
      flowId: nextFlowId++, at: Date.now(), platform,
      sourceUrl: input, variant: found.variant,
      title: found.title, thumbnail: found.thumbnail,
      duration: found.duration, options: found.options,
    };
    rememberFlow(c, flow);
    saveSession(c, flow);
    const promptId = await sendQualityCard(c, flow);
    const session = getSession(c);
    if (session && promptId) trackPrompt(c, session, promptId, 'quality', flow.flowId);
  } catch (e) {
    console.error('[AIODL]', e?.stack || e);
    await react(c, '❌');
    const msg = clean(e?.message || 'Unknown error', 220);
    if (platform === 'instagram') {
      return c.reply('❌ *Instagram download failed*\n' + msg + '\n\n_Instagram video downloads are currently failing on the upstream service. Image posts usually work — try an image post, or try again later._\n\n' + FOOTER);
    }
    return c.reply('❌ *Download failed*\n' + msg + '\n\n_Try again — the service is sometimes busy._\n\n' + FOOTER);
  }
}

// --- replies: button taps + number replies ---------------------------------
function unwrapMessage(message) {
  let m = message || {};
  for (let i = 0; i < 8; i++) {
    const wrapped = m.ephemeralMessage?.message
      || m.viewOnceMessage?.message
      || m.viewOnceMessageV2?.message
      || m.documentWithCaptionMessage?.message
      || m.editedMessage?.message;
    if (!wrapped) break;
    m = wrapped;
  }
  return m;
}
function readNativeSelection(c) {
  const message = unwrapMessage(c.m?.message);
  const interactive = message?.interactiveResponseMessage?.nativeFlowResponseMessage;
  let sel = message?.listResponseMessage?.singleSelectReply?.selectedRowId
    || message?.buttonsResponseMessage?.selectedButtonId
    || message?.templateButtonReplyMessage?.selectedId
    || '';
  if (!sel && interactive?.paramsJson) {
    try {
      const params = JSON.parse(interactive.paramsJson);
      sel = params.id || params.selectedId || params.row_id || params.rowId
        || params.selected_row_id || params.selectedRowId
        || params.button_id || params.buttonId || params.selection_id || params.selectionId || '';
    } catch {}
  }
  return String(sel || '').trim();
}
async function onMessage(c) {
  let value = clean(c.text, 200);
  if (!value) value = readNativeSelection(c);
  if (!value) return false;
  // Quality button tap: aiodl:<flowId>:q:<n>
  const tap = value.match(/^aiodl:(\d+):q:(\d{1,3})$/);
  if (tap) {
    const flowId = Number(tap[1]);
    const number = Number(tap[2]);
    const flow = getFlow(c, flowId);
    if (!flow) {
      await c.reply('*⏳ This menu expired. Run `.aiodl <url>` again to download.*');
      return true;
    }
    const key = flowKey(c, flowId) + ':q:' + number;
    if (inFlight.has(key)) return true;
    inFlight.add(key);
    try { await deliverOption(c, flow, number); } catch (e) {
      console.error('[AIODL TAP]', e?.stack || e);
      await react(c, '❌');
      await c.reply('❌ *Download failed*\n' + clean(e?.message || 'Unknown error', 220));
    } finally { inFlight.delete(key); }
    return true;
  }
  // Plain number reply, quoted against a tracked menu message.
  if (/^\d{1,2}$/.test(value)) {
    const number = Number(value);
    const session = getSession(c);
    if (!session) return false;
    const message = unwrapMessage(c.m?.message);
    const stanzaId = message?.extendedTextMessage?.contextInfo?.stanzaId;
    const stage = stanzaId ? session.promptStages?.get(stanzaId) : null;
    if (!stage) return false;
    const flow = getFlow(c, stage.flowId);
    if (!flow) {
      await c.reply('*⏳ This menu expired. Run `.aiodl <url>` again to download.*');
      return true;
    }
    const key = flowKey(c, stage.flowId) + ':q:' + number;
    if (inFlight.has(key)) return true;
    inFlight.add(key);
    try { await deliverOption(c, flow, number); } catch (e) {
      console.error('[AIODL REPLY]', e?.stack || e);
      await react(c, '❌');
      await c.reply('❌ *Download failed*\n' + clean(e?.message || 'Unknown error', 220));
    } finally { inFlight.delete(key); }
    return true;
  }
  return false;
}

export default {
  name: 'aiodl',
  aliases: [],
  desc: 'Download a Facebook, TikTok, X or Instagram video, audio or image — pick a quality, the file arrives',
  category: 'social',
  ownerOnly: false,
  hidden: false,
  run,
  onMessage,
};
