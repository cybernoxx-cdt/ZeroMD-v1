// Batch 50 addition 3 — NEW `.changemode` (user order Dec 25 ~17:37).
//
// `.changemode` — list the personas as a rich card.
// `.changemode <mode>` — set the persona for the CURRENT chat only
// (per-chat MongoDB store, lib/chatmode.js, same pattern as
// lib/aichat.js, save verified by read-back).
//
// Modes: `girlfriend`, `romance`, `18+`, `normal` (default).
// Aliases: `hot` / `sexy` / `adult` -> `18+`; `off` / `default` ->
// `normal`. The mode changes ONLY the style of Eli's CHAT answers in
// this chat (a persona suffix on the agent's system instruction). It
// never changes download routing, intent parsing, or the per-chat
// aichat gate, and the identity stays "Zero AI" in every mode.
// Owner-only, like Eli itself.
import { sendHtmlRich } from '../lib/html-rich.js';
import { getChatMode, saveChatMode, normalizeMode, MODE_PERSONAS } from '../lib/chatmode.js';

const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';

const MODE_LIST = [
  { mode: 'girlfriend', label: '💕 Girlfriend', desc: 'A loving girlfriend — warm, affectionate, playful.' },
  { mode: 'romance', label: '🌹 Romance', desc: 'Romantic — tender, poetic, dreamy.' },
  { mode: '18+', label: '🔥 18+ Hot', desc: 'Flirty adult partner — teasing, bold, a little hot.' },
  { mode: 'normal', label: '🤖 Normal', desc: 'The default Zero AI — helpful, straight.' },
];

function modeListText(current) {
  const lines = ['💬 *CHANGEMODE — Eli persona in this chat*\n', '📌 *Current:* `' + current + '`\n'];
  for (const m of MODE_LIST) {
    lines.push((m.mode === current ? '👉 ' : '▫️ ') + '*' + m.label + '* — ' + m.desc + '\n   `' + '.changemode ' + m.mode + '`');
  }
  lines.push('', '_Type `.changemode <mode>` to switch. `.changemode off` goes back to Normal._', '', FOOTER);
  return lines.join('\n');
}

// Compact AI rich mode list (the codebase's rich path — lib/html-rich.js,
// same as the connect card). Chips copy the command to the clipboard.
function buildModeHtml(current) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const rows = MODE_LIST.map(m =>
    '<div class="row' + (m.mode === current ? ' on' : '') + '"><div><div class="name">' + esc(m.label) + (m.mode === current ? ' ✓' : '') + '</div><div class="desc">' + esc(m.desc) + '</div></div>'
    + '<div class="chip" onclick="copy(\'.changemode ' + esc(m.mode) + '\')">SET</div></div>').join('');
  return `<style>*{box-sizing:border-box;margin:0;padding:0}body{margin:0;background:transparent;font-family:-apple-system,"Segoe UI",Roboto,sans-serif;color:#fff}.wrap{width:100%;max-width:480px;margin:auto;padding:10px}.card{background:linear-gradient(180deg,#1a1033,#0d0a1a);border:1px solid #7c3aed;border-radius:18px;overflow:hidden;padding:12px}.title{display:flex;align-items:center;gap:8px;font-size:17px;font-weight:900;margin:4px 2px 2px}.dot{width:8px;height:8px;border-radius:50%;background:#ec4899;box-shadow:0 0 8px #ec4899}.sub{font-size:11px;color:#a78bfa;margin:2px 2px 10px}.row{display:flex;align-items:center;gap:8px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.10);border-radius:12px;padding:10px;margin-top:8px}.row.on{border-color:#ec4899}.name{font-size:14px;font-weight:800}.desc{font-size:11px;color:#c4b5fd;margin-top:2px}.chip{margin-left:auto;flex-shrink:0;text-align:center;padding:8px 12px;border-radius:10px;font-weight:800;font-size:13px;color:#fff;background:linear-gradient(135deg,#ec4899,#7c3aed);cursor:pointer}.hint{text-align:center;font-size:10px;color:#94a3b8;margin-top:10px}.foot{text-align:center;font-size:10px;letter-spacing:1px;color:#94a3b8;margin-top:8px}</style><body><div class="wrap"><div class="card"><div class="title"><span class="dot"></span>💬 Change Mode</div><div class="sub">Pick how Eli talks in THIS chat. Identity stays Zero AI.</div>${rows}<div class="hint">👆 Tap SET to copy the command, then send it</div><div class="foot">ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ</div></div></div><script>function copy(t){try{var ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove();}catch(e){}}</script></body>`;
}

export default {
  name: 'changemode',
  aliases: ['cmode'],
  desc: 'Change how Eli talks in this chat: girlfriend, romance, 18+ hot, or normal',
  category: 'ai',
  ownerOnly: true,
  hidden: false,
  // Confirmations are plain text: no dispatcher sticker.
  noStickerReaction: true,

  async run(c) {
    if (!c.isOwner) return;
    const arg = String(c.text || '').trim().toLowerCase();
    if (!arg) {
      const current = await getChatMode(c.jid).catch(() => 'normal');
      // Rich card first; plain text list if the rich send fails.
      if (typeof c.sock?.relayMessage === 'function') {
        try {
          await sendHtmlRich(c.sock, c.jid, c.m, buildModeHtml(current), '💬 Change Mode');
          return;
        } catch (e) {
          console.log('[CHANGEMODE] rich list failed, falling back to text:', e?.message || e);
        }
      }
      return c.reply(modeListText(current));
    }
    const mode = normalizeMode(arg);
    if (!mode) {
      return c.reply('Usage: .changemode <girlfriend | romance | 18+ | normal>\n\n_Aliases: `hot` / `sexy` -> 18+, `off` -> normal._\n\n' + FOOTER);
    }
    try {
      await saveChatMode(c.jid, mode);
    } catch (e) {
      return c.reply('❌ *Mode could not be changed*\n' + String(e?.message || 'Unknown error').slice(0, 180));
    }
    const persona = MODE_PERSONAS[mode];
    const talkLine = mode === 'normal'
      ? 'Eli is back to the normal Zero AI.'
      : 'Eli will now talk ' + (mode === '18+' ? 'like a flirty adult partner' : mode === 'girlfriend' ? 'like your loving girlfriend' : 'romantically') + ' here.';
    return c.reply('💬 *Mode set:* `' + mode + '` in this chat\n\n' + talkLine + '\n\n_Identity stays Zero AI. Type `.changemode` to see all modes, `.changemode off` to reset._\n\n' + FOOTER);
  },
};
