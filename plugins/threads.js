// Zero MD — Threads post downloader (Tenuka threadsv2 API).
// API: my-d-k-x-apis-web.netlify.app, NO key required.
//   GET /api/download/threadsv2?url=<threads-post-link>
//     -> { status, creator, result: { title, thumbnail, type,
//          downloads: [{ type: "video"|"image", url }] } }
//     -> { status, result: { status: false, message: "No download links
//          found. The post may be private, text-only, or removed." } }
// Verified live Dec 20: the v1 endpoint (/api/download/threads) is DOWN
// — its backend (snapthreads.net) is Cloudflare-blocked on every post —
// so v2 is the only route. v2 is tried first; v1 is attempted ONLY when
// v2 fails at the transport level (never when v2 answers cleanly).
// The download URLs are acxcdn proxy links; they fetch fine from Node
// (verified live: 720x1280 h264 MP4, 2.3 MB, md5 38dee3be…). The API
// returns ONE rendition per media item — that is the highest available,
// so it is picked automatically (no quality buttons to show).
// Flow: .threads <link> -> resolve -> 1 item: detail card with format
// buttons (Video/Photo + Document); all-images (2-10): detail card
// with Photos/Documents buttons; otherwise: native menu + numbered
// text list -> pick an item -> its format buttons -> tap a format ->
// send it. Format taps are self-describing (th:<id>:fmt:<n|album>:
// <video|photo|doc>) so they always route to the item they name.
// A number reply quoting a format card still picks the menu item when
// the flow is at the menu stage, and is ignored (logged, never a wrong
// send) in a single/album flow, which has no menu to pick from.
// Size: WhatsApp documents cap at 2 GB. Over the cap -> the boxed
// LIMIT OVERLOAD message + direct link, never a faked send. Files are
// streamed to disk (dl.js downloadWithRetry) and sent from disk.
// Delivery is react-only (⏳ while working, ✅ when sent) — no
// "Downloading..." text message.
import { Button } from '@dnuzi/baileys';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { downloadWithRetry, formatBytes, sanitizeFileName, detectFileKind, MAX_BYTES } from './dl.js';
import { unlink } from 'node:fs/promises';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = (process.env.THREADS_API_BASE || 'https://my-d-k-x-apis-web.netlify.app').replace(/\/+$/, '');
const API_PATH_V2 = process.env.THREADS_API_PATH || '/api/download/threadsv2';
const API_PATH_V1 = '/api/download/threads';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const TTL = 15 * 60 * 1000;
const MAX_ALBUM = 10;
const VIDEO_MEDIA_MAX = 100 * 1024 * 1024;
const IMAGE_MEDIA_MAX = 16 * 1024 * 1024;
const sessions = new Map();
const inFlight = new Set();
let sequence = 0;

// WhatsApp document cap (2 GiB). Read dynamically so tests can lower it.
const maxBytes = () => {
  const v = Number(process.env.THREADS_MAX_BYTES || 0);
  return Number.isFinite(v) && v > 0 ? v : MAX_BYTES;
};

