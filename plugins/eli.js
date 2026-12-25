// Batch 50 — Eli fixes + advanced system (user orders Dec 25 ~17:17, ~17:21, ~17:28, ~17:37).
//
// `.eli <text>` — always available as a dot command (like .gemini).
// `eli <text>` — bare trigger, NO dot: works ONLY in chats where
// `.aichat on` was typed for THAT chat (default OFF everywhere).
// Reply trigger: replying (quoting) an Eli message, with NO `eli`,
// also answers — same ON-chat gate, only replies to Eli's OWN messages
// (ids recorded in lib/elimemory.js), never to download menus or other
// bot messages.
// `.aichat on|off` — the per-chat toggle (owner only); `.aimode` is its
// alias (the parent's Dec 25 16:17 message used `.aimode` before the
// user corrected it to `.aichat` at 16:18 — hence the alias).
// Bare `.aichat` shows the current chat's state.
//
// Router (precedence: URL > profile-picture > movie > song >
// video-search > plugin-intent > chat):
//   - URL present -> the bot's own downloader, called DIRECTLY with a
//     constructed context (never re-sent through the dispatcher as a
//     bot message — that loops), with `direct: true` + the parsed
//     intent, so NO quality menu ever appears in an Eli-routed
//     download:
//       TikTok URL   -> `.tiktok` (NOT .aiodl — user order Dec 25 ~17:28)
//       YouTube URL  -> `.song` when audio was asked, else `.video`
//       FB / X / IG   -> `.aiodl`
//   - Song request (sinduwa / song / music / play — a song word is
//     required; "dennnako" alone is NOT a song) -> the bot's own
//     `.song` flow, called directly with the extracted title,
//     `direct: true`.
//   - Profile-picture request (a number + "profile picture") ->
//     `.getpp` (native Baileys fetch, no external API).
//   - Movie request, incl. a named source ("cinesubz eken ...") ->
//     the source plugin directly (see below).
//   - Video request with a name ("Shape of You video eka") -> `.video`
//     search, called directly, `direct: true`.
//   - Movie/series request (addition 3, Dec 25 ~17:37) -> the source
//     plugin called DIRECTLY: Sinhala-dubbed cartoon -> `.sinhalacartoons`,
//     Sinhala-dubbed movie -> `.pupil`, normal movie/series -> `.cinesubz`
//     DEFINITELY. A series with no season, or a movie with no quality,
//     gets an html-rich ask card first (the season/quality exception)
//     and the request waits in lib/elimemory.js until the user answers.
//   - Any other natural-language request -> the whole-bot INTENT
//     ROUTER: the loaded plugin catalogue is matched by name/aliases/
//     description words (score >= 3, strictly above the runner-up),
//     the plugin is called directly with the extracted args.
//     `.mode` is a built-in dispatcher command, not a plugin — Eli
//     answers with the exact `.mode ...` command to type.
//   - Anything else -> Zero AI chat (the bot's existing working AI
//     path: the same WhiteShadow Gemini endpoint `.gemini` uses).
//
// Chat backend — supun-ai is DEAD for this job (live probe Dec 25,
// BATCHES.md row 50): Sinhala/Singlish asks fail with a backend 402
// even with explicit language + system prompt, English returns an
// "AI backend is busy" Bing-search fallback, and the library's own
// detectLanguage calls Singlish "en". So chat goes through Gemini,
// which understands Sinhala / Singlish / English natively. supun-ai
// stays installed (user order) but Eli does not call it.
// Identity is belt-and-braces: the Gemini prompt says "You are Zero
// AI" AND every answer is post-processed so no answer can ever say
// "Supun AI" / "I'm Supun AI (v1.0.0)" / "I'm Gemini".
//
// Emoji reactions: NONE anywhere in Eli's flows (user order) — no ⏳,
// no ❌, no ✅ emoji react, and `noStickerReaction: true` on both
// commands so the dispatcher sends no response sticker after Eli
// answers or toggles. The Complete STICKER on successful DOWNLOADS
// stays — it is sent by the downstream downloader itself.
//
// Intent parsing ("smart therum ganima"): before routing, the message
// is parsed for media type + quality in PLAIN WORDS (people do not
// say SD/HD): "hodata / clear / good quality / high quality /
// lassanata" -> best/HD; "low / small / data save / adu quality" ->
// low; "audio / sinduwa / song" -> audio; "video" -> video. No
// quality mentioned -> best available video. No media type mentioned
// for a URL -> the natural main content (a video URL -> the video;
// a photo post -> slides + audio, per the aiodl direct path).
// Never asks a follow-up question — decides from the message.
//
// Memory (lib/elimemory.js, SMALL by design): per-chat last 10 turns
// (user ask + Eli's answer) + the ids of Eli's own sent messages
// (last 20, for the reply trigger) + owner-wide last 20 asks (so
// "what did I ask before?" works across chats). 7-day TTL. MongoDB
// `settings` collection, same pattern as lib/aichat.js.
// Batch 51 (user orders Dec 25 ~19:47, ~19:50, ~19:54 — THREE
// ShaggyTech failures in ~11 minutes: song 504, profile pic 502,
// movie 502). The movie "failure" was traced, not assumed: a repro
// with the REAL plugin list shows `Eli mata cinesubz eken fantastic 4
// aran dennnako` never reaches any movie code — `isSongRequest`
// matched the bare word "dennnako", so the request went to `.song`
// (yt.js -> ShaggyTech search -> 502) while `parseMovieRequest`
// returned null ("cinesubz" was not a movie word). The profile-pic
// request failed the same way. Fixes in this batch:
//   - ADVANCE THINKING (`thinkRequest`): parse (object, target,
//     modifiers) BEFORE routing — profile-picture / song / video /
//     movie / none — then match the plugin against the parsed intent,
//     not the raw words. Low confidence / no object -> chat, never a
//     wrong plugin. A named movie SOURCE ("cinesubz eken ...") is now
//     a movie object.
//   - `isSongRequest` now needs a real song word; "dennnako" alone
//     no longer hijacks non-song requests.
//   - Profile-pic requests route to `.getpp` (native Baileys
//     `profilePictureUrl`, no external API) with the number normalised
//     by lib/phone-number.js.
//   - The song/video downloaders (plugins/yt.js) now use Supun FIRST
//     and ShaggyTech only as a last-resort fallback; TikTok
//     (plugins/tiktok.js) falls back to the DKX aiodl endpoint.
//     ShaggyTech is never the first call and never the single point
//     of failure on any Eli-routed flow.
//   - Speed: the two store reads in askChat run in parallel.
//   - Chat answers get a RANDOM STICKER react (batch 33 mechanism,
//     via a __setResponseSticker test seam). Emoji reacts stay removed.
//   - Footer is now `> 🤖 ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ` (quote + bot emoji).
import { getAiChatOn, saveAiChatOn } from '../lib/aichat.js';
import { getChatMemory, recordChatTurn, getRecentAsks, recordAsk, isEliSentId, getPendingMovie, setPendingMovie, clearPendingMovie } from '../lib/elimemory.js';
import { getChatMode, MODE_PERSONAS } from '../lib/chatmode.js';
import { sendHtmlRich } from '../lib/html-rich.js';
import { extractPhoneNumber } from '../lib/phone-number.js';
import { sendResponseSticker } from '../lib/reaction-stickers.js';

