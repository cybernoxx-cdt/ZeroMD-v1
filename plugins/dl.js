// .dl — Direct file downloader (Zero MD v1).
//
// `.dl <direct link>` downloads ANY file from a direct URL and sends it
// back — no selection menu, no "downloading" spam. One editable progress
// message (throttled) + reacts only: ⏳ while downloading, ✅ on success,
// ❌ on failure. Success is the file itself + a detail card.
//
// LIMIT: 2 GB (WhatsApp's document limit). A file over 2 GB is refused
// with a clear "LIMIT IS OVER" message — nothing is downloaded.
//
// ADVANCED LOGIC (from the 2026-12-18 deep-research pass):
//  - HEAD pre-check (Content-Length) for an early reject, but NEVER
//    trusted alone — the mid-stream byte counter is authoritative.
//  - Streaming only: fetch -> Readable.fromWeb -> counting Transform ->
//    pipeline -> fs temp file. A 2 GB file is NEVER buffered in memory
//    (fs.readFile hard-fails at >= 2 GiB; buffering 1 GiB costs ~1 GB RAM).
//  - Manual redirects (max 5 hops), re-validated for SSRF on EVERY hop.
//  - SSRF guard: http/https only, private/loopback/link-local/metadata
//    IPs blocked (literal + DNS-resolved, IPv4 + IPv6, ::ffff: unwrap).
//  - Stall watchdog (60s without data) + 20 min overall cap + 30s
//    first-byte timeout. One retry only on transient errors (429/5xx /
//    network); never on 404/403, too-large, or SSRF blocks.
//  - Filename: Content-Disposition (RFC 5987 filename* first) -> final
//    URL basename -> fallback. Type: magic-byte sniff, never the name.
//  - Send: Baileys { url: localPath } streams from disk (never loads the
//    file into memory). Image <= 16 MB goes as image, MP4/WebM <= 100 MB
//    as video, audio <= 16 MB as audio, everything else as document.
//  - One download at a time per worker (disk + bandwidth guard).
//  - Temp file always deleted in `finally`, even on failure.

import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { createWriteStream, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
export const MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB = 2,147,483,648
const MAX_REDIRECTS = 5;
const HEAD_TIMEOUT_MS = 10_000;
const FIRST_BYTE_TIMEOUT_MS = 30_000;
const STALL_TIMEOUT_MS = 60_000;
const OVERALL_TIMEOUT_MS = 20 * 60_000;
const PROGRESS_EDIT_MIN_MS = 5_000;
const PROGRESS_EDIT_MIN_PCT = 5;
const IMAGE_MEDIA_MAX = 16 * 1024 * 1024;
const VIDEO_MEDIA_MAX = 100 * 1024 * 1024;
const AUDIO_MEDIA_MAX = 16 * 1024 * 1024;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const FOOTER = '© Powered By Zero MD\n▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';

// One download at a time per worker — a 2 GB download owns the disk and
// the runner's bandwidth, so a second one waits instead of stacking.
let activeDownload = null;

const clean = (v, max = 200) => String(v ?? '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n, u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  const num = v >= 100 ? String(Math.round(v)) : String(parseFloat(v.toFixed(1)));
  return num + ' ' + units[u];
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + 'm ' + String(s % 60).padStart(2, '0') + 's';
}

// --- SSRF guard ---------------------------------------------------------
export function isPrivateIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  // URL.hostname keeps IPv6 brackets ([::1]) — strip them first.
  let v = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  // Unwrap IPv4-mapped IPv6 (::ffff:127.0.0.1).
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) v = mapped[1];
  if (v.includes(':')) {
    if (v === '::1' || v === '::') return true;
    if (/^fe[89ab][0-9a-f]*:/.test(v)) return true; // fe80::/10 link-local
    if (/^f[c-d][0-9a-f]*:/.test(v)) return true; // fc00::/7 unique-local
    if (v.startsWith('ff')) return true; // multicast
    return false;
  }
  // Not an IP literal at all (a hostname) — not private; DNS decides.
  const parts = v.split('.');
  if (parts.length !== 4 || !parts.every(s => /^\d+$/.test(s))) return false;
  const p = parts.map(Number);
  if (p.some(n => n > 255)) return true; // malformed numeric host — block
  const [a, b, c] = p;
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // 127/8 loopback
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 169 && b === 254) return true; // 169.254/16 link-local + metadata
  if (a === 0) return true; // 0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved
  return false;
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.invalid', '.example', '.test'];
function isBlockedHostname(host) {
  const h = String(host || '').toLowerCase();
  if (!h || h === 'localhost') return true;
  return BLOCKED_SUFFIXES.some(s => h === s.slice(1) || h.endsWith(s));
}

