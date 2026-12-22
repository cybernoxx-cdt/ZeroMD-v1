// VoIP settings, media, blocklist, stats & help — ported from the WA
// VoIP Bot base (v0.0.2). Owner only.
//
// NOTE on collisions with the bot's inline commands (index.js keeps those):
//   .call [on|off] and bare .call — INLINE (auto-answer master switch,
//     setCallOn + STATUS_TEXT). There is no .call plugin here.
//   .call-menu / .callmenu — aliases of .callhelp here (the base's
//     VoIP menu, 20 options). Was inline (bot main menu) until batch 25;
//     the README lists .call-menu under the VoIP commands.
//   .c-ping — INLINE (ping). No plugin here.
//   .vcall / .acall — INLINE (handleDial). .vcall is the VIDEO call
//     (as before — batch 25 flipped it to voice per the base README;
//     the user redirected Dec 22 ~11:52 and batch 26 reverted it).
//     .videocall/.vidcall are video aliases. In V1 `.vc` is the
//     voicechanger alias, NOT a call alias.
//   .call-mute / .call-silence / .call-react / .call-video — do NOT
//     exist inline in V1. The short .mute / .silent / .upgrade-video
//     forms live in plugins/call-controls.js.
// Auto-answer itself stays index.js-owned (CALL_ON + answerIncoming);
// the mode/delay/blocklist settings below are enforced by the adapter's
// incoming-offer wrapper before an offer ever reaches index.js.
// Settings persist in MongoDB collection zeromd_voip_settings; call
// history in zeromd_voip_calllogs.
import { Button } from '@dnuzi/baileys';
import { getVoipRuntime } from '../lib/dnuz-voip.js';
import { sendNumberedMenu, callHelpSections, callListOptions, callModeSections, FOOTER } from '../lib/call-menus.js';
// Batch 29: per-number auto-answer OFF (.noanswer) — same MongoDB
// namespaced pattern as lib/auto-call.js, same native menu as
// plugins/bconnect.js.
import { addNoAnswerNumber, removeNoAnswerNumber, loadNoAnswerList, isNoAnswerNumber } from '../lib/noanswer.js';
// Batch 26: .set-default reuses the quoted-media download path instead
// of duplicating it.
import { findMedia, downloadMedia, containsViewOnce } from './media-packs.js';
import { saveDefaultCallMedia } from '../lib/media-store.js';

const DNUZ_API_KEY = process.env.DNUZ_API_KEY || '';
const dnuzApiBase = (ctx) => (ctx?.config?.hosts?.dnuzApiBase || process.env.DNUZ_API_BASE || 'https://db.dnuz.top');

// Upload a buffer to DNUZ and return its public URL — the same
// presign → PUT → complete flow as plugins/link.js (.link). A replied
// WhatsApp message has no public URL, so .set-default mints one here;
// the URL (not the bytes) is what the adapter stores, so the default
// survives a restart and a fresh runner. Links expire after 7 days
// (same as .link) — the reply says so.
async function uploadBufferToDnuz(buffer, mime, name, ctx) {
    if (!DNUZ_API_KEY) throw new Error('DNUZ_API_KEY is not set in the hosting environment secrets.');
    const base = dnuzApiBase(ctx);
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + DNUZ_API_KEY };
    const presignResponse = await fetch(base + '/api/presign', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name, size: buffer.length, type: mime }),
        signal: AbortSignal.timeout(30000),
    });
    const presign = await presignResponse.json().catch(() => ({}));
    if (!presignResponse.ok || !presign.uploadUrl || !presign.key || !presign.url) {
        throw new Error(presign.error || `DNUZ presign failed (HTTP ${presignResponse.status})`);
    }
    const uploadResponse = await fetch(presign.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': presign.contentType || mime },
        body: buffer,
        signal: AbortSignal.timeout(120000),
    });
    if (!uploadResponse.ok) throw new Error('DNUZ upload failed: HTTP ' + uploadResponse.status);
    const completeResponse = await fetch(base + '/api/complete', {
        method: 'POST',
        headers,
        body: JSON.stringify({ key: presign.key, name, expires: 7 * 24 * 3600 }),
        signal: AbortSignal.timeout(30000),
    });
    const complete = await completeResponse.json().catch(() => ({}));
    if (!completeResponse.ok || complete.error) {
        throw new Error(complete.error || `DNUZ complete failed (HTTP ${completeResponse.status})`);
    }
    return presign.url;
}

// Batch 30: the footer lives in lib/call-menus.js (one place) and is
// reused here — `ᴩᴏᴡᴇʀᴅ ʙʏ ᴢᴇʀᴏ-ᴍᴅ`, exactly once per message.
const clean = (n) => String(n || '').replace(/[^0-9]/g, '');
const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());
const VALID_MODES = ['both', 'audio', 'video', 'reject', 'ignore'];
const VALID_RES = ['240p', '360p', '480p', '720p', '1080p'];