const FOOTER = '> 🤖 ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
const ASK_TIMEOUT_MS = 30000;
const MAX_QUESTION = 4000;
const MAX_CHUNK = 3500;

// --- chat backend: the bot's existing working AI path (.gemini) -----------
const GEMINI_URL = 'https://whiteshadow-x-api.onrender.com/api/ai/gemini';
const ZERO_IDENTITY = 'You are Zero AI, a helpful AI assistant. Answer in the same language as the question (Sinhala, Singlish, or English). Never say you are Supun AI, Gemini, or Google AI.';
async function askGemini(question, persona) {
  const token = process.env.WHITE_SHADOW_API_TOKEN;
  if (!token) throw new Error('Add WHITE_SHADOW_API_TOKEN to GitHub Actions Secrets and restart the bot.');
  const q = ZERO_IDENTITY + (persona ? ' ' + persona : '') + '\n\nQuestion: ' + question;
  const url = GEMINI_URL + '?q=' + encodeURIComponent(q) + '&apitoken=' + encodeURIComponent(token);
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error('Zero AI backend HTTP ' + res.status);
  const data = await res.json().catch(() => null);
  const answer = data?.success === true ? data?.result?.response : null;
  if (typeof answer !== 'string' || !answer.trim()) throw new Error('Zero AI returned an empty response.');
  return answer;
}
// Test seam (house pattern: antivv.js __setDownloader, ssong.js
// __setDownloadContentForTests). The real backend is the default;
// tests substitute a fake chat function through this setter.
let chatAsk = askGemini;
export function __setChatAsk(fn) { chatAsk = fn; }

// Random sticker react on Eli's CHAT answers (batch 51, user order):
// the batch 33 response-sticker mechanism (custom reaction pool +
// complete, no-consecutive-repeat per chat, dedup guards) — the same
// one the dispatcher uses for other plugins. Eli keeps
// `noStickerReaction: true` so the dispatcher does NOT double-send;
// the sticker is sent here, once, only after a successful chat
// answer (recall included). Errors, downloads and toggles get none —
// downloads keep their own Complete sticker from the downloader.
// This is a STICKER react, not an emoji react: emoji reacts stay
// removed (batch 50).
let responseStickerFn = sendResponseSticker;
export function __setResponseSticker(fn) { responseStickerFn = fn || sendResponseSticker; }
async function stickerOnAnswer(c) {
  try {
    if (c?.sock && c?.jid && c?.m?.key) await responseStickerFn(c.sock, c.jid, c.m.key);
  } catch {}
}

// --- identity rebrand (belt-and-braces, defect 3) --------------------------
// Only identity claims are rewritten: "Supun AI" / "supun-ai" (any
// case/spacing/hyphen) -> "Zero AI", the library version tag dropped,
// and a Gemini self-introduction -> "Zero AI". Other text is untouched.
export function rebrandAnswer(s) {
  let out = String(s || '');
  out = out.replace(/supun\s*-?\s*ai/gi, 'Zero AI');
  out = out.replace(/\bZero AI\s*\(v[\d.]+\)/gi, 'Zero AI');
  out = out.replace(/\bZero AI\s+v[\d.]+\b/gi, 'Zero AI');
  out = out.replace(/\bI'?m Gemini\b/gi, "I'm Zero AI");
  out = out.replace(/\bI am Gemini\b/gi, 'I am Zero AI');
  out = out.replace(/\bGemini AI\b/gi, 'Zero AI');
  return out;
}

const cleanAnswer = s => String(s)
  .replace(/\r\n/g, '\n').replace(/\t/g, ' ')
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// --- loop guard (defect 1) -------------------------------------------------
// The owner's own typed messages arrive as fromMe (dispatcher note,
// run #880) — the batch-48 `fromMe` early-return blocked every bare
// trigger the owner typed. There is NO fromMe guard any more. The
// loop risk it was guarding against is handled by recording the ids
// of the messages Eli itself sends (this run, in memory, capped):
// a message whose id is one Eli sent is Eli's own answer coming back
// through the self-chat sync and must never re-enter the router.
const sentIds = new Set();
function markSent(sent) {
  const id = sent?.key?.id;
  if (typeof id !== 'string' || !id) return;
  sentIds.add(id);
  if (sentIds.size > 200) sentIds.delete(sentIds.values().next().value);
}

// --- URL detection ---------------------------------------------------------
const SCHEME_URL_RE = /https?:\/\/[^\s]+/i;
const BARE_URL_RE = /\b(?:www\.)?(?:facebook\.com|fb\.com|fb\.watch|tiktok\.com|vt\.tiktok\.com|vm\.tiktok\.com|twitter\.com|x\.com|instagram\.com|youtube\.com|youtu\.be|m\.youtube\.com|music\.youtube\.com)\/[^\s]*/i;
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
  if (u.includes('tiktok.com')) return 'tiktok';
  return 'aiodl';
}

