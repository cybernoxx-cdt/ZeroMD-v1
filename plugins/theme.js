// .theme — Zero MD WhatsApp chat theme manager
// Dnuz Baileys: nativeFlow selection menus + CHAT_THEME_SETTING via lib/chat-theme.js.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { applyChatTheme, presetSetting, colorSetting } from '../lib/chat-theme.js';

const THEMES = {
    blue: { id: 'Default-Blue@Minimal', label: '🔵 Default Blue' },
    'blue-tonal': { id: 'Default-Blue@Tonal@Minimal', label: '🔹 Default Blue Tonal' },
    emerald: { id: 'Emerald@Minimal', label: '💚 Emerald' },
    'emerald-tonal': { id: 'Emerald@Tonal@Minimal', label: '🟢 Emerald Tonal' },
    pink: { id: 'Pink@Minimal', label: '💗 Pink' },
    red: { id: 'Red@Minimal', label: '❤️ Red' },
    'royal-blue': { id: 'Royal-Blue@Minimal', label: '💙 Royal Blue' },
    purple: { id: 'Tyrian-Purple@Minimal', label: '💜 Tyrian Purple' },
    green: { id: 'WhatsApp-Green@Minimal', label: '🟩 WhatsApp Green' },
};

const RGB_COLORS = [
    { name: 'Red', hex: '#FF0000', emoji: '🔴' },
    { name: 'Orange', hex: '#FF8800', emoji: '🟠' },
    { name: 'Yellow', hex: '#FFFF00', emoji: '🟡' },
    { name: 'Green', hex: '#00AA55', emoji: '🟢' },
    { name: 'Cyan', hex: '#00FFFF', emoji: '🩵' },
    { name: 'Blue', hex: '#0066FF', emoji: '🔵' },
    { name: 'Purple', hex: '#8000FF', emoji: '🟣' },
    { name: 'Pink', hex: '#FF66AA', emoji: '💗' },
    { name: 'White', hex: '#FFFFFF', emoji: '⚪' },
    { name: 'Black', hex: '#000000', emoji: '⚫' },
];

const SETTINGS_FILE = path.join(process.cwd(), 'tmp', 'theme-settings.json');
const DEFAULT_LIGHT = 0xFFFFFFFF;
const DEFAULT_DARK = 0xFF111111;

async function readSettings() {
    try {
        const parsed = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw error;
    }
}

async function saveSettings(jid, patch) {
    const all = await readSettings();
    all[jid] = { ...(all[jid] || {}), ...patch, updatedAt: Date.now() };
    await mkdir(path.dirname(SETTINGS_FILE), { recursive: true });
    const temporary = SETTINGS_FILE + '.tmp';
    await writeFile(temporary, JSON.stringify(all, null, 2), 'utf8');
    await rename(temporary, SETTINGS_FILE);
    return all[jid];
}

