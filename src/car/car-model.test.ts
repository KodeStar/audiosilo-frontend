import type { SourcedProgress } from '@/api/hooks';
import type { Book, Chapter, Progress } from '@/api/types';
import type { DownloadEntry, DownloadManifest } from '@/downloads/types';
import i18n from '@/i18n';
import { setConnectionAliases } from '@/lib/connection-id';

import {
  buildCarSnapshot,
  CAR_TAB_LIMITS,
  carItem,
  carItemId,
  carLabels,
  continueRefs,
  downloadedEntries,
  kidsCarBooks,
  parseCarItemId,
  playSpec,
  type CarBook,
  type CarItemContext,
} from './car-model';

const t = i18n.t.bind(i18n);

function makeBook(p: Partial<Book> = {}): Book {
  return {
    id: 1,
    library_id: 2,
    rel_path: 'A/Book.m4b',
    is_folder: false,
    title: 'A Book',
    author: 'Ann Author',
    series: '',
    series_index: 0,
    narrator: 'Ned Narrator',
    duration: 7200,
    format: 'm4b',
    size: 0,
    ...p,
  };
}

function makeProgress(p: Partial<Progress> = {}): Progress {
  return {
    library_id: 2,
    path: 'A/Book.m4b',
    position: 0,
    duration: 7200,
    finished: false,
    playback_speed: 1,
    version: 0,
    device_id: 'dev',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...p,
  };
}

function row(cid: string, p: Partial<Progress>): SourcedProgress {
  return { ...makeProgress(p), connectionId: cid, connectionName: cid };
}

const ctx = (over: Partial<CarItemContext> = {}): CarItemContext => ({
  t,
  defaultRate: 1,
  live: null,
  isDownloaded: () => false,
  artworkFor: () => null,
  playFor: () => undefined,
  ...over,
});

const ref = { connectionId: 'c1', libraryId: 2, path: 'A/Book.m4b' };

describe('carItemId / parseCarItemId', () => {
  it.each([
    ['plain', { connectionId: 'c1', libraryId: 2, path: 'A/Book.m4b' }],
    ['colons', { connectionId: 'srv:1', libraryId: 10, path: 'Series: One/Part: 2.mp3' }],
    ['percent signs', { connectionId: 'c%1', libraryId: 3, path: '100% Done/%20.m4b' }],
    ['spaces', { connectionId: 'c 1', libraryId: 0, path: ' Leading and trailing /a b.m4b ' }],
    ['unicode', { connectionId: 'сервер', libraryId: 7, path: 'Ünïcödé/日本語の本 🎧.m4b' }],
  ])('round-trips a path with %s', (_name, r) => {
    const id = carItemId(r);
    expect(id.startsWith('book:')).toBe(true);
    // Exactly three parts: every ':' inside a part is encoded.
    expect(id.slice(5).split(':')).toHaveLength(3);
    expect(parseCarItemId(id)).toEqual(r);
  });

  it.each([
    ['another scheme', 'item:c1:2:a'],
    ['too few parts', 'book:c1:2'],
    ['too many parts', 'book:c1:2:a:b'],
    ['a non-numeric library', 'book:c1:x:a'],
    ['a negative library', 'book:c1:-1:a'],
    ['an empty path', 'book:c1:2:'],
    ['an empty connection', 'book::2:a'],
    ['a malformed escape', 'book:c1:2:%E0%A4%A'],
    ['nothing', ''],
  ])('rejects %s', (_name, id) => {
    expect(parseCarItemId(id)).toBeNull();
  });

  describe('an item from a snapshot written before the identity migration', () => {
    afterEach(() => setConnectionAliases({}));

    it('names the new connection id (and a new-form id round-trips)', () => {
      setConnectionAliases({ srv: 'srv.3' });
      const old = carItemId({ connectionId: 'srv', libraryId: 2, path: 'A/Book.m4b' });
      expect(parseCarItemId(old)).toEqual({
        connectionId: 'srv.3',
        libraryId: 2,
        path: 'A/Book.m4b',
      });
      const fresh = carItemId({ connectionId: 'srv.3', libraryId: 2, path: 'A/Book.m4b' });
      expect(parseCarItemId(fresh)).toEqual({
        connectionId: 'srv.3',
        libraryId: 2,
        path: 'A/Book.m4b',
      });
    });
  });
});

