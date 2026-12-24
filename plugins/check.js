// .check — WhatsApp number ban / status checker
// Primary path (fast, low-risk): in-socket probes over the bot's own session —
//   batched sock.onWhatsApp() (registry) + sock.getUSyncDevices() (identity keys)
//   + the public api.whatsapp.com send page (profile photo/name).
// Ground truth: the v2/exist registration endpoint via lib/check-status.js
// (checkStatusWA — registration-endpoint only, using the ported
// mobileRegisterExists / parsePhoneNumberParts in lib/dnuz-compat.js).
// No GraphQL ban lookup: the GraphQL appeal-status lookup was REMOVED at the
// user's word (Dec 17) and must never be re-added — for a banned number the
// ban DATE and appeal STATUS are therefore not available, only the banned
// verdict + violation type. The probes alone CANNOT tell banned from active
// (a banned number can still show exists:true, live device keys and a public
// profile), so a verdict from the endpoint is high confidence and a
// probes-only verdict is always low confidence, said plainly.
// Usage:  .check 94771234567     |     .check 94771234567,94777654321   (up to 10)
import { checkStatusWA } from '../lib/check-status.js';

const MAX_NUMBERS = 10;

// --- Caching / throttling (replaces the old global 30s cooldown) ---
// Per-number result cache: banned 24h, active 6h, errors 10 min.
const resultCache = new Map(); // digits -> { at, ttlMs, result }
const inflight = new Map(); // digits -> Promise
const senderCooldown = new Map(); // sender -> last check at
const SENDER_COOLDOWN_MS = 10000;

// Public send page: active numbers show a real name + profile photo,
// banned numbers show the generic page. Plain public fetch, no auth.
async function sendPageProfile(digits) {
    try {
        const res = await fetch(`https://api.whatsapp.com/send?phone=${digits}`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36' },
            signal: AbortSignal.timeout(8000),
        });
        const html = await res.text();
        const title = (html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || '';
        const image = (html.match(/<meta property="og:image" content="([^"]*)"/) || [])[1] || '';
        const hasPhoto = /pps\.whatsapp\.net|pp\.whatsapp\.net/.test(image);
        const hasName = title && !/^(Share on WhatsApp|WhatsApp)$/i.test(title.trim());
        return { hasPhoto, hasName, title };
    } catch { return { hasPhoto: false, hasName: false, title: '' }; }
}

async function checkNumber(sock, digits) {
    const cached = resultCache.get(digits);
    if (cached && Date.now() - cached.at < cached.ttlMs) {
        return { ...cached.result, cached: true };
    }
    if (inflight.has(digits)) return inflight.get(digits);
    const job = (async () => {
        const jid = digits + '@s.whatsapp.net';
        const out = { number: '+' + digits, status: 'error', detail: '', ban: null, confidence: '' };
        let exists = null, devices = 0;
        try {
            const [onWa, devs, page] = await Promise.all([
                sock?.onWhatsApp?.(jid).catch(() => null),
                sock?.getUSyncDevices?.([jid], true, false).catch(() => null),
                sendPageProfile(digits),
            ]);
            exists = Array.isArray(onWa) ? Boolean(onWa[0]?.exists) : null;
            devices = Array.isArray(devs) ? devs.length : 0;
            // Ground truth first: the probes CANNOT tell banned from active —
            // a permanently banned number can still show exists:true, live
            // device keys and a public profile. Only the registration
            // endpoint decides a banned verdict, so it decides every
            // verdict when it answers (cached per number, so volume stays low).
            let second = null;
            try {
                second = await checkStatusWA(digits);
            } catch (e) {
                second = { status: 'error', detail: e?.message || 'registration check failed' };
            }
            if (second.status === 'banned') {
                const info = second.banInfo || {};
                out.status = 'banned';
                out.confidence = 'high';
                out.ban = {
                    type: 'unknown',
                    violation: info.violationType || null,
                    canAppeal: info.canAppeal !== false,
                    date: null,
                    appeal: null,
                };
            } else if (second.status === 'active') {
                out.status = 'active';
                out.confidence = 'high';
                out.detail = 'Confirmed by registration endpoint.';
            } else if (second.status === 'blocked') {
                out.status = 'blocked';
                out.confidence = 'high';
            } else if (second.status === 'rate_limited') {
                // Fall back to probes, but NEVER claim high confidence:
                // probes alone misread banned numbers as active.
                if (exists === true && devices >= 1) { out.status = 'active'; out.confidence = 'low'; out.detail = 'Registration endpoint throttled — probes only, could be banned.'; }
                else if (exists === false && devices === 0) { out.status = 'banned'; out.confidence = 'low'; out.detail = 'No registry record, no devices, no public profile (endpoint throttled).'; }
                else { out.status = 'rate_limited'; out.detail = 'Registration endpoint throttled — try again later.'; }
            } else {
                // Endpoint error / unknown — probes only, low confidence.
                if (exists === true && devices >= 1) { out.status = 'active'; out.confidence = 'low'; out.detail = 'Registration endpoint unavailable — probes only, could be banned.'; }
                else if (exists === false && devices === 0) { out.status = 'banned'; out.confidence = 'low'; out.detail = 'No registry record, no devices, no public profile (endpoint unavailable).'; }
                else { out.status = 'error'; out.detail = second.detail || 'Registration endpoint gave no verdict.'; }
            }
        } catch (e) {
            out.detail = e?.message || 'check failed';
        }
        const ttl = out.confidence === 'low' ? 10 * 60 * 1000
            : out.status === 'banned' ? 24 * 3600 * 1000
            : out.status === 'active' ? 6 * 3600 * 1000 : 10 * 60 * 1000;
        resultCache.set(digits, { at: Date.now(), ttlMs: ttl, result: { ...out } });
        if (resultCache.size > 500) resultCache.clear();
        return out;
    })();
    inflight.set(digits, job);
    try { return await job; } finally { inflight.delete(digits); }
}

