import type { Book } from '@/api/types';

import {
  bookSeriesSpan,
  samePosition,
  type SeriesSpan,
  sitsAt,
  strictSeriesSpan,
} from './series-position';

/**
 * What a book's title says of its series: the number of its "Book <n>", and what is left of
 * it without the series' name. The server reads titles by the same rules
 * (`internal/meta/seriestitle.go`, and `titleMatch` in `internal/upcoming/classify.go`), with
 * the same vectors in the same order in its `TestTitlePosition`, `TestBookPosition` and
 * `TestTitleMatch`: change the two together. Pure.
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

/** A name's `looseKey` without a leading article or a trailing "Series". */
function plainSeriesKey(name: string): string {
  return looseKey(
    name
      .trim()
      .replace(/^(?:the|an?) (?=.)/iu, '')
      .replace(/ series$/iu, ''),
  );
}

/**
 * Whether two names are one series, as the server's Upcoming takes a local series for a
 * community one (`seriesOf` in `internal/upcoming/runner.go`): the same `looseKey`, give or
 * take a leading article or a trailing "Series".
 */
export function sameSeriesName(a: string, b: string): boolean {
  const key = looseKey(a);
  if (key && key === looseKey(b)) return true;
  const plain = plainSeriesKey(a);
  return !!plain && plain === plainSeriesKey(b);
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
/** Ends what comes before a title's part: a name after it is that part's, "Dune" in "Prelude
 * to Dune" isn't. */
const PART_START = new RegExp(`(?:[)\\]},:;|(\\[{\u2013\u2014]|-${SPACE})${SPACE}*$`, 'u');
/** Words after the series' name beginning a title that may be another series': a bracket left
 * open before the "Book <n>" ("Star Wars: Dark Force Rising (The Thrawn Trilogy, Book 2)"),
 * closed ones inside it aside, one level deep ("(Drenai [publication order], Book 1)"), or a
 * second part. A comma starts none: a book's own title may hold one. */
const OTHER_PART = new RegExp(
  `[(\\[{](?:[^()\\[\\]{}]|[(\\[{][^()\\[\\]{}]*[)\\]}])*$|[\\p{L}\\p{M}\\p{N}].*(?:[:;|\u2013\u2014]|-${SPACE}).*[\\p{L}\\p{M}\\p{N}]`,
  'su',
);
/** A second count in a title (a split release's "1 of 5" and a later run's "Era 2" too), or a
 * word for several volumes in one: its "Book <n>" then isn't plainly the place of one volume. */
const OTHER_COUNT = new RegExp(
  `(?:^|${NOT_WORD})(?:(?:arcs?|books?|cycles?|eras?|parts?|seasons?|series|vols?|volumes?)` +
    `${NOT_WORD}*(?:[0-9]+|${SPELLED})|[0-9]+${SPACE}+of${SPACE}+[0-9]+|omnibus|box(?:ed)?${NOT_WORD}*set)(?:${NOT_WORD}|$)`,
  'iu',
);

/** A letter of a script written without spaces between words, where a name may end before any
 * letter (the server's `isUnspaced`). */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Where the longest series name (one of `prefixes`) that begins `title` as whole words ends,
 * 0 for none: "Wingspan" never begins with "Wing", but "三体死神永生" does with "三体". */
function seriesNameStart(title: string, prefixes: readonly string[]): number {
  const key = looseKey(title);
  if (!prefixes.some((p) => key.startsWith(p))) return 0;
  let end = 0;
  let prev = false; // the previous code point a word's
  let unspaced = false; // and of an unspaced script
  let i = 0;
  for (const c of title) {
    const word = WORD_CHAR.test(c);
    const next = UNSPACED.test(c);
    const ends = prev && (!word || unspaced || next);
    if (ends && prefixes.includes(looseKey(title.slice(0, i)))) end = i;
    prev = word;
    unspaced = next;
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
 * - a title of several parts names the series in the whole of its last part before it, or
 *   first with the book's own title alone between them, else the number may be another
 *   series' ("The Way of Kings (The Stormlight Archive, Book 1)" in "Cosmere", "The Scions of
 *   Shannara: The Heritage of Shannara, Book 1" in "Shannara", `OTHER_PART`'s in "Star Wars");
 * - no other count, box set or omnibus comes before it (`OTHER_COUNT`), but in the series' own
 *   name ("Mistborn: Era 2").
 */
export function seriesTitlePosition(title: string, series: string | undefined): number {
  const prefixes = seriesTitlePrefixes([series]);
  const m = findBook(PLACE_NUMBER, title, prefixes);
  if (!m) return 0;
  const head = title.slice(0, m.index);
  const count = bookCount(m[2], m[3]);
  if (!WORD_CHAR.test(head)) return count;
  // `rest` is `head` without the series' name, beginning it or the whole of its last part;
  // `named` is whether that part is the name.
  const begins = seriesNameStart(head, prefixes);
  const unclear = begins > 0 ? OTHER_PART : TITLE_PART;
  let rest = head.slice(begins);
  let named = !WORD_CHAR.test(rest);
  const at = seriesNameEnd(head, prefixes);
  if (at > 0 && at >= begins && PART_START.test(head.slice(0, at))) {
    rest = head.slice(begins, at);
    named = true;
  }
  const spaced = m[1].replace(SPACES, '') === '';
  if (OTHER_COUNT.test(rest) || (!named && (spaced || unclear.test(rest)))) return 0;
  return count;
}

/** How a book's title names a series work (`sameSeriesTitle`): the same key, the same rest
 * with the numbers agreeing, or not at all. */
export type SeriesTitleMatch = 'exact' | 'loose' | 'none';

/** A title as it names one book of a series (`seriesTitleReader`). `numbered` is a title that is
 * the series' name and its "Book <n>" alone ("The Primal Hunter: Book Two"): no rest, but a
 * volume plainly named. */
export type SeriesTitle = { key: string; rest: string; book: number; numbered: boolean };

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
  const key = looseKey(raw);
  const rest = looseKey(raw.slice(start, end));
  const numbered = !!m && book > 0 && !rest && key !== looseKey(m[0]);
  return { key, rest, book, numbered };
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
 * and not empty (or the book's title is the series and its number alone, and the work's the
 * same number), and, when the book's title carries "Book <n>", the work sits at position n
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
  if (b.rest !== w.rest || (!b.rest && (!b.numbered || b.book !== w.book))) return 'none';
  if (b.book === 0) return 'loose';
  if (w.book !== 0 && w.book !== b.book) return 'none';
  // A range never matches; a single position must be n.
  const span = strictSeriesSpan(workPosition);
  if (!span) return 'loose';
  const single = samePosition(span.start, span.end ?? span.start);
  return single && samePosition(span.start, b.book) ? 'loose' : 'none';
}

/**
 * Which of `named`, the works of a book's whole title (`sameSeriesTitle`'s `exact`), is the
 * book, `n` the place that title states: the only one, wherever it sits ("The Lion Mistress:
 * Book 3" is number 7 of The Eburosi Chronicles, the 3 its trilogy's), of several the one at
 * `n`, else none (the title doesn't say which). The server's `WholeTitleWork`.
 */
export function wholeTitleWork<T extends { id: string; position: string }>(
  named: readonly T[],
  n: number,
): T | undefined {
  if (named.every((w) => w.id === named[0].id)) return named[0];
  return named.find((w) => sitsAt(w.position, { start: n }));
}

/**
 * A book's effective place in its `series` (start 0 for none): its own number, which always
 * wins, else the "Book <n>" its title states (`seriesTitlePosition`), for a book in one series
 * (the title doesn't say which of several it counts) whose number no admin cleared
 * (`series_unnumbered`). The server's `BookPosition`, by which it places a rail's `local` and
 * Upcoming holds.
 */
export function bookSeriesPlace(
  book: Pick<
    Book,
    'title' | 'series' | 'series_index' | 'series_index_end' | 'series_list' | 'series_unnumbered'
  >,
): SeriesSpan {
  if (book.series_index > 0) return bookSeriesSpan(book);
  if (book.series_unnumbered || (book.series_list?.length ?? 0) > 1) return { start: 0 };
  return { start: seriesTitlePosition(book.title, book.series) };
}
