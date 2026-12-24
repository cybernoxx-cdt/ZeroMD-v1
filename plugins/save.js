// Zero MD — save a viewed WhatsApp status to the connected account inbox
import { downloadContentFromMessage } from '@dnuzi/baileys';
function unwrap(message) {
  let current = message || {};
  for (let i = 0; i < 8; i++) {
    const next = current.ephemeralMessage?.message || current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message || current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}
function contextOf(message) {
  const m = unwrap(message);
  return m.extendedTextMessage?.contextInfo || m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo || m.audioMessage?.contextInfo || m.documentMessage?.contextInfo || {};
}
function mediaOf(message) {
  const m = unwrap(message);
  for (const type of ['video', 'image', 'audio', 'document']) {
    if (m[type + 'Message']) return { type, node: m[type + 'Message'] };
  }
  return null;
}
async function toBuffer(node, type) {
  if (!node?.url && !node?.directPath) throw new Error('Status media download path not found.');
  const stream = await downloadContentFromMessage(node, type);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 150 * 1024 * 1024) throw new Error('The status exceeds the 150 MB limit.');
    chunks.push(Buffer.from(chunk));
  }
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new Error('Status media is empty.');
  return buffer;
}
function ownInbox(sock) {
  for (const value of [sock.user?.phoneNumber, sock.user?.id, sock.user?.jid].filter(Boolean)) {
    const digits = String(value).split('@')[0].split(':')[0].replace(/\D/g, '');
    if (digits.length >= 7) return digits + '@s.whatsapp.net';
  }
  return '';
}
export default {
  name: 'save',
  aliases: ['savestatus'],
  desc: 'Save a replied-to WhatsApp status to the bot inbox',
  category: 'media',
  ownerOnly: true,
  async run(ctx) {
    const context = contextOf(ctx.m?.message);
    const id = context.stanzaId;
    const status = id ? ctx.getCachedStatus?.(id) : null;
    let found = status ? mediaOf(status.message) : mediaOf(context.quotedMessage);
    if (!found && id) {
      const cached = ctx.getCachedMessage?.(id);
      if (cached) found = mediaOf(cached.message);
    }
    if (!found) return ctx.reply('Reply to a status video/photo and send *.save*. The bot must have viewed the status.');
    const inbox = ownInbox(ctx.sock);
    if (!inbox) return ctx.reply('❌ Could not identify the bot connected number.');
    try {
      const buffer = await toBuffer(found.node, found.type);
      const mime = found.node.mimetype || (found.type === 'video' ? 'video/mp4' : found.type === 'image' ? 'image/jpeg' : 'application/octet-stream');
      const caption = '⬇️ *SAVED WHATSAPP STATUS*\n✦ *Zero MD*';
      let payload;
      if (found.type === 'video') payload = { video: buffer, mimetype: mime, caption };
      else if (found.type === 'image') payload = { image: buffer, mimetype: mime, caption };
      else if (found.type === 'audio') payload = { audio: buffer, mimetype: mime, ptt: false };
      else payload = { document: buffer, mimetype: mime, fileName: found.node.fileName || 'status-file', caption };
      await ctx.sock.sendMessage(inbox, payload);
      await ctx.reply('✅ Status saved to the bot connected number inbox.');
    } catch (error) {
      await ctx.reply('❌ .save error: ' + String(error?.message || error).slice(0, 200));
    }
  }
};
