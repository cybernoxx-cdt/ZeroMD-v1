// Live-call controls on the Dnuz engine — ported from the WA VoIP Bot
// base (v0.0.2). Owner only. (V1 has NO inline .call-mute/.call-silence/
// .call-react/.call-video — unlike the V2 port, these plugin commands
// are the only short control forms here.) They act on a call ID when
// given, else the latest active / ringing call:
//   .calls — list active & ringing calls
//   .accept/.answer [id] — answer a ringing call (with configured media)
//   .reject-call/.decline [id] — reject a ringing call
//   .hangup/.endcall [id|all] — hang up one call, the latest, or all
//   .mute [id] / .unmute [id] — toggle the mic
//     (V1 names: .call-mute / .call-unmute — plain .mute/.unmute are
//     the group close/open commands in plugins/group-management.js)
//   .silent [id] [on|off] — silence / resume call audio & video
//   .upgrade-video [id] — re-assert video on a live call: upgrade an
//     audio call to video, or re-send the video upgrade when the peer
//     hears audio but sees no video on a .videocall (batch 20 fix)
//   .share-screen [id] <on|off> — toggle screen-share signaling
//   .play-audio [id] <url> — load/swap audio into an active call
//   .play-video [id] <url> — load/swap video into an active call
//   .raise-hand [id] <on|off> — raise / lower hand
//   .react-call [id] <emoji> — send an in-call emoji reaction
import { getVoipRuntime } from '../lib/dnuz-voip.js';
import { sendNumberedMenu, callsOptions, FOOTER } from '../lib/call-menus.js';

// Batch 30: the footer lives in lib/call-menus.js (one place) and is
// reused here — `ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ`, exactly once per message.
const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());
const shortId = (id) => String(id || '').slice(0, 10);

function needVoip(reply) {
    const adapter = getVoipRuntime();
    if (!adapter) {
        reply('⚠️ VoIP engine is still initializing. Try again in a moment.\n\n' + FOOTER);
        return null;
    }
    return adapter;
}

// Resolve a call ID from the args, else the latest active call's ID.
function resolveCallId(adapter, args) {
    const idArg = args.find((a) => !isUrl(a) && !['on', 'off'].includes(String(a).toLowerCase()));
    if (idArg) return idArg;
    const active = adapter.getActiveCalls();
    return active.length ? active[active.length - 1].callId : null;
}

function onOffArg(args, fallbackIndex = 1) {
    const v = String(args[fallbackIndex] || args[0] || '').toLowerCase();
    if (v === 'on') return true;
    if (v === 'off') return false;
    return null;
}

const calls = {
    name: 'calls',
    aliases: ['active-calls'],
    category: 'call',
    desc: 'List active & ringing calls (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '📡'],
    async run(ctx) {
        const { reply, isOwner, prefix, sock, jid, m } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const active = adapter.getActiveCalls();
        const ringing = adapter.getRinging();
        // Batch 27: library-level state — the adapter's live set and the
        // library's counts can disagree (a stuck manager session), and that
        // mismatch is exactly the Dec 22 `.acall` "max concurrent calls
        // reached (1)" failure. Show the engine entries so the occupying
        // call is visible even when the adapter tracks nothing.
        let engine = null;
        try { engine = adapter.getEngineState?.() || null; } catch {}
        const engineStateById = new Map((engine?.managerCalls || []).map((c) => [c.callId, c]));
        const liveIds = new Set(active.map((c) => c.callId));
        const managerActive = (engine?.managerCalls || []).filter((c) => !c.ended && !c.acceptBlocked);
        const stuck = managerActive.filter((c) => !liveIds.has(c.callId));
        const activeLines = active.length
            ? active.map((c) => {
                const state = engineStateById.get(c.callId)?.state || 'active';
                const dir = c.direction || 'outgoing';
                return `\`${shortId(c.callId)}\` | ${c.isVideo ? '🎥' : '🎙️'} \`${dir}\` · \`${state}\` | \`${String(c.peerJid || '').split('@')[0]}\` (\`${c.durationSec}s\`)${c.isRecording ? ' [REC]' : ''}${c.isSilenced ? ' [SILENT]' : ''}`;
            })
            : ['_No active calls._'];
        const ringLines = ringing.length
            ? ringing.map((o) => `\`${shortId(o.callId)}\` | ${o.isVideo ? '🎥' : '🎙️'} \`incoming\` · \`ringing\` | \`${String(o.jid || '').split('@')[0]}\`${o.canAccept === false ? ' [BLOCKED]' : ''}`)
            : ['_No ringing calls._'];
        const engineLines = engine
            ? (managerActive.length
                ? managerActive.map((c) => `\`${shortId(c.callId)}\` | ${c.isVideo ? '🎥' : '🎙️'} \`${c.direction || '?'}\` · \`${c.state || '?'}\` | \`${String(c.peerJid || '').split('@')[0]}\`${c.acceptBlocked ? ' [BLOCKED]' : ''}${liveIds.has(c.callId) ? '' : ' ⚠️ _not tracked by adapter_'}`)
                : ['_No library calls._'])
            : [];
        const mismatch = engine && (managerActive.length !== active.length || stuck.length > 0)
            ? `\n⚠️ Engine counts \`${managerActive.length}\` active but the adapter tracks \`${active.length}\`${stuck.length ? ` — \`${stuck.length}\` slot(s) may be stuck` : ''}`
            : '';
        const body =
            `╭━━━〔 📞 LIVE CALLS 〕━━━╮\n\n` +
            `*Active:* \`${active.length}\` | *Ringing:* \`${ringing.length}\` | *Engine:* \`${engine?.maxConcurrentCalls ?? '?'} max\`\n\n` +
            `*Active:*\n${activeLines.join('\n')}\n\n` +
            `*Ringing:*\n${ringLines.join('\n')}` +
            (engine ? `\n\n*Engine:*\n${engineLines.join('\n')}${mismatch}` : '') +
            `\n\n${FOOTER}`;
        // Numbered menu (base's `.calls` options, by ringing/active
        // state); the body already ends with the footer, so none is
        // appended.
        return sendNumberedMenu(sock, jid, {
            body, footer: '',
            options: callsOptions(prefix, { ringing: ringing.length > 0, active: active.length > 0 }),
            quoted: m,
        });
    },
};