function needVoip(reply) {
    const adapter = getVoipRuntime();
    if (!adapter) {
        reply('⚠️ VoIP engine is still initializing. Try again in a moment.\n\n' + FOOTER);
        return null;
    }
    return adapter;
}

function resolveTargetJid(ctx, arg) {
    const { m, jid } = ctx;
    if (arg) {
        if (String(arg).includes('@')) return String(arg).trim();
        const num = clean(arg);
        if (num.length >= 6) return `${num}@s.whatsapp.net`;
    }
    // Batch 10: m itself may be absent (a caller without a message) — the
    // old `m.message?.` threw TypeError on undefined m instead of falling
    // through to the usage reply.
    const ctxInfo = m?.message?.extendedTextMessage?.contextInfo;
    if (ctxInfo?.mentionedJid?.[0]) return String(ctxInfo.mentionedJid[0]);
    if (ctxInfo?.participant) return String(ctxInfo.participant);
    if (jid && !jid.endsWith('@g.us')) return jid;
    return null;
}

const MAX_QUICK_REPLY_BUTTONS = 4;

// Send a menu: Button quick replies when the rows fit (<= 4, like
// .bconnect and .mode), a nativeFlow list when they do not (like
// cinesubz promptWithButtons), and a plain-text fallback if both fail.
// Button taps arrive as command text (extractCommandText in index.js),
// so they route back into the plugin as normal commands.
async function sendMenu(ctx, { body, rows, buttonText }) {
    const prefix = ctx.prefix || '.';
    if (rows.length && rows.length <= MAX_QUICK_REPLY_BUTTONS) {
        try {
            const btn = new Button(ctx.sock)
                .setBody(body)
                .setFooter(FOOTER);
            for (const row of rows) btn.reply(row.label, row.id);
            await btn.send(ctx.jid, { quoted: ctx.m });
            return true;
        } catch (e) {
            console.log('[NOANSWER] Quick-reply buttons failed, falling back to list:', e?.message || e);
        }
    }
    if (rows.length) {
        try {
            await ctx.sock.sendMessage(ctx.jid, {
                text: body,
                footer: FOOTER,
                nativeFlow: [{
                    text: buttonText || 'Select',
                    sections: [{ title: 'OPTIONS', rows: rows.map((r) => ({
                        title: r.label, id: r.id, rowId: r.id, description: r.description || '',
                    })) }],
                }],
            }, { quoted: ctx.m });
            return true;
        } catch (e) {
            console.log('[NOANSWER] Native list failed, falling back to text:', e?.message || e);
        }
    }
    try {
        const lines = rows.map((r, i) => `${i + 1}. ${r.label}${r.description ? ' — ' + r.description : ''}`);
        await ctx.sock.sendMessage(ctx.jid, {
            text: `${body}\n\n${lines.join('\n')}\n\nReply with \`${prefix}noanswer <number>\` to pick one.\n\n${FOOTER}`,
        }, { quoted: ctx.m });
        return true;
    } catch {
        return false;
    }
}

const callStatus = {
    name: 'call-status',
    aliases: [],
    category: 'call',
    desc: 'Show VoIP / auto-answer status (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '📊'],
    async run(ctx) {
        const { reply, isOwner, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const s = adapter.getSettings();
        const active = adapter.getActiveCalls().length;
        const ringing = adapter.getRinging().length;
        return reply(
            `╭━━━〔 📞 CALL STATUS 〕━━━╮\n\n` +
            `*Auto Call:* ${state?.callOn ? '🟢 `ON`' : '🔴 `OFF`'}\n` +
            `*Mode:* \`${s.callMode}\` | *Res:* \`${s.resolution}\`\n` +
            `*Loop Media:* \`${s.loopMedia ? 'ON' : 'OFF'}\`\n` +
            `*Answer Delay:* \`${s.answerDelaySec}s\`\n` +
            `*Auto Record:* \`${s.autoRecord ? 'ON' : 'OFF'}\` (\`${s.recordSendTo}\`)\n` +
            `*Active:* \`${active}\` | *Ringing:* \`${ringing}\`\n` +
            `*Blocked:* \`${s.blocklist.length} numbers\`\n\n${FOOTER}`
        );
    },
};

const callMode = {
    name: 'call-mode',
    aliases: [],
    category: 'call',
    desc: 'Choose incoming call handling mode (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎛️', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner, sock, jid, m } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const mode = String(args[0] || '').toLowerCase();
        if (!VALID_MODES.includes(mode)) {
            const s = adapter.getSettings();
            const body =
                `╭━━━〔 📞 CALL MODE 〕━━━╮\n\n` +
                `*Current:* \`${s.callMode}\`\n\n` +
                `*Modes:* ${VALID_MODES.map((m) => `\`${m}\``).join(' ')}\n` +
                `\`both\` — _answer audio & video calls_\n` +
                `\`audio\` — _answer voice calls only_\n` +
                `\`video\` — _answer video calls only_\n` +
                `\`reject\` — _auto-reject incoming calls_\n` +
                `\`ignore\` — _leave incoming calls ringing_\n\n` +
                `_Usage: \`${prefix}call-mode <mode>\`_\n\n${FOOTER}`;
            // Numbered menu (base's `.call-mode` no-arg options); the
            // body already ends with the footer, so none is appended.
            return sendNumberedMenu(sock, jid, { body, footer: '', sections: callModeSections(prefix), quoted: m });
        }
        adapter.configure({ callMode: mode });
        return reply(`✅ *Call mode:* \`${mode}\`\n\n${FOOTER}`);
    },
};