// Parse + static checks (scheme, hostname, literal IP). DNS resolution
// is checked separately in assertPublicHost (every redirect hop).
// allowPrivate is test-only (local server) — run() never passes it.
export function parseDlUrl(value, { allowPrivate = false } = {}) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  let u;
  try {
    // Only prepend a scheme when there is none at all — otherwise a
    // non-http scheme (ftp://…) would be mangled into an https URL.
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
    u = new URL(hasScheme ? raw : 'https://' + raw);
  } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || isBlockedHostname(u.hostname)) return null;
  if (!allowPrivate && isPrivateIp(u.hostname)) return null; // literal IP host
  return u;
}

async function assertPublicHost(url, { allowPrivate = false } = {}) {
  if (allowPrivate) return;
  const host = url.hostname;
  if (isPrivateIp(host)) throw new Error('BLOCKED_PRIVATE');
  let addresses;
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error('Could not resolve the host `' + clean(host, 80) + '`.');
  }
  if (!addresses?.length) throw new Error('Could not resolve the host `' + clean(host, 80) + '`.');
  for (const a of addresses) {
    if (isPrivateIp(a.address)) throw new Error('BLOCKED_PRIVATE');
  }
}

// --- filename / type ----------------------------------------------------
export function filenameFromDisposition(value) {
  if (!value) return '';
  const star = String(value).match(/filename\*\s*=\s*([^;]+)/i);
  if (star) {
    let v = star[1].trim().replace(/^["']|["']$/g, '');
    const m = v.match(/^UTF-8''(.+)$/i);
    try { return decodeURIComponent(m ? m[1] : v); } catch { return m ? m[1] : v; }
  }
  const plain = String(value).match(/filename\s*=\s*("([^"]*)"|[^;]+)/i);
  if (plain) return (plain[2] ?? plain[1]).trim();
  return '';
}

export function sanitizeFileName(name, fallback = 'download') {
  let n = String(name || '')
    .replace(/[\u0000-\u001f\u007f\/\\?%*:|"<>]/g, '')
    .replace(/^\.+/, '').trim();
  if (!n || n === '.' || n === '..') n = fallback;
  if (n.length > 120) {
    const dot = n.lastIndexOf('.');
    n = dot > 20 ? n.slice(0, 100) + n.slice(dot) : n.slice(0, 120);
  }
  return n;
}

const EXT_MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mkv: 'video/x-matroska', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg',
  flac: 'audio/flac', wav: 'audio/wav', m4a: 'audio/mp4',
  pdf: 'application/pdf', zip: 'application/zip', rar: 'application/x-rar-compressed',
  '7z': 'application/x-7z-compressed', epub: 'application/epub+zip',
  apk: 'application/vnd.android.package-archive', txt: 'text/plain',
};
const extOf = (name) => String(name || '').split('.').pop()?.toLowerCase() || '';

// Magic-byte sniff (authoritative) + extension fallback. Same lesson as
// .tdl: a JPEG must never be sent as a video, an .mkv never as a playable
// video (WhatsApp cannot play it — it goes as a document).
export function detectFileKind(buffer, fileName) {
  const ext = extOf(fileName);
  if (!buffer || buffer.length < 4) return { kind: 'document', mimetype: EXT_MIME[ext] || 'application/octet-stream', ext: ext || 'bin' };
  const ascii = (o, n) => buffer.toString('ascii', o, o + n);
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { kind: 'image', mimetype: 'image/jpeg', ext: 'jpg' };
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return { kind: 'image', mimetype: 'image/png', ext: 'png' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return { kind: 'image', mimetype: 'image/webp', ext: 'webp' };
  if (ascii(0, 4) === 'GIF8') return { kind: 'image', mimetype: 'image/gif', ext: 'gif' };
  if (buffer.length >= 8 && ascii(4, 4) === 'ftyp') return { kind: 'video', mimetype: 'video/mp4', ext: 'mp4' };
  if (ascii(0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return { kind: 'audio', mimetype: 'audio/mpeg', ext: 'mp3' };
  if (ascii(0, 4) === 'OggS') return { kind: 'audio', mimetype: 'audio/ogg', ext: 'ogg' };
  if (ascii(0, 4) === 'fLaC') return { kind: 'audio', mimetype: 'audio/flac', ext: 'flac' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return { kind: 'audio', mimetype: 'audio/wav', ext: 'wav' };
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    if (ext === 'mkv') return { kind: 'document', mimetype: 'video/x-matroska', ext: 'mkv' };
    if (ext === 'webm') return { kind: 'video', mimetype: 'video/webm', ext: 'webm' };
    return { kind: 'document', mimetype: 'video/x-matroska', ext: 'mkv' };
  }
  if (ascii(0, 4) === '%PDF') return { kind: 'document', mimetype: 'application/pdf', ext: 'pdf' };
  if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) return { kind: 'document', mimetype: 'application/zip', ext: 'zip' };
  if (ascii(0, 4) === 'Rar!') return { kind: 'document', mimetype: 'application/x-rar-compressed', ext: 'rar' };
  if (ascii(0, 6) === '7z\xbc\xaf\x27\x1c') return { kind: 'document', mimetype: 'application/x-7z-compressed', ext: '7z' };
  return { kind: 'document', mimetype: EXT_MIME[ext] || 'application/octet-stream', ext: ext || 'bin' };
}

const KIND_LABEL = { image: 'Image', video: 'Video', audio: 'Audio', document: 'Document' };
const EXT_LABEL = { pdf: 'PDF', zip: 'ZIP Archive', rar: 'RAR Archive', '7z': '7z Archive', apk: 'APK', epub: 'eBook', txt: 'Text File' };

// --- download core ------------------------------------------------------
function limitError(declared) {
  const e = new Error('LIMIT_OVER');
  e.declared = declared;
  return e;
}

async function headProbe(url, { maxBytes, allowPrivate }) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: '*/*' },
      signal: AbortSignal.timeout(HEAD_TIMEOUT_MS),
    });
    await res.body?.cancel?.().catch(() => {});
    const len = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(len) && len > 0 && len > maxBytes) throw limitError(len);
    return { contentLength: Number.isFinite(len) && len > 0 ? len : null, contentType: res.headers.get('content-type') || '', disposition: res.headers.get('content-disposition') || '' };
  } catch (e) {
    if (e?.message === 'LIMIT_OVER' || e?.declared) throw e;
    return null; // HEAD failed / 405 / no length — proceed to GET, the stream cap decides.
  }
}

