// Batch 44 — standalone `.sinhalacartoons` plugin.
// The user asked (Dec 24 ~22:37): "baiscope, sinhala cartoons mewa ko" —
// where are these in the Movie Category? Sinhala Cartoons existed only as
// a source inside the `.movie` aggregator (batch 41). The bot's house
// pattern is one plugin per source (.cz, .tamil, .pupil, ...), so this
// standalone command puts it in `🎬 Movies & Downloads`.
// Supun API only — SUPUN_API_KEY as the apikey query param (same pattern
// as tamil.js): /sinhalacartoons/search?q= -> /sinhalacartoons/details?url=
// (result.episodes[], each with a direct MP4 in `download`, `stream` as
// the CDN fallback, and a `telegram` option shown as text, never a fake
// file). The /sinhalacartoons/dl endpoint is NOT used: it needs an episode
// downloadPage URL and the details payload already carries direct MP4s.
// Episodes are the pickable items (one quality per episode: Ep 01, Ep 02…).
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
const SESSION_TTL_MS = 30 * 60_000;
const MAX_RESULTS = 20;
const MAX_PER_SOURCE = 10;
const MAX_QUALITIES = 10;
const MAX_QUALITY_BUTTONS = 4;
const MAX_FLOWS_PER_CHAT = 30;

const SUPUN_BASE = process.env.MOVIE_SUPUN_BASE || 'https://supunofc.site/api';

// --- small helpers (same shapes as plugins/movie.js) -----------------------
const clean = (v, n = 200) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, n);
const cleanLabel = (v) => clean(v, 24);
const shortError = (e, n = 80) => clean(e?.message || e?.code || String(e ?? 'unknown error'), n);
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
const isValidUrl = (value, hostRe) => {
  if (typeof value !== 'string' || value.length < 8) return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && hostRe.test(u.hostname) && u.pathname.length > 1;
  } catch { return false; }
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

// --- Sinhala Cartoons: search + details ------------------------------------
async function searchCartoons(query) {
  const body = await supunApi('sinhalacartoons/search', { q: query });
  const rows = Array.isArray(body?.result) ? body.result : (Array.isArray(body?.results) ? body.results : (Array.isArray(body?.items) ? body.items : []));
  return rows
    .filter((r) => isValidUrl(r?.url || r?.link, /sinhalacartoons\.com$/))
    .slice(0, MAX_PER_SOURCE)
    .map((r) => ({
      source: 'sinhalacartoons', via: 'supun', title: clean(r.title, 140),
      year: Number(r.year) || yearFromTitle(r.title),
      url: r.url || r.link, poster: r.image || r.poster || '',
    }));
}
async function getCartoonsDetails(url) {
  const body = await supunApi('sinhalacartoons/details', { url }, DETAILS_TIMEOUT_MS);
  const r = body?.result;
  if (!r) throw new Error('No details returned');
  const qualities = [];
  let telegram = '';
  for (const ep of Array.isArray(r.episodes) ? r.episodes : []) {
    // Direct MP4 first; the CDN stream is the fallback. An episode with
    // neither is skipped — but its Telegram link is kept as a text option.
    const direct = ep?.download || ep?.stream || '';
    if (!ep?.telegram && !direct) continue;
    if (ep?.telegram && !telegram) telegram = ep.telegram;
    if (!direct) continue;
    const num = String(ep?.number ?? '').trim() || String(qualities.length + 1).padStart(2, '0');
    const epTitle = clean(ep?.title || '', 28);
    const label = 'Ep ' + num + (epTitle && !/^episode/i.test(epTitle) ? ' — ' + epTitle : '');
    qualities.push({ label, size: '', sizeBytes: 0, raw: { direct } });
  }
  if (telegram) qualities.push({ label: 'Telegram', size: '', sizeBytes: 0, raw: { telegram } });
  return {
    title: clean(r.title || r.cleanTitle || 'Sinhala Cartoon', 140),
    year: Number(r.year) || yearFromTitle(r.title) || null,
    poster: r.poster || '', qualities: qualities.slice(0, MAX_QUALITIES),
  };
}

// --- shared delivery -------------------------------------------------------
const limitOverloadText = (title, sizeBytes, directUrl) =>
  '🚫 *LIMIT OVERLOAD*\n🎬 *Title:* `' + clean(title, 100) + '`\n📦 *Size:* `' + formatBytes(sizeBytes) + '`\n_The file is over the 2 GB limit for WhatsApp. Download it directly:_\n' + directUrl + '\n\n' + FOOTER;
