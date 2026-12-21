// Chat theme settings for @dnuzi/baileys 0.2.3.
//
// Dnuz carries the full ProtocolMessage.CHAT_THEME_SETTING (type 34) +
// ChatThemeSetting payload in its WAProto AND ships native
// sock.setChatTheme()/setChatThemeColor() helpers — no install-time patch
// script is needed (the old postinstall patch for the previous engine
// is gone with the engine switch). applyChatTheme uses the native helper
// for preset / solid-colour settings (batch 10) and keeps the hand-built
// relayMessage path for stock-image / clear settings, which the native
// helper cannot express (it would fall back to Default-Blue).
import { proto } from '@dnuzi/baileys';

export function buildChatThemeMessage(setting, now = Date.now()) {
    const type = proto?.Message?.ProtocolMessage?.Type?.CHAT_THEME_SETTING;
    if (type === undefined) {
        throw new Error('Dnuz WAProto does not expose CHAT_THEME_SETTING.');
    }
    return {
        protocolMessage: {
            type,
            chatThemeSetting: {
                settingTimestampMs: now,
                ...setting,
            },
        },
    };
}

export function presetSetting(themeId) {
    if (!themeId) throw new Error('Theme preset id is required.');
    return { colorSchemeId: String(themeId) };
}

export function stockImageSetting(stockImageId, dimLevel = 0.1) {
    if (!stockImageId) throw new Error('Stock wallpaper id is required.');
    return { stockImage: { stockImageId: String(stockImageId), dimLevel } };
}

export function clearThemeSetting() {
    return { clearTheme: true };
}

export function colorSetting({ backgroundLightArgb, backgroundDarkArgb, isDoodleEnabled }) {
    return {
        solidColor: {
            backgroundLightArgb: backgroundLightArgb >>> 0,
            backgroundDarkArgb: backgroundDarkArgb >>> 0,
            isDoodleEnabled: Boolean(isDoodleEnabled),
        },
    };
}

export async function applyChatTheme(sock, targetJid, setting) {
    // Native first (batch 10): sock.setChatTheme() sends the same
    // CHAT_THEME_SETTING stanza. It only understands preset ids (a string
    // or { colorSchemeId }) and solid colours ({ solidColor }); anything
    // else (stock image, clear) falls through to the relayMessage path,
    // which sends the setting verbatim.
    const nativeOk = typeof sock?.setChatTheme === 'function'
        && (typeof setting === 'string' || setting?.colorSchemeId || setting?.solidColor);
    if (nativeOk) {
        await sock.setChatTheme(targetJid, setting);
        return;
    }
    if (typeof sock?.relayMessage !== 'function') {
        throw new Error('sock.relayMessage is unavailable; cannot send chat theme setting.');
    }
    await sock.relayMessage(targetJid, buildChatThemeMessage(setting), {});
}