const STATUS_TEXT = {
    active: '🟢 Active (not banned)',
    banned: '🔴 BANNED',
    blocked: '🟠 Official WhatsApp required',
    rate_limited: '🟡 Rate limited – try again in a few minutes',
    error: '⚪ Could not check',
};

function format(r) {
    const l = [`📞 *${r.number}*`, `📊 ${STATUS_TEXT[r.status]}`];
    if (r.confidence) l.push(`🎯 Confidence: ${r.confidence}${r.cached ? ' (cached)' : ''}`);
    if (r.ban) {
        l.push(`⛔ Type: ${r.ban.type}`);
        if (r.ban.type === 'unknown') l.push(`🗓️ Ban date / appeal detail: not available for this check`);
        if (r.ban.violation) l.push(`📄 Violation type: ${r.ban.violation}`);
        if (r.ban.date) l.push(`🗓️ Ban date: ${r.ban.date}`);
        l.push(`📝 Can appeal: ${r.ban.canAppeal ? 'Yes' : 'No'}`);
        if (r.ban.appeal) l.push(`📨 Appeal status: ${r.ban.appeal}`);
    }
    if (r.detail) l.push(`🔧 ${r.detail}`);
    return l.join('\n');
}

export default {
    name: 'check',
    aliases: ['bancheck', 'numcheck', 'checkban'],
    desc: 'Check if a WhatsApp number is banned',
    category: 'tools',
    ownerOnly: true,

    async run({ sock, m, text, reply, prefix, config }) {
        const numbers = [...new Set(
            String(text || '').split(/[\s,;]+/).map(x => x.replace(/\D/g, '')).filter(x => x.length >= 8 && x.length <= 15)
        )];
        if (!numbers.length) return reply(`🔍 *Ban Check*\n\n\`${prefix}check 94771234567\`\n\`${prefix}check 94771234567,94777654321\`\n\nGive the number with country code, without "+".`);
        if (numbers.length > MAX_NUMBERS) return reply(`❌ Maximum ${MAX_NUMBERS} numbers at a time.`);
        // Per-sender cooldown (10s), checked AFTER validation — a bare .check
        // no longer burns the cooldown for everyone.
        const sender = String(m?.key?.participant || m?.key?.remoteJid || 'unknown');
        const last = senderCooldown.get(sender) || 0;
        if (Date.now() - last < SENDER_COOLDOWN_MS) {
            return reply(`⏳ Please wait ${Math.ceil((SENDER_COOLDOWN_MS - (Date.now() - last)) / 1000)}s before the next check.`);
        }
        senderCooldown.set(sender, Date.now());

        await reply(`🔍 Checking ${numbers.length} number${numbers.length > 1 ? 's' : ''}...`);
        const out = [];
        for (const n of numbers) {
            try { out.push(format(await checkNumber(sock, n))); }
            catch (e) { out.push(`📞 *+${n}*\n❌ ${e?.message || 'check failed'}`); }
        }
        await reply(`╭━━〔 ✦ BAN CHECK 〕━━╮\n\n${out.join('\n\n')}\n\n╰━━━━━━━━━━━━━━━╯\n> ✦ ${config.botName}`);
    },
};