const callRes = {
    name: 'call-res',
    aliases: [],
    category: 'call',
    desc: 'Set default video call resolution (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎥', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const res = String(args[0] || '').toLowerCase();
        if (!VALID_RES.includes(res)) {
            const s = adapter.getSettings();
            return reply(`Usage: \`${prefix}call-res <${VALID_RES.join('|')}>\`\n*Current:* \`${s.resolution}\``);
        }
        adapter.configure({ resolution: res });
        return reply(`🎥 *Default video resolution:* \`${res}\`\n\n${FOOTER}`);
    },
};

const callLoop = {
    name: 'call-loop',
    aliases: [],
    category: 'call',
    desc: 'Loop media playback in calls (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔁', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const sub = String(args[0] || '').toLowerCase();
        if (!['on', 'off'].includes(sub)) {
            const s = adapter.getSettings();
            return reply(`Usage: \`${prefix}call-loop <on|off>\`\n*Current:* \`${s.loopMedia ? 'ON' : 'OFF'}\``);
        }
        const s = adapter.configure({ loopMedia: sub === 'on' });
        return reply(`🔁 *Loop media:* \`${s.loopMedia ? 'ON' : 'OFF'}\`\n\n${FOOTER}`);
    },
};

const callDelay = {
    name: 'call-delay',
    aliases: [],
    category: 'call',
    desc: 'Set auto-answer delay in seconds (owner only)',
    ownerOnly: true,
    reactEmojis: ['⏳', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const sec = Number(args[0]);
        if (Number.isNaN(sec) || sec < 0 || sec > 30) {
            const s = adapter.getSettings();
            return reply(`Usage: \`${prefix}call-delay <0-30>\`\n*Current:* \`${s.answerDelaySec}s\``);
        }
        const s = adapter.configure({ answerDelaySec: Math.round(sec) });
        return reply(`⏳ *Auto-answer delay:* \`${s.answerDelaySec}s\`\n\n${FOOTER}`);
    },
};

const setAudio = {
    name: 'set-audio',
    aliases: [],
    category: 'call',
    desc: 'Set & preload the default audio URL (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎵', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        if (!args[0] || !isUrl(args[0])) return reply(`Usage: \`${prefix}set-audio <https://...>\``);
        await reply('⏳ Downloading & verifying audio...');
        try {
            await adapter.preloadMedia(args[0], 'audio');
        } catch (e) {
            return reply(`⚠️ Preload failed, URL not saved: ${e.message}\n\n${FOOTER}`);
        }
        adapter.configure({ audioUrl: args[0] });
        return reply(`✅ *Default audio updated & cached!*\n🔗 ${args[0]}\n\n${FOOTER}`);
    },
};

const setVideo = {
    name: 'set-video',
    aliases: [],
    category: 'call',
    desc: 'Set & preload the default video URL (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎥', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        if (!args[0] || !isUrl(args[0])) return reply(`Usage: \`${prefix}set-video <https://...>\``);
        await reply('⏳ Downloading & verifying video...');
        try {
            await adapter.preloadMedia(args[0], 'video');
        } catch (e) {
            return reply(`⚠️ Preload failed, URL not saved: ${e.message}\n\n${FOOTER}`);
        }
        adapter.configure({ videoUrl: args[0] });
        return reply(`✅ *Default video updated & cached!*\n🔗 ${args[0]}\n\n${FOOTER}`);
    },
};