const statusTextFor = (title, quality) =>
  '⏳ *PREPARING YOUR DOWNLOAD*\n🎬 *Title:* `' + clean(title, 90) + '`\n🎥 *Quality:* `' + clean(quality.label, 40) + '`\n📦 *Size:* `' + clean(quality.size || 'Unknown', 24) + '`\n_Resolving the direct link…_\n\n' + FOOTER;

async function deliverCartoons(c, flow, qIndex) {
  const quality = flow.qualities?.[qIndex];
  if (!quality) { await c.reply('❌ *Sinhala Cartoons Failed*\nThat episode is no longer available. Run `.sinhalacartoons ' + clean(flow.query || '', 40) + '` again.'); return; }
  const title = flow.pick.title || flow.details?.title || 'Sinhala Cartoon';
  const statusMsg = await c.reply(statusTextFor(title, quality));
  const editStatus = (text) => c.sock.sendMessage(c.jid, { text }, { edit: statusMsg.key }).catch(() => {});
  try {
    // Telegram option: a Telegram post, not a direct file — show the link
    // as text (Pupil pattern), never a fake file.
    if (quality.raw?.telegram) {
      await c.sock.sendMessage(c.jid, { text: '*📺 Telegram option*\n\nThis option is a Telegram post, not a direct file. Open it in Telegram to download the movie:\n' + quality.raw.telegram + '\n\n' + FOOTER }, { edit: statusMsg.key });
      return;
    }
    const direct = quality.raw?.direct || null;
    if (!direct) {
      await editStatus('❌ *Sinhala Cartoons Failed*\nThe resolver did not return a direct link for `' + clean(quality.label, 40) + '`.\n\nTry another episode.');
      return;
    }
    if (quality.sizeBytes && quality.sizeBytes > MAX_BYTES) {
      await editStatus(limitOverloadText(title, quality.sizeBytes, direct));
      return;
    }
    const guessName = title + ' ' + quality.label;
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
    const fileName = sanitizeFileName(title + ' ' + quality.label + '.' + kind.ext, title);
    const caption = '🎬 *' + clean(title, 140) + '*\n🎥 *Quality:* `' + clean(quality.label, 40) + '`\n📦 *Size:* `' + formatBytes(dlFile.size) + '`\n\n' + FOOTER;
    await c.sock.sendMessage(c.jid, { document: { url: dlFile.path }, mimetype: kind.mimetype, fileName, caption }, { quoted: c.m });
    await editStatus('✅ *Done* — `' + clean(fileName, 80) + '` (`' + formatBytes(dlFile.size) + '`)');
    await sendCompleteReaction(c.sock, c.jid, c.m.key).catch(() => {});
    await unlink(dlFile.path).catch(() => {});
  } catch (e) {
    await editStatus('❌ *Sinhala Cartoons Failed*\n' + clean(e?.message || 'Unknown error', 220));
  }
}

// --- pending flows (same pattern as plugins/movie.js) ----------------------
const sessions = new Map();
const menuFlows = new Map();
const inFlight = new Set();
let nextFlowId = 1;
const flowKey = (c, flowId) => getPluginSessionKey(c) + ':sinhalacartoons:' + flowId;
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
  const prefix = getPluginSessionKey(c) + ':sinhalacartoons:';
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
  const prefix = getPluginSessionKey(c) + ':sinhalacartoons:';
  for (const [key, flow] of [...menuFlows.entries()]) {
    if (key.startsWith(prefix) && Date.now() - flow.at > SESSION_TTL_MS) menuFlows.delete(key);
  }
};

