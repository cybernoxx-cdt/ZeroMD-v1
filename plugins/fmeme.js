// Zero MD — Fake Meme maker (.fmeme).
// API: Tenuka (my-d-k-x-apis-web.netlify.app), NO key required.
//   GET /api/tools/fake-meme?text=<text>
//   -> the meme image itself (image/png, SpongeBob holding a sign with
//      the text on it). Verified live: 736x545 PNG, ~379 KB for "Zero MD".
// Usage: .fmeme <text> — the text is rendered on the sign.
const API_BASE = (process.env.FMEME_API_BASE || 'https://my-d-k-x-apis-web.netlify.app').replace(/\/+$/, '');
const ENDPOINT = '/api/tools/fake-meme';
const MAX_TEXT = 120;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024; // WhatsApp image limit
const BRAND_LINE = '> ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';

const clean = (v, max = 180) => String(v ?? '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

async function react(c, emoji) {
  try { await c.sock.sendMessage(c.jid, { react: { text: emoji, key: c.m.key } }); } catch {}
}

// Fetch the meme image as a Buffer. The API returns the image directly
// (not a JSON wrapper), so a non-image response means an error page.
async function fetchMeme(text) {
  const url = new URL(API_BASE.replace(/\/+$/, '') + ENDPOINT);
  url.searchParams.set('text', text);
  const response = await fetch(url, {
    headers: {
      accept: 'image/png,image/jpeg,image/*,*/*;q=0.8',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(45000)
  });
  if (!response.ok) throw new Error('Meme API HTTP ' + response.status + '.');
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (!type.startsWith('image/')) {
    throw new Error('The meme API did not return an image. Try again later.');
  }
  if (!response.body) throw new Error('The meme API returned an empty response.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const part = Buffer.from(chunk);
    total += part.length;
    if (total > MAX_IMAGE_BYTES) throw new Error('The meme image is too big to send on WhatsApp.');
    chunks.push(part);
  }
  if (!total) throw new Error('The meme API returned an empty image.');
  const buffer = Buffer.concat(chunks, total);
  const isPng = buffer.length >= 8 && buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG';
  const isJpeg = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
  if (!isPng && !isJpeg) throw new Error('The meme API did not return a valid image. Try again later.');
  return { buffer, size: total, mimetype: isPng ? 'image/png' : 'image/jpeg' };
}

export default {
  name: 'fmeme',
  aliases: ['fakememe', 'meme'],
  desc: 'Make a SpongeBob fake meme with your text',
  category: 'fun',
  ownerOnly: false,
  hidden: false,

  async run(c) {
    const text = clean(c.text, MAX_TEXT + 20);
    if (!text) {
      return c.reply('😂 *FAKE MEME*\n\nUsage: ' + c.prefix + 'fmeme <text>\n\nExample: ' + c.prefix + 'fmeme Zero MD\n\n' + BRAND_LINE);
    }
    if (text.length > MAX_TEXT) {
      return c.reply('❌ Maximum ' + MAX_TEXT + ' characters for a meme. Your text is ' + text.length + ' characters.');
    }
    try {
      await react(c, '⏳');
      const meme = await fetchMeme(text);
      const caption = '😂 *FAKE MEME*\n\n📝 *Text:* `' + clean(text, 120) + '`\n\n' + BRAND_LINE;
      await c.sock.sendMessage(c.jid, {
        image: meme.buffer,
        mimetype: meme.mimetype,
        caption
      }, { quoted: c.m });
      await react(c, '✅');
    } catch (error) {
      console.error('[FMEME]', error?.message || error);
      await c.reply('❌ *Fake Meme Failed*\n' + clean(error?.message || 'Unknown error', 220));
    }
  }
};