async function fetchFinal(startUrl, { signal, allowPrivate }) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = parseDlUrl(current.href || String(current), { allowPrivate });
    if (!u) throw new Error('That link is not a valid `http(s)` download link.');
    await assertPublicHost(u, { allowPrivate });
    const res = await fetch(u, {
      redirect: 'manual',
      headers: { 'user-agent': UA, accept: '*/*', 'accept-language': 'en-US,en;q=0.9' },
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (!loc) throw new Error('The server redirected without a destination (HTTP ' + res.status + ').');
      if (hop === MAX_REDIRECTS) throw new Error('Too many redirects (over ' + MAX_REDIRECTS + ').');
      current = new URL(loc, u);
      continue;
    }
    return { res, finalUrl: u };
  }
  throw new Error('Too many redirects (over ' + MAX_REDIRECTS + ').');
}

function isTransientError(e, status) {
  if (status === 408 || status === 429 || (status >= 500 && status < 600)) return true;
  if (e?.name === 'AbortError') return false;
  if (e?.message === 'LIMIT_OVER' || e?.message === 'BLOCKED_PRIVATE') return false;
  // Network-level failures (DNS mid-flight, reset, timeout) are retryable.
  return e instanceof TypeError || /fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(String(e?.message || ''));
}

// One attempt: HEAD probe -> GET (manual redirects) -> stream to a temp
// file with a byte-counting guard. Returns file metadata. Throws
// LIMIT_OVER (with .declared), BLOCKED_PRIVATE, or a clean message.
export async function downloadToFile(startUrl, { maxBytes = MAX_BYTES, onProgress = null, allowPrivate = false } = {}) {
  const start = parseDlUrl(startUrl, { allowPrivate });
  if (!start) throw new Error('That link is not a valid `http(s)` download link.');
  await assertPublicHost(start, { allowPrivate });

  // Disk guard: a 2 GB download needs 2 GB of free disk.
  try {
    const { bavail, bsize } = await fsp.statfs(tmpdir());
    const free = bavail * bsize;
    if (free < maxBytes + 256 * 1024 * 1024) throw new Error('Not enough free disk space on the server to download this file.');
  } catch (e) {
    if (/Not enough free disk/.test(e?.message || '')) throw e;
    // statfs unavailable — proceed, the stream cap still protects us.
  }

  const probe = await headProbe(start, { maxBytes, allowPrivate });
  const tmpPath = join(tmpdir(), 'zero-md-dl-' + randomBytes(8).toString('hex') + '.part');
  const controller = new AbortController();
  const overallTimer = setTimeout(() => controller.abort(new Error('DOWNLOAD_TIMEOUT')), OVERALL_TIMEOUT_MS);
  const firstByteTimer = setTimeout(() => controller.abort(new Error('FIRST_BYTE_TIMEOUT')), FIRST_BYTE_TIMEOUT_MS);
  let lastChunkAt = Date.now();
  const stallTimer = setInterval(() => {
    if (Date.now() - lastChunkAt > STALL_TIMEOUT_MS) controller.abort(new Error('STALL_TIMEOUT'));
  }, 10_000);
  const cleanupTimers = () => { clearTimeout(overallTimer); clearTimeout(firstByteTimer); clearInterval(stallTimer); };

  try {
    const { res, finalUrl } = await fetchFinal(start, { signal: controller.signal, allowPrivate });
    clearTimeout(firstByteTimer);
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      const e = new Error('The server answered HTTP ' + res.status + '.');
      e.status = res.status;
      throw e;
    }
    const contentType = (res.headers.get('content-type') || probe?.contentType || '').toLowerCase();
    const disposition = res.headers.get('content-disposition') || probe?.disposition || '';
    // An HTML page is an error page, not the file — unless the server
    // explicitly attached it as a download.
    if (contentType.includes('text/html') && !filenameFromDisposition(disposition)) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error('That link returned a webpage, not a file. Use a direct file link.');
    }
    const declared = Number(res.headers.get('content-length') || probe?.contentLength || 0);
    if (Number.isFinite(declared) && declared > 0 && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw limitError(declared);
    }
    if (!res.body) throw new Error('Empty response from the server.');
    let seen = 0;
    const startedAt = Date.now();
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        seen += chunk.length;
        lastChunkAt = Date.now();
        if (seen > maxBytes) {
          controller.abort();
          return cb(limitError(seen));
        }
        if (onProgress) {
          try { onProgress(seen, Number.isFinite(declared) && declared > 0 ? declared : null, startedAt); } catch {}
        }
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(tmpPath), { signal: controller.signal });
    const stat = await fsp.stat(tmpPath);
    if (stat.size > maxBytes) throw limitError(stat.size);
    if (Number.isFinite(declared) && declared > 0 && stat.size !== declared) {
      throw new Error('Download incomplete — got `' + formatBytes(stat.size) + '` of `' + formatBytes(declared) + '`. Try again.');
    }
    if (stat.size < 4) throw new Error('Downloaded file is invalid (empty).');
    return { path: tmpPath, size: stat.size, contentType, disposition, finalUrl: finalUrl.href };
  } finally {
    cleanupTimers();
  }
}