const clean = (v, max = 180) => String(v ?? '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

const keyOf = c => getPluginSessionKey(c);

const safeHttps = value => {
  try {
    const u = new URL(String(value || ''));
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : '';
  } catch { return ''; }
};

const safeHttp = value => {
  try {
    const u = new URL(String(value || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.toString() : '';
  } catch { return ''; }
};

function save(map, key, value) {
  const prev = map.get(key);
  const id = Number.isInteger(value?.id) ? value.id : ++sequence;
  const merged = { ...value, id, at: Date.now() };
  if (prev?.promptStages && !merged.promptStages) merged.promptStages = prev.promptStages;
  if (prev?.promptId && !merged.promptId) merged.promptId = prev.promptId;
  map.set(key, merged);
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
  // Batch 54: Eli-routed direct delivery is silent — no 🔎/⏳/❌ emoji
  // reacts (download silence); only the ✅ Complete sticker stays.
  if (c.direct && emoji !== '✅') return;
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(c.sock, c.jid, c.m.key); return; }
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}

// Bottom branding — exactly ONCE per message, at the very bottom.
const BRAND_LINE = '> ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';

// --- link parsing -------------------------------------------------------
// Accepts threads.net / threads.com, with or without scheme:
//   @user/post/<code>, /t/<code>, /share/<code>, /post/<code>.
// Normalises the host to https://www.threads.com and PRESERVES the
// path form: the API resolves /share/ codes but NOT the same code
// as /t/ (a share code rewritten to /t/ answers "No download
// links found"). Returns '' for anything that is not a Threads
// post link.
export function parseThreadsLink(input) {
  const raw = String(input || '').trim().split(/\s+/)[0] || '';
  if (!raw) return '';
  let u;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    u = new URL(hasScheme ? raw : 'https://' + raw);
  } catch { return ''; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'threads.net' && host !== 'threads.com') return '';
  const parts = u.pathname.split('/').filter(Boolean);
  // @user/post/<code>
  if (parts.length >= 3 && parts[1] === 'post') {
    const code = parts[2];
    if (/^[A-Za-z0-9_-]+$/.test(code)) return 'https://www.threads.com/' + parts[0] + '/post/' + code;
    return '';
  }
  // /t/<code>, /share/<code> or /post/<code> — keep the path form
  // exactly as given; only the host is normalised.
  if (parts.length >= 2 && (parts[0] === 't' || parts[0] === 'share' || parts[0] === 'post')) {
    const code = parts[1];
    if (/^[A-Za-z0-9_-]+$/.test(code)) return 'https://www.threads.com/' + parts[0] + '/' + code;
    return '';
  }
  return '';
}

// --- API ----------------------------------------------------------------
async function fetchApi(path, postUrl) {
  const url = API_BASE.replace(/\/+$/, '') + path + '?url=' + encodeURIComponent(postUrl);
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': BROWSER_UA },
    signal: AbortSignal.timeout(45000),
    redirect: 'follow'
  });
  const raw = await response.text();
  let body;
  try { body = JSON.parse(raw); }
  catch { throw new Error('The Threads API did not return a JSON response (HTTP ' + response.status + ').'); }
  if (!response.ok) {
    throw new Error(clean(body?.message || body?.error || 'Threads API HTTP ' + response.status, 220));
  }
  return body;
}

function isTransient(e) {
  if (!e) return false;
  const s = String(e?.message || '');
  return e instanceof TypeError || /fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|HTTP 5/i.test(s);
}

// Parse the threadsv2 result. Returns null when the shape is unusable.
// The API answers cleanly (status:false + message) for private,
// text-only, deleted and garbage links — that message is surfaced
// verbatim, never replaced with a generic error.
export function parseResult(body) {
  const r = body?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  if (r.status === false) return { ok: false, message: clean(r.message || 'No download links found.', 220) };
  const downloads = Array.isArray(r.downloads) ? r.downloads.map((d, i) => ({
    index: i,
    type: d?.type === 'video' ? 'video' : (d?.type === 'image' ? 'image' : ''),
    url: safeHttp(d?.url)
  })).filter(d => d.type && d.url) : [];
  // The API prefixes every title with "@threadster.app: " — that is the
  // resolver service's name, not the post author, so strip it.
  const title = clean(String(r.title || '').replace(/^@threadster\.app:\s*/i, ''), 150);
  return {
    ok: true,
    title,
    thumbnail: safeHttps(r.thumbnail),
    type: r.type === 'video' ? 'video' : 'image',
    downloads
  };
}

// Resolve a post link. Returns { ok, post?, message? }. v2 first; v1
// only when v2 fails at the transport level (its backend is
// Cloudflare-blocked right now, so a v1 attempt is cheap insurance,
// not a second opinion on a clean v2 answer).
async function resolvePost(postUrl) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const parsed = parseResult(await fetchApi(API_PATH_V2, postUrl));
      if (!parsed) throw new Error('The Threads API returned an unexpected response.');
      if (!parsed.ok) return parsed;
      if (!parsed.downloads.length) {
        return { ok: false, message: 'No download links found. The post may be private, text-only, or removed.' };
      }
      return parsed;
    } catch (e) {
      lastError = e;
      if (!isTransient(e) || attempt === 2) break;
      await new Promise(r => setTimeout(r, 2500));
    }
  }
  // Transport-level v2 failure only — try the v1 endpoint once.
  try {
    const parsed = parseResult(await fetchApi(API_PATH_V1, postUrl));
    if (!parsed) throw lastError;
    if (!parsed.ok) return parsed;
    if (!parsed.downloads.length) {
      return { ok: false, message: 'No download links found. The post may be private, text-only, or removed.' };
    }
    return parsed;
  } catch {
    throw lastError;
  }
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