const accept = {
    name: 'accept',
    aliases: ['answer'],
    category: 'call',
    desc: 'Answer a ringing call (owner only)',
    ownerOnly: true,
    reactEmojis: ['✅', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        try {
            const call = await adapter.acceptOffer(args[0]);
            return reply(`✅ *Accepted:* \`${shortId(call?.callId)}\`\n\n${FOOTER}`);
        } catch (e) {
            return reply(`❌ *Accept error:* ${e.message}\n\n${FOOTER}`);
        }
    },
};

const reject = {
    // V1 adaptation: plain `.reject` already exists in V1
    // (plugins/group-management.js — reject group join requests), so the
    // call reject lives under `.reject-call` here. `.decline` is free
    // and kept as the short alias.
    name: 'reject-call',
    aliases: ['decline'],
    category: 'call',
    desc: 'Reject a ringing call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🚫', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        try {
            await adapter.rejectOffer(args[0]);
            return reply(`🚫 *Call rejected.*\n\n${FOOTER}`);
        } catch (e) {
            return reply(`❌ *Reject error:* ${e.message}\n\n${FOOTER}`);
        }
    },
};

const hangup = {
    name: 'hangup',
    aliases: ['endcall'],
    category: 'call',
    desc: 'Hang up one call, the latest, or all calls (owner only)',
    ownerOnly: true,
    reactEmojis: ['📴', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        if (String(args[0] || '').toLowerCase() === 'all') {
            const n = adapter.getActiveCalls().length;
            if (!n) return reply(`ℹ️ _No active calls to hang up._\n\n${FOOTER}`);
            await adapter.hangup();
            return reply(`📴 *Hung up:* \`${n} call${n === 1 ? '' : 's'}\`\n\n${FOOTER}`);
        }
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ _No active call found._\n\n${FOOTER}`);
        const ok = await adapter.hangup(callId);
        return reply(ok ? `📴 *Hung up:* \`${shortId(callId)}\`\n\n${FOOTER}` : `ℹ️ _No active call found._\n\n${FOOTER}`);
    },
};

const mute = {
    // V1 adaptation: plain `.mute` / `.unmute` already exist in V1
    // (plugins/group-management.js — close/open the group chat), so the
    // call mic toggles live under `.call-mute` / `.call-unmute` here
    // (the names V2 used for its inline forms). No `mute`/`unmute`
    // aliases: those would re-collide in the plugin map.
    name: 'call-mute',
    aliases: [],
    category: 'call',
    desc: 'Mute the mic on a live call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔇', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ _No active call found._\n\n${FOOTER}`);
        const ok = await adapter.mute(callId, true);
        return reply(ok ? `🔇 *Muted:* \`${shortId(callId)}\`\n\n${FOOTER}` : `ℹ️ _No active call found._\n\n${FOOTER}`);
    },
};

const unmute = {
    name: 'call-unmute',
    aliases: [],
    category: 'call',
    desc: 'Unmute the mic on a live call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔊', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ _No active call found._\n\n${FOOTER}`);
        const ok = await adapter.mute(callId, false);
        return reply(ok ? `🔊 *Unmuted:* \`${shortId(callId)}\`\n\n${FOOTER}` : `ℹ️ _No active call found._\n\n${FOOTER}`);
    },
};

