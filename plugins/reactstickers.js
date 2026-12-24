// Zero MD — Custom reaction stickers (.addreact / .reactlist / .delreact)
// Batch 33.
//
// The owner replies to a sticker with .addreact and the bot adds it to
// the response-reaction pool (max 5, MongoDB `settings` collection,
// bot-wide key `customReactionStickers`). The dispatcher then picks
// randomly from [custom stickers..., complete] — so a custom sticker
// reacts sometimes and the complete sticker sometimes. An empty pool
// sends ONLY the complete sticker (batch 17 behaviour preserved).
//
// Sending uses the library's own sticker-react feature (@dnuzi/baileys
// 0.2.3, src/utils/sticker-react.js): the packed sticker reference
// (mediaKey/directPath/...) is relayed as a messageAssociation type-11
// reaction — no re-upload. What is stored is that packed reference, not
// WebP bytes (~300 bytes per entry). At add time the sticker IS
// downloaded once, to prove it is a real fetchable WebP; only the
// packed reference is stored. Static, animated and Lottie stickers are
// all accepted — the library keeps isAnimated/isLottie in the pack, and
// the bundled system already sends Lottie stickers as reactions.
// View Once stickers are refused (their media reference goes stale).
import { packStickerReact, downloadContentFromMessage } from '@dnuzi/baileys';
import {
    MAX_CUSTOM_REACT_STICKERS,
    MAX_STICKER_BYTES,
    addCustomReactSticker,
    removeCustomReactSticker,
    clearCustomReactStickers,
    getCustomReactStickers,
    packStickerNode,
    validateStickerWebp,
} from '../lib/custom-react-stickers.js';
import { FOOTER } from '../lib/call-menus.js';

function unwrap(message) {
    let current = message || {};
    for (let i = 0; i < 8; i++) {
        const next = current.ephemeralMessage?.message ||
            current.documentWithCaptionMessage?.message ||
            current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message;
        if (!next) break;
        current = next;
    }
    return current;
}

function containsViewOnce(message, depth = 0) {
    if (!message || typeof message !== 'object' || depth > 8) return false;
    if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return true;
    return Object.values(message).some((v) => v && typeof v === 'object' && containsViewOnce(v, depth + 1));
}

// The stickerMessage node the command replies to (or null). Same quoted
// lookup the media plugins use: contextInfo on the outer message.
function getQuotedSticker(ctx) {
    const outer = unwrap(ctx.m?.message);
    const info = outer.extendedTextMessage?.contextInfo ||
        outer.imageMessage?.contextInfo ||
        outer.videoMessage?.contextInfo ||
        outer.audioMessage?.contextInfo ||
        outer.stickerMessage?.contextInfo || null;
    if (!info?.quotedMessage) return null;
    const quoted = unwrap(info.quotedMessage);
    return quoted?.stickerMessage || null;
}

async function downloadSticker(ctx, node) {
    // Test seam (same shape as .saudio): ctx.downloadMedia replaces the
    // WhatsApp media download in tests.
    if (typeof ctx?.downloadMedia === 'function') return ctx.downloadMedia(node, 'sticker');
    const stream = await downloadContentFromMessage(node, 'sticker');
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > MAX_STICKER_BYTES) throw new Error('Sticker exceeds 1 MB.');
        chunks.push(Buffer.from(chunk));
    }
    const data = Buffer.concat(chunks);
    if (!data.length) throw new Error('Downloaded sticker is empty.');
    return data;
}

function fmtDate(ts) {
    try { return new Date(ts).toISOString().slice(0, 16).replace('T', ' '); } catch { return ''; }
}

function fmtSize(n) {
    if (typeof n !== 'number' || !n) return '';
    return n >= 1024 ? ` — \`${(n / 1024).toFixed(1)} KB\`` : ` — \`${n} B\``;
}

function formatList(list) {
    if (!list.length) {
        return '*Custom reaction stickers (0/5)*\n\n_No custom stickers yet — reply to a sticker with `.addreact` to add one (max 5)._';
    }
    const lines = list.map((e, i) => {
        const kind = e.isLottie ? 'Lottie' : (e.isAnimated ? 'Animated' : 'Static');
        return `*Slot ${i + 1}:* \`${fmtDate(e.addedAt)}\` — ${kind}${fmtSize(e.fileLength)}`;
    });
    return `*Custom reaction stickers (${list.length}/5)*\n\n${lines.join('\n')}`;
}

function card(body) {
    return `╭━━━〔 🎭 REACT STICKERS 〕━━━╮\n\n${body}\n\n${FOOTER}`;
}

