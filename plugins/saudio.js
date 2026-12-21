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
// Pack EXIF: 'ZeroMD' / 'Savendra Dampriya' / 'com.zeromd.audiosticker' / 🔊
// — the sticker detail reads "ZeroMD • Savendra Dampriya".
// Success = the sticker itself (the dispatcher sends the complete-sticker
// reaction afterwards, as for every command).
import { downloadContentFromMessage, sendStickerAudio } from '@dnuzi/baileys';
import ffmpegStaticPath from 'ffmpeg-static';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const MAX_SEC = 25, MAX_AUDIO_SEC = 25, SESSION_SEC = 60, MAX_BYTES = 80 * 1024 * 1024;
const DEFAULT_PACK = 'ZeroMD';
const STICKER_AUTHOR = 'Savendra Dampriya';
const STICKER_PACK_ID = 'com.zeromd.audiosticker';
const STICKER_EMOJIS = ['🔊'];
const sessions = globalThis.__godVoipAudioStickerSessions ||= new Map();

// Test seams (the bot never sets these): SAUDIO_PACK / SAUDIO_LIMITS /
// SAUDIO_SESSIONS let the test suite verify the exact EXIF constants and
// the live session map; ctx.downloadMedia replaces the WhatsApp media
// download in tests (production always downloads from WhatsApp).
export const SAUDIO_PACK = { packname: DEFAULT_PACK, author: STICKER_AUTHOR, packId: STICKER_PACK_ID, emojis: STICKER_EMOJIS };
export const SAUDIO_LIMITS = { MAX_SEC, MAX_AUDIO_SEC, SESSION_SEC };
export const SAUDIO_SESSIONS = sessions;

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
function stickerOptions(pack) {
    return {
        packname: pack || DEFAULT_PACK, author: STICKER_AUTHOR, packId: STICKER_PACK_ID, emojis: STICKER_EMOJIS,
        maxAudioSec: MAX_AUDIO_SEC, maxVideoSec: MAX_SEC, ffmpegPath: ffmpegStaticPath
    };
}
async function sendVideoSticker(sock, jid, videoBuffer, pack, seconds) {
    // No audio option: the library uses the video's own audio track.
    return sendStickerAudio(sock, jid, {
        video: videoBuffer,
        ...stickerOptions(pack),
        seconds: Math.max(1, Math.min(MAX_AUDIO_SEC, Math.round(seconds || 5)))
    });
}
async function sendImageSticker(sock, jid, visual, kind, audioBuffer, audioSource, pack) {
    return sendStickerAudio(sock, jid, {
        ...(kind === 'sticker' ? { sticker: visual } : { image: visual }),
        audio: audioBuffer,
        // isVideo flows through to the library's audio converter so a video
        // supplied as the audio source is read as mp4, not as an audio file.
        ...(audioSource.isVideo ? { isVideo: true } : {}),
        ...(audioSource.mimetype ? { audioMime: audioSource.mimetype } : {}),
        ...stickerOptions(pack),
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
            '✏️ Custom pack: '+command+' Pack Name\n👑 Author: '+STICKER_AUTHOR+' (automatic)\n✖️ Cancel: '+command+' batal\n\n✦ Zero MD'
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
