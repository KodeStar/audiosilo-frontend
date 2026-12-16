/**
 * The order of two places in one EPUB, by their CFIs, without the book (v2.8.0 B3b: a reading
 * place against a read-along map's sentences). Both sides are foliate-js CFIs (CROSS-REPO
 * section 24): the server writes KOReader's places in foliate's form, offsets in UTF-16 units
 * of the raw text. Pure.
 *
 * A CFI reads as the spine step (the path before `!`, `/6/42`), then the steps inside that
 * spine item (`/4/2/26/1`), then the character offset (`:650`). A range
 * (`epubcfi(P,/S1,/S2)`) is its start, the parent's path then the start's (`P/S1`). An id
 * assertion (`[ch01]`, `^`-escaped inside) and a side bias (`;s=a`) are read past: the steps
 * alone say where. Anything else (no `epubcfi(`, a second indirection, a step that is no
 * number, a temporal or spatial offset) is no point.
 */

/** A place a CFI names: the spine step's path, the path inside the spine item, the offset. */
export type CfiPoint = { spine: number[]; path: number[]; offset?: number };

/** Reads past an assertion at `i` (`[...]`, `^` escaping the next character); the index after
 * it, or -1 when it never closes. */
function skipAssertion(s: string, i: number): number {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '^') j++;
    else if (s[j] === ']') return j + 1;
  }
  return -1;
}

/** The steps and offset of one part of a CFI (`/4/2[x]/26/1:650`, no `!`); null when it is
 * not one. */
function parsePart(s: string): { steps: number[]; offset?: number } | null {
  const steps: number[] = [];
  let offset: number | undefined;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '[') {
      i = skipAssertion(s, i);
      if (i < 0) return null;
      continue;
    }
    if ((c !== '/' && c !== ':') || offset !== undefined) return null;
    let j = i + 1;
    while (j < s.length && s[j] >= '0' && s[j] <= '9') j++;
    if (j === i + 1) return null;
    const n = Number(s.slice(i + 1, j));
    if (c === '/') steps.push(n);
    else offset = n;
    i = j;
  }
  return { steps, offset };
}

/** Splits `s` at its top-level commas (none inside an assertion); null when an assertion never
 * closes. */
function splitRange(s: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '[') {
      const end = skipAssertion(s, i);
      if (end < 0) return null;
      i = end - 1;
    } else if (s[i] === ',') {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** The place a CFI names (a range: its start), or null when it is none the reader writes. */
export function cfiPoint(cfi: string): CfiPoint | null {
  if (!cfi.startsWith('epubcfi(') || !cfi.endsWith(')')) return null;
  const parts = splitRange(cfi.slice('epubcfi('.length, -1));
  if (!parts || (parts.length !== 1 && parts.length !== 3)) return null;
  // A range collapses to its start: the parent's path, then the start's.
  const whole = parts.length === 3 ? parts[0] + parts[1] : parts[0];
  // The one indirection, outside any assertion.
  let bang = -1;
  for (let i = 0; i < whole.length; i++) {
    if (whole[i] === '[') {
      i = skipAssertion(whole, i) - 1;
      if (i < 0) return null;
    } else if (whole[i] === '!') {
      if (bang >= 0) return null;
      bang = i;
    }
  }
  if (bang < 0) return null;
  const spine = parsePart(whole.slice(0, bang));
  const inner = parsePart(whole.slice(bang + 1));
  if (!spine || !inner || spine.offset !== undefined || spine.steps.length === 0) return null;
  return {
    spine: spine.steps,
    path: inner.steps,
    ...(inner.offset !== undefined ? { offset: inner.offset } : {}),
  };
}

/** Negative, zero or positive as `a` comes before, with or after `b` (number by number; a
 * list that is the start of the other comes first). */
function compareSteps(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/** The order of two places (`cfiPoint`): negative, zero or positive as `a` comes before, with
 * or after `b`, by the spine step first, then the path inside, then the offset (an element's
 * start, no offset, is before any of its text). */
export function compareCfi(a: CfiPoint, b: CfiPoint): number {
  return (
    compareSteps(a.spine, b.spine) ||
    compareSteps(a.path, b.path) ||
    (a.offset ?? -1) - (b.offset ?? -1)
  );
}

/** Whether `inner` is inside the element `outer` names (`outer` an element point, no offset:
 * the same spine item, its path the start of `inner`'s). */
export function pointWithin(outer: CfiPoint, inner: CfiPoint): boolean {
  return (
    outer.offset === undefined &&
    compareSteps(outer.spine, inner.spine) === 0 &&
    outer.path.length < inner.path.length &&
    outer.path.every((s, i) => inner.path[i] === s)
  );
}
