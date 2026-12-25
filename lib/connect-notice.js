// Connect notice delivery — Zero MD v1 (@dnuzi/baileys 0.2.4).
// Moved out of index.js so the richest-first attempt chain lives in one
// place. Contract (same as the old inline code):
// - sendConnectNotice() returns true ONLY on a real send, false otherwise.
// - 3 attempts, richest first; the caller sets its guard ONLY on success,
//   so a failed attempt retries on the next reconnect.
// - The notice always goes to the bot session's own connected-number
//   inbox (selfJid) — never to configured owner numbers.
//
// Batch 53 (Dec 26, user order): the connect card is a real aiRich card
// now — the "AI Rich method" he ordered back in batch 49, rebuilt on the
// 0.2.4 `sock.aiRich()` builder with Download Bypass ON (the message
// edits itself after sending so the client renders it without a
// download wait). A richResponseMessage and a native interactiveMessage
// are DIFFERENT top-level message types, so one message cannot carry
// BOTH the aiRich card AND native MENU/ALIVE buttons — the MENU/ALIVE
// actions become `addSuggest` pills carrying the command text itself
// (`.menu` / `.alive`): tapping a pill sends that text, the dispatcher
// runs the command, and the body also shows the typed commands so the
// card still works on a client whose pills do not round-trip. The
// batch-51 Button 2 card stays as attempt 2 (same image, same MENU /
// ALIVE quick replies) and plain Button as attempt 3 — so a client or
// host without aiRich still gets the Button card, unchanged.
// Batch 49's fixes stay: new PNG, stored-old-value migration,
// JPEG/PNG/WebP accepted, bounded 3-attempt image fetch.
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from './dnuz-compat.js';
import { sendAiRich } from './ai-rich.js';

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
    // The image is downloaded ONCE (bounded 3 attempts, batch 49) and
    // serves two purposes: it proves the URL is alive right now, and it
    // is the header for the Button fallback. The aiRich card references
    // the URL itself (no multi-MB base64 in the stanza).
    let imageBuffer = null;
    if (imageUrl) {
        try {
            imageBuffer = await downloadConnectImage(imageUrl);
        } catch (e) {
            console.log('Connect image fetch failed, continuing without it:', e?.message || e);
        }
    }
    // Attempt 1: aiRich card (batch 53) — title, image, text, footer,
    // MENU/ALIVE as suggest pills carrying the command text. Bypass
    // Download is ON by default: sendAiRich treats a failed bypass edit
    // (error.relayedKey) as delivered — the message is already out, so
    // no resend, no crash. Gated on the image: without it the card is
    // not the card he asked for, and the Button attempts below are the
    // honest fallback.
    if (imageBuffer) {
        try {
            const res = await sendAiRich(sock, selfJid, (b) => b
                .setTitle('⚙️ Connected')
                .addImage(imageUrl)
                .addText('The bot is online — pick below.\n\nTap MENU for the command list, or ALIVE to check the bot.\n\nOr type:\n`' + prefix + 'menu`\n`' + prefix + 'alive`')
                .addSuggest([`${prefix}menu`, `${prefix}alive`])
                .setFooter(CONNECT_FOOTER));
            if (res?.delivered) return true;
        } catch (e) {
            console.log('Connect aiRich card failed, retrying Button:', e?.message || e);
        }
    }
    // Attempt 2: Button with the connect image as header (batch 51
    // Button 2 style — the fallback when aiRich is unavailable or its
    // send really fails). Reuses the buffer downloaded above.
    if (imageBuffer) {
        try {
            const headerImage = await prepareButtonImage(sock, imageBuffer);
            const withImage = buttons(new Button(sock).setImage(headerImage.url, headerImage));
            await withImage.send(selfJid);
            return true;
        } catch (e) {
            console.log('Connect Button with thumbnail failed, retrying plain:', e?.message || e);
        }
    }
    // Attempt 3: plain Button, no image.
    try {
        await buttons(new Button(sock)).send(selfJid);
        return true;
    } catch (e) {
        console.log('Connect Button failed:', e?.message || e);
        return false;
    }
}