// Retry once on transient errors only (429/5xx/network). Never on 404/403,
// too-large, SSRF blocks, or an HTML page.
export async function downloadWithRetry(url, opts = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await downloadToFile(url, opts);
    } catch (e) {
      lastError = e;
      const transient = isTransientError(e, e?.status);
      if (!transient || attempt === 2) throw e;
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  throw lastError;
}

// --- messages -----------------------------------------------------------
function helpText(ctx) {
  return '📥 *DIRECT DOWNLOADER*\n\n'
    + '_Download any file from a direct link._\n\n'
    + '*Usage:* `' + ctx.prefix + 'dl <link>`\n'
    + '*Example:* `' + ctx.prefix + 'dl https://example.com/file.zip`\n\n'
    + '*Max size:* `2 GB`';
}

function limitText(declared) {
  return '⚠️ *LIMIT IS OVER*\n\n'
    + '_This file is `' + formatBytes(declared) + '` — max is `2 GB`._\n\n'
    + '_Please use a smaller file._';
}

function progressText(seen, total, startedAt) {
  const elapsed = Math.max(1, Date.now() - startedAt);
  const speed = seen / (elapsed / 1000);
  const speedText = formatBytes(speed) + '/s';
  if (total) {
    const pct = Math.min(100, Math.round((seen / total) * 100));
    const filled = Math.round(pct / 10);
    const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
    const eta = speed > 0 ? ' • `ETA ' + formatDuration(((total - seen) / speed) * 1000) + '`' : '';
    return '⬇️ *Downloading…*\n\n`' + bar + ' ' + pct + '%`\n`' + formatBytes(seen) + ' / ' + formatBytes(total) + '` • `' + speedText + '`' + eta;
  }
  return '⬇️ *Downloading…*\n\n`' + formatBytes(seen) + '` downloaded • `' + speedText + '`';
}

