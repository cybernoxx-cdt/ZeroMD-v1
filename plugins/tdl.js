// .tdl — Advanced Telegram file downloader (Zero MD v1, rebuilt 2026-12-18).
//
// `.tdl <t.me post link>` downloads the post's file(s) and sends them —
// no selection menu, no "downloading" spam. One editable progress message
// (like .dl: bar + % + speed + ETA, throttled) + reacts only: ⏳ while
// working, ✅ on success, ❌ on failure. Success is the file itself + a
// detail card.
//
// RESOLVE CHAIN (from the 2026-12-18 deep-research pass — no free,
// no-login, unlimited Telegram resolver exists, so it is a chain):
//   1. ShaggyTech telegram/dl API (primary, no Telegram login needed).
//      Sends BOTH `api_key` query param AND `x-api-key` header — the
//      homepage example uses the header, the original integration used
//      the query param; either may be the accepted one.
//   2. t.me page scrape (fallback, no key): og:video / og:image from the
//      public post page. Photos + small videos only; many videos are
//      "Media is too big" (app-only) and documents/audio never appear.
//      Labelled as PREVIEW in the card — never pretend it is the source.
//   3. MTProto (teleproto, GramJS fork) is the real primary — first-party,
//      private channels, albums, all media, up to 2 GB — but it needs
//      api_id/api_hash + a one-time phone login + a saved session string.
//      NOT wired here: no Telegram credentials exist for this bot. If he
//      provides them, MTProto slots in as step 1. Bot API getFile is NOT
//      a resolver (needs a file_id, 20 MiB cap) and yt-dlp has no Telegram
//      extractor — neither is used.
//
// DOWNLOAD (shared with .dl — plugins/dl.js):
//  - Streaming only: fetch -> counting Transform -> pipeline -> temp
//    file. NEVER buffered in memory (the old 120 MB cap is gone — the
//    limit is now 2 GB, WhatsApp's document limit).
//  - SSRF guard, stall watchdog, retry on transient errors, magic-byte
//    type sniff, filename priority: API fileName -> Content-Disposition
//    -> URL basename -> {channel}_{postId}_{index}.{magicExt}.
//  - Albums (API media[], max 10): each file downloaded + sent in turn,
//    labelled "File 2 of 5". WhatsApp has no Telegram-style album.
//  - One download job at a time per worker (disk + bandwidth guard).
//  - Temp files always deleted in `finally`, even on failure.

import { downloadWithRetry, formatBytes, MAX_BYTES, detectFileKind, filenameFromDisposition, sanitizeFileName } from './dl.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = process.env.SHAGGY_API_BASE || 'https://free.shaggytech.online/api/proxy/v1/telegram';
const API_KEY = process.env.SHAGGY_API_KEY || process.env.SHAGGYTECH_API_KEY || '';
const SCRAPE_BASE = process.env.TG_SCRAPE_BASE || 'https://t.me';
const API_TIMEOUT_MS = 30_000;
const SCRAPE_TIMEOUT_MS = 15_000;
const MAX_ALBUM_ITEMS = 10;
const PROGRESS_EDIT_MIN_MS = 5_000;
const PROGRESS_EDIT_MIN_PCT = 5;

const FOOTER = '© Powered By Zero MD\n▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';

let activeJob = null;

const clean = (v, max = 180) => String(v ?? '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + 'm ' + String(s % 60).padStart(2, '0') + 's';
}

