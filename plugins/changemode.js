// Batch 50 addition 3 — NEW `.changemode` (user order Dec 25 ~17:37),
// reworked batch 51 (user order Dec 25 ~19:47).
//
// `.changemode` — list the personas as a native BUTTON select list
// (tap a row to pick — the row id IS the command text, so a tap
// arrives as `.changemode <mode>` and sets it, same pattern as the
// `.menu` native menu). Plain text list if the Button send fails.
// `.changemode <mode>` — set the persona for the CURRENT chat only
// (per-chat MongoDB store, lib/chatmode.js, same pattern as
// lib/aichat.js, save verified by read-back).
//
// Modes: `girlfriend`, `romance`, `18+`, `educational`, `teacher`,
// `normal` (default). Aliases: `hot` / `sexy` / `adult` -> `18+`;
// `edu` -> `educational`, `tutor` -> `teacher`; `off` / `default` ->
// `normal`. The mode changes ONLY the style of Eli's CHAT answers in
// this chat (a persona suffix on the agent's system instruction). It
// never changes download routing, intent parsing, or the per-chat
// aichat gate, and the identity stays "Zero AI" in every mode.
// Owner-only, like Eli itself.
import { Button } from '@dnuzi/baileys';
import { getChatMode, saveChatMode, normalizeMode, MODE_PERSONAS } from '../lib/chatmode.js';

const FOOTER = '> 🤖 ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';

const MODE_LIST = [
  { mode: 'girlfriend', label: '💕 Girlfriend', desc: 'A loving girlfriend — warm, affectionate, playful.' },
  { mode: 'romance', label: '🌹 Romance', desc: 'Romantic — tender, poetic, dreamy.' },
  { mode: '18+', label: '🔥 18+ Hot', desc: 'Flirty adult partner — teasing, bold, emoji-rich. 😏💋' },
  { mode: 'educational', label: '📚 Educational', desc: 'Clear teacher-like explanations, step by step, with examples.' },
  { mode: 'teacher', label: '👩‍🏫 Teacher', desc: 'Patient one-to-one tutor — encouraging, never rushing.' },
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

// Native Button select list (batch 51): one MODES section, one row
// per mode, the row id is the command text — tapping it sends
// `.changemode <mode>` as a message, which sets the mode. The Dnuz
// Button select shape mirrors lib/menu-media.js exactly.
async function sendModeList(c, current) {
  const sections = [{
    title: '🎭 MODES',
    rows: MODE_LIST.map(m => ({
      title: m.label + (m.mode === current ? ' ✓' : ''),
      description: m.desc,
      id: '.changemode ' + m.mode,
      rowId: '.changemode ' + m.mode,
    })),
  }];
  const body = '💬 *CHANGEMODE*\n\n📌 *Current:* `' + current + '`\n\n_Tap a mode below — Eli will talk that way in THIS chat. Identity stays Zero AI._';
  const btn = new Button(c.sock)
    .setBody(body)
    .setFooter(FOOTER)
    .select('🎭 SELECT MODE', sections);
  await btn.send(c.jid);
}

export default {
  name: 'changemode',
  aliases: ['cmode'],
  desc: 'Change how Eli talks in this chat: girlfriend, romance, 18+ hot, educational, teacher, or normal',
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
      // Button select list first; plain text list if it fails.
      if (typeof c.sock?.relayMessage === 'function') {
        try {
          await sendModeList(c, current);
          return;
        } catch (e) {
          console.log('[CHANGEMODE] button list failed, falling back to text:', e?.message || e);
        }
      }
      return c.reply(modeListText(current));
    }
    const mode = normalizeMode(arg);
    if (!mode) {
      return c.reply('Usage: .changemode <girlfriend | romance | 18+ | educational | teacher | normal>\n\n_Aliases: `hot` / `sexy` -> 18+, `edu` -> educational, `tutor` -> teacher, `off` -> normal._\n\n' + FOOTER);
    }
    try {
      await saveChatMode(c.jid, mode);
    } catch (e) {
      return c.reply('❌ *Mode could not be changed*\n' + String(e?.message || 'Unknown error').slice(0, 180));
    }
    const persona = MODE_PERSONAS[mode];
    const talkLine = mode === 'normal'
      ? 'Eli is back to the normal Zero AI.'
      : mode === 'educational'
      ? 'Eli will now explain like a teacher — clear, step by step, with examples. 📚'
      : mode === 'teacher'
      ? 'Eli will now tutor you patiently — encouraging, one step at a time. 👩‍🏫'
      : 'Eli will now talk ' + (mode === '18+' ? 'like a flirty adult partner 😏💋' : mode === 'girlfriend' ? 'like your loving girlfriend' : 'romantically') + ' here.';
    return c.reply('💬 *Mode set:* `' + mode + '` in this chat\n\n' + talkLine + '\n\n_Identity stays Zero AI. Type `.changemode` to see all modes, `.changemode off` to reset._\n\n' + FOOTER);
  },
};
