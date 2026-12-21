// Zero MD — SHAVIYA-XMD voice changer port
// Usage: reply to an audio/voice note with .vchange <effect>
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { downloadContentFromMessage } from '@dnuzi/baileys';

const MAX_INPUT_BYTES = 25 * 1024 * 1024;
const EFFECTS = {
  alvin: { filter: 'asetrate=44100*1.6,aresample=44100,atempo=0.625', emoji: '🐿️', label: 'Alvin / Chipmunk' },
  hulk:  { filter: 'asetrate=44100*0.65,aresample=44100,atempo=1.538,bass=g=6', emoji: '💚', label: 'Hulk / Monster' },
  robot: { filter: 'vibrato=f=7:d=0.9,aecho=0.7:0.6:30:0.4,atempo=1.0', emoji: '🤖', label: 'Robot' },
  baby:  { filter: 'asetrate=44100*1.9,aresample=44100,atempo=0.5263', emoji: '👶', label: 'Baby' },
  deep:  { filter: 'asetrate=44100*0.8,aresample=44100,atempo=1.25,bass=g=3', emoji: '🕳️', label: 'Deep Voice' },
};
const clean = (v, n=180) => String(v || '').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,n);
function unwrap(message) {
  let current=message || {};
  for(let i=0;i<8;i++) {
    const next=current.ephemeralMessage?.message || current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message || current.documentWithCaptionMessage?.message;
    if(!next) break;
    current=next;
  }
  return current;
}
function getQuotedAudio(ctx) {
  const msg=unwrap(ctx.m?.message || {});
  const info=msg.extendedTextMessage?.contextInfo || msg.audioMessage?.contextInfo || {};
  const quoted=unwrap(info.quotedMessage || {});
  for(const type of ['audioMessage','videoMessage']) {
    if(quoted[type]) return {type,content:quoted[type]};
  }
  return null;
}
async function readMedia(content, kind) {
  const stream=await downloadContentFromMessage(content,kind);
  const chunks=[]; let total=0;
  for await(const part of stream) {
    const b=Buffer.from(part); total+=b.length;
    if(total>MAX_INPUT_BYTES) throw new Error('Input exceeds 25 MB.');
    chunks.push(b);
  }
  if(!total) throw new Error('Could not download the replied media.');
  return Buffer.concat(chunks,total);
}
async function convert(buffer, filter) {
  if(!ffmpegPath) throw new Error('FFmpeg binary is unavailable on this host.');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'zero-vchange-'));
  const input=path.join(dir,'input.bin'), output=path.join(dir,'voice.ogg');
  try {
    await fs.writeFile(input,buffer);
    await new Promise((resolve,reject)=>{
      const proc=spawn(ffmpegPath,['-hide_banner','-loglevel','error','-y','-i',input,
        '-vn','-af',filter,'-ac','1','-ar','48000','-c:a','libopus','-b:a','48k',
        '-vbr','on','-application','voip','-f','ogg',output],{stdio:['ignore','ignore','pipe']});
      let err='', settled=false;
      const finish=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timer);fn(value);};
      const timer=setTimeout(()=>{proc.kill('SIGKILL');finish(reject,new Error('Audio conversion timed out.'));},90000);
      proc.stderr.on('data',d=>{err=(err+d.toString()).slice(-2500);});
      proc.once('error',e=>finish(reject,e));
      proc.once('close',code=>code===0?finish(resolve):finish(reject,new Error('FFmpeg conversion failed: '+clean(err,700))));
    });
    const result=await fs.readFile(output);
    if(result.length<100 || result.toString('ascii',0,4)!=='OggS') throw new Error('FFmpeg did not produce a valid OGG voice note.');
    return result;
  } finally { await fs.rm(dir,{recursive:true,force:true}).catch(()=>{}); }
}
export default {
  name:'vchange',
  aliases:['voicechanger','vc'],
  desc:'Change a replied voice note into different voice effects',
  category:'media',
  ownerOnly:false,
  async run(ctx) {
    const effectKey=String(ctx.text || '').trim().toLowerCase().split(/\s+/)[0];
    if(!effectKey || effectKey==='help') {
      return ctx.reply('🎙️ *Zero MD Voice Changer*\n\n'+Object.entries(EFFECTS).map(([k,v])=>'• *'+k+'* '+v.emoji+' — '+v.label).join('\n')+'\n\nReply to a voice note with *.vchange <effect>*.');
    }
    const effect=EFFECTS[effectKey];
    if(!effect) return ctx.reply('⚠️ Unknown effect. Available: '+Object.keys(EFFECTS).join(', '));
    const media=getQuotedAudio(ctx);
    if(!media) return ctx.reply('🎙️ Reply to a voice note/audio message with *.vchange '+effectKey+'*.');
    try {
      await ctx.sock.sendMessage(ctx.jid,{react:{text:'⏳',key:ctx.m.key}}).catch(()=>{});
      const buffer=await readMedia(media.content,media.type==='videoMessage'?'video':'audio');
      const voice=await convert(buffer,effect.filter);
      await ctx.sock.sendMessage(ctx.jid,{audio:voice,mimetype:'audio/ogg; codecs=opus',ptt:true},{quoted:ctx.m});
      await ctx.sock.sendMessage(ctx.jid,{react:{text:effect.emoji,key:ctx.m.key}}).catch(()=>{});
    } catch(e) {
      await ctx.sock.sendMessage(ctx.jid,{react:{text:'❌',key:ctx.m.key}}).catch(()=>{});
      return ctx.reply('❌ Voice changer failed: '+clean(e?.message || 'Unknown error'));
    }
  }
};
