/** The UTF-8 length of `s`, counted only as far as `limit` (past it, some count above it). */
export function utf8Length(s: string, limit = Infinity): number {
  if (s.length > limit) return limit + 1;
  let bytes = 0;
  for (let i = 0; i < s.length && bytes <= limit; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** `s` cut to at most `maxBytes` of UTF-8 at a character's boundary (as Go's
 * `textclean.Line` cuts): a character that would cross it is left out whole, never half a
 * surrogate pair. */
export function truncateUtf8(s: string, maxBytes: number): string {
  if (utf8Length(s, maxBytes) <= maxBytes) return s;
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    bytes += utf8Length(ch);
    if (bytes > maxBytes) break;
    end += ch.length;
  }
  return s.slice(0, end);
}
