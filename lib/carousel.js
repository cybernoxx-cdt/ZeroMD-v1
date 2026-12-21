// Zero MD — shared carousel sender with native-list fallback.
// Remapped to @dnuzi/baileys 0.2.3 (was: the previous engine's
// sock.sendMessage(jid, { text, footer, cards }) — Dnuz has no `cards`
// sendMessage content shape). Dnuz ships a `Carousel` builder
// (src/foundation/builders.js) whose `from({ caption, footer, cards })`
// accepts the SAME card shape this file already builds:
// { image: Buffer | { url }, caption, nativeFlow: [{ text, id }] } —
// `from()` resolves each card's nativeFlow into nativeFlowMessage buttons
// (a plain { text, id } becomes a quick_reply with that id), and
// `send()` uploads Buffer/URL card images via prepareWAMessageMedia
// (a card with no media gets a placeholder image).
// A card tap arrives as interactiveResponseMessage with
// nativeFlowResponseMessage.paramsJson.id — index.js extractCommandText
// already normalises that into ctx.text, so existing `yt:` / `cz:` id
// parsing works unchanged. Returns the sent message, or null when the
// carousel could not be sent (caller must fall back to a native list).
//
// Pre-flight image probe (run #910 live failure): Baileys fetches every
// card image and ONE bad URL poisons the whole carousel, so each URL
// card is probed BEFORE the send — HEAD (Range GET fallback), ~5s
// timeout, redirects followed, 2xx + image/* content-type only.
// Cards whose image cannot be verified are dropped; if none verify,
// null is returned and the caller falls back to the native list.

import { Carousel } from '@dnuzi/baileys';

const PROBE_TIMEOUT_MS = 5000;
const PROBE_HEADERS = {
  accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
};

function isImageResponse(response) {
  if (!response || !response.ok) return false; // 2xx only (206 included)
  return (response.headers?.get('content-type') || '').toLowerCase().startsWith('image/');
}

// Verify one image URL actually serves an image. Never throws — any
// failure (non-2xx, non-image content-type, blocked host, timeout)
// returns false. HEAD first; a server that rejects HEAD (405/501) or
// omits the content-type on HEAD gets one 1-byte Range GET instead.
export async function verifyImageUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const head = await fetch(url, {
      method: 'HEAD',
      headers: PROBE_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    if (head.ok) {
      const type = (head.headers.get('content-type') || '').toLowerCase();
      if (type.startsWith('image/')) return true;
      if (type) return false; // definitive non-image content-type
      // No content-type on HEAD — fall through to the Range GET.
    } else if (head.status !== 405 && head.status !== 501) {
      return false; // HEAD definitively failed (404/403/…) — GET would fail the same way
    }
  } catch {
    return false; // network error / timeout on HEAD — host unreachable or blocking us
  }
  // Range GET fallback (HEAD unsupported, or HEAD carried no content-type).
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { ...PROBE_HEADERS, range: 'bytes=0-0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    try { if (res.body) await res.body.cancel(); } catch {}
    return isImageResponse(res);
  } catch {
    return false;
  }
}

// Probe every URL card in parallel (one probe per unique URL) and drop
// cards whose image cannot be verified. Buffer images are local bytes
// and pass through unprobed. Never throws.
async function verifyCards(cards) {
  const cache = new Map();
  const probe = (url) => {
    if (!cache.has(url)) cache.set(url, verifyImageUrl(url));
    return cache.get(url);
  };
  const checks = await Promise.allSettled(cards.map(async (card) => {
    const image = card?.image;
    if (!image) return false;
    if (Buffer.isBuffer(image)) return true;
    const url = typeof image === 'string' ? image : image?.url;
    if (typeof url !== 'string' || !url) return false;
    return probe(url);
  }));
  return cards.filter((_, i) => checks[i]?.status === 'fulfilled' && checks[i].value === true);
}

export async function sendCarousel(sock, jid, { body, footer, cards }, quoted) {
  if (!Array.isArray(cards) || !cards.length) return null;
  const verified = await verifyCards(cards);
  if (!verified.length) {
    console.warn('[CAROUSEL] All card images failed verification; caller falls back to list.');
    return null;
  }
  if (verified.length < cards.length) {
    console.warn(`[CAROUSEL] Dropped ${cards.length - verified.length} card(s) with unverifiable images; sending ${verified.length}.`);
  }
  try {
    // Dnuz Carousel.send() requires 2–10 cards; fewer throws, which the
    // catch below turns into the null fallback (same contract as before).
    const carousel = new Carousel(sock).from({ caption: body, footer, cards: verified });
    const sent = await carousel.send(jid, quoted ? { quoted } : {});
    return sent || null;
  } catch (error) {
    console.warn('[CAROUSEL] Carousel send failed; caller falls back to list:', error?.message || error);
    return null;
  }
}

export function carouselCard({ image, caption, buttonText, buttonId }) {
  return { image, caption, nativeFlow: [{ text: buttonText, id: buttonId }] };
}
