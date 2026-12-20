// .bconnect — per-session connect-notice switch (main owner only).
//
// Every time the bot (re)starts, each connected session sends a
// "⚙️ Zero MD — Connected" ButtonV2 card to its own inbox. This command
// lets the MAIN OWNER turn that card on/off per session.
//
//   .bconnect              — list connected sessions (native menu)
//   .bconnect <number>     — ON / OFF buttons for that session
//   .bconnect <number> on  — turn the connect card ON for that session
//   .bconnect <number> off — turn the connect card OFF for that session
//
// Sessions come from the sessionAlive:* heartbeats index.js writes to
// MongoDB every 60s (alive = heartbeat within the last 2 min); the
// current session is always listed even if its heartbeat is stale. The
// choice is saved per session as settings.connectNotice:<number>
// (lib/bconnect.js), DEFAULT ON — no stored row means the card is sent.
//
// UI follows the proven v1 patterns: MB.Button quick replies when the
// session count fits (<= 4, like .mode), a nativeFlow list when it does
// not (like cinesubz promptWithButtons), and a plain-text fallback if
// both fail. Button taps arrive as command text (extractCommandText in
// index.js), so they route back into this plugin as normal commands.
//
// MAIN OWNER ONLY: the dispatcher gates ownerOnly on isOwner (which
// includes extra owners), so the plugin does its own isMainOwner check
// and stays silent for everyone else — including extra owners.
import { MB } from '@rexxhayanasi/elaina-baileys';
import { listAliveSessions, readConnectNotice, writeConnectNotice } from '../lib/bconnect.js';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const MAX_QUICK_REPLY_BUTTONS = 4;
const FOOTER = '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';

const clean = (v) => String(v || '').replace(/[^0-9]/g, '');
const digits = (v) => String(v || '').replace(/[^0-9]/g, '');

// This session's own number, same cleaning as index.js (sock.user.id).
function ownNumber(sock) {
    const raw = String(sock?.user?.id || sock?.user?.jid || '').split(':')[0];
    const n = clean(raw);
    return n.length >= 10 && n.length <= 15 ? n : '';
}

function box(title, lines, config) {
    return [
        '*┏━━━━━━━━━━━━━━━━━━┓*',
        `*┃  ${title}  ┃*`,
        '*┗━━━━━━━━━━━━━━━━━━┛*',
        '',
        '*╭─「  INFO  」─*',
        '*│*',
        ...lines.map((l) => `*│*  ${l}`),
        '*│*',
        '*╰─────────────────*',
        '',
        config?.texts?.footer || FOOTER,
    ].join('\n').trim();
}

function errBox(title, detail, config) {
    return box('❌ ' + title, [String(detail || 'Unknown error').slice(0, 200)], config);
}

async function successReact(ctx) {
    await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key);
}

// Send a menu: MB.Button quick replies when the rows fit, nativeFlow
// list when they do not, plain text when both fail. Returns true when
// something was sent.
async function sendMenu(ctx, { body, rows, buttonText }) {
    const prefix = ctx.prefix || '.';
    // Quick replies (rows fit): one MB.Button message.
    if (rows.length && rows.length <= MAX_QUICK_REPLY_BUTTONS) {
        try {
            const btn = new MB.Button(ctx.sock)
                .setBody(body)
                .setFooter(FOOTER);
            for (const row of rows) btn.addReply(row.label, row.id);
            await btn.send(ctx.jid, { quoted: ctx.m });
            return true;
        } catch (e) {
            console.log('[BCONNECT] Quick-reply buttons failed, falling back to list:', e?.message || e);
        }
    }
    // Native list (too many rows, or buttons failed above).
    if (rows.length) {
        try {
            await ctx.sock.sendMessage(ctx.jid, {
                text: body,
                footer: FOOTER,
                nativeFlow: [{
                    text: buttonText || 'Select',
                    sections: [{ title: 'OPTIONS', rows: rows.map((r) => ({
                        title: r.label, rowId: r.id, description: r.description || '',
                    })) }],
                }],
            }, { quoted: ctx.m });
            return true;
        } catch (e) {
            console.log('[BCONNECT] Native list failed, falling back to text:', e?.message || e);
        }
    }
    // Plain-text fallback: numbered list, owner types the command back.
    try {
        const lines = rows.map((r, i) => `${i + 1}. ${r.label}${r.description ? ' — ' + r.description : ''}`);
        await ctx.sock.sendMessage(ctx.jid, {
            text: `${body}\n\n${lines.join('\n')}\n\nReply with \`${prefix}bconnect <number>\` to pick one.`,
        }, { quoted: ctx.m });
        return true;
    } catch {
        return false;
    }
}