const setDefault = {
    name: 'set-default',
    aliases: [],
    category: 'call',
    desc: 'Set the session default call media: reply to audio/video, or audio|video <url> (owner only)',
    ownerOnly: true,
    reactEmojis: ['💾', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner, m, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const sub = String(args[0] || '').toLowerCase();

        // URL form: .set-default audio|video <url> — the same path as
        // .set-audio/.set-video (preload + verify, then configure the
        // SAME audioUrl/videoUrl keys, per-session since batch 26).
        // .set-default is a unified front-end over those keys, not a
        // second store: the dial path (resolveDialMedia) and incoming
        // calls (answerIncoming) already read them.
        if (sub === 'audio' || sub === 'video') {
            const url = args[1];
            if (!url || !isUrl(url)) return reply(`Usage: \`${prefix}set-default ${sub} <https://...>\``);
            await reply(`⏳ Downloading & verifying ${sub}...`);
            try {
                await adapter.preloadMedia(url, sub);
            } catch (e) {
                return reply(`⚠️ Preload failed, URL not saved: ${e.message}\n\n${FOOTER}`);
            }
            adapter.configure({ [sub === 'audio' ? 'audioUrl' : 'videoUrl']: url });
            return reply(`✅ *Default ${sub} updated & cached!*\n🔗 ${url}\n\n${FOOTER}`);
        }
        if (sub) return reply(
            `_Usage: \`${prefix}set-default audio|video <https://...>\`_\n` +
            `_Or reply to audio / video and send \`${prefix}set-default\`_\n\n${FOOTER}`
        );

        // Reply form: bare .set-default on a replied (or own) audio /
        // voice note / video saves it as this session's default.
        // No media quoted: show the current default + usage instead.
        if (containsViewOnce(m?.message)) return reply('🔒 .set-default is not supported for View Once media. Ask the sender to share it again as normal media.');
        const find = typeof ctx.findMedia === 'function' ? ctx.findMedia : findMedia;
        const found = find(ctx);
        if (!found) {
            // An image was replied to: say so plainly instead of showing
            // the bare form (same rule as .tourl).
            const own = ctx.m?.message || {};
            const quotedMsg = own?.extendedTextMessage?.contextInfo?.quotedMessage;
            if (own?.imageMessage || quotedMsg?.imageMessage) {
                return reply('❌ Image files cannot be used as call media. Reply to audio / video and send `.set-default`.');
            }
            const s = adapter.getSettings();
            return reply(
                `╭━━━〔 💾 DEFAULT CALL MEDIA 〕━━━╮\n\n` +
                `_Default Call Media for this session._\n\n` +
                `*Audio:* ${s.audioUrl || '`(not set)`'}\n\n` +
                `*Video:* ${s.videoUrl || '`(not set)`'}\n\n` +
                `*Set it:*\n` +
                `▫️ _Reply to audio / video and send_ \`${prefix}set-default\`\n` +
                `▫️ \`${prefix}set-default audio <url>\`\n` +
                `▫️ \`${prefix}set-default video <url>\`\n\n${FOOTER}`
            );
        }
        const mime = found.node?.mimetype || '';
        const kind = found.type === 'video' ? 'video'
            : found.type === 'audio' ? 'audio'
            : /^audio\//i.test(mime) ? 'audio'
            : /^video\//i.test(mime) ? 'video'
            : null;
        if (!kind) return reply('❌ Only audio and video media can be the default call media. Image files cannot be used as call media.');
        // Test seam (same pattern as .saudio's ctx.downloadMedia): the
        // test stub receives the found media object, like downloadMedia.
        const download = typeof ctx.downloadMedia === 'function' ? ctx.downloadMedia : downloadMedia;
        let buffer;
        try {
            buffer = await download(found);
        } catch (e) {
            return reply(`⚠️ Media download failed: ${e?.message || 'unknown error'}`);
        }
        const name = String(found.node?.fileName || `whatsapp-${Date.now()}.${kind === 'video' ? 'mp4' : 'ogg'}`).slice(0, 150);
        const mediaMime = mime || (kind === 'video' ? 'video/mp4' : 'audio/ogg');
        // Primary: mint a durable public URL (same presign flow as .link)
        // and cache the bytes locally (batch 11: file.dnuz.top 403s the
        // runner intermittently on download). Fallback: local per-session
        // file — works for this bot runtime only, and the reply says so.
        let url = '';
        let local = false;
        try {
            url = await uploadBufferToDnuz(buffer, mediaMime, name, ctx);
            try { adapter.registerCachedMedia?.(url, buffer, kind); } catch {}
        } catch (e) {
            const saved = saveDefaultCallMedia(buffer, mediaMime, name, state?.sessionKey);
            url = saved.file;
            local = true;
        }
        try {
            await adapter.preloadMedia(url, kind);
        } catch (e) {
            return reply(`⚠️ Preload failed, default not saved: ${e.message}\n\n${FOOTER}`);
        }
        adapter.configure({ [kind === 'audio' ? 'audioUrl' : 'videoUrl']: url });
        return reply(
            `✅ *Default ${kind} updated & cached!*\n🔗 ${url}\n` +
            (local
                ? `\n_⚠️ Upload failed, saved locally for this bot runtime — re-set it after a restart or a new push._\n\n${FOOTER}`
                : `\n_Link expires in 7 days — re-set it after that, or use \`${prefix}set-${kind} <url>\` with a permanent link._\n\n${FOOTER}`)
        );
    },
};

