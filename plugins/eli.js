// Batch 48 — Eli, the no-dot AI agent.
//
// `.eli <text>` — always available as a dot command (like .gemini).
// `eli <text>` — bare trigger, NO dot: works ONLY in chats where
// `.aichat on` was typed for THAT chat (default OFF everywhere).
// `.aichat on|off` — the per-chat toggle (owner only); bare `.aichat`
// shows the current chat's state.
//
// Router (precedence: URL > song > chat):
//   - URL present (Facebook / TikTok / X / Instagram) -> the bot's own
//     `.aiodl` downloader, called DIRECTLY with a constructed context
//     (never re-sent through the dispatcher as a bot message — that
//     loops). YouTube links -> the bot's own `.video` downloader.
//   - Song request (sinduwa / song / music / play / "aram dennako") ->
//     the bot's own `.song` flow, called directly with the extracted
//     title. Anything else -> supun-ai agent.ask() chat.
//   - supun-ai is installed from GitHub at pinned commit
//     4b83e1131eb8da8ab8428cf278dcdf28686c0d3a (the npm name holds only a
//     0.0.1-security placeholder). AI chat only — no image/music/ytdl/
//     scrape commands in this batch.
// Stateless per chat command: a fresh agent is constructed for every
// question, so there is no cross-message memory (the library's memory
// is per-agent-instance and the bot restarts often).
import pkg from 'supun-ai';
import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { getAiChatOn, saveAiChatOn } from '../lib/aichat.js';

const { SupunAI } = pkg;

const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
const ASK_TIMEOUT_MS = 30000;
const MAX_QUESTION = 4000;
const MAX_CHUNK = 3500;

// Test seam (house pattern: antivv.js __setDownloader, ssong.js
// __setDownloadContentForTests). The real class is the default; tests
// substitute a fake SupunAI class through this setter.
let SupunAIClass = SupunAI;
export function __setSupunAI(cls) { SupunAIClass = cls; }

const cleanAnswer = s => String(s)
  .replace(/\r\n/g, '\n').replace(/\t/g, ' ')
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// --- URL detection ---------------------------------------------------------
const SCHEME_URL_RE = /https?:\/\/[^\s]+/i;
const BARE_URL_RE = /\b(?:www\.)?(?:facebook\.com|fb\.com|fb\.watch|tiktok\.com|vt\.tiktok\.com|twitter\.com|x\.com|instagram\.com|youtube\.com|youtu\.be|m\.youtube\.com|music\.youtube\.com)\/[^\s]*/i;
const TRAILING_PUNCT = /[),.;!?]+$/;

// First link in the text (scheme URLs first, then bare www./domain links).
export function extractUrl(text) {
  const s = String(text || '');
  const m = s.match(SCHEME_URL_RE);
  if (m) return m[0].replace(TRAILING_PUNCT, '');
  const b = s.match(BARE_URL_RE);
  if (b) return 'https://' + b[0].replace(TRAILING_PUNCT, '');
  return null;
}

function platformOf(url) {
  const u = String(url || '').toLowerCase();
  if (u.includes('youtu.be') || u.includes('youtube.com')) return 'youtube';
  return 'aiodl';
}

// --- song detection --------------------------------------------------------
// Song words (Sinhala / Singlish / English) plus the "give it to me"
// phrasing the owner uses for songs. "denna" alone is NOT a trigger —
// without a song word it is ambiguous ("video eka denna" is not a song).
const SONG_WORDS = /\b(sindu\w*|songs?|music|play)\b|aram\s+dennako|dennako/i;
const STRIP_WORDS = /\b(mata|mage|aram|dennako|denna|sindu\w*|songs?|music|play|please|podda(k)?|tika|aran)\b/gi;

export function isSongRequest(text) { return SONG_WORDS.test(String(text || '')); }