// Record a message id this plugin sent, with the stage it belongs to
// ('results'), so a later number reply quoting it is routed to the
// right stage. Keeps the last 20.
function trackPromptId(c, id, stage) {
  if (!id) return;
  const s = get(sessions, keyOf(c));
  if (!s) return;
  if (!s.promptStages) s.promptStages = new Map();
  s.promptStages.set(String(id), stage);
  while (s.promptStages.size > 20) s.promptStages.delete(s.promptStages.keys().next().value);
}

// Multi-section native list (tamil pattern): item rows chunked into
// sections of 10.
function nativeRows(session, rows, buttonText = 'Choose Media') {
  const sections = [];
  for (let start = 0; start < rows.length; start += 10) {
    const chunk = rows.slice(start, start + 10);
    sections.push({
      title: 'MEDIA ' + (start + 1) + '-' + (start + chunk.length),
      rows: chunk.map((row, i) => ({
        id: 'th:' + session.id + ':' + (row.id || ('result:' + (start + i + 1))),
        title: clean(row.title, 24),
        description: clean(row.description || '', 72)
      }))
    });
  }
  return [{ text: buttonText, sections }];
}

function buildResultRows(items) {
  return items.map((item, i) => ({
    id: 'result:' + (i + 1),
    title: (i + 1) + '. ' + (item.type === 'video' ? '🎬 Video' : '🖼️ Photo'),
    description: item.type === 'video' ? 'Video — best quality' : 'Photo — full size'
  }));
}

function listText(post, items) {
  const lines = ['🧵 *THREADS — ' + (post.title ? clean(post.title, 90) : 'Post') + '*', '', '*' + items.length + ' media item' + (items.length === 1 ? '' : 's') + '*', ''];
  items.forEach((item, i) => {
    lines.push((i + 1) + '. ' + (item.type === 'video' ? '🎬 Video' : '🖼️ Photo'));
  });
  lines.push(
    '',
    'Tap an item in the menu, or reply with the item number.',
    '',
    BRAND_LINE
  );
  return lines.join('\n');
}

async function sendMediaMenu(c, session, post) {
  const items = session.items;
  const text = listText(post, items);
  const rows = buildResultRows(items);
  let sent = null;
  if (post.thumbnail) {
    try {
      sent = await c.sock.sendMessage(c.jid, {
        image: { url: post.thumbnail },
        caption: text,
        footer: '',
        nativeFlow: nativeRows(session, rows, 'Choose Media')
      }, { quoted: c.m });
    } catch {
      sent = null;
    }
  }
  if (!sent) {
    sent = await c.sock.sendMessage(c.jid, {
      text,
      footer: '',
      nativeFlow: nativeRows(session, rows, 'Choose Media')
    }, { quoted: c.m });
  }
  const current = get(sessions, keyOf(c));
  if (current?.id === session.id && sent?.key?.id) {
    sessions.set(keyOf(c), { ...current, promptId: sent.key.id, at: Date.now() });
  }
  trackPromptId(c, sent?.key?.id, 'results');
  return sent;
}

// Over the 2 GB WhatsApp document cap — do NOT fake a send. A nice
// LIMIT OVERLOAD message with the direct link, so the user can still
// get the file themselves.
function limitOverloadText(fileName, sizeBytes, directUrl, postUrl) {
  const lines = [
    '╭━━━〔 ⚠️ *LIMIT OVERLOAD* 〕━━━╮',
    '',
    '📄 *File:* `' + clean(fileName, 90) + '`',
    '📦 *Size:* `' + formatBytes(sizeBytes) + '`',
    '📏 *Limit:* `2 GB`',
    '',
    '_This file is too big to send on WhatsApp._',
    '_Download it directly from the link below:_',
    '',
    '🔗 ' + directUrl,
    postUrl ? '🧵 ' + postUrl : '',
    '',
    BRAND_LINE
  ];
  return lines.filter(l => l !== '').join('\n');
}

function detailCaption(post, item, sizeBytes) {
  const lines = ['🧵 *' + (post.title ? clean(post.title, 140) : 'Threads Post') + '*'];
  lines.push('🎥 *Type:* `' + (item.type === 'video' ? 'Video' : 'Photo') + '`');
  lines.push('✨ *Quality:* `Best available`');
  if (sizeBytes) lines.push('📦 *Size:* `' + formatBytes(sizeBytes) + '`');
  lines.push('');
  lines.push(BRAND_LINE);
  return lines.join('\n');
}

