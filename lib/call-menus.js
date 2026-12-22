// Numbered-reply menus — ported from the WA VoIP Bot base (v0.0.2).
// The base keeps a chat-keyed map of pending menus (3-min TTL, 200 cap)
// and prints `*N.* label` lines plus a "Reply with a number (1-N)" hint;
// a bare 1–2 digit reply from the owner re-dispatches the picked command
// string through the normal command handler (index.js plain-text branch).
//
// V1 adaptations (the base's names are NOT used verbatim):
//   - The base's `.call-menu` is the VoIP menu; in V1 `.call-menu` is the
//     inline bot main menu, so every base "〹 Menu" option points at
//     `.callhelp` here instead.
//   - The base's `.reject` / `.mute` are the V1-renamed `.reject-call` /
//     `.call-mute` (group-management collisions — deliberately renamed).
//   - The base wraps its footer as `> _..._`; V1 bodies already end with
//     the `ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ` footer (batch 30 rebrand), so
//     sendNumberedMenu appends the footer as-is and callers whose body
//     already carries it pass `footer: ''` instead.
//   - A picked menu is NOT consumed: like the base, the menu stays live
//     until its TTL expires, so the owner can pick several numbers in a
//     row (takeMenu is a lookup, not a pop).

export const FOOTER = 'ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ';
export const MENU_TTL_MS = 3 * 60_000;
export const MENU_MAX = 200;

// jid -> { cmds: string[], exp: number }
const pendingMenus = new Map();

export function registerMenu(jid, options, ttlMs = MENU_TTL_MS) {
    const cmds = options.map((o) => o.cmd);
    pendingMenus.delete(jid);
    while (pendingMenus.size >= MENU_MAX) pendingMenus.delete(pendingMenus.keys().next().value);
    pendingMenus.set(jid, { cmds, exp: Date.now() + ttlMs });
    return cmds.length;
}

// Returns the picked command string for a 1-based number, or null when
// there is no live menu for this chat or the number is out of range.
// Expired menus are dropped lazily on lookup.
export function takeMenu(jid, n) {
    const entry = pendingMenus.get(jid);
    if (!entry) return null;
    if (entry.exp < Date.now()) {
        pendingMenus.delete(jid);
        return null;
    }
    return entry.cmds[n - 1] || null;
}

export function hasMenu(jid) {
    const entry = pendingMenus.get(jid);
    if (!entry) return false;
    if (entry.exp < Date.now()) {
        pendingMenus.delete(jid);
        return false;
    }
    return entry.cmds.length > 0;
}

// Pure formatter (no socket): body + numbered option blocks + hint + footer.
export function formatNumbered({ body = '', footer = FOOTER, options = [], sections = [] } = {}) {
    const groups = [...(options.length ? [{ options }] : []), ...sections];
    const map = [];
    const blocks = groups.map((g) => {
        const lines = g.options.map((o) => {
            map.push(o.cmd);
            return `*${map.length}.* ${o.label}${o.description ? `\n      _${o.description}_` : ''}`;
        });
        return (g.title ? `> _${g.title}_\n` : '') + lines.join('\n');
    });
    return {
        text: [
            body,
            ...blocks,
            map.length && `↩️ _Reply with a number (1-${map.length})_`,
            footer && footer,
        ].filter(Boolean).join('\n\n'),
        cmds: map,
    };
}

export async function sendNumberedMenu(sock, jid, { body = '', footer = FOOTER, options = [], sections = [], quoted } = {}) {
    const { text, cmds } = formatNumbered({ body, footer, options, sections });
    registerMenu(jid, cmds.map((cmd) => ({ cmd })));
    return sock.sendMessage(jid, { text }, quoted ? { quoted } : undefined);
}

// ---- Option sets: one function per menu site, mirroring the base's 8. ----
// Every cmd is the full command string (prefix included) so a digit pick
// re-dispatches exactly what the owner would have typed.

