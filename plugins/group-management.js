// Group Management commands. Owner / bot number only — everyone else
// gets no response at all (silent flag + ownerOnly gate in index.js).
import { downloadContentFromMessage } from '@rexxhayanasi/elaina-baileys';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const digits = (v) => String(v || '').replace(/[^0-9]/g, '');
const bare = (jid) => String(jid || '').split(':')[0].split('@')[0];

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
        config?.texts?.footer || '',
    ].join('\n').trim();
}

// Success is signalled with a ✅ reaction on the user's command message —
// no success reply message is sent. Errors stay as (box-styled) messages.
async function successReact(ctx) {
    await sendCompleteReaction(ctx.sock, ctx.jid, ctx.m.key);
}

function errBox(title, detail, config) {
    return box('❌ ' + title, [String(detail || 'Unknown error').slice(0, 200)], config);
}

// Mentioned users, quoted sender, or plain numbers. LID jids are passed
// through as-is; only bare numbers become phone-number jids.
function targets({ m, args }) {
    const ctx = m?.message?.extendedTextMessage?.contextInfo || {};
    const list = [...(ctx.mentionedJid || [])];
    if (ctx.participant) list.push(ctx.participant);
    for (const a of args || []) {
        const num = digits(a);
        if (num.length >= 7 && num.length <= 15) list.push(`${num}@s.whatsapp.net`);
    }
    return [...new Set(list.filter(Boolean))];
}

function botIds(sock) {
    const u = sock.user || {};
    return [u.id, u.lid, u.phoneNumber, u.jid].filter(Boolean).map(bare);
}

async function guard(ctx, { group = true, botAdmin = false } = {}) {
    if (!ctx.isOwner) return null; // silent for everyone else
    if (group && !String(ctx.jid).endsWith('@g.us')) {
        await ctx.reply(box('❌ GROUP CHATS ONLY', ['This command works in group chats only.'], ctx.config));
        return null;
    }
    let meta = null;
    if (group) {
        try { meta = await ctx.sock.groupMetadata(ctx.jid); } catch { meta = null; }
        if (botAdmin) {
            const ids = botIds(ctx.sock);
            const me = (meta?.participants || []).find((p) =>
                ids.includes(bare(p.id)) || ids.includes(bare(p.lid)) || ids.includes(bare(p.phoneNumber)));
            if (!me?.admin) {
                await ctx.reply(box('❌ BOT NOT ADMIN', ['Make the bot a group admin first.'], ctx.config));
                return null;
            }
        }
    }
    return { meta };
}

const ADD_STATUS = {
    200: '✅ Added',
    403: '🔒 Privacy — send an invite link',
    408: '⏳ Recently left / send an invite link',
    409: 'ℹ️ Already in group',
    401: '🚫 Blocked',
    404: '❌ Number is not on WhatsApp',
    419: '👥 Group full',
};

