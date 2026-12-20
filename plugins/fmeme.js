// Zero MD — Fake Meme maker (.fmeme).
// API: Tenuka (my-d-k-x-apis-web.netlify.app), NO key required.
//   GET /api/tools/fake-meme?text=<text>
//   -> the meme image itself (image/png, SpongeBob holding a blank sign).
//
// BUG (proven live Dec 20): the API IGNORES the text entirely — it returns
// the SAME byte-identical blank template (736x545 PNG, 374,573 B,
// md5 28e710ccd60abd4f955d3e8b6015e415) for ANY text ("Zero MD",
// "kaud ponnaya?", "kaud ponnaya? 😒", "HELLO123" all identical). The
// Dec 19 check only verified size/dimensions, never that text was drawn.
// FIX: the plugin still fetches the blank template from the API (it is the
// only source of the template), then draws the user's text onto the sign
// itself with ffmpeg drawtext (static-ffmpeg setup ported from
// plugins/pornhub.js; DejaVuSans-Bold font downloaded at runtime and
// cached in os.tmpdir()). If the font or ffmpeg cannot be set up, the
// plugin FAILS with a clear error — it NEVER silently sends the blank
// template as if it worked.
// Sign box on the 736x545 template (measured by pixel scan Dec 20):
// white sign interior x ~378-655, y ~38-362, red border at x ~375.
// Text box used here: x 395, y 55, w 245, h 290 (15px inset from the
// border, so wrapped text never touches it).
// Emoji: DejaVu has no colour-emoji glyphs, so emoji / non-BMP chars are
// stripped from the RENDERED text only; the caption keeps the full
// original text. Emoji-only text sends the template as-is with the
// full-text caption (nothing to draw).
// Usage: .fmeme <text> — the text is rendered on the sign.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const API_BASE = (process.env.FMEME_API_BASE || 'https://my-d-k-x-apis-web.netlify.app').replace(/\/+$/, '');
const ENDPOINT = '/api/tools/fake-meme';
const MAX_TEXT = 120;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024; // WhatsApp image limit
const BRAND_LINE = '> ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Sign text box (see header comment).
const SIGN_BOX = { x: 395, y: 55, w: 245, h: 290 };

const clean = (v, max = 180) => String(v ?? '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

async function react(c, emoji) {
  // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
  if (emoji === '✅') { await sendCompleteReaction(c.sock, c.jid, c.m.key); return; }
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}

// Fetch the meme image as a Buffer. The API returns the image directly
// (not a JSON wrapper), so a non-image response means an error page.
async function fetchMeme(text) {
  const url = new URL(API_BASE.replace(/\/+$/, '') + ENDPOINT);
  url.searchParams.set('text', text);
  const response = await fetch(url, {
    headers: {
      accept: 'image/png,image/jpeg,image/*,*/*;q=0.8',
      'user-agent': BROWSER_UA
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(45000)
  });
  if (!response.ok) throw new Error('Meme API HTTP ' + response.status + '.');
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (!type.startsWith('image/')) {
    throw new Error('The meme API did not return an image. Try again later.');
  }
  if (!response.body) throw new Error('The meme API returned an empty response.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const part = Buffer.from(chunk);
    total += part.length;
    if (total > MAX_IMAGE_BYTES) throw new Error('The meme image is too big to send on WhatsApp.');
    chunks.push(part);
  }
  if (!total) throw new Error('The meme API returned an empty image.');
  const buffer = Buffer.concat(chunks, total);
  const isPng = buffer.length >= 8 && buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG';
  const isJpeg = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
  if (!isPng && !isJpeg) throw new Error('The meme API did not return a valid image. Try again later.');
  return { buffer, size: total, mimetype: isPng ? 'image/png' : 'image/jpeg' };
}

// --- ffmpeg (static setup ported from plugins/pornhub.js) ----------------
// The GitHub Actions runner does NOT ship ffmpeg, so the plugin uses a
// system ffmpeg when present and otherwise downloads a static build
// once per runner.
// Env override (FMEME_FFMPEG_URLS) is read lazily so tests can point the
// setup at a dead URL first and at the real sources afterwards.
function ffmpegSources() {
  const raw = process.env.FMEME_FFMPEG_URLS;
  if (raw) {
    return raw.split(',').map(s => s.trim()).filter(Boolean).map(url => ({ url, kind: 'custom' }));
  }
  return [
    { url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz', kind: 'btbn' },
    { url: 'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz', kind: 'johnvansickle' }
  ];
}

let ffmpegPath = null; // cached resolved ffmpeg binary for this process
let ffmpegPromise = null; // in-flight setup, so parallel renders share one download

function runCapture(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => { if (!done) { done = true; resolve(result); } };
    let child;
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { return finish({ ok: false, code: -1, stderr: '', stdout: '' }); }
    let stderr = '';
    let stdout = '';
    if (child.stderr) child.stderr.on('data', (d) => { stderr += String(d).slice(-2000); });
    // Keep the FULL stdout (capped): the drawtext probe searches the whole
    // -filters list, and slicing each chunk to its tail drops the early
    // filters — that bug made hasDrawtext reject every build (Dec 20).
    if (child.stdout) child.stdout.on('data', (d) => { if (stdout.length < 262144) stdout += String(d).slice(0, 262144 - stdout.length); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ ok: false, code: -1, stderr, stdout }); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); finish({ ok: false, code: -1, stderr, stdout }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ ok: code === 0, code, stderr, stdout }); });
  });
}