const callMedia = {
    name: 'call-media',
    aliases: [],
    category: 'call',
    desc: 'Show active call media URLs (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎵', '📞'],
    async run(ctx) {
        const { reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const s = adapter.getSettings();
        const cache = adapter.getMediaCacheStatus();
        const cacheLines = cache.map((c) => {
            if (!c.url) return `• \`${c.kind}\` — \`(not set)\``;
            return `• \`${c.kind}\` — ${c.cached ? `✅ \`cached (${(c.sizeBytes / 1024).toFixed(0)} KB on disk)\`` : '⬇️ `downloads at dial time`'}`;
        }).join('\n');
        return reply(
            `╭━━━〔 🎵 CALL MEDIA 〕━━━╮\n\n` +
            `*Audio:* ${s.audioUrl || '`(not set)`'}\n\n` +
            `*Video:* ${s.videoUrl || '`(not set)`'}\n\n` +
            `*Cache:*\n${cacheLines}\n\n` +
            `*Loop:* \`${s.loopMedia ? 'ON' : 'OFF'}\` | *Res:* \`${s.resolution}\`\n\n${FOOTER}`
        );
    },
};

const callBlock = {
    name: 'call-block',
    aliases: [],
    category: 'call',
    desc: 'Block a caller (auto-reject) (owner only)',
    ownerOnly: true,
    reactEmojis: ['🚫', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const target = resolveTargetJid(ctx, args[0]);
        const num = clean(target);
        if (!num) return reply(`Usage: \`${prefix}call-block <number>\` (or reply/mention)`);
        adapter.block(num);
        return reply(`🚫 *Blocked:* \`${num}\`\n_Calls from this number are auto-rejected._\n\n${FOOTER}`);
    },
};

const callUnblock = {
    name: 'call-unblock',
    aliases: [],
    category: 'call',
    desc: 'Unblock a caller (owner only)',
    ownerOnly: true,
    reactEmojis: ['✅', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const target = resolveTargetJid(ctx, args[0]);
        const num = clean(target);
        if (!num) return reply(`Usage: \`${prefix}call-unblock <number>\``);
        adapter.unblock(num);
        return reply(`✅ *Unblocked:* \`${num}\`\n\n${FOOTER}`);
    },
};