// Best-effort size probe for the format card (HEAD, 5s). Returns the
// content-length in bytes, or null when the host does not answer it —
// the card then shows without a size line. Never throws, never blocks
// the card for long. A non-OK answer is ignored: its content-length
// would be the error page's, not the file's.
async function probeSize(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(5000) });
    await res.body?.cancel?.().catch(() => {});
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    return Number.isFinite(len) && len > 0 ? len : null;
  } catch { return null; }
}

function formatCardText(post, item, sizeBytes, isAlbum, count, itemLabel) {
  const lines = ['🧵 *' + (post.title ? clean(post.title, 140) : 'Threads Post') + '*'];
  if (isAlbum) {
    lines.push('🖼️ *Type:* `Photos`');
    lines.push('🔢 *Items:* `' + count + '`');
  } else {
    lines.push('🎥 *Type:* `' + (item.type === 'video' ? 'Video' : 'Photo') + '`');
    if (itemLabel) lines.push('🔢 *Item:* `' + itemLabel + '`');
  }
  lines.push('✨ *Quality:* `Best available`');
  if (sizeBytes) lines.push('📦 *Size:* `' + formatBytes(sizeBytes) + '`');
  lines.push('', 'Choose how to receive ' + (isAlbum ? 'them' : 'it') + ' below.', '', BRAND_LINE);
  return lines.join('\n');
}

// Format card: quick-reply buttons to choose how an item (or the whole
// album) is received — native media, or as a Document. Same flow
// identity as the menu, self-describing ids (th:<id>:fmt:<n|album>:
// <video|photo|doc>) — a tap can never route to the wrong item.
// target: a 0-based item index, or 'album'.
async function sendFormatCard(c, session, target) {
  const isAlbum = target === 'album';
  const index = isAlbum ? -1 : Number(target);
  const item = isAlbum ? null : session.items?.[index];
  if (!isAlbum && !item) {
    await say(c, '❌ Invalid media selection.');
    return null;
  }
  const sizeBytes = isAlbum ? null : await probeSize(item.url);
  const itemLabel = (!isAlbum && session.mode === 'results')
    ? (index + 1) + ' of ' + session.items.length : '';
  const caption = formatCardText(session.post, item, sizeBytes, isAlbum, session.items.length, itemLabel);
  const btn = new Button(c.sock).setBody(caption).setFooter('');
  if (isAlbum) {
    btn.reply('🖼️ Photos', 'th:' + session.id + ':fmt:album:photo');
    btn.reply('📄 Documents', 'th:' + session.id + ':fmt:album:doc');
  } else if (item.type === 'video') {
    btn.reply('🎬 Video', 'th:' + session.id + ':fmt:' + (index + 1) + ':video');
    btn.reply('📄 Document', 'th:' + session.id + ':fmt:' + (index + 1) + ':doc');
  } else {
    btn.reply('🖼️ Photo', 'th:' + session.id + ':fmt:' + (index + 1) + ':photo');
    btn.reply('📄 Document', 'th:' + session.id + ':fmt:' + (index + 1) + ':doc');
  }
  const sent = await btn.send(c.jid, { quoted: c.m });
  const current = get(sessions, keyOf(c));
  if (current?.id === session.id && sent?.key?.id) {
    sessions.set(keyOf(c), { ...current, promptId: sent.key.id, at: Date.now() });
    trackPromptId(c, sent.key.id, 'formats');
  }
  return sent;
}

