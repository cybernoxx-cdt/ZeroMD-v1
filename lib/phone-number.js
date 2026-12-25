// Batch 51 — shared Sri Lankan phone-number normalisation.
//
// Eli's Advance Thinking step and `.getpp` both need the same rule:
// a number typed as `+94 76 452 0284`, `94 76 452 0284`,
// `076 452 0284` or `94764520284` is the SAME WhatsApp account.
// The old getpp regex (`/[0-9]{5,15}/`) took the first contiguous
// digit run, so a spaced number never matched at all — the request
// fell through to the song branch and died on ShaggyTech instead.
//
// Rules (Sri Lanka): strip everything but digits, then
//   - 12 digits starting `94`  -> as-is
//   - 11 digits starting `94`  -> as-is
//   - 10 digits starting `0`   -> drop the `0`, prefix `94`
//   - 9 digits starting `7`    -> prefix `94`
// Anything else -> null (not a phone number we can call).
// LID ids are NOT phone numbers and are never passed through here.

export function normalizePhoneNumber(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const digits = String(raw).replace(/[^0-9]/g, '');
  if (!digits) return null;
  if ((digits.length === 12 || digits.length === 11) && digits.startsWith('94')) return digits;
  if (digits.length === 10 && digits.startsWith('0')) return '94' + digits.slice(1);
  if (digits.length === 9 && digits.startsWith('7')) return '94' + digits;
  return null;
}

export function phoneJid(raw) {
  const n = normalizePhoneNumber(raw);
  return n ? n + '@s.whatsapp.net' : null;
}

// Find the first phone-number-shaped run in free text (spaces and
// dashes between the digits are allowed, e.g. `+94 76 452 0284`).
// Returns the normalised international digits, or null.
export function extractPhoneNumber(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/\+?\s*(\d[\d\s\-]{7,17}\d)/);
  if (!m) return null;
  return normalizePhoneNumber(m[1]);
}
