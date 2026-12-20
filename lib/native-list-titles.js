// Shared native-list row rule for every movie plugin (tamil, ginisisila,
// mflixlk, subzlk, cinesubz, cinesubz2, moviebox) — ONE rule, same
// behaviour everywhere. WhatsApp native-list row titles are short, so a
// hard cut chops titles mid-word ("Spider-Man: Brand New"); instead the
// title is shortened at a word boundary and the FULL title always rides
// in the row description, where there is room for it.
//
//   Row title:       smart truncation, max 24 chars, cut at a word
//                    boundary, "…" appended. Titles <= 24 chars stay whole.
//   Row description: FULL title + year/type/rating (or other meta).
//   Numbered text fallback (where it exists): full titles, unchanged.
export const NATIVE_ROW_TITLE_MAX = 24;
export const NATIVE_ROW_DESCRIPTION_MAX = 72;

const normalise = v => String(v ?? '').replace(/\s+/g, ' ').trim();

// Shorten a row title to at most `max` characters without ever cutting
// mid-word: take the first (max - 1) characters, back up to the last
// space, append "…". A title that already fits is returned whole (no "…").
// A single word longer than the limit has no word boundary to cut at, so
// it is hard-cut at (max - 1) + "…" instead.
export function smartTruncateTitle(title, max = NATIVE_ROW_TITLE_MAX) {
  const t = normalise(title);
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
  return base + '…';
}

// Row description: the FULL title first (never truncated here), then the
// meta (year / type / rating / …). Capped at 72 chars — the row
// description limit every plugin already uses.
export function fullTitleDescription(title, meta, max = NATIVE_ROW_DESCRIPTION_MAX) {
  const t = normalise(title);
  const m = normalise(meta);
  const out = m ? t + ' • ' + m : t;
  return out.length > max ? out.slice(0, max) : out;
}
