// Zero MD — Audio Sticker plugin (.saudio)
// A sticker that plays audio when tapped. Built on the library's built-in
// audio-sticker support (@dnuzi/baileys 0.2.3, src/utils/sticker-audio.js):
// sendStickerAudio (patchAudioStickerProto is called once at startup in
// index.js — it also lets the bot parse incoming audio stickers).
//
// Flow — EXACTLY as before:
//   Reply to a VIDEO + .saudio                  → sticker from the video
//                                                  frames, audio = the
//                                                  video's own track.
//   Reply to a PHOTO/STICKER + .saudio          → sticker prepared, a
//                                                  60-second session opens.
//   Reply with a voice note/audio/video + .saudio within 60s
//                                                  → audio attached to the
//                                                  prepared sticker and sent.
//   .saudio batal                               → cancel the session.
//   .saudio Pack Name                           → custom pack name.
// Limits: video ≤ 25s, audio ≤ 25s — the library trims to the limit (a
// 1:20 video becomes a ≤25s sticker, same as before); never sent over it.
// Pack EXIF: a SINGLE name — the sticker detail reads just the pack name,
// no "• author" second part. The library's own EXIF writer always adds a
// publisher (empty author falls back to the library's own default), so
// the EXIF is written
// manually here (pack name + pack id + emojis, NO publisher field) on the
// WebP the library's converters built, and sendStickerAudio is called
// WITHOUT any pack options so it leaves that EXIF untouched.
// Default pack name (verbatim, user-supplied Dec 21 ~23:59):
// '𝐙ꫀ𝘳ꪮ ꪑ𝙳 🫪🤍' — a custom pack name replaces it as the single name.
// Size: every visual is normalized to exactly 512x512 before sending.
// The library's converters square video/image inputs, but a visual that is
// already a WebP (an existing sticker, or a WebP photo) is passed through
// untouched by sendStickerAudio — a non-square WebP would reach WhatsApp
// at its own size. ffmpeg-static cannot decode animated WebP at all, so
// WebP inputs are normalized with sharp (a production dependency, already
// used by plugins/sticker.js), which preserves animation.
// Success = the sticker itself (the dispatcher sends the complete-sticker
// reaction afterwards, as for every command).
import { downloadContentFromMessage, sendStickerAudio, convertVideoToWebp, convertImageToWebp, isWebpBuffer, isAnimatedWebp, webpSize } from '@dnuzi/baileys';
import ffmpegStaticPath from 'ffmpeg-static';
import sharp from 'sharp';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const MAX_SEC = 25, MAX_AUDIO_SEC = 25, SESSION_SEC = 60, MAX_BYTES = 80 * 1024 * 1024;
const DEFAULT_PACK = '𝐙ꫀ𝘳ꪮ ꪑ𝙳 🫪🤍';
const STICKER_PACK_ID = 'com.zeromd.audiosticker';
const STICKER_EMOJIS = ['🔊'];
const sessions = globalThis.__godVoipAudioStickerSessions ||= new Map();

// Test seams (the bot never sets these): SAUDIO_PACK / SAUDIO_LIMITS /
// SAUDIO_SESSIONS let the test suite verify the exact EXIF constants and
// the live session map; normalizeVisual / addStickerExif let it verify the
// 512x512 normalization and the single-name EXIF on real builds;
// ctx.downloadMedia replaces the WhatsApp media download in tests
// (production always downloads from WhatsApp).
export const SAUDIO_PACK = { packname: DEFAULT_PACK, packId: STICKER_PACK_ID, emojis: STICKER_EMOJIS };
export const SAUDIO_LIMITS = { MAX_SEC, MAX_AUDIO_SEC, SESSION_SEC };
export const SAUDIO_SESSIONS = sessions;