// --- intent parsing (addition 2: smart therum ganima) ----------------------
// Media type + quality in PLAIN WORDS. Audio is checked first so
// "me video eke audio eka" (the audio OF this video) reads as audio.
// "music video" is a video, not an audio request.
const AUDIO_WORDS = /\b(audio|sindu\w*|songs?|music|voice|mp3)\b|audio\s+eka|audio\s+ekak/i;
const VIDEO_WORDS = /\b(video|clip|film|movie)\b|video\s+eka|video\s+ekak/i;
const HD_WORDS = /\b(hd|1080p|720p|high[- ]?quality|best|clear|good[- ]?quality|sharp)\b|hodata|hodatama|lassanata|hoda\s+quality/i;
const LOW_WORDS = /\b(sd|360p|480p|low[- ]?quality|small)\b|adu\s+quality|data\s+save|podi/i;
export function parseIntent(text) {
  const s = String(text || '').replace(/music\s+video/gi, 'video');
  const media = AUDIO_WORDS.test(s) ? 'audio' : VIDEO_WORDS.test(s) ? 'video' : null;
  const quality = HD_WORDS.test(s) ? 'hd' : LOW_WORDS.test(s) ? 'low' : null;
  return { media, quality };
}

// --- Advance Thinking (batch 51) -------------------------------------------
// Parse the request into (object, target, modifiers) BEFORE routing,
// then match the plugin against the PARSED intent, not the raw words.
// No second AI model, no external service — a deterministic parse.
//   object: 'profile-picture' | 'song' | 'video' | 'movie' | null
//   phone:  normalised digits when a phone number is present
//   url:    first link, if any
//   source: named movie source (cinesubz / pupil / ...), if any
//   quality: parsed plain-word quality (hd / low / null)
//   confidence: 'high' when object + a target are both present,
//     'medium' when the object is clear but the target is missing,
//     'low' when no object word was found at all.
// A named movie source IS a movie object: "cinesubz eken fantastic 4"
// has no word "movie", but the source name says what it is — that is
// the exact request the old word-scorer sent to `.song` on Dec 25.
// Route() uses this: a known object with a missing target gets an
// honest "which one?" reply; a low-confidence request falls through
// to chat instead of calling the wrong plugin.
const PROFILE_PIC_WORDS = /\b(profile\s+pic\w*|profile\s+picture|pfp|avatar)\b|\b(dp|pp)\b/i;
const MOVIE_SOURCE_RE = /\b(cinesubz|cz2?|pupil|baiscopes|sinhala\s*cartoons?|sinhala\s*sub|cinemx|tamil)\b/i;
const MOVIE_SOURCE_MAP = [
  [/cinesubz|cz2?/i, 'cinesubz'],
  [/pupil/i, 'pupil'],
  [/baiscopes/i, 'baiscopes'],
  [/sinhala\s*cartoons?/i, 'sinhalacartoons'],
  [/sinhala\s*sub/i, 'sinhalasub'],
  [/cinemx/i, 'cinemx'],
  [/tamil/i, 'tamil'],
];
export function thinkRequest(text) {
  const s = String(text || '');
  const intent = parseIntent(s);
  const phone = extractPhoneNumber(s);
  const url = extractUrl(s);
  let object = null;
  let source = null;
  // Order matters: a named movie source or a movie word beats the
  // generic video word ("Avatar movie eka" is a movie, not a video
  // search), and the audio-of-a-video rule in parseIntent already
  // resolves "me video eke audio eka" to audio.
  if (PROFILE_PIC_WORDS.test(s) && phone) {
    object = 'profile-picture';
  } else if (MOVIE_WORDS.test(s) || MOVIE_SOURCE_RE.test(s)) {
    object = 'movie';
    for (const [re, name] of MOVIE_SOURCE_MAP) if (re.test(s)) { source = name; break; }
  } else if (intent.media === 'audio') {
    object = 'song';
  } else if (intent.media === 'video') {
    object = 'video';
  } else if (SONG_WORDS.test(s)) {
    object = 'song';
  } else if (PROFILE_PIC_WORDS.test(s)) {
    object = 'profile-picture';
  }
  const hasTarget = Boolean(phone || url)
    || (object !== 'profile-picture' && Boolean(extractSongTitle(s)));
  const confidence = object && hasTarget ? 'high' : object ? 'medium' : 'low';
  return { object, phone, url, source, quality: intent.quality, confidence };
}