// drawtext lives in libfreetype — a minimal ffmpeg (e.g. the GitHub runner's
// system build) can run -version fine yet have NO drawtext filter, which the
// Dec 20 live failure proved ("No such filter: 'drawtext'"). A binary only
// counts when the filter list actually contains drawtext.
async function hasDrawtext(bin) {
  const probe = await runCapture(bin, ['-hide_banner', '-filters'], 10000);
  return probe.ok && (probe.stdout || '').includes('drawtext');
}

// Cache root for the downloaded ffmpeg build + font. Overridable so tests
// can give each plugin instance its own cache — without it, one instance's
// setup deletes another's extracted build (the Dec 20 [2c] failure: a fresh
// instance's nodrawtext setup rm -rf'd the shared extract dir, leaving the
// main instance's cached ffmpeg path dangling).
function cacheRoot() { return process.env.FMEME_CACHE_ROOT || tmpdir(); }

// System ffmpeg first; otherwise download a static build once per runner.
// Never throws — returns the ffmpeg path, or '' when setup failed.
async function ensureFfmpeg() {
  if (ffmpegPath) return ffmpegPath;
  if (ffmpegPromise) return ffmpegPromise;
  ffmpegPromise = (async () => {
    const sys = await runCapture('ffmpeg', ['-version'], 10000);
    if (sys.ok) {
      if (await hasDrawtext('ffmpeg')) { ffmpegPath = 'ffmpeg'; return ffmpegPath; }
      console.warn('[FMEME FFMPEG] System ffmpeg has no drawtext filter, trying static builds.');
    }
    const dir = join(cacheRoot(), 'zero-md-ffmpeg');
    try { await mkdir(dir, { recursive: true }); } catch {}
    for (const source of ffmpegSources()) {
      try {
        const archive = join(dir, 'ffmpeg.tar.xz');
        const response = await fetch(source.url, {
          headers: { 'user-agent': BROWSER_UA },
          redirect: 'follow',
          signal: AbortSignal.timeout(180000)
        });
        if (!response.ok || !response.body) continue;
        await pipeline(response.body, createWriteStream(archive));
        const extractDir = join(dir, 'extract');
        await rm(extractDir, { recursive: true, force: true });
        await mkdir(extractDir, { recursive: true });
        // --no-same-owner: the BtbN tarball is owned by uid 1001; without
        // this, tar exits 2 ("Cannot change ownership") on root runners
        // even though the files extract fine — and the old code treated
        // that exit code as a failed setup, killing the static path.
        // The binary's presence (not tar's exit code) is the real test.
        // Targeted extract first: the BtbN tarball unpacks to ~450 MB
        // (ffmpeg + ffprobe + extras) and a small /tmp (this VM's is a
        // 512 MB tmpfs) cannot hold the archive + the full tree — ENOSPC
        // killed a live proof run Dec 20. The ffmpeg binary alone is
        // ~80 MB. Fall back to a full extract if the patterns miss.
        let found = '';
        await runCapture('tar', ['--no-same-owner', '-xJf', archive, '-C', extractDir, '--wildcards', '*/bin/ffmpeg', '*/ffmpeg'], 120000);
        found = await findFfmpegBinary(extractDir);
        if (!found) {
          await rm(extractDir, { recursive: true, force: true });
          await mkdir(extractDir, { recursive: true });
          const tar = await runCapture('tar', ['--no-same-owner', '-xJf', archive, '-C', extractDir], 120000);
          found = await findFfmpegBinary(extractDir);
          if (!found) {
            console.warn('[FMEME FFMPEG] Static build (' + source.kind + '): no ffmpeg binary after extract (tar ok: ' + tar.ok + ').');
            continue;
          }
        }
        await chmod(found, 0o755);
        const check = await runCapture(found, ['-version'], 10000);
        if (!check.ok) continue;
        if (!(await hasDrawtext(found))) {
          console.warn('[FMEME FFMPEG] Static build (' + source.kind + ') has no drawtext filter, skipping.');
          continue;
        }
        ffmpegPath = found;
        console.log('[FMEME FFMPEG] using static build: ' + found + ' (' + source.kind + ')');
        return ffmpegPath;
      } catch (error) {
        console.warn('[FMEME FFMPEG] Static build failed (' + source.kind + '):', clean(error?.message || error, 140));
      }
    }
    ffmpegPromise = null; // allow a later retry (e.g. after a config change)
    return '';
  })();
  return ffmpegPromise;
}

