import { sendCompleteReaction } from '../lib/reaction-stickers.js';
import { extractPhoneNumber } from '../lib/phone-number.js';
// Zero MD — Get another WhatsApp user's profile picture
// Native Baileys fetch ONLY (`sock.profilePictureUrl`) — no external
// API. Batch 51: numbers with spaces (`+94 76 452 0284`) now resolve
// through lib/phone-number.js; the old first-contiguous-digits regex
// never matched them, so the request fell through to Eli's song
// branch and died on ShaggyTech instead.
export default {
  name: 'getpp',
  aliases: ['profilepic', 'getprofile'],
  desc: 'Get profile picture by phone number or replied/mentioned user',
  category: 'owner',
  ownerOnly: true,
  async run({ sock, m, jid, args, text, reply, isOwner }) {
    if (!isOwner) return reply('🔒 This command is only for the bot owner.');
    const context = m.message?.extendedTextMessage?.contextInfo || {};
    const mention = context.mentionedJid?.[0];
    const quotedParticipant = context.participant;
    const raw = String(text || args?.join(' ') || '').trim();
    // Prefer the phone-number form; an @lid participant is used as-is
    // (its digits are an opaque id, not a phone number).
    const participantAlt = context.participantAlt || m.message?.extendedTextMessage?.contextInfo?.participantAlt;
    const identity = mention || participantAlt || quotedParticipant || '';
    const number = extractPhoneNumber(raw)
      || (raw.match(/[0-9]{5,15}/)?.[0])
      || (String(identity).endsWith('@lid') ? '' : String(identity).split('@')[0].split(':')[0].replace(/\D/g, ''));
    const target = number ? number + '@s.whatsapp.net'
      : (String(identity).endsWith('@lid') ? String(identity).replace(/:\d+(?=@)/, '') : '');
    if (!target || (number && (number.length < 5 || number.length > 15))) return reply('🖼️ *GET PROFILE PICTURE*\n\nUsage: .getpp 947XXXXXXXX\nOr reply to a user with .getpp');
    try {
      const url = await sock.profilePictureUrl(target, 'image');
      if (!/^https:\/\//i.test(String(url || ''))) throw new Error('No public profile picture URL.');
      const response = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'GOD-VOIP-MD/1.0' } });
      if (!response.ok) throw new Error('Profile image host HTTP ' + response.status);
      const type = (response.headers.get('content-type') || '').toLowerCase();
      if (!type.startsWith('image/')) throw new Error('Profile picture response is not an image.');
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > 12 * 1024 * 1024) throw new Error('Invalid profile image size.');
      await sock.sendMessage(jid, { image: buffer, caption: '🖼️ *PROFILE PICTURE*\n👤 ' + (number ? '+' + number : target) + '\n✦ Zero MD' }, { quoted: m });
      await sendCompleteReaction(sock, jid, m.key);
    } catch (e) {
      await reply('❌ Profile picture unavailable. User may have no picture or privacy restrictions.\n' + String(e?.message || '').slice(0, 140));
    }
  }
};
