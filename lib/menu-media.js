// Resilient Zero MD menu media delivery.
// Download remote media into Buffers before handing it to Baileys. This avoids
// Baileys' "Failed to fetch stream from URL" path and gives us explicit fallbacks.
import sharp from 'sharp';
import { Button, getBizBinaryNode } from '@dnuzi/baileys';
import { prepareButtonImage } from './dnuz-compat.js';
import { sendReply } from './reply.js';

const MENU_IMAGE_URL = "https://file.dnuz.top/uxxwqq.png";

// Kept as a compatibility export for modules that import this helper.
// The menu now always uses the single image configured above.
export function randomMenuImage() {
    return MENU_IMAGE_URL;
}
const MENU_GIF_URL = "https://file.dnuz.top/jz91ua.mp4";
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_VIDEO_BYTES = 28 * 1024 * 1024;
const cache = new Map();
const MENU_MEDIA_CACHE_MAX = 16;

async function downloadBuffer(url, maxBytes, attempts = 2, timeoutMs = 18000) {
    if (!url) throw new Error('URL not configured');
    const cached = cache.get(url);
    if (cached) return cached;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            const response = await fetch(url, {
                redirect: 'follow',
                signal: AbortSignal.timeout(timeoutMs),
                headers: { 'user-agent': 'Zero-MD/1.0' }
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const declaredLength = Number(response.headers.get('content-length') || 0);
            if (declaredLength > maxBytes) throw new Error('Media exceeds size limit');
            const data = Buffer.from(await response.arrayBuffer());
            if (!data.length) throw new Error('Empty media response');
            if (data.length > maxBytes) throw new Error('Media exceeds size limit');
            // FIFO cap (batch 10): this cache had no bound. The menu only
            // ever downloads 2 URLs, so 16 is generous headroom.
            while (cache.size >= MENU_MEDIA_CACHE_MAX) cache.delete(cache.keys().next().value);
            cache.set(url, data);
            return data;
        } catch (error) {
            lastError = error;
            if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
        }
    }
    throw lastError || new Error('Media download failed');
}

function makeFallbackSvg(seed = 0) {
    const themes = [
        ['#071b2d', '#126e82', '#58d6c7'],
        ['#17132f', '#56318b', '#d6a5ff'],
        ['#101820', '#244b63', '#f4c95d'],
        ['#24131d', '#8b3152', '#ffb3c6']
    ];
    const [a, b, accent] = themes[seed % themes.length];
    return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
      <rect width="1280" height="720" fill="url(#g)"/>
      <circle cx="1030" cy="160" r="250" fill="${accent}" opacity=".13"/>
      <circle cx="220" cy="700" r="330" fill="${accent}" opacity=".10"/>
      <path d="M0 520 Q320 380 640 530 T1280 480 V720 H0Z" fill="#000" opacity=".16"/>
      <text x="640" y="320" text-anchor="middle" font-family="Arial,sans-serif" font-size="76" font-weight="700" fill="#fff">▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱</text>
      <text x="640" y="395" text-anchor="middle" font-family="Arial,sans-serif" font-size="30" letter-spacing="8" fill="${accent}">OFFICIAL MENU</text>
      <rect x="510" y="440" width="260" height="6" rx="3" fill="${accent}"/>
    </svg>`);
}

let bundledMenuImage = null;
export async function getMenuImage() {
    // Bundled menu image first (lib/menu-image-data.js) — no network
    // download on every .menu call, so the card sends instantly instead
    // of waiting on file.dnuz.top (a slow download reads as "not
    // delivered" and makes him retry .menu). URL is only a fallback.
    if (!bundledMenuImage) {
        try {
            const { MENU_IMAGE_BASE64 } = await import('./menu-image-data.js');
            const buf = Buffer.from(MENU_IMAGE_BASE64, 'base64');
            if (buf.length) bundledMenuImage = buf;
        } catch {}
    }
    if (bundledMenuImage) return bundledMenuImage;
    try {
        // Use the exact same configured menu image every time; no random rotation.
        const data = await downloadBuffer(MENU_IMAGE_URL, MAX_IMAGE_BYTES, 2, 10000);
        return await sharp(data).rotate().jpeg({ quality: 88 }).toBuffer();
    } catch (error) {
        console.error('[MENU IMAGE] Configured image unavailable; using branded fallback:', error?.message || error);
        return sharp(makeFallbackSvg(0)).jpeg({ quality: 88 }).toBuffer();
    }
}

function xmlEscape(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function wrapMenuText(menuText, maxChars = 52) {
    const output = [];
    for (const raw of String(menuText || '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) {
            output.push({ text: '', type: 'space' });
            continue;
        }
        const heading = /^\*.+\*$/.test(line);
        const cleaned = line.replace(/^\*/, '').replace(/\*$/, '').replace(/`/g, '').replace(/^>\s*/, '').trim();
        const type = heading ? 'heading' : (cleaned.startsWith('▫️') ? 'command' : 'normal');
        let remaining = cleaned;
        while (remaining.length > maxChars) {
            let cut = remaining.lastIndexOf(' ', maxChars);
            if (cut < Math.floor(maxChars * 0.55)) cut = maxChars;
            output.push({ text: remaining.slice(0, cut), type });
            remaining = (type === 'command' ? '   ' : '  ') + remaining.slice(cut).trim();
        }
        output.push({ text: remaining, type });
    }
    return output;
}

