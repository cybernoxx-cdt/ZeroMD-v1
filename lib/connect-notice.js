// Connect notice delivery — Zero MD v1 (@dnuzi/baileys 0.2.3).
// Moved out of index.js so the richest-first attempt chain lives in one
// place. Contract (same as the old inline code):
// - sendConnectNotice() returns true ONLY on a real send, false otherwise.
// - 3 attempts, richest first; the caller sets its guard ONLY on success,
//   so a failed attempt retries on the next reconnect.
// - The notice always goes to the bot session's own connected-number
//   inbox (selfJid) — never to configured owner numbers.
//
// Batch 49 (Dec 25): the old image (w5peal.jpeg) is DEAD — file.dnuz.top
// returns HTTP 404 for it now, which is why the card sometimes arrived
// text-only (7:49 AM had the banner, 10:04 + 10:43 AM did not): the old
// code fetched the image ONCE and silently fell back to a plain Button
// on ANY failure. Two more traps the naive URL swap would have hit:
// the old code accepted JPEG bytes ONLY, so the new PNG would have been
// rejected too; and the MongoDB Setting `connectImageUrlV1` overrides
// the code default, so changing the default alone would not win live.
// Fixed: new PNG default + stored-old-value migration
// (resolveConnectImageUrl), JPEG/PNG/WebP accepted, bounded fetch retry,
// and the AI rich HTML card first (lib/html-rich.js) — compact and small,
// with the Button-with-image and plain-Button fallbacks behind it.
//
// FORMAT: attempt 1 is the Meta AI richResponseMessage HTML card (small
// slim banner with the new image, Connected title, footer once, MENU /
// ALIVE tap-to-copy chips — the HTML path's established interaction
// model, same as plugins/menu2.js); attempt 2 is a Dnuz Button with the
// connect image as the header + MENU / ALIVE quick replies; attempt 3
// is the same Button without the image. Dnuz Button.setImage(url,
// imageMessage) stores the URL verbatim, so the image Buffer is uploaded
// first via prepareButtonImage (lib/dnuz-compat.js).
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from './dnuz-compat.js';
import { sendHtmlRich } from './html-rich.js';

export const CONNECT_BODY = '⚙️ *Connected*';
export const CONNECT_FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ꜱᴀᴠᴇɴᴅʀᴀ ᴅᴀᴍᴩʀɪʏᴀ';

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

// Compact AI rich connect card (Meta AI richResponseMessage HTML, the
// codebase's rich path — lib/html-rich.js, same as the games and the
// HTML menu). SMALL by design: a slim 110px banner (the image is a
// strip, not a full-screen poster), one title line, one footer line,
// two tap-to-copy chips. The image is referenced by URL — the client
// fetches it — and a failed image hides itself (onerror), leaving the
// gradient banner, so the card never shows a broken-image icon.
export function buildConnectHtml(imageUrl) {
    const img = String(imageUrl || '').replace(/"/g, '%22');
    return `<style>*{box-sizing:border-box;margin:0;padding:0}body{margin:0;background:transparent;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;color:#fff}.wrap{width:100%;max-width:480px;margin:auto;padding:10px}.card{background:linear-gradient(180deg,#1a1033,#0d0a1a);border:1px solid #7c3aed;border-radius:18px;overflow:hidden;padding:12px}.banner{width:100%;height:110px;border-radius:12px;background:linear-gradient(135deg,#7c3aed,#ec4899);overflow:hidden}.banner img{width:100%;height:110px;object-fit:cover;display:block}.title{display:flex;align-items:center;gap:8px;font-size:17px;font-weight:900;margin:10px 2px 2px}.dot{width:8px;height:8px;border-radius:50%;background:#10b981;box-shadow:0 0 8px #10b981}.sub{font-size:11px;color:#a78bfa;margin:2px 2px 10px}.chips{display:flex;gap:8px}.chip{flex:1;text-align:center;padding:10px;border-radius:12px;font-weight:800;font-size:14px;color:#fff;background:linear-gradient(135deg,#7c3aed,#6d28d9);cursor:pointer}.chip2{background:linear-gradient(135deg,#0ea5e9,#0284c7)}.hint{text-align:center;font-size:10px;color:#94a3b8;margin-top:8px}.foot{text-align:center;font-size:10px;letter-spacing:1px;color:#94a3b8;margin-top:8px}</style><body><div class="wrap"><div class="card"><div class="banner"><img src="${img}" style="width:100%;height:110px;object-fit:cover;display:block" onerror="this.style.display='none'"></div><div class="title"><span class="dot"></span>⚙️ Connected</div><div class="sub">Zero MD is online — pick below.</div><div class="chips"><div class="chip" onclick="copy('.menu')">📋 MENU</div><div class="chip chip2" onclick="copy('.alive')">🌧️ ALIVE</div></div><div class="hint">👆 Tap MENU / ALIVE to copy</div><div class="foot">ᴩᴏᴡᴇʀᴅ ʙʏ ꜱᴀᴠᴇɴᴅʀᴀ ᴅᴀᴍᴩʀɪʏᴀ</div></div></div><script>function copy(t){try{var ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove();}catch(e){}}</script></body>`;
}

// Send the connect card to the session's own inbox. Returns true only
// when a send actually went out; false when all attempts failed.
export async function sendConnectNotice(sock, selfJid, { imageUrl, prefix = '.' } = {}) {
    if (!sock || !selfJid) return false;
    // Attempt 1: AI rich HTML card (compact + small). No image download
    // is needed — the client fetches the URL — so a slow host cannot
    // break this attempt the way it broke the old single fetch.
    if (imageUrl && typeof sock.relayMessage === 'function') {
        try {
            await sendHtmlRich(sock, selfJid, undefined, buildConnectHtml(imageUrl), '⚙️ Connected');
            return true;
        } catch (e) {
            console.log('Connect rich card failed, retrying Button with image:', e?.message || e);
        }
    }
    const buttons = (btn) => btn
        .setBody(CONNECT_BODY)
        .setFooter(CONNECT_FOOTER)
        .reply('📋 𝐌𝐄𝐍𝐔', `${prefix}menu`)
        .reply('🌧️ 𝐀𝐋𝐈𝐕𝐄', `${prefix}alive`);
    // Attempt 2: Button with the connect image as header. The download
    // is retried, so a transient failure no longer drops the image.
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
    // Attempt 3: plain Button, no image.
    try {
        await buttons(new Button(sock)).send(selfJid);
        return true;
    } catch (e) {
        console.log('Connect Button failed:', e?.message || e);
        return false;
    }
}