describe('carLabels', () => {
  it('has every label, in the app language', () => {
    const labels = carLabels(t);
    expect(labels).toEqual({
      continue: 'Continue listening',
      chapters: 'Chapters',
      bookmark: 'Bookmark',
      bookmarkSaved: 'Bookmark saved',
      empty: 'Nothing here yet',
      signedOut: 'Connect a server in AudioSilo to listen in the car',
      unavailable: "This book can't play right now",
      playbackError: 'Playback stopped. Your place is saved.',
    });
  });
});

describe('continueRefs', () => {
  it("is Home's rule: books in progress across servers, newest first", () => {
    const rows = [
      row('c1', { path: 'old', position: 10, updated_at: '2026-01-01T00:00:00.000Z' }),
      row('c2', { path: 'new', position: 10, updated_at: '2026-03-01T00:00:00.000Z' }),
      row('c1', { path: 'done', position: 7200, finished: true, updated_at: '2026-04-01' }),
      row('c1', { path: 'unstarted', position: 0, updated_at: '2026-05-01T00:00:00.000Z' }),
    ];
    expect(continueRefs(rows, null).map((r) => r.ref)).toEqual([
      { connectionId: 'c2', libraryId: 2, path: 'new' },
      { connectionId: 'c1', libraryId: 2, path: 'old' },
    ]);
  });

  it('leads with the loaded book, also before its first save reaches the list', () => {
    const rows = [row('c1', { path: 'other', position: 5, updated_at: '2026-03-01' })];
    const loaded = { connectionId: 'c2', libraryId: 4, path: 'playing' };
    const out = continueRefs(rows, loaded);
    expect(out.map((r) => r.ref.path)).toEqual(['playing', 'other']);
    expect(out[0].progress).toBeNull();
  });

  it('keeps the loaded book once, with its row, when it is in the list', () => {
    const rows = [
      row('c1', { path: 'newer', position: 5, updated_at: '2026-03-01' }),
      row('c1', { path: 'playing', position: 5, updated_at: '2026-02-01' }),
    ];
    const out = continueRefs(rows, { connectionId: 'c1', libraryId: 2, path: 'playing' });
    expect(out.map((r) => r.ref.path)).toEqual(['playing', 'newer']);
    expect(out[0].progress?.path).toBe('playing');
  });

  it('keeps the same path on two servers apart', () => {
    const rows = [
      row('c1', { path: 'same', position: 5, updated_at: '2026-03-01' }),
      row('c2', { path: 'same', position: 5, updated_at: '2026-02-01' }),
    ];
    expect(continueRefs(rows, null)).toHaveLength(2);
  });

  it('stops at the limit', () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      row('c1', {
        path: `b${i}`,
        position: 5,
        updated_at: `2026-01-${String(i + 1).padStart(2, '0')}`,
      }),
    );
    expect(continueRefs(rows, null)).toHaveLength(CAR_TAB_LIMITS.continue);
  });
});

function makeManifest(p: Partial<DownloadManifest> = {}): DownloadManifest {
  return {
    book: makeBook(),
    chapters: null,
    files: [{ relPath: 'A/Book.m4b', localUri: 'file:///docs/downloads/c1/2/book/0.m4b' }],
    coverUri: 'file:///docs/downloads/c1/2/book/cover.jpg',
    savedAt: '2026-01-01T00:00:00.000Z',
    ...p,
  };
}

function makeEntry(p: Partial<DownloadEntry> = {}): DownloadEntry {
  return {
    connectionId: 'c1',
    libraryId: 2,
    path: 'A/Book.m4b',
    title: 'A Book',
    status: 'downloaded',
    progress: 1,
    bytes: 0,
    totalBytes: 0,
    manifest: makeManifest(),
    ...p,
  };
}

describe('downloadedEntries', () => {
  it('lists only downloaded books, newest download first', () => {
    const entries = {
      a: makeEntry({ path: 'a', manifest: makeManifest({ savedAt: '2026-01-01' }) }),
      b: makeEntry({ path: 'b', manifest: makeManifest({ savedAt: '2026-03-01' }) }),
      c: makeEntry({ path: 'c', status: 'downloading' }),
      d: makeEntry({ path: 'd', status: 'error' }),
    };
    expect(downloadedEntries(entries, ['c1']).map((e) => e.path)).toEqual(['b', 'a']);
  });

  it("lists only the given connections' (the person listening's) downloads", () => {
    const entries = {
      mine: makeEntry({ connectionId: 'c1', path: 'mine' }),
      theirs: makeEntry({ connectionId: 'c2', path: 'theirs' }),
    };
    expect(downloadedEntries(entries, ['c1']).map((e) => e.path)).toEqual(['mine']);
    expect(downloadedEntries(entries, [])).toEqual([]);
  });
});

describe('carItem', () => {
  it('names the author and the time left at the book’s own speed once started', () => {
    const item = carItem(
      { ref, book: makeBook(), progress: makeProgress({ position: 3600, playback_speed: 1.5 }) },
      ctx(),
    );
    expect(item).toEqual({
      id: carItemId(ref),
      // The book itself too, so native compares fields rather than decoding the id.
      book: { connectionId: ref.connectionId, libraryId: ref.libraryId, path: ref.path },
      title: 'A Book',
      subtitle: 'Ann Author · 40m left at 1.5×',
      progress: 0.5,
      finished: false,
      downloaded: false,
      artwork: null,
    });
  });

  it('says only the author before the book is started (no progress)', () => {
    const item = carItem({ ref, book: makeBook(), progress: null }, ctx());
    expect(item.subtitle).toBe('Ann Author');
    expect(item.progress).toBeNull();
  });

  it('uses the default speed for a book without a saved one, and the narrator without an author', () => {
    const item = carItem(
      {
        ref,
        book: makeBook({ author: '' }),
        progress: makeProgress({ position: 3600, playback_speed: 0 }),
      },
      ctx({ defaultRate: 2 }),
    );
    expect(item.subtitle).toBe('Ned Narrator · 30m left at 2×');
  });

  it('reads a finished book as done, without time left', () => {
    const item = carItem(
      { ref, book: makeBook(), progress: makeProgress({ position: 7200, finished: true }) },
      ctx(),
    );
    expect(item).toMatchObject({ progress: 1, finished: true, subtitle: 'Ann Author' });
  });

  it('uses the live place and the player’s speed for the loaded book', () => {
    const item = carItem(
      { ref, book: makeBook(), progress: makeProgress({ position: 60 }) },
      ctx({ live: { ref, position: 5400, total: 7200, rate: 1 } }),
    );
    expect(item.progress).toBe(0.75);
    expect(item.subtitle).toBe('Ann Author · 30m left');
  });

  it('titles a book with no item from its path', () => {
    const item = carItem({ ref, book: null, progress: null }, ctx());
    expect(item.title).toBe('Book.m4b');
    expect(item.subtitle).toBe('');
  });

  it('carries the artwork, and a play spec only for a downloaded book', () => {
    const spec = {
      book: ref,
      tracks: [],
      chapters: [],
      startIndex: 0,
      positionInTrack: 0,
      rate: 1,
    };
    const base = { artworkFor: () => 'file:///art.jpg', playFor: () => spec };
    const streamed = carItem({ ref, book: makeBook(), progress: null }, ctx(base));
    expect(streamed.artwork).toBe('file:///art.jpg');
    expect(streamed.downloaded).toBe(false);
    expect(streamed.play).toBeUndefined();
    const downloaded = carItem(
      { ref, book: makeBook(), progress: null },
      ctx({ ...base, isDownloaded: () => true }),
    );
    expect(downloaded.downloaded).toBe(true);
    expect(downloaded.play).toBe(spec);
  });
});

function chapter(p: Partial<Chapter>): Chapter {
  return {
    index: 0,
    title: '',
    file_index: 0,
    file_path: 'A/1.mp3',
    start: 0,
    end: 100,
    book_offset: 0,
    ...p,
  };
}

describe('playSpec', () => {
  const twoFiles = makeManifest({
    book: makeBook({ rel_path: 'A', duration: 200 }),
    chapters: {
      library_id: 2,
      path: 'A',
      duration: 200,
      is_folder: true,
      files: [
        { rel_path: 'A/1.mp3', seq: 0, duration: 100, format: 'mp3', size: 1 },
        { rel_path: 'A/2.mp3', seq: 1, duration: 100, format: 'mp3', size: 1 },
      ],
      chapters: [
        chapter({ index: 0, title: 'One', file_path: 'A/1.mp3', start: 0, end: 100 }),
        chapter({
          index: 1,
          title: 'Two',
          file_index: 1,
          file_path: 'A/2.mp3',
          start: 0,
          end: 100,
        }),
      ],
    },
    files: [
      { relPath: 'A/1.mp3', localUri: 'file:///d/1.mp3' },
      { relPath: 'A/2.mp3', localUri: 'file:///d/2.mp3' },
    ],
  });
  const bookRef = { connectionId: 'c1', libraryId: 2, path: 'A' };

  it('resumes at the saved place, at the saved speed, from local files with no headers', () => {
    const spec = playSpec(
      bookRef,
      twoFiles,
      {
        kind: 'progress',
        progress: makeProgress({ path: 'A', position: 130, playback_speed: 1.25 }),
      },
      1,
      1800,
    );
    expect(spec).toMatchObject({
      book: bookRef,
      startIndex: 1,
      positionInTrack: 30,
      rate: 1.25,
    });
    expect(spec!.tracks.map((tr) => tr.url)).toEqual(['file:///d/1.mp3', 'file:///d/2.mp3']);
    expect(spec!.tracks.every((tr) => tr.headers === undefined)).toBe(true);
    expect(spec!.tracks[0].artwork).toBe(twoFiles.coverUri);
    expect(spec!.chapters).toEqual([
      { fileIndex: 0, startInFile: 0, endInFile: 0, title: 'One' },
      { fileIndex: 1, startInFile: 0, endInFile: 0, title: 'Two' },
    ]);
  });

  it('resumes a whole-book place in the first tied file, or in its saved or paused file', () => {
    const chapters = twoFiles.chapters!;
    const tied = {
      ...twoFiles,
      chapters: {
        ...chapters,
        files: chapters.files.map((f) => ({ ...f, duration: 0 })).reverse(),
      },
    };
    const lookup = { kind: 'progress' as const, progress: makeProgress({ position: 20 }) };
    const file = { path: 'A/2.mp3', pos: 15 };
    expect(playSpec(bookRef, tied, lookup, 1, 1800)).toMatchObject({
      startIndex: 0,
      positionInTrack: 20,
    });
    expect(playSpec(bookRef, tied, { ...lookup, file }, 1, 1800)).toMatchObject({
      startIndex: 1,
      positionInTrack: 15,
    });
    expect(playSpec(bookRef, tied, lookup, 1, 1800, { position: 20, rate: 1, file })).toMatchObject(
      { startIndex: 1, positionInTrack: 15 },
    );
    expect(
      playSpec(
        bookRef,
        tied,
        { ...lookup, file, progress: { ...lookup.progress, finished: true } },
        1,
        1800,
      ),
    ).toMatchObject({ startIndex: 0, positionInTrack: 0 });
  });

  it('starts a finished book again at 0 (playBook’s rule)', () => {
    const spec = playSpec(
      bookRef,
      twoFiles,
      { kind: 'progress', progress: makeProgress({ path: 'A', position: 200, finished: true }) },
      1,
      1800,
    );
    expect(spec).toMatchObject({ startIndex: 0, positionInTrack: 0 });
  });

  it('starts the loaded book where it was paused, over the saved place (fe#251)', () => {
    const spec = playSpec(
      bookRef,
      twoFiles,
      { kind: 'progress', progress: makeProgress({ path: 'A', position: 30, playback_speed: 1 }) },
      1,
      1800,
      { position: 150, rate: 1.5 },
    );
    expect(spec).toMatchObject({ startIndex: 1, positionInTrack: 50, rate: 1.5 });
  });

  it('starts a new book at 0 at the default speed, clamped to the product range', () => {
    expect(playSpec(bookRef, twoFiles, { kind: 'empty' }, 3, 1800)).toMatchObject({
      startIndex: 0,
      positionInTrack: 0,
      rate: 2,
    });
    expect(playSpec(bookRef, twoFiles, { kind: 'failed' }, 1, 1800)?.rate).toBe(1);
  });

  // FE-13: Android weighs the engine's live place against it by this time.
  it('carries when its place was saved, and nothing when that is unknown', () => {
    const lookup = { kind: 'progress' as const, progress: makeProgress({ path: 'A' }) };
    expect(
      playSpec(bookRef, twoFiles, lookup, 1, 1800, undefined, 1_700_000_000_000),
    ).toMatchObject({ placeSavedAt: 1_700_000_000_000 });
    expect(playSpec(bookRef, twoFiles, lookup, 1, 1800)).not.toHaveProperty('placeSavedAt');
  });

  // fe#748: a play pressed at the end of these tracks is no start of the last one over.
  it('says when its tracks end before the book does, and nothing for a whole download', () => {
    const lookup = { kind: 'empty' as const };
    const short = { ...twoFiles, endsBefore: 'A/3.mp3' };
    expect(playSpec(bookRef, short, lookup, 1, 1800)).toMatchObject({ endsEarly: true });
    expect(playSpec(bookRef, twoFiles, lookup, 1, 1800)).not.toHaveProperty('endsEarly');
    // The file it named arrived since.
    const whole = { ...twoFiles, endsBefore: 'A/2.mp3' };
    expect(playSpec(bookRef, whole, lookup, 1, 1800)).not.toHaveProperty('endsEarly');
  });

  it('gives none when a file has no local copy', () => {
    const partial = { ...twoFiles, files: twoFiles.files.slice(0, 1) };
    expect(playSpec(bookRef, partial, { kind: 'empty' }, 1, 1800)).toBeUndefined();
  });
});

describe('buildCarSnapshot', () => {
  const labels = carLabels(t);
  const book = (path: string): CarBook => ({
    ref: { connectionId: 'c1', libraryId: 2, path },
    book: makeBook({ rel_path: path, title: path }),
    progress: null,
  });

  it('lays out the four tabs in order with their titles', () => {
    const snap = buildCarSnapshot(
      {
        generatedAt: '2026-10-08T00:00:00.000Z',
        labels,
        signedIn: true,
        books: { continue: [book('a')], upnext: [book('b')], downloads: [], library: [book('c')] },
      },
      ctx(),
    );
    expect(snap.version).toBe(1);
    expect(snap.signedIn).toBe(true);
    expect(snap.labels).toBe(labels);
    expect(snap.tabs.map((tab) => [tab.id, tab.title, tab.items.map((i) => i.title)])).toEqual([
      ['continue', 'Continue listening', ['a']],
      ['upnext', 'Up next', ['b']],
      ['downloads', 'Downloads', []],
      ['library', 'Library', ['c']],
    ]);
  });

  it('names the book a resumption starts by its item id (Android), or none, and only when asked', () => {
    const input = {
      generatedAt: 'x',
      labels,
      signedIn: true,
      books: { continue: [book('a'), book('b')], upnext: null, downloads: [], library: [] },
    };
    const b = { connectionId: 'c1', libraryId: 2, path: 'b' };
    expect(buildCarSnapshot({ ...input, resume: b }, ctx()).resume).toBe(carItemId(b));
    // A stopped or finished book: none, never the first Continue listening row.
    expect(buildCarSnapshot({ ...input, resume: null }, ctx()).resume).toBeNull();
    expect(buildCarSnapshot({ ...input, signedIn: false, resume: b }, ctx()).resume).toBeNull();
    // iOS asks for none: no such key.
    expect(buildCarSnapshot(input, ctx())).not.toHaveProperty('resume');
  });

  it('leaves Up next out where the server keeps no queue', () => {
    const snap = buildCarSnapshot(
      {
        generatedAt: 'x',
        labels,
        signedIn: true,
        books: { continue: [], upnext: null, downloads: [], library: [] },
      },
      ctx(),
    );
    expect(snap.tabs.map((tab) => tab.id)).toEqual(['continue', 'downloads', 'library']);
  });

  it('dedupes a tab by book and trims it to its limit', () => {
    const many = Array.from({ length: 60 }, (_, i) => book(`b${i}`));
    const snap = buildCarSnapshot(
      {
        generatedAt: 'x',
        labels,
        signedIn: true,
        books: { continue: [book('a'), book('a')], upnext: [], downloads: many, library: many },
      },
      ctx(),
    );
    expect(snap.tabs[0].items).toHaveLength(1);
    expect(snap.tabs[2].items).toHaveLength(CAR_TAB_LIMITS.downloads);
    expect(snap.tabs[3].items).toHaveLength(CAR_TAB_LIMITS.library);
  });

  it('lists nothing when signed out', () => {
    const snap = buildCarSnapshot(
      {
        generatedAt: 'x',
        labels,
        signedIn: false,
        books: { continue: [book('a')], upnext: [], downloads: [book('b')], library: [] },
      },
      ctx(),
    );
    expect(snap.signedIn).toBe(false);
    expect(snap.tabs.every((tab) => tab.items.length === 0)).toBe(true);
  });

  it('serializes without a session token or a server URL', () => {
    const snap = buildCarSnapshot(
      {
        generatedAt: 'x',
        labels,
        signedIn: true,
        books: { continue: [book('a')], upnext: null, downloads: [], library: [] },
      },
      ctx({ artworkFor: () => 'file:///docs/car-artwork/abc.jpg' }),
    );
    const json = JSON.stringify(snap);
    expect(json).not.toMatch(/token|https?:/);
  });
});

describe("kidsCarBooks (a kids profile's car, Phase 8b-1)", () => {
  const shelf = [
    makeBook({ library_id: 2, rel_path: 'moon', title: 'Moon' }),
    makeBook({ library_id: 3, rel_path: 'fox', title: 'Fox' }),
    makeBook({ library_id: 2, rel_path: 'owl', title: 'Owl' }),
  ];
  const at = (path: string, libraryId: number) => ({ connectionId: 'kid', libraryId, path });

  it('the shelf is the Library tab, in its order; Continue holds only its stories in progress', () => {
    const rows = [
      row('kid', { library_id: 3, path: 'fox', position: 30, updated_at: '2026-10-02T00:00:00Z' }),
      // In progress, but not on the shelf (out of the kid's collections): left out.
      row('kid', { library_id: 2, path: 'grown-up book', position: 30 }),
      // Another account's (never this connection's): left out.
      row('dad', { library_id: 2, path: 'owl', position: 30 }),
    ];
    const progressOf = (r: { path: string }) => (r.path === 'fox' ? rows[0] : null);
    const books = kidsCarBooks('kid', shelf, rows, at('owl', 2), progressOf);
    expect(books.upnext).toBeNull();
    expect(books.downloads).toBeNull();
    expect(books.library?.map((b) => [b.ref, b.book?.title, !!b.progress])).toEqual([
      [at('moon', 2), 'Moon', false],
      [at('fox', 3), 'Fox', true],
      [at('owl', 2), 'Owl', false],
    ]);
    // The loaded story first, then the shelf's in progress.
    expect(books.continue?.map((b) => b.ref.path)).toEqual(['owl', 'fox']);

    const snap = buildCarSnapshot(
      {
        generatedAt: 'x',
        labels: carLabels(t),
        signedIn: true,
        books,
        titles: { library: 'Your stories' },
      },
      ctx(),
    );
    expect(snap.tabs.map((tab) => [tab.id, tab.title, tab.items.map((i) => i.title)])).toEqual([
      ['continue', 'Continue listening', ['Owl', 'Fox']],
      ['library', 'Your stories', ['Moon', 'Fox', 'Owl']],
    ]);
  });

  it('leaves Continue out when nothing on the shelf is in progress, and a loaded book off it', () => {
    const books = kidsCarBooks('kid', shelf, [], at('elsewhere', 2), () => null);
    expect(books.continue).toBeNull();
    expect(books.library).toHaveLength(3);
  });

  it("trims a long shelf to the Library tab's limit before covers are fetched", () => {
    // A thousand stories in the shared collections, one listed twice: the tab the
    // controller fetches covers for holds the limit, each story once.
    const long = Array.from({ length: 1000 }, (_, i) =>
      makeBook({ library_id: 2, rel_path: `s${i}`, title: `S${i}` }),
    );
    long.splice(1, 0, long[0]);
    const deep = row('kid', { library_id: 2, path: 's900', position: 30 });
    const books = kidsCarBooks('kid', long, [deep], null, () => null);
    expect(books.library).toHaveLength(CAR_TAB_LIMITS.library);
    expect(books.library?.slice(0, 2).map((b) => b.ref.path)).toEqual(['s0', 's1']);
    // A story in progress further down the shelf still continues.
    expect(books.continue?.map((b) => b.ref.path)).toEqual(['s900']);
  });

  it('an empty shelf is an empty Library tab (the car says so), nothing else', () => {
    const books = kidsCarBooks('kid', [], [], null, () => null);
    const snap = buildCarSnapshot(
      { generatedAt: 'x', labels: carLabels(t), signedIn: true, books },
      ctx(),
    );
    expect(snap.tabs.map((tab) => [tab.id, tab.items.length])).toEqual([['library', 0]]);
  });
});
