// Zero MD features: album messages, channel helpers, call links,
// profile photo, and group calls. Owner-only where the action changes the
// linked account or starts a call.
import { downloadContentFromMessage } from '@dnuzi/baileys';

const HELP = (prefix) => [
    '✨ *ZERO MD FEATURES*',
    '',
    `▫️ \`${prefix}album <image-url> <image-url> [...]\` — send 2-10 images/videos as one album`,
    `▫️ \`${prefix}channel info <channel-jid>\` — channel metadata`,
    `▫️ \`${prefix}channel follow|unfollow <channel-jid>\` — owner`,
    `▫️ \`${prefix}calllink audio|video\` — create a WhatsApp call link (owner)`,
    `▫️ \`${prefix}fullpp\` — reply to an image to set the full bot profile photo, no crop (owner)`,
    `▫️ \`${prefix}gcall\` — group call in this group with saved .tourl media (owner)`,
    `▫️ \`${prefix}features\` — this help`,
].join('\n');

function unwrap(message) {
    let current = message || {};
    for (let i = 0; i < 8; i++) {
        const next = current.ephemeralMessage?.message || current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message || current.documentWithCaptionMessage?.message;
        if (!next) break;
        current = next;
    }
    return current;
}

function quotedImageNode(m) {
    const inner = unwrap(m?.message);
    if (inner.imageMessage) return inner.imageMessage;
    for (const type of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage']) {
        const quoted = inner?.[type]?.contextInfo?.quotedMessage;
        const node = unwrap(quoted)?.imageMessage;
        if (node) return node;
    }
    return null;
}

async function downloadImage(node) {
    const stream = await downloadContentFromMessage(node, 'image');
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > 12 * 1024 * 1024) throw new Error('Profile image exceeds 12 MB.');
        chunks.push(Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) throw new Error('Downloaded image is empty.');
    return buffer;
}

export default {
    name: 'features',
    aliases: ['album', 'channel', 'calllink', 'gcall'],
    category: 'tools',
    desc: 'Zero MD features: album, channel, call link, profile photo, group call',
    ownerOnly: false,

    async run(ctx) {
        const { sock, jid, m, args = [], prefix, reply, isOwner, command } = ctx;
        const action = command === 'features' ? String(args[0] || 'help').toLowerCase() : command;
        const rest = command === 'features' ? args.slice(1) : args;

        try {
            if (action === 'help' || action === 'features') {
                return reply(HELP(prefix));
            }

            if (action === 'album') {
                const urls = rest.filter(value => /^https?:\/\/\S+$/i.test(value));
                if (urls.length < 2 || urls.length > 10 || urls.length !== rest.length) {
                    return reply(`🖼️ *ALBUM*\n\nUsage: \`${prefix}album <url> <url> [...]\`\n2-10 direct image/video URLs.`);
                }
                const album = urls.map(url => /\.(mp4|mov|webm)(\?|$)/i.test(url)
                    ? { video: { url } }
                    : { image: { url } });
                await sock.sendMessage(jid, { album }, { quoted: m });
                return;
            }

            if (action === 'channel') {
                const sub = String(rest[0] || 'info').toLowerCase();
                const channelJid = String(rest[1] || '').trim();
                if (!/^\d+@newsletter$/.test(channelJid)) {
                    return reply(`📢 *CHANNEL*\n\nUsage:\n\`${prefix}channel info <id>@newsletter\`\n\`${prefix}channel follow|unfollow <id>@newsletter\``);
                }
                if (sub === 'info') {
                    const metadata = await sock.newsletterMetadata('jid', channelJid);
                    const thread = metadata?.thread_metadata || {};
                    return reply([
                        '📢 *CHANNEL INFO*',
                        `Name: ${thread.name?.text || thread.name || 'unknown'}`,
                        `Handle: ${thread.handle ? '@' + thread.handle : 'unknown'}`,
                        `Subscribers: ${thread.subscribers_count ?? 'unknown'}`,
                        `JID: ${channelJid}`,
                    ].join('\n'));
                }
                if (sub === 'follow' || sub === 'unfollow') {
                    if (!isOwner) return reply('🔒 Owner only.');
                    if (sub === 'follow') await sock.newsletterFollow(channelJid);
                    else await sock.newsletterUnfollow(channelJid);
                    return reply(`✅ Channel ${sub === 'follow' ? 'followed' : 'unfollowed'}: ${channelJid}`);
                }
                return reply(HELP(prefix));
            }

            if (action === 'calllink') {
                if (!isOwner) return reply('🔒 Owner only.');
                const kind = String(rest[0] || 'audio').toLowerCase() === 'video' ? 'video' : 'audio';
                const token = await sock.createCallLink(kind);
                const base = kind === 'video'
                    ? 'https://call.whatsapp.com/video/'
                    : 'https://call.whatsapp.com/voice/';
                return reply(`📞 *${kind.toUpperCase()} CALL LINK*\n${base}${token}`);
            }


            if (action === 'gcall') {
                if (!isOwner) return reply('🔒 Owner only.');
                if (!jid.endsWith('@g.us')) return reply('👥 Use .gcall inside a group.');
                // HONEST LIMIT: the engine has NO true group-call API, so
                // .gcall is a MULTI-DIAL (see lib/dnuz-voip.js): every
                // group member (except the bot) is dialled as a separate
                // 1:1 call playing the same media. Members do NOT hear
                // each other. The per-member outcome is reported from
                // call.results — members past the concurrent-call capacity
                // are NOT dialled, and the reply says so.
                const url = rest.find(value => /^https?:\/\/\S+$/i.test(value));
                if (!url) {
                    return reply(`👥 *GROUP CALL (MULTI-DIAL)*\n\nUsage: \`${prefix}gcall <audio-or-video-url>\`\nDials every group member (except the bot) as a separate 1:1 call playing the same media — members do NOT hear each other, because the engine has no true group-call API. The call ends when the media finishes.`);
                }
                if (typeof ctx.state?.dialGroup !== 'function') {
                    return reply('⚠️ Group call is unavailable in this runtime. No call was started.');
                }
                await reply('📞 Starting a group multi-dial for this group…');
                const call = await ctx.state.dialGroup(jid, url);
                const results = Array.isArray(call?.results) ? call.results : [];
                const dialled = results.filter(r => r.call).length;
                const total = results.length;
                let text = `✅ Group multi-dial started — ${dialled}/${total} member(s) dialled as separate 1:1 calls.`;
                if (dialled < total) {
                    text += `\n⚠️ ${total - dialled} member(s) were NOT dialled (concurrent-call capacity reached — raise CALL_LIMIT to dial more).`;
                }
                text += '\nℹ️ Members do NOT hear each other — this is a multi-dial, not a true group call.';
                return reply(text);
            }

            return reply(HELP(prefix));
        } catch (error) {
            return reply('❌ Feature failed: ' + String(error?.message || error).slice(0, 240));
        }
    },
};
