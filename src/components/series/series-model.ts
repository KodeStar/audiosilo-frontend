import type {
  Book,
  BookMetaSeries,
  BookRef,
  BookMetaSeriesWork,
  CoverColor,
  Progress,
  SeriesMembership,
} from '@/api/types';
import { contentKey } from '@/lib/content-key';
import { bookTitle } from '@/lib/paths';
import { isInProgress, type SavedProgressView, savedProgressView } from '@/lib/progress-view';
import { yearOf } from '@/lib/published';
import { releaseIsFuture } from '@/lib/release-date';
import {
  bookSeriesNumber,
  bookSeriesSpan,
  parseSeriesPosition,
  placedPositionLabel,
  railPositionLabel,
  samePosition,
  type SeriesSpan,
  seriesPositionValue,
  seriesSpan,
  spanCovers,
  spanEnd,
  strictSeriesSpan,
} from '@/lib/series-position';
import type { SeriesView } from '@/lib/series-orderings';

/**
 * The series page's model (pure, tested): one ordered list of ENTRIES, built from the
 * listener's own books in the series plus, when the server matched one of them to the
 * community metadata, the series rail in the chosen reading order.
 *
 * An entry is one of three kinds:
 * - `owned`: a book on this connection's server (any library: a rail entry's `local`
 *   can point at another library than the page's);
 * - `elsewhere`: not on this server, but a copy is on another connected server ("On
 *   Maya's Shelf"), found by title (and author) among that server's books;
 * - `ghost`: on no server the listener can reach. A community ghost has its real title
 *   and a link out; a LOCAL gap (no community data: an integer missing between the
 *   owned books' `series_index`es) is only "Book 3".
 *
 * A position may be a range (an omnibus of books 1-3: a book's `series_index_end`, a
 * rail entry's "1-3"). Its entry is placed once, at its start, shows "1-3", and holds
 * every slot in it: no gap or ghost is drawn for the slots it covers.
 */

/** Where an entry can be played or opened: a book on one connection. `book` is its list
 * row when loaded (a rail entry in another library starts without one). */
export type SeriesCopy = {
  connectionId: string;
  connectionName: string;
  libraryId: number;
  path: string;
  book?: Book;
};

type EntryFields = {
  /** Stable across reading orders (the work id when there is one), for keys and moves. */
  key: string;
  /** Its place in the shown order ("3", "2.5", "1-3"), '' when it has none. */
  position: string;
  /** Absent only for a local gap, which has no title to show. */
  title?: string;
  workId?: string;
  /** The work's page on the metadata site (community entries only). */
  webUrl?: string;
  /** Listening length in seconds, when a copy is known. */
  seconds?: number;
  /** 0..1 listened (1 when finished). */
  fraction: number;
  started: boolean;
  finished: boolean;
  updatedAt?: string;
  /** "2012", from the copy's `published`; a ghost's from its first release once that is
   * out (`release_date`). */
  year?: string;
  /** A ghost's first release as the community metadata states it ("2026-11-12", "2027"),
   * set only while it is still ahead: shown as "Out <date>". */
  outDate?: string;
  narrator?: string;
  coverColor?: CoverColor;
  coverVersion?: string;
};

/** One recording of a work the listener owns, with the listener's progress in it. */
export type SeriesRecording = { copy: SeriesCopy } & SavedProgressView;

/** One entry of the series: a book with a copy to play or open (`owned` here,
 * `elsewhere` on another server), or a `ghost` nobody has. An owned work held in more than
 * one recording (server#241) is ONE entry: `copy` is the recording it shows (`pickShown`)
 * and `recordings` lists them all, that one included, each with its own progress. */
export type SeriesEntry =
  | (EntryFields & { kind: 'owned'; copy: SeriesCopy; recordings?: SeriesRecording[] })
  | (EntryFields & { kind: 'elsewhere'; copy: SeriesCopy; recordings?: undefined })
  | (EntryFields & { kind: 'ghost'; copy?: undefined; recordings?: undefined });

/** The saved progress the model reads (the server rows of `useAllProgressAll`). */
export type ProgressLike = Pick<Progress, 'position' | 'duration' | 'finished' | 'updated_at'>;
export type ProgressLookup = (
  connectionId: string,
  libraryId: number,
  path: string,
) => ProgressLike | undefined;

