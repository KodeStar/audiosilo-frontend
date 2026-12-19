import type { Book } from '@/api/types';

import { bookSeriesSpan, samePosition, type SeriesSpan, strictSeriesSpan } from './series-position';

/**
 * What a book's title says of its series: the number of its "Book <n>", and what is left of
 * it without the series' name. The server reads titles by the same rules
 * (`internal/meta/seriestitle.go`, and `titleMatch` in `internal/upcoming/classify.go`), with
 * the same vectors in the same order in its `TestTitlePosition` and `TestTitleMatch`: change
 * the two together. Pure.
 */

/**
 * Titles and names compared loosely: case, accents, punctuation and spacing ignored. The
 * server's `match.SeriesKey` (pkg/match/serieskey.go) to the letter, so the series page and
 * the server's Upcoming hold the same books: NFKD ("Ⅱ", "ﬁ" and full-width letters meet
 * their plain forms), every letter and number kept, each lowercased on its own (Go's
 * `strings.ToLower`: an upper-case Greek title's last sigma is "σ", never a final "ς").
 */
export function looseKey(s: string | undefined): string {
  const v = s ?? '';
  const kept = (typeof v.normalize === 'function' ? v.normalize('NFKD') : v).replace(
    /[^\p{L}\p{N}]+/gu,
    '',
  );
  let key = '';
  for (const c of kept) key += c.toLowerCase();
  return key;
}

/** White space as the server's `unicode.IsSpace` has it (`\s` differs: U+0085, U+FEFF). */
const SPACE = '[\\t-\\r\\x85\\p{Z}]';
const SPACES = new RegExp(`${SPACE}+`, 'u');

/**
 * The keys a title may spell the series with (`sameSeriesTitle`, `seriesTitlePosition`): each
 * name's `looseKey`, and the same with a leading "the" word dropped when it has one or added
 * when not, longest first (the server's `SeriesPrefixes`).
 */
export function seriesTitlePrefixes(seriesNames: readonly (string | undefined)[]): string[] {
  const prefixes = new Set<string>();
  for (const name of seriesNames) {
    const key = looseKey(name);
    if (!key) continue;
    prefixes.add(key);
    // "The Primal Hunter" and "Primal Hunter" both, never "Theodore" as "odore". "The"
    // then any white space, as the server's `strings.Fields`.
    const words = (name ?? '').split(SPACES).filter(Boolean);
    if (words.length > 1 && words[0].toLowerCase() === 'the') {
      const rest = looseKey(words.slice(1).join(' '));
      if (rest) prefixes.add(rest);
    } else {
      prefixes.add(`the${key}`);
    }
  }
  // The longest prefix first: "theexpanse" before "expanse" would leave "the" behind.
  return [...prefixes].sort((x, y) => y.length - x.length);
}

/** The numbers a title spells out, from one. */
const NUMBER_WORDS = (
  'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen ' +
  'sixteen seventeen eighteen nineteen twenty'
).split(' ');
const SPELLED = `(${NUMBER_WORDS.join('|')})`;
/** Not a letter, mark or number. A mark is part of its word, so a decomposed accent (NFD, as
 * macOS folder names) never breaks it. */
const NOT_WORD = '[^\\p{L}\\p{M}\\p{N}]';
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;

/**
 * A title's trailing "Book <n>" ("(Book 8)", ", Book #8.", "Book Eight"), "Book" a word of its
 * own: "Notebook 2" and "Cafe\u0301book 2" carry none.
 */
const BOOK_NUMBER = new RegExp(
  `(?:^|${NOT_WORD})book(?:${NOT_WORD}*([0-9]+)|${NOT_WORD}+${SPELLED})${NOT_WORD}*$`,
  'iu',
);
/**
 * The "Book <n>" a position is read from (`seriesTitlePosition`): `BOOK_NUMBER`'s, but set off
 * by what comes before it (the first group: the title's start, a separator, or only space), of
 * three digits at most, and with nothing but brackets and separators after it ("Book 1 &" is
 * none).
 */
const PLACE_NUMBER = new RegExp(
  `(^|[,:;|(\\[{\u2013\u2014]${SPACE}*|-${SPACE}+|${SPACE}+)` +
    `book(?:${SPACE}*#?${SPACE}*([0-9]{1,3})|${SPACE}+${SPELLED})` +
    `(?:${SPACE}|[)\\]},.;:|(\\[{\u2013\u2014\\-])*$`,
  'iu',
);
/** What ends one part of a title and starts another. */
const TITLE_PART = new RegExp(`[,:;|(\\[{\u2013\u2014]|-${SPACE}`, 'u');
/** A second count in a title, or a word for several volumes in one: its "Book <n>" then isn't
 * plainly the place of one volume. */