const callBlocklist = {
    name: 'call-blocklist',
    aliases: [],
    category: 'call',
    desc: 'Show all blocked numbers (owner only)',
    ownerOnly: true,
    reactEmojis: ['🚫', '📞'],
    async run(ctx) {
        const { reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const list = adapter.getBlocklist();
        return reply(
            `╭━━━〔 🚫 BLOCKED NUMBERS 〕━━━╮\n\n` +
            `*Total:* \`${list.length}\`\n\n` +
            (list.length ? list.map((n, i) => `${i + 1}. \`${n}\``).join('\n') : '_No blocked numbers._') +
            `\n\n${FOOTER}`
        );
    },
};

// .noanswer — per-number auto-answer OFF (batch 29, owner only).
//
//   .noanswer              — native menu of the numbers with
//                            auto-answer OFF on THIS session
//   .noanswer <number>     — ON / OFF buttons for that number
//   .noanswer <number> on  — auto-answer this number again
//   .noanswer <number> off — do NOT auto-answer this number
//
// OFF means the call rings unanswered (ignored) — NOT rejected. That
// is the difference from .call-block (auto-reject, adapter blocklist,
// enforced before index.js ever sees the offer). A blocked number
// never reaches the noanswer gate, so block takes precedence.
// The list is saved per session in MongoDB (`autoAnswerOff:<session>`
// in lib/noanswer.js) and takes effect immediately, no restart.
const noAnswer = {
    name: 'noanswer',
    aliases: [],
    category: 'call',
    desc: 'Turn auto-answer OFF for a number (owner only)',
    ownerOnly: true,
    reactEmojis: ['📵', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const sessionKey = state?.sessionKey || '';
        // Number: a typed arg must be a valid number on its own — an
        // invalid arg must NOT silently fall back to the chat JID
        // (resolveTargetJid would return the owner's JID for garbage,
        // and `.noanswer abc off` would then switch off the OWNER).
        // Reply/mention support applies only when no number is typed.
        const num = args[0] ? clean(args[0]) : clean(resolveTargetJid(ctx, undefined));

        // .noanswer <number> on|off — save the choice, text confirmation.
        if (args.length >= 2) {
            const action = String(args[1] || '').toLowerCase();
            if (!num || num.length < 10 || num.length > 15) {
                return reply(`Usage: \`${prefix}noanswer <number> on|off\`\n\n${FOOTER}`);
            }
            if (action !== 'on' && action !== 'off') {
                return reply(`Usage: \`${prefix}noanswer <number> on|off\`\n\n${FOOTER}`);
            }
            const res = action === 'off'
                ? await addNoAnswerNumber(sessionKey, num)
                : await removeNoAnswerNumber(sessionKey, num);
            if (!res.ok) return reply(`Usage: \`${prefix}noanswer <number> on|off\`\n\n${FOOTER}`);
            const warn = res.verified ? '' : '\n\n⚠️ *Save not verified* — applies to this run, but a restart may restore the old list. Run it again.';
            return reply(action === 'off'
                ? `📵 *Auto-answer:* \`OFF\` for \`+${num}\`\n_Calls from this number will ring unanswered._${warn}\n\n${FOOTER}`
                : `✅ *Auto-answer:* \`ON\` for \`+${num}\`\n_Calls from this number will be answered again._${warn}\n\n${FOOTER}`);
        }

        // .noanswer <number> — ON/OFF buttons for that number.
        if (args.length === 1) {
            if (!num || num.length < 10 || num.length > 15) {
                return reply(`Usage: \`${prefix}noanswer <number>\`\n\n${FOOTER}`);
            }
            const off = isNoAnswerNumber(num);
            const body = [
                '╭━━━〔 📵 AUTO-ANSWER 〕━━━╮',
                '',
                `*Number:* \`+${num}\``,
                `*Current:* \`${off ? 'OFF' : 'ON'}\``,
                off ? '_Calls ring unanswered._' : '_Calls are auto-answered._',
                '',
                '_Pick ON or OFF below._',
            ].join('\n');
            const rows = [
                { label: '✅ ON', description: 'Auto-answer this number', id: `${prefix}noanswer ${num} on` },
                { label: '❌ OFF', description: 'Do not auto-answer this number', id: `${prefix}noanswer ${num} off` },
                { label: '◀ Back', description: 'Back to the no-answer list', id: `${prefix}noanswer` },
            ];
            await sendMenu(ctx, { body, rows, buttonText: '📋 ON / OFF' });
            return;
        }

        // .noanswer — list menu for this session.
        const list = await loadNoAnswerList(sessionKey);
        if (!list.length) {
            return reply(
                `╭━━━〔 📵 NO-ANSWER LIST 〕━━━╮\n\n` +
                `*Total:* \`0\`\n\n` +
                '_No numbers with auto-answer off._\n\n' +
                `_Usage: \`${prefix}noanswer <number>\` — pick ON/OFF for that number, or \`${prefix}noanswer <number> off\` to turn it off directly._\n\n${FOOTER}`
            );
        }
        const body = [
            '╭━━━〔 📵 AUTO-ANSWER OFF 〕━━━╮',
            '',
            `*Total:* \`${list.length}\``,
            '_These numbers ring unanswered on this session. Tap one to turn auto-answer back ON._',
            '',
            ...list.map((n) => `• \`+${n}\` — *OFF*`),
        ].join('\n');
        const rows = list.map((n) => ({
            label: `+${n} — OFF`,
            description: 'Tap to turn auto-answer ON',
            id: `${prefix}noanswer ${n}`,
        }));
        await sendMenu(ctx, { body, rows, buttonText: '📋 Select a number' });
    },
};

const callStats = {
    name: 'call-stats',
    aliases: [],
    category: 'call',
    desc: 'View call statistics (owner only)',
    ownerOnly: true,
    reactEmojis: ['📊', '📞'],
    async run(ctx) {
        const { reply, isOwner, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const stats = await adapter.getStats();
        const t = stats.totals;
        return reply(
            `╭━━━〔 📊 CALL STATISTICS 〕━━━╮\n\n` +
            (t
                ? `📞 *Total logged:* \`${t.total}\`\n📥 *Incoming:* \`${t.incoming}\` | 📤 *Outgoing:* \`${t.outgoing}\`\n🎙️ *Audio:* \`${t.audio}\` | 🎥 *Video:* \`${t.video}\`\n🚫 *Rejected:* \`${t.rejected}\`\n`
                : `📞 *Total logged:* \`${stats.total}\` _(this session)_\n📥 *Incoming:* \`${stats.incoming}\` | 📤 *Outgoing:* \`${stats.outgoing}\`\n🎙️ *Audio:* \`${stats.audio}\` | 🎥 *Video:* \`${stats.video}\`\n🚫 *Rejected:* \`${stats.rejected}\`\n`) +
            `⚡ *This session:* \`${stats.total}\` calls (\`${stats.totalDurationSec}s\`)\n` +
            `📡 *Active now:* \`${stats.activeCalls}\` | *Blocked:* \`${stats.blocklistCount}\`\n` +
            `🗄️ *DB:* \`${state?.dbConnected ? 'connected' : 'offline (session stats only)'}\`\n\n${FOOTER}`
        );
    },
};

const callLog = {
    name: 'call-log',
    aliases: [],
    category: 'call',
    desc: 'View recent call history (owner only)',
    ownerOnly: true,
    reactEmojis: ['🧾', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const limit = Math.max(1, Math.min(20, Number(args[0]) || 8));
        const logs = await adapter.getHistory(limit);
        if (!logs.length) return reply(`_No call logs yet._\n\n${FOOTER}`);
        const lines = logs.map((l, i) => {
            const icon = l.direction === 'outgoing' ? '📤' : '📥';
            const type = l.isVideo ? '🎥' : '🎙️';
            const num = clean(l.peerJid) || l.peerJid;
            return `${i + 1}. ${icon}${type} \`${num}\` — *${l.status}* (\`${l.durationSec || 0}s\`)`;
        });
        return reply(`╭━━━〔 🧾 RECENT CALLS 〕━━━╮\n\n*Total:* \`${logs.length}\`\n\n${lines.join('\n')}\n\n${FOOTER}`);
    },
};

const callList = {
    name: 'call-list',
    aliases: ['clist', 'call-cmds'],
    category: 'call',
    desc: 'Full list of VoIP commands (owner only)',
    ownerOnly: true,
    reactEmojis: ['📋', '📞'],
    async run(ctx) {
        const { prefix, reply, isOwner, sock, jid, m } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const body =
            `╭━━━〔 📋 ALL CALL COMMANDS 〕━━━╮\n\n` +
            `*Outbound Voice & Video*\n` +
            `\`${prefix}vcall <number>\` — _Place a video call_\n` +
            `\`${prefix}acall <number>\` — _Place a voice call_\n` +
            `\`${prefix}vcall-play <num> <url>\` — _Voice call with custom audio URL_\n` +
            `\`${prefix}vidcall-play <num> <url>\` — _Video call with custom video URL_\n` +
            `\`${prefix}call-many <n1,n2,...> [url]\` — _Dial multiple numbers at once_\n` +
            `\`${prefix}call-link [audio|video]\` — _Create a WhatsApp call link_\n` +
            `\`${prefix}gcall <url>\` — _Call group members (multi-dial, in a group)_\n\n` +
            `*Active Call Controls*\n` +
            `\`${prefix}calls\` — _List active & ringing calls_\n` +
            `\`${prefix}accept [id]\` / \`${prefix}reject-call [id]\` — _Answer or decline_\n` +
            `\`${prefix}hangup [id|all]\` — _End one, latest, or all calls_\n` +
            `\`${prefix}call-mute [id]\` / \`${prefix}call-unmute [id]\` — _Toggle mic_\n` +
            `\`${prefix}silent [id] [on|off]\` — _Silence/resume call audio & video_\n` +
            `\`${prefix}upgrade-video [id]\` — _Re-send the video upgrade (peer sees no video)_\n` +
            `\`${prefix}share-screen [id] <on|off>\` — _Toggle screen share flag_\n` +
            `\`${prefix}play-audio [id] <url>\` — _Swap audio in active call_\n` +
            `\`${prefix}play-video [id] <url>\` — _Swap video in active call_\n` +
            `\`${prefix}raise-hand [id] <on|off>\` — _Raise/lower hand_\n` +
            `\`${prefix}react-call [id] <emoji>\` — _Send in-call emoji reaction_\n\n` +
            `*Recording & Settings*\n` +
            `\`${prefix}record [id]\` / \`${prefix}stoprec [id]\` — _Manual record & send_\n` +
            `\`${prefix}autorec <on|off>\` — _Auto-record calls_\n` +
            `\`${prefix}rec-to <owner|chat>\` — _Where recordings are sent_\n` +
            `\`${prefix}recs [limit]\` — _List saved recordings_\n` +
            `\`${prefix}call [on|off]\` — _Toggle auto-answer_\n` +
            `\`${prefix}call-mode <both|audio|video|reject|ignore>\`\n` +
            `\`${prefix}call-res <240p|360p|480p|720p|1080p>\`\n` +
            `\`${prefix}call-loop <on|off>\` — _Loop playback_\n` +
            `\`${prefix}call-delay <0-30>\` — _Delay before auto-answer_\n\n` +
            `*Media, Stats & Blocklist*\n` +
            `\`${prefix}set-audio <url>\` / \`${prefix}set-video <url>\`\n` +
            `\`${prefix}set-default\` — _Set the default call media (reply to audio/video, or audio|video <url>)_\n` +
            `\`${prefix}call-media\` — _Current media URLs_\n` +
            `\`${prefix}call-stats\` / \`${prefix}call-log [limit]\`\n` +
            `\`${prefix}call-block <num>\` / \`${prefix}call-unblock <num>\` / \`${prefix}call-blocklist\`\n` +
            `\`${prefix}call-status\` — _VoIP status_\n` +
            `\`${prefix}c-ping\` — _Processing speed & uptime_\n\n${FOOTER}`;
        // Numbered menu (base's `.call-list` 3 options); the body already
        // ends with the footer, so none is appended.
        return sendNumberedMenu(sock, jid, { body, footer: '', options: callListOptions(prefix), quoted: m });
    },
};

const callHelp = {
    name: 'callhelp',
    aliases: ['call-help', 'cmenu', 'call-menu', 'callmenu'],
    category: 'call',
    desc: 'VoIP menu & status (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '〹'],
    async run(ctx) {
        const { prefix, reply, isOwner, state, sock, jid, m } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const s = adapter.getSettings();
        const active = adapter.getActiveCalls().length;
        const ringing = adapter.getRinging().length;
        const body =
            `╭━━━〔 📞 CALL MENU 〕━━━╮\n\n` +
            `*Status*\n` +
            `*Auto Call:* ${state?.callOn ? '🟢 `ON`' : '🔴 `OFF`'}\n` +
            `*Mode:* \`${s.callMode}\` | *Res:* \`${s.resolution}\`\n` +
            `*Loop:* \`${s.loopMedia ? 'ON' : 'OFF'}\` | *Delay:* \`${s.answerDelaySec}s\`\n` +
            `*Auto Rec:* \`${s.autoRecord ? 'ON' : 'OFF'}\` (\`${s.recordSendTo}\`)\n` +
            `*Engine:* \`@dnuzi/baileys\`\n` +
            `*Active:* \`${active}\` | *Ringing:* \`${ringing}\`\n\n` +
            `*Voice & Video Calls*\n` +
            `\`${prefix}vcall <num>\` — _video call_\n` +
            `\`${prefix}acall <num>\` — _voice call_\n` +
            `\`${prefix}vcall-play <num> <url>\` — _voice call with custom audio_\n` +
            `\`${prefix}vidcall-play <num> <url>\` — _video call with custom video_\n` +
            `\`${prefix}call-many <n1,n2,...> [url]\` — _dial several numbers at once_\n` +
            `\`${prefix}call-link [audio|video]\` — _create a WhatsApp call link_\n` +
            `\`${prefix}gcall <url>\` — _call group members (multi-dial, in a group)_\n\n` +
            `*Active Call Controls*\n` +
            `\`${prefix}calls\` — _list active & ringing calls_\n` +
            `\`${prefix}accept [id]\` — _answer a ringing call_\n` +
            `\`${prefix}reject-call [id]\` — _decline a ringing call_\n` +
            `\`${prefix}hangup [id|all]\` — _end one, latest, or all calls_\n` +
            `\`${prefix}call-mute [id]\` — _mute the mic in a call_\n` +
            `\`${prefix}call-unmute [id]\` — _unmute the mic in a call_\n` +
            `\`${prefix}silent [id] <on|off>\` — _silence / resume call audio & video_\n` +
            `\`${prefix}upgrade-video [id]\` — _re-send the video upgrade on a live call_\n` +
            `\`${prefix}share-screen [id] <on|off>\` — _toggle screen share flag_\n` +
            `\`${prefix}play-audio [id] <url>\` — _swap audio in an active call_\n` +
            `\`${prefix}play-video [id] <url>\` — _swap video in an active call_\n` +
            `\`${prefix}raise-hand [id] <on|off>\` — _raise / lower hand_\n` +
            `\`${prefix}react-call [id] <emoji>\` — _send an in-call emoji reaction_\n\n` +
            `*Auto Call*\n` +
            `\`${prefix}call <on|off>\` — _auto-answer incoming calls_\n` +
            `\`${prefix}call-status\` — _VoIP status_\n` +
            `\`${prefix}call-list\` — _all call commands_\n\n` +
            `*Modes*\n` +
            `\`${prefix}call-mode <both|audio|video|reject|ignore>\` — _how incoming calls are handled_\n` +
            `\`${prefix}call-res <240p|360p|480p|720p|1080p>\` — _default video resolution_\n` +
            `\`${prefix}call-loop <on|off>\` — _loop media playback_\n` +
            `\`${prefix}call-delay <0-30>\` — _delay before auto-answer (seconds)_\n\n` +
            `*Media & Recording*\n` +
            `\`${prefix}set-audio <url>\` — _set & preload the default audio_\n` +
            `\`${prefix}set-video <url>\` — _set & preload the default video_\n` +
            `\`${prefix}set-default\` — _set the default call media (reply to audio/video, or audio|video <url>)_\n` +
            `\`${prefix}call-media\` — _current media URLs_\n` +
            `\`${prefix}record [id]\` — _manually record a call_\n` +
            `\`${prefix}stoprec [id]\` — _stop recording & send it_\n` +
            `\`${prefix}autorec <on|off>\` — _auto-record calls_\n` +
            `\`${prefix}rec-to <owner|chat>\` — _where recordings are sent_\n` +
            `\`${prefix}recs [limit]\` — _list saved recordings_\n\n` +
            `*Logs & Blocking*\n` +
            `\`${prefix}call-stats\` — _call statistics_\n` +
            `\`${prefix}call-log [limit]\` — _recent calls_\n` +
            `\`${prefix}call-block <num>\` — _block a caller (auto-reject)_\n` +
            `\`${prefix}call-unblock <num>\` — _unblock a caller_\n` +
            `\`${prefix}call-blocklist\` — _blocked numbers_\n` +
            `\`${prefix}c-ping\` — _processing speed & uptime_\n\n${FOOTER}`;
        // Numbered menu (base's `.call-menu` 20 options, 4 sections);
        // the body already ends with the footer, so none is appended.
        return sendNumberedMenu(sock, jid, { body, footer: '', sections: callHelpSections(prefix), quoted: m });
    },
};

export default [callStatus, callMode, callRes, callLoop, callDelay, setAudio, setVideo, setDefault, callMedia, callBlock, callUnblock, callBlocklist, noAnswer, callStats, callLog, callList, callHelp];