// Single-name EXIF: pack name + pack id + emojis, and NO publisher key
// at all — that is what makes the sticker detail read just the one name.
// (Same EXIF chunk layout the old manual .saudio used, minus the
// publisher field.)
function exifData(pack) {
    const json = Buffer.from(JSON.stringify({
        'sticker-pack-id': STICKER_PACK_ID,
        'sticker-pack-name': String(pack || DEFAULT_PACK).slice(0, 128),
        emojis: STICKER_EMOJIS,
    }));
    const head = Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x41, 0x57, 7, 0, 0, 0, 0, 0, 0x16, 0, 0, 0]);
    const exif = Buffer.concat([head, json]);
    exif.writeUInt32LE(json.length, 14);
    return exif;
}
function addExif(webp, exif) {
    if (webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') throw new Error('Invalid WebP image.');
    const chunks = []; let pos = 12;
    while (pos + 8 <= webp.length) {
        const size = webp.readUInt32LE(pos + 4), end = pos + 8 + size + (size & 1);
        if (end > webp.length) throw new Error('Corrupt WebP chunk.');
        if (webp.toString('ascii', pos, pos + 4) !== 'EXIF') chunks.push(webp.subarray(pos, end));
        pos = end;
    }
    if (pos !== webp.length) throw new Error('Malformed WebP data.');
    const chunk = Buffer.alloc(8 + exif.length + (exif.length & 1));
    chunk.write('EXIF', 0, 4, 'ascii'); chunk.writeUInt32LE(exif.length, 4); exif.copy(chunk, 8);
    const body = Buffer.concat([webp.subarray(8, 12), ...chunks, chunk]);
    const head = Buffer.alloc(8); head.write('RIFF', 0, 4, 'ascii'); head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body]);
}
export function addStickerExif(webp, pack) {
    return addExif(webp, exifData(pack));
}

// Normalize ANY visual to exactly 512x512. Video/image inputs go through
// the library converters (already 512x512). A WebP input is normalized
// with sharp — ffmpeg-static cannot decode animated WebP, and
// sendStickerAudio would otherwise pass a non-square WebP through at its
// own size. Already-512x512 WebP inputs pass through untouched.
export async function normalizeVisual(visual, kind) {
    if (kind === 'video') return convertVideoToWebp(visual, { maxVideoSec: MAX_SEC, ffmpegPath: ffmpegStaticPath });
    if (isWebpBuffer(visual)) {
        const [w, h] = webpSize(visual);
        if (w === 512 && h === 512) return visual;
        const animated = isAnimatedWebp(visual);
        let last;
        for (const q of [80, 60, 45]) {
            last = await sharp(visual, { pages: -1 })
                .resize(512, 512, { fit: 'cover', position: 'centre' })
                .webp({ quality: q, ...(animated ? { loop: 0 } : {}) })
                .toBuffer();
            if (last.length <= 880 * 1024) return last;
        }
        return last;
    }
    return convertImageToWebp(visual, { ffmpegPath: ffmpegStaticPath });
}

// The library's audio extractor fails on a video with no audio track —
// that is not an error: fall through and open the 60s session so the
// user can supply the audio instead (same as the old manual path did).
// Note: the library's ffmpeg runner keeps only the LAST stderr line, so
// the no-audio failure surfaces as "Error opening output files: Invalid
// argument" (the full stderr ends with the stream-map failure) — that
// exact line is part of the match, not a generic catch-all.
const NO_AUDIO_TRACK = /does not contain any stream|matches no streams|Stream map.*matches no streams|Output file is empty|audio track is empty|Error opening output files: Invalid argument/i;