// --- Telegram post URL ------------------------------------------------
// Accepts https://t.me/<channel>/<postId>, https://telegram.me/…,
// https://t.me/s/<channel>/<postId> (preview path), forum topics
// https://t.me/<channel>/<topicId>/<postId>, and tg://resolve?domain=
// <channel>&post=<postId>. A channel-only link (no post id) is not a
// file, so it is rejected with usage.
export function parseTelegramUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  // tg://resolve?domain=<channel>&post=<id>
  if (/^tg:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { return null; }
    if (u.hostname.toLowerCase() !== 'resolve') return null;
    const domain = u.searchParams.get('domain') || '';
    const post = u.searchParams.get('post') || '';
    if (!/^[A-Za-z0-9_]{3,}$/.test(domain) || !/^\d+$/.test(post)) return null;
    return { channel: domain, postId: post, url: 'https://t.me/' + domain + '/' + post };
  }
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
  } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 't.me' && host !== 'telegram.me') return null;
  let parts = u.pathname.split('/').filter(Boolean);
  // t.me/s/<channel>/<postId> — drop the preview segment.
  if (parts[0] === 's') parts = parts.slice(1);
  if (parts.length < 2) return null;
  // Private channel/group links look like t.me/c/<chatId>/<postId> — the
  // `c/` segment means there is no public username, so no resolver or
  // scraper can read the post. Accept the format so it is not rejected
  // as an "invalid link", and flag it so run() can explain that.
  if (parts[0] === 'c') {
    if (parts.length < 3) return null;
    if (!/^\d+$/.test(parts[1]) || !/^\d+$/.test(parts[2])) return null;
    return { channel: 'c/' + parts[1], postId: parts[2], url: 'https://t.me/c/' + parts[1] + '/' + parts[2], private: true };
  }
  const channel = parts[0];
  if (!/^[A-Za-z0-9_]{3,}$/.test(channel)) return null;
  // Forum topic link: t.me/<channel>/<topicId>/<postId> — the post id
  // is the LAST numeric segment, not the topic id.
  const tail = parts.slice(1).filter(p => /^\d+$/.test(p));
  if (!tail.length) return null;
  const postId = tail[tail.length - 1];
  return { channel, postId, url: 'https://t.me/' + channel + '/' + postId };
}

// --- ShaggyTech API -----------------------------------------------------
// apiDl resolves a post URL to downloadable files. Returns
// { items: [{ url, fileName }], details, warnings, source: 'api' }.
// Throws with .status / .retryAfter for mapped errors.
export async function apiDl(postUrl, { apiBase = API_BASE, apiKey = API_KEY } = {}) {
  const url = new URL(apiBase + '/dl');
  url.searchParams.set('url', postUrl);
  if (apiKey) {
    url.searchParams.set('api_key', apiKey);
  }
  const headers = { accept: 'application/json', 'user-agent': 'Zero-MD/1.0' };
  if (apiKey) headers['x-api-key'] = apiKey;
  let response;
  try {
    response = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  } catch (e) {
    throw new Error('The download service did not answer in time. Try again in a few minutes.');
  }
  if (response.status === 404) {
    const e = new Error('Post not found — it may have been deleted, or the link is wrong.');
    e.status = 404;
    throw e;
  }
  if (response.status === 429) {
    const e = new Error('RATE_LIMITED');
    e.status = 429;
    const retryAfter = Number(response.headers.get('retry-after') || 0);
    if (retryAfter > 0) e.retryAfter = retryAfter;
    throw e;
  }
  if (!response.ok) {
    const e = new Error('The download service answered HTTP ' + response.status + '. Try again in a few minutes.');
    e.status = response.status;
    throw e;
  }
  const data = await response.json().catch(() => { throw new Error('The download service returned an invalid response.'); });
  if (data?.success === false || data?.status === false) {
    const msg = clean(data.message || data.error || 'API request failed', 220);
    if (/private/i.test(msg)) {
      const e = new Error('PRIVATE_POST');
      e.status = 403;
      throw e;
    }
    if (/not found|deleted|invalid/i.test(msg)) {
      const e = new Error('Post not found — it may have been deleted, or the link is wrong.');
      e.status = 404;
      throw e;
    }
    throw new Error(msg);
  }
  const result = data?.result;
  if (!result || typeof result !== 'object') throw new Error('The download service returned no result for this link.');
  return { items: resolveMediaItems(result), details: result.details || {}, warnings: Array.isArray(result.warnings) ? result.warnings : [], channel: result.channel, postId: result.postId, postUrl: result.postUrl || postUrl, source: 'api' };
}

