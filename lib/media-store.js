import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve(process.env.TMP_DIR || './tmp');

// Per-session slot (batch 14): one .tourl save per session, so session A's
// media can never leak into session B's .acall/.vcall. The slot name is
// derived from the session key (the same SESSION_KEY the mode/auto-status
// stores key off); anything outside [a-zA-Z0-9_-] is flattened.
export function sessionSlot(sessionKey) {
  const slug = String(sessionKey || 'main').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64) || 'main';
  return slug;
}

const metaPath = (sessionKey) => path.join(DIR, `latest-call-media-${sessionSlot(sessionKey)}.json`);

const EXTENSIONS = {
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/3gpp': '.3gp',
  'image/jpeg': '.jpg',
  'image/png': '.png',
};

export function saveLatestCallMedia(buffer, mime = 'application/octet-stream', name = 'whatsapp-media', sessionKey) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Media buffer is empty.');
  if (buffer.length > 150 * 1024 * 1024) throw new Error('Media exceeds the 150 MB local limit.');
  fs.mkdirSync(DIR, { recursive: true });

  const cleanMime = String(mime).split(';')[0].trim().toLowerCase();
  const suppliedExt = path.extname(String(name)).toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(suppliedExt) ? suppliedExt : '.bin';
  const ext = EXTENSIONS[cleanMime] || safeExt;
  const slot = sessionSlot(sessionKey);
  const META = metaPath(sessionKey);
  const file = path.join(DIR, 'latest-call-media-' + slot + ext);
  const temp = file + '.part';
  fs.writeFileSync(temp, buffer);
  fs.renameSync(temp, file);

  // Remove the previous latest media file for THIS session only, keeping
  // one active call source per session. Other sessions' slots are untouched.
  // The slot prefix ends in '.' so session `god-voip-md-1` can never match
  // session `god-voip-md-11`'s files.
  const slotPrefix = 'latest-call-media-' + slot + '.';
  for (const entry of fs.readdirSync(DIR)) {
    if (entry.startsWith(slotPrefix) && entry !== path.basename(file) && entry !== path.basename(META)) {
      try { fs.rmSync(path.join(DIR, entry), { force: true }); } catch {}
    }
    if (entry.startsWith(slotPrefix) && entry.endsWith('.part')) {
      try { fs.rmSync(path.join(DIR, entry), { force: true }); } catch {}
    }
  }

  const metadata = {
    file,
    mime: cleanMime,
    name: String(name).slice(0, 160),
    size: buffer.length,
    savedAt: new Date().toISOString(),
  };
  const metaTemp = META + '.part';
  fs.writeFileSync(metaTemp, JSON.stringify(metadata, null, 2));
  fs.renameSync(metaTemp, META);
  return metadata;
}

export function getLatestCallMedia(sessionKey) {
  try {
    const META = metaPath(sessionKey);
    const metadata = JSON.parse(fs.readFileSync(META, 'utf8'));
    if (!metadata.file) return null;
    const resolved = path.resolve(metadata.file);
    if (!resolved.startsWith(DIR + path.sep)) return null;
    if (!fs.existsSync(resolved)) return null;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size <= 0) return null;
    return { ...metadata, file: resolved, size: stat.size };
  } catch {
    return null;
  }
}

// Batch 26 (.set-default local fallback): the session's saved DEFAULT
// call media — a SEPARATE slot from the .tourl latest-media slot, so a
// .set-default save never clobbers the latest .tourl media and vice
// versa. Same per-session slug, same 150 MB cap, same shape as
// saveLatestCallMedia. Local files do not survive a fresh runner (new
// push), so the plugin prefers a durable uploaded URL and uses this
// slot only when the upload fails — the reply says so honestly.
const defaultMetaPath = (sessionKey) => path.join(DIR, `default-call-media-${sessionSlot(sessionKey)}.json`);

export function saveDefaultCallMedia(buffer, mime = 'application/octet-stream', name = 'whatsapp-media', sessionKey) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Media buffer is empty.');
  if (buffer.length > 150 * 1024 * 1024) throw new Error('Media exceeds the 150 MB local limit.');
  fs.mkdirSync(DIR, { recursive: true });

  const cleanMime = String(mime).split(';')[0].trim().toLowerCase();
  const suppliedExt = path.extname(String(name)).toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(suppliedExt) ? suppliedExt : '.bin';
  const ext = EXTENSIONS[cleanMime] || safeExt;
  const slot = sessionSlot(sessionKey);
  const META = defaultMetaPath(sessionKey);
  const file = path.join(DIR, 'default-call-media-' + slot + ext);
  const temp = file + '.part';
  fs.writeFileSync(temp, buffer);
  fs.renameSync(temp, file);

  // Remove the previous default media file for THIS session only. The
  // slot prefix ends in '.' so session `god-voip-md-1` can never match
  // session `god-voip-md-11`'s files.
  const slotPrefix = 'default-call-media-' + slot + '.';
  for (const entry of fs.readdirSync(DIR)) {
    if (entry.startsWith(slotPrefix) && entry !== path.basename(file) && entry !== path.basename(META)) {
      try { fs.rmSync(path.join(DIR, entry), { force: true }); } catch {}
    }
    if (entry.startsWith(slotPrefix) && entry.endsWith('.part')) {
      try { fs.rmSync(path.join(DIR, entry), { force: true }); } catch {}
    }
  }

  const metadata = {
    file,
    mime: cleanMime,
    name: String(name).slice(0, 160),
    size: buffer.length,
    savedAt: new Date().toISOString(),
  };
  const metaTemp = META + '.part';
  fs.writeFileSync(metaTemp, JSON.stringify(metadata, null, 2));
  fs.renameSync(metaTemp, META);
  return metadata;
}