const OTHER_COUNT = new RegExp(
  `(?:^|${NOT_WORD})(?:(?:books?|vols?|volumes?|parts?)${NOT_WORD}*(?:[0-9]+|${SPELLED})|` +
    `omnibus|box(?:ed)?${NOT_WORD}*set)(?:${NOT_WORD}|$)`,
  'iu',
);

/** Where the longest series name (one of `prefixes`) that begins `title` as whole words ends,
 * 0 for none: "Wingspan" never begins with "Wing". */
function seriesNameStart(title: string, prefixes: readonly string[]): number {
  const key = looseKey(title);
  if (!prefixes.some((p) => key.startsWith(p))) return 0;
  let end = 0;
  let prev = false; // the previous code point a word's
  let i = 0;
  for (const c of title) {
    const word = WORD_CHAR.test(c);
    if (prev && !word && prefixes.includes(looseKey(title.slice(0, i)))) end = i;
    prev = word;
    i += c.length;
  }
  return prev && prefixes.includes(key) ? title.length : end;
}

/**
 * Where the longest series name (one of `prefixes`) that ends `title` as whole words, after at
 * least one other word, starts; -1 for none: "Diary of a Wimpy Kid" in "Hard Luck - Diary of a
 * Wimpy Kid," or "The Meltdown: Diary of a Wimpy Kid", whatever joins them (" - ", ": ", ", ",
 * a space). A name inside a word ("Wing" in "Redwing") or mid-title is never one.
 */
function seriesNameEnd(title: string, prefixes: readonly string[]): number {
  const key = looseKey(title);
  // The usual title: no key per word of it.
  if (!prefixes.some((p) => key.length > p.length && key.endsWith(p))) return -1;
  let seen = false; // a word seen before
  let prev = false; // the previous code point a word's
  let i = 0;
  for (const c of title) {
    const word = WORD_CHAR.test(c);
    if (word && seen && !prev && prefixes.includes(looseKey(title.slice(i)))) return i;
    seen ||= word;
    prev = word;
    i += c.length;
  }
  return -1;
}

/** `re`'s match ending `title` ("Hard Luck (Book 8)") or ending what comes before the series
 * name that does ("Hard Luck (Book 8) - Diary of a Wimpy Kid"). */
function findBook(re: RegExp, title: string, prefixes: readonly string[]): RegExpExecArray | null {
  const m = re.exec(title);
  if (m) return m;
  const i = seriesNameEnd(title, prefixes);
  return i > 0 ? re.exec(title.slice(0, i)) : null;
}

/** The number a "Book <n>" match reads: its digits, else the one spelled out; 0 for none. */
function bookCount(digits: string | undefined, word: string | undefined): number {
  if (digits === undefined) return NUMBER_WORDS.indexOf((word ?? '').toLowerCase()) + 1;
  const n = Number(digits);
  return Number.isSafeInteger(n) ? n : 0;
}

/**
 * The place in the series named `series` that a title states as "Book <n>" (digits, or "one"
 * to "twenty"), 0 for none: "Diary of a Wimpy Kid, Book 8", "Hard Luck (Book Eight)", "Hard
 * Luck (Book 8) - Diary of a Wimpy Kid" (the server's `TitlePosition`). An unclear title gives
 * none:
 * - the "Book <n>" ends the title, or only the series' name follows it, and it is a whole
 *   number alone ("Book 2.5", "Book 1 & 2", "Books 1-3" are none);
 * - it is set off by a separator or by the series' name before it: "The Jungle Book 2" is a
 *   title, "Diary of a Wimpy Kid Book 8" a place;
 * - a title of several parts names the series first or last before it, else the number may be
 *   another series' ("The Way of Kings (The Stormlight Archive, Book 1)" in "Cosmere");
 * - no other count, box set or omnibus comes before it (`OTHER_COUNT`).
 */
export function seriesTitlePosition(title: string, series: string | undefined): number {
  const prefixes = seriesTitlePrefixes([series]);
  const m = findBook(PLACE_NUMBER, title, prefixes);
  if (!m) return 0;
  const head = title.slice(0, m.index);
  if (OTHER_COUNT.test(head)) return 0;
  if (WORD_CHAR.test(head)) {
    const begins = seriesNameStart(head, prefixes) > 0;
    const ends = seriesNameEnd(head, prefixes) > 0 || prefixes.includes(looseKey(head));
    const spaced = m[1].replace(SPACES, '') === '';
    if (!ends && (spaced || (!begins && TITLE_PART.test(head)))) return 0;
  }
  return bookCount(m[2], m[3]);
}