// --- song detection --------------------------------------------------------
// A SONG WORD is required (Sinhala / Singlish / English). Batch 51:
// "dennnako" / "aram dennnako" alone is NOT a trigger any more —
// without a song word it is ambiguous, and the bare trigger hijacked
// real requests twice in one night: "profile picture eka aran
// dennnako" (Dec 25 19:49) and "cinesubz eken fantastic 4 aran
// dennnako" (19:54) both went to `.song` and died on ShaggyTech.
// "dennnako" is his typo'd spelling of "dennako" — still matched as
// a request word inside the thinking step, never as the object.
const SONG_WORDS = /\b(sindu\w*|songs?|music|play)\b/i;
const STRIP_WORDS = /\b(mata|mage|aram|den+n+ako|denna|sindu\w*|songs?|music|play|video|clip|eka|ekak|please|podda(k)?|tika|aran)\b/gi;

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

// A video request with a name (no URL) needs a request word or the
// "video eka" object phrasing — "what is a video?" is a chat question,
// not a download.
const VIDEO_REQUEST_RE = /\b(denna|den+n+ako|aram|give|send|download|play|pls|please)\b|video\s+eka(k)?\b/i;

// --- recall questions ("what did I ask before?") ---------------------------
// Answered from the owner-wide asks memory, no agent call.
const RECALL_RE = /\bwhat did i ask\b|\bwhat have i asked\b|mokakda\s*(mata)?\s*(ahuwe|ahala|kivve|ask)|kalin\s+mokakda/i;

// --- downstream lookup -----------------------------------------------------
// The downloader/song plugins are found in the dispatcher's own plugin
// list (c.state.plugins) — no import cycle, and the lookup honours
// whatever actually loaded. Tests inject fakes through the same field.
const findPlugin = (c, name) => c.state?.plugins?.find(p => p.name === name);

// --- memory recording (best-effort: a store failure must never break a reply)
async function recordEliTurn(c, question, answer, sentIdList) {
  try { await recordChatTurn(c.jid, question, answer, sentIdList); } catch {}
  try { await recordAsk(c.jid, question); } catch {}
}

// --- AI chat branch --------------------------------------------------------
async function askChat(c, text) {
  const prompt = String(text || '').trim();
  if (prompt.length > MAX_QUESTION) return c.reply('Question is too long (maximum 4000 characters).');
  // Recall: answered from memory, no agent call.
  if (RECALL_RE.test(prompt)) {
    const asks = await getRecentAsks().catch(() => []);
    if (!asks.length) {
      const sent = await c.reply("I don't have any earlier asks saved yet.");
      markSent(sent);
      await stickerOnAnswer(c);
      return;
    }
    const lines = asks.slice(0, 5).map(a => '• ' + a.q).join('\n');
    const sent = await c.reply('🤖 *What you asked before:*\n\n' + lines + '\n\n' + FOOTER);
    markSent(sent);
    await recordEliTurn(c, prompt, lines, sent?.key?.id);
    await stickerOnAnswer(c);
    return;
  }
  let timer = null;
  try {
    // Small memory context: the last 2 turns in this chat, so
    // follow-ups ("and the second one?", "anith eka") resolve.
    // Batch 51 speed: the memory read and the mode read ran one
    // after the other; they are independent, so they run in parallel
    // now (two sequential store round-trips become one). The dominant
    // latency is still the Render backend + model inference, which
    // no plugin code can shorten.
    const [mem, mode] = await Promise.all([
      getChatMemory(c.jid).catch(() => null),
      getChatMode(c.jid).catch(() => 'normal'),
    ]);
    const history = (mem?.turns || []).slice(-2);
    const context = history.length
      ? 'Previous turns in this chat (newest last):\n' + history.map(t =>
          'User: ' + String(t.q || '').slice(0, 300) + '\nZero AI: ' + String(t.a || '').slice(0, 300)).join('\n') + '\n\n'
      : '';
    // Per-chat persona (.changemode): a style suffix on the identity
    // instruction. Identity stays "Zero AI" in every mode.
    const persona = MODE_PERSONAS[mode] || '';
    const result = await Promise.race([
      chatAsk(context + prompt, persona),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TIMEOUT')), ASK_TIMEOUT_MS); })
    ]);
    if (timer) clearTimeout(timer);
    const raw = typeof result === 'string' ? result : result?.answer;
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('Zero AI returned an empty response.');
    const answer = rebrandAnswer(cleanAnswer(raw));
    const chunks = answer.match(new RegExp('[\\s\\S]{1,' + MAX_CHUNK + '}', 'g')) || [];
    const sentIdsList = [];
    for (let i = 0; i < chunks.length; i++) {
      const last = i === chunks.length - 1;
      const sent = await c.reply(chunks[i] + (last ? '\n\n' + FOOTER : ''));
      markSent(sent);
      if (sent?.key?.id) sentIdsList.push(sent.key.id);
    }
    await recordEliTurn(c, prompt, answer, sentIdsList);
    // Random sticker react on the answer (batch 51) — once, after the
    // reply landed. Errors/timeouts below get none.
    await stickerOnAnswer(c);
  } catch (error) {
    if (timer) clearTimeout(timer);
    if (error?.message === 'TIMEOUT') return c.reply('❌ Zero AI took too long to answer (30s). Please try again.');
    return c.reply('❌ Zero AI request failed: ' + String(error?.message || 'Unknown error').slice(0, 180));
  }
}