/** A book on another connection, as search returns it tagged with its source. */
export type ElsewhereBook = Book & { connectionId: string; connectionName: string };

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

/**
 * The title-key prefixes a series' names give (`sameSeriesTitle`): each name's
 * `looseKey`, and the same with a leading "the" word dropped when it has one or added
 * when not, longest first so the longest is cut. The server's `seriesPrefixes`
 * (`internal/upcoming/classify.go`) to the letter.
 */
export function seriesTitlePrefixes(seriesNames: readonly (string | undefined)[]): string[] {
  const prefixes = new Set<string>();
  for (const name of seriesNames) {
    const key = looseKey(name);
    if (!key) continue;
    prefixes.add(key);
    // "The Primal Hunter" and "Primal Hunter" both, never "Theodore" as "odore". "The"
    // then any white space, as the server's `strings.Fields`.
    const words = (name ?? '').split(/\s+/u).filter(Boolean);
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

/**
 * A title's trailing "Book <n>" ("(Book 8)", ", Book #8.", "Book 8"), "Book" a word of its
 * own: "Notebook 2" and "Book Five" carry none. The server's `bookNumber`
 * (`internal/upcoming/classify.go`) to the letter.
 */
const BOOK_NUMBER = /(?:^|[^\p{L}\p{N}])book[^\p{L}\p{N}]*([0-9]+)[^\p{L}\p{N}]*$/iu;

/** How a book's title names a series work (`sameSeriesTitle`): the same key, the same rest
 * with the numbers agreeing, or not at all. */
export type SeriesTitleMatch = 'exact' | 'loose' | 'none';

/**
 * A title as `sameSeriesTitle` reads it (the server's `readTitle`): its `looseKey`, its
 * trailing "Book <n>"'s number (0 for none), and its rest: the key with the longest series
 * prefix that fits cut, THEN that "Book <n>" dropped, THEN a series name ending what is left
 * (`seriesTitleSuffix`) dropped when something stays: "Hard Luck - Diary of a Wimpy Kid,
 * Book 8" leaves "hardluck". The prefix goes first, so a series named "... Book" keeps its
 * own word: "Jungle Book 2" in "The Jungle Book" leaves "2".
 */
function readSeriesTitle(title: string | undefined, prefixes: readonly string[]) {
  const raw = title ?? '';
  const key = looseKey(raw);
  const prefix = prefixes.find((p) => key.startsWith(p));
  let rest = prefix ? key.slice(prefix.length) : key;
  let head = raw; // the title before its "Book <n>"
  const m = BOOK_NUMBER.exec(raw);
  const n = m ? Number(m[1]) : 0;
  const book = m && Number.isSafeInteger(n) && n > 0 ? n : 0;
  if (m && book) {
    const tail = looseKey(raw.slice(m.index));
    if (rest.endsWith(tail)) rest = rest.slice(0, rest.length - tail.length);
    head = raw.slice(0, m.index);
  }
  // Scanned only when some series name could still end the rest: the same answer as
  // always scanning, without a `looseKey` per word of every title the rail compares.
  if (prefixes.some((p) => rest.length > p.length && rest.endsWith(p))) {
    const suffix = seriesTitleSuffix(head, prefixes);
    if (suffix && rest.length > suffix.length && rest.endsWith(suffix)) {
      rest = rest.slice(0, rest.length - suffix.length);
    }
  }
  return { key, rest, book };
}

/**
 * A letter, mark or number: a word's code point (`seriesTitleSuffix`). A mark counts so a
 * decomposed accent (NFD, as macOS folder names) never breaks its word.
 */
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;

/**
 * The key of the longest series name (one of `prefixes`) that ends `head` as whole words
 * after at least one other word, '' for none: "Diary of a Wimpy Kid" in "Hard Luck - Diary
 * of a Wimpy Kid," or "The Meltdown: Diary of a Wimpy Kid", whatever joins them (" - ",
 * ": ", ", ", a space). A name inside a word ("Wing" in "Redwing") or mid-title is never
 * one. The server's `seriesSuffix` (`internal/upcoming/classify.go`) to the letter: a word
 * starts at a letter, mark or number after any other code point.
 */
function seriesTitleSuffix(head: string, prefixes: readonly string[]): string {
  let seen = false; // a word seen before
  let prev = false; // the previous code point a word's
  let i = 0;
  for (const c of head) {
    const word = WORD_CHAR.test(c);
    if (word && seen && !prev) {
      const key = looseKey(head.slice(i));
      if (prefixes.includes(key)) return key;
    }
    seen ||= word;
    prev = word;
    i += c.length;
  }
  return '';
}

/**
 * How a book's title names a series work at `workPosition` (server#665): `exact` when
 * their `looseKey`s are equal; `loose` when their rests (`readSeriesTitle`, with
 * `seriesTitlePrefixes` of the rail's name and the book's series) are equal and not
 * empty, and, when the book's title carries "Book <n>", the work sits at position n (or
 * has none) and its own title carries no other number. So "Diary of a Wimpy Kid: Hard Luck (Book 8)"
 * and "Hard Luck - Diary of a Wimpy Kid, Book 8" in "Diary of a Wimpy Kid" name
 * "Hard Luck" at 8, while "Azarinth Healer: A LitRPG Adventure (Book 5)" never names the
 * work at 1 of that title. A bare number is never dropped: "Primal Hunter 15" never names
 * "Primal Hunter 16", and a title that is only the series' name names nothing. The
 * server's Upcoming holds a member by the same rule (`titleMatch` in
 * `internal/upcoming/classify.go`, the same vectors in its `TestTitleMatch`); change the
 * two together.
 */
export function sameSeriesTitle(
  bookTitle: string | undefined,
  workTitle: string | undefined,
  workPosition: string | undefined,
  prefixes: readonly string[],
): SeriesTitleMatch {
  const b = readSeriesTitle(bookTitle, prefixes);
  const w = readSeriesTitle(workTitle, prefixes);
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

function progressFields(copy: SeriesCopy, progressOf: ProgressLookup): SavedProgressView {
  return savedProgressView(
    progressOf(copy.connectionId, copy.libraryId, copy.path),
    copy.book?.duration ?? 0,
  );
}

function copyFields(copy: SeriesCopy): Partial<EntryFields> {
  const b = copy.book;
  if (!b) return {};
  return {
    seconds: b.duration > 0 ? b.duration : undefined,
    year: yearOf(b.published),
    narrator: b.narrator || undefined,
    coverColor: b.cover_color,
    coverVersion: b.cover_version,
  };
}

function bookCopy(book: Book, connectionId: string, connectionName: string): SeriesCopy {
  return { connectionId, connectionName, libraryId: book.library_id, path: book.rel_path, book };
}

/** Every series a book is in, its main one first (`series_list`, else its `series`). */
export function seriesOf(
  book: Pick<Book, 'series' | 'series_index' | 'series_index_end' | 'series_list'>,
): SeriesMembership[] {
  if (book.series_list?.length) return book.series_list;
  if (!book.series) return [];
  return [{ name: book.series, position: book.series_index, position_end: book.series_index_end }];
}

/**
 * The book as it stands in the series `name`: its `series`, `series_index` and
 * `series_index_end` that series' name and its position there (a range's end only when
 * it is one there), so a series page orders and numbers it by
 * that series, not its main one (Guards! Guards! is book 1 of City Watch though
 * Discworld #8). The name matches exactly, else loosely (case and punctuation
 * aside); undefined when the book isn't in the series.
 */
export function inSeries<T extends Book>(book: T, name: string): T | undefined {
  const all = seriesOf(book);
  let s = all.find((x) => x.name === name);
  if (!s) {
    const key = looseKey(name);
    s = all.find((x) => looseKey(x.name) === key);
  }
  if (!s) return undefined;
  if (
    s.name === book.series &&
    s.position === book.series_index &&
    s.position_end === book.series_index_end
  ) {
    return book;
  }
  return { ...book, series: s.name, series_index: s.position, series_index_end: s.position_end };
}

/** Sort a series' own books: by `series_index` (or `positionOf`, a book's place in
 * the series sorted by when that isn't its main one), unnumbered (0) last, then by
 * title. */
export function sortSeriesBooks(
  books: readonly Book[],
  positionOf: (book: Book) => number = (book) => book.series_index,
): Book[] {
  return [...books].sort((a, b) => {
    const pa = positionOf(a);
    const pb = positionOf(b);
    const ia = pa > 0 ? pa : Infinity;
    const ib = pb > 0 ? pb : Infinity;
    if (ia !== ib) return ia - ib;
    return a.title.localeCompare(b.title);
  });
}

/** Past this many numbered places a gap-filled shelf would be mostly ghosts; gaps are
 * then not drawn (an owned "book 400" doesn't conjure 399 ghosts). */
const MAX_LOCAL_GAPS = 60;

/** The whole numbers missing below the highest owned position: 1, 2 and 4 owned means
 * book 3 is missing. A range holds every whole number in it (1-3 and 4 owned: none
 * missing); fractional positions (3.5) never make gaps of their own. */
export function localGaps(positions: readonly (number | SeriesSpan)[]): number[] {
  const held = new Set<number>();
  let top = 0;
  for (const p of positions) {
    const span = typeof p === 'number' ? seriesSpan(p) : p;
    if (!(span.start > 0)) continue;
    const end = spanEnd(span);
    for (let n = Math.ceil(span.start); n <= end; n++) held.add(n);
    top = Math.max(top, Math.floor(end));
  }
  const gaps: number[] = [];
  for (let n = 1; n <= top; n++) {
    if (held.has(n)) continue;
    gaps.push(n);
    if (gaps.length > MAX_LOCAL_GAPS) return [];
  }
  return gaps;
}

type Source = {
  /** The page's connection and its name. */
  connectionId: string;
  connectionName: string;
  progressOf: ProgressLookup;
  /** Books in this series on the listener's OTHER connections. */
  elsewhere?: readonly ElsewhereBook[];
  /** The clock a ghost's release date is read against (tests); now by default. */
  now?: Date;
};

/** What places an entry with a copy; its title and facts come from the copy. */
type PlaceFields = Pick<EntryFields, 'key' | 'position' | 'workId' | 'webUrl'>;

/**
 * The recording a work's entry shows (server#241): the one the listener is on (started,
 * not finished; the latest played of several), else the latest finished one (the work is
 * read), else the first, which the caller puts first: the server's pick (`local`), or the
 * first in series order.
 */
function pickShown(recordings: readonly SeriesRecording[]): SeriesRecording {
  const latest = (pick: (r: SeriesRecording) => boolean) =>
    recordings
      .filter(pick)
      .reduce<SeriesRecording | undefined>(
        (best, r) => (!best || (r.updatedAt ?? '') > (best.updatedAt ?? '') ? r : best),
        undefined,
      );
  return latest((r) => r.started && !r.finished) ?? latest((r) => r.finished) ?? recordings[0];
}

/**
 * An owned entry for a work held in `copies` (one or more recordings, the server's pick or
 * the first in series order first): one spine, showing `pickShown`'s copy, with every
 * recording listed when there is more than one. `title` names a copy by its book.
 */
function workEntry(
  fields: PlaceFields,
  copies: readonly SeriesCopy[],
  progressOf: ProgressLookup,
  title: (copy: SeriesCopy) => string,
): SeriesEntry {
  const recordings: SeriesRecording[] = copies.map((copy) => ({
    copy,
    ...progressFields(copy, progressOf),
  }));
  const shown = pickShown(recordings);
  return {
    ...fields,
    title: title(shown.copy),
    kind: 'owned',
    ...copyFields(shown.copy),
    ...shown,
    ...(recordings.length > 1 ? { recordings } : {}),
  };
}

/** The series' own books in series order, those of one work together (server#241): each
 * group is one work, in the place of its first book. A book without a `work_id` (an older
 * server, community metadata off, an unmatched book) is a group of its own. */
function groupByWork(books: readonly Book[]): Book[][] {
  const groups: Book[][] = [];
  const byWork = new Map<string, Book[]>();
  for (const b of books) {
    const group = b.work_id ? byWork.get(b.work_id) : undefined;
    if (group) {
      group.push(b);
      continue;
    }
    const fresh = [b];
    groups.push(fresh);
    if (b.work_id) byWork.set(b.work_id, fresh);
  }
  return groups;
}

/** Puts `entry` before the first entry numbered past `n` (an unnumbered one counts as
 * `unnumbered`), or at the end. */
function insertByPosition(out: SeriesEntry[], entry: SeriesEntry, n: number, unnumbered: number) {
  const at = out.findIndex((e) => (seriesPositionValue(e.position) ?? unnumbered) > n);
  if (at === -1) out.push(entry);
  else out.splice(at, 0, entry);
}

/** A copy on another server: its facts and the listener's progress in it. */
function elsewhereEntry(
  fields: PlaceFields,
  match: ElsewhereBook,
  progressOf: ProgressLookup,
): SeriesEntry {
  const copy = bookCopy(match, match.connectionId, match.connectionName);
  return {
    ...fields,
    title: bookTitle(match.title, match.rel_path),
    kind: 'elsewhere',
    copy,
    ...copyFields(copy),
    ...progressFields(copy, progressOf),
  };
}

/** A `groupByWork` group (one book, or every recording of its work): one entry at its first
 * book's place, by that book's own `series_index` (and `series_index_end`). A work's is keyed
 * `r:` (never a rail entry's `w:`, which a rail work it was not placed on keeps). */
function ownedBookEntry(group: readonly Book[], src: Source): SeriesEntry {
  const b = group[0];
  return workEntry(
    {
      key:
        group.length > 1
          ? `r:${b.work_id}`
          : `b:${contentKey(src.connectionId, b.library_id, b.rel_path)}`,
      position: bookSeriesNumber(b),
    },
    group.map((x) => bookCopy(x, src.connectionId, src.connectionName)),
    src.progressOf,
    (c) => bookTitle(c.book?.title, c.path),
  );
}

/**
 * The page with no community rail (and a Library series card's mini shelf): the owned
 * books by `series_index`, the recordings of one work as one entry (`groupByWork`), with a
 * dashed "Book N" ghost for each whole-number gap (or, when another server has a book of
 * the same series starting at that number, its copy there: a range there fills every gap
 * it covers, once).
 */
export function localEntries(books: readonly Book[], src: Source): SeriesEntry[] {
  const groups = groupByWork(sortSeriesBooks(books));
  const out = groups.map((g) => ownedBookEntry(g, src));
  let filled: SeriesSpan | undefined;
  // The slots the entries hold: a work's at its first book's place only, so a second
  // recording tagged with another number leaves that number a gap (fe#313), not a slot
  // held by nothing on the shelf.
  for (const n of localGaps(groups.map((g) => bookSeriesSpan(g[0])))) {
    if (filled && spanCovers(filled, n)) continue;
    const match = src.elsewhere?.find((b) => b.series_index === n);
    const fields = { key: `g:${n}`, position: match ? bookSeriesNumber(match) : String(n) };
    if (match) filled = bookSeriesSpan(match);
    const entry: SeriesEntry = match
      ? elsewhereEntry(fields, match, src.progressOf)
      : { ...fields, kind: 'ghost', ...NOTHING };
    insertByPosition(out, entry, n, Infinity);
  }
  return out;
}

/** Whether a ghost's whole place on the rail is inside a range a copy holds (an owned
 * or elsewhere omnibus "1-3" holds the ghosts at 1, 2, 3 and "1-3"). A copy at a single
 * position never hides a ghost: the rail and the book may just disagree about it. */
function heldByRange(ghost: SeriesEntry, copies: readonly SeriesSpan[]): boolean {
  const own = parseSeriesPosition(ghost.position);
  return (
    own !== undefined && copies.some((c) => spanCovers(c, own.start) && spanCovers(c, spanEnd(own)))
  );
}

const NOTHING = { fraction: 0, started: false, finished: false } as const;

/** A ghost's release fields (Track U2): the date it is out while that is still ahead, its
 * year once it is out (a ghost has no copy to take one from). */
function ghostRelease(date: string | undefined, now: Date): Pick<EntryFields, 'outDate' | 'year'> {
  if (!date) return {};
  return releaseIsFuture(date, now) ? { outDate: date } : { year: yearOf(date) };
}

/** Every recording the server placed at a rail work (server#241): its pick (`local`) first,
 * then the others (`local_others`). */
export function workRefs(w: BookMetaSeriesWork): BookRef[] {
  return [...(w.local ? [w.local] : []), ...(w.local_others ?? [])];
}

function sameAuthor(work: BookMetaSeriesWork, book: Book): boolean {
  const names = work.authors.map((a) => looseKey(a.name)).filter(Boolean);
  const author = looseKey(book.author);
  // Either side unknown: the title alone decides.
  if (names.length === 0 || !author) return true;
  return names.some((n) => author.includes(n) || n.includes(author));
}

/**
 * The page with a community rail: the shown reading order's works, each matched to the
 * listener's copy - by the server's placement (`local`) first, else by the work id a book
 * carries (`work_id`), else by title (`sameSeriesTitle`) among the series' own books (a series named unlike
 * the rail is not placed by the server; never a book whose `work_id` is another of the
 * rail's works), neither fallback taking a book the server placed at another entry - then
 * to a copy on another server by title and author, else a ghost. By title, a book goes only
 * to the work its title names exactly when the rail has one, else the first it names
 * loosely (`titledWorkOf`), as the server's Upcoming holds one (`titledWorks`). A work the listener holds
 * in several recordings (server#241: the server's `local_others`, and the series' own
 * books of the same `work_id`) is one entry (`workEntry`). Owned books the rail doesn't list keep their
 * place by `series_index` among the numbered entries (unnumbered ones go last), those of
 * one work together, so nothing the listener owns ever disappears from the page. An
 * omnibus the server placed at the single entry it starts at shows its range there
 * (`placedPositionLabel`), and is one entry when the rail also lists its range. A ghost
 * inside a range a copy holds (`heldByRange`) is left out: the omnibus is that book.
 * `extraBooks` are the rows of placed books from OTHER libraries.
 */
export function railEntries(
  view: SeriesView,
  books: readonly Book[],
  src: Source & { extraBooks?: readonly Book[] },
): SeriesEntry[] {
  const keyOf = (libraryId: number, path: string) => contentKey(src.connectionId, libraryId, path);
  const bookKey = (b: Book) => keyOf(b.library_id, b.rel_path);
  // The series' own books are numbered by this series; a placed book from another
  // library by its own main series.
  const own = new Map(books.map((b) => [bookKey(b), b]));
  const byKey = new Map(own);
  for (const b of src.extraBooks ?? []) byKey.set(bookKey(b), b);
  const refCopy = (r: BookRef): SeriesCopy => ({
    connectionId: src.connectionId,
    connectionName: src.connectionName,
    libraryId: r.library_id,
    path: r.path,
    book: byKey.get(keyOf(r.library_id, r.path)),
  });
  const isRange = (w: BookMetaSeriesWork) => parseSeriesPosition(w.position)?.end !== undefined;
  // A book's title prefixes (`sameSeriesTitle`): the rail's name and the book's own series,
  // worked out once per series name rather than once per work the book is compared with.
  const prefixes = new Map<string, string[]>();
  const prefixesOf = (series: string | undefined) => {
    let p = prefixes.get(series ?? '');
    if (!p) prefixes.set(series ?? '', (p = seriesTitlePrefixes([view.name, series])));
    return p;
  };
  // The one rail work a book's title names (each book read once), as the server's
  // `titledWorks` gives it: the first it names exactly, else the first it names loosely.
  // Only that work takes the book by title, so an earlier, unnumbered work titled "X" never
  // takes "X (Book 5)" while the rail lists "X (Book 5)" too, and a book never moves on to
  // a later work when its own is held by another book.
  const titledWorks = new Map<Book, string | undefined>();
  const titledWorkOf = (b: Book) => {
    if (!titledWorks.has(b)) {
      let loose: string | undefined;
      let exact: string | undefined;
      for (const w of view.works) {
        const m = sameSeriesTitle(b.title, w.title, w.position, prefixesOf(b.series));
        if (m === 'exact') {
          exact = w.id;
          break;
        }
        if (m === 'loose') loose ??= w.id;
      }
      titledWorks.set(b, exact ?? loose);
    }
    return titledWorks.get(b);
  };
  // A work's book by title among `candidates` that pass `ok`: one whose title names it
  // exactly first, else one naming it loosely.
  const titledBook = <T extends Book>(
    candidates: readonly T[],
    w: BookMetaSeriesWork,
    ok: (b: T) => boolean,
  ): T | undefined => {
    const named = candidates.filter((b) => ok(b) && titledWorkOf(b) === w.id);
    return named.find((b) => looseKey(b.title) === looseKey(w.title)) ?? named[0];
  };
  // The server places an omnibus at its range entry ("1-3") AND at the single entry it
  // starts at ("1"): one entry, the range's (the single one is then a ghost it holds).
  const atRange = new Set(
    view.works.flatMap((w) =>
      w.local && isRange(w) ? [keyOf(w.local.library_id, w.local.path)] : [],
    ),
  );
  // Every book the server placed anywhere on the rail (a `local` or one of `local_others`):
  // that entry's alone. The work id and title fallbacks never take one for another entry, so
  // a book console-matched to one work but placed by the server at another (its ASIN's) is
  // never on two entries: the server's placement wins.
  const placed = new Set(
    view.works.flatMap((w) => workRefs(w).map((r) => keyOf(r.library_id, r.path))),
  );
  const used = new Set<string>();
  const free = (b: Book) => {
    const k = bookKey(b);
    return !used.has(k) && !placed.has(k);
  };
  const out: SeriesEntry[] = [];
  const now = src.now ?? new Date();
  const sorted = sortSeriesBooks(books);
  const railWorks = new Set(view.works.map((w) => w.id));
  for (const w of view.works) {
    // The work's recordings, the one to fall back on first.
    const copies: SeriesCopy[] = [];
    const take = (copy: SeriesCopy) => {
      used.add(keyOf(copy.libraryId, copy.path));
      copies.push(copy);
    };
    let position = railPositionLabel(w.position);
    if (w.local) {
      const k = keyOf(w.local.library_id, w.local.path);
      if (isRange(w) || !atRange.has(k)) {
        take(refCopy(w.local));
        position = placedPositionLabel(w.position, own.get(k));
      }
    } else {
      // By title (`sameSeriesTitle`), never a book known to be another of the rail's works
      // (two works can share a title: an adaptation): that one waits for its own entry.
      const b =
        sorted.find((x) => x.work_id === w.id && free(x)) ??
        titledBook(books, w, (x) => free(x) && !(x.work_id && railWorks.has(x.work_id)));
      if (b) take(bookCopy(b, src.connectionId, src.connectionName));
    }
    const base = { key: `w:${w.id}`, position, workId: w.id, webUrl: w.web_url };
    if (copies.length > 0) {
      // Its other recordings: the server's, then any of the series' own books of the work.
      for (const r of w.local_others ?? []) {
        if (!used.has(keyOf(r.library_id, r.path))) take(refCopy(r));
      }
      for (const b of sorted) {
        if (b.work_id === w.id && free(b)) {
          take(bookCopy(b, src.connectionId, src.connectionName));
        }
      }
      out.push(workEntry(base, copies, src.progressOf, (c) => c.book?.title || w.title));
      continue;
    }
    const match = titledBook(src.elsewhere ?? [], w, (b) => sameAuthor(w, b));
    if (match) {
      out.push(elsewhereEntry(base, match, src.progressOf));
    } else {
      out.push({
        ...base,
        kind: 'ghost',
        title: w.title,
        ...NOTHING,
        ...ghostRelease(w.release_date, now),
      });
    }
  }
  for (const group of groupByWork(sorted.filter((b) => !used.has(bookKey(b))))) {
    const b = group[0];
    const entry = ownedBookEntry(group, src);
    if (b.series_index > 0) insertByPosition(out, entry, b.series_index, -Infinity);
    else out.push(entry);
  }
  const ranges = out.flatMap((e) => {
    const span = e.kind === 'ghost' ? undefined : parseSeriesPosition(e.position);
    return span?.end !== undefined ? [span] : [];
  });
  return out.filter((e) => e.kind !== 'ghost' || !heldByRange(e, ranges));
}

/** The book the listener is on: the started, unfinished entry they played last. */
export function currentEntry(entries: readonly SeriesEntry[]): SeriesEntry | undefined {
  let best: SeriesEntry | undefined;
  for (const e of entries) {
    if (e.kind === 'ghost' || !e.started || e.finished) continue;
    if (!best || (e.updatedAt ?? '') > (best.updatedAt ?? '')) best = e;
  }
  return best;
}

/** The entry taken off the shelf when the page opens: the book you're on, else the
 * first unfinished one you own, else the first. */
export function defaultSelection(entries: readonly SeriesEntry[]): SeriesEntry | undefined {
  return (
    currentEntry(entries) ?? entries.find((e) => e.kind === 'owned' && !e.finished) ?? entries[0]
  );
}

/** A series' counts, one per work (entry), a work held in several recordings once (fe#313:
 * the series page and a Library series card count alike). */
export type SeriesStats = {
  entries: number;
  owned: number;
  elsewhere: number;
  missing: number;
  /** Started and not finished. */
  inProgress: number;
  finished: number;
  /** Seconds of every entry with a known length (copies on the listener's servers). */
  seconds: number;
  /** Unlistened seconds of those copies. */
  aheadSeconds: number;
};

export function seriesStats(entries: readonly SeriesEntry[]): SeriesStats {
  const s: SeriesStats = {
    entries: entries.length,
    owned: 0,
    elsewhere: 0,
    missing: 0,
    inProgress: 0,
    finished: 0,
    seconds: 0,
    aheadSeconds: 0,
  };
  for (const e of entries) {
    if (e.kind === 'owned') s.owned++;
    else if (e.kind === 'elsewhere') s.elsewhere++;
    else s.missing++;
    if (e.finished) s.finished++;
    else if (e.started) s.inProgress++;
    if (e.seconds) {
      s.seconds += e.seconds;
      if (!e.finished) s.aheadSeconds += e.seconds * (1 - e.fraction);
    }
  }
  return s;
}

/** The median known length, the stand-in width for entries of unknown length. */
export function typicalSeconds(entries: readonly SeriesEntry[]): number | undefined {
  const known = entries
    .map((e) => e.seconds)
    .filter((s): s is number => !!s)
    .sort((a, b) => a - b);
  return known.length ? known[Math.floor(known.length / 2)] : undefined;
}

export type TrackSegment = {
  key: string;
  /** Relative width: the square root of the length, like the spines. */
  flex: number;
  state: 'finished' | 'partial' | 'unread' | 'missing';
  fraction: number;
};

/** The segmented progress track: one segment per entry, green finished, pink partial,
 * hatched missing (a ghost). */
export function trackSegments(entries: readonly SeriesEntry[]): TrackSegment[] {
  const fallback = typicalSeconds(entries) ?? 36_000;
  return entries.map((e) => ({
    key: e.key,
    flex: Math.sqrt((e.seconds ?? fallback) / 60),
    state:
      e.kind === 'ghost'
        ? 'missing'
        : e.finished
          ? 'finished'
          : e.fraction > 0
            ? 'partial'
            : 'unread',
    fraction: e.fraction,
  }));
}

/**
 * The rail to show for a local series out of a book's rails: the one holding `workId`
 * when the link names a work; else the one named like the series (any of its reading
 * orders); else the one that places the most of the series' own books (`ownedKeys`,
 * `contentKey`s on `connectionId`). Undefined when none relates to the series.
 */
export function pickRail(
  rails: readonly BookMetaSeries[] | undefined,
  opts: { name?: string; workId?: string; connectionId: string; ownedKeys: ReadonlySet<string> },
): BookMetaSeries | undefined {
  if (!rails?.length) return undefined;
  const views = (s: BookMetaSeries) => [
    { name: s.name, works: s.works },
    ...(s.orderings ?? []).map((o) => ({ name: o.name, works: o.works ?? [] })),
  ];
  if (opts.workId) {
    const holding = rails.find((s) =>
      views(s).some((v) => v.works.some((w) => w.id === opts.workId)),
    );
    if (holding) return holding;
  }
  const name = looseKey(opts.name);
  if (name) {
    const named = rails.find((s) => views(s).some((v) => looseKey(v.name) === name));
    if (named) return named;
  }
  // The pick (`local`) can be a recording in another library, the series' own one among
  // the others (server#241).
  const owns = (r: BookRef) =>
    opts.ownedKeys.has(contentKey(opts.connectionId, r.library_id, r.path));
  let best: { rail: BookMetaSeries; placed: number } | undefined;
  for (const s of rails) {
    const placed = s.works.filter((w) => workRefs(w).some(owns)).length;
    if (placed > 0 && (!best || placed > best.placed)) best = { rail: s, placed };
  }
  return best?.rail;
}

/**
 * Which of the series' books to ask the server's metadata about (it matches a book by
 * its ASIN or ISBN, so books without either are skipped): the one the listener is on
 * first, then by series order.
 */
export function metadataAnchor(
  books: readonly Book[],
  connectionId: string,
  progressOf: ProgressLookup,
): Book | undefined {
  const tagged = sortSeriesBooks(books).filter((b) => b.asin || b.isbn);
  let current: { book: Book; at: string } | undefined;
  for (const b of tagged) {
    const p = progressOf(connectionId, b.library_id, b.rel_path);
    if (p && isInProgress(p) && (!current || p.updated_at > current.at)) {
      current = { book: b, at: p.updated_at };
    }
  }
  return current?.book ?? tagged[0];
}