const addreact = {
    name: 'addreact',
    aliases: ['addrcs'],
    ownerOnly: true,
    desc: 'Reply to a sticker to add it to the bot reaction pool (max 5)',
    category: 'fun',
    async run(ctx) {
        const list = getCustomReactStickers();
        const usage = `*Usage:* reply to a sticker with \`.addreact\`\n\n_Only stickers go in the pool — photos, videos and text can't join._\n\n${formatList(list)}`;
        if (containsViewOnce(ctx.m?.message)) {
            return ctx.reply(card('🔒 *View Once stickers can\'t be saved* — send the sticker again as a normal sticker.'));
        }
        const node = getQuotedSticker(ctx);
        if (!node) return ctx.reply(card(usage));
        const packed = packStickerNode(node);
        if (!packed) {
            return ctx.reply(card('❌ *That sticker can\'t be saved* — it has no WhatsApp media reference. Send it again as a normal sticker.'));
        }
        if (list.some((e) => e.packed.mediaKey === packed.mediaKey)) {
            const slot = list.findIndex((e) => e.packed.mediaKey === packed.mediaKey) + 1;
            return ctx.reply(card(`ℹ️ *Already in the pool — slot ${slot}*\n\n${formatList(list)}`));
        }
        if (list.length >= MAX_CUSTOM_REACT_STICKERS) {
            return ctx.reply(card(`❌ *Pool is full (5/5)* — remove one with \`.delreact <n>\` first.\n\n${formatList(list)}`));
        }
        let buf;
        try {
            buf = await downloadSticker(ctx, node);
        } catch (e) {
            return ctx.reply(card(`❌ *Couldn't download that sticker* — ${e?.message || e}\n\nSend it again and retry.`));
        }
        if (!validateStickerWebp(buf)) {
            return ctx.reply(card('❌ *That file is not a valid sticker* — it must be a WebP under 1 MB.'));
        }
        const res = await addCustomReactSticker(packed, {
            isAnimated: Boolean(node.isAnimated),
            isLottie: Boolean(node.isLottie),
            fileLength: Number(node.fileLength || buf.length),
        });
        if (!res.ok) {
            // addCustomReactSticker re-checks duplicate/full under the same
            // rules — surface its verdict honestly, never save on the sly.
            if (res.reason === 'duplicate') return ctx.reply(card(`ℹ️ *Already in the pool — slot ${res.slot}*\n\n${formatList(res.list)}`));
            if (res.reason === 'full') return ctx.reply(card(`❌ *Pool is full (5/5)* — remove one with \`.delreact <n>\` first.\n\n${formatList(res.list)}`));
            return ctx.reply(card(`❌ *Couldn't add that sticker* — ${res.reason || 'unknown error'}.`));
        }
        let body = `✅ *Sticker added — slot ${res.slot}*\n\n_The dispatcher may now react with it (random pick from the pool + complete)._\n\n${formatList(res.list)}`;
        if (res.verified === false) {
            body += '\n\n⚠️ *MongoDB save failed* — this sticker works for this run but may disappear after a restart.';
        }
        return ctx.reply(card(body));
    },
};

const reactlist = {
    name: 'reactlist',
    aliases: ['listrcs'],
    ownerOnly: true,
    desc: 'Show the custom reaction sticker pool (max 5)',
    category: 'fun',
    async run(ctx) {
        return ctx.reply(card(formatList(getCustomReactStickers())));
    },
};

const delreact = {
    name: 'delreact',
    aliases: ['delrcs'],
    ownerOnly: true,
    desc: 'Remove a custom reaction sticker by slot number (.delreact <n>|all)',
    category: 'fun',
    async run(ctx) {
        const list = getCustomReactStickers();
        const arg = String(ctx.args?.[0] || '').toLowerCase();
        const usage = `*Usage:* \`.delreact <n>\` or \`.delreact all\`\n\n${formatList(list)}`;
        if (!arg) return ctx.reply(card(usage));
        if (arg === 'all') {
            const res = await clearCustomReactStickers();
            let body = `✅ *Cleared all custom reaction stickers*\n\n_The dispatcher now reacts with the complete sticker only._`;
            if (res.verified === false) body += '\n\n⚠️ *MongoDB save failed* — the pool may come back after a restart.';
            return ctx.reply(card(body));
        }
        const n = Number.parseInt(arg, 10);
        if (!Number.isInteger(n) || n < 1 || n > list.length) {
            return ctx.reply(card(`❌ *Invalid slot* — pick 1–${Math.max(list.length, 1)}.\n\n${usage}`));
        }
        const res = await removeCustomReactSticker(n);
        if (!res.ok) return ctx.reply(card(`❌ *Invalid slot* — pick 1–${Math.max(res.list.length, 1)}.\n\n${formatList(res.list)}`));
        let body = `✅ *Removed slot ${n}*\n\n${formatList(res.list)}`;
        if (res.verified === false) body += '\n\n⚠️ *MongoDB save failed* — the sticker may come back after a restart.';
        return ctx.reply(card(body));
    },
};

export default [addreact, reactlist, delreact];
