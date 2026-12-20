// Zero MD — Sticker maker and pack renamer (.sticker/.s/.take)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { downloadContentFromMessage } from '@rexxhayanasi/elaina-baileys';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const clean = (v, n = 60) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
function unwrap(message) {
  let current = message || {};
  for (let i = 0; i < 8; i++) {
    const next = current.ephemeralMessage?.message || current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message || current.documentWithCaptionMessage?.message;
    if (!next) break; current = next;
  }
  return current;
}
function quotedMedia(m) {
  const ctx = unwrap(m.message || {}).extendedTextMessage?.contextInfo ||
    unwrap(m.message || {}).imageMessage?.contextInfo || {};
  const q = unwrap(ctx.quotedMessage || {});
  for (const type of ['imageMessage','videoMessage','stickerMessage']) if (q[type]) return { type, content: q[type] };
  return null;
}
async function mediaBuffer(content, kind) {
  const stream = await downloadContentFromMessage(content, kind);
  const chunks = []; let total = 0;
  for await (const chunk of stream) { const b = Buffer.from(chunk); total += b.length; if (total > 35 * 1024 * 1024) throw new Error('Media exceeds 35 MB.'); chunks.push(b); }
  if (!total) throw new Error('Media download was empty.');
  return Buffer.concat(chunks, total);
}
async function animatedWebp(buffer) {
  const ffmpeg = (await import('ffmpeg-static')).default;
  if (!ffmpeg) throw new Error('FFmpeg is unavailable.');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'godvoip-sticker-'));
  const input = path.join(dir, 'input.mp4'), output = path.join(dir, 'sticker.webp');
  try {
    await fs.promises.writeFile(input, buffer);
    await new Promise((resolve, reject) => {
      const p = spawn(ffmpeg, ['-y','-v','error','-i',input,'-t','8','-vf',"fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",'-loop','0','-an','-vcodec','libwebp','-lossless','0','-q:v','70',output].filter(Boolean), { stdio:['ignore','ignore','pipe'] });
      let err=''; p.stderr.on('data',d=>{err+=d.toString();if(err.length>2000)err=err.slice(-2000);});
      p.on('error',reject); p.on('close',code=>code===0?resolve():reject(new Error('FFmpeg: '+err.slice(-300))));
    });
    return await fs.promises.readFile(output);
  } finally { await fs.promises.rm(dir,{recursive:true,force:true}).catch(()=>{}); }
}
async function makeSticker(buffer, type) {
  if (type === 'videoMessage') return animatedWebp(buffer);
  return sharp(buffer).rotate().resize(512,512,{fit:'contain',background:{r:0,g:0,b:0,alpha:0}}).webp({quality:82, effort:5}).toBuffer();
}
export default {
  name: 'sticker',
  aliases: ['s','stickergif','take','rename','stake'],
  desc: 'Create a sticker from replied image/video or rename a sticker pack',
  category: 'tools',
  ownerOnly: false,
  async run(c) {
    const command = String(c.m?.message?.conversation || c.m?.message?.extendedTextMessage?.text || '').trim().slice(c.prefix.length).split(/\s+/)[0]?.toLowerCase();
    const media = quotedMedia(c.m);
    if (!media) return c.reply('🖼️ Reply to an image/video/sticker and send .sticker\nCustom pack: .take <pack name>');
    const packName = command === 'take' || command === 'rename' || command === 'stake'
      ? clean(c.text || c.args?.join(' '), 60) : 'Zero MD';
    if ((command === 'take' || command === 'rename' || command === 'stake') && !packName) return c.reply('Usage: .take <pack name>');
    try {
      await c.sock.sendMessage(c.jid,{react:{text:'⏳',key:c.m.key}});
      const kind = media.type === 'videoMessage' ? 'video' : media.type === 'stickerMessage' ? 'sticker' : 'image';
      const buffer = await mediaBuffer(media.content, kind);
      const sticker = await makeSticker(buffer, media.type, packName);
      await c.sock.sendMessage(c.jid,{sticker, mimetype:'image/webp', isAnimated: media.type === 'videoMessage'}, {quoted:c.m});
      await sendCompleteReaction(c.sock, c.jid, c.m.key);
    } catch(e) { await c.reply('❌ Sticker failed: '+clean(e?.message || 'Unknown error',180)); }
  }
};