function participantCmd(name, aliases, action, title, icon, verb) {
    return {
        name, aliases, category: 'group', ownerOnly: true, silent: true,
        desc: `${verb} group member(s)`,
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            const list = targets(ctx);
            if (!list.length) return ctx.reply(box('❌ NO TARGET', ['Mention, reply to, or give a number!'], ctx.config));
            try {
                const res = await ctx.sock.groupParticipantsUpdate(ctx.jid, list, action);
                const results = res?.length ? res : list.map((jid) => ({ jid, status: '200' }));
                const lines = results.map((r) => {
                    const who = bare(r.phoneNumber || r.jid);
                    const status = String(r.status || '200');
                    const label = action === 'add'
                        ? (ADD_STATUS[status] || `Status ${status}`)
                        : (status === '200' ? '✅ Done' : `❌ Status ${status}`);
                    return `${icon}  ${who} : ${label}`;
                });
                // All succeeded: ✅ reaction only, no message. Any failure
                // is shown in the box so the owner sees who failed and why.
                if (results.some((r) => String(r.status || '200') !== '200')) {
                    await ctx.reply(box(title, lines, ctx.config));
                } else {
                    await successReact(ctx);
                }
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    };
}

function settingCmd(name, aliases, title, lines, apply) {
    return {
        name, aliases, category: 'group', ownerOnly: true, silent: true,
        desc: title,
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            try {
                await apply(ctx);
                await successReact(ctx);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    };
}

export default [
    participantCmd('add', [], 'add', '👥 ADD MEMBER', '➕', 'Add'),
    participantCmd('kick', ['remove'], 'remove', '👢 KICK MEMBER', '🚫', 'Kick'),
    participantCmd('promote', [], 'promote', '⬆️ PROMOTE ADMIN', '👑', 'Promote'),
    participantCmd('demote', [], 'demote', '⬇️ DEMOTE ADMIN', '👤', 'Demote'),

    {
        name: 'del', aliases: ['delete'], category: 'group', ownerOnly: true, silent: true,
        desc: 'Delete a replied message (admin)',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            const c = ctx.m?.message?.extendedTextMessage?.contextInfo;
            if (!c?.stanzaId) return ctx.reply(box('❌ NO MESSAGE', ['Reply to the message you want to delete!'], ctx.config));
            await ctx.sock.sendMessage(ctx.jid, {
                delete: {
                    remoteJid: ctx.jid,
                    fromMe: !c.participant,
                    id: c.stanzaId,
                    participant: c.participant,
                },
            });
            await successReact(ctx);
        },
    },

    {
        name: 'requests', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'List pending join requests',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            try {
                const reqs = await ctx.sock.groupRequestParticipantsList(ctx.jid) || [];
                if (!reqs.length) return ctx.reply(box('📩 JOIN REQUESTS', ['📭  Pending : 0 requests'], ctx.config));
                const lines = [`📥  Total : ${reqs.length}`, ...reqs.map((r, i) => `${i + 1}. ${bare(r.jid)}`)];
                await ctx.reply(box('📩 JOIN REQUESTS', lines, ctx.config));
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    ...['approve', 'reject'].map((action) => ({
        name: action, aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: `${action} join requests (all, or given numbers)`,
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            try {
                const reqs = await ctx.sock.groupRequestParticipantsList(ctx.jid) || [];
                const wanted = (ctx.args || []).map(digits).filter((n) => n.length >= 7);
                const list = wanted.length
                    ? reqs.filter((r) => wanted.includes(bare(r.jid))).map((r) => r.jid)
                    : reqs.map((r) => r.jid);
                if (!list.length) return ctx.reply(box('❌ NO REQUESTS', ['There are no pending join requests.'], ctx.config));
                const res = await ctx.sock.groupRequestParticipantsUpdate(ctx.jid, list, action);
                const ok = (res || []).filter((r) => String(r.status) === '200').length;
                if (ok === list.length) {
                    await successReact(ctx);
                } else {
                    await ctx.reply(box(action === 'approve' ? '✅ APPROVE REQUESTS' : '❎ REJECT REQUESTS', [
                        `${action === 'approve' ? '👍' : '🚫'}  ${action === 'approve' ? 'Approved' : 'Rejected'} : ${ok} of ${list.length} user(s)`,
                    ], ctx.config));
                }
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    })),

    {
        name: 'tagall', aliases: ['mentionall2'], category: 'group', ownerOnly: true, silent: true,
        desc: 'Tag all group members',
        async run(ctx) {
            const g = await guard(ctx, {});
            if (!g?.meta) return;
            const participants = g.meta.participants || [];
            const mentions = participants.map((p) => p.id).filter(Boolean);
            const list = participants.map((p, i) => `${i + 1}. @${bare(p.id)}`).join('\n');
            const text = `*┏━━━━━━━━━━━━━━━━━━┓*\n*┃  📢  TAG ALL  📢  ┃*\n*┗━━━━━━━━━━━━━━━━━━┛*\n\n${ctx.text ? `*💬  Message : ${ctx.text}*\n\n` : ''}${list}\n\n${ctx.config?.texts?.footer || ''}`.trim();
            await ctx.sock.sendMessage(ctx.jid, { text, mentions }, { quoted: ctx.m });
        },
    },

    {
        name: 'tagadmins', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'Tag group admins',
        async run(ctx) {
            const g = await guard(ctx, {});
            if (!g?.meta) return;
            const admins = (g.meta.participants || []).filter((p) => p.admin);
            const mentions = admins.map((p) => p.id).filter(Boolean);
            const list = admins.map((p, i) => `${i + 1}. @${bare(p.id)}`).join('\n');
            const text = `*┏━━━━━━━━━━━━━━━━━━┓*\n*┃  👮  TAG ADMINS  👮  ┃*\n*┗━━━━━━━━━━━━━━━━━━┛*\n\n${ctx.text ? `*💬  Message : ${ctx.text}*\n\n` : ''}${list}\n\n${ctx.config?.texts?.footer || ''}`.trim();
            await ctx.sock.sendMessage(ctx.jid, { text, mentions }, { quoted: ctx.m });
        },
    },

    {
        name: 'ginfo', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'Group info',
        async run(ctx) {
            const g = await guard(ctx, {});
            if (!g?.meta) return;
            const meta = g.meta;
            const admins = (meta.participants || []).filter((p) => p.admin);
            await ctx.reply(box('ℹ️ GROUP INFO', [
                `📛  Name : ${meta.subject || '-'}`,
                `👥  Members : ${(meta.participants || []).length}`,
                `👮  Admins : ${admins.length}`,
                `🔒  Announcement : ${meta.announce ? 'Admins Only' : 'Everyone'}`,
                `🔐  Restrict Edit : ${meta.restrict ? 'Admins Only' : 'Everyone'}`,
                `➕  Add Members : ${meta.memberAddMode ? 'All Members' : 'Admins Only'}`,
                `📩  Join Approval : ${meta.joinApprovalMode ? 'ON' : 'OFF'}`,
                ...(meta.desc ? [`📝  Desc : ${String(meta.desc).slice(0, 120)}`] : []),
            ], ctx.config));
        },
    },

    {
        name: 'glink', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'Group invite link',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            try {
                const code = await ctx.sock.groupInviteCode(ctx.jid);
                if (!code) return ctx.reply(box('❌ NO LINK', ['Could not get the invite link!'], ctx.config));
                await ctx.reply(box('🔗 GROUP LINK', [`🌐  Link : https://chat.whatsapp.com/${code}`], ctx.config));
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    settingCmd('gremovelink', [], '🚫 REVOKE LINK', ['🔗  Invite Link : Revoked / Cancelled'],
        (ctx) => ctx.sock.groupRevokeInvite(ctx.jid)),

    {
        name: 'gnewlink', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'Revoke and create new group link',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            try {
                const code = await ctx.sock.groupRevokeInvite(ctx.jid);
                await ctx.reply(box('🔄 NEW GROUP LINK', [`🌐  New Link : https://chat.whatsapp.com/${code}`], ctx.config));
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    {
        name: 'gname', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'Change group name',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            if (!ctx.text) return ctx.reply(box('❌ NO NAME', ['Give a new group name!'], ctx.config));
            try {
                await ctx.sock.groupUpdateSubject(ctx.jid, ctx.text.slice(0, 100));
                await successReact(ctx);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    {
        name: 'gdec', aliases: ['gdesc'], category: 'group', ownerOnly: true, silent: true,
        desc: 'Change group description',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            if (!ctx.text) return ctx.reply(box('❌ NO DESCRIPTION', ['Give a new description!'], ctx.config));
            try {
                await ctx.sock.groupUpdateDescription(ctx.jid, ctx.text);
                await successReact(ctx);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    {
        name: 'gdp', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'Set group photo from replied image',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            const quoted = ctx.m?.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            const imgMsg = ctx.m?.message?.imageMessage || quoted?.imageMessage;
            if (!imgMsg) return ctx.reply(box('❌ NO IMAGE', ['Reply to an image, or send an image with the command as caption!'], ctx.config));
            try {
                const stream = await downloadContentFromMessage(imgMsg, 'image');
                const chunks = [];
                for await (const chunk of stream) chunks.push(Buffer.from(chunk));
                await ctx.sock.updateProfilePicture(ctx.jid, Buffer.concat(chunks));
                await successReact(ctx);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    settingCmd('gremovedp', [], '🗑️ REMOVE GROUP PHOTO', ['🖼️  Photo : Removed', '✅  Status : Done'],
        (ctx) => ctx.sock.removeProfilePicture(ctx.jid)),
    settingCmd('mute', ['close'], '🔇 GROUP CLOSED', ['🔒  Chat : Admins Only', '✅  Status : Muted'],
        (ctx) => ctx.sock.groupSettingUpdate(ctx.jid, 'announcement')),
    settingCmd('unmute', ['open'], '🔊 GROUP OPENED', ['🔓  Chat : All Members', '✅  Status : Unmuted'],
        (ctx) => ctx.sock.groupSettingUpdate(ctx.jid, 'not_announcement')),
    settingCmd('lock', [], '🔐 GROUP LOCKED', ['⚙️  Info Edit : Admins Only', '✅  Status : Locked'],
        (ctx) => ctx.sock.groupSettingUpdate(ctx.jid, 'locked')),
    settingCmd('unlock', [], '🔓 GROUP UNLOCKED', ['⚙️  Info Edit : All Members', '✅  Status : Unlocked'],
        (ctx) => ctx.sock.groupSettingUpdate(ctx.jid, 'unlocked')),
    settingCmd('addadmin', [], '👮 ADD MEMBER MODE', ['➕  Add Members : Admins Only', '✅  Status : Updated'],
        (ctx) => ctx.sock.groupMemberAddMode(ctx.jid, 'admin_add')),
    settingCmd('addmember', [], '👥 ADD MEMBER MODE', ['➕  Add Members : All Members', '✅  Status : Updated'],
        (ctx) => ctx.sock.groupMemberAddMode(ctx.jid, 'all_member_add')),

    {
        name: 'joinapproval', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'Join approval on/off',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            const arg = String(ctx.args?.[0] || '').toLowerCase();
            if (!['on', 'off'].includes(arg)) return ctx.reply(box('❌ USAGE', ['Usage: .joinapproval on|off'], ctx.config));
            try {
                await ctx.sock.groupJoinApprovalMode(ctx.jid, arg);
                await successReact(ctx);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    {
        name: 'ephemeral', aliases: ['disappearing'], category: 'group', ownerOnly: true, silent: true,
        desc: 'Disappearing messages off|24h|7d|90d',
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            const map = { off: 0, '24h': 86400, '7d': 604800, '90d': 7776000 };
            const arg = String(ctx.args?.[0] || '').toLowerCase();
            if (!(arg in map)) return ctx.reply(box('❌ USAGE', ['Usage: .ephemeral off|24h|7d|90d'], ctx.config));
            try {
                await ctx.sock.groupToggleEphemeral(ctx.jid, map[arg]);
                await successReact(ctx);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    ...['pin', 'unpin'].map((action) => ({
        name: action, aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: `${action} a replied message`,
        async run(ctx) {
            const g = await guard(ctx, { botAdmin: true });
            if (!g) return;
            const c = ctx.m?.message?.extendedTextMessage?.contextInfo;
            if (!c?.stanzaId) return ctx.reply(box('❌ NO MESSAGE', [`Reply to the message you want to ${action}!`], ctx.config));
            const durations = { '1d': 86400, '7d': 604800, '30d': 2592000 };
            const arg = String(ctx.args?.[0] || '1d').toLowerCase();
            const time = durations[arg] || (Object.values(durations).includes(Number(arg)) ? Number(arg) : 86400);
            try {
                // Top-level pin form: { pin: key, type, time }
                await ctx.sock.sendMessage(ctx.jid, {
                    pin: {
                        remoteJid: ctx.jid,
                        fromMe: !c.participant,
                        id: c.stanzaId,
                        participant: c.participant,
                    },
                    type: action === 'pin' ? 1 : 0,
                    time: action === 'pin' ? time : 0,
                });
                await successReact(ctx);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    })),

    {
        name: 'join', aliases: [], category: 'group', ownerOnly: true, silent: true,
        desc: 'Join group via invite link (owner)',
        async run(ctx) {
            if (!ctx.isOwner) return;
            const match = String(ctx.text || '').match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/);
            const code = match?.[1] || String(ctx.text || '').trim();
            if (!code) return ctx.reply(box('❌ NO LINK', ['Give a group invite link!'], ctx.config));
            try {
                await ctx.sock.groupAcceptInvite(code);
                await successReact(ctx);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },

    {
        name: 'left', aliases: ['leave'], category: 'group', ownerOnly: true, silent: true,
        desc: 'Leave this group (owner)',
        async run(ctx) {
            const g = await guard(ctx, {});
            if (!g) return;
            try {
                await successReact(ctx);
                await ctx.sock.groupLeave(ctx.jid);
            } catch (e) {
                await ctx.reply(errBox('FAILED', e?.message || e, ctx.config));
            }
        },
    },
];