function parseArgb(input) {
    const value = String(input || '').trim();
    const rgb = value.match(/^(?:#)?([0-9a-f]{6})$/i);
    if (rgb) return (0xFF000000 | Number.parseInt(rgb[1], 16)) >>> 0;

    const shortRgb = value.match(/^#?([0-9a-f]{3})$/i);
    if (shortRgb) {
        const expanded = shortRgb[1].split('').map(char => char + char).join('');
        return (0xFF000000 | Number.parseInt(expanded, 16)) >>> 0;
    }

    const argb = value.match(/^(?:#|0x)?([0-9a-f]{8})$/i);
    if (argb) return Number.parseInt(argb[1], 16) >>> 0;

    const functional = value.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i);
    if (functional) {
        const channels = functional.slice(1, 4).map(Number);
        if (channels.some(channel => channel > 255)) return null;
        const alpha = functional[4] === undefined ? 255 : Math.round(Number(functional[4]) * 255);
        if (alpha < 0 || alpha > 255) return null;
        return (((alpha << 24) >>> 0) | (channels[0] << 16) | (channels[1] << 8) | channels[2]) >>> 0;
    }
    return null;
}

function normalizeTarget(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    if (/^\d+(?::\d+)?@(s\.whatsapp\.net|g\.us|lid)$/.test(raw)) return raw;
    const digits = raw.replace(/^\+/, '');
    if (/^\d{7,16}$/.test(digits)) return digits + '@s.whatsapp.net';
    return null;
}

function isTargetToken(value) {
    return Boolean(normalizeTarget(value));
}

function commandId(prefix, targetJid, action) {
    return prefix + 'theme ' + targetJid + ' ' + action;
}

async function applyPreset(sock, targetJid, themeId) {
    await applyChatTheme(sock, targetJid, presetSetting(themeId));
    await saveSettings(targetJid, { preset: themeId });
}

async function applyColor(sock, targetJid, light, dark, doodle) {
    const settings = {
        backgroundLightArgb: light >>> 0,
        backgroundDarkArgb: dark >>> 0,
        isDoodleEnabled: Boolean(doodle),
    };
    await applyChatTheme(sock, targetJid, colorSetting(settings));
    await saveSettings(targetJid, {
        light: settings.backgroundLightArgb,
        dark: settings.backgroundDarkArgb,
        doodle: settings.isDoodleEnabled,
        preset: null,
    });
}

async function sendThemeMenu(sock, jid, quoted, prefix, targetJid) {
    const presetRows = Object.entries(THEMES).map(([key, theme]) => ({
        title: theme.label,
        description: theme.id,
        id: commandId(prefix, targetJid, 'preset ' + key),
    }));

    const rgbRows = RGB_COLORS.map(color => ({
        title: color.emoji + ' ' + color.name + ' ' + color.hex,
        description: 'Apply to Light and Dark backgrounds',
        id: commandId(prefix, targetJid, 'color ' + color.hex),
    }));

    const doodleRows = [
        { title: '〰️ Doodle ON', description: 'Enable wallpaper doodle pattern', id: commandId(prefix, targetJid, 'doodle on') },
        { title: '◻️ Doodle OFF', description: 'Disable wallpaper doodle pattern', id: commandId(prefix, targetJid, 'doodle off') },
    ];

    await sock.sendMessage(jid, {
        text: '🎨 *Zero MD — CHAT THEME MANAGER*\n\n' +
            '*Target:* ' + targetJid + '\n\n' +
            'Choose an official preset, RGB color or doodle setting.\n\n' +
            '*Custom RGB:* ' + prefix + 'theme ' + targetJid + ' color #RRGGBB\n' +
            '*Light + Dark:* ' + prefix + 'theme ' + targetJid + ' color #RRGGBB #RRGGBB\n' +
            '*ARGB:* #AARRGGBB is also supported.\n\n' +
            'Doodle changes keep your last custom RGB colors.\n' +
            '*No buttons? Type:* ' + prefix + 'theme blue | emerald | pink | purple | green',
        footer: '✦ Zero MD',
        nativeFlow: [
            { text: '🎨 Select Theme', sections: [{ title: 'Official WhatsApp Presets', rows: presetRows }] },
            { text: '🌈 RGB Color', sections: [{ title: 'Choose a background color', rows: rgbRows }] },
            { text: '〰️ Doodle', sections: [{ title: 'Wallpaper Doodles', rows: doodleRows }] },
        ],
    }, { quoted });
}

export default {
    name: 'theme',
    aliases: ['chattheme'],
    category: 'tools',
    desc: 'WhatsApp theme presets, RGB/ARGB colors and doodle controls',
    ownerOnly: false,

    async run({ sock, jid, m, args = [], prefix, reply }) {
        const input = [...args].map(value => String(value));
        let targetJid = jid;

        if (isTargetToken(input[0])) {
            targetJid = normalizeTarget(input.shift());
        } else if (m?.mentionedJid?.[0]) {
            targetJid = m.mentionedJid[0];
        } else if (m?.quoted?.sender) {
            targetJid = m.quoted.sender;
        }

        const action = String(input.shift() || '').toLowerCase().replace(/_/g, '-');
        const subAction = String(input.shift() || '').toLowerCase().replace(/_/g, '-');

        try {
            if (!action || action === 'menu') {
                await sendThemeMenu(sock, jid, m, prefix, targetJid);
                return;
            }

            if (action === 'preset') {
                const theme = THEMES[subAction];
                if (!theme) {
                    await reply('❌ Unknown preset. Use ' + prefix + 'theme to open the selection menu.');
                    return;
                }
                await applyPreset(sock, targetJid, theme.id);
                await reply('✅ *WhatsApp theme setting sent*\n🎨 ' + theme.label +
                    '\n🎯 Target: ' + targetJid + '\n\n> ✦ Zero MD');
                return;
            }

            if (THEMES[action]) {
                await applyPreset(sock, targetJid, THEMES[action].id);
                await reply('✅ *WhatsApp theme setting sent*\n🎨 ' + THEMES[action].label +
                    '\n🎯 Target: ' + targetJid + '\n\n> ✦ Zero MD');
                return;
            }

            if (['color', 'rgb', 'custom', 'argb'].includes(action)) {
                const light = parseArgb(subAction);
                const dark = parseArgb(input[0]) ?? light;
                if (light === null) {
                    await reply(
                        '🌈 *RGB / ARGB Background Color*\n\n' +
                        'RGB: ' + prefix + 'theme color #FF8800\n' +
                        'Separate Light/Dark: ' + prefix + 'theme color #FFFFFF #111111\n' +
                        'ARGB: ' + prefix + 'theme color #FFFF8800\n\n' +
                        'RGB accepts #RGB, #RRGGBB and rgb(255, 136, 0).'
                    );
                    return;
                }
                await applyColor(sock, targetJid, light, dark, true);
                await reply('✅ *Custom background applied*\n' +
                    '☀️ Light: 0x' + light.toString(16).toUpperCase().padStart(8, '0') +
                    '\n🌙 Dark: 0x' + dark.toString(16).toUpperCase().padStart(8, '0') +
                    '\n〰️ Doodle: ON\n🎯 Target: ' + targetJid);
                return;
            }

            if (action === 'doodle') {
                if (!['on', 'off'].includes(subAction)) {
                    await reply('Use: ' + prefix + 'theme doodle on|off');
                    return;
                }
                const saved = (await readSettings())[targetJid] || {};
                const light = Number.isInteger(saved.light) ? saved.light >>> 0 : DEFAULT_LIGHT;
                const dark = Number.isInteger(saved.dark) ? saved.dark >>> 0 : DEFAULT_DARK;
                await applyColor(sock, targetJid, light, dark, subAction === 'on');
                const usedDefault = !Number.isInteger(saved.light) || !Number.isInteger(saved.dark);
                await reply('✅ *Doodle ' + subAction.toUpperCase() + '*\n' +
                    (usedDefault ? 'ℹ️ No saved custom RGB was found, so the default Light/Dark background colors were used. Set your RGB colors first to keep your own colors.\n' : '') +
                    '〰️ Wallpaper doodle: ' + subAction.toUpperCase() +
                    '\n🎯 Target: ' + targetJid);
                return;
            }

            await reply('❌ Unknown option. Use ' + prefix + 'theme to open the selection menu.');
        } catch (error) {
            console.error('[THEME] Failed:', error);
            await reply('❌ Theme update failed: ' + (error?.message || 'Unknown error'));
        }
    },
};