function sessionKey(ctx) {
    const m = ctx.m || {};
    return String(ctx.jid) + ':' + String(m.key?.participant || m.key?.participantAlt || m.key?.remoteJid || ctx.jid);
}
function clearSession(key) {
    const old = sessions.get(key);
    if (old?.timer) clearTimeout(old.timer);
    sessions.delete(key);
}
function unwrap(message) {
    let m = message || {};
    for (let i = 0; i < 8; i++) {
        const next = m.ephemeralMessage?.message || m.documentWithCaptionMessage?.message ||
            m.viewOnceMessage?.message || m.viewOnceMessageV2?.message;
        if (!next) break;
        m = next;
    }
    return m;
}
function findMedia(message) {
    const m = unwrap(message);
    const types = [['stickerMessage','sticker'],['imageMessage','image'],['videoMessage','video'],['audioMessage','audio']];
    for (const [key, kind] of types) {
        const body = m?.[key];
        if (body) return { kind, content: body, seconds: Number(body.seconds || 0), animated: Boolean(body.isAnimated || body.isLottie) };
    }
    return null;
}
function getMedia(ctx) {
    const own = findMedia(ctx.m?.message);
    if (own) return { ...own, own: true };
    const m = unwrap(ctx.m?.message);
    const info = m.extendedTextMessage?.contextInfo || m.imageMessage?.contextInfo ||
        m.videoMessage?.contextInfo || m.audioMessage?.contextInfo || m.stickerMessage?.contextInfo || null;
    if (!info?.quotedMessage) return null;
    const quoted = findMedia(info.quotedMessage);
    return quoted ? { ...quoted, own: false, stanzaId: info.stanzaId } : null;
}
async function readMedia(ctx, content, kind) {
    // Test seam only — see the comment on SAUDIO_PACK above.
    if (typeof ctx?.downloadMedia === 'function') return ctx.downloadMedia(content, kind);
    if (typeof downloadContentFromMessage !== 'function') throw new Error('Dnuz downloadContentFromMessage export is missing.');
    const stream = await downloadContentFromMessage(content, kind);
    const chunks = []; let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > MAX_BYTES) throw new Error('Media exceeds 80 MB.');
        chunks.push(Buffer.from(chunk));
    }
    const data = Buffer.concat(chunks);
    if (!data.length) throw new Error('Downloaded media is empty.');
    return data;
}
async function download(ctx, media) {
    if (media.own) return readMedia(ctx, media.content, media.kind);
    const cached = ctx.getCachedMessage?.(media.stanzaId);
    const original = cached?.message ? findMedia(cached.message) : null;
    try { return await readMedia(ctx, original?.content || media.content, original?.kind || media.kind); }
    catch (e) { throw new Error('Quoted media download failed: ' + e.message + '. Resend the media while bot is online and retry.'); }
}
async function sendVideoSticker(sock, jid, videoBuffer, pack, seconds) {
    // Visual built + single-name EXIF applied here; the audio comes from
    // the video's own track. No pack options are passed to
    // sendStickerAudio, so the library leaves our EXIF untouched.
    const webp = addStickerExif(await normalizeVisual(videoBuffer, 'video'), pack);
    return sendStickerAudio(sock, jid, {
        sticker: webp,
        audio: videoBuffer, isVideo: true,
        maxAudioSec: MAX_AUDIO_SEC, maxVideoSec: MAX_SEC, ffmpegPath: ffmpegStaticPath,
        seconds: Math.max(1, Math.min(MAX_AUDIO_SEC, Math.round(seconds || 5)))
    });
}
async function sendImageSticker(sock, jid, visual, kind, audioBuffer, audioSource, pack) {
    const webp = addStickerExif(await normalizeVisual(visual, kind), pack);
    return sendStickerAudio(sock, jid, {
        sticker: webp,
        audio: audioBuffer,
        // isVideo flows through to the library's audio converter so a video
        // supplied as the audio source is read as mp4, not as an audio file.
        ...(audioSource.isVideo ? { isVideo: true } : {}),
        ...(audioSource.mimetype ? { audioMime: audioSource.mimetype } : {}),
        maxAudioSec: MAX_AUDIO_SEC, maxVideoSec: MAX_SEC, ffmpegPath: ffmpegStaticPath,
        seconds: Math.max(1, Math.min(MAX_AUDIO_SEC, Math.round(audioSource.seconds || 5)))
    });
}
async function react(ctx, emoji) {
    // '✅' is replaced by the bundled "complete" sticker (reaction, not a message).
    if (emoji === '✅') { await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key); return; }
    try { await ctx.sock.sendMessage(ctx.jid, { react: { text: emoji, key: ctx.m.key } }); } catch {}
}