async function findFfmpegBinary(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name === 'ffmpeg') return full;
    }
  }
  return '';
}

// --- font (DejaVuSans-Bold, downloaded at runtime, cached) ---------------
// The GitHub repo path (dejavu-fonts/.../raw/main/src/...) 404s — the TTFs
// are not in the repo. The npm package dejavu-fonts-ttf serves the same
// file on jsDelivr (primary) and unpkg (fallback); both verified Dec 20
// (705,684 B, md5 132839e7a052c2bc6771b6818aad85bd, TTF magic 00 01 00 00).
// Env override (FMEME_FONT_URLS) is read lazily so tests can point the
// download at a dead URL first and at a good one afterwards.
function fontUrls() {
  const raw = process.env.FMEME_FONT_URLS;
  if (raw) return raw.split(',').map(s => s.trim()).filter(Boolean);
  return [
    'https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSans-Bold.ttf',
    'https://unpkg.com/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSans-Bold.ttf'
  ];
}
const FONT_NAME = 'DejaVuSans-Bold.ttf';

let fontPath = null; // cached resolved font path for this process
let fontPromise = null;

async function isValidTtf(path) {
  try {
    const st = await stat(path);
    if (!st.isFile() || st.size < 10000) return false;
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(4);
      const { bytesRead } = await fh.read(buf, 0, 4, 0);
      if (bytesRead < 4) return false;
      // TrueType (00 01 00 00), OpenType CFF (OTTO), or 'true'.
      return (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00)
        || buf.toString('ascii', 0, 4) === 'OTTO'
        || buf.toString('ascii', 0, 4) === 'true';
    } finally {
      await fh.close().catch(() => {});
    }
  } catch { return false; }
}