// Download one media item and send it. format: 'video' | 'photo'
// (native) or 'doc' (always as a document, same file, same name).
// Returns true when handled (sent, overload, or a clean error reply).
async function deliverItem(c, session, index, format) {
  const item = session.items?.[index];
  if (!item) {
    await say(c, '❌ Invalid media selection.');
    return true;
  }
  const actionKey = session.id + ':item:' + (index + 1) + ':' + format;
  if (inFlight.has(actionKey)) return true;
  inFlight.add(actionKey);
  try {
    await react(c, '⏳');
    const fileNameBase = sanitizeFileName(
      (session.post?.title ? session.post.title.slice(0, 60) : 'threads') + '-' + (index + 1),
      'threads-' + (index + 1)
    );
    let allowPrivate = false;
    try {
      const u = new URL(item.url);
      allowPrivate = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
    } catch {}
    let dlFile = null;
    try {
      dlFile = await downloadWithRetry(item.url, { maxBytes: maxBytes(), allowPrivate });
    } catch (e) {
      if (e?.message === 'LIMIT_OVER' || e?.declared) {
        await say(c, limitOverloadText(
          fileNameBase + (item.type === 'video' ? '.mp4' : '.jpg'),
          Number(e.declared) || 0, item.url, session.postUrl
        ));
        return true;
      }
      throw e;
    }
    try {
      const head = Buffer.alloc(Math.min(dlFile.size, 8192));
      const { open } = await import('node:fs/promises');
      const fh = await open(dlFile.path, 'r');
      try { await fh.read(head, 0, head.length, 0); } finally { await fh.close(); }
      const detected = detectFileKind(head, fileNameBase);
      const ext = detected.kind === 'video' ? 'mp4' : (detected.ext || (item.type === 'video' ? 'mp4' : 'jpg'));
      const fileName = sanitizeFileName(fileNameBase + '.' + ext);
      const caption = detailCaption(session.post, item, dlFile.size);
      let sent = null;
      if (format === 'doc') {
        sent = await c.sock.sendMessage(c.jid, {
          document: { url: dlFile.path }, mimetype: detected.mimetype, fileName, caption
        }, { quoted: c.m });
      } else if (detected.kind === 'video' && dlFile.size <= VIDEO_MEDIA_MAX) {
        sent = await c.sock.sendMessage(c.jid, {
          video: { url: dlFile.path }, mimetype: detected.mimetype, fileName, caption
        }, { quoted: c.m });
      } else if (detected.kind === 'image' && dlFile.size <= IMAGE_MEDIA_MAX) {
        sent = await c.sock.sendMessage(c.jid, {
          image: { url: dlFile.path }, mimetype: detected.mimetype, fileName, caption
        }, { quoted: c.m });
      } else {
        sent = await c.sock.sendMessage(c.jid, {
          document: { url: dlFile.path }, mimetype: detected.mimetype, fileName, caption
        }, { quoted: c.m });
      }
      // Track the delivered file: in the menu flow a number reply
      // quoting it picks another item (results stage); in a single /
      // album flow it is tracked as a format-stage message, so a number
      // quoting it is ignored with a log instead of picking a menu
      // that does not exist.
      trackPromptId(c, sent?.key?.id, session.mode === 'results' ? 'results' : 'formats');
      await react(c, '✅');
    } finally {
      if (dlFile?.path) await unlink(dlFile.path).catch(() => {});
    }
    return true;
  } catch (error) {
    console.error('[THREADS] Deliver:', error?.message || error);
    await say(c, '❌ *Threads Download Failed*\n' + clean(error?.message || 'Unknown error', 220));
    return true;
  } finally {
    inFlight.delete(actionKey);
  }
}

// Batch 54 — Eli-routed direct delivery (no format card, no menu):
//   single item  -> deliver it (video as video, image as photo)
//   all-images   -> the whole album as photos
//   mixed multi  -> the first video if any, else the first item
// Audio asked on a video item: Threads exposes no separate audio
// track, so the video is sent with an honest note — never a fake
// audio file, never a refusal.
async function deliverDirect(c, session) {
  const wantAudio = c.eliIntent?.media === 'audio';
  if (session.mode === 'album') return deliverAlbum(c, session, 'photo');
  if (session.mode === 'single') {
    const out = await deliverItem(c, session, 0, session.items[0].type === 'video' ? 'video' : 'photo');
    if (wantAudio && session.items[0].type === 'video') {
      await say(c, '🎵 _Threads has no separate audio track for this post — sending the video instead._');
    }
    return out;
  }
  const firstVideo = session.items.findIndex(i => i.type === 'video');
  const index = firstVideo >= 0 ? firstVideo : 0;
  const out = await deliverItem(c, session, index, firstVideo >= 0 ? 'video' : 'photo');
  if (wantAudio && firstVideo >= 0) {
    await say(c, '🎵 _Threads has no separate audio track for this post — sending the video instead._');
  }
  return out;
}