export default {
    name:'saudio',
    aliases:['audiosticker','soundsticker'],
    category:'fun',
    desc:'Create audio stickers from videos, photos and stickers',
    usage:'.saudio (video) | reply photo/sticker then reply audio/video | .saudio Pack Name | .saudio batal',
    async run(ctx) {
        const sock=ctx.sock, jid=ctx.jid, m=ctx.m, reply=ctx.reply;
        const arg=String(ctx.text || '').trim(), key=sessionKey(ctx), session=sessions.get(key);
        const command=(ctx.prefix || '.')+'saudio';
        if (/^(batal|cancel)$/i.test(arg)) {
            if (!session) return reply('ℹ️ No active Audio Sticker session.');
            clearSession(key); return reply('✅ Audio Sticker session cancelled.');
        }
        const media=getMedia(ctx);
        if (!media) return reply(
            '╭━━〔 🔊 AUDIO STICKER 〕━━╮\n\n' +
            '🎬 Video: send/reply with '+command+' to create a sticker with its audio.\n\n' +
            '🖼️ Photo/sticker: send/reply with '+command+', then reply to that media with audio/voice/video and '+command+'.\n\n' +
            '⏱️ Session: '+SESSION_SEC+' seconds\n🎵 Audio limit: '+MAX_SEC+' seconds\n' +
            '✏️ Custom pack: '+command+' Pack Name\n✖️ Cancel: '+command+' batal\n\n✦ Zero MD'
        );
        if (session && (media.kind==='audio' || media.kind==='video')) {
            await react(ctx,'⏳');
            try {
                const buffer=await download(ctx,media);
                await sendImageSticker(sock,jid,session.visual,session.kind,buffer,
                    { isVideo: media.kind==='video', mimetype: media.kind==='audio' ? media.content?.mimetype : null, seconds: media.seconds },
                    session.pack);
                clearSession(key); await react(ctx,'✅'); return;
            } catch (e) { await react(ctx,'❌'); return reply('⚠️ Audio Sticker failed: '+e.message); }
        }
        if (media.kind==='audio') return reply('🖼️ Send/reply to a photo or sticker first with '+command+', then reply to the audio with '+command+'.');
        await react(ctx,'⏳');
        try {
            const pack=(arg.split('|')[0] || DEFAULT_PACK).trim() || DEFAULT_PACK;
            const buffer=await download(ctx,media);
            if (media.kind==='video') {
                try {
                    await sendVideoSticker(sock,jid,buffer,pack,media.seconds);
                    await react(ctx,'✅'); return;
                } catch (e) {
                    if (!NO_AUDIO_TRACK.test(e.message)) throw e;
                    // Video has no audio track — open the session so the
                    // user can supply the audio (same as before).
                }
            }
            clearSession(key);
            const expiresAt=Date.now()+SESSION_SEC*1000;
            const timer=setTimeout(async()=>{
                if (sessions.get(key)?.expiresAt!==expiresAt) return;
                sessions.delete(key);
                try { await sock.sendMessage(jid,{text:'⌛ Audio Sticker session expired. Send the photo/sticker again.'},{quoted:m}); } catch {}
            },SESSION_SEC*1000);
            timer.unref?.();
            sessions.set(key,{visual:buffer,kind:media.kind,pack,timer,expiresAt});
            await react(ctx,'✅');
            return reply('╭━━〔 🔊 AUDIO STICKER SESSION 〕━━╮\n\n✅ Photo/sticker prepared.\n⏱️ Active for '+SESSION_SEC+' seconds.\n\nNow reply to the same photo/sticker with a Voice Note / audio / video and send '+command+'.\n✖️ Cancel: '+command+' batal\n\n✦ Zero MD');
        } catch (e) { await react(ctx,'❌'); return reply('⚠️ Audio Sticker failed: '+e.message); }
    },
};