const silent = {
    name: 'silent',
    aliases: [],
    category: 'call',
    desc: 'Silence or resume call audio & video (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔕', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const hasId = args[0] && !['on', 'off'].includes(String(args[0]).toLowerCase());
        const callId = hasId ? args[0] : resolveCallId(adapter, []);
        if (!callId) return reply(`ℹ️ _No active call found._\n\n${FOOTER}`);
        const want = hasId ? onOffArg(args, 1) : onOffArg(args, 0);
        const result = await adapter.silent(callId, want === null ? undefined : want);
        if (result === false) return reply(`ℹ️ _No active call found._\n\n${FOOTER}`);
        return reply(`${result ? '🔕 *Silenced:*' : '🔊 *Resumed:*'} \`${shortId(callId)}\`\n\n${FOOTER}`);
    },
};

const upgradeVideo = {
    name: 'upgrade-video',
    aliases: [],
    category: 'call',
    desc: 'Re-assert video on a live call — upgrade audio to video, or re-send the video upgrade when the peer sees no video (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎥', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const ok = await adapter.upgradeToVideo(callId);
        return reply(ok
            ? `🎥 Video upgrade re-sent on call \`${shortId(callId)}\` — _the peer should see the video now._\n\n${FOOTER}`
            : `❌ *Upgrade failed* — _the peer may have rejected it._\n\n${FOOTER}`);
    },
};

const shareScreen = {
    name: 'share-screen',
    aliases: [],
    category: 'call',
    desc: 'Toggle screen-share signaling on a call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🖥️', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const hasId = args[0] && !['on', 'off'].includes(String(args[0]).toLowerCase());
        const callId = hasId ? args[0] : resolveCallId(adapter, []);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const want = hasId ? onOffArg(args, 1) : onOffArg(args, 0);
        const on = want === null ? true : want;
        const ok = await adapter.shareScreen(callId, on);
        return reply(ok
            ? `🖥️ *Screen share:* \`${on ? 'ON' : 'OFF'}\` on \`${shortId(callId)}\`\n\n${FOOTER}`
            : `ℹ️ _No active call found._\n\n${FOOTER}`);
    },
};

const playAudio = {
    name: 'play-audio',
    aliases: [],
    category: 'call',
    desc: 'Load/swap audio into an active call (owner only)',
    ownerOnly: true,
    reactEmojis: ['▶️', '🎙️'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const url = args.find(isUrl);
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        if (!url) return reply(`Usage: \`${prefix}play-audio [callId] <audioUrl>\``);
        await reply(`▶️ Loading & playing audio on \`${shortId(callId)}\`...`);
        try {
            await adapter.playAudio(callId, url);
        } catch (e) {
            return reply(`❌ Audio load failed: ${e.message}`);
        }
    },
};

const playVideo = {
    name: 'play-video',
    aliases: [],
    category: 'call',
    desc: 'Load/swap video into an active call (owner only)',
    ownerOnly: true,
    reactEmojis: ['▶️', '🎥'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const url = args.find(isUrl);
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        if (!url) return reply(`Usage: \`${prefix}play-video [callId] <videoUrl>\``);
        await reply(`🎥 Loading & playing video on \`${shortId(callId)}\`...`);
        try {
            await adapter.playVideo(callId, url);
        } catch (e) {
            return reply(`❌ Video load failed: ${e.message}`);
        }
    },
};

const raiseHand = {
    name: 'raise-hand',
    aliases: [],
    category: 'call',
    desc: 'Raise or lower hand on a call (owner only)',
    ownerOnly: true,
    reactEmojis: ['✋', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const hasId = args[0] && !['on', 'off'].includes(String(args[0]).toLowerCase());
        const callId = hasId ? args[0] : resolveCallId(adapter, []);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const want = hasId ? onOffArg(args, 1) : onOffArg(args, 0);
        const on = want === null ? true : want;
        const ok = await adapter.raiseHand(callId, on);
        return reply(ok
            ? `✋ *Hand ${on ? 'raised' : 'lowered'}:* \`${shortId(callId)}\`\n\n${FOOTER}`
            : `ℹ️ _No active call found._\n\n${FOOTER}`);
    },
};

const reactCall = {
    name: 'react-call',
    aliases: [],
    category: 'call',
    desc: 'Send an in-call emoji reaction (owner only)',
    ownerOnly: true,
    reactEmojis: ['👍', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const emoji = args[args.length - 1] && !/^[0-9a-f]{4,}$/i.test(args[args.length - 1]) ? args[args.length - 1] : null;
        const callId = emoji && args.length > 1 ? args[0] : resolveCallId(adapter, []);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        if (!emoji) return reply(`Usage: \`${prefix}react-call [callId] <emoji>\``);
        const ok = await adapter.react(callId, String(emoji).slice(0, 8));
        return reply(ok
            ? `✅ *Reaction sent:* ${emoji} on \`${shortId(callId)}\`\n\n${FOOTER}`
            : `⚠️ _Reaction not available until the call connects._\n\n${FOOTER}`);
    },
};

export default [calls, accept, reject, hangup, mute, unmute, silent, upgradeVideo, shareScreen, playAudio, playVideo, raiseHand, reactCall];
