// Dnuz compatibility shims — @dnuzi/baileys 0.2.3
// ============================================================
// Everything in this file exists because Dnuz 0.2.3 does NOT export the
// previous-engine helper it replaces. Each shim is the SMALLEST faithful port of
// the previous engine's behaviour the bot relied on, with its source noted. Nothing
// here re-adds anything the user had removed (notably: NO GraphQL ban
// lookup — see mobileRegisterExists / check-status.js).
//
// What Dnuz DOES provide natively (no shim needed):
// - makeWASocket, useMultiFileAuthState, useSingleFileAuthState,
//   useSqliteAuthState, useMongoDBAuthState, DisconnectReason,
//   extractMessageContent, createCommandEngine, Browsers,
//   fetchLatestBaileysVersion, isJidGroup, jidDecode, jidNormalizedUser,
//   makeCacheableSignalKeyStore, Button, sendStatus (socket method),
//   sendTable (AI Rich socket method), sendStickerReact, VoIP engine.
// - NO antiban wrapper exists in Dnuz, so there is no antiban option to
//   disable and no options.circuitBreaker hazard (lib/reply.js still
//   passes an explicit {} out of caution).
// - performanceMode is 'balanced' | 'high' | 'low-memory' | 'nano' —
//   there is no 'ultra-low-latency'; index.js uses 'high'.
// - statusAutoSeen / statusAutoReact are replaced by the single
//   `autoStatus` socket option (left false — it is static at socket
//   creation, so plugins/autostatus.js owns auto-status at runtime via
//   sock.enableAutoStatus() / stop(), toggled per session from MongoDB).
// - viewOnceCache is replaced by `cacheViewOnce` (default true).
// - autoAndroidIdentity is replaced by `androidLogin` (default true).
// - Dnuz NEVER auto-reconnects: end() destroys the socket, so index.js
//   restarts via start() on the reconnect-policy backoff for every
//   non-terminal close.
// - sendPrivateRelay is NOT native and is NOT shimmed here: V1 has no
//   .pr call site (verified by grep — no sendPrivateRelay / privaterelay
//   usage anywhere in index.js, lib/ or plugins/), so the ensurePrivateRelay
//   shim from V2's dnuz-compat.js was deliberately left out. If a .pr path
//   is ever added, port the shim from V2 then. .step stays unavailable:
//   Dnuz has no sendMetaStep.

import { prepareWAMessageMedia } from '@dnuzi/baileys';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

// ─── Registration-endpoint helpers ─────────────────────────────────────
// Port of the previous engine's lib/Utils/check-status.js
// (mobileRegisterExists + parsePhoneNumberParts). Dnuz exports neither.
// They call WhatsApp's own registration service (v.whatsapp.net/v2/exist)
// directly — no socket needed. The GraphQL getBanDetails() helper from
// the same previous-engine file is DELIBERATELY NOT ported (removed at the user's
// word, Dec 17); check-status.js reports banType 'unknown' instead.

const DEFAULT_UA = 'WhatsApp/2.25.19.83 Android/14 Device/Google-Pixel_8';
const COMMON_COUNTRY_CODES = [
    '998', '996', '995', '994', '993', '992', '977', '976', '975', '974',
    '973', '972', '971', '970', '968', '967', '966', '965', '964', '963',
    '962', '961', '960', '886', '880', '856', '855', '853', '852', '850',
    '692', '691', '690', '689', '688', '687', '686', '685', '683', '682',
    '681', '680', '679', '678', '677', '676', '675', '674', '673', '672',
    '670', '599', '598', '597', '596', '595', '594', '593', '592', '591',
    '590', '509', '508', '507', '506', '505', '504', '503', '502', '501',
    '500', '423', '421', '420', '389', '387', '386', '385', '383', '382',
    '381', '380', '378', '377', '376', '375', '374', '373', '372', '371',
    '370', '359', '358', '357', '356', '355', '354', '353', '352', '351',
    '350', '299', '298', '297', '291', '290', '269', '268', '267', '266',
    '265', '264', '263', '262', '261', '260', '258', '257', '256', '255',
    '254', '253', '252', '251', '250', '249', '248', '247', '246', '245',
    '244', '243', '242', '241', '240', '239', '238', '237', '236', '235',
    '234', '233', '232', '231', '230', '229', '228', '227', '226', '225',
    '224', '223', '222', '221', '220', '218', '216', '213', '212', '211',
    '98', '95', '94', '93', '92', '91', '90', '86', '84', '82', '81', '66',
    '65', '64', '63', '62', '61', '60', '58', '57', '56', '55', '54', '53',
    '52', '51', '49', '48', '47', '46', '45', '44', '43', '41', '40', '39',
    '36', '34', '33', '32', '31', '30', '27', '20', '7', '1'
];