/** How a book's title names a series work (`sameSeriesTitle`): the same key, the same rest
 * with the numbers agreeing, or not at all. */
export type SeriesTitleMatch = 'exact' | 'loose' | 'none';

/** A title as it names one book of a series (`seriesTitleReader`). */
export type SeriesTitle = { key: string; rest: string; book: number };

/**
 * A title as `sameSeriesTitle` compares it (the server's `ReadSeriesTitle`): its `looseKey`, its
 * "Book <n>"'s number (0 for none, `BOOK_NUMBER`: wider than `seriesTitlePosition`, as here it
 * only ever rules a book out), and its rest: the key without a series name beginning it as
 * whole words, that "Book <n>", and a series name ending what is left when something stays:
 * "Hard Luck - Diary of a Wimpy Kid, Book 8" and "Hard Luck (Book 8) - Diary of a Wimpy Kid"
 * leave "hardluck". The prefix goes first, so a series named "... Book" keeps its own word:
 * "Jungle Book 2" in "The Jungle Book" leaves "2".
 */
function readSeriesTitle(title: string | undefined, prefixes: readonly string[]): SeriesTitle {
  const raw = title ?? '';
  const start = seriesNameStart(raw, prefixes);
  let end = raw.length;
  let head = raw; // the title before its "Book <n>"
  const m = findBook(BOOK_NUMBER, raw, prefixes);
  const book = m ? bookCount(m[1], m[2]) : 0;
  if (m && book) {
    head = raw.slice(0, m.index);
    // Else the "Book" is the series name's own.
    if (m.index >= start) end = m.index;
  }
  const i = seriesNameEnd(head, prefixes);
  if (i > start && looseKey(raw.slice(start, i))) end = i;
  return { key: looseKey(raw), rest: looseKey(raw.slice(start, end)), book };
}

/**
 * Reads titles for `sameSeriesTitle` in a series known by `names` (the rail's and the book's
 * own), each title once however many it is compared with: a page compares up to every work
 * of a rail with every copy elsewhere. Keep one for one build, not longer.
 */
export function seriesTitleReader(
  names: readonly (string | undefined)[],
): (title: string | undefined) => SeriesTitle {
  const prefixes = seriesTitlePrefixes(names);
  const read = new Map<string | undefined, SeriesTitle>();
  return (title) => {
    let t = read.get(title);
    if (!t) read.set(title, (t = readSeriesTitle(title, prefixes)));
    return t;
  };
}

/**
 * How a book's title names a series work at `workPosition` (server#665), both read by one
 * `seriesTitleReader`: `exact` when their keys are equal; `loose` when their rests are equal
 * and not empty, and, when the book's title carries "Book <n>", the work sits at position n
 * (or has none) and its own title carries no other number. So "Diary of a Wimpy Kid: Hard
 * Luck (Book 8)" and "Hard Luck - Diary of a Wimpy Kid, Book 8" in "Diary of a Wimpy Kid" name
 * "Hard Luck" at 8, while "Azarinth Healer: A LitRPG Adventure (Book 5)" never names the
 * work at 1 of that title. A bare number is never dropped: "Primal Hunter 15" never names
 * "Primal Hunter 16", and a title that is only the series' name names nothing. The server's
 * Upcoming holds a member by the same rule (`titleMatch`).
 */
export function sameSeriesTitle(
  b: SeriesTitle,
  w: SeriesTitle,
  workPosition: string | undefined,
): SeriesTitleMatch {
  if (!b.key || !w.key) return 'none';
  if (b.key === w.key) return 'exact';
  if (!b.rest || b.rest !== w.rest) return 'none';
  if (b.book === 0) return 'loose';
  if (w.book !== 0 && w.book !== b.book) return 'none';
  // A range never matches; a single position must be n.
  const span = strictSeriesSpan(workPosition);
  if (!span) return 'loose';
  const single = samePosition(span.start, span.end ?? span.start);
  return single && samePosition(span.start, b.book) ? 'loose' : 'none';
}

/**
 * A book's effective place in its `series` (start 0 for none): its own number, which always
 * wins, else the "Book <n>" its title states (`seriesTitlePosition`), for a book in one series
 * (the title doesn't say which of several it counts). The server's `BookPosition`, by which it
 * places a rail's `local` and Upcoming holds.
 */
export function bookSeriesPlace(
  book: Pick<Book, 'title' | 'series' | 'series_index' | 'series_index_end' | 'series_list'>,
): SeriesSpan {
  if (book.series_index > 0) return bookSeriesSpan(book);
  if ((book.series_list?.length ?? 0) > 1) return { start: 0 };
  return { start: seriesTitlePosition(book.title, book.series) };
}