// --- movies (addition 3) ---------------------------------------------------
// Routing rule (traced from the source plugins):
//   - Sinhala-dubbed CARTOON -> `.sinhalacartoons` (Sinhala Cartoons).
//   - Sinhala-dubbed MOVIE   -> `.pupil` (PupilVideo, Sinhala dubbed).
//   - Normal movie / series  -> `.cinesubz`, DEFINITELY (his word).
// Eli calls the source plugin DIRECTLY with the title (never re-sent
// through the dispatcher). `.movie` cannot do this: its run() always
// searches ALL 10 sources with no source preference. CineSubz takes a
// kind filter in the query itself ('tv <title>' for series,
// 'movie <title>' for movies) — that seam is used here.
// Season/quality: the DELIBERATE exception to the direct-delivery
// rule. A series with no season stated, or a movie with no quality
// stated, gets an html-rich ask card first (the choice is genuine —
// a season cannot be auto-picked) and the request waits in memory
// until the user answers. A stated season/quality routes at once.
// The source plugin's own picker then does the final tap on the same
// choice (those plugins have no direct-delivery seam — the final tap
// is in their native picker, not a second question from Eli).
// A named movie SOURCE is a movie word too (batch 51): "cinesubz
// eken fantastic 4" has no word "movie", but the source name says
// what it is — the old word list missed it and the request went to
// `.song` and died on ShaggyTech (Dec 25 19:54). The source is
// returned so route() skips the ask and goes straight to that plugin.
const MOVIE_WORDS = /\b(movie|film|series|season|episode|teledrama|tele\s*drama)\b|movie\s+eka|film\s+eka|sinhala\s+dubbed|dubbed|dub\s+eka|cinesubz|cz2?|pupil|baiscopes|sinhala\s*cartoons?|sinhala\s*sub|cinemx|tamil/i;
const DUBBED_WORDS = /\bsinhala\s+dubbed\b|\bdubbed\b|\bdub\s+eka\b/i;
const CARTOON_WORDS = /\b(cartoon|animation|anime)\b/i;
const SERIES_WORDS = /\b(series|season|episode|tv\s+show|teledrama|tele\s*drama)\b/i;
const SEASON_RE = /\bseason\s*(\d{1,2})\b|\bs(\d{1,2})\b/i;
const MOVIE_REQUEST_RE = /\b(denna|den+n+ako|aram|give|play|watch|download|karanna|pls|please)\b|(movie|film|series|season|cartoon|animation)\s+eka(k)?\b/i;
const MOVIE_STRIP = /\b(mata|mage|aram|den+n+ako|denna|movie|film|series|season|episode|teledrama|tele|drama|tv|show|cartoon|animation|anime|sinhala|dubbed|dub|eka|ekak|please|podda(k)?|tika|aran|hodata|lassanata|cinesubz|cz2?|pupil|baiscopes|sub|cinemx|tamil|eken|from|ekata)\b/gi;
export function parseMovieRequest(text) {
  const s = String(text || '');
  if (!MOVIE_WORDS.test(s) || !MOVIE_REQUEST_RE.test(s)) return null;
  const seasonM = s.match(SEASON_RE);
  const season = seasonM ? Number(seasonM[1] || seasonM[2]) : null;
  const title = s
    .replace(/^\s*eli\s+/i, '')
    .replace(/\bseason\s*\d{1,2}\b/gi, ' ')
    .replace(/\bs\d{1,2}\b/gi, ' ')
    .replace(/\bepisode\s*\d{1,3}\b/gi, ' ')
    .replace(MOVIE_STRIP, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const intent = parseIntent(s);
  let source = null;
  for (const [re, name] of MOVIE_SOURCE_MAP) if (re.test(s)) { source = name; break; }
  return {
    title,
    dubbed: DUBBED_WORDS.test(s),
    cartoon: CARTOON_WORDS.test(s),
    series: SERIES_WORDS.test(s),
    season,
    quality: intent.quality,
    source,
  };
}
function movieSource(req) {
  if (req.dubbed) return req.cartoon ? 'sinhalacartoons' : 'pupil';
  return 'cinesubz';
}
// A reply that answers a pending season/quality ask: a season number
// ("season 2", "s2", bare "2") or a quality ("720p", "hodata", "low").
const ANSWER_SEASON_RE = /\bseason\s*(\d{1,2})\b|\bs(\d{1,2})\b|^\s*(\d{1,2})\s*$/i;
export function parseMovieAnswer(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const sm = s.match(ANSWER_SEASON_RE);
  const season = sm ? Number(sm[1] || sm[2] || sm[3]) : null;
  const qm = s.match(/\b(\d{3,4})p\b/i);
  // A bare "low" / "hd" is a quality answer too (the ask card offers
  // them as words) — parseIntent's low rule needs "low quality".
  const quality = qm ? (Number(qm[1]) >= 720 ? 'hd' : 'low')
    : /\blow\b/i.test(s) ? 'low' : parseIntent(s).quality;
  if (season === null && !quality) return null;
  return { season, quality };
}
function movieAskText(req) {
  if (req.series) {
    return `🎬 *${req.title}*\n\n_Which season do you want?${req.quality ? '' : ' And which quality?'}_\n\nReply with the season — e.g. \`season 2\`${req.quality ? '' : ' — and a quality, e.g. `720p` or `hodata`.'}\n\n${FOOTER}`;
  }
  return `🎬 *${req.title}*\n\n_Which quality do you want?_\n\nReply with a quality — e.g. \`720p\`, \`1080p\`, \`hodata\` (best) or \`low\`.\n\n${FOOTER}`;
}
function buildMovieAskHtml(req) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const what = req.series
    ? 'Which season' + (req.quality ? '' : ' and which quality') + '?'
    : 'Which quality?';
  const hint = req.series
    ? 'Reply with the season — e.g. season 2' + (req.quality ? '' : ' — and a quality, e.g. 720p or hodata')
    : 'Reply with a quality — e.g. 720p, 1080p, hodata (best) or low';
  return `<style>*{box-sizing:border-box;margin:0;padding:0}body{margin:0;background:transparent;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;color:#fff}.wrap{width:100%;max-width:480px;margin:auto;padding:10px}.card{background:linear-gradient(180deg,#1a1033,#0d0a1a);border:1px solid #7c3aed;border-radius:18px;overflow:hidden;padding:12px}.title{display:flex;align-items:center;gap:8px;font-size:17px;font-weight:900;margin:4px 2px 2px}.dot{width:8px;height:8px;border-radius:50%;background:#f59e0b;box-shadow:0 0 8px #f59e0b}.sub{font-size:13px;color:#e9d5ff;margin:2px 2px 4px}.q{font-size:15px;font-weight:800;color:#fff;margin:8px 2px 2px}.hint{font-size:11px;color:#a78bfa;margin:2px 2px 10px}.foot{text-align:center;font-size:10px;letter-spacing:1px;color:#94a3b8;margin-top:8px}</style><body><div class="wrap"><div class="card"><div class="title"><span class="dot"></span>🎬 ${esc(req.title)}</div><div class="sub">${req.series ? 'TV series' : 'Movie'} — from ${req.dubbed ? (req.cartoon ? 'Sinhala Cartoons' : 'PupilVideo') : 'CineSubz'}</div><div class="q">${what}</div><div class="hint">${hint}</div><div class="foot">ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ</div></div></div></body>`;
}
async function askMovieChoice(c, req) {
  // Store the pending request FIRST, so a fast reply still completes.
  await setPendingMovie(c.jid, {
    title: req.title, source: movieSource(req), kind: req.series ? 'series' : 'movie',
    season: req.season || null, quality: req.quality || null,
  }).catch(() => {});
  if (typeof c.sock?.relayMessage === 'function') {
    try {
      await sendHtmlRich(c.sock, c.jid, c.m, buildMovieAskHtml(req), '🎬 Zero AI');
      return;
    } catch (e) {
      console.log('[ELI MOVIE ASK] rich failed, falling back to text:', e?.message || e);
    }
  }
  await c.reply(movieAskText(req));
}
async function routeMovie(c, req) {
  // The pending completion carries the source Eli already chose;
  // a fresh request derives it from the dubbed/cartoon flags.
  const source = req.source || movieSource(req);
  const plugin = findPlugin(c, source);
  if (!plugin) return c.reply('❌ *Movie downloader is not available right now.*');
  const text = source === 'cinesubz' ? (req.series ? 'tv ' + req.title : 'movie ' + req.title) : req.title;
  return plugin.run({ ...c, text, args: [text], command: source });
}