// Download the font once per runner and cache it in os.tmpdir().
// Never throws — returns the font path, or '' when it could not be fetched.
async function ensureFont() {
  if (fontPath) return fontPath;
  if (fontPromise) return fontPromise;
  fontPromise = (async () => {
    const dir = join(cacheRoot(), 'zero-md-fmeme');
    try { await mkdir(dir, { recursive: true }); } catch {}
    const cached = join(dir, FONT_NAME);
    if (await isValidTtf(cached)) { fontPath = cached; return fontPath; }
    for (const url of fontUrls()) {
      try {
        const response = await fetch(url, {
          headers: { 'user-agent': BROWSER_UA },
          redirect: 'follow',
          signal: AbortSignal.timeout(60000)
        });
        if (!response.ok || !response.body) continue;
        // When the server sends content-encoding (jsDelivr gzips the
        // file), content-length is the COMPRESSED size while fetch writes
        // the decompressed bytes — so only compare sizes when the body
        // arrives unencoded.
        const encoding = (response.headers.get('content-encoding') || 'identity').toLowerCase();
        const expected = encoding === 'identity' ? (Number(response.headers.get('content-length') || 0) || 0) : 0;
        await pipeline(response.body, createWriteStream(cached));
        // A partial download (e.g. ENOSPC mid-write, seen Dec 20) can
        // still carry valid TTF magic in its first bytes — reject it by
        // size when the server told us the full length, and never let a
        // truncated file sit in the cache as if it were good.
        if (expected > 0) {
          const got = (await stat(cached).catch(() => null))?.size || 0;
          if (got !== expected) {
            console.warn('[FMEME] font download from ' + url + ' was truncated (' + got + ' of ' + expected + ' bytes).');
            await rm(cached, { force: true }).catch(() => {});
            continue;
          }
        }
        if (await isValidTtf(cached)) {
          fontPath = cached;
          console.log('[FMEME] font cached: ' + cached);
          return fontPath;
        }
        console.warn('[FMEME] font download from ' + url + ' was not a valid TTF.');
      } catch (error) {
        console.warn('[FMEME] font download failed (' + url + '):', clean(error?.message || error, 140));
      }
    }
    fontPromise = null; // allow a later retry
    return '';
  })();
  return fontPromise;
}

