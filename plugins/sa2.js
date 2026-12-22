// Zero MD — Smart Adaptive Audio Sticker plugin (.sa2)
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import ffprobeStatic from 'ffprobe-static';
import ffmpegStaticPath from 'ffmpeg-static';
import sharp from 'sharp';
import { prepareWAMessageMedia, downloadContentFromMessage, isWebpBuffer, isAnimatedWebp, webpSize } from '@dnuzi/baileys';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const exec = promisify(execFile);
const ffprobePath = ffprobeStatic?.path || ffprobeStatic;
const MAX_SEC = 25, MAX_AUDIO_SEC = 25, SESSION_SEC = 60, MAX_BYTES = 80 * 1024 * 1024;
// Default pack name (verbatim, user-supplied Dec 21 ~23:59). The sticker
// detail reads just this one name — no publisher field is written at all.
const DEFAULT_PACK = '𝐙ꫀ𝘳ꪮ ꪑ𝙳 🫪🤍';
const sessions = globalThis.__godVoipSmartAudioStickerSessions ||= new Map();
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
async function readMedia(ctx, content, kind) {
    // Test seam only — same pattern as .saudio: ctx.downloadMedia replaces
    // the WhatsApp media download in tests (production always downloads
    // from WhatsApp).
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
async function ffmpeg(buffer, inExt, outExt, args) {
    const id = randomBytes(8).toString('hex');
    // Always use distinct input/output paths, even when converting OGG -> OGG.
    const input = path.join(os.tmpdir(), 'godvoip_sa2_' + id + '_input.' + inExt);
    const output = path.join(os.tmpdir(), 'godvoip_sa2_' + id + '_output.' + outExt);
    try {
        await fs.writeFile(input, buffer);
        // Use the bundled ffmpeg-static binary (pinned in package-lock),
        // NOT the bare 'ffmpeg' from PATH: the host's ffmpeg version is
        // uncontrolled (this VM ships ffmpeg 9.1, which removed -vsync),
        // and the runner's image ffmpeg could change under us the same way.
        await exec(ffmpegStaticPath, ['-hide_banner','-loglevel','error','-y','-i',input,...args,output], { maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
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
async function analyzeVideo(buffer) {
    const id = randomBytes(8).toString('hex');
    const input = path.join(os.tmpdir(), 'godvoip_sa2_probe_' + id + '.mp4');
    try {
        await fs.writeFile(input, buffer);
        const { stdout } = await exec(ffprobePath, [
            '-v','error','-select_streams','v:0',
            '-show_entries','stream=avg_frame_rate,r_frame_rate,width,height,duration:format=duration',
            '-of','json',input
        ], { maxBuffer: 2 * 1024 * 1024, timeout: 15000 });
        const info = JSON.parse(stdout || '{}');
        const stream = info.streams?.[0] || {};
        const rate = value => {
            const [a,b] = String(value || '0/1').split('/').map(Number);
            return b > 0 && Number.isFinite(a / b) ? a / b : 0;
        };
        return {
            fps: rate(stream.avg_frame_rate) || rate(stream.r_frame_rate),
            duration: Math.min(MAX_SEC, Number(stream.duration || info.format?.duration || MAX_SEC) || MAX_SEC),
            width: Number(stream.width || 0),
            height: Number(stream.height || 0)
        };
    } catch (error) {
        if (error.code === 'ENOENT') throw new Error('FFprobe is not installed; .sa2 needs ffprobe-static.');
        throw new Error('Video analysis failed: ' + error.message);
    } finally {
        await fs.unlink(input).catch(() => {});
    }
}
function smartSquareFilter(fps, interpolate) {
    const motion = interpolate
        ? `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1,`
        : `fps=${fps},`;
    return `[0:v]${motion}scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase:flags=lanczos,crop=${STICKER_SIZE}:${STICKER_SIZE}:(in_w-out_w)/2:(in_h-out_h)/2,setsar=1[out]`;
}
export async function videoWebp(buffer) {
    const analysis = await analyzeVideo(buffer);
    const sourceDuration = Math.max(1, Math.min(MAX_SEC, analysis.duration || MAX_SEC));

    // First try the full allowed clip. If it is too large, progressively
    // shorten the clip and re-encode it. Keep headroom for the EXIF metadata.
    const durations = [...new Set([
        sourceDuration, 20, 15, 10, 8, 6, 4, 2, 1
    ].map(value => Math.max(1, Math.min(sourceDuration, value)).toFixed(2)))].map(Number);
    const fullLengthProfiles = [
        [30,52], [20,40], [15,34], [10,22], [6,12]
    ];
    const shortenedProfiles = [
        [10,20], [6,10]
    ];
    let lastError;

    for (let index = 0; index < durations.length; index++) {
        const duration = durations[index];
        const profiles = index === 0 ? fullLengthProfiles : shortenedProfiles;
        for (const [fps, quality] of profiles) {
            // Interpolation can dramatically increase file size and CPU use.
            // Normalize to the target frame rate instead for predictable output.
            try {
                const data = await ffmpeg(buffer,'mp4','webp',[
                    '-t',String(duration),
                    '-vf',`fps=${fps},scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase:flags=lanczos,crop=${STICKER_SIZE}:${STICKER_SIZE}:(in_w-out_w)/2:(in_h-out_h)/2,setsar=1`,
                    '-an','-c:v','libwebp','-lossless','0','-compression_level','6',
                    '-q:v',String(quality),'-loop','0','-preset','picture','-fps_mode','cfr',
                    '-threads','2'
                ]);
                // Leave room for the EXIF chunk added by makeSticker().
                if (data.length <= 800 * 1024) return { data, duration };
            } catch (error) {
                lastError = error;
            }
        }
    }
    if (lastError && !lastError.message?.includes('Sticker is still')) throw lastError;
    throw new Error('The video could not be reduced below WhatsApp\'s 1 MB animated-sticker limit, even after automatic trimming to 1 second.');
}
export async function imageWebp(buffer) {
    return ffmpeg(buffer,'bin','webp',['-filter_complex',squareFilter(),'-map','[out]','-frames:v','1','-c:v','libwebp','-lossless','0','-compression_level','6','-q:v','80','-an']);
}
export async function stickerWebp(buffer, animated) {
    // WebP inputs are normalized with sharp: ffmpeg-static cannot decode
    // animated WebP at all (its WebP demuxer rejects animated files), and
    // a non-square WebP must become exactly 512x512. sharp preserves
    // animation (pages: -1 + loop 0). Already-square inputs pass through
    // untouched. Non-WebP inputs keep the ffmpeg square filter below.
    if (isWebpBuffer(buffer)) {
        const [w, h] = webpSize(buffer);
        if (w === 512 && h === 512 && buffer.length <= 880 * 1024) return buffer;
        const isAnim = animated || isAnimatedWebp(buffer);
        let last;
        for (const q of [75, 60, 45]) {
            last = await sharp(buffer, { pages: -1 })
                .resize(512, 512, { fit: 'cover', position: 'centre' })
                .webp({ quality: q, ...(isAnim ? { loop: 0 } : {}) })
                .toBuffer();
            if (last.length <= 880 * 1024) return last;
        }
        if (last.length > 1024 * 1024) throw new Error('Sticker is larger than WhatsApp upload limit after optimization.');
        return last;
    }
    const args = ['-filter_complex', squareFilter(animated ? 15 : null), '-map', '[out]'];
    if (animated) args.push('-t',String(MAX_SEC),'-fps_mode','cfr','-loop','0');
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
// Single-name EXIF: pack name + pack id + emojis, NO publisher field —
// that is what makes the sticker detail read just the one name.
export function exifData(pack) {
    const json = Buffer.from(JSON.stringify({
        'sticker-pack-id':'com.zeromd.audiosticker',
        'sticker-pack-name':String(pack || DEFAULT_PACK).slice(0,128),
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
export async function makeSticker(buffer, kind, pack, animated = false) {
    let data = buffer, duration = null;
    if (kind === 'video') {
        const encoded = await videoWebp(buffer);
        data = encoded.data;
        duration = encoded.duration;
    } else if (kind === 'image') data = await imageWebp(buffer);
    else if (kind === 'sticker') data = await stickerWebp(buffer, animated);
    const result = addExif(data,exifData(pack));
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
    if (typeof prepareWAMessageMedia !== 'function') throw new Error('Dnuz prepareWAMessageMedia export is missing.');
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

    // Dnuz's WAProto natively encodes both sound-sticker layers:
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
    name:'sa2',
    aliases:['smartaudio','saudio2'],
    category:'fun',
    desc:'Smart adaptive-FPS audio sticker creator with video analysis',
    usage:'.sa2 (video) | reply photo/sticker then reply audio/video | .sa2 Pack Name | .sa2 batal',
    async run(ctx) {
        const sock=ctx.sock, jid=ctx.jid, m=ctx.m, reply=ctx.reply;
        const arg=String(ctx.text || '').trim(), key=sessionKey(ctx), session=sessions.get(key);
        const command=(ctx.prefix || '.')+'sa2';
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
                const audio=await makeAudio(sock,buffer,media.kind==='video'?'mp4':'ogg',media.seconds);
                await sendAudioSticker(sock,jid,session.sticker,session.animated,audio);
                clearSession(key); await react(ctx,'✅'); return;
            } catch (e) { await react(ctx,'❌'); return reply('⚠️ Audio Sticker failed: '+e.message); }
        }
        if (media.kind==='audio') return reply('🖼️ Send/reply to a photo or sticker first with '+command+', then reply to the audio with '+command+'.');
        await react(ctx,'⏳');
        try {
            const pack=(arg.split('|')[0] || DEFAULT_PACK).trim() || DEFAULT_PACK;
            const buffer=await download(ctx,media);
            const stickerResult=await makeSticker(buffer,media.kind,pack,media.animated);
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
