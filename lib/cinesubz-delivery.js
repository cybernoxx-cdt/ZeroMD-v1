// Shared CineSubz WhatsApp video delivery guard.
import sharp from 'sharp';

const FALLBACK_THUMBNAIL = 'https://whiteshadow-uploader.vercel.app/files/ntqf.jpg';
const MAX_WHATSAPP_FILE_BYTES = 2 * 1024 * 1024 * 1024;

export function parseCineSubzSize(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  const text = String(value ?? '').trim();
  if (!text) return 0;
  const match = text.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(bytes?|b|kb|kib|mb|mib|gb|gib|tb|tib)?/i);
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = (match[2] || 'bytes').toLowerCase();
  const powers = { b: 1, byte: 1, bytes: 1, kb: 1000, kib: 1024, mb: 1000 ** 2, mib: 1024 ** 2, gb: 1000 ** 3, gib: 1024 ** 3, tb: 1000 ** 4, tib: 1024 ** 4 };
  return amount * (powers[unit] || 1);
}

// Batch 42 — the Mochi/CZ download endpoints return the literal string
// "Unknown" for name and size on some downloads (proven live Dec 24: every
// Breaking Bad episode arrived as "Unknown.mp4" with "Size: Unknown" while
// the quality label carried the real size). Nothing downstream may trust
// those strings verbatim.
export function isUnknownText(value) {
  const stem = String(value ?? '').trim().replace(/\.(mp4|mkv|m4v|webm)$/i, '').trim().toLowerCase();
  return !stem || stem === 'unknown' || stem === 'n/a' || stem === 'na' || stem === 'none' || stem === 'null' || stem === '-';
}

// A size string is only usable when it parses to real bytes. Otherwise fall
// back to the size embedded in the quality label ("HD 720P • 421.65 MB •
// Direct Link"), else '' (the caller omits the Size line).
export function sanitizeCineSubzSize(value, fallbackLabel = '') {
  const text = String(value ?? '').trim();
  if (!isUnknownText(text) && parseCineSubzSize(text) > 0) return text;
  const match = String(fallbackLabel || '').match(/\b\d+(?:\.\d+)?\s*(?:GB|MB|KB)\b/i);
  return match ? match[0] : '';
}

export function sanitizeCineSubzName(value, fallback = '') {
  const text = String(value ?? '').trim();
  if (!isUnknownText(text)) return text;
  return String(fallback ?? '').trim();
}

export function formatCineSubzBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(2) + ' KB';
  return n + ' B';
}

// Best-effort probe of a direct media URL: { bytes, contentType, isHtml }.
// Never throws. Fail-open: any probe failure returns isHtml:false so the
// send proceeds exactly as before (a dead link still fails honestly at the
// Baileys upload). Only a PROVEN text/html response refuses the send —
// that is a landing page, not a video, and uploading it would deliver a
// corrupt ".mp4" to the user.
export async function probeCineSubzUrl(url) {
  for (const method of ['HEAD', 'GET']) {
    try {
      const response = await fetch(url, {
        method,
        redirect: 'follow',
        headers: method === 'GET' ? { Range: 'bytes=0-0' } : {},
        signal: AbortSignal.timeout(10000)
      });
      const length = Number(response.headers.get('content-length') || 0);
      const range = response.headers.get('content-range') || '';
      if (method === 'GET') {
        try { await response.body?.cancel(); } catch {}
      }
      const total = Number(range.match(/\/(\d+)$/)?.[1] || 0);
      const bytes = total > 0 ? total : length;
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (method === 'HEAD' && response.status === 405) continue;
      return { bytes, contentType, isHtml: contentType.startsWith('text/html') };
    } catch {}
  }
  return { bytes: 0, contentType: '', isHtml: false };
}

async function makeDocumentThumbnail(posterUrl) {
  const candidates = [posterUrl, FALLBACK_THUMBNAIL].filter((value, index, list) =>
    typeof value === 'string' && /^https:\/\//i.test(value) && list.indexOf(value) === index
  );
  for (const url of candidates) {
    try {
      const response = await fetch(url, {
        redirect: 'follow',
        headers: { Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*' },
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok || !(response.headers.get('content-type') || '').startsWith('image/')) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) continue;
      return await sharp(bytes, { failOn: 'none' })
        .rotate()
        .resize({ width: 300, height: 300, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 65, mozjpeg: true })
        .toBuffer();
    } catch (error) {
      console.warn('[CINESUBZ THUMBNAIL]', error?.message || error);
    }
  }
  return undefined;
}

export async function sendCineSubzVideo(sock, jid, quoted, media, fileName, caption, posterUrl = '') {
  const probe = await probeCineSubzUrl(media.url);
  if (probe.isHtml) {
    await sock.sendMessage(jid, {
      text: '⚠️ This download link did not return a video file (it points to a web page). Please select another quality or try again later.'
    }, { quoted });
    return { sent: false, tooLarge: false, badLink: true, bytes: probe.bytes };
  }
  const bytes = parseCineSubzSize(media?.size) || probe.bytes || 0;
  if (bytes > MAX_WHATSAPP_FILE_BYTES) {
    await sock.sendMessage(jid, {
      text: '⚠️ File size too large. This video is over WhatsApp’s 2 GB upload limit.\n\nPlease select a smaller quality or a file under 2 GB.'
    }, { quoted });
    return { sent: false, tooLarge: true, bytes };
  }
  try {
    const jpegThumbnail = await makeDocumentThumbnail(posterUrl || media?.posterUrl || media?.thumbnail || media?.image || '');
    await sock.sendMessage(jid, {
      document: { url: media.url },
      mimetype: 'video/mp4',
      fileName,
      ...(jpegThumbnail ? { jpegThumbnail } : {}),
      caption
    }, { quoted });
    return { sent: true, bytes };
  } catch (error) {
    console.error('[CINESUBZ VIDEO UPLOAD]', error?.stack || error);
    await sock.sendMessage(jid, {
      text: '⚠️ WhatsApp couldn’t upload this video right now. Please try again later or select another quality.'
    }, { quoted });
    return { sent: false, tooLarge: false, bytes, error };
  }
}