// --- text layout (wrap + auto-shrink to fit the sign box) ----------------
// Width factors (x fontsize) for DejaVu Sans Bold — measured against real
// renders Dec 20 ("ponnaya?" fs 44: model 227px, actual 229px;
// "Zero MD" fs 44: model 213px, actual 203px). Slightly conservative on
// purpose: overestimating keeps text inside the box.
function charFactor(ch) {
  if (ch === ' ') return 0.34;
  if (/[A-Z]/.test(ch)) return 0.82;
  if (/[a-z]/.test(ch)) return 0.68;
  if (/[0-9]/.test(ch)) return 0.72;
  if (/[.,!?;:'"]/.test(ch)) return 0.40;
  return 0.68;
}
const textWidth = (s, fs) => [...s].reduce((a, ch) => a + charFactor(ch) * fs, 0);

function wrapLines(text, fs, maxW) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const cand = cur ? cur + ' ' + w : w;
    if (textWidth(cand, fs) <= maxW || !cur) {
      if (textWidth(cand, fs) > maxW && cand.length > 1) {
        // One word wider than the box — hard-split it.
        let part = '';
        for (const ch of cand) {
          if (textWidth(part + ch, fs) > maxW && part) { lines.push(part); part = ch; }
          else part += ch;
        }
        cur = part;
      } else cur = cand;
    } else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}

// Biggest fontsize (44 -> 14) whose wrapped lines fit the sign box.
// Line height is 1.45 x fontsize: drawtext's real per-line height is
// fontsize x the font's internal leading (~1.16 for DejaVu) PLUS the
// line_spacing below (0.25 x fontsize) = ~1.41 x fontsize. The Dec 20
// first run used 1.25 and the 8-line render spilled above AND below the
// box (top gutter 377 px, bottom 84 px) — 1.45 leaves a safety margin.
function layoutText(text) {
  for (let fs = 44; fs >= 14; fs -= 2) {
    const lines = wrapLines(text, fs, SIGN_BOX.w);
    const lineHeight = Math.round(fs * 1.45);
    if (lines.length * lineHeight <= SIGN_BOX.h) return { fs, lines };
  }
  const lines = wrapLines(text, 14, SIGN_BOX.w);
  const maxLines = Math.max(1, Math.floor(SIGN_BOX.h / Math.round(14 * 1.45)));
  return { fs: 14, lines: lines.slice(0, maxLines) };
}

// Strip what DejaVu cannot draw from the RENDERED text only: emoji and
// other non-BMP characters, variation selectors, ZWJ, soft hyphen, and
// backslashes (drawtext escape). The caption keeps the full original.
function stripForRender(text) {
  return [...String(text)]
    .filter((ch) => {
      const cp = ch.codePointAt(0);
      if (cp > 0xFFFF) return false;
      if (cp === 0xFE0F || cp === 0x200D || cp === 0x00AD) return false;
      if (ch === '\\') return false;
      return true;
    })
    .join('')
    .replace(/\s+/g, ' ').trim();
}

const escFilter = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// Draw renderText onto the template with ffmpeg drawtext. Returns the
// rendered PNG buffer. Throws on any failure — the caller must NOT fall
// back to sending the blank template.
async function renderMeme(templateBuffer, renderText) {
  const ffmpeg = await ensureFfmpeg();
  if (!ffmpeg) throw new Error('The meme renderer (ffmpeg) could not be set up on the server. Try again later.');
  const font = await ensureFont();
  if (!font) throw new Error('The meme font could not be downloaded on the server. Try again later.');
  const { fs, lines } = layoutText(renderText);
  const dir = await mkdtemp(join(tmpdir(), 'fmeme-'));
  try {
    const inPath = join(dir, 'template.png');
    const textPath = join(dir, 'text.txt');
    const outPath = join(dir, 'meme.png');
    await writeFile(inPath, templateBuffer);
    await writeFile(textPath, lines.join('\n'), 'utf8');
    const vf = 'drawtext=fontfile=\'' + escFilter(font) + '\':textfile=\'' + escFilter(textPath)
      + '\':fontsize=' + fs + ':fontcolor=black:expansion=none'
      + ':x=' + SIGN_BOX.x + '+(' + SIGN_BOX.w + '-text_w)/2'
      + ':y=' + SIGN_BOX.y + '+(' + SIGN_BOX.h + '-text_h)/2'
      + ':line_spacing=' + Math.round(fs * 0.25);
    const run = await runCapture(ffmpeg, ['-y', '-i', inPath, '-vf', vf, '-frames:v', '1', '-c:v', 'png', outPath], 60000);
    if (!run.ok) {
      console.error('[FMEME] drawtext failed:', (run.stderr || '').slice(-400));
      throw new Error('The meme text could not be drawn. Try again later.');
    }
    const out = await readFile(outPath);
    const isPng = out.length >= 8 && out[0] === 0x89 && out.toString('ascii', 1, 4) === 'PNG';
    if (!isPng) throw new Error('The meme text could not be drawn. Try again later.');
    if (out.equals(templateBuffer)) {
      // The render produced the blank template — the text never landed.
      throw new Error('The meme text could not be drawn. Try again later.');
    }
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export default {
  name: 'fmeme',
  aliases: ['fakememe', 'meme'],
  desc: 'Make a SpongeBob fake meme with your text',
  category: 'fun',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const text = clean(c.text, MAX_TEXT + 20);
    if (!text) {
      return c.reply('😂 *FAKE MEME*\n\nUsage: ' + c.prefix + 'fmeme <text>\n\nExample: ' + c.prefix + 'fmeme Zero MD\n\n' + BRAND_LINE);
    }
    if (text.length > MAX_TEXT) {
      return c.reply('❌ Maximum ' + MAX_TEXT + ' characters for a meme. Your text is ' + text.length + ' characters.');
    }
    try {
      await react(c, '⏳');
      const meme = await fetchMeme(text);
      const renderText = stripForRender(text);
      let image = meme.buffer;
      let mimetype = meme.mimetype;
      if (renderText) {
        // The API never draws the text — draw it here. A failure here is
        // an error, never a silent blank meme.
        image = await renderMeme(meme.buffer, renderText);
        mimetype = 'image/png';
      }
      const caption = '😂 *FAKE MEME*\n\n📝 *Text:* `' + clean(text, 120) + '`\n\n' + BRAND_LINE;
      await c.sock.sendMessage(c.jid, {
        image,
        mimetype,
        caption
      }, { quoted: c.m });
      await react(c, '✅');
    } catch (error) {
      console.error('[FMEME]', error?.message || error);
      await c.reply('❌ *Fake Meme Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  }
};
