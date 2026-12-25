// Batch 54 — universal smart link understanding (user order Dec 26 ~02:06).
// When someone gives Eli a link, this module answers WHAT the link is —
// platform + kind — from the URL pattern alone, so Eli can hand it to
// the RIGHT backend directly. No redirects are followed (a short link
// is recognised by its host pattern, e.g. vt.tiktok.com / fb.watch /
// youtu.be / instagr.am); a generic shortener (bit.ly etc.) cannot be
// identified by pattern, so it is 'unknown' — Eli says so honestly
// instead of guessing. Movie-page links have no backend here: the
// bot's movie sources are search APIs (Mochi / Supun / DKX), not
// user-facing pages, so such a link is 'unknown' and Eli asks for the
// movie NAME instead of routing it to a social downloader.
//
// Platform table (pattern -> backend -> direct behaviour):
//   youtube   -> .song (audio asked) / .video, ytdl-lite -> Supun -> ShaggyTech
//   tiktok    -> .tiktok (NOT .aiodl), photo post -> audio + honest "no video" note
//   instagram -> .instagram (WhiteShadow; the working IG backend — aiodl IG video is ❌)
//   facebook  -> .aiodl direct (HD/SD variants, best first)
//   x         -> .aiodl direct (HD-only)
//   threads   -> .threads (DKX threadsv2; NOT .aiodl — aiodl has no Threads variant)
//
// kind: 'video' | 'photo' | 'audio' | 'media' (the backend decides —
// e.g. an IG /p/ post can be a photo or a reel) | 'story' | 'profile'
// | 'playlist' (known platform, unsupported type — Eli explains instead
// of downloading) | null. platform 'unknown' = a real URL on a host
// with no backend; null = not a URL at all.
const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|igshid|si|vero_id|mc_cid|mc_eid)$/i;
const SCHEME_URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const BARE_URL_RE = /(?:www\.)?(?:facebook\.com|fb\.com|fb\.watch|tiktok\.com|vt\.tiktok\.com|vm\.tiktok\.com|twitter\.com|x\.com|instagram\.com|instagr\.am|youtube\.com|youtu\.be|music\.youtube\.com|threads\.net|threads\.com)\/[^\s"'<>]*/gi;
const TRAILING_PUNCT = /[),.;!?]+$/;

export function normalizeLink(raw) {
  let s = String(raw || '').trim();
  // A second '?' starts a pasted-on tracking query (e.g.
  // watch?v=ID?utm_source=ig — the sharer appended ?utm_... to a URL
  // that already had a query). A query value never legitimately
  // contains a bare '?' on the links Eli downloads, so drop the
  // second '?' and everything after it before parsing.
  const q = s.indexOf('?');
  if (q >= 0) {
    const q2 = s.indexOf('?', q + 1);
    if (q2 >= 0) s = s.slice(0, q2);
  }
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.protocol = 'https:';
  for (const key of [...u.searchParams.keys()]) {
    if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
  }
  return u.toString().replace(TRAILING_PUNCT, '');
}

// Every URL in the text, in order, normalised + deduped. Scheme URLs
// first by position; bare domain links (no scheme) get https:// added.
export function extractUrls(text) {
  const s = String(text || '');
  const found = [];
  const push = (raw) => {
    const n = normalizeLink(raw);
    if (n && !found.includes(n)) found.push(n);
  };
  for (const m of s.matchAll(SCHEME_URL_RE)) push(m[0]);
  for (const m of s.matchAll(BARE_URL_RE)) push('https://' + m[0]);
  return found;
}

const HOSTS = {
  youtube: ['youtube.com', 'youtu.be', 'music.youtube.com', 'youtube-nocookie.com'],
  tiktok: ['tiktok.com', 'vt.tiktok.com', 'vm.tiktok.com'],
  instagram: ['instagram.com', 'instagr.am'],
  facebook: ['facebook.com', 'fb.watch', 'fb.com'],
  x: ['x.com', 'twitter.com'],
  threads: ['threads.net', 'threads.com'],
};