async function makeCompleteMenuImage(menuText) {
    const header = await getMenuImage();
    const width = 1080;
    const headerHeight = 430;
    const rows = wrapMenuText(menuText, 52);
    const lineHeight = 43;
    const top = 62;
    const bottom = 65;
    const panelHeight = Math.max(500, top + rows.reduce((sum, row) => sum + (row.type === 'space' ? 19 : row.type === 'heading' ? 58 : lineHeight), 0) + bottom);
    const height = headerHeight + panelHeight;

    let y = top;
    const textNodes = [];
    for (const row of rows) {
        if (row.type === 'space') {
            y += 19;
            continue;
        }
        if (row.type === 'heading') {
            y += 17;
            textNodes.push('<text x="72" y="' + y + '" font-family="Arial, Noto Sans, sans-serif" font-size="34" font-weight="700" fill="#8fe9ff">' + xmlEscape(row.text) + '</text>');
            y += 41;
            continue;
        }
        const isCommand = row.type === 'command';
        textNodes.push('<text x="76" y="' + y + '" font-family="Arial, Noto Sans, sans-serif" font-size="29" font-weight="' + (isCommand ? '500' : '400') + '" fill="#f4f7fb">' + xmlEscape(row.text) + '</text>');
        y += lineHeight;
    }

    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + panelHeight + '" viewBox="0 0 ' + width + ' ' + panelHeight + '">' +
      '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#071b2b"/><stop offset="1" stop-color="#123d4b"/></linearGradient><linearGradient id="accent" x1="0" y1="0" x2="1" y2="0"><stop stop-color="#16b9d4"/><stop offset="1" stop-color="#7b61ff"/></linearGradient></defs>' +
      '<rect width="100%" height="100%" rx="28" fill="url(#bg)"/><rect x="0" y="0" width="' + width + '" height="12" fill="url(#accent)"/>' +
      '<rect x="48" y="30" width="984" height="' + (panelHeight - 60) + '" rx="22" fill="#0c2938" opacity=".76"/>' +
      textNodes.join('') +
      '<rect x="72" y="' + (panelHeight - 35) + '" width="936" height="4" rx="2" fill="url(#accent)" opacity=".8"/></svg>'
    );

    const headerBuffer = await sharp(header).resize(width, headerHeight, { fit: 'cover' }).jpeg({ quality: 88 }).toBuffer();
    return sharp({
        create: { width, height, channels: 3, background: '#071b2b' }
    }).composite([
        { input: headerBuffer, top: 0, left: 0 },
        { input: svg, top: headerHeight, left: 0 }
    ]).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}


// Native-flow single_select rows carry `id` — NOT `rowId` (classic
// listMessage rows use `rowId`). Dnuz passes sections verbatim into
// the single_select paramsJson (builders.js resolveNativeFlowButtons /
// Button.select), so a row sent with only `rowId` has no id for the
// WhatsApp client to echo back in the tap's paramsJson — the client
// cannot open the picker, and tapping the MENU button silently does
// nothing (live report Dec 20 ~21:01 on v2). The dispatcher's tap parser
// reads params.id (Dnuz's own extractFastText does the same), so the
// round trip only works when rows carry `id`. Emit both fields: `id`
// is what the native-flow client needs, `rowId` is kept for any
// classic-list consumer. Exported for the tap-replay test.
export function toNativeSelectSections(sections) {
    return (sections || []).map(section => ({
        title: section.title || 'COMMAND CATEGORIES',
        rows: (section.rows || []).map(row => {
            const id = String(row.id || row.rowId || '');
            return {
                title: String(row.title || ''),
                description: String(row.description || ''),
                id,
                rowId: id,
            };
        }),
    }));
}

