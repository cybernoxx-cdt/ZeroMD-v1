// Connect notice delivery — Zero MD v1 (@dnuzi/baileys 0.2.3).
// Moved out of index.js so the richest-first attempt chain lives in one
// place. Contract (same as the old inline code):
// - sendConnectNotice() returns true ONLY on a real send, false otherwise.
// - 2 attempts, richest first; the caller sets its guard ONLY on success,
//   so a failed attempt retries on the next reconnect.
// - The notice always goes to the bot session's own connected-number
//   inbox (selfJid) — never to configured owner numbers.
//
// Batch 51 (Dec 25, user order): the connect card is a native
// Button 2 card now — Button with the connect image as the header +
// MENU / ALIVE quick replies first, plain Button second. The AI rich
// HTML card from batch 49 is gone (the user asked for Button 2 style,
// and the MENU / ALIVE / PING rows in his screenshot are the `.menu`
// native menu card, not this notice — PING does NOT belong here).
// Batch 49's fixes stay: new PNG, stored-old-value migration,
// JPEG/PNG/WebP accepted, bounded 3-attempt image fetch.
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from './dnuz-compat.js';

export const CONNECT_BODY = '⚙️ *Connected*\n\n_The bot is online — pick below._';
export const CONNECT_FOOTER = '> 🤖 ᴩᴏᴡᴇʀᴅ ʙʏ ꜱᴀᴠᴇɴᴅʀᴀ ᴅᴀᴍᴩʀɪʏᴀ';

// Batch 49: the connect image. The old file is gone (HTTP 404) — the new
// one is the link the owner uploaded Dec 25 11:44 UTC.
export const CONNECT_IMAGE_URL_NEW = 'https://file.dnuz.top/5f1qac.png';
export const CONNECT_IMAGE_URL_OLD = 'https://file.dnuz.top/w5peal.jpeg';

// Resolve the effective connect-image URL. A stored value wins, EXCEPT
// the old default: the stored Setting / local file may still hold the
// dead w5peal.jpeg URL, and the code default alone would never override
// it — a stored old default migrates to the new URL (index.js persists
// the resolved value on boot, so the migration sticks). A genuinely
// custom stored URL is kept as-is.
export function resolveConnectImageUrl(stored) {
    const v = String(stored || '').trim();
    if (!v || v === CONNECT_IMAGE_URL_OLD) return CONNECT_IMAGE_URL_NEW;
    return v;
}

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const CONNECT_IMAGE_ATTEMPTS = 3;
const CONNECT_IMAGE_TIMEOUT_MS = 10000;
const CONNECT_IMAGE_RETRY_DELAY_MS = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isSupportedImage(imageBuffer) {
    if (!imageBuffer?.length) return false;
    const isJpeg = imageBuffer[0] === 0xff && imageBuffer[1] === 0xd8 && imageBuffer[2] === 0xff;
    const isPng = imageBuffer.length >= 8
        && imageBuffer[0] === 0x89 && imageBuffer[1] === 0x50 && imageBuffer[2] === 0x4e && imageBuffer[3] === 0x47
        && imageBuffer[4] === 0x0d && imageBuffer[5] === 0x0a && imageBuffer[6] === 0x1a && imageBuffer[7] === 0x0a;
    const isWebp = imageBuffer.length >= 12
        && imageBuffer.toString('ascii', 0, 4) === 'RIFF'
        && imageBuffer.toString('ascii', 8, 12) === 'WEBP';
    return isJpeg || isPng || isWebp;
}

// Fetch the connect image with a bounded retry: a transient failure on
// the runner (or a slow host) must not silently drop the image the way
// the old single attempt did. Throws the last error after all attempts.
async function downloadConnectImage(imageUrl) {
    let lastErr = null;
    for (let attempt = 1; attempt <= CONNECT_IMAGE_ATTEMPTS; attempt++) {
        try {
            const response = await fetch(imageUrl, {
                redirect: 'follow',
                signal: AbortSignal.timeout(CONNECT_IMAGE_TIMEOUT_MS),
                headers: { 'user-agent': 'Zero-MD/1.0' },
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const contentLength = Number(response.headers.get('content-length') || 0);
            if (contentLength > MAX_IMAGE_BYTES) throw new Error('Connect image exceeds 12 MB');
            const imageBuffer = Buffer.from(await response.arrayBuffer());
            if (!imageBuffer.length || imageBuffer.length > MAX_IMAGE_BYTES) {
                throw new Error('Invalid or oversized connect image');
            }
            if (!isSupportedImage(imageBuffer)) {
                throw new Error('Connect image URL did not return a valid image (JPEG/PNG/WebP)');
            }
            return imageBuffer;
        } catch (e) {
            lastErr = e;
            console.log(`Connect image fetch attempt ${attempt}/${CONNECT_IMAGE_ATTEMPTS} failed:`, e?.message || e);
            if (attempt < CONNECT_IMAGE_ATTEMPTS) await sleep(CONNECT_IMAGE_RETRY_DELAY_MS);
        }
    }
    throw lastErr || new Error('Connect image fetch failed');
}

// Send the connect card to the session's own inbox. Returns true only
// when a send actually went out; false when all attempts failed.
export async function sendConnectNotice(sock, selfJid, { imageUrl, prefix = '.' } = {}) {
    if (!sock || !selfJid) return false;
    const buttons = (btn) => btn
        .setBody(CONNECT_BODY)
        .setFooter(CONNECT_FOOTER)
        .reply('📋 𝐌𝐄𝐍𝐔', `${prefix}menu`)
        .reply('🌧️ 𝐀𝐋𝐈𝐕𝐄', `${prefix}alive`);
    // Attempt 1: Button with the connect image as header. The download
    // is retried (batch 49), so a transient failure no longer drops
    // the image the way the old single fetch did.
    if (imageUrl) {
        try {
            const imageBuffer = await downloadConnectImage(imageUrl);
            const headerImage = await prepareButtonImage(sock, imageBuffer);
            const withImage = buttons(new Button(sock).setImage(headerImage.url, headerImage));
            await withImage.send(selfJid);
            return true;
        } catch (e) {
            console.log('Connect Button with thumbnail failed, retrying plain:', e?.message || e);
        }
    }
    // Attempt 2: plain Button, no image.
    try {
        await buttons(new Button(sock)).send(selfJid);
        return true;
    } catch (e) {
        console.log('Connect Button failed:', e?.message || e);
        return false;
    }
}