// Title = the text minus the trigger word, the request words and the
// filler words. Returns '' when nothing is left (caller asks which song).
export function extractSongTitle(text) {
  return String(text || '')
    .replace(/^\s*eli\s+/i, '')
    .replace(/\bgive me (this|that)\b/gi, ' ')
    .replace(STRIP_WORDS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// --- downstream lookup -----------------------------------------------------
// The downloader/song plugins are found in the dispatcher's own plugin
// list (c.state.plugins) — no import cycle, and the lookup honours
// whatever actually loaded. Tests inject fakes through the same field.
const findPlugin = (c, name) => c.state?.plugins?.find(p => p.name === name);

// --- AI chat branch --------------------------------------------------------
async function askChat(c, text) {
  const prompt = String(text || '').trim();
  if (prompt.length > MAX_QUESTION) return c.reply('Question is too long (maximum 4000 characters).');
  let timer = null;
  try {
    await c.sock.sendMessage(c.jid, { react: { text: '⏳', key: c.m.key } }).catch(() => {});
    const agent = new SupunAIClass({ model: 'gpt-4o', language: 'auto' });
    const result = await Promise.race([
      agent.ask(prompt),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TIMEOUT')), ASK_TIMEOUT_MS); })
    ]);
    if (timer) clearTimeout(timer);
    const raw = typeof result === 'string' ? result : result?.answer;
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('Supun AI returned an empty response.');
    const answer = cleanAnswer(raw);
    const chunks = answer.match(new RegExp('[\\s\\S]{1,' + MAX_CHUNK + '}', 'g')) || [];
    for (let i = 0; i < chunks.length; i++) {
      const last = i === chunks.length - 1;
      await c.reply(chunks[i] + (last ? '\n\n' + FOOTER : ''));
    }
    await sendCompleteReaction(c.sock, c.jid, c.m.key);
  } catch (error) {
    if (timer) clearTimeout(timer);
    await c.sock.sendMessage(c.jid, { react: { text: '❌', key: c.m.key } }).catch(() => {});
    if (error?.message === 'TIMEOUT') return c.reply('❌ Supun AI took too long to answer (30s). Please try again.');
    return c.reply('❌ Supun AI request failed: ' + String(error?.message || 'Unknown error').slice(0, 180));
  }
}

// --- router ----------------------------------------------------------------
async function route(c, rawText) {
  const text = String(rawText || '').trim();
  if (!text) return c.reply('Usage: .eli <your question, a song request, or a video link>');
  const url = extractUrl(text);
  if (url) {
    if (platformOf(url) === 'youtube') {
      const video = findPlugin(c, 'video');
      if (!video) return c.reply('❌ *Video downloader is not available right now.*');
      return video.run({ ...c, text: url, args: [url], command: 'video' });
    }
    const aiodl = findPlugin(c, 'aiodl');
    if (!aiodl) return c.reply('❌ *Downloader is not available right now.*');
    return aiodl.run({ ...c, text: url, args: [url], command: 'aiodl' });
  }
  if (isSongRequest(text)) {
    const title = extractSongTitle(text);
    if (!title) {
      return c.reply('🎵 *Which song?*\n\nTell me the song name — e.g. `eli Shape of You sinduwa`.');
    }
    const song = findPlugin(c, 'song');
    if (!song) return c.reply('❌ *Song downloader is not available right now.*');
    return song.run({ ...c, text: title, args: [title], command: 'song' });
  }
  return askChat(c, text);
}

// --- .eli ------------------------------------------------------------------
const eliPlugin = {
  name: 'eli',
  aliases: [],
  desc: 'Eli — AI agent: chat, download a video link, or fetch a song (type eli ... with aichat on, or .eli ...)',
  category: 'ai',
  ownerOnly: true,
  hidden: false,

  async run(c) {
    // Owner-only (user order Dec 25 ~16:24): the dispatcher enforces
    // ownerOnly before run() is ever called, but the guard is repeated
    // here so the plugin is self-enforcing and directly testable —
    // a non-owner gets no response at all, never even a notice.
    if (!c.isOwner) return;
    return route(c, c.text);
  },

  // Bare trigger (no dot): `eli ...` — same router, but ONLY in chats
  // where .aichat on was typed for THIS chat. House pattern from
  // plugins/vv.js onMessage: owner-only, return false when not handled.
  // The bot's own messages (fromMe) are ignored outright — a re-sent
  // bot message must never re-enter the router (dispatcher loop).
  async onMessage(c) {
    if (c.m?.key?.fromMe) return false;
    if (!c.isOwner) return false;
    const text = String(c.text || '').trim();
    if (!/^eli\s+/i.test(text)) return false;
    const body = text.replace(/^eli\s+/i, '').trim();
    if (!body) return false;
    let on = false;
    try { on = await getAiChatOn(c.jid); } catch { on = false; }
    if (!on) return false;
    await route(c, body);
    return true;
  }
};

// --- .aichat (per-chat toggle, owner only) ---------------------------------
const aichatPlugin = {
  name: 'aichat',
  aliases: [],
  desc: 'Turn the bare eli trigger on or off in this chat',
  category: 'ai',
  ownerOnly: true,
  hidden: false,

  async run(c) {
    // Owner-only (user order Dec 25 ~16:24): same self-enforcing guard
    // as .eli — the dispatcher blocks non-owners first, but a non-owner
    // must never flip the toggle even if run() is reached directly.
    if (!c.isOwner) return;
    const arg = String(c.text || '').trim().toLowerCase();
    if (!arg) {
      const on = await getAiChatOn(c.jid).catch(() => false);
      return c.reply(`🤖 *AI chat:* \`${on ? 'ON' : 'OFF'}\` in this chat\n\n_Bare \`eli ...\` answers only here while it is ON. The dot command \`.eli ...\` works anywhere._\n\n▫️ \`.aichat on\` — turn it on here\n▫️ \`.aichat off\` — turn it off here\n\n${FOOTER}`);
    }
    if (arg === 'on' || arg === 'off') {
      const value = arg === 'on';
      try {
        await saveAiChatOn(c.jid, value);
      } catch (e) {
        return c.reply('❌ *AI chat could not be ' + (value ? 'turned on' : 'turned off') + '*\n' + String(e?.message || 'Unknown error').slice(0, 180));
      }
      return c.reply(`✅ *AI chat ${value ? 'ON' : 'OFF'} in this chat*\n\n${value ? 'Bare `eli ...` will answer here now.' : 'Bare `eli ...` stays silent here now. `.eli ...` still works.'}\n\n${FOOTER}`);
    }
    return c.reply('Usage: .aichat on|off');
  }
};

export default [eliPlugin, aichatPlugin];
