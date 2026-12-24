// Batch 44 — standalone `.baiscopes` plugin.
// The user asked (Dec 24 ~22:37): "baiscope, sinhala cartoons mewa ko" —
// where are these in the Movie Category? Baiscopes existed only as a
// source inside the `.movie` aggregator (batches 38 + 41). The bot's house
// pattern is one plugin per source (.cz, .tamil, .pupil, ...), so this
// standalone command puts it in `🎬 Movies & Downloads`.
// Two resolvers, searched in parallel, merged + deduped by URL (DKX wins):
//   - DKX (DARK-KNIGHT) API — no key: /api/movie/baiscopes-search,
//     /api/movie/baiscopes-details. Details dllinks are direct files.
//   - Supun API — SUPUN_API_KEY as the apikey query param (same pattern
//     as tamil.js): /baiscopes/search, /baiscopes/details (result.links[]
//     with /links/ URLs), /baiscopes/dl?url= at TAP time to resolve each
//     /links/ URL to a direct MP4 on drive.baiscopeslk.workers.dev.
// Quality buttons in the SAME message (Dnuz Button ≤4, nativeFlow list >4,
// numbered-text fallback; poster pre-uploaded via prepareButtonImage).
// 2 GB cap: over cap -> honest LIMIT OVERLOAD + direct link, never faked.
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { getPluginSessionKey } from '../lib/plugin-session.js';
import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { downloadWithRetry, formatBytes, MAX_BYTES, sanitizeFileName, detectFileKind } from './dl.js';
import { readFile } from 'node:fs/promises';
import { unlink } from 'node:fs/promises';

const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
const SEARCH_TIMEOUT_MS = 25_000;
const DETAILS_TIMEOUT_MS = 45_000;
const RESOLVE_TIMEOUT_MS = 90_000;
const SESSION_TTL_MS = 30 * 60_000;
const MAX_RESULTS = 20;
const MAX_PER_SOURCE = 10;
const MAX_QUALITIES = 10;
const MAX_QUALITY_BUTTONS = 4;
const MAX_FLOWS_PER_CHAT = 30;

const DKX_BASE = process.env.MOVIE_DKX_BASE || 'https://my-d-k-x-apis-web.netlify.app';
const SUPUN_BASE = process.env.MOVIE_SUPUN_BASE || 'https://supunofc.site/api';