// All-images album (2-10 photos): send them all, first one carrying
// the detail card, the rest plain. format: 'photo' (images) or 'doc'
// (every photo as a document). One failure does not stop the rest.
async function deliverAlbum(c, session, format) {
  const items = session.items;
  let sent = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const actionKey = session.id + ':album:' + (i + 1) + ':' + format;
    if (inFlight.has(actionKey)) continue;
    inFlight.add(actionKey);
    try {
      await react(c, '⏳');
      let allowPrivate = false;
      try {
        const u = new URL(item.url);
        allowPrivate = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
      } catch {}
      let dlFile = null;
      try {
        dlFile = await downloadWithRetry(item.url, { maxBytes: maxBytes(), allowPrivate });
      } catch (e) {
        if (e?.message === 'LIMIT_OVER' || e?.declared) {
          await say(c, limitOverloadText('threads-photo-' + (i + 1) + '.jpg', Number(e.declared) || 0, item.url, session.postUrl));
          continue;
        }
        throw e;
      }
      try {
        const head = Buffer.alloc(Math.min(dlFile.size, 8192));
        const { open } = await import('node:fs/promises');
        const fh = await open(dlFile.path, 'r');
        try { await fh.read(head, 0, head.length, 0); } finally { await fh.close(); }
        const detected = detectFileKind(head, 'photo.jpg');
        const fileName = sanitizeFileName((session.post?.title ? session.post.title.slice(0, 50) : 'threads') + '-' + (i + 1) + '.' + (detected.ext || 'jpg'));
        const caption = i === 0 ? detailCaption(session.post, item, dlFile.size) : undefined;
        let sentMsg;
        if (format === 'doc') {
          const msg = { document: { url: dlFile.path }, mimetype: detected.mimetype, fileName };
          if (caption) msg.caption = caption;
          sentMsg = await c.sock.sendMessage(c.jid, msg, { quoted: c.m });
        } else {
          const msg = { image: { url: dlFile.path }, mimetype: detected.mimetype, fileName };
          if (caption) msg.caption = caption;
          sentMsg = await c.sock.sendMessage(c.jid, msg, { quoted: c.m });
        }
        // Album flow has no menu: delivered photos are tracked as a
        // format-stage message, so a number quoting one is ignored
        // with a log instead of picking a menu that does not exist.
        trackPromptId(c, sentMsg?.key?.id, 'formats');
        sent++;
      } finally {
        if (dlFile?.path) await unlink(dlFile.path).catch(() => {});
      }
    } catch (error) {
      console.error('[THREADS] Album item:', error?.message || error);
      await say(c, '❌ Photo ' + (i + 1) + ' failed: ' + clean(error?.message || 'Unknown error', 120));
    } finally {
      inFlight.delete(actionKey);
    }
  }
  if (sent > 0) await react(c, '✅');
  return true;
}

function helpText(c) {
  return '🧵 *THREADS DOWNLOADER*\n\n'
    + '_Download photos and videos from a public Threads post in the best available quality._\n\n'
    + '*Usage:* `' + (c.prefix || '.') + 'threads <threads-post-link>`\n'
    + '*Example:* `' + (c.prefix || '.') + 'threads https://www.threads.com/@user/post/ABC123`\n\n'
    + '*Max size:* `2 GB`';
}