function hostOf(url) {
  try {
    const u = new URL(String(url || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return { host: u.hostname.toLowerCase().replace(/^www\./, ''), path: u.pathname || '/', search: u.searchParams };
  } catch { return null; }
}

function platformOfHost(host) {
  for (const [platform, hosts] of Object.entries(HOSTS)) {
    if (hosts.some(h => host === h || host.endsWith('.' + h))) return platform;
  }
  return 'unknown';
}

// The kind comes from the URL PATH, never from a fetch: a /photo/
// TikTok post has no video file, an IG /stories/ link is not
// downloadable, a YouTube /playlist/ link is not a single video.
export function detectLink(raw) {
  const parsed = hostOf(raw);
  if (!parsed) return null;
  const { host, path } = parsed;
  const platform = platformOfHost(host);
  const url = normalizeLink(raw);
  if (platform === 'unknown') return { platform: 'unknown', kind: null, url };
  const p = path.toLowerCase();
  let kind = 'media';
  if (platform === 'youtube') {
    if (/\/playlist/.test(p)) kind = 'playlist';
    else kind = 'video'; // watch / shorts / live / embed / music — all single videos
  } else if (platform === 'tiktok') {
    if (/\/photo\//.test(p)) kind = 'photo';
    else if (/\/music\//.test(p)) kind = 'audio';
    else kind = 'video';
  } else if (platform === 'instagram') {
    if (/\/stories?\//.test(p)) kind = 'story';
    else if (/\/(reel|reels|tv)\//.test(p)) kind = 'video';
    else if (/\/p\//.test(p) || /^\/share\//.test(p)) kind = 'media';
    else kind = 'profile'; // /<username>/, /explore/, anything without a media segment
  } else if (platform === 'facebook') {
    if (/\/photo/.test(p)) kind = 'photo';
    else kind = 'video'; // reel / watch / videos / share / post — the backend decides
  } else if (platform === 'x') {
    kind = 'video'; // a post's media; aiodl returns the video (HD-only)
  } else if (platform === 'threads') {
    kind = 'media'; // a post can hold photos, a video, or both
  }
  return { platform, kind, url };
}

// What the user wants FROM the link, in plain words: audio / video /
// photo (slides, pictures). Nothing stated -> null (the link's own
// main content is delivered). Checked audio first, like parseIntent:
// "me video eke audio eka" is an audio request.
const PHOTO_WORDS = /\b(photo|photos|pictures?|pics?|slides?|images?)\b|photo\s+(eka|ekak|tika)|slides?\s+(eka|ekak|tika)/i;
const AUDIO_WORDS = /\b(audio|sindu\w*|songs?|music|voice|mp3)\b|audio\s+eka|audio\s+ekak/i;
const VIDEO_WORDS = /\b(video|clip|film|movie)\b|video\s+eka|video\s+ekak/i;
export function parseLinkMedia(text) {
  const s = String(text || '').replace(/music\s+video/gi, 'video');
  if (AUDIO_WORDS.test(s)) return 'audio';
  if (PHOTO_WORDS.test(s)) return 'photo';
  if (VIDEO_WORDS.test(s)) return 'video';
  return null;
}

// Human reason a detected link cannot be downloaded (known platform,
// unsupported kind). Returns null when the link IS downloadable.
export function unsupportedReason(link) {
  if (!link) return null;
  if (link.platform === 'unknown') return 'unknown';
  if (link.kind === 'story') return 'Instagram stories cannot be downloaded — send a reel or post link instead.';
  if (link.kind === 'profile') return 'That is a profile link, not a post — send the reel or post link itself.';
  if (link.kind === 'playlist') return 'A playlist cannot be downloaded as one file — send a single video link.';
  return null;
}

export const SUPPORTED_PLATFORMS = ['YouTube', 'TikTok', 'Instagram', 'Facebook', 'X', 'Threads'];