// One post can hold an album (media[], max 10). The single downloadLink
// wins when present; otherwise each media entry's own link is used.
// An entry without any usable link is skipped, not fatal.
export function resolveMediaItems(result) {
  const items = [];
  const push = (url, name) => {
    const u = String(url || '').trim();
    if (!u || !/^https?:\/\//i.test(u)) return;
    items.push({ url: u, fileName: String(name || '').trim() });
  };
  if (result?.downloadLink) push(result.downloadLink, result.fileName);
  const media = Array.isArray(result?.media) ? result.media : [];
  for (const m of media) {
    if (items.length >= MAX_ALBUM_ITEMS) break;
    if (!m || typeof m !== 'object') continue;
    push(m.downloadLink || m.url || m.src || m.link, m.fileName || m.name || m.file_name);
  }
  return items.slice(0, MAX_ALBUM_ITEMS);
}

// --- t.me scrape fallback ----------------------------------------------
// Public post pages carry og:video / og:image for what the web preview
// can serve (photos + small videos). Documents, audio, voice notes and
// "Media is too big" videos never appear here — those need MTProto.
// Returns { url, kind: 'video'|'image', title } or null.
export function extractOgMedia(html) {
  const text = String(html || '');
  if (!text) return null;
  if (/post not found/i.test(text) || !/tgme_widget_message/i.test(text)) return null;
  if (/media is too big/i.test(text)) return { tooBig: true };
  const meta = (prop) => {
    const m = text.match(new RegExp('<meta[^>]+property=["\']' + prop + '["\'][^>]+content=["\']([^"\']+)["\']', 'i'))
      || text.match(new RegExp('<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']' + prop + '["\']', 'i'));
    return m ? m[1].trim() : '';
  };
  const video = meta('og:video:secure_url') || meta('og:video');
  const image = meta('og:image:secure_url') || meta('og:image');
  const title = meta('og:title') || meta('og:description');
  if (video) return { url: video, kind: 'video', title };
  if (image) return { url: image, kind: 'image', title };
  return null;
}

export async function scrapePost(post, { scrapeBase = SCRAPE_BASE } = {}) {
  const pageUrl = scrapeBase.replace(/\/$/, '') + '/' + post.channel + '/' + post.postId;
  let res;
  try {
    res = await fetch(pageUrl, {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
    });
  } catch {
    return null; // t.me unreachable — the caller reports the API error.
  }
  if (!res.ok) return null;
  const html = await res.text().catch(() => '');
  const found = extractOgMedia(html);
  if (!found || found.tooBig) return found; // tooBig is a real answer, not a failure
  return found;
}

// --- resolve chain ------------------------------------------------------
// API first; on any API failure (or no key) fall back to the t.me scrape.
// Returns { items, details, warnings, channel, postId, postUrl, source }.
// source is 'api' or 'preview'. Throws a mapped, user-facing error only
// when BOTH paths fail.
export async function resolveDownloadItems(post, opts = {}) {
  let apiError = null;
  if (API_KEY || opts.apiBase) {
    try {
      const r = await apiDl(post.url, opts);
      if (r.items.length) return r;
      apiError = new Error('NO_FILE');
    } catch (e) {
      apiError = e;
    }
  }
  // Scrape fallback — public posts only, photos + small videos.
  const scraped = await scrapePost(post, opts).catch(() => null);
  if (scraped && scraped.tooBig) {
    throw new Error('TOO_BIG_PREVIEW');
  }
  if (scraped?.url) {
    const ext = scraped.kind === 'video' ? 'mp4' : 'jpg';
    return {
      items: [{ url: scraped.url, fileName: post.channel + '_' + post.postId + '.' + ext }],
      details: { postTitle: scraped.title || '' },
      warnings: ['preview'],
      channel: post.channel,
      postId: post.postId,
      postUrl: post.url,
      source: 'preview',
    };
  }
  if (apiError) {
    if (apiError.message === 'NO_FILE') throw new Error('This post has no file attached — it is text only.');
    throw apiError;
  }
  throw new Error('Post not found — it may have been deleted, or the link is wrong.');
}

// --- messages -----------------------------------------------------------
function progressText(seen, total, startedAt, label) {
  const elapsed = Math.max(1, Date.now() - startedAt);
  const speed = seen / (elapsed / 1000);
  const speedText = formatBytes(speed) + '/s';
  const head = '⬇️ *Downloading…*' + (label ? ' `(' + label + ')`' : '');
  if (total) {
    const pct = Math.min(100, Math.round((seen / total) * 100));
    const filled = Math.round(pct / 10);
    const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
    const eta = speed > 0 ? ' • `ETA ' + formatDuration(((total - seen) / speed) * 1000) + '`' : '';
    return head + '\n\n`' + bar + ' ' + pct + '%`\n`' + formatBytes(seen) + ' / ' + formatBytes(total) + '` • `' + speedText + '`' + eta;
  }
  return head + '\n\n`' + formatBytes(seen) + '` downloaded • `' + speedText + '`';
}

function detailCard(resolved, detected, fileName, index, total) {
  const d = resolved.details || {};
  const lines = [
    '┌ *📥 TELEGRAM DL 📥* ┐', '',
    '┌ *FILE INFO* ┐',
    '📺 *Channel:* `' + clean(resolved.channel || d.channelTitle, 80) + '`',
    '🔢 *Post:* `' + clean(resolved.postId, 20) + '`',
    '📄 *File:* `' + clean(fileName, 90) + '`',
    '📦 *Size:* `' + formatBytes(detected.size || 0) + '`',
  ];
  const title = clean(d.postExcerpt || d.postTitle, 120);
  if (title) lines.push('🎬 *Title:* `' + title + '`');
  if (total > 1) lines.push('🗂️ *File:* `' + index + ' of ' + total + '`');
  lines.push('🔗 *Source:* `' + clean(resolved.postUrl, 120) + '`');
  const warnings = Array.isArray(resolved.warnings) ? resolved.warnings : [];
  if (warnings.includes('preview')) {
    lines.push('', '⚠️ *Preview quality — Telegram only serves a small preview of this media on the web, not the original file.*');
  } else if (warnings.length) {
    lines.push('', '⚠️ *Preview only — the file was resolved from the post preview, not the source file.*');
  }
  lines.push('', FOOTER);
  return lines.join('\n');
}

async function react(ctx, emoji) {
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key); return; }
  try { await ctx.sock.sendMessage(ctx.jid, { react: { text: emoji, key: ctx.m.key } }); } catch {}
}

function helpText(ctx) {
  return '📥 *Telegram DL*\n\n'
    + '_Download any file from a Telegram post._\n\n'
    + '*Usage:* `' + ctx.prefix + 'tdl <Telegram post link>`\n'
    + '*Example:* `' + ctx.prefix + 'tdl https://t.me/dinkamovieslk/198`\n\n'
    + '*Max size:* `2 GB`';
}

const IMAGE_MEDIA_MAX = 16 * 1024 * 1024;
const VIDEO_MEDIA_MAX = 100 * 1024 * 1024;
const AUDIO_MEDIA_MAX = 16 * 1024 * 1024;

export default {
  name: 'tdl',
  aliases: ['telegramdl', 'tgdl'],
  category: 'download',
  ownerOnly: false,
  desc: 'Download a Telegram post file (image, video, audio or document, up to 2 GB)',
  async run(ctx) {
    const input = clean(ctx.text, 2048).split(/\s+/)[0] || '';
    if (!input) return ctx.reply(helpText(ctx));
    const post = parseTelegramUrl(input);
    if (!post) return ctx.reply('❌ Please provide a valid Telegram post link.\n\n' + helpText(ctx));
    if (post.private) {
      return ctx.reply('🔒 *Private Telegram post*\n\nThis link is from a private channel/group (`t.me/c/…`). Only Telegram itself (MTProto) can read private posts, so this file cannot be fetched from a link.\n\nUse a public channel link instead, like `https://t.me/dinkamovieslk/198`.');
    }
    if (activeJob) {
      return ctx.reply('⏳ *A download is already running*\n\n_Please wait for it to finish, then try again._');
    }
    activeJob = { url: post.url, startedAt: Date.now() };
    let progressMsg = null;
    let lastEditAt = 0;
    let lastPct = -1;
    const editProgress = async (text) => {
      try {
        if (!progressMsg) progressMsg = await ctx.sock.sendMessage(ctx.jid, { text });
        else await ctx.sock.sendMessage(ctx.jid, { text, edit: progressMsg.key });
      } catch {}
    };
    const tmpPaths = [];
    try {
      await react(ctx, '⏳');
      await editProgress('🔍 *Resolving post…*');
      const resolved = await resolveDownloadItems(post);
      const items = resolved.items;
      const total = items.length;
      let sent = 0;
      let limitHit = false;
      const failures = [];
      for (let i = 0; i < total; i++) {
        const item = items[i];
        const label = total > 1 ? (i + 1) + ' of ' + total : '';
        lastEditAt = 0;
        lastPct = -1;
        const onProgress = (seen, totalBytes, startedAt) => {
          const now = Date.now();
          const pct = totalBytes ? Math.min(100, Math.round((seen / totalBytes) * 100)) : -1;
          const due = totalBytes
            ? (now - lastEditAt >= PROGRESS_EDIT_MIN_MS && pct - lastPct >= PROGRESS_EDIT_MIN_PCT)
            : (now - lastEditAt >= PROGRESS_EDIT_MIN_MS);
          if (!due) return;
          lastEditAt = now;
          lastPct = pct;
          void editProgress(progressText(seen, totalBytes, startedAt, label));
        };
        try {
          await editProgress('⬇️ *Downloading…*' + (label ? ' `(' + label + ')`' : '') + '\n\n`0%`');
          const dl = await downloadWithRetry(item.url, { onProgress });
          tmpPaths.push(dl.path);
          // Sniff the first bytes — the real type, never the name.
          const head = Buffer.alloc(Math.min(dl.size, 8192));
          const { open } = await import('node:fs/promises');
          const fh = await open(dl.path, 'r');
          try { await fh.read(head, 0, head.length, 0); } finally { await fh.close(); }
          let fileName = filenameFromDisposition(dl.disposition) || item.fileName;
          if (!fileName) {
            try {
              const b = decodeURIComponent(new URL(dl.finalUrl).pathname.split('/').pop() || '');
              fileName = b;
            } catch {}
          }
          const detected = detectFileKind(head, fileName);
          if (!fileName || !detected.ext || fileName.split('.').pop()?.toLowerCase() !== detected.ext) {
            const stem = String(fileName || post.channel + '_' + post.postId).replace(/\.[^.]*$/, '') || (post.channel + '_' + post.postId);
            fileName = stem + '.' + detected.ext;
          }
          fileName = sanitizeFileName(fileName, post.channel + '_' + post.postId);
          const caption = detailCard(resolved, { ...detected, size: dl.size }, fileName, i + 1, total);
          const sendOpts = { quoted: ctx.m };
          if (detected.kind === 'image' && dl.size <= IMAGE_MEDIA_MAX) {
            await ctx.sock.sendMessage(ctx.jid, { image: { url: dl.path }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
          } else if (detected.kind === 'video' && detected.ext !== 'mkv' && dl.size <= VIDEO_MEDIA_MAX) {
            await ctx.sock.sendMessage(ctx.jid, { video: { url: dl.path }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
          } else if (detected.kind === 'audio' && dl.size <= AUDIO_MEDIA_MAX) {
            await ctx.sock.sendMessage(ctx.jid, { audio: { url: dl.path }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
          } else {
            await ctx.sock.sendMessage(ctx.jid, { document: { url: dl.path }, mimetype: detected.mimetype, fileName, caption }, sendOpts);
          }
          sent++;
        } catch (e) {
          console.error('[TDL] item', i + 1, 'failed:', e?.message || e);
          failures.push(i + 1);
          if (e?.message === 'LIMIT_OVER' || e?.declared) {
            limitHit = true;
            await ctx.reply('⚠️ *LIMIT IS OVER*\n\n_This file is `' + formatBytes(Number(e.declared) || 0) + '` — max is `2 GB`._');
            break;
          }
          // One bad file must not kill the rest of an album.
          if (total > 1) continue;
          throw e;
        }
      }
      if (limitHit && !sent) {
        await editProgress('⚠️ *LIMIT IS OVER*');
        await react(ctx, '❌');
        return;
      }
      if (!sent) throw new Error('Nothing could be downloaded from this post.');
      await editProgress('✅ *Done* — `' + sent + ' of ' + total + '` file' + (total > 1 ? 's' : '') + ' sent' + (failures.length ? ' (`' + failures.join(', ') + '` failed)' : ''));
      await react(ctx, '✅');
    } catch (e) {
      console.error('[TDL]', e?.stack || e);
      await react(ctx, '❌');
      if (progressMsg) await editProgress('❌ *Download failed*').catch(() => {});
      if (e?.message === 'TOO_BIG_PREVIEW') {
        return ctx.reply('⚠️ *Telegram only lets its own app play this video*\n\n_This video is too big for the web preview, so it cannot be fetched from a link. Try forwarding the file itself instead._');
      }
      if (e?.message === 'RATE_LIMITED') {
        const wait = e.retryAfter ? ' (~' + e.retryAfter + 's)' : '';
        return ctx.reply('⏳ *Telegram asked me to slow down*\n\n_The download service is rate-limited' + wait + '. Please wait a bit, then try again — do not resend the link yet._');
      }
      if (e?.message === 'PRIVATE_POST') {
        return ctx.reply('🔒 *Private Telegram post*\n\n_This post is from a private channel/group, so it cannot be fetched from a link._');
      }
      return ctx.reply('❌ *Telegram download failed*\n' + clean(e?.message || 'Unknown error', 220));
    } finally {
      activeJob = null;
      const { unlink } = await import('node:fs/promises');
      for (const p of tmpPaths) await unlink(p).catch(() => {});
    }
  },
};