// --- small helpers (same shapes as plugins/movie.js) -----------------------
const clean = (v, n = 200) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, n);
const cleanLabel = (v) => clean(v, 24);
const shortError = (e, n = 80) => clean(e?.message || e?.code || String(e ?? 'unknown error'), n);
const normalizeUrl = (raw) => {
  try {
    const u = new URL(String(raw));
    return (u.hostname + u.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch { return String(raw || '').trim().toLowerCase(); }
};
// parseSizeBytes: 1024-based (matches tamil.js), e.g. '1.77 GB' -> bytes.
const parseSizeBytes = (v) => {
  if (typeof v === 'number') return v;
  const m = String(v ?? '').trim().match(/^([\d.]+)\s*([KMGT]?B?)$/i);
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = (m[2] || '').toUpperCase();
  const pow = unit === 'KB' ? 1 : unit === 'MB' ? 2 : unit === 'GB' ? 3 : unit === 'TB' ? 4 : 0;
  return Math.round(n * (1024 ** pow));
};
const isLoopbackUrl = (raw) => {
  try {
    const h = new URL(String(raw)).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
  } catch { return false; }
};
const yearFromTitle = (t) => {
  const m = String(t || '').match(/\b(19|20)\d{2}\b/);
  return m ? Number(m[0]) : null;
};
// DKX dllinks can be absolute https URLs or bare values.
const isValidDkxUrl = (value, hostRe) => {
  if (typeof value !== 'string' || value.length < 8) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && hostRe.test(u.hostname) && u.pathname.length > 1;
  } catch { return false; }
};
// Host label for a download link: accepts a full URL OR a bare hostname.
const hostLabel = (url) => {
  let host = '';
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { host = String(url || '').split('/')[0].toLowerCase(); }
  if (host.includes('pixeldrain')) return 'Pixeldrain';
  if (host.includes('drive.google')) return 'Google Drive';
  if (host.includes('baiscopeslk')) return 'Baiscopes Drive';
  if (host.includes('dl.cinemx')) return 'CineMX';
  if (host.includes('sinhalacartoons')) return 'Cartoon';
  if (host.includes('sinhalasub')) return 'SinhalaSub';
  return host || 'Download';
};

async function fetchJson(url, { headers = {}, timeout = 30_000 } = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + (body?.message || body?.error || text.slice(0, 80) || 'request failed'));
  if (body && body.success === false) throw new Error(body.message || body.error || 'API error');
  return body;
}
const dkxApi = (endpoint, params = {}, timeout = SEARCH_TIMEOUT_MS) => {
  const url = new URL(DKX_BASE + '/api/movie/' + endpoint);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return fetchJson(url.toString(), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ZeroMD-Movie/1.0)' }, timeout });
};
// Never resolve a root-relative path against the base (the sub-path would
// drop — the Wal Katha bug). Join base + '/' + endpoint instead.
const supunApi = (endpoint, params = {}, timeout = SEARCH_TIMEOUT_MS) => {
  const key = process.env.SUPUN_API_KEY;
  if (!key) throw new Error('SUPUN_API_KEY GitHub Actions Secret is not configured');
  const url = new URL(SUPUN_BASE + '/' + endpoint);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('apikey', key);
  return fetchJson(url.toString(), { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' }, timeout });
};

// --- Baiscopes: search (both resolvers, in parallel) -----------------------
async function searchBaiscopesDkx(query) {
  const body = await dkxApi('baiscopes-search', { text: query });
  const rows = Array.isArray(body?.result) ? body.result : [];
  return rows
    .filter((r) => isValidDkxUrl(r?.link || r?.url, /baiscopes\.lk$/))
    .slice(0, MAX_PER_SOURCE)
    .map((r) => ({
      source: 'baiscopes', via: 'dkx', title: clean(r.title, 140),
      year: Number(r.year) || yearFromTitle(r.title),
      url: r.link || r.url, poster: r.image || r.poster || '',
    }));
}
async function searchBaiscopesSupun(query) {
  const body = await supunApi('baiscopes/search', { query });
  const rows = Array.isArray(body?.result) ? body.result : (Array.isArray(body?.results) ? body.results : (Array.isArray(body?.items) ? body.items : []));
  return rows
    .filter((r) => isValidDkxUrl(r?.link || r?.url, /baiscopes\.lk$/))
    .slice(0, MAX_PER_SOURCE)
    .map((r) => ({
      source: 'baiscopes', via: 'supun', title: clean(r.title, 140),
      year: Number(r.year) || yearFromTitle(r.title),
      url: r.link || r.url, poster: r.image || r.poster || '',
    }));
}
// DKX items first, then Supun, dedupe by URL (DKX wins).
const mergeSearch = (lists) => {
  const out = [];
  const seen = new Set();
  for (const list of lists) for (const item of list) {
    const key = normalizeUrl(item.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.slice(0, MAX_RESULTS);
};

// --- Baiscopes: details (per resolver) -------------------------------------
async function getBaiscopesDetailsDkx(url) {
  const body = await dkxApi('baiscopes-details', { url }, DETAILS_TIMEOUT_MS);
  const r = body?.result;
  if (!r) throw new Error('No details returned');
  const seen = new Set();
  const qualities = [];
  for (const d of Array.isArray(r.dllinks) ? r.dllinks : []) {
    const direct = d?.dllink || d?.url;
    if (!direct || seen.has(direct)) continue;
    seen.add(direct);
    qualities.push({
      label: 'Download • ' + hostLabel(direct),
      size: d?.size ? clean(d.size, 24) : '',
      sizeBytes: parseSizeBytes(d?.size),
      raw: { direct },
    });
  }
  return {
    title: clean(r.title || r.maintitle || 'Baiscopes Movie', 140),
    year: yearFromTitle(r.date) || yearFromTitle(r.title) || null,
    poster: r.image || r.poster || '', qualities: qualities.slice(0, MAX_QUALITIES),
  };
}
async function getBaiscopesDetailsSupun(url) {
  const body = await supunApi('baiscopes/details', { url }, DETAILS_TIMEOUT_MS);
  const r = body?.result;
  if (!r) throw new Error('No details returned');
  const seen = new Set();
  const qualities = [];
  for (const d of Array.isArray(r.links) ? r.links : []) {
    const linksUrl = d?.url;
    if (!linksUrl || seen.has(linksUrl)) continue;
    seen.add(linksUrl);
    qualities.push({
      label: 'Download • ' + hostLabel(d?.host || linksUrl),
      size: d?.size ? clean(d.size, 24) : '',
      sizeBytes: parseSizeBytes(d?.size),
      raw: { supunDlUrl: linksUrl },
    });
  }
  return {
    title: clean(r.title || r.originalTitle || 'Baiscopes Movie', 140),
    year: yearFromTitle(r.releaseDate) || yearFromTitle(r.title) || null,
    poster: r.poster || '', qualities: qualities.slice(0, MAX_QUALITIES),
  };
}
// Supun /dl resolves a /links/ URL to a direct MP4 (at tap time only).
async function resolveSupunDl(linksUrl) {
  const body = await supunApi('baiscopes/dl', { url: linksUrl }, RESOLVE_TIMEOUT_MS);
  const dl = body?.result && typeof body.result === 'object' ? body.result : body;
  const direct = dl?.downloadUrl;
  if (!direct || dl?.ok === false) throw new Error('No direct link returned for ' + linksUrl);
  return { direct, fileName: dl?.fileName || '' };
}

// --- shared delivery -------------------------------------------------------
const limitOverloadText = (title, sizeBytes, directUrl) =>
  '🚫 *LIMIT OVERLOAD*\n🎬 *Title:* `' + clean(title, 100) + '`\n📦 *Size:* `' + formatBytes(sizeBytes) + '`\n_The file is over the 2 GB limit for WhatsApp. Download it directly:_\n' + directUrl + '\n\n' + FOOTER;
const statusTextFor = (title, quality) =>
  '⏳ *PREPARING YOUR DOWNLOAD*\n🎬 *Title:* `' + clean(title, 90) + '`\n🎥 *Quality:* `' + clean(quality.label, 40) + '`\n📦 *Size:* `' + clean(quality.size || 'Unknown', 24) + '`\n_Resolving the direct link…_\n\n' + FOOTER;

// Deliver one quality: status message, resolve, 2 GB check, download,
// sniff the bytes for the real extension, send as document, done edit.
async function deliverBaiscopes(c, flow, qIndex) {
  const quality = flow.qualities?.[qIndex];
  if (!quality) { await c.reply('❌ *Baiscopes Failed*\nThat quality is no longer available. Run `.baiscopes ' + clean(flow.query || '', 40) + '` again.'); return; }
  const title = flow.pick.title || flow.details?.title || 'Baiscopes Movie';
  const statusMsg = await c.reply(statusTextFor(title, quality));
  const editStatus = (text) => c.sock.sendMessage(c.jid, { text }, { edit: statusMsg.key }).catch(() => {});
  try {
    let direct = quality.raw?.direct || null;
    let supunFileName = '';
    if (!direct && quality.raw?.supunDlUrl) {
      await editStatus('⏳ *Checking download link…*');
      const resolved = await resolveSupunDl(quality.raw.supunDlUrl);
      direct = resolved.direct;
      supunFileName = resolved.fileName;
    }
    if (!direct) {
      await editStatus('❌ *Baiscopes Failed*\nThe resolver did not return a direct link for `' + clean(quality.label, 40) + '`.\n\nTry another quality.');
      return;
    }
    if (quality.sizeBytes && quality.sizeBytes > MAX_BYTES) {
      await editStatus(limitOverloadText(title, quality.sizeBytes, direct));
      return;
    }
    const guessName = supunFileName || (title + ' ' + quality.label.replace(/^Download • /, ''));
    const lastProgress = { at: 0, pct: -1 };
    const dlFile = await downloadWithRetry(direct, {
      allowPrivate: isLoopbackUrl(direct),
      onProgress: async ({ percent, downloaded, total }) => {
        const now = Date.now();
        if (now - lastProgress.at < 5000 && Math.floor(percent / 5) === Math.floor(lastProgress.pct / 5)) return;
        lastProgress.at = now; lastProgress.pct = percent;
        const bar = '█'.repeat(Math.floor(percent / 10)) + '░'.repeat(10 - Math.floor(percent / 10));
        await editStatus('⬇️ *Downloading…* (' + clean(quality.label, 40) + ')\n\n' + bar + ' ' + Math.floor(percent) + '%\n' + formatBytes(downloaded) + ' / ' + formatBytes(total));
      },
    }).catch(async (e) => {
      if (e?.code === 'LIMIT_OVER' || e?.code === 'DECLARED_OVER' || (e?.declared && e.declared > MAX_BYTES)) {
        await editStatus(limitOverloadText(title, Number(e.declared) || quality.sizeBytes || 0, direct));
        return null;
      }
      throw e;
    });
    if (!dlFile) return;
    const head = (await readFile(dlFile.path)).subarray(0, 64);
    const kind = detectFileKind(head, guessName);
    const base = supunFileName ? supunFileName.replace(/\.[^.]+$/, '') : (title + ' ' + quality.label.replace(/^Download • /, ''));
    const fileName = sanitizeFileName(base + '.' + kind.ext, title);
    const caption = '🎬 *' + clean(title, 140) + '*\n🎥 *Quality:* `' + clean(quality.label, 40) + '`\n📦 *Size:* `' + formatBytes(dlFile.size) + '`\n\n' + FOOTER;
    await c.sock.sendMessage(c.jid, { document: { url: dlFile.path }, mimetype: kind.mimetype, fileName, caption }, { quoted: c.m });
    await editStatus('✅ *Done* — `' + clean(fileName, 80) + '` (`' + formatBytes(dlFile.size) + '`)');
    await sendCompleteReaction(c.sock, c.jid, c.m.key).catch(() => {});
    await unlink(dlFile.path).catch(() => {});
  } catch (e) {
    await editStatus('❌ *Baiscopes Failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

// --- pending flows (same pattern as plugins/movie.js) ----------------------
const sessions = new Map();
const menuFlows = new Map();
const inFlight = new Set();
let nextFlowId = 1;
const flowKey = (c, flowId) => getPluginSessionKey(c) + ':baiscopes:' + flowId;
function getSession(c) {
  const key = getPluginSessionKey(c);
  const s = sessions.get(key);
  if (!s) return null;
  if (Date.now() - s.at > SESSION_TTL_MS) { sessions.delete(key); return null; }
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
const rememberFlow = (c, flow) => {
  const key = flowKey(c, flow.flowId);
  menuFlows.set(key, flow);
  // Cap stored flows per chat so old menus cannot grow without bound.
  const prefix = getPluginSessionKey(c) + ':baiscopes:';
  const own = [...menuFlows.keys()].filter(k => k.startsWith(prefix));
  if (own.length > MAX_FLOWS_PER_CHAT) {
    for (const k of own.slice(0, own.length - MAX_FLOWS_PER_CHAT)) menuFlows.delete(k);
  }
  return flow;
};
const getFlow = (c, flowId) => {
  const flow = menuFlows.get(flowKey(c, flowId)) || null;
  if (!flow) return null;
  if (Date.now() - flow.at > SESSION_TTL_MS) return null;
  return flow;
};
const pruneFlows = (c) => {
  const prefix = getPluginSessionKey(c) + ':baiscopes:';
  for (const [key, flow] of [...menuFlows.entries()]) {
    if (key.startsWith(prefix) && Date.now() - flow.at > SESSION_TTL_MS) menuFlows.delete(key);
  }
};

// --- quality card (buttons in the SAME message) ---------------------------
const buildQualityCaption = (flow) =>
  '🎬 *' + clean(flow.pick.title, 140) + '*\n*Pick a download quality:*\n' +
  flow.qualities.map((q, i) => (i + 1) + '. `' + clean(q.label, 40) + '`' + (q.size ? ' — ' + clean(q.size, 24) : '')).join('\n') +
  '\n_Tap a quality button, or reply with the quality number._\n\n' + FOOTER;
async function fetchPosterBuffer(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('https://')) return null;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ZeroMD/1.0)' }, signal: AbortSignal.timeout(12_000) });
    if (!res.ok || !String(res.headers.get('content-type') || '').startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) return null;
    return buf;
  } catch { return null; }
}
async function sendQualityCard(c, flow) {
  const caption = buildQualityCaption(flow);
  const bid = (n) => 'baiscopes:' + flow.flowId + ':q:' + n;
  const posterBuffer = await fetchPosterBuffer(flow.details?.poster);
  if (flow.qualities.length <= MAX_QUALITY_BUTTONS) {
    try {
      const btn = new Button(c.sock).setBody(caption).setFooter('');
      if (posterBuffer) {
        const img = await prepareButtonImage(c.sock, posterBuffer);
        if (img?.url) btn.setImage(img.url, img);
      }
      for (let i = 0; i < flow.qualities.length; i++) {
        const q = flow.qualities[i];
        btn.reply(cleanLabel('🎥 ' + q.label + (q.size ? ' • ' + q.size : '')), bid(i + 1));
      }
      const sent = await btn.send(c.jid, { quoted: c.m });
      return sent?.key?.id;
    } catch { /* fall through to the list form */ }
  }
  if (flow.qualities.length > MAX_QUALITY_BUTTONS) {
    try {
      const sent = await c.sock.sendMessage(c.jid, {
        text: caption,
        nativeFlow: {
          text: 'Select Quality',
          sections: [{
            title: 'QUALITY',
            rows: flow.qualities.map((q, i) => ({ id: bid(i + 1), rowId: bid(i + 1), title: cleanLabel(q.label), description: q.size ? clean(q.size, 24) : '' })),
          }],
        },
        footer: '',
      }, { quoted: c.m });
      return sent?.key?.id;
    } catch { /* fall through to numbered text */ }
  }
  const msg = await c.reply(caption + '\n' + flow.qualities.map((q, i) => (i + 1) + '. `' + clean(q.label, 40) + '`' + (q.size ? ' — ' + clean(q.size, 24) : '')).join('\n'));
  return msg?.key?.id;
}

// --- native selection + wrapper unwrapping ---------------------------------
function unwrapMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  for (const key of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'documentWithCaptionMessage', 'editedMessage']) {
    if (msg[key]?.message) return unwrapMessage(msg[key].message);
  }
  return msg;
}
function readNativeSelection(c) {
  try {
    const raw = c.m?.message;
    const msg = unwrapMessage(raw);
    if (!msg) return null;
    const list = msg.listResponseMessage;
    if (list?.singleSelectReply?.selectedRowId) return String(list.singleSelectReply.selectedRowId);
    if (list?.title) return list.title;
    const btns = msg.buttonsResponseMessage;
    if (btns?.selectedButtonId) return String(btns.selectedButtonId);
    const tpl = msg.templateButtonReplyMessage;
    if (tpl?.selectedId) return String(tpl.selectedId);
    const interactive = msg.interactiveResponseMessage;
    if (interactive?.body?.text) return String(interactive.body.text);
    if (interactive?.paramsJson) {
      const parsed = JSON.parse(interactive.paramsJson);
      if (parsed?.id) return String(parsed.id);
    }
    return null;
  } catch { return null; }
}

// --- list + pick -----------------------------------------------------------
const buildListText = (query, items, failed) =>
  '🎬 *BAISCOPES SEARCH — `' + clean(query, 60) + '`\n' +
  '*Found ' + items.length + ' movie' + (items.length === 1 ? '' : 's') + '*\n' +
  items.map((it, i) => String(i + 1).padStart(2, '0') + '). `' + clean(it.title, 100) + '`' + (it.year ? ' (' + it.year + ')' : '')).join('\n') +
  (failed.length ? '\n' + failed.map((f) => '⚠️ ' + f.source + ': ' + clean(f.error, 80)).join('\n') : '') +
  '\n_Reply with the number to select a title._\n\n' + FOOTER;

async function pickTitle(c, session, number) {
  const flow = getFlow(c, session.flowId);
  if (!flow) { await c.reply('⏳ *This menu expired. Run `.baiscopes ' + clean(session.query || '', 40) + '` again.*'); return; }
  const item = flow.items[number - 1];
  if (!item) { await c.reply('❌ *Invalid number.* Reply with a number from the list (1–' + flow.items.length + ').'); return; }
  await c.sock.sendMessage(c.jid, { react: { text: '🎬', key: c.m.key } }).catch(() => {});
  let details;
  try {
    details = item.via === 'supun' ? await getBaiscopesDetailsSupun(item.url) : await getBaiscopesDetailsDkx(item.url);
  } catch (e) {
    await c.reply('❌ *Baiscopes Failed*\n' + clean(e?.message || 'Unknown error', 220));
    return;
  }
  if (!details.qualities.length) {
    await c.reply('😕 *No downloads found for `' + clean(item.title, 60) + '`.*\nThe resolver returned no download links. Try another movie.\n\n' + FOOTER);
    return;
  }
  details.qualities.forEach((q, i) => { q.index = i; });
  const next = { ...flow, mode: 'quality', pick: item, details, qualities: details.qualities, at: Date.now() };
  rememberFlow(c, next);
  saveSession(c, next);
  const promptId = await sendQualityCard(c, next);
  const stored = getSession(c);
  if (stored && promptId) trackPrompt(c, stored, promptId, 'quality', next.flowId);
}

async function run(c) {
  const query = clean(c.text);
  if (!query) {
    await c.reply('🎬 *Baiscopes*\nUsage: `.baiscopes <name>`\nExample: `.baiscopes avatar`\n\nSearches Baiscopes on both resolvers (DKX + Supun) and lists every match — pick a number, then a quality, and the file is sent.\n\n' + FOOTER);
    return;
  }
  await c.sock.sendMessage(c.jid, { react: { text: '🔎', key: c.m.key } }).catch(() => {});
  pruneFlows(c);
  const flowId = nextFlowId++;
  const [dkxRes, supunRes] = await Promise.allSettled([
    searchBaiscopesDkx(query),
    searchBaiscopesSupun(query),
  ]);
  const failed = [];
  if (dkxRes.status === 'rejected') failed.push({ source: 'DKX', error: shortError(dkxRes.reason) });
  if (supunRes.status === 'rejected') failed.push({ source: 'Supun', error: shortError(supunRes.reason) });
  const items = mergeSearch([dkxRes.status === 'fulfilled' ? dkxRes.value : [], supunRes.status === 'fulfilled' ? supunRes.value : []]);
  const flow = { flowId, at: Date.now(), mode: 'results', query, items, failed };
  rememberFlow(c, flow);
  saveSession(c, flow);
  if (!items.length) {
    await c.reply('😕 *No movies found for `' + clean(query, 60) + '`.*\n' +
      (failed.length ? failed.map((f) => '⚠️ ' + f.source + ': ' + clean(f.error, 80)).join('\n') + '\n' : '') +
      'Check the spelling, or try a shorter title.\n\n' + FOOTER);
    return;
  }
  const sent = await c.reply(buildListText(query, items, failed));
  const session = getSession(c);
  if (session && sent?.key?.id) trackPrompt(c, session, sent.key.id, 'results', flow.flowId);
}

async function onMessage(c) {
  const value = clean(c.text) || readNativeSelection(c);
  if (!value) return false;
  const tap = value.match(/^baiscopes:(\d+):q:(\d{1,3})$/);
  if (tap) {
    const flowId = Number(tap[1]);
    const qIndex = Number(tap[2]) - 1;
    const flow = getFlow(c, flowId);
    if (!flow) {
      await c.reply('⏳ *This menu expired. Run `.baiscopes <name>` again to get fresh quality buttons.*');
      return true;
    }
    if (inFlight.has(flowKey(c, flowId) + ':q:' + qIndex)) return true;
    inFlight.add(flowKey(c, flowId) + ':q:' + qIndex);
    try { await deliverBaiscopes(c, flow, qIndex); } finally { inFlight.delete(flowKey(c, flowId) + ':q:' + qIndex); }
    return true;
  }
  const num = value.match(/^\d{1,2}$/);
  if (!num) return false;
  const session = getSession(c);
  if (!session?.promptStages || !(session.promptStages instanceof Map)) return false;
  const stanzaId = c.m?.message?.extendedTextMessage?.contextInfo?.stanzaId
    || c.m?.message?.extendedTextMessage?.contextInfo?.quotedMessage?.key?.id
    || null;
  if (!stanzaId) return false;
  const stage = session.promptStages.get(stanzaId);
  if (!stage) return false;
  const n = Number(num[0]);
  if (stage.stage === 'results') {
    await pickTitle(c, session, n);
    return true;
  }
  if (stage.stage === 'quality') {
    const flow = getFlow(c, stage.flowId);
    if (!flow) {
      await c.reply('⏳ *This menu expired. Run `.baiscopes <name>` again to get fresh quality buttons.*');
      return true;
    }
    if (n < 1 || n > flow.qualities.length) {
      await c.reply('❌ *Invalid number.* Reply with a number from the list (1–' + flow.qualities.length + ').');
      return true;
    }
    if (inFlight.has(flowKey(c, stage.flowId) + ':q:' + (n - 1))) return true;
    inFlight.add(flowKey(c, stage.flowId) + ':q:' + (n - 1));
    try { await deliverBaiscopes(c, flow, n - 1); } finally { inFlight.delete(flowKey(c, stage.flowId) + ':q:' + (n - 1)); }
    return true;
  }
  return false;
}

export default {
  name: 'baiscopes',
  aliases: ['baiscope'],
  desc: 'Search Baiscopes (DKX + Supun) and download a movie.',
  category: 'movie',
  ownerOnly: false,
  hidden: false,
  run,
  onMessage,
};