function detailCard(fileName, size, detected, sourceUrl) {
  const typeLabel = EXT_LABEL[detected.ext] || KIND_LABEL[detected.kind] || 'File';
  return '┌ *📥 DIRECT DOWNLOAD 📥* ┐\n\n'
    + '┌ *FILE INFO* ┐\n'
    + '📄 *File:* `' + clean(fileName, 90) + '`\n'
    + '📦 *Size:* `' + formatBytes(size) + '`\n'
    + '📁 *Type:* `' + typeLabel + '`\n'
    + '🔗 *Source:* `' + clean(sourceUrl, 120) + '`\n\n'
    + FOOTER;
}

async function react(ctx, emoji) {
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key); return; }
  try { await ctx.sock.sendMessage(ctx.jid, { react: { text: emoji, key: ctx.m.key } }); } catch {}
}

export default {
  name: 'dl',
  aliases: ['download', 'directdl'],
  category: 'download',
  ownerOnly: false,
  desc: 'Download any file from a direct link (max 2 GB) and send it back',
  async run(ctx) {
    const input = clean(ctx.text, 2048).split(/\s+/)[0] || '';
    if (!input) return ctx.reply(helpText(ctx));
    const parsed = parseDlUrl(input);
    if (!parsed) {
      return ctx.reply('❌ *Invalid link*\n\n_Please send a valid `http(s)` direct file link._\n\n' + helpText(ctx));
    }
    if (activeDownload) {
      return ctx.reply('⏳ *A download is already running*\n\n_Please wait for it to finish, then try again._');
    }
    activeDownload = { url: parsed.href, startedAt: Date.now() };
    let tmpPath = null;
    let progressMsg = null;
    let lastEditAt = 0;
    let lastPct = -1;
    const editProgress = async (text) => {
      try {
        if (!progressMsg) progressMsg = await ctx.sock.sendMessage(ctx.jid, { text });
        else await ctx.sock.sendMessage(ctx.jid, { text, edit: progressMsg.key });
      } catch {}
    };
    const onProgress = (seen, total, startedAt) => {
      const now = Date.now();
      const pct = total ? Math.min(100, Math.round((seen / total) * 100)) : -1;
      const due = total
        ? (now - lastEditAt >= PROGRESS_EDIT_MIN_MS && pct - lastPct >= PROGRESS_EDIT_MIN_PCT)
        : (now - lastEditAt >= PROGRESS_EDIT_MIN_MS);
      if (!due) return;
      lastEditAt = now;
      lastPct = pct;
      void editProgress(progressText(seen, total, startedAt));
    };
    try {
      await react(ctx, '⏳');
      await editProgress('⬇️ *Downloading…*\n\n`0%`');
      const dl = await downloadWithRetry(parsed.href, { onProgress });
      tmpPath = dl.path;
      // Sniff the first bytes — the real type, never the name.
      const head = Buffer.alloc(Math.min(dl.size, 8192));
      const fh = await fsp.open(tmpPath, 'r');
      try { await fh.read(head, 0, head.length, 0); } finally { await fh.close(); }
      const baseName = (() => {
        try { const b = basename(new URL(dl.finalUrl).pathname); return b ? decodeURIComponent(b) : ''; } catch { return ''; }
      })();
      let fileName = filenameFromDisposition(dl.disposition) || baseName;
      const detected = detectFileKind(head, fileName);
      if (!fileName || !extOf(fileName)) fileName = (fileName ? fileName.replace(/\.[^.]*$/, '') : 'download') + '.' + detected.ext;
      fileName = sanitizeFileName(fileName);
      const caption = detailCard(fileName, dl.size, detected, dl.finalUrl);
      const sendOpts = { quoted: ctx.m };
      if (detected.kind === 'image' && dl.size <= IMAGE_MEDIA_MAX) {
        await ctx.sock.sendMessage(ctx.jid, { image: { url: tmpPath }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
      } else if (detected.kind === 'video' && detected.ext !== 'mkv' && dl.size <= VIDEO_MEDIA_MAX) {
        await ctx.sock.sendMessage(ctx.jid, { video: { url: tmpPath }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
      } else if (detected.kind === 'audio' && dl.size <= AUDIO_MEDIA_MAX) {
        await ctx.sock.sendMessage(ctx.jid, { audio: { url: tmpPath }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
      } else {
        await ctx.sock.sendMessage(ctx.jid, { document: { url: tmpPath }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
      }
      await editProgress('✅ *Done* — `' + clean(fileName, 80) + '` (`' + formatBytes(dl.size) + '`)');
      await react(ctx, '✅');
    } catch (e) {
      console.error('[DL]', e?.stack || e);
      await react(ctx, '❌');
      if (progressMsg) await editProgress('❌ *Download failed*').catch(() => {});
      if (e?.message === 'LIMIT_OVER' || e?.declared) {
        return ctx.reply(limitText(Number(e.declared) || 0));
      }
      if (e?.message === 'BLOCKED_PRIVATE') {
        return ctx.reply('🔒 *Blocked link*\n\n_This link points to a private or local address, so it cannot be downloaded._');
      }
      if (e?.message === 'DOWNLOAD_TIMEOUT' || e?.message === 'STALL_TIMEOUT' || e?.message === 'FIRST_BYTE_TIMEOUT') {
        return ctx.reply('⏱️ *Download timed out*\n\n_The server was too slow or stopped responding. Try again, or use a smaller file._');
      }
      return ctx.reply('❌ *Download failed*\n' + clean(e?.message || 'Unknown error', 220));
    } finally {
      activeDownload = null;
      if (tmpPath) await fsp.unlink(tmpPath).catch(() => {});
    }
  },
};
