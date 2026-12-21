// Smoke tests (Q2) — run with: npm test
// These check pure helpers without connecting to WhatsApp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unwrapMessage, containsViewOnce } from '../lib/unwrap.js';
import { isPrivateOrReservedHostPublic as isPrivateOrReservedHost } from '../plugins/cinesubz.js';

test('unwrapMessage follows ephemeral + view-once wrappers', () => {
    const inner = { conversation: 'hi' };
    const wrapped = { ephemeralMessage: { message: { viewOnceMessage: { message: inner } } } };
    assert.equal(unwrapMessage(wrapped), inner);
});

test('containsViewOnce detects nested view-once messages', () => {
    assert.equal(containsViewOnce({ viewOnceMessageV2: { message: {} } }), true);
    assert.equal(containsViewOnce({ conversation: 'hello' }), false);
});

test('isPrivateOrReservedHost rejects private and loopback hosts', () => {
    for (const host of ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.9', '169.254.1.2', '::1']) {
        assert.equal(isPrivateOrReservedHost(host), true, host);
    }
    assert.equal(isPrivateOrReservedHost('example.com'), false);
    assert.equal(isPrivateOrReservedHost('8.8.8.8'), false);
});


import { getReconnectDelay } from '../lib/reconnect-policy.js';
import { randomMenuImage, sendMenuMedia } from '../lib/menu-media.js';

test('reconnect backoff grows and is capped', () => {
    // Batch 10 added ±25% jitter: exact values became ranges. The raw
    // exponential ladder is unchanged (5s, 10s, 20s, 40s, 60s cap).
    const inRange = (v, lo, hi) => assert.ok(v >= lo && v <= hi, `expected ${v} in [${lo}, ${hi}]`);
    inRange(getReconnectDelay(1), 3750, 6250);
    inRange(getReconnectDelay(2), 7500, 12500);
    inRange(getReconnectDelay(3), 15000, 25000);
    inRange(getReconnectDelay(4), 30000, 50000);
    inRange(getReconnectDelay(5), 45000, 60000);
    inRange(getReconnectDelay(20), 45000, 60000);
    // Jitter must actually vary: 50 calls at the same attempt are not all equal.
    const samples = new Set(Array.from({ length: 50 }, () => getReconnectDelay(2)));
    assert.ok(samples.size > 1, 'jitter must vary between calls');
});

test('reconnect backoff handles invalid attempt values safely', () => {
    // Invalid attempts behave as attempt 1 (base 5000 ±25%).
    for (const bad of [0, -5, Number.NaN]) {
        const v = getReconnectDelay(bad);
        assert.ok(v >= 3750 && v <= 6250, `expected ${v} in [3750, 6250] for attempt ${bad}`);
    }
});


test('menu media exports are available and image candidates are valid URLs', () => {
    assert.equal(typeof sendMenuMedia, 'function');
    assert.match(randomMenuImage(), /^https:\/\//);
});
