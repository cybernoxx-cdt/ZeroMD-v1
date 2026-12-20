// =================================================
// 🖼️ FULL PROFILE PICTURE (No Crop, Dominant Background)
// =================================================
import sharp from 'sharp';
import * as B from '@rexxhayanasi/elaina-baileys';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const downloadContentFromMessage =
    B.downloadContentFromMessage ||
    B.default?.downloadContentFromMessage ||
    B.default?.default?.downloadContentFromMessage;

const BOT_NAME = '𝗚𝖮𝖣 𝗩𝖮𝖨𝖯 𝗠𝖣';


export default {
    name: 'setpp',
    aliases: ['fullpp', 'fullprofile'],
    desc: 'Set bot profile picture without cropping',
    ownerOnly: true,

    async run({ sock, m, jid, prefix, isOwner }) {
        try {
            // Owner-only check is also enforced by the central command handler
            // (strict: only the owner number is owner — fromMe is not owner).
            if (!isOwner) {
                return await sock.sendMessage(jid, {
                    text: '🔒 This command is for the owner only.',
                }, { quoted: m });
            }

            if (typeof downloadContentFromMessage !== 'function') {
                throw new Error('Baileys media download function is unavailable.');
            }

            const quoted = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            // Quoted image, or an image sent directly with the command as caption.
            const imageMessage = quoted?.imageMessage || m.message?.imageMessage;
            if (!imageMessage) {
                return await sock.sendMessage(jid, {
                    text: '❌ *Reply to an image!*\n\n> Reply to an image with ' + prefix + 'setpp',
                }, { quoted: m });
            }

            await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } });

            const stream = await downloadContentFromMessage(imageMessage, 'image');
            const chunks = [];
            for await (const chunk of stream) chunks.push(chunk);
            const buffer = Buffer.concat(chunks);
            if (!buffer.length) throw new Error('The replied image could not be downloaded.');

            const meta = await sharp(buffer).metadata();

            // Full image on a canvas, never cropped: blurred cover-fill
            // background + the whole picture contained in front of it.
            const makeCanvas = async (W, H) => {
                const background = await sharp(buffer)
                    .rotate()
                    .resize(W, H, { fit: 'cover' })
                    .blur(40)
                    .jpeg({ quality: 80 })
                    .toBuffer();
                const foreground = await sharp(buffer)
                    .rotate()
                    .resize(W, H, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
                    .png()
                    .toBuffer();
                return sharp(background)
                    .composite([{ input: foreground, gravity: 'centre' }])
                    .jpeg({ quality: 88, chromaSubsampling: '4:2:0' })
                    .toBuffer();
            };

            // Prefer the phone-number JID; sock.user.id may be an @lid.
            const rawId = sock.user?.phoneNumber || sock.user?.id || sock.user?.jid;
            if (!rawId) throw new Error('Connected bot identity is unavailable.');
            const botJid = String(rawId).includes('@')
                ? String(rawId).replace(/:\d+(?=@)/, '')
                : String(rawId).replace(/\D/g, '') + '@s.whatsapp.net';

            // Latest working fullpp method (researched across Baileys forks
            // and public bot code, 2026-12-12): scale the picture to fit
            // INSIDE 720x720 keeping its original aspect ratio — no crop,
            // no padding — and send it as a single picture type="image"
            // node in a raw w:profile:picture IQ via sock.query, bypassing
            // the library's square-crop preprocessing. WhatsApp rejects
            // profile pictures with a side over ~720px ('not-acceptable',
            // verified live with 720x1280), so a 736x1225 photo becomes
            // 433x720 and displays full/tall. Preview node is not needed.
            // Fallbacks: fit inside 640x640, then a square full-image canvas.
            const fitInside = async (max) => {
                const fitted = await sharp(buffer)
                    .rotate()
                    .resize(max, max, { fit: 'inside' })
                    .jpeg({ quality: 90, chromaSubsampling: '4:2:0' })
                    .toBuffer();
                const m = await sharp(fitted).metadata();
                return { buffer: fitted, width: m.width, height: m.height };
            };
            const sendRawPicture = (img) => sock.query({
                tag: 'iq',
                attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'w:profile:picture' },
                content: [{ tag: 'picture', attrs: { type: 'image' }, content: img }],
            });

            const attempts = [
                { ...(await fitInside(720)), mode: 'full picture (original aspect, no crop)', send: sendRawPicture },
                { ...(await fitInside(640)), mode: 'full picture 640 fit (original aspect, no crop)', send: sendRawPicture },
                { buffer: await makeCanvas(720, 720), width: 720, height: 720, mode: 'full square canvas', send: (img) => sock.updateProfilePicture(botJid, img, { width: 720, height: 720 }) },
            ];

            let W, H, mode, finalBuffer, lastErr;
            for (const attempt of attempts) {
                try {
                    await attempt.send(attempt.buffer);
                    ({ width: W, height: H, mode, buffer: finalBuffer } = attempt);
                    lastErr = null;
                    break;
                } catch (err) {
                    lastErr = err;
                    console.log('[SETPP] ' + attempt.width + 'x' + attempt.height + ' rejected: ' + (err?.message || err));
                }
            }
            if (lastErr) throw lastErr;
            const sizeKB = (finalBuffer.length / 1024).toFixed(1);

            await sock.sendMessage(jid, {
                image: finalBuffer,
                caption:
                    '✅ *Profile Picture Updated!*\n\n' +
                    '📐 *Original:* ' + (meta.width || '?') + 'x' + (meta.height || '?') + '\n' +
                    '📐 *Canvas:* ' + W + 'x' + H + '\n' +
                    '📦 *File:* ' + sizeKB + ' KB\n' +
                    '🖼️ *Mode:* ' + mode + '\n\n' +
                    '> _Full image displayed without cropping_\n' +
                    '> © ' + BOT_NAME,
            }, { quoted: m });

            await sendCompleteReaction(sock, jid, m.key);
        } catch (err) {
            console.error('[SETPP] Error:', err?.message || err);
            try {
                await sock.sendMessage(jid, {
                    text: '❌ *SetPP Error*\n\n> ' + (err?.message || 'Unknown error'),
                }, { quoted: m });
            } catch {}
            try {
                await sock.sendMessage(jid, { react: { text: '❌', key: m.key } });
            } catch {}
        }
    },
};