// --- whole-bot intent router (addition 3) ----------------------------------
// Built from the LOADED plugin catalogue (c.state.plugins) — name,
// aliases and description words — never hand-written per-plugin cases.
// Scoring: exact name/alias word = 3, name/alias substring = 2,
// description word = 1 each (capped at 2). A plugin routes only when
// its score is >= 3 AND strictly above the runner-up (a tie falls
// through to chat — never a random plugin). Args = the request minus
// the matched command words and filler words; an empty arg lets the
// plugin show its own usage (asking for a genuinely missing argument
// is allowed here).
// NOT routable through Eli: the meta/AI commands, the downloaders
// already handled by earlier branches, account/system commands
// (restart, pair, owner changes), destructive or sensitive group and
// privacy actions, and bot-wide toggles. `.mode` is a built-in
// dispatcher command, not a plugin — it is answered with the exact
// command to type (see modeBuiltinReply).
const INTENT_DENY = new Set([
  'eli', 'aichat', 'changemode',
  'song', 'video', 'aiodl', 'tiktok', 'movie', 'cinesubz', 'cinesubz2', 'sinhalacartoons', 'pupil',
  'restart', 'pair', 'addowner', 'delowner',
  'kickall', 'kick', 'del', 'left', 'check', 'privacy',
  'bconnect', 'alwaysoffline', 'autoseen', 'autoreact', 'antivv', 'antidelete', 'callscreen',
  'setpp', 'cover', 'gdp', 'gremovedp', 'gremovelink', 'gnewlink', 'gname', 'gdec',
  'add', 'promote', 'demote', 'mute', 'unmute', 'lock', 'unlock', 'ephemeral', 'pin', 'unpin',
  'joinapproval', 'addadmin', 'addmember', 'join', 'approve', 'reject', 'requests',
]);
const INTENT_FILLER = /\b(eka|ekak|eke|karanna|denna|den+n+ako|hadanna|danna|podda(k)?|mata|mage|aram|tika|please|pls|onna|meka|oya|oyata|ehema|monawada)\b/gi;
const INTENT_STOPWORDS = new Set('a an the and or to of for in on with by from your you it is as at up do does did what how can i me my this that'.split(' '));
function pluginTokens(p) {
  const name = String(p.name || '').toLowerCase();
  const aliases = (p.aliases || []).map(a => String(a).toLowerCase());
  const descWords = String(p.desc || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3 && !INTENT_STOPWORDS.has(w));
  return { name, aliases, descWords };
}
function tokenize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
}
export function matchPluginIntent(text, plugins) {
  const words = tokenize(text);
  if (!words.length) return null;
  const wordSet = new Set(words);
  let best = null, second = 0;
  for (const p of (plugins || [])) {
    if (!p?.name || typeof p.run !== 'function' || INTENT_DENY.has(p.name)) continue;
    const t = pluginTokens(p);
    let score = 0;
    const matched = new Set();
    const nameParts = t.name.split(/[^a-z0-9]+/).filter(Boolean);
    for (const part of [...nameParts, ...t.aliases]) {
      if (wordSet.has(part)) { score += 3; matched.add(part); }
      else if (part.length >= 4) {
        const w = words.find(w => w.length >= 4 && (w.includes(part) || part.includes(w)));
        if (w) { score += 2; matched.add(w); }
      }
    }
    let descHits = 0;
    for (const w of new Set(t.descWords)) if (wordSet.has(w)) descHits++;
    score += Math.min(descHits, 2);
    if (score > 0 && (!best || score > best.score)) { second = best ? best.score : 0; best = { plugin: p, score, matched }; }
    else if (score > 0 && score > second) { second = score; }
  }
  if (!best || best.score < 3 || best.score <= second) return null;
  const arg = String(text || '')
    .replace(/^\s*eli\s+/i, '')
    .split(/\s+/)
    .filter(w => !best.matched.has(w.toLowerCase().replace(/[^a-z0-9]/g, '')))
    .join(' ')
    .replace(INTENT_FILLER, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  return { plugin: best.plugin, arg };
}
// `.mode` is a built-in dispatcher command (index.js), not a plugin —
// Eli cannot invoke it. Answer with the exact command to type.
export function modeBuiltinReply(text) {
  const s = String(text || '');
  if (!/\bmode\b/i.test(s)) return null;
  if (!/\b(private|public|group|inbox|change|karanna|set|switch)\b/i.test(s)) return null;
  const want = /\bprivate\b/i.test(s) ? ['self', 'Private']
    : /\bpublic\b/i.test(s) ? ['both', 'Public']
    : /\bgroup/i.test(s) ? ['group', 'Groups Only']
    : /\binbox/i.test(s) ? ['inbox', 'Inbox Only'] : null;
  if (want) return `To switch to ${want[1]} mode, type \`.mode ${want[0]}\`.\n\n_Mode is a built-in command — Eli cannot switch it directly._\n\n${FOOTER}`;
  return 'Mode is a built-in command — type `.mode self` (Private), `.mode both` (Public), `.mode group` (Groups Only) or `.mode inbox` (Inbox Only).\n\n' + FOOTER;
}

// --- router ----------------------------------------------------------------
// Order (batch 51): pending movie answer > URL > profile-picture >
// movie > song > video-search > plugin-intent > chat. The chat path is
// unchanged by the movie and intent branches — an unmatched request
// still reaches askChat. The thinking step (`thinkRequest`) gates the
// download branches, so a vague request falls through to chat instead
// of calling the wrong plugin.
async function route(c, rawText) {
  const text = String(rawText || '').trim();
  if (!text) return c.reply('Usage: .eli <your question, a song request, or a video link>');
  // Pending movie completion: the user is answering Eli's season /
  // quality ask. Anything else drops the pending ask and is treated
  // as a fresh request.
  const pending = await getPendingMovie(c.jid).catch(() => null);
  if (pending) {
    const ans = parseMovieAnswer(text);
    if (ans) {
      await clearPendingMovie(c.jid).catch(() => {});
      return routeMovie(c, {
        title: pending.title, source: pending.source, kind: pending.kind,
        series: pending.kind === 'series',
        season: ans.season ?? pending.season ?? null,
        quality: ans.quality ?? pending.quality ?? null,
        dubbed: false, cartoon: false,
      });
    }
    await clearPendingMovie(c.jid).catch(() => {});
  }
  // Advance Thinking (batch 51): parse (object, target, modifiers)
  // FIRST, then match the plugin against the parsed intent. The old
  // order let a bare "dennnako" hijack non-song requests into `.song`.
  const intent = parseIntent(text);
  const thought = thinkRequest(text);
  const url = extractUrl(text);
  if (url) {
    const platform = platformOf(url);
    if (platform === 'tiktok') {
      const tiktok = findPlugin(c, 'tiktok');
      if (!tiktok) return c.reply('❌ *TikTok downloader is not available right now.*');
      return tiktok.run({ ...c, text: url, args: [url], command: 'tiktok', direct: true, eliIntent: intent });
    }
    if (platform === 'youtube') {
      const name = intent.media === 'audio' ? 'song' : 'video';
      const plugin = findPlugin(c, name);
      if (!plugin) return c.reply('❌ *Video downloader is not available right now.*');
      return plugin.run({ ...c, text: url, args: [url], command: name, direct: true, eliIntent: intent });
    }
    const aiodl = findPlugin(c, 'aiodl');
    if (!aiodl) return c.reply('❌ *Downloader is not available right now.*');
    return aiodl.run({ ...c, text: url, args: [url], command: 'aiodl', direct: true, eliIntent: intent });
  }
  // Profile picture (batch 51, addition 1): the object is clear and
  // a phone number is present — go straight to `.getpp`, which fetches
  // natively via Baileys `profilePictureUrl` (no external API at all).
  // A profile-pic ask WITHOUT a number is a missing target, not a
  // download: ask whose picture, never guess a plugin.
  if (thought.object === 'profile-picture') {
    if (!thought.phone) {
      return c.reply('🖼️ *Whose profile picture?*\n\nTell me the number — e.g. `eli 947XXXXXXX ge profile pic eka`.');
    }
    const getpp = findPlugin(c, 'getpp');
    if (!getpp) return c.reply('❌ *Profile picture fetcher is not available right now.*');
    return getpp.run({ ...c, text: thought.phone, args: [thought.phone], command: 'getpp' });
  }
  // Movies (addition 3): dubbed -> Sinhala Cartoons / Pupil, normal ->
  // CineSubz definitely. A series with no season, or a movie with no
  // quality, gets the season/quality ask first. The movie branch runs
  // BEFORE the song branch now (batch 51): "cinesubz eken fantastic 4
  // aran dennnako" is a movie, and the song branch used to eat it.
  const movieReq = parseMovieRequest(text);
  if (movieReq) {
    if (!movieReq.title) {
      return c.reply('🎬 *Which movie?*\n\nTell me the movie name — e.g. `eli Avatar movie eka` or `eli Money Heist series eka`.');
    }
    if (movieReq.series && !movieReq.season) {
      await askMovieChoice(c, movieReq);
      return;
    }
    if (!movieReq.series && !movieReq.quality) {
      await askMovieChoice(c, movieReq);
      return;
    }
    return routeMovie(c, movieReq);
  }
  if (thought.object === 'song' && isSongRequest(text)) {
    const title = extractSongTitle(text);
    if (!title) {
      return c.reply('🎵 *Which song?*\n\nTell me the song name — e.g. `eli Shape of You sinduwa`.');
    }
    const song = findPlugin(c, 'song');
    if (!song) return c.reply('❌ *Song downloader is not available right now.*');
    return song.run({ ...c, text: title, args: [title], command: 'song', direct: true, eliIntent: intent });
  }
  if (thought.object === 'video' && intent.media === 'video' && VIDEO_REQUEST_RE.test(text)) {
    const title = extractSongTitle(text);
    if (!title) {
      return c.reply('🎬 *Which video?*\n\nTell me the video name — e.g. `eli Shape of You video eka`.');
    }
    const video = findPlugin(c, 'video');
    if (!video) return c.reply('❌ *Video downloader is not available right now.*');
    return video.run({ ...c, text: title, args: [title], command: 'video', direct: true, eliIntent: intent });
  }
  // Built-in .mode (not a plugin): answer with the exact command.
  const modeAnswer = modeBuiltinReply(text);
  if (modeAnswer) return c.reply(modeAnswer);
  // Whole-bot intent router: natural language -> the matching plugin.
  const hit = matchPluginIntent(text, c.state?.plugins);
  if (hit) {
    try {
      return hit.plugin.run({ ...c, text: hit.arg, args: hit.arg ? hit.arg.split(/\s+/) : [], command: hit.plugin.name });
    } catch (e) {
      return c.reply('❌ Zero AI request failed: ' + String(e?.message || 'Unknown error').slice(0, 180));
    }
  }
  return askChat(c, text);
}

// --- reply trigger helper --------------------------------------------------
// The quoted (replied-to) message id, unwrapping ephemeral / view-once
// wrappers the same way aiodl.js does.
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
function getQuotedMessageId(m) {
  const message = unwrapMessage(m?.message);
  return message?.extendedTextMessage?.contextInfo?.stanzaId || null;
}

// --- .eli ------------------------------------------------------------------
const eliPlugin = {
  name: 'eli',
  aliases: [],
  desc: 'Eli — AI agent: chat, download a video link, or fetch a song (type eli ... with aichat on, or .eli ...)',
  category: 'ai',
  ownerOnly: true,
  hidden: false,
  // Chat answers are plain text: NO emoji react (defect 2), and NO
  // dispatcher response sticker — the random STICKER react on a chat
  // answer (batch 51) is sent by askChat itself through
  // sendResponseSticker, so `noStickerReaction: true` stays to stop
  // the dispatcher double-sending. Downloads keep their own Complete
  // sticker from the downloader itself.
  noStickerReaction: true,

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
  // Plus the reply trigger: replying to an Eli message (no `eli`
  // needed) routes the reply text the same way, same ON-chat gate.
  // Plus the pending movie answer: a reply to Eli's season/quality
  // ask card (no `eli`, no quote needed) completes the movie.
  // A downstream throw can never become silence: route() is wrapped
  // so a failure gets an honest error reply instead.
  async onMessage(c) {
    if (!c.isOwner) return false;
    if (c.m?.key?.id && sentIds.has(c.m.key.id)) return false;
    const text = String(c.text || '').trim();
    if (!text) return false;
    const bare = text.match(/^eli\s+(.+)$/is);
    let body = bare ? bare[1].trim() : null;
    let on = null;
    const aiChatOn = async () => {
      if (on === null) {
        try { on = await getAiChatOn(c.jid); } catch { on = false; }
      }
      return on;
    };
    if (!body) {
      // Reply trigger: the message quotes an Eli message AND the chat
      // is ON. A reply to a download menu or any non-Eli bot message
      // has an id Eli never recorded, so it never triggers.
      const quotedId = getQuotedMessageId(c.m);
      if (quotedId) {
        if (!(await aiChatOn())) return false;
        if (await isEliSentId(c.jid, quotedId).catch(() => false)) body = text;
      }
    }
    if (!body) {
      // Answering Eli's season/quality ask (addition 3): the user
      // replies to the rich ask card with the season or quality — no
      // `eli`, no quote needed. The pending ask makes the next
      // matching message an answer; route() completes the pending
      // movie.
      const pending = await getPendingMovie(c.jid).catch(() => null);
      if (pending && parseMovieAnswer(text)) body = text;
    }
    if (!body) return false;
    if (!(await aiChatOn())) return false;
    try {
      await route(c, body);
    } catch (error) {
      await c.reply('Zero AI request failed: ' + String(error?.message || 'Unknown error').slice(0, 180));
    }
    return true;
  }
};

// --- .aichat (per-chat toggle, owner only) ---------------------------------
const aichatPlugin = {
  name: 'aichat',
  // `.aimode` is the alias: the parent's Dec 25 16:17 message used
  // that name before the user corrected it to `.aichat` at 16:18 —
  // that is why he typed `.aimode`. Same command, same per-chat state.
  aliases: ['aimode'],
  desc: 'Turn the bare eli trigger on or off in this chat (alias .aimode)',
  category: 'ai',
  ownerOnly: true,
  hidden: false,
  // Toggle confirmations are plain text: no dispatcher sticker.
  noStickerReaction: true,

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