async function showSessionMenu(ctx) {
    const own = ownNumber(ctx.sock);
    const dbOk = ctx.state?.dbConnected !== false;
    let sessions = [];
    try {
        sessions = await listAliveSessions();
    } catch { sessions = []; }
    // Always include this session even if its heartbeat is stale.
    if (own && !sessions.some((s) => s.number === own)) {
        sessions.unshift({ number: own, aliveAt: 0 });
    }
    sessions.sort((a, b) => (a.number === own ? -1 : b.number === own ? 1 : a.number.localeCompare(b.number)));
    if (!sessions.length) {
        return ctx.reply(errBox('NO SESSIONS', ['No connected sessions found right now.'], ctx.config));
    }
    // Current ON/OFF state per session (default ON).
    const states = new Map();
    for (const s of sessions) {
        states.set(s.number, await readConnectNotice(s.number));
    }
    const bodyLines = [
        '🔌 *Zero MD — Connect Notice*',
        '',
        'Pick a session to turn its connect card ON or OFF.',
        '',
        ...sessions.map((s) => {
            const on = states.get(s.number);
            const mark = s.number === own ? ' 📍 this session' : '';
            return `• \`+${s.number}\` — *${on ? 'ON' : 'OFF'}*${mark}`;
        }),
        '',
        'The card is sent to the session\'s own inbox on (re)start.',
    ];
    if (!dbOk) {
        bodyLines.push('', '⚠️ MongoDB is down — showing this session only; other sessions cannot be listed right now.');
    }
    const body = bodyLines.join('\n');
    const rows = sessions.map((s) => ({
        label: `+${s.number} — ${states.get(s.number) ? 'ON' : 'OFF'}`,
        description: s.number === own ? 'This session' : 'Connect card on (re)start',
        id: `${ctx.prefix || '.'}bconnect ${s.number}`,
    }));
    await sendMenu(ctx, { body, rows, buttonText: '📋 Select a session' });
}

async function showToggleMenu(ctx, number) {
    const on = await readConnectNotice(number);
    const body = [
        `🔌 *Connect Notice — +${number}*`,
        '',
        `Current: *${on ? 'ON' : 'OFF'}*`,
        '',
        on
            ? 'The "Zero MD — Connected" card IS sent to this session\'s inbox on (re)start.'
            : 'The "Zero MD — Connected" card is NOT sent to this session\'s inbox on (re)start.',
        '',
        'Pick ON or OFF below.',
    ].join('\n');
    const prefix = ctx.prefix || '.';
    const rows = [
        { label: '✅ ON', description: 'Send the connect card', id: `${prefix}bconnect ${number} on` },
        { label: '❌ OFF', description: 'Do not send the connect card', id: `${prefix}bconnect ${number} off` },
        { label: '◀ Back', description: 'Back to the session list', id: `${prefix}bconnect` },
    ];
    await sendMenu(ctx, { body, rows, buttonText: '📋 ON / OFF' });
}

export default {
    name: 'bconnect',
    aliases: [],
    desc: 'Turn the bot connect message on/off per session (main owner)',
    ownerOnly: true,
    hidden: true,
    noStickerReaction: true,

    async run(ctx) {
        // MAIN OWNER ONLY — extra owners and non-owners get no reply.
        if (!ctx.isMainOwner) return;
        const args = ctx.args || [];
        const prefix = ctx.prefix || '.';

        // .bconnect <number> on|off — save the choice, ✅ react only.
        if (args.length >= 2) {
            const number = digits(args[0]);
            const action = String(args[1] || '').toLowerCase();
            if (number.length < 10 || number.length > 15) {
                return ctx.reply(errBox('INVALID NUMBER', ['Give a valid number: 10–15 digits.'], ctx.config));
            }
            if (action !== 'on' && action !== 'off') {
                return ctx.reply(errBox('INVALID CHOICE', [`Usage: ${prefix}bconnect <number> on|off`], ctx.config));
            }
            const res = await writeConnectNotice(number, action === 'on');
            if (!res.ok) {
                return ctx.reply(errBox('SAVE FAILED', ['Could not save. Try again.'], ctx.config));
            }
            await successReact(ctx);
            return;
        }

        // .bconnect <number> — ON/OFF buttons for that session.
        if (args.length === 1) {
            const number = digits(args[0]);
            if (number.length < 10 || number.length > 15) {
                return ctx.reply(errBox('INVALID NUMBER', ['Give a valid number: 10–15 digits.'], ctx.config));
            }
            await showToggleMenu(ctx, number);
            return;
        }

        // .bconnect — session menu.
        await showSessionMenu(ctx);
    },
};