export default {
  name: 'threads',
  aliases: ['thdl'],
  desc: 'Download photos and videos from a Threads post in best quality',
  category: 'social',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const raw = String(c.text || '').trim();
    if (!raw) return say(c, helpText(c));
    const postUrl = parseThreadsLink(raw);
    if (!postUrl) {
      return say(c, '❌ *Invalid Threads link*\n\n_Please send a public Threads post link, e.g._\n`https://www.threads.com/@user/post/ABC123`\n\n' + helpText(c));
    }
    try {
      await react(c, '🔎');
      const resolved = await resolvePost(postUrl);
      if (!resolved.ok) {
        await say(c, '❌ *Threads Download Failed*\n' + clean(resolved.message || 'No download links found.', 220));
        return;
      }
      const post = { title: resolved.title, thumbnail: resolved.thumbnail, type: resolved.type };
      const items = resolved.downloads;
      const prev = get(sessions, keyOf(c));
      if (items.length === 1) {
        save(sessions, keyOf(c), { id: prev?.id, mode: 'single', items, post, postUrl });
        const session = get(sessions, keyOf(c));
        if (c.direct) return deliverDirect(c, session);
        await sendFormatCard(c, session, 0);
        return;
      }
      const allImages = items.every(i => i.type === 'image');
      if (allImages && items.length <= MAX_ALBUM) {
        save(sessions, keyOf(c), { id: prev?.id, mode: 'album', items, post, postUrl });
        const session = get(sessions, keyOf(c));
        if (c.direct) return deliverDirect(c, session);
        await sendFormatCard(c, session, 'album');
        return;
      }
      save(sessions, keyOf(c), { id: prev?.id, mode: 'results', items, post, postUrl });
      const session = get(sessions, keyOf(c));
      if (c.direct) return deliverDirect(c, session);
      await sendMediaMenu(c, session, post);
    } catch (error) {
      console.error('[THREADS] Resolve:', error?.message || error);
      await say(c, '❌ *Threads Download Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  },

  async onMessage(c) {
    const key = keyOf(c);
    const session = get(sessions, key);
    if (!session) return false;
    const value = String(c.text || '').trim();
    const context = getContextInfo(c.m?.message);

    // Button taps carry their own routing id (th:<id>:...) — do not
    // reject a tap on an older menu. Only plain-text replies are pinned,
    // and only to a message THIS plugin sent (any stage it belongs to).
    const isTap = /^th:\d+:/.test(value);
    if (!isTap && context.stanzaId && session.promptStages && !session.promptStages.has(context.stanzaId)) {
      return false;
    }
    // The stage a plain-text reply belongs to: the message it quotes,
    // else the session's current mode.
    const replyStage = (context.stanzaId && session.promptStages?.get(context.stanzaId)) || session.mode;

    // Format tap: th:<id>:fmt:<n|album>:<video|photo|doc>. The id is
    // self-describing, so a tap always routes to the item it names —
    // never to whatever the session happens to point at now.
    const fmtMatch = value.match(/^th:(\d+):fmt:(album|\d{1,2}):(video|photo|doc)$/);
    if (fmtMatch) {
      if (Number(fmtMatch[1]) !== session.id) return false;
      const kind = fmtMatch[3];
      if (fmtMatch[2] === 'album') {
        if (session.mode !== 'album') {
          await say(c, '❌ Invalid format selection.');
          return true;
        }
        return deliverAlbum(c, session, kind);
      }
      const index = Number(fmtMatch[2]) - 1;
      const item = session.items?.[index];
      if (!item) {
        await say(c, '❌ Invalid media selection.');
        return true;
      }
      const nativeKind = item.type === 'video' ? 'video' : 'photo';
      if (kind !== 'doc' && kind !== nativeKind) {
        await say(c, '❌ Invalid format selection.');
        return true;
      }
      return deliverItem(c, session, index, kind);
    }

    // Menu pick: native row tap (th:<id>:result:N). Shows the item's
    // format buttons — it does NOT send the file directly any more.
    // A tap on a stale menu (the flow has since moved to a single /
    // album post) is ignored with a log, never sent from the new items.
    const resultMatch = value.match(/^th:(\d+):result:(\d{1,2})$/);
    if (resultMatch) {
      if (Number(resultMatch[1]) !== session.id) return false;
      if (session.mode !== 'results') {
        console.warn('[THREADS] Result tap ignored (not a menu flow):', value, 'mode:', session.mode, 'session:', session.id);
        return true;
      }
      const index = Number(resultMatch[2]) - 1;
      if (!session.items?.[index]) {
        await say(c, '❌ Invalid media selection.');
        return true;
      }
      await sendFormatCard(c, session, index);
      return true;
    }

    // Number reply: only a menu pick, and only when the flow is at the
    // menu stage. Quoting the format card in the menu flow still picks
    // the menu item; quoting it in a single/album flow has no menu to
    // pick from — log it and ignore it, never send the wrong file and
    // never drop it silently.
    if (/^\d{1,2}$/.test(value)) {
      if (session.mode === 'results' && (replyStage === 'results' || replyStage === 'formats')) {
        const index = Number(value) - 1;
        if (!session.items?.[index]) {
          await say(c, '❌ Invalid media selection.');
          return true;
        }
        await sendFormatCard(c, session, index);
        return true;
      }
      console.warn('[THREADS] Number reply ignored (not a menu flow):', value, 'stage:', replyStage, 'mode:', session.mode, 'session:', session.id);
      return true;
    }

    if (isTap) {
      console.warn('[THREADS] Unhandled tap/reply:', value, 'session:', session.id);
    }
    return false;
  }
};
