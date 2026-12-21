// Auto Status Seen + Auto Status React (owner only, default OFF, per-session MongoDB).
// .autoseen on|off|status — automatically mark incoming statuses as seen.
// .autoreact on|off|status — automatically react to incoming statuses.
// .autoreact <emoji> / .autoreact emoji <emoji> — set the auto-react emoji
//   for this session (saved in MongoDB, takes effect on the next status,
//   even if react is OFF right now — stored now, applied when turned ON).
// NOTE: reacting also marks the status seen — the library has no
// react-without-seen option. Own statuses are never touched (the library
// excludes fromMe). Presence is untouched — status read/react only.
// Success = the dispatcher's complete reaction; no reply on success.
import { getAutoStatusSettings, setAutoStatusSettings, setAutoStatusLive, isSingleEmoji } from '../lib/auto-status.js';

const FOOTER = '> ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';

function statusCard(prefix, s) {
    return (
        `👁️ *Auto Status Seen*: ${s.seen ? '🟢 ON' : '🔴 OFF'}\n` +
        `💬 *Auto Status React*: ${s.react ? '🟢 ON' : '🔴 OFF'}\n` +
        `😀 *React Emoji*: ${s.emoji}\n\n` +
        `Usage:\n` +
        `\`${prefix}autoseen <on|off|status>\`\n` +
        `\`${prefix}autoreact <on|off|status>\`\n` +
        `\`${prefix}autoreact <emoji>\` — e.g. \`${prefix}autoreact 💗\`\n` +
        `\`${prefix}autoreact emoji <emoji>\`\n\n` +
        `💡 _Reacting also marks the status seen. Settings are saved per session in MongoDB and survive restarts._\n\n${FOOTER}`
    );
}

async function applyAndAck(ctx, sessionKey, patch) {
    const res = await setAutoStatusSettings(sessionKey, patch);
    if (!res.ok) return res;
    setAutoStatusLive(ctx.sock, sessionKey, res.settings);
    return res;
}

const autoseen = {
    name: 'autoseen',
    aliases: [],
    category: 'owner',
    desc: 'Auto mark incoming statuses as seen (owner only, default OFF)',
    ownerOnly: true,
    reactEmojis: ['👁️'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const sessionKey = state?.sessionKey || 'main';
        const sub = String(args[0] || '').toLowerCase();
        if (sub === 'on' || sub === 'off') {
            const res = await applyAndAck(ctx, sessionKey, { seen: sub === 'on' });
            if (!res.ok) return reply(`❌ Could not save auto-seen setting: ${res.reason || 'save failed'}\n\n${FOOTER}`);
            return; // success = dispatcher's reaction only
        }
        if (sub === 'status' || sub === '') {
            const s = await getAutoStatusSettings(sessionKey);
            return reply(statusCard(prefix, s));
        }
        return reply(`Usage: \`${prefix}autoseen <on|off|status>\`\n\n${FOOTER}`);
    },
};

const autoreact = {
    name: 'autoreact',
    aliases: [],
    category: 'owner',
    desc: 'Auto react to incoming statuses (owner only, default OFF)',
    ownerOnly: true,
    reactEmojis: ['❤️'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const sessionKey = state?.sessionKey || 'main';
        const sub = String(args[0] || '').toLowerCase();
        if (sub === 'on' || sub === 'off') {
            const res = await applyAndAck(ctx, sessionKey, { react: sub === 'on' });
            if (!res.ok) return reply(`❌ Could not save auto-react setting: ${res.reason || 'save failed'}\n\n${FOOTER}`);
            return; // success = dispatcher's reaction only
        }
        if (sub === 'status' || sub === '') {
            const s = await getAutoStatusSettings(sessionKey);
            return reply(statusCard(prefix, s));
        }
        // Emoji: `.autoreact 💗` or `.autoreact emoji 💗`.
        const emoji = sub === 'emoji' ? String(args[1] || '') : String(args[0] || '');
        if (!isSingleEmoji(emoji)) {
            return reply(`Usage: \`${prefix}autoreact <emoji>\` — send ONE emoji, e.g. \`${prefix}autoreact 💗\`\n\n${FOOTER}`);
        }
        const res = await applyAndAck(ctx, sessionKey, { emoji });
        if (!res.ok) return reply(`❌ Could not save auto-react emoji: ${res.reason || 'save failed'}\n\n${FOOTER}`);
        return; // success = dispatcher's reaction only
    },
};

export default [autoseen, autoreact];