const buildRegistrationParams = (cc, phoneNumber) => {
    const idBytes = randomBytes(16);
    const id = encodeURIComponent(idBytes.toString('latin1'));
    const fdid = randomUUID();
    const expidBytes = randomBytes(16);
    const expid = encodeURIComponent(expidBytes.toString('base64'));
    const authkeyBytes = randomBytes(32);
    const authkey = encodeURIComponent(authkeyBytes.toString('base64'));
    const eRegid = encodeURIComponent(Buffer.from(new Uint32Array([Math.floor(Math.random() * 1000000) + 1]).buffer).toString('base64'));
    const eKeytype = encodeURIComponent(Buffer.from([5]).toString('base64'));
    const eIdent = encodeURIComponent(randomBytes(32).toString('base64'));
    const eSkeyId = encodeURIComponent(Buffer.from([0, 0, 1]).toString('base64'));
    const eSkeyVal = encodeURIComponent(randomBytes(32).toString('base64'));
    const eSkeySig = encodeURIComponent(randomBytes(64).toString('base64'));
    const tokenString = `PdA2DJyKoUrwLw1HK6eiH96865249210${phoneNumber}`;
    const token = createHash('md5').update(tokenString).digest('hex');
    const simMcc = String(Math.floor(Math.random() * 600) + 200).padStart(3, '0');
    const simMnc = String(Math.floor(Math.random() * 90) + 1).padStart(3, '0');
    return `cc=${cc}&in=${phoneNumber}&lc=US&lg=en&sim_mcc=${simMcc}&sim_mnc=${simMnc}&method=sms&token=${token}&id=${id}&fdid=${fdid}&expid=${expid}&authkey=${authkey}&e_regid=${eRegid}&e_keytype=${eKeytype}&e_ident=${eIdent}&e_skey_id=${eSkeyId}&e_skey_val=${eSkeyVal}&e_skey_sig=${eSkeySig}`;
};

export const mobileRegisterExists = async (cc, phoneNumber, options = {}) => {
    const query = buildRegistrationParams(cc, phoneNumber);
    const url = `https://v.whatsapp.net/v2/exist?${query}`;
    const res = await fetch(url, {
        method: 'GET',
        headers: {
            'User-Agent': options.userAgent || DEFAULT_UA,
            Accept: 'application/json'
        },
        signal: options.signal ?? AbortSignal.timeout?.(options.timeoutMs ?? 15000)
    });
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`Invalid response from v.whatsapp.net: ${text.slice(0, 160)}`);
    }
};

export const parsePhoneNumberParts = async (phone) => {
    const raw = String(phone ?? '').trim();
    const cleaned = raw.replace(/\D/g, '');
    if (!cleaned || cleaned.length < 7) {
        return null;
    }
    try {
        const mod = await import('libphonenumber-js');
        const parsePhoneNumberFromString = mod.parsePhoneNumberFromString || mod.default;
        if (typeof parsePhoneNumberFromString === 'function') {
            const parsed = parsePhoneNumberFromString(`+${cleaned}`);
            if (parsed?.isValid?.()) {
                return {
                    cc: parsed.countryCallingCode,
                    in: parsed.nationalNumber,
                    full: cleaned
                };
            }
        }
    } catch {
        // libphonenumber-js is optional; fall back to built-in prefix table below
    }
    const matchedCode = COMMON_COUNTRY_CODES.find(code => cleaned.startsWith(code) && cleaned.length > code.length + 4);
    if (!matchedCode) {
        return null;
    }
    return {
        cc: matchedCode,
        in: cleaned.slice(matchedCode.length),
        full: cleaned
    };
};

// ─── Button header image ───────────────────────────────────────────────
// Dnuz's Button.setImage(url) stores the URL verbatim in the header
// imageMessage — it never uploads, so a Buffer there would be sent as a
// (broken) URL string. The previous engine's builder uploaded internally; Dnuz does
// not. Upload the Buffer first with Dnuz's own prepareWAMessageMedia
// (same path sendMessage uses) and pass the returned imageMessage fields
// to setImage(url, imageMessage). Returns a PLAIN object (not a
// protobufjs instance) so the Button's spread + proto encoder see plain
// values only.
export async function prepareButtonImage(sock, imageBuffer) {
    if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
        throw new Error('prepareButtonImage: expected a non-empty image Buffer');
    }
    const upload = sock?.waUploadToServer;
    if (typeof upload !== 'function') {
        throw new Error('prepareButtonImage: sock.waUploadToServer is not available');
    }
    const { imageMessage } = await prepareWAMessageMedia(
        { image: imageBuffer },
        { upload, mediaCache: sock.mediaCache }
    );
    if (!imageMessage?.url) {
        throw new Error('prepareButtonImage: upload returned no image URL');
    }
    return {
        url: imageMessage.url,
        mimetype: imageMessage.mimetype,
        fileSha256: imageMessage.fileSha256,
        fileLength: imageMessage.fileLength,
        mediaKey: imageMessage.mediaKey,
        fileEncSha256: imageMessage.fileEncSha256,
        directPath: imageMessage.directPath,
        mediaKeyTimestamp: imageMessage.mediaKeyTimestamp,
        jpegThumbnail: imageMessage.jpegThumbnail,
        width: imageMessage.width,
        height: imageMessage.height,
    };
}