// --- quality card (buttons in the SAME message) ---------------------------
const buildQualityCaption = (flow) =>
  '📺 *' + clean(flow.pick.title, 140) + '*\n*Pick an episode:*\n' +
  flow.qualities.map((q, i) => (i + 1) + '. `' + clean(q.label, 40) + '`' + (q.size ? ' — ' + clean(q.size, 24) : '')).join('\n') +
  '\n_Tap a button, or reply with the episode number._\n\n' + FOOTER;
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
  const bid = (n) => 'sinhalacartoons:' + flow.flowId + ':q:' + n;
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
        btn.reply(cleanLabel('📺 ' + q.label + (q.size ? ' • ' + q.size : '')), bid(i + 1));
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
          text: 'Select Episode',
          sections: [{
            title: 'EPISODES',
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
  '📺 *SINHALA CARTOONS SEARCH — `' + clean(query, 60) + '`\n' +
  '*Found ' + items.length + ' cartoon' + (items.length === 1 ? '' : 's') + '*\n' +
  items.map((it, i) => String(i + 1).padStart(2, '0') + '). `' + clean(it.title, 100) + '`' + (it.year ? ' (' + it.year + ')' : '')).join('\n') +
  (failed.length ? '\n' + failed.map((f) => '⚠️ ' + f.source + ': ' + clean(f.error, 80)).join('\n') : '') +
  '\n_Reply with the number to select a cartoon._\n\n' + FOOTER;

async function pickTitle(c, session, number) {
  const flow = getFlow(c, session.flowId);
  if (!flow) { await c.reply('⏳ *This menu expired. Run `.sinhalacartoons ' + clean(session.query || '', 40) + '` again.*'); return; }
  const item = flow.items[number - 1];
  if (!item) { await c.reply('❌ *Invalid number.* Reply with a number from the list (1–' + flow.items.length + ').'); return; }
  await c.sock.sendMessage(c.jid, { react: { text: '📺', key: c.m.key } }).catch(() => {});
  let details;
  try {
    details = await getCartoonsDetails(item.url);
  } catch (e) {
    await c.reply('❌ *Sinhala Cartoons Failed*\n' + clean(e?.message || 'Unknown error', 220));
    return;
  }
  if (!details.qualities.length) {
    await c.reply('😕 *No episodes found for `' + clean(item.title, 60) + '`.*\nThe resolver returned no downloadable episodes. Try another cartoon.\n\n' + FOOTER);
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
    await c.reply('📺 *Sinhala Cartoons*\nUsage: `.sinhalacartoons <name>`\nExample: `.sinhalacartoons ben 10`\n\nSearches Sinhala Cartoons (Supun) and lists every match — pick a number, then an episode, and the file is sent.\n\n' + FOOTER);
    return;
  }
  await c.sock.sendMessage(c.jid, { react: { text: '🔎', key: c.m.key } }).catch(() => {});
  pruneFlows(c);
  const flowId = nextFlowId++;
  let items = [];
  let failed = [];
  try {
    items = await searchCartoons(query);
  } catch (e) {
    failed.push({ source: 'Supun', error: shortError(e) });
  }
  const flow = { flowId, at: Date.now(), mode: 'results', query, items: items.slice(0, MAX_RESULTS), failed };
  rememberFlow(c, flow);
  saveSession(c, flow);
  if (!flow.items.length) {
    await c.reply(failed.length
      ? '❌ *Sinhala Cartoons Failed*\n' + failed.map((f) => '⚠️ ' + f.source + ': ' + clean(f.error, 80)).join('\n') + '\n\nTry again in a moment.\n\n' + FOOTER
      : '😕 *No movies found for `' + clean(query, 60) + '`.*\nCheck the spelling, or try a shorter title.\n\n' + FOOTER);
    return;
  }
  const sent = await c.reply(buildListText(query, flow.items, failed));
  const session = getSession(c);
  if (session && sent?.key?.id) trackPrompt(c, session, sent.key.id, 'results', flow.flowId);
}

async function onMessage(c) {
  const value = clean(c.text) || readNativeSelection(c);
  if (!value) return false;
  const tap = value.match(/^sinhalacartoons:(\d+):q:(\d{1,3})$/);
  if (tap) {
    const flowId = Number(tap[1]);
    const qIndex = Number(tap[2]) - 1;
    const flow = getFlow(c, flowId);
    if (!flow) {
      await c.reply('⏳ *This menu expired. Run `.sinhalacartoons <name>` again to get fresh episode buttons.*');
      return true;
    }
    if (inFlight.has(flowKey(c, flowId) + ':q:' + qIndex)) return true;
    inFlight.add(flowKey(c, flowId) + ':q:' + qIndex);
    try { await deliverCartoons(c, flow, qIndex); } finally { inFlight.delete(flowKey(c, flowId) + ':q:' + qIndex); }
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
      await c.reply('⏳ *This menu expired. Run `.sinhalacartoons <name>` again to get fresh episode buttons.*');
      return true;
    }
    if (n < 1 || n > flow.qualities.length) {
      await c.reply('❌ *Invalid number.* Reply with a number from the list (1–' + flow.qualities.length + ').');
      return true;
    }
    if (inFlight.has(flowKey(c, stage.flowId) + ':q:' + (n - 1))) return true;
    inFlight.add(flowKey(c, stage.flowId) + ':q:' + (n - 1));
    try { await deliverCartoons(c, flow, n - 1); } finally { inFlight.delete(flowKey(c, stage.flowId) + ':q:' + (n - 1)); }
    return true;
  }
  return false;
}

export default {
  name: 'sinhalacartoons',
  aliases: ['sinhalacartoon'],
  desc: 'Search Sinhala Cartoons (Supun) and download an episode.',
  category: 'movie',
  ownerOnly: false,
  hidden: false,
  run,
  onMessage,
};
