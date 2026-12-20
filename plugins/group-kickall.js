import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const pending=new Map();
export default {
 name:'kickall', aliases:['kall'], desc:'Owner-only group cleanup with confirmation; excludes admins and bot', category:'group', ownerOnly:true,
 async run({sock,jid,m,text,reply,isOwner}) {
  if(!String(jid).endsWith('@g.us'))return reply('❌ Group chats only.');if(!isOwner)return reply('❌ Owner only.');
  const arg=String(text||'').trim().toLowerCase();
  if(arg!=='confirm'){const meta=await sock.groupMetadata(jid);const bot=(sock.user?.id||'').split(':')[0].split('@')[0];const targets=(meta.participants||[]).filter(p=>!p.admin&&!p.isAdmin&&p.id?.split(':')[0].split('@')[0]!==bot);pending.set(jid,{at:Date.now(),count:targets.length});return reply('⚠️ *Confirm group cleanup*\nThis will remove '+targets.length+' non-admin participants. Admins and the bot are excluded.\nTo proceed, send `.kickall confirm` within 60 seconds.');}
  const p=pending.get(jid);pending.delete(jid);if(!p||Date.now()-p.at>60000)return reply('Confirmation expired. Run .kickall again to review.');
  const meta=await sock.groupMetadata(jid);const bot=(sock.user?.id||'').split(':')[0].split('@')[0];const targets=(meta.participants||[]).filter(x=>!x.admin&&!x.isAdmin&&x.id?.split(':')[0].split('@')[0]!==bot).map(x=>x.id);if(!targets.length)return reply('No eligible non-admin participants found.');
  let removed=0,failed=0;for(let i=0;i<targets.length;i+=3){const batch=targets.slice(i,i+3);try{await sock.groupParticipantsUpdate(jid,batch,'remove');removed+=batch.length;}catch{for(const id of batch){try{await sock.groupParticipantsUpdate(jid,[id],'remove');removed++;}catch{failed++;}}}}
  if (failed > 0) return reply('🛡️ *Group cleanup finished*\nRemoved: '+removed+'\nFailed: '+failed+'\nAdmins were not targeted.');
  await sendCompleteReaction(sock, jid, m.key);
  return;
 }
};