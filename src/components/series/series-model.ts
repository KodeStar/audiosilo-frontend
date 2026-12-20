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
  parseSeriesPosition,
  placedPositionLabel,
  railPositionLabel,
  type SeriesSpan,
  seriesNumber,
  seriesPositionValue,
  seriesSpan,
  sitsAt,
  spanCovers,
  spanEnd,
  strictSeriesSpan,
} from '@/lib/series-position';
import type { SeriesView } from '@/lib/series-orderings';
import {
  bookSeriesPlace,
  looseKey,
  sameSeriesName,
  sameSeriesTitle,
  type SeriesTitle,
  seriesTitleReader,
  wholeTitleWork,
} from '@/lib/series-title';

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
 *   owned books' places, `bookSeriesPlace`) is only "Book 3".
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
 * Discworld #8). `series_unnumbered` is about the main one, so it stays only there. The name
 * matches exactly, else loosely (case and punctuation aside); undefined when the book isn't
 * in the series.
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
  return {
    ...book,
    series: s.name,
    series_index: s.position,
    series_index_end: s.position_end,
    series_unnumbered: s.name === book.series ? book.series_unnumbered : undefined,
  };
}

/** Sort a series' own books: by place (`bookSeriesPlace`; `standing` gives a book as it stands
 * in the series sorted by when that isn't its main one), unnumbered last, then by title. */