// .callhelp (+ .cmenu): the base's `.call-menu` 20 options, 4 sections.
export function callHelpSections(prefix) {
    return [
        {
            title: 'Auto Call Controls',
            options: [
                { label: 'Auto Call ON', description: 'Answer incoming audio & video calls', cmd: `${prefix}call on` },
                { label: 'Auto Call OFF', description: 'Ignore auto-answer until enabled', cmd: `${prefix}call off` },
                { label: 'Call Status', description: 'Show current bot call status', cmd: `${prefix}call` },
                { label: 'Live Calls', description: 'View active & ringing calls', cmd: `${prefix}calls` },
                { label: 'All Commands List', description: 'Full list of commands with usage', cmd: `${prefix}call-list` },
            ],
        },
        {
            title: 'Call Modes',
            options: [
                { label: 'Mode: Both', description: 'Answer audio & video calls', cmd: `${prefix}call-mode both` },
                { label: 'Mode: Audio Only', description: 'Answer voice calls only', cmd: `${prefix}call-mode audio` },
                { label: 'Mode: Video Only', description: 'Answer video calls only', cmd: `${prefix}call-mode video` },
                { label: 'Mode: Reject All', description: 'Auto-reject incoming calls', cmd: `${prefix}call-mode reject` },
            ],
        },
        {
            title: 'Quick Actions',
            options: [
                { label: 'Create Audio Link', description: 'Generate a WhatsApp voice call link', cmd: `${prefix}call-link audio` },
                { label: 'Create Video Link', description: 'Generate a WhatsApp video call link', cmd: `${prefix}call-link video` },
                { label: 'Hangup All Calls', description: 'End every active call', cmd: `${prefix}hangup all` },
                { label: 'Ping / Speed', description: 'Check bot speed & uptime', cmd: `${prefix}c-ping` },
            ],
        },
        {
            title: 'Media, Recording & Logs',
            options: [
                { label: 'Call Media', description: 'View current audio & video URLs', cmd: `${prefix}call-media` },
                { label: 'Auto Record ON', description: 'Record all calls & send after end', cmd: `${prefix}autorec on` },
                { label: 'Auto Record OFF', description: 'Disable automatic call recording', cmd: `${prefix}autorec off` },
                { label: 'Saved Recordings', description: 'View recent recorded files', cmd: `${prefix}recs` },
                { label: 'Call Stats', description: 'View total call statistics', cmd: `${prefix}call-stats` },
                { label: 'Call Logs', description: 'Recent call history', cmd: `${prefix}call-log 8` },
                { label: 'Blocklist', description: 'Show blocked numbers', cmd: `${prefix}call-blocklist` },
            ],
        },
    ];
}

// .call-list: the base's 3 options (Menu points at .callhelp in V1).
export function callListOptions(prefix) {
    return [
        { label: '〹 Menu', cmd: `${prefix}callhelp` },
        { label: '📞 Status', cmd: `${prefix}call` },
        { label: '📡 Live Calls', cmd: `${prefix}calls` },
    ];
}

// .c-ping: the base's 3 options (Menu points at .callhelp in V1).
export function cPingOptions(prefix) {
    return [
        { label: '⚡ Ping Again', cmd: `${prefix}c-ping` },
        { label: '📞 Status', cmd: `${prefix}call` },
        { label: '〹 Menu', cmd: `${prefix}callhelp` },
    ];
}

// Bare .call (status): the base's 3 options (Menu points at .callhelp in V1).
export function callStatusOptions(prefix) {
    return [
        { label: '🟢 Auto ON', cmd: `${prefix}call on` },
        { label: '🔴 Auto OFF', cmd: `${prefix}call off` },
        { label: '〹 Menu', cmd: `${prefix}callhelp` },
    ];
}

// .call-mode with no argument: the base's 5 modes.
export function callModeSections(prefix) {
    return [{
        title: 'Available Modes',
        options: [
            { label: 'Both (Audio & Video)', description: 'Answer all incoming calls', cmd: `${prefix}call-mode both` },
            { label: 'Audio Only', description: 'Answer voice calls only', cmd: `${prefix}call-mode audio` },
            { label: 'Video Only', description: 'Answer video calls only', cmd: `${prefix}call-mode video` },
            { label: 'Reject All', description: 'Decline incoming calls automatically', cmd: `${prefix}call-mode reject` },
            { label: 'Ignore', description: 'Leave incoming calls ringing', cmd: `${prefix}call-mode ignore` },
        ],
    }];
}

// .autorec with no argument: the base's 4 options.
export function autorecOptions(prefix) {
    return [
        { label: '🔴 Auto Record ON', cmd: `${prefix}autorec on` },
        { label: '⏹️ Auto Record OFF', cmd: `${prefix}autorec off` },
        { label: '📤 Send to Owner DM', cmd: `${prefix}rec-to owner` },
        { label: '💬 Send to Same Chat', cmd: `${prefix}rec-to chat` },
    ];
}

// .call-link: the base's single option (Menu points at .callhelp in V1).
export function callLinkOptions(prefix) {
    return [{ label: '〹 Menu', cmd: `${prefix}callhelp` }];
}

// .calls: the base's 3 variants by state. V1 names: `.reject-call` and
// `.call-mute` (the base's `.reject` / `.mute` are group commands here).
export function callsOptions(prefix, { ringing = false, active = false } = {}) {
    if (ringing) {
        return [
            { label: '✅ Accept', cmd: `${prefix}accept` },
            { label: '🚫 Reject', cmd: `${prefix}reject-call` },
            { label: '🔄 Refresh', cmd: `${prefix}calls` },
        ];
    }
    if (active) {
        return [
            { label: '🔴 Record', cmd: `${prefix}record` },
            { label: '🔇 Mute', cmd: `${prefix}call-mute` },
            { label: '📴 Hangup All', cmd: `${prefix}hangup all` },
        ];
    }
    return [
        { label: '🔄 Refresh', cmd: `${prefix}calls` },
        { label: '📞 Status', cmd: `${prefix}call` },
        { label: '〹 Menu', cmd: `${prefix}callhelp` },
    ];
}
