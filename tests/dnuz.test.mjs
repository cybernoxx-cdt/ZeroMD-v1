// Dnuz migration smoke tests — offline only, no WhatsApp connection.
// Renamed from the old engine's test file at the batch-6 engine switch:
// the old engine is gone; the same coverage now runs against
// @dnuzi/baileys 0.2.3 and the Dnuz VoIP adapter (lib/dnuz-voip.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as B from '@dnuzi/baileys';
import { buildCallOptions, placeNativeControllerCall, acceptIncomingWithMedia } from '../lib/dnuz-voip.js';
import { buildChatThemeMessage, presetSetting, colorSetting } from '../lib/chat-theme.js';

test('dnuz exports used by the bot exist', () => {
    for (const name of [
        'useMultiFileAuthState', 'DisconnectReason', 'makeCacheableSignalKeyStore',
        'generateWAMessage', 'downloadContentFromMessage', 'downloadMediaMessage',
        'prepareWAMessageMedia', 'initAuthCreds', 'proto', 'Button', 'Browsers',
        'useMongoAuthState', 'jidNormalizedUser', 'normalizeMessageContent', 'getContentType',
        'makeWASocket',
    ]) {
        assert.ok(B[name] !== undefined, name);
    }
    assert.equal(typeof B.default, 'function');
    assert.equal(typeof B.Button, 'function');
    // Old-engine-only surface must NOT exist on Dnuz.
    assert.equal(B.MB, undefined);
    assert.equal(B.makeVoipClient, undefined);
});

test('call options describe media kind for the Dnuz adapter', () => {
    const audio = buildCallOptions('/tmp/a.ogg', 'audio');
    assert.equal(audio.media, '/tmp/a.ogg');
    assert.equal(audio.kind, 'audio');
    assert.equal(audio.isVideo, false);
    const video = buildCallOptions('/tmp/v.mp4', 'video');
    assert.equal(video.media, '/tmp/v.mp4');
    assert.equal(video.kind, 'video');
    assert.equal(video.isVideo, true);
});

test('chat theme message encodes as CHAT_THEME_SETTING', () => {
    const msg = buildChatThemeMessage(presetSetting('Emerald@Minimal'), 1234);
    assert.equal(msg.protocolMessage.type, B.proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING);
    const bytes = B.proto.Message.encode(B.proto.Message.fromObject(msg)).finish();
    const decoded = B.proto.Message.decode(bytes);
    assert.equal(decoded.protocolMessage.chatThemeSetting.colorSchemeId, 'Emerald@Minimal');
    const color = buildChatThemeMessage(colorSetting({
        backgroundLightArgb: 0xFFFFFFFF, backgroundDarkArgb: 0xFF111111, isDoodleEnabled: true,
    }), 1234);
    const colorBytes = B.proto.Message.encode(B.proto.Message.fromObject(color)).finish();
    const colorDecoded = B.proto.Message.decode(colorBytes);
    assert.equal(colorDecoded.protocolMessage.chatThemeSetting.solidColor.isDoodleEnabled, true);
});

test('audio sticker proto layer is absent from the Dnuz schema', () => {
    // Dnuz's proto.Message has no audioStickerMessage field (the old engine's
    // extended proto did): fromObject silently drops it, so an audio-sticker
    // message cannot be built or round-tripped on Dnuz. This test pins that
    // behaviour so a future engine change shows up here instead of silently.
    const msg = {
        audioStickerMessage: {
            message: {
                stickerMessage: {
                    mimetype: 'image/webp',
                    audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 3 },
                },
            },
        },
    };
    const built = B.proto.Message.fromObject(msg);
    assert.equal(built.audioStickerMessage, undefined);
    const bytes = B.proto.Message.encode(built).finish();
    const decoded = B.proto.Message.decode(bytes);
    assert.equal(decoded.audioStickerMessage, undefined);
});

test('button menu builder accepts 10 quick replies', () => {
    const fakeSock = { relayMessage: async () => {} };
    const menu = new B.Button(fakeSock).setTitle('Menu').setBody('Pick');
    for (let i = 0; i < 10; i++) menu.reply('Cat ' + i, '.menu cat' + i);
    const card = menu.toCard();
    assert.equal(card.nativeFlowMessage.buttons.length, 10);
    assert.ok(card.nativeFlowMessage.buttons.every(button => button.name === 'quick_reply'));
});


test('outgoing calls use the native VoipController.place entry point', async () => {
    const calls = [];
    const controller = { async place(...args) { calls.push(args); return { callId: 'native-place-call' }; } };
    const call = await placeNativeControllerCall(controller, '94770000000', '/tmp/video.mp4', 'video', '480p', { loop: true });
    assert.equal(call.callId, 'native-place-call');
    assert.deepEqual(calls, [['94770000000', { video: '/tmp/video.mp4' }, '480p', { loop: true, startVideoOnFirst: true }]]);
});

test('incoming video is accepted with its media on the initial accept', async () => {
    const calls = [];
    const voip = { async accept(...args) { calls.push(args); return { callId: 'native-accept-call' }; } };
    const call = await acceptIncomingWithMedia(voip, 'incoming-id', '/tmp/video.mp4', 'video', '480p', { loop: false });
    assert.equal(call.callId, 'native-accept-call');
    assert.deepEqual(calls, [['incoming-id', { video: '/tmp/video.mp4' }, '480p', { loop: false }]]);
});

test('native call helpers fail closed when native methods are unavailable', async () => {
    assert.throws(() => placeNativeControllerCall({}, '94770000000', '/tmp/video.mp4', 'video', '480p'), /controller.place unavailable/);
    assert.throws(() => acceptIncomingWithMedia({}, 'incoming-id', '/tmp/video.mp4', 'video', '480p'), /voip.accept unavailable/);
});

test('outgoing audio calls use the native controller audio descriptor', async () => {
    const calls = [];
    const controller = { async place(...args) { calls.push(args); return { callId: 'native-audio-call' }; } };
    await placeNativeControllerCall(controller, '94770000000', '/tmp/audio.ogg', 'audio', '480p', { loop: false });
    assert.deepEqual(calls, [['94770000000', { audio: '/tmp/audio.ogg' }, '480p', { loop: false }]]);
});
