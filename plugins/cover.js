// .cover — WhatsApp Business cover photo, no crop, full cover.
// Deep research 2026-12-15 (research_notes/whatsapp-business-cover-photo):
// Elaina 1.4.7 ships sock.updateCoverPhoto(photo) / removeCoverPhoto(id)
// (src/Socket/business.js:73-128): raw bytes -> waUploadToServer
// (mediaType 'biz-cover-photo') -> IQ w:biz set, business_profile v=3
// mutation_type=delta, cover_photo {id: fbid, op: 'update', token, ts}.
// WhatsApp publishes NO official cover size; consensus is a wide 16:9
// banner (recommended 1920x1080). The library uploads raw bytes with NO
// resize/crop, so the plugin pre-pads with FFmpeg to exactly 1920x1080
// (blurred-fill pad, solid pad as fallback) — that is the "no crop" part:
// the whole photo stays visible, nothing is cut off. The circular profile
// avatar overlaps the bottom-left, so keep text/logos out of there.
// Business accounts ONLY (personal accounts have no cover field).
// Expected to work from a linked device (WA Web supports cover editing)
// but there is NO live proof from a Baileys session yet — the first live
// run is the real test. getBusinessProfile cannot read the cover back,
// so verification is visual on the phone. Success = ✅ react only.
import { downloadContentFromMessage } from '@rexxhayanasi/elaina-baileys';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { sendCompleteReaction } from '../lib/reaction-stickers.js';
const COVER_WIDTH = 1920;
const COVER_HEIGHT = 1080;
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
// Cover photo is a WhatsApp Business feature. Elaina 1.4.7 has no
// getBusinessProfile to check up front, so a non-Business account is only
// found out when the w:biz IQ is rejected — show this clean message then,
// instead of the raw server error.
const BUSINESS_ONLY_MSG = '💼 *This feature is only for Business WhatsApp*\n\nCover photo is a WhatsApp Business feature. Switch this number to a Business account to use `.cover`.';

function unwrap(message) {
  let current = message || {};
  for (let i = 0; i < 10; i++) {
    const next = current.ephemeralMessage?.message || current.viewOnceMessageV2?.message || current.viewOnceMessage?.message || current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}
function getContext(message) {
  const inner = unwrap(message);
  for (const type of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage', 'audioMessage']) {
    const context = inner?.[type]?.contextInfo;
    if (context?.quotedMessage) return context;
  }
  return null;
}
function getMedia(message) {
  const inner = unwrap(message);
  if (inner.imageMessage) return { type: 'image', node: inner.imageMessage };
  if (inner.documentMessage) {
    const node = inner.documentMessage;
    const mime = String(node.mimetype || '').toLowerCase();
    if (mime.startsWith('image/')) return { type: 'image', downloadType: 'document', node };
  }
  return null;
}
async function download(node, type) {
  if (!node?.url && !node?.directPath) throw new Error('Media download path not found.');
  const stream = await downloadContentFromMessage(node, type);
  const chunks = []; let total = 0;
  for await (const part of stream) {
    total += part.length;
    if (total > MAX_MEDIA_BYTES) throw new Error('The media file exceeds the 100 MB limit.');
    chunks.push(Buffer.from(part));
  }
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new Error('The media file is empty.');
  return buffer;
}
async function getFfmpeg() {
  const mod = await import('ffmpeg-static');
  const ffmpeg = mod.default || mod.path;
  if (!ffmpeg) throw new Error('FFmpeg unavailable for cover photo.');
  return ffmpeg;
}
function ffmpegRun(ffmpeg, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err = (err + d.toString()).slice(-4000); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, err }));
  });
}
// No-crop pad to exactly 1920x1080: the photo is scaled to fit inside the
// canvas and the empty area is filled with a blurred copy of itself (so no
// black bars and nothing is cut off). Falls back to a solid black pad.
async function makeCoverImage(imageBuffer) {
  const ffmpeg = await getFfmpeg();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-cover-'));
  try {
    const input = path.join(dir, 'input.jpg');
    const output = path.join(dir, 'cover.jpg');
    await fs.writeFile(input, imageBuffer);
    const blurred = await ffmpegRun(ffmpeg, ['-y', '-v', 'error', '-i', input,
      '-vf', `split=2[bg][fg];[bg]scale=${COVER_WIDTH}:${COVER_HEIGHT}:force_original_aspect_ratio=increase,crop=${COVER_WIDTH}:${COVER_HEIGHT},gblur=sigma=25[bg];[fg]scale=${COVER_WIDTH}:${COVER_HEIGHT}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`,
      '-frames:v', '1', '-q:v', '2', output]);
    if (blurred.code !== 0) {
      const solid = await ffmpegRun(ffmpeg, ['-y', '-v', 'error', '-i', input,
        '-vf', `scale=${COVER_WIDTH}:${COVER_HEIGHT}:force_original_aspect_ratio=decrease,pad=${COVER_WIDTH}:${COVER_HEIGHT}:(ow-iw)/2:(oh-ih)/2:black`,
        '-frames:v', '1', '-q:v', '2', output]);
      if (solid.code !== 0) throw new Error('Cover image pad failed: ' + solid.err.slice(-200));
    }
    const buffer = await fs.readFile(output);
    if (!buffer.length) throw new Error('Cover image is empty.');
    return buffer;
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

export default {
  name: 'cover', aliases: ['coverphoto', 'bizcover'],
  desc: 'Set the WhatsApp Business cover photo (no crop, full cover)',
  category: 'business',
  ownerOnly: true,
  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo } = ctx;
    if (!isOwner && !isSudo) return;
    if (typeof sock.updateCoverPhoto !== 'function') {
      return reply('❌ Cover photo is not available on this library version.');
    }
    const sub = String(args?.[0] || '').toLowerCase();
    if (sub === 'remove') {
      const fbid = String(args?.[1] || '').trim();
      if (!fbid) return reply('❌ Give the cover id to remove: `.cover remove <fbid>`\n(The id is printed in the Actions log as `[COVER] Cover updated, fbid:` after an upload.)');
      try {
        await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
        await sock.removeCoverPhoto(fbid);
        await sendCompleteReaction(sock, jid, m.key);
        return;
      } catch (error) {
        await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
        return reply(BUSINESS_ONLY_MSG);
      }
    }
    const context = getContext(m?.message);
    const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
    if (!media) return reply('📸 *BUSINESS COVER PHOTO*\n\nReply to a photo and send `.cover` — the photo is padded to a 1920x1080 banner with NO crop (the whole photo stays visible) and set as the WhatsApp Business cover photo.\n\n`.cover remove <fbid>` — remove the cover (the id is in the Actions log after an upload).\n\nBusiness accounts only. Check the cover on the phone after — it cannot be read back by the bot.');
    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      const buffer = await download(media.node, media.downloadType || media.type);
      const cover = await makeCoverImage(buffer);
      let fbid;
      try {
        fbid = await sock.updateCoverPhoto(cover);
      } catch (error) {
        // updateCoverPhoto is a w:biz IQ — WhatsApp rejects it when the
        // connected account is not a Business account. Media download and
        // padding already succeeded, so this failure is the account, not
        // the photo: show the clean Business-only message, not the raw
        // server error.
        await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
        return reply(BUSINESS_ONLY_MSG);
      }
      console.log('[COVER] Cover updated, fbid:', fbid);
      await sendCompleteReaction(sock, jid, m.key);
      return;
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ *Cover upload failed:* ' + String(error?.message || error).slice(0, 240));
    }
  }
};

// Named exports for testing only — the loader reads .default.
export { makeCoverImage, COVER_WIDTH, COVER_HEIGHT };