// Build a Dnuz Button card and relay it with the 0.2.4 native-flow
// fix (messageVersion 1) applied to the built bytes. This is exactly
// what Button.send() does — same build, same relayMessage call, same
// biz node — plus the ONE field the Button builder omits.
// builders.js creates the NativeFlowMessage with proto.create({
// buttons, messageParamsJson }) — NO messageVersion — and Button.send
// relays it as built. Setting messageVersion = 1 on the built
// nativeFlowMessage before relay is the library's own canonical
// value (prepareNativeFlowButtons: `messageVersion: message.messageVersion ?? 1`),
// the exact 0.2.4 fix iOS needs to render native flow. Exported for
// the tap-replay / byte-shape test.
export async function sendButtonVersioned(menuButton, sock, jid, quoted) {
    // Same quoted logic as lib/reply.js sendButton: a quoted build
    // fails on fromMe messages, so retry unquoted in that case.
    const buildOpts = (!quoted || quoted?.key?.fromMe === true) ? {} : { quoted };
    let built;
    try {
        built = await menuButton.build(jid, buildOpts);
    } catch (error) {
        if (buildOpts.quoted) {
            console.log('[MENU CARD] Quoted button build failed, retrying unquoted:', error?.message || error);
            built = await menuButton.build(jid, {});
        } else {
            throw error;
        }
    }
    const nfm = built?.message?.interactiveMessage?.nativeFlowMessage;
    if (nfm) {
        // Batch 56: the 0.2.4 native-flow fix — the ONLY field added
        // to the proven pre-55 bytes.
        nfm.messageVersion = 1;
    } else {
        console.warn('[MENU CARD] Built menu has no nativeFlowMessage; relaying as built');
    }
    // Same additionalNodes as Button.send(): getBizBinaryNode returns
    // null for a single_select first button (it is not in FLOWS_MAP);
    // relayMessage adds the biz node itself in any case
    // (shouldIncludeBizBinaryNode is true for nativeFlow), so the
    // relayed stanza is identical to a plain Button.send.
    const bizNode = getBizBinaryNode(built.message);
    const additionalNodes = bizNode ? [bizNode] : [];
    await sock.relayMessage(jid, built.message, { messageId: built.key.id, additionalNodes });
    return built;
}

