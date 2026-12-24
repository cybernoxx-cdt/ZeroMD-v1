import { sendNativeMenuIntro } from '../lib/menu-media.js';
import { VOICE_POOL_DATA } from '../lib/voice-pool-data.js';

// ── Smart random voice notes — INLINE in this plugin (no separate file) ──
// The 8 voices he picked (Dec 18), BUNDLED in lib/voice-pool-data.js so
// they play from memory — no download, so the runner's flaky network can
// never collapse the pool to one voice. Shuffle-bag deck: the 8 are
// shuffled and dealt one by one; the deck reshuffles ONLY when empty — so
// the same voice NEVER repeats until every other voice has played. A failed
// download (fallback only, for a voice missing from the bundle) tries the
// NEXT card instead of collapsing to one fallback voice, and a 404 URL is
// marked dead for the process. The bundled menu voice is the last resort
// only, when all 8 fail.
export const VOICE_POOL = [
    { name: 'Menu voice', url: 'https://file.dnuz.top/qzro53.opus' },
    { name: 'Alive voice', url: 'https://file.dnuz.top/0aj49q.opus' },
    { name: 'Suzume', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-voice-songs/zero-md-suzume-intro-song-final.opus' },
    { name: 'SLAY!', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-voice-songs/zero-md-phonk-10-10.opus' },
    { name: 'King Von', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-voice-songs/zero-md-top10-v2-11-kingvon.opus' },
    { name: 'Moonlight', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-new-voices/06-moonlight-xxxtentacion.opus' },
    { name: 'Hope', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-new-voices/07-hope-xxxtentacion.opus' },
    { name: 'True Love', url: 'https://raw.githubusercontent.com/cybernoxx-cdt/SHAVIYA-FILE-S/main/zero-md-new-voices/08-true-love-xxxtentacion.opus' },
];
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const voiceCache = new Map();
const deadUrls = new Set();

// Fisher-Yates shuffle-bag. Deals from the end; a reshuffle never starts
// with the card that just played.
export function createVoiceDeck(pool) {
    let deck = [];
    let lastPlayed = null;
    const refill = () => {
        deck = [...pool];
        for (let i = deck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [deck[i], deck[j]] = [deck[j], deck[i]];
        }
        if (lastPlayed && deck.length > 1 && deck[deck.length - 1].name === lastPlayed) {
            [deck[deck.length - 1], deck[0]] = [deck[0], deck[deck.length - 1]];
        }
    };
    return {
        next() {
            if (!deck.length) refill();
            const card = deck.pop();
            lastPlayed = card.name;
            return card;
        },
        remaining() { return deck.length; },
        reset() { deck = []; lastPlayed = null; },
    };
}
const voiceDeck = createVoiceDeck(VOICE_POOL);

export async function downloadVoiceNote(url, attempts = 2) {
    const cached = voiceCache.get(url);
    if (cached) return cached;
    // Bundled first: the 8 voices ship in the repo (lib/voice-pool-data.js),
    // so the pool plays from memory with zero network. The URL download
    // below is only a fallback for a voice missing from the bundle.
    const bundled = VOICE_POOL_DATA[url];
    if (bundled) {
        const data = Buffer.from(bundled, 'base64');
        if (data.length && data.toString('ascii', 0, 4) === 'OggS') {
            voiceCache.set(url, data);
            return data;
        }
    }
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            const response = await fetch(url, {
                redirect: 'follow',
                signal: AbortSignal.timeout(15000),
                headers: { 'user-agent': 'Zero-MD/1.0' },
            });
            if (response.status === 404) {
                // Never retry a 404 — the file simply is not uploaded yet.
                deadUrls.add(url);
                throw new Error('HTTP 404 (not uploaded yet)');
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const declaredLength = Number(response.headers.get('content-length') || 0);
            if (declaredLength > MAX_AUDIO_BYTES) throw new Error('Voice note exceeds size limit');
            const data = Buffer.from(await response.arrayBuffer());
            if (!data.length || data.length > MAX_AUDIO_BYTES) throw new Error('Invalid or oversized voice note');
            if (data.toString('ascii', 0, 4) !== 'OggS') throw new Error('Downloaded voice note is not a valid OGG voice note');
            voiceCache.set(url, data);
            return data;
        } catch (error) {
            lastError = error;
            if (String(error?.message || '').includes('HTTP 404')) break;
            if (attempt + 1 < attempts) await new Promise(r => setTimeout(r, 700));
        }
    }
    throw lastError || new Error('Voice-note download failed');
}

let warmStarted = false;
export async function warmVoiceCache() {
    if (warmStarted) return;
    warmStarted = true;
    const urls = [...new Set(VOICE_POOL.map(v => v.url))];
    const CONCURRENCY = 3;
    let done = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, urls.length) }, async () => {
        while (urls.length) {
            const url = urls.shift();
            if (!url) return;
            try { await downloadVoiceNote(url); done++; } catch {}
        }
    });
    await Promise.all(workers);
    console.log(`[VOICE] Pool warmed: ${done}/${VOICE_POOL.length} voices cached`);
}

// Deal cards until one downloads. Skips dead (404) URLs. Returns
// { name, audio } or null when every voice failed.
export async function getVoiceAudio() {
    const tried = new Set();
    for (let i = 0; i < VOICE_POOL.length; i++) {
        const card = voiceDeck.next();
        if (!card || tried.has(card.url)) continue;
        tried.add(card.url);
        if (deadUrls.has(card.url)) continue;
        try {
            const audio = await downloadVoiceNote(card.url);
            console.log(`[VOICE] Menu playing: ${card.name}`);
            return { name: card.name, audio };
        } catch (error) {
            console.warn(`[VOICE] ${card.name} failed (${error?.message || error}); trying next voice…`);
        }
    }
    return null;
}

// Test/maintenance helper: clear the per-URL cache, dead marks and deck.
export function resetVoiceState() {
    voiceCache.clear();
    deadUrls.clear();
    voiceDeck.reset();
}

let bundledMenuVoice = null;
async function loadBundledMenuVoice() {
    if (bundledMenuVoice) return bundledMenuVoice;
    try {
        const { MENU_VOICE_BASE64 } = await import('../lib/menu-voice-data.js');
        const buf = Buffer.from(MENU_VOICE_BASE64, 'base64');
        if (buf.length) bundledMenuVoice = buf;
    } catch {}
    return bundledMenuVoice;
}

// Named export so index.js (call-menu path) reuses the same voice logic.
export async function getMenuVoiceAudio() {
    const played = await getVoiceAudio();
    if (played) return played.audio;
    const bundled = await loadBundledMenuVoice();
    if (bundled) {
        console.log('[VOICE] All 8 voices failed — bundled menu voice');
        return bundled;
    }
    return null;
}
// ── end smart random voice notes ──

const ORDER = ['call', 'movie', 'social', 'media', 'ai', 'fun', 'games', 'general', 'group', 'owner', 'search', 'tools', 'adult18'];
const LABELS = {
  call: '📞 Call Control',
  movie: '🎬 Movies',
  social: '📱 Social Media Download',
  media: '🎧 Media & Audio',
  ai: '🤖 AI & Chat',
  fun: '🎭 Fun & Stickers',
  games: '🎮 Games',
  general: '📌 General',
  group: '👥 Group Management',
  owner: '👑 Owner Controls',
  search: '🔎 Search',
  tools: '🛠️ Tools',
  'adult18': '🔞 ADULT 18+'
};
const ALIASES = {
  chatbot: 'ai', movies: 'movie',
  groups: 'group', admin: 'group', moderation: 'group',
  settings: 'owner', audio: 'media', sticker: 'fun', tool: 'tools',
  utility: 'tools', utilities: 'tools', voip: 'call', main: 'general', info: 'general'
};
const HIDDEN = new Set(['menu', 'allcmds', 'hentai', 'porn', 'adult', 'nsfw', 'richtest']);

function categoryOf(plugin) {
  const raw = String(plugin.category || 'general').toLowerCase().trim();
  if (LABELS[raw]) return raw;
  if (ALIASES[raw]) return ALIASES[raw];
  const name = String(plugin.name || '').toLowerCase();
  if (/call|vcall|acall/.test(name)) return 'call';
  if (/gemini|deepseek|\bai\b/.test(name)) return 'ai';
  if (/movie|cinesubz|sinhalasub|baiscope|sinhalacartoon/.test(name)) return 'movie';
  if (/tiktok|instagram|threads|facebook|aiodl|tdl/.test(name)) return 'social';
  if (/group|kick|hidetag|antilink/.test(name)) return 'group';
  if (/owner|restart|offline|settings|sudo/.test(name)) return 'owner';
  if (/search|pinterest|npm/.test(name)) return 'search';
  if (/sticker|saudio|sa2|addreact|delreact|reactlist/.test(name)) return 'fun';
  if (/game|dino|flappy|snake|stack|jet|pingpong|tictactoe|cricket|fakeff/.test(name)) return 'games';
  if (/convert|audio|voice|media|tourl|tts|sinhala|song|video|^yt$/.test(name)) return 'media';
  return 'general';
}
const clean = value => String(value || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
const safeName = value => clean(value).slice(0, 60) || 'there';

function makeGroups(plugins) {
  const groups = new Map();
  for (const plugin of plugins) {
    const category = categoryOf(plugin);
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(plugin);
  }
  if (!groups.has('call')) groups.set('call', []);
  for (const list of groups.values()) {
    list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }
  return groups;
}

function categoryRows(groups, prefix) {
  const rows = [{
    title: '📚 All Commands',
    description: 'View every command with its details',
    rowId: prefix + 'menu all'
  }];
  rows.push(...[...groups.entries()]
    .filter(([key, list]) => list.length || key === 'call')
    .sort(([a], [b]) => ORDER.indexOf(a) - ORDER.indexOf(b))
    .map(([key, list]) => ({
      title: LABELS[key] || key,
      description: key === 'call' ? 'Call settings and controls' : String(list.length) + ' commands',
      rowId: prefix + 'menu ' + key
    })));
  return rows;
}

function buildAllCommands(plugins, prefix, botName) {
  const groups = makeGroups(plugins);
  const lines = [
    '╭━━〔 📚 ALL COMMANDS 〕━━╮',
    '',
    'Every available command with its details:',
    ''
  ];
  for (const key of ORDER) {
    const list = groups.get(key) || [];
    if (!list.length) continue;
    lines.push('━━〔 ' + (LABELS[key] || key) + ' 〕━━', '');
    for (const plugin of list) {
      const name = clean(plugin.name);
      const details = clean(plugin.desc || plugin.description || 'No description available.');
      lines.push('▫️ ' + details);
      lines.push('   `' + prefix + name + '`');
      lines.push('');
    }
  }
  lines.push('╰━━〔 ' + clean(botName || 'Zero MD') + ' 〕━━╯');
  return lines.join('\n');
}

function buildSubmenu(key, groups, prefix, botName) {
  const commands = groups.get(key) || [];
  const lines = [
    '╭━━〔 ' + (LABELS[key] || key) + ' 〕━━╮',
    ''
  ];
  if (key === 'call') {
    lines.push('▫️ `' + prefix + 'call`');
    lines.push('▫️ `' + prefix + 'call on`');
    lines.push('▫️ `' + prefix + 'call off`');
  }
  for (const plugin of commands) lines.push('▫️ `' + prefix + clean(plugin.name) + '`');
  if (commands.length === 0 && key !== 'call') lines.push('No commands in this category yet.');
  lines.push('', '╰━━〔 ' + clean(botName || 'Zero MD') + ' 〕━━╯');
  return lines.join('\n');
}

export default {
  name: 'menu',
  aliases: ['help', 'commands'],
  desc: 'Open the native categorized Zero MD menu',
  category: 'general',
  ownerOnly: false,

  async run({ config, prefix, state, sock, jid, m, args = [], reply }) {
    const plugins = (state.plugins || []).filter(plugin =>
      plugin?.name &&
      !plugin.hidden &&
      !HIDDEN.has(String(plugin.name).toLowerCase()) &&
      !['adult', 'nsfw', 'hentai', 'porn'].includes(String(plugin.category || '').toLowerCase())
    );
    const groups = makeGroups(plugins);
    const selected = String(args[0] || '').toLowerCase();
    const category = ALIASES[selected] || selected;

    if (selected) {
      if (selected === 'all' || selected === 'allcmd' || selected === 'allcmds') {
        return sock.sendMessage(jid, {
          text: buildAllCommands(plugins, prefix, config.botName),
          footer: '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
        }, { quoted: m });
      }
      if (!LABELS[category] || !groups.has(category)) {
        return reply('❌ Invalid category. Type ' + prefix + 'menu to open categories.');
      }
      return sock.sendMessage(jid, {
        text: buildSubmenu(category, groups, prefix, config.botName),
        footer: '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
      }, { quoted: m });
    }

    const rows = categoryRows(groups, prefix);
    const sections = [];
    for (let i = 0; i < rows.length; i += 10) {
      sections.push({ title: i === 0 ? 'COMMAND CATEGORIES' : 'MORE CATEGORIES', rows: rows.slice(i, i + 10) });
    }

    const displayName = safeName(m?.pushName || m?.verifiedBizName);
    const caption = [
      '👋 Hello ' + displayName + '!',
      '',
      '✨ *' + clean(config.botName || 'Zero MD') + ' — Command Center*',
      'Select a category from the native menu below.',
      '',
      '✨ Menu Category Are Loaded Successfully ✨',
    ].join('\n');

    // Warm the voice pool in the background (first call only) so the
    // voice note sends instantly; the card sends first anyway.
    void warmVoiceCache();
    await sendNativeMenuIntro(sock, jid, m, caption, sections, prefix);

    // Smart random voice note — dealt from the shuffle-bag deck (see top
    // of this file). Brief pause first: card + voice note back-to-back can
    // trip WhatsApp throttling and delay delivery of one of them.
    await new Promise(r => setTimeout(r, 800));
    try {
      const audio = await getMenuVoiceAudio();
      if (audio) {
        await sock.sendMessage(jid, {
          audio,
          mimetype: 'audio/ogg; codecs=opus',
          ptt: true
        }, { quoted: m });
      }
    } catch (error) {
      console.error('[MENU VOICE] Optional voice note unavailable:', error?.message || error);
    }
  }
};
