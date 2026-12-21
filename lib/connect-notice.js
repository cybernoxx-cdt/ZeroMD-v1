// Connect notice delivery — Zero MD v1 (@dnuzi/baileys 0.2.3).
// Moved out of index.js so the richest-first attempt chain lives in one
// place. Contract (same as the old inline code):
// - sendConnectNotice() returns true ONLY on a real send, false otherwise.
// - 2 attempts, richest first; the caller sets its guard ONLY on success,
//   so a failed attempt retries on the next reconnect.
// - The notice always goes to the bot session's own connected-number
//   inbox (selfJid) — never to configured owner numbers.
//
// FORMAT (same as the old inline code): attempt 1 is a Dnuz Button with
// the connect image as the header + MENU / ALIVE quick replies; attempt 2
// is the same Button without the image. Dnuz Button.setImage(url,
// imageMessage) stores the URL verbatim, so the image Buffer is uploaded
// first via prepareButtonImage (lib/dnuz-compat.js).
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from './dnuz-compat.js';

export const CONNECT_BODY = '⚙️ *Connected*';
export const CONNECT_FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ꜱᴀᴠᴇɴᴅʀᴀ ᴅᴀᴍᴩʀɪʏᴀ';

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

async function downloadConnectImage(imageUrl) {
    const response = await fetch(imageUrl, {
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
        headers: { 'user-agent': 'Zero-MD/1.0' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > MAX_IMAGE_BYTES) throw new Error('Connect image exceeds 12 MB');
    const imageBuffer = Buffer.from(await response.arrayBuffer());
    if (!imageBuffer.length || imageBuffer.length > MAX_IMAGE_BYTES) {
        throw new Error('Invalid or oversized connect image');
    }
    const isJpeg = imageBuffer[0] === 0xff && imageBuffer[1] === 0xd8 && imageBuffer[2] === 0xff;
    if (!isJpeg) throw new Error('Connect image URL did not return a valid JPEG');
    return imageBuffer;
}

// Send the connect card to the session's own inbox. Returns true only
// when a send actually went out; false when both attempts failed.
export async function sendConnectNotice(sock, selfJid, { imageUrl, prefix = '.' } = {}) {
    if (!sock || !selfJid) return false;
    const buttons = (btn) => btn
        .setBody(CONNECT_BODY)
        .setFooter(CONNECT_FOOTER)
        .reply('📋 𝐌𝐄𝐍𝐔', `${prefix}menu`)
        .reply('🌧️ 𝐀𝐋𝐈𝐕𝐄', `${prefix}alive`);
    // Attempt 1: Button with the connect image as header. Thumbnail fetch
    // is retried without it so the buttons still arrive even if the image
    // host is unreachable.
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