export function sortSeriesBooks(
  books: readonly Book[],
  standing: (book: Book) => Book = (book) => book,
): Book[] {
  return books
    .map((book) => ({ book, start: bookSeriesPlace(standing(book)).start || Infinity }))
    .sort((a, b) =>
      a.start !== b.start ? a.start - b.start : a.book.title.localeCompare(b.book.title),
    )
    .map((x) => x.book);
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
 * group is one work, in the place of its first book: one with a number of its own when it has
 * one, as a number only another recording's title states never moves the work. A book without
 * a `work_id` (an older server, community metadata off, an unmatched book) is a group of its
 * own. */
function groupByWork(books: readonly Book[]): Book[][] {
  const groups: Book[][] = [];
  const byWork = new Map<string, Book[]>();
  const numbered = new Set(books.map((b) => (b.series_index > 0 ? b.work_id : undefined)));
  const waits = (b: Book) => !!b.work_id && !(b.series_index > 0) && numbered.has(b.work_id);
  for (const b of [...books.filter((x) => !waits(x)), ...books.filter(waits)]) {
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

/** A `groupByWork` group (one book, or every recording of its work): one entry at `place`, its
 * first book's (`bookSeriesPlace`) unless the rail says otherwise. A work's is keyed `r:`
 * (never a rail entry's `w:`, which a rail work it was not placed on keeps). */
function ownedBookEntry(
  group: readonly Book[],
  src: Source,
  place: SeriesSpan = bookSeriesPlace(group[0]),
): SeriesEntry {
  const b = group[0];
  return workEntry(
    {
      key:
        group.length > 1
          ? `r:${b.work_id}`
          : `b:${contentKey(src.connectionId, b.library_id, b.rel_path)}`,
      position: seriesNumber(place.start, place.end),
    },
    group.map((x) => bookCopy(x, src.connectionId, src.connectionName)),
    src.progressOf,
    (c) => bookTitle(c.book?.title, c.path),
  );
}

/**
 * The page with no community rail (and a Library series card's mini shelf): the owned
 * books by place (`bookSeriesPlace`), the recordings of one work as one entry (`groupByWork`),
 * with a dashed "Book N" ghost for each whole-number gap (or, when another server has a book of
 * the same series starting at that number, its copy there: a range there fills every gap
 * it covers, once).
 */
export function localEntries(books: readonly Book[], src: Source): SeriesEntry[] {
  const groups = groupByWork(sortSeriesBooks(books));
  const out = groups.map((g) => ownedBookEntry(g, src));
  const elsewhere = (src.elsewhere ?? []).map((b) => ({ book: b, place: bookSeriesPlace(b) }));
  let filled: SeriesSpan | undefined;
  // The slots the entries hold: a work's at its first book's place only, so a second
  // recording tagged with another number leaves that number a gap (fe#313), not a slot
  // held by nothing on the shelf.
  for (const n of localGaps(groups.map((g) => bookSeriesPlace(g[0])))) {
    if (filled && spanCovers(filled, n)) continue;
    // A copy numbered n itself, before one only its title numbers.
    const match =
      elsewhere.find((x) => x.book.series_index === n) ??
      elsewhere.find((x) => x.place.start === n);
    const fields = {
      key: `g:${n}`,
      position: match ? seriesNumber(match.place.start, match.place.end) : String(n),
    };
    if (match) filled = match.place;
    const entry: SeriesEntry = match
      ? elsewhereEntry(fields, match.book, src.progressOf)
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

type ReadingOrder = Pick<SeriesView, 'name' | 'works'>;

/**
 * The reading order a rail's local series `name` is numbered by, the one the server's Upcoming
 * holds it on: the order named like it (the primary first, as `views` has them; its very name
 * before one `sameSeriesName` takes for it), else the rail's main one. A series tagged "Drenai
 * [chronological order]" counts by that order, not by "Drenai [publication order]", the main
 * one.
 */
export function numberingOrder(
  rail: BookMetaSeries,
  views: readonly SeriesView[],
  name: string,
): ReadingOrder {
  return (
    views.find((v) => looseKey(v.name) === looseKey(name)) ??
    views.find((v) => sameSeriesName(v.name, name)) ??
    rail
  );
}

/**
 * The page with a community rail: the shown reading order's works, each matched to the
 * listener's copy - by the server's placement (`local`) first, else by the work id a book
 * carries (`work_id`), else by title (`sameSeriesTitle`) among the series' own books (a
 * series named unlike the rail is not placed by the server; never a book with a `work_id`,
 * nor, in a series named like the rail, one whose place, `bookSeriesPlace`, is another
 * number, unless only its title states that and is the work's whole title), neither fallback
 * taking a book the server placed at another entry - then to a copy on another server by title
 * and author, else a ghost. By title, a book goes to one work only (`titledWorkOf`). A work the
 * listener holds in several recordings (server#241: the server's `local_others`, and the series' own
 * books of the same `work_id`) is one entry (`workEntry`). Owned books the rail doesn't list
 * keep their place (`bookSeriesPlace`) among the numbered entries (unnumbered ones go last),
 * those of one work together, so nothing the listener owns ever disappears from the page. An
 * omnibus the server placed at the single entry it starts at shows its range there
 * (`placedPositionLabel`), and is one entry when the rail also lists its range. A ghost
 * inside a range a copy holds (`heldByRange`) is left out: the omnibus is that book.
 * `extraBooks` are the rows of placed books from OTHER libraries; `order` the reading order the
 * series is numbered by (`numberingOrder`), when `view` is another.
 */
export function railEntries(
  view: SeriesView,
  books: readonly Book[],
  src: Source & { extraBooks?: readonly Book[]; order?: ReadingOrder },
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
  // The order the server's Upcoming reads the series by (`numberingOrder`), so a book is the
  // same work whichever order is shown; then the works only the shown order lists.
  const order = src.order ?? view;
  const orderIds = new Set(order.works.map((w) => w.id));
  const shownOnly = view.works.filter((w) => !orderIds.has(w.id));
  // How a book's title and the rail's are read together (`sameSeriesTitle`): by that order's
  // name and the book's own series, one reader per series name, so each title is read once and
  // not once per pair compared.
  const readers = new Map<string, (title: string) => SeriesTitle>();
  const readerOf = (series: string) => {
    let read = readers.get(series);
    if (!read) readers.set(series, (read = seriesTitleReader([order.name, series])));
    return read;
  };
  const foreign = new Set<Book>(src.elsewhere);
  // A copy elsewhere may be another series' (a search for "Ascend Online" finds "Ascend Online
  // Legacy"), so one whose title is only its own series and a number is read by this series'
  // names alone.
  const readerFor = (b: Book) => {
    const read = readerOf(b.series);
    return foreign.has(b) && read(b.title).numbered ? readerOf(books[0]?.series ?? '') : read;
  };
  // The works of `order` a book's title may name. For one only its title numbers, the work of
  // that whole title comes first, "Book <n>" included, wherever it sits (the number may be a
  // sub-series'; of several, `wholeTitleWork`'s one at the number or none). Else an owned book's place (`bookSeriesPlace`) does, so a numbered book is only ever
  // a work at that number, as in Upcoming; one numbered by its title alone may be an unnumbered
  // work, when none sits there. A book of a series named otherwise may name any ("City Watch" 2
  // is 15 in "Discworld"), and so may a copy elsewhere: their numbers count another series or
  // library, so they don't bind them.
  const worksFor = (b: Book) => {
    const counted = !foreign.has(b) && sameSeriesName(order.name, b.series);
    const at = counted ? bookSeriesPlace(b) : undefined;
    if (!at?.start) return order.works;
    if (!(b.series_index > 0)) {
      const read = readerOf(b.series);
      const key = read(b.title).key;
      const whole = order.works.filter((w) => read(w.title).key === key);
      if (whole.length > 0) {
        const w = wholeTitleWork(whole, at.start);
        return w ? [w] : [];
      }
    }
    const there = order.works.filter((w) => sitsAt(w.position, at));
    if (there.length > 0 || b.series_index > 0) return there;
    return order.works.filter((w) => !strictSeriesSpan(w.position));
  };
  // Whether an admin cleared the book's number in this series. A copy elsewhere stands in its
  // own main series, not in this one (`inSeries`), so its flag counts only when they are one.
  const cleared = (b: Book) =>
    !!b.series_unnumbered &&
    (!foreign.has(b) ||
      [order.name, books[0]?.series ?? ''].some((name) => sameSeriesName(name, b.series)));
  // The one rail work a book's title names (worked out once per book), as the server's
  // `titledWorks` gives it: the first it names exactly, else the first it names loosely.
  // Only that work takes the book by title, so an earlier, unnumbered work titled "X" never
  // takes "X (Book 5)" while the rail lists "X (Book 5)" too, and a book never moves on to
  // a later work when its own is held by another book. A book that names none of `order`'s may
  // name one only the shown order lists, at any number: that order counts otherwise. The title
  // of a book whose number an admin cleared names no volume by the series and a number alone.
  type Titled = { id?: string; exact?: boolean };
  const titledAmong = (b: Book, works: readonly BookMetaSeriesWork[]): Titled => {
    const read = readerFor(b);
    const asRead = read(b.title);
    const title = cleared(b) ? { ...asRead, numbered: false } : asRead;
    const titled: Titled = {};
    for (const w of works) {
      const m = sameSeriesTitle(title, read(w.title), w.position);
      if (m === 'exact') return { id: w.id, exact: true };
      if (m === 'loose') titled.id ??= w.id;
    }
    return titled;
  };
  const titledWorks = new Map<Book, Titled>();
  const titledWorkOf = (b: Book): Titled => {
    let titled = titledWorks.get(b);
    if (!titled) {
      titled = titledAmong(b, worksFor(b));
      if (!titled.id) titled = titledAmong(b, shownOnly);
      titledWorks.set(b, titled);
    }
    return titled;
  };
  // A work's book by title among `candidates` that pass `ok`: one whose title names it exactly
  // first, else one naming it loosely.
  const titledBook = <T extends Book>(
    candidates: readonly T[],
    w: BookMetaSeriesWork,
    ok: (b: T) => boolean,
  ): T | undefined => {
    const named = candidates.filter((b) => ok(b) && titledWorkOf(b).id === w.id);
    return named.find((b) => titledWorkOf(b).exact) ?? named[0];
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
      // By title (`sameSeriesTitle`), never a book whose work is known: it is that work,
      // another of the rail's (two can share a title: an adaptation) or none of them.
      const b =
        sorted.find((x) => x.work_id === w.id && free(x)) ??
        titledBook(books, w, (x) => free(x) && !x.work_id);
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
    // Picked by its title before the author check, so a copy naming another author's work
    // exactly never falls back to a loosely named one: a book is one work.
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
  // A book left over sits at its own place; one only its title numbers, that whole title a
  // work's whose entry another copy has, at that work's: the number may be a sub-series'. So
  // does one whose title's number an admin cleared: it is that work by name, as the first copy is.
  const placeOf = (b: Book): SeriesSpan => {
    const place = bookSeriesPlace(b);
    const stated = b.series_unnumbered
      ? bookSeriesPlace({ ...b, series_unnumbered: undefined })
      : place;
    if (b.work_id || b.series_index > 0 || !stated.start) return place;
    const { id, exact } = titledWorkOf(b);
    const w = exact && [...view.works, ...order.works].find((x) => x.id === id);
    return w ? (strictSeriesSpan(w.position) ?? { start: 0 }) : place;
  };
  for (const group of groupByWork(sorted.filter((b) => !used.has(bookKey(b))))) {
    const place = placeOf(group[0]);
    const entry = ownedBookEntry(group, src, place);
    if (place.start > 0) insertByPosition(out, entry, place.start, -Infinity);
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
