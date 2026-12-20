import { sendCompleteReaction } from '../lib/reaction-stickers.js';
export default {
  name: 'gemini',
  aliases: ['gemi'],
  desc: 'Ask Gemini AI a question',
  category: 'ai',
  ownerOnly: false,
  async run({ text, reply, sock, jid, m }) {
    const prompt = String(text || '').trim();
    if (!prompt) return reply('Usage: .gemini <your question>');
    if (prompt.length > 4000) return reply('Question is too long (maximum 4000 characters).');
    const token = process.env.WHITE_SHADOW_API_TOKEN;
    if (!token) return reply('⚠️ Add WHITE_SHADOW_API_TOKEN to GitHub Actions Secrets and restart the bot.');
    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      const url = 'https://whiteshadow-x-api.onrender.com/api/ai/gemini?q=' +
        encodeURIComponent(prompt) + '&apitoken=' + encodeURIComponent(token);
      const response = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(60000)
      });
      if (!response.ok) throw new Error('Gemini API HTTP ' + response.status);
      const data = await response.json();
      const answer = data?.success === true ? data?.result?.response : null;
      if (typeof answer !== 'string' || !answer.trim()) throw new Error('Gemini API returned an empty response.');
      const clean = answer.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, ' ')
        .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      const chunks = clean.match(/[\s\S]{1,3500}/g) || [];
      for (const chunk of chunks) await reply(chunk);
      await sendCompleteReaction(sock, jid, m.key);
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ Gemini request failed: ' + String(error?.message || 'Unknown error').slice(0, 180));
    }
  }
};
