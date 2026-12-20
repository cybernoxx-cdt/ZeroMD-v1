// Zero MD — Audio Sticker plugin (.saudio)
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as B from '@rexxhayanasi/elaina-baileys';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const exec = promisify(execFile);
const get = n => B[n] ?? B.default?.[n] ?? B.default?.default?.[n];
const prepareWAMessageMedia = get('prepareWAMessageMedia');
const downloadContentFromMessage = get('downloadContentFromMessage');
const MAX_SEC = 25, MAX_AUDIO_SEC = 25, SESSION_SEC = 60, MAX_BYTES = 80 * 1024 * 1024;
const DEFAULT_PACK = 'SHAVIYA XMD';
const STICKER_AUTHOR = '𝑺𝒉𝒂𝒗𝒊𝒚𝒂 𝑿𝑴𝑫 🥷';
const sessions = globalThis.__godVoipAudioStickerSessions ||= new Map();
// Every input is center-cropped to a true 512x512 square sticker.
// No blur, no transparent padding, and no aspect-ratio preservation:
// fill the square edge-to-edge, cropping excess from the long dimension.
const STICKER_SIZE = 512;
function squareFilter(fps = null) {
    const rate = fps ? `fps=${fps},` : '';
    return `[0:v]${rate}scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase:flags=lanczos,crop=${STICKER_SIZE}:${STICKER_SIZE}:(in_w-out_w)/2:(in_h-out_h)/2,setsar=1[out]`;
}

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
async function readMedia(content, kind) {
    if (typeof downloadContentFromMessage !== 'function') throw new Error('Elaina downloadContentFromMessage export is missing.');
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
    if (media.own) return readMedia(media.content, media.kind);
    const cached = ctx.getCachedMessage?.(media.stanzaId);
    const original = cached?.message ? findMedia(cached.message) : null;
    try { return await readMedia(original?.content || media.content, original?.kind || media.kind); }
    catch (e) { throw new Error('Quoted media download failed: ' + e.message + '. Resend the media while bot is online and retry.'); }
}
async function ffmpeg(buffer, inExt, outExt, args) {
    const id = randomBytes(8).toString('hex');
    // Always use distinct input/output paths, even when converting OGG -> OGG.
    const input = path.join(os.tmpdir(), 'godvoip_saudio_' + id + '_input.' + inExt);
    const output = path.join(os.tmpdir(), 'godvoip_saudio_' + id + '_output.' + outExt);
    try {
        await fs.writeFile(input, buffer);
        await exec('ffmpeg', ['-hide_banner','-loglevel','error','-y','-i',input,...args,output], { maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
        const data = await fs.readFile(output);
        if (!data.length) throw new Error('FFmpeg output is empty.');
        return data;
    } catch (e) {
        if (e.code === 'ENOENT') throw new Error('FFmpeg is not installed or not available in PATH.');
        throw new Error('FFmpeg: ' + e.message);
    } finally {
        await fs.unlink(input).catch(() => {});
        await fs.unlink(output).catch(() => {});
    }
}
async function videoWebp(buffer) {
    // Keep the original 512px canvas, but progressively shorten long clips
    // until the animated WebP fits WhatsApp's 1 MiB sticker upload ceiling.
    const attempts = [
        [MAX_SEC, 10, 60],
        [20, 10, 55],
        [15, 9, 50],
        [12, 9, 46],
        [10, 8, 42],
        [8, 8, 38],
        [6, 7, 34],
        [5, 7, 30],
        [4, 6, 26],
        [3, 5, 22],
        [2, 5, 18],
        [1, 4, 15],
    ];
    const seen = new Set();
    let data;
    for (const [seconds, fps, quality] of attempts) {
        const duration = Math.min(MAX_SEC, seconds);
        if (duration <= 0 || seen.has(duration)) continue;
        seen.add(duration);
        data = await ffmpeg(buffer,'mp4','webp',['-t',String(duration),'-filter_complex',squareFilter(fps),'-map','[out]',
            '-c:v','libwebp','-lossless','0','-compression_level','6','-q:v',String(quality),
            '-loop','0','-preset','picture','-an','-vsync','0']);
        // Leave room for the WhatsApp sticker EXIF pack metadata added later.
        if (data.length <= 940 * 1024) return { data, duration };
    }
    throw new Error('Video is too large for a WhatsApp animated sticker. Automatic trimming was applied down to 1 second; try a simpler clip.');
}
async function imageWebp(buffer) {
    return ffmpeg(buffer,'bin','webp',['-filter_complex',squareFilter(),'-map','[out]','-frames:v','1','-c:v','libwebp','-lossless','0','-compression_level','6','-q:v','80','-an']);
}
async function stickerWebp(buffer, animated) {
    const args = ['-filter_complex', squareFilter(animated ? 15 : null), '-map', '[out]'];
    if (animated) args.push('-t',String(MAX_SEC),'-vsync','0','-loop','0');
    else args.push('-frames:v','1');
    args.push('-c:v','libwebp','-lossless','0','-compression_level','6','-q:v','75','-an');
    let data;
    for (const q of [75,60,45,30]) {
        const tuned = [...args];
        const qi = tuned.indexOf('-q:v');
        if (qi >= 0) tuned[qi+1] = String(q);
        data = await ffmpeg(buffer,'webp','webp',tuned);
        if (data.length <= 880 * 1024) break;
    }
    if (data.length > 1024 * 1024) throw new Error('Sticker is larger than WhatsApp upload limit after optimization.');
    return data;
}
function exifData(pack, author) {
    const json = Buffer.from(JSON.stringify({
        'sticker-pack-id':'com.godvoipmd.audiosticker',
        'sticker-pack-name':String(pack || 'Zero MD').slice(0,128),
        'sticker-pack-publisher':String(author || 'Zero MD').slice(0,128),
        emojis:['🔊'],
    }));
    const head = Buffer.from([0x49,0x49,0x2a,0,8,0,0,0,1,0,0x41,0x57,7,0,0,0,0,0,0x16,0,0,0]);
    const exif = Buffer.concat([head,json]);
    exif.writeUInt32LE(json.length,14);
    return exif;
}
function addExif(webp, exif) {
    if (webp.toString('ascii',0,4) !== 'RIFF' || webp.toString('ascii',8,12) !== 'WEBP') throw new Error('Invalid WebP image.');
    const chunks = []; let pos = 12;
    while (pos + 8 <= webp.length) {
        const size = webp.readUInt32LE(pos+4), end = pos+8+size+(size&1);
        if (end > webp.length) throw new Error('Corrupt WebP chunk.');
        if (webp.toString('ascii',pos,pos+4) !== 'EXIF') chunks.push(webp.subarray(pos,end));
        pos = end;
    }
    if (pos !== webp.length) throw new Error('Malformed WebP data.');
    const chunk = Buffer.alloc(8+exif.length+(exif.length&1));
    chunk.write('EXIF',0,4,'ascii'); chunk.writeUInt32LE(exif.length,4); exif.copy(chunk,8);
    const body = Buffer.concat([webp.subarray(8,12),...chunks,chunk]);
    const head = Buffer.alloc(8); head.write('RIFF',0,4,'ascii'); head.writeUInt32LE(body.length,4);
    return Buffer.concat([head,body]);
}
async function makeSticker(buffer, kind, pack, author, animated = false) {
    let data = buffer, duration = null;
    if (kind === 'video') {
        const encoded = await videoWebp(buffer);
        data = encoded.data;
        duration = encoded.duration;
    } else if (kind === 'image') data = await imageWebp(buffer);
    else if (kind === 'sticker') data = await stickerWebp(buffer, animated);
    const result = addExif(data,exifData(pack,author));
    if (kind === 'video' && result.length > 1024 * 1024) {
        throw new Error('Final animated sticker exceeds WhatsApp 1 MB upload limit after metadata.');
    }
    return { data: result, duration };
}
async function makeAudio(sock, buffer, ext, seconds, maxDuration = MAX_AUDIO_SEC) {
    const duration = Math.max(1, Math.min(MAX_AUDIO_SEC, Number(maxDuration) || MAX_AUDIO_SEC));
    const data = await ffmpeg(buffer,ext,'ogg',['-vn','-map','0:a:0','-t',String(duration),
        '-af','aresample=48000:async=1:first_pts=0','-c:a','libopus','-b:a','48k','-vbr','on',
        '-compression_level','10','-ac','1','-ar','48000','-application','audio','-avoid_negative_ts','make_zero','-f','ogg']);
    if (data.length < 200) throw new Error('Audio is empty or too short.');
    if (typeof prepareWAMessageMedia !== 'function') throw new Error('Elaina prepareWAMessageMedia export is missing.');
    const prepared = await prepareWAMessageMedia({audio:data,mimetype:'audio/ogg; codecs=opus',ptt:true},{upload:sock.waUploadToServer});
    const audio = prepared?.audioMessage;
    if (!audio) throw new Error('Baileys could not prepare audio upload.');
    audio.seconds = Math.max(1,Math.min(duration,Math.round(seconds || duration || 5)));
    audio.ptt = true; audio.mimetype = 'audio/ogg; codecs=opus';
    if (!audio.waveform?.length) audio.waveform = Buffer.from(Array.from({length:64},(_,i)=>18+data[(i*19+7)%data.length]%76));
    return audio;
}
async function sendAudioSticker(sock,jid,sticker,animated,audio) {
    const prepared = await prepareWAMessageMedia(
        { sticker, isAnimated: Boolean(animated) },
        { upload: sock.waUploadToServer }
    );
    if (!prepared?.stickerMessage) throw new Error('Baileys could not prepare sticker upload.');
    prepared.stickerMessage.isAnimated = Boolean(animated);
    prepared.stickerMessage.audioMessage = audio;

    // Elaina's WAProto natively encodes both sound-sticker layers:
    // StickerMessage.audioMessage (field 26) inside the top-level
    // audioStickerMessage FutureProofMessage wrapper (field 134).
    // No proto monkey-patching (the old @dnuzi workaround) is needed.
    await sock.relayMessage(jid, {
        audioStickerMessage: { message: prepared },
        messageContextInfo: { messageSecret: randomBytes(32) }
    }, {});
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
                const audio=await makeAudio(sock,buffer,media.kind==='video'?'mp4':'ogg',media.seconds);
                await sendAudioSticker(sock,jid,session.sticker,session.animated,audio);
                clearSession(key); await react(ctx,'✅'); return;
            } catch (e) { await react(ctx,'❌'); return reply('⚠️ Audio Sticker failed: '+e.message); }
        }
        if (media.kind==='audio') return reply('🖼️ Send/reply to a photo or sticker first with '+command+', then reply to the audio with '+command+'.');
        await react(ctx,'⏳');
        try {
            const pack=(arg.split('|')[0] || DEFAULT_PACK).trim() || DEFAULT_PACK;
            // Keep the requested creator credit on every generated audio sticker.
            const author=STICKER_AUTHOR;
            const buffer=await download(ctx,media);
            const stickerResult=await makeSticker(buffer,media.kind,pack,author,media.animated);
            const sticker=stickerResult.data;
            const stickerDuration=stickerResult.duration;
            const animated=media.kind==='video' || (media.kind==='sticker' && media.animated);
            if (media.kind==='video') {
                try {
                    const audio=await makeAudio(sock,buffer,'mp4',media.seconds,stickerDuration || MAX_AUDIO_SEC);
                    await sendAudioSticker(sock,jid,sticker,true,audio);
                    await react(ctx,'✅'); return;
                } catch (e) {
                    if (!/does not contain any stream|matches no streams|Stream map.*matches no streams|Output file is empty/i.test(e.message)) throw e;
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
            sessions.set(key,{sticker,animated,timer,expiresAt});
            await react(ctx,'✅');
            return reply('╭━━〔 🔊 AUDIO STICKER SESSION 〕━━╮\n\n✅ Photo/sticker prepared.\n⏱️ Active for '+SESSION_SEC+' seconds.\n\nNow reply to the same photo/sticker with a Voice Note / audio / video and send '+command+'.\n✖️ Cancel: '+command+' batal\n\n✦ Zero MD');
        } catch (e) { await react(ctx,'❌'); return reply('⚠️ Audio Sticker failed: '+e.message); }
    },
};