export async function sendNativeMenuIntro(sock, jid, m, caption, sections, prefix = '.') {
    // Native list menu for the categories, with the Alive + Ping buttons
    // back ON the same card (his instruction, 2026-12-15): the list
    // selector + two quick replies in one message (a single_select
    // nativeFlow button + two quick-reply buttons — exactly 3 buttons
    // total). The old separate ButtonV2 below the card is gone.
    //
    // Batch 56 — one tick (Dec 26 1:37 PM, Dila Mc Dhilshan DM, AFTER
    // the batch-55 push 080b2ef2): the card showed ONE grey tick
    // (server-ack, not delivered) while the voice-note reply to .menu
    // in the SAME chat, SAME minute, showed DOUBLE BLUE ticks — and
    // Dila was "online". Not recipient-offline, not unread: the menu
    // message itself was stuck at server-ack. Before batch 55 the
    // same card got double ticks (delivered) on Android but did not
    // render on iOS.
    //
    // Byte-level trace (probe with the real library functions,
    // real generateWAMessage + real Button.build, same image buffer):
    // batch 55's versioned sendMessage path differs from the PRE-55
    // proven bytes in EXACTLY five places:
    //   (1) header.imageMessage.caption: absent (pre-55) -> full
    //       caption (batch 55). prepareWAMessageMedia spreads the
    //       whole content object into the imageMessage proto, so the
    //       caption leaks into the header media; the pre-55 path
    //       uploaded the image separately (prepareButtonImage, no
    //       caption in the object), so its imageMessage has none.
    //   (2) header.subtitle: absent -> "" (cosmetic).
    //   (3) nativeFlowMessage.messageParamsJson: "" -> "{}" (cosmetic).
    //   (4) nativeFlowMessage.messageVersion: absent -> 1 (the
    //       INTENDED 0.2.4 fix — iOS needs it to render native flow).
    //   (5) messageContextInfo.messageSecret: absent -> present
    //       (generateWAMessageContent adds it for sendMessage
    //       interactive messages; Button.build bypasses that function).
    // Buttons are byte-IDENTICAL (3: single_select + .alive + .ping);
    // body, footer and header image are identical (modulo per-upload
    // random mediaKey); the relay path is identical (same
    // relayMessage, same devices, same encryption) and relayMessage
    // adds the biz node itself for both paths, so it is NOT a
    // difference either.
    //   Honest limit: none of the five can be PROVEN to stall
    // transport from this VM — delivery receipts are
    // transport/decryption, the content rides inside the encrypted
    // payload — and the live report is a SINGLE data point taken
    // inside the 3–5 min restart window after the 13:34 push. The
    // fix below therefore restores the PROVEN delivering bytes (the
    // Button builder, as pre-55 — the same builder in the gist he
    // gave Dec 26 ~00:45, "any support native") with ONLY the 0.2.4
    // fix applied (messageVersion 1), so the next live run is decided
    // by one variable, not five. The [MENU CARD] log now carries the
    // relayed message id for live correlation.
    //
    // Voice: unchanged (see BATCHES.md row 56). The diff
    // 79b02b18..080b2ef2 -- plugins/menu.js is EMPTY — batch 55
    // changed nothing about the voice; the deck reshuffles on every
    // restart, and the batch-55 push restarted the bot at ~13:34, so
    // the 1:37 PM .menu dealt a different deck member than the 1:57 AM
    // one. Same voices, same order, same timing — restore, not redesign.
    const rows = (sections || []).flatMap(section => section.rows || []);
    const fallbackLines = rows.map(row => row.title + ' — ' + row.rowId).join('\n');
    try {
        const image = await getMenuImage();
        const headerImage = await prepareButtonImage(sock, image);
        const selectSections = toNativeSelectSections(sections);
        const menuButton = new Button(sock)
            .setTitle('Zero MD Menu')
            .setBody(caption)
            .setFooter('▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱')
            .setImage(headerImage.url, headerImage)
            .select('📋 𝐌𝐄𝐍𝐔', selectSections)
            .reply('🌧️ 𝐀𝐋𝐈𝐕𝐄', prefix + 'alive')
            .reply('🏓 𝐏𝐈𝐍𝐆', prefix + 'ping');
        const built = await sendButtonVersioned(menuButton, sock, jid, m);
        console.log(`[MENU CARD] nativeFlow sent via Button builder + messageVersion=1 (buttons=3, sections=${selectSections.length}, rows=${rows.length}, id=${built?.key?.id || 'unknown'})`);
        return built;
    } catch (error) {
        console.error('[MENU CARD] Button menu failed:', error?.message || error);
        // Text fallback: every category stays reachable by typing it.
        try {
            const image = await getMenuImage();
            await sendReply(sock, jid, {
                image,
                mimetype: 'image/jpeg',
                caption: caption + '\n\n' + fallbackLines,
            }, m);
        } catch (fallbackError) {
            console.error('[MENU CARD] Image fallback failed:', fallbackError?.message || fallbackError);
            await sendReply(sock, jid, {
                text: caption + '\n\n' + fallbackLines,
            }, m);
        }
    }
    // NOTE: the voice note is sent by the menu plugin itself
    // (plugins/menu.js — smart shuffle-bag deck), not here.
}

export async function sendMenuMedia(sock, jid, m, menuText, { gif = false } = {}) {
    // Artwork and the complete command list are combined into ONE image message.
    try {
        const completeImage = await makeCompleteMenuImage(menuText);
        await sendReply(sock, jid, {
            image: completeImage,
            mimetype: 'image/jpeg',
            caption: '✨ ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
        }, m);
    } catch (error) {
        console.error('[MENU IMAGE] Complete menu image failed:', error?.message || error);
        await sendReply(sock, jid, { text: menuText }, m);
    }

    if (gif) {
        try {
            const video = await downloadBuffer(MENU_GIF_URL, MAX_VIDEO_BYTES, 1, 7000);
            await sendReply(sock, jid, {
                video,
                gifPlayback: true,
                mimetype: 'video/mp4',
                caption: '✨ ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
            }, m);
        } catch {
            console.warn('[MENU MEDIA] Optional GIF unavailable; menu image was already sent.');
        }
    }
    // NOTE: the voice note is sent by the caller (plugins/menu.js or
    // index.js call-menu path — smart shuffle-bag deck), not here.
}
