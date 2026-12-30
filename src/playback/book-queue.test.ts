import type { ApiClient } from '@/api/client';
import type { Book, Chapter, ChaptersResponse } from '@/api/types';

import {
  bookFileSpecs,
  buildBookQueue,
  buildChapterClips,
  chapterAt,
  chapterCountdowns,
  chapterEndPosition,
  endsShortOfBook,
  fileDurationOf,
  filePlaceIn,
  type FileSpec,
  holdsPlace,
  locate,
  nextChapterEnd,
  placeEndsBook,
  queueEndsBook,
  restreamTracks,
  shortOfFileEnd,
  skipPlace,
  synthesizeChapters,
  toBookPosition,
} from '@/playback/book-queue';
import { chapterList, rowAt } from '@/components/book/book-page-model';
import { stepSegment } from '@/components/player/transport';
import vectors from '../../watch-core/Tests/WatchCoreTests/Fixtures/timeline-ties.json';
import { toNativeTrack } from '@/playback/types';

// A fake client exposing only what the queue builder calls.
const fakeApi = {
  coverUrl: (lib: number, path: string) => `cover:${lib}:${path}`,
  streamUrl: (lib: number, path: string) => `stream:${lib}:${path}`,
  authHeaders: () => ({ Authorization: 'Bearer x' }),
} as unknown as ApiClient;

function makeBook(p: Partial<Book>): Book {
  return {
    id: 1,
    library_id: 2,
    rel_path: 'x',
    is_folder: false,
    title: 'T',
    author: 'A',
    series: '',
    series_index: 0,
    narrator: '',
    duration: 0,
    format: 'mp3',
    size: 0,
    ...p,
  };
}

function chapter(p: Partial<Chapter>): Chapter {
  return {
    index: 0,
    title: 'ch',
    file_index: 0,
    file_path: 'f',
    start: 0,
    end: 0,
    book_offset: 0,
    ...p,
  };
}

it('only a place within five seconds of a known whole-book end finishes it', () => {
  expect(placeEndsBook(94.9, 100, false)).toBe(false);
  expect(placeEndsBook(95, 100, false)).toBe(true);
  expect(placeEndsBook(100, 100, true)).toBe(false);
  expect(placeEndsBook(100, 0, false)).toBe(false);
});

describe('bookFileSpecs', () => {
  it('prefers the explicit file list, sorted by seq', () => {
    const book = makeBook({
      rel_path: 'A/Book',
      is_folder: true,
      files: [
        { rel_path: 'A/Book/02.mp3', seq: 2, duration: 100, format: 'mp3', size: 10 },
        { rel_path: 'A/Book/01.mp3', seq: 1, duration: 60, format: 'mp3', size: 5 },
      ],
    });
    expect(bookFileSpecs(book).map((s) => s.path)).toEqual(['A/Book/01.mp3', 'A/Book/02.mp3']);
  });

  it('falls back to the distinct files referenced by chapters', () => {
    const book = makeBook({
      files: [],
      chapters: [
        chapter({ index: 0, file_path: 'p1.mp3', end: 30 }),
        chapter({ index: 1, file_index: 1, file_path: 'p2.mp3', end: 50 }),
      ],
    });
    expect(bookFileSpecs(book)).toEqual([
      { path: 'p1.mp3', duration: 30, size: 0 },
      { path: 'p2.mp3', duration: 50, size: 0 },
    ]);
  });

  it('falls back to the book path itself (never a folder)', () => {
    const book = makeBook({ rel_path: 'solo.m4b', duration: 42, size: 7 });
    expect(bookFileSpecs(book)).toEqual([{ path: 'solo.m4b', duration: 42, size: 7 }]);
  });
});

describe('buildBookQueue', () => {
  it('lays multiple files onto one whole-book timeline', () => {
    const book = makeBook({
      rel_path: 'A/Book',
      is_folder: true,
      files: [
        { rel_path: 'A/Book/01.mp3', seq: 1, duration: 60, format: 'mp3', size: 5 },
        { rel_path: 'A/Book/02.mp3', seq: 2, duration: 100, format: 'mp3', size: 10 },
      ],
    });
    const q = buildBookQueue(fakeApi, 2, book);
    expect(q.tracks.map((t) => t.url)).toEqual([
      'stream:2:A/Book/01.mp3',
      'stream:2:A/Book/02.mp3',
    ]);
    expect(q.offsets).toEqual([0, 60]);
    expect(q.total).toBe(160);
    // Native (default jest-expo Platform.OS = ios) attaches auth headers.
    expect(q.tracks[0].headers).toEqual({ Authorization: 'Bearer x' });
  });

  it('recomputes each chapter book_offset from track offsets (server returns 0)', () => {
    const book = makeBook({ rel_path: 'A/single.m4b', duration: 200 });
    const chapterData: ChaptersResponse = {
      library_id: 2,
      path: 'A/single.m4b',
      duration: 200,
      is_folder: false,
      files: [{ rel_path: 'A/single.m4b', seq: 1, duration: 200, format: 'm4b', size: 0 }],
      chapters: [
        chapter({ index: 0, file_path: 'A/single.m4b', start: 0, end: 100, book_offset: 0 }),
        chapter({ index: 1, file_path: 'A/single.m4b', start: 100, end: 200, book_offset: 0 }),
      ],
    };
    const q = buildBookQueue(fakeApi, 2, book, chapterData);
    expect(q.offsets).toEqual([0]); // single file
    expect(q.chapters[1].book_offset).toBe(100);
    expect(q.total).toBe(200);
  });

  it('maps chapter book_offsets by file_path, robust to non-sequential file_index', () => {
    // No explicit files list: tracks derive from the distinct chapter file_paths in
    // first-seen order [p2, p1] → offsets [0, 50]. The chapters carry file_index
    // values that DON'T match that track order, so a correct build must locate each
    // chapter's offset by its file_path (its real track), not by file_index - keying
    // by file_index here would place the p2 chapter on p1's offset and vice-versa.
    const book = makeBook({
      rel_path: 'A/Book',
      is_folder: true,
      files: [],
      chapters: [
        chapter({ index: 0, file_index: 1, file_path: 'p2.mp3', start: 5, end: 50 }),
        chapter({ index: 1, file_index: 0, file_path: 'p1.mp3', start: 0, end: 30 }),
      ],
    });
    const q = buildBookQueue(fakeApi, 2, book);
    // distinctFilesFromChapters order: p2 first (seen first), then p1.
    expect(q.tracks.map((t) => t.url)).toEqual(['stream:2:p2.mp3', 'stream:2:p1.mp3']);
    expect(q.offsets).toEqual([0, 50]); // p2 dur=50 at 0, p1 starts at 50
    // chapter in p2.mp3 (track 0, offset 0) at in-file start 5 → 5
    expect(q.chapters[0].book_offset).toBe(5);
    // chapter in p1.mp3 (track 1, offset 50) at in-file start 0 → 50
    expect(q.chapters[1].book_offset).toBe(50);
  });

  it('uses local file uris and drops headers when the book is downloaded', () => {
    const book = makeBook({ rel_path: 'A/single.m4b', duration: 50 });
    const q = buildBookQueue(fakeApi, 2, book, undefined, {
      files: new Map([['A/single.m4b', 'file:///local/a.m4b']]),
    });
    expect(q.tracks[0].url).toBe('file:///local/a.m4b');
    expect(q.tracks[0].headers).toBeUndefined();
  });

  it('marks the tracks this device holds as local, and only those', () => {
    const streamed = buildBookQueue(fakeApi, 2, makeBook({ rel_path: 'A/single.m4b' }));
    expect('local' in streamed.tracks[0]).toBe(false);
    const held = buildBookQueue(fakeApi, 2, makeBook({ rel_path: 'A/single.m4b' }), undefined, {
      files: new Map([['A/single.m4b', 'file:///local/a.m4b']]),
    });
    expect(held.tracks[0].local).toBe(true);
    // Never told to the native engine (`toNativeTrack` names its fields).
    expect('local' in toNativeTrack(held.tracks[0])).toBe(false);
  });

  it('synthesizes virtual chapters for a long chapterless single file, without native clips', () => {
    const book = makeBook({ rel_path: 'big.mp3', duration: 5400 }); // 90 min, no chapters
    const q = buildBookQueue(fakeApi, 2, book);
    expect(q.offsets).toEqual([0]); // still one track/file
    expect(q.chapters.map((c) => c.book_offset)).toEqual([0, 1800, 3600]); // 30-min blocks
    expect(q.chapters.every((c) => c.file_path === 'big.mp3')).toBe(true);
    expect(q.total).toBe(5400);
    expect(q.syntheticChapters).toBe(true);
    // The key native-safety assertion: synthetic chapters never become clips, so the
    // native engine still plays one whole-file item (today's behavior).
    expect(q.chapterClips).toEqual([]);
  });

  it('does not synthesize for a short single file', () => {
    const book = makeBook({ rel_path: 'small.mp3', duration: 600 }); // 10 min < threshold
    const q = buildBookQueue(fakeApi, 2, book);
    expect(q.chapters).toEqual([]);
    expect(q.chapterClips).toEqual([]);
    expect(q.syntheticChapters).toBe(false);
  });

  it('synthesizes over a lone whole-book chapter on a long single file', () => {
    const book = makeBook({ rel_path: 'A/single.m4b', duration: 5400 });
    const chapterData: ChaptersResponse = {
      library_id: 2,
      path: 'A/single.m4b',
      duration: 5400,
      is_folder: false,
      files: [{ rel_path: 'A/single.m4b', seq: 1, duration: 5400, format: 'm4b', size: 0 }],
      chapters: [chapter({ index: 0, file_path: 'A/single.m4b', start: 0, end: 5400 })],
    };
    const q = buildBookQueue(fakeApi, 2, book, chapterData);
    expect(q.chapters).toHaveLength(3);
    expect(q.chapters.every((c) => c.file_path === 'A/single.m4b')).toBe(true);
    expect(q.syntheticChapters).toBe(true);
    expect(q.chapterClips).toEqual([]); // input had ≤1 real chapter → no clips
  });

  it('leaves a real multi-chapter m4b untouched (real chapters + real clips)', () => {
    const book = makeBook({ rel_path: 'A/single.m4b', duration: 5400 });
    const chapterData: ChaptersResponse = {
      library_id: 2,
      path: 'A/single.m4b',
      duration: 5400,
      is_folder: false,
      files: [{ rel_path: 'A/single.m4b', seq: 1, duration: 5400, format: 'm4b', size: 0 }],
      chapters: [
        chapter({ index: 0, title: 'One', file_path: 'A/single.m4b', start: 0, end: 1800 }),
        chapter({ index: 1, title: 'Two', file_path: 'A/single.m4b', start: 1800, end: 3600 }),
        chapter({ index: 2, title: 'Three', file_path: 'A/single.m4b', start: 3600, end: 5400 }),
      ],
    };
    const q = buildBookQueue(fakeApi, 2, book, chapterData);
    expect(q.chapters.map((c) => c.title)).toEqual(['One', 'Two', 'Three']);
    expect(q.syntheticChapters).toBe(false);
    expect(q.chapterClips).toHaveLength(3);
  });

  it('does not synthesize for a multi-file book with no chapters (offsets are the boundaries)', () => {
    const book = makeBook({
      rel_path: 'A/Book',
      is_folder: true,
      files: [
        { rel_path: 'A/Book/01.mp3', seq: 1, duration: 1800, format: 'mp3', size: 5 },
        { rel_path: 'A/Book/02.mp3', seq: 2, duration: 1800, format: 'mp3', size: 5 },
      ],
    });
    const q = buildBookQueue(fakeApi, 2, book);
    expect(q.chapters).toEqual([]);
    expect(q.offsets).toEqual([0, 1800]); // per-file boundaries already navigable
    expect(q.chapterClips).toEqual([]);
    expect(q.syntheticChapters).toBe(false);
  });

  it('honors a custom interval when synthesizing', () => {
    const book = makeBook({ rel_path: 'big.mp3', duration: 5400 });
    const q = buildBookQueue(fakeApi, 2, book, undefined, undefined, 900); // 15-min blocks
    expect(q.chapters.map((c) => c.book_offset)).toEqual([0, 900, 1800, 2700, 3600, 4500]);
    expect(q.syntheticChapters).toBe(true);
  });
});

describe("buildBookQueue's audio length (Sync v2's event duration)", () => {
  it("is the files' durations summed, though a chapter overhangs the audio", () => {
    const book = makeBook({
      rel_path: 'A/Book',
      is_folder: true,
      files: [
        { rel_path: 'A/Book/01.mp3', seq: 1, duration: 60, format: 'mp3', size: 5 },
        { rel_path: 'A/Book/02.mp3', seq: 2, duration: 100, format: 'mp3', size: 10 },
      ],
      chapters: [chapter({ file_index: 1, file_path: 'A/Book/02.mp3', start: 0, end: 140 })],
    });
    const q = buildBookQueue(fakeApi, 2, book);
    expect(q.total).toBe(200); // the timeline reaches the chapter's end
    expect(q.audio).toBe(160); // the audio does not
  });

  it('is the single file book duration when there is no file list', () => {
    const q = buildBookQueue(fakeApi, 2, makeBook({ rel_path: 'A/one.m4b', duration: 300 }));
    expect(q.audio).toBe(300);
  });

  it('is unknown (0) when the files were estimated from the chapters or one has no length', () => {
    const fromChapters = makeBook({
      rel_path: 'A/Book',
      is_folder: true,
      chapters: [chapter({ file_path: 'p1.mp3', start: 0, end: 50 })],
    });
    expect(buildBookQueue(fakeApi, 2, fromChapters).audio).toBe(0);
    const unknown = makeBook({
      rel_path: 'A/Book',
      is_folder: true,
      files: [
        { rel_path: 'A/Book/01.mp3', seq: 1, duration: 60, format: 'mp3', size: 5 },
        { rel_path: 'A/Book/02.mp3', seq: 2, duration: 0, format: 'mp3', size: 10 },
      ],
    });
    expect(buildBookQueue(fakeApi, 2, unknown).audio).toBe(0);
  });
});

describe('holdsPlace', () => {
  const queue = (durations: (number | undefined)[], partial = true) => ({
    tracks: durations.map((duration, i) => ({ id: `2:B/${i}.mp3`, url: '', title: '', duration })),
    ...(partial ? { partial: { bookDuration: 760 } } : {}),
  });

  it('is false past the end of a partial download only', () => {
    expect(holdsPlace(queue([100, 60]), 160)).toBe(true);
    expect(holdsPlace(queue([100, 60]), 160.5)).toBe(false);
    expect(holdsPlace(queue([100, 60], false), 500)).toBe(true);
  });

  it('holds what comes before a file of unknown length', () => {
    expect(holdsPlace(queue([100, undefined, 60]), 70)).toBe(true);
    expect(holdsPlace(queue([100, undefined, 60]), 130)).toBe(false);
    expect(holdsPlace(queue([undefined, 60]), 10)).toBe(false);
  });
});

describe('buildChapterClips', () => {
  const spec = (path: string, duration = 0): FileSpec => ({ path, duration, size: 0 });

  it('returns [] for 0 or 1 chapters (engine falls back to one item per file)', () => {
    expect(buildChapterClips([spec('a.m4b')], [])).toEqual([]);
    expect(buildChapterClips([spec('a.m4b')], [chapter({ file_path: 'a.m4b' })])).toEqual([]);
  });

  it('splits a single-file m4b into per-chapter clips; last clips to end of file', () => {
    const specs = [spec('a.m4b', 300)];
    const chapters = [
      chapter({ index: 0, file_path: 'a.m4b', start: 0, end: 100 }),
      chapter({ index: 1, file_path: 'a.m4b', start: 100, end: 200 }),
      chapter({ index: 2, file_path: 'a.m4b', start: 200, end: 300 }),
    ];
    expect(buildChapterClips(specs, chapters)).toEqual([
      { fileIndex: 0, startInFile: 0, endInFile: 100, title: 'ch' },
      { fileIndex: 0, startInFile: 100, endInFile: 200, title: 'ch' },
      { fileIndex: 0, startInFile: 200, endInFile: 0, title: 'ch' }, // last in file → to end
    ]);
  });

  it('maps one-chapter-per-file books to a whole-file clip each (endInFile=0)', () => {
    const specs = [spec('p1.mp3', 60), spec('p2.mp3', 90)];
    const chapters = [
      chapter({ index: 0, file_path: 'p1.mp3', start: 0, end: 60 }),
      chapter({ index: 1, file_index: 1, file_path: 'p2.mp3', start: 0, end: 90 }),
    ];
    expect(buildChapterClips(specs, chapters)).toEqual([
      { fileIndex: 0, startInFile: 0, endInFile: 0, title: 'ch' },
      { fileIndex: 1, startInFile: 0, endInFile: 0, title: 'ch' },
    ]);
  });

  it('handles multi-file books with embedded chapters (last chapter in each file → to end)', () => {
    const specs = [spec('p1.m4b', 200), spec('p2.m4b', 200)];
    const chapters = [
      chapter({ index: 0, file_path: 'p1.m4b', start: 0, end: 100 }),
      chapter({ index: 1, file_path: 'p1.m4b', start: 100, end: 200 }),
      chapter({ index: 2, file_index: 1, file_path: 'p2.m4b', start: 0, end: 120 }),
      chapter({ index: 3, file_index: 1, file_path: 'p2.m4b', start: 120, end: 200 }),
    ];
    expect(buildChapterClips(specs, chapters)).toEqual([
      { fileIndex: 0, startInFile: 0, endInFile: 100, title: 'ch' },
      { fileIndex: 0, startInFile: 100, endInFile: 0, title: 'ch' }, // last in p1 → to end
      { fileIndex: 1, startInFile: 0, endInFile: 120, title: 'ch' },
      { fileIndex: 1, startInFile: 120, endInFile: 0, title: 'ch' }, // last in p2 → to end
    ]);
  });

  it('resolves fileIndex by file_path even when file_index is non-sequential', () => {
    // tracks order [p2, p1]; chapters carry file_index that does NOT match.
    const specs = [spec('p2.mp3', 50), spec('p1.mp3', 30)];
    const chapters = [
      chapter({ index: 0, file_index: 1, file_path: 'p2.mp3', start: 0, end: 50 }),
      chapter({ index: 1, file_index: 0, file_path: 'p1.mp3', start: 0, end: 30 }),
    ];
    expect(buildChapterClips(specs, chapters).map((c) => c.fileIndex)).toEqual([0, 1]);
  });

  it('plays native chapter clips in file order when tied markers arrive in reverse order', () => {
    const specs = [spec('one.mp3', 0), spec('two.mp3', 80)];
    const chapters = [
      chapter({ file_path: 'two.mp3', title: 'Two' }),
      chapter({ file_path: 'one.mp3', title: 'One', start: 0, end: 10 }),
      chapter({ file_path: 'one.mp3', title: 'One continued', start: 10, end: 30 }),
    ];
    expect(buildChapterClips(specs, chapters)).toEqual([
      { fileIndex: 0, startInFile: 0, endInFile: 10, title: 'One' },
      { fileIndex: 0, startInFile: 10, endInFile: 0, title: 'One continued' },
      { fileIndex: 1, startInFile: 0, endInFile: 0, title: 'Two' },
    ]);
  });

  it('falls back to [] if any chapter cannot be mapped to a file (avoids a broken queue)', () => {
    const specs = [spec('a.m4b', 100)];
    const chapters = [
      chapter({ index: 0, file_path: 'a.m4b', start: 0, end: 50 }),
      chapter({ index: 1, file_index: 9, file_path: 'ghost.m4b', start: 50, end: 100 }),
    ];
    expect(buildChapterClips(specs, chapters)).toEqual([]);
  });

  it('falls back to [] when a non-final in-file chapter has a non-positive span (bad metadata)', () => {
    // The middle chapter has end <= start; endInFile 0 would be read as "to end of
    // file", swallowing the rest and making the third clip replay it.
    const specs = [spec('a.m4b', 300)];
    const chapters = [
      chapter({ index: 0, file_path: 'a.m4b', start: 0, end: 100 }),
      chapter({ index: 1, file_path: 'a.m4b', start: 100, end: 0 }),
      chapter({ index: 2, file_path: 'a.m4b', start: 200, end: 300 }),
    ];
    expect(buildChapterClips(specs, chapters)).toEqual([]);
  });

  it('falls back to [] when a file has no chapters covering it (specs/chapters mismatch)', () => {
    // p2.mp3 is a real track but no chapter references it; its positions would fall
    // through the native fileToItem fallback into p1's clip.
    const specs = [spec('p1.mp3', 60), spec('p2.mp3', 90)];
    const chapters = [
      chapter({ index: 0, file_path: 'p1.mp3', start: 0, end: 30 }),
      chapter({ index: 1, file_path: 'p1.mp3', start: 30, end: 60 }),
    ];
    expect(buildChapterClips(specs, chapters)).toEqual([]);
  });

  it('buildBookQueue exposes chapterClips consistent with chapters', () => {
    const book = makeBook({ rel_path: 'A/single.m4b', duration: 200 });
    const chapterData: ChaptersResponse = {
      library_id: 2,
      path: 'A/single.m4b',
      duration: 200,
      is_folder: false,
      files: [{ rel_path: 'A/single.m4b', seq: 1, duration: 200, format: 'm4b', size: 0 }],
      chapters: [
        chapter({ index: 0, file_path: 'A/single.m4b', start: 0, end: 100 }),
        chapter({ index: 1, file_path: 'A/single.m4b', start: 100, end: 200 }),
      ],
    };
    const q = buildBookQueue(fakeApi, 2, book, chapterData);
    expect(q.chapterClips).toEqual([
      { fileIndex: 0, startInFile: 0, endInFile: 100, title: 'ch' },
      { fileIndex: 0, startInFile: 100, endInFile: 0, title: 'ch' },
    ]);
  });
});

describe('synthesizeChapters', () => {
  it('splits a long file into evenly-spaced blocks (title empty → "Chapter N" fallback)', () => {
    const out = synthesizeChapters('big.mp3', 5400, 1800); // 90 min / 30 min = 3
    expect(out).toHaveLength(3);
    expect(out.map((c) => c.start)).toEqual([0, 1800, 3600]);
    expect(out.map((c) => c.end)).toEqual([1800, 3600, 5400]);
    expect(out.map((c) => c.book_offset)).toEqual([0, 1800, 3600]);
    expect(out.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(
      out.every((c) => c.title === '' && c.file_index === 0 && c.file_path === 'big.mp3'),
    ).toBe(true);
  });

  it('clamps the final block to total with no zero-length trailing chapter', () => {
    const out = synthesizeChapters('big.mp3', 5401, 1800); // just over 3 blocks
    expect(out).toHaveLength(4);
    expect(out[3].start).toBe(5400);
    expect(out[3].end).toBe(5401);
  });

  it('produces no empty trailing chapter on an exact multiple', () => {
    const out = synthesizeChapters('big.mp3', 3600, 1800); // exactly 2 blocks
    expect(out).toHaveLength(2);
    expect(out[1].end).toBe(3600);
  });

  it('returns [] below the 1.5× interval threshold', () => {
    expect(synthesizeChapters('big.mp3', 2000, 1800)).toEqual([]); // < 2700
    expect(synthesizeChapters('big.mp3', 0, 1800)).toEqual([]);
  });

  it('uses the default 30-minute interval when none is given', () => {
    expect(synthesizeChapters('big.mp3', 5400)).toHaveLength(3);
  });
});

describe('timeline math', () => {
  const offsets = [0, 60, 160];

  type Vector = (typeof vectors)[number] & {
    steps?: { at: number[]; next: number[] | null; previous: number[] | null }[];
    skips?: { at: number[]; by: number; to: number[] }[];
    resume?: { at?: number[]; position?: number; restart: boolean }[];
  };
  it.each<Vector>(vectors)('$name (shared with the watches)', (v) => {
    const files = v.durations.map((duration, seq) => ({
      rel_path: `p${seq}`,
      seq,
      duration,
      size: 1,
      format: 'mp3',
    }));
    // A marker is [file, start] or [file, start, end]; file -1 is a file the book lacks.
    const chapters = v.markers.map(([f, start, end], index) =>
      chapter({
        index,
        file_index: f < 0 ? -1 : index === v.missingPathAt ? f : 0,
        file_path: f < 0 ? 'gone' : index === v.missingPathAt ? '' : `p${f}`,
        start,
        ...(end !== undefined ? { end } : {}),
      }),
    );
    const q = buildBookQueue(fakeApi, 2, makeBook({ files: [...files].reverse(), chapters }));
    expect(locate(q.offsets, v.position)).toEqual({ index: v.track, positionInTrack: v.seconds });
    const path = `p${v.playingFile}`;
    expect(chapterAt(q.chapters, v.position)?.index).toBe(v.chapter);
    expect(chapterAt(q.chapters, v.position, (f) => f === path)?.index).toBe(v.playingChapter);
    const { rows } = chapterList({
      chapters,
      files,
      chapterStarts: q.chapters.map((c) => c.book_offset),
      total: q.total,
      interval: 1800,
      bookPath: 'B',
    });
    expect(rowAt(rows, v.position)).toBe(v.chapter);
    expect(rowAt(rows, v.position, { path, pos: v.position - q.offsets[v.playingFile] })).toBe(
      v.playingChapter,
    );
    // Previous and next from a place in a file, as [file, seconds in it] where they land.
    for (const { at, next, previous } of v.steps ?? []) {
      for (const [dir, want] of [
        [1, next],
        [-1, previous],
      ] as const) {
        const [track, position] = at;
        let landed: number[] | null = null;
        stepSegment(
          {
            nowPlaying: { queue: q },
            snapshot: { trackIndex: track, position },
            seekBook: (bookPosition, file) => {
              const to =
                (file && filePlaceIn(q, 2, file.path, file.pos)) ??
                locate(q.offsets, bookPosition, track);
              landed = [to.index, to.positionInTrack];
            },
            seekInTrack: (pos) => {
              landed = [track, pos];
            },
            goToTrack: (index) => {
              landed = [index, 0];
            },
          },
          dir,
        );
        expect([v.name, dir, at, landed]).toEqual([v.name, dir, at, want]);
      }
    }
    // A skip of `by` seconds from a place in a file, as [file, seconds in it] where it lands.
    for (const { at, by, to } of v.skips ?? []) {
      const landed = skipPlace(q, at[0], at[1], by);
      expect([v.name, at, by, [landed.index, landed.positionInTrack]]).toEqual([
        v.name,
        at,
        by,
        to,
      ]);
    }
    // A file place is the book's end where the watches start the book again (`queueEndsBook`,
    // what the phone saves as finished). Where they resume, the phone's file place lands too.
    // (A place with no file is a server row or a finished book's, which the phone reads by its
    // `finished`.)
    for (const { at, restart } of v.resume ?? []) {
      if (!at) continue;
      const here = { trackIndex: at[0], position: toBookPosition(q.offsets, at[0], at[1]) };
      expect([v.name, at, queueEndsBook(q, here)]).toEqual([v.name, at, restart]);
      if (restart) continue;
      expect([v.name, filePlaceIn(q, 2, `p${at[0]}`, at[1])]).toEqual([
        v.name,
        { index: at[0], positionInTrack: at[1] },
      ]);
    }
  });

  // fe#724: the native skip's rule (`TransportReports.skipPlace`, `SkipPlace.kt`).
  it('skipPlace leaves a file from its start though the length before it is unknown', () => {
    const queue = {
      tracks: [{ duration: 0 }, { duration: 5 }, { duration: 60 }, { duration: 0 }, {}],
      offsets: [0, 0, 5, 65, 65],
      total: 65,
    };
    const back = (index: number, position: number) => {
      const to = skipPlace(queue, index, position, -15);
      return [to.index, to.positionInTrack];
    };
    // Past the start it stops there; the next press, from there, goes on.
    expect(back(1, 3)).toEqual([1, 0]);
    expect(back(1, 1.1)).toEqual([1, 0]);
    expect(back(1, 1)).toEqual([0, 0]);
    expect(back(1, 0)).toEqual([0, 0]);
    expect(back(4, 0)).toEqual([3, 0]);
    // One press never both crosses a known file and leaves the one it lands in.
    expect(back(2, 0)).toEqual([1, 0]);
    expect(back(0, 0)).toEqual([0, 0]);
  });

  it('filePlaceIn never puts a place before its file starts', () => {
    // A chapter tap carries its raw in-file start, which bad metadata can put below 0.
    const queue = {
      tracks: [
        { id: '2:a', duration: 60 },
        { id: '2:b', duration: 40 },
      ],
      offsets: [0, 60],
      total: 100,
    } as Parameters<typeof filePlaceIn>[0];
    expect(filePlaceIn(queue, 2, 'b', -2)).toEqual({ index: 1, positionInTrack: 0 });
    expect(filePlaceIn(queue, 2, 'b', 90)).toEqual({ index: 1, positionInTrack: 40 });
    expect(filePlaceIn(queue, 2, 'missing', 5)).toBeNull();
  });

  it('locate / toBookPosition round-trips across tracks', () => {
    expect(locate(offsets, 0)).toEqual({ index: 0, positionInTrack: 0 });
    expect(locate(offsets, 70)).toEqual({ index: 1, positionInTrack: 10 });
    expect(locate(offsets, 500)).toEqual({ index: 2, positionInTrack: 340 });
    expect(toBookPosition(offsets, 1, 10)).toBe(70);
  });

  it('locate starts the first of the tracks that share an offset (fe#324)', () => {
    // Two files of unknown length: the book starts in the first, not the last.
    expect(locate([0, 0], 0)).toEqual({ index: 0, positionInTrack: 0 });
    expect(locate([0, 0], 30)).toEqual({ index: 0, positionInTrack: 30 });
    expect(locate([0, 60, 60, 60], 60)).toEqual({ index: 1, positionInTrack: 0 });
    expect(locate([0, 60, 60, 90], 95)).toEqual({ index: 3, positionInTrack: 5 });
    // The file the place is known to be in, among those sharing its offset.
    expect(locate([0, 60, 60, 60], 70, 2)).toEqual({ index: 2, positionInTrack: 10 });
    expect(locate([0, 0, 0], 30, 2)).toEqual({ index: 2, positionInTrack: 30 });
    // Not one of them: no say.
    expect(locate([0, 60, 60, 90], 70, 0)).toEqual({ index: 1, positionInTrack: 10 });
    expect(locate([0, 60, 60, 90], 70, 3)).toEqual({ index: 1, positionInTrack: 10 });
    expect(locate([0, 60], NaN)).toMatchObject({ index: 0 });
  });

  it('chapterAt takes the first of tied chapters, or the one in the playing file', () => {
    const tied = [
      chapter({ index: 0, book_offset: 0, file_path: 'B/01.mp3' }),
      chapter({ index: 1, book_offset: 0, file_path: 'B/02.mp3' }),
      chapter({ index: 2, book_offset: 0, file_path: 'B/03.mp3' }),
    ];
    expect(chapterAt(tied, 0)?.index).toBe(0);
    expect(chapterAt(tied, 40)?.index).toBe(0);
    expect(chapterAt(tied, 0, (f) => f === 'B/02.mp3')?.index).toBe(1);
    expect(chapterAt(tied, 40, (f) => f === 'B/03.mp3')?.index).toBe(2);
    // A playing file with no tied chapter keeps the first.
    expect(chapterAt(tied, 0, (f) => f === 'B/04.mp3')?.index).toBe(0);
  });

  it('chapterAt passes over a marker of no length for the chapter starting with it', () => {
    // A duplicated marker before the real chapter is no tie: the real one plays.
    const chapters = [
      chapter({ index: 0, book_offset: 0, start: 0, end: 0, file_path: 'B/01.mp3' }),
      chapter({ index: 1, book_offset: 0, start: 0, end: 600, file_path: 'B/01.mp3' }),
      chapter({ index: 2, book_offset: 600, start: 600, end: 900, file_path: 'B/01.mp3' }),
    ];
    expect(chapterAt(chapters, 30)?.index).toBe(1);
    expect(chapterAt(chapters, 30, (f) => f === 'B/01.mp3')?.index).toBe(1);
    // Alone at its start, a marker of no length is still the chapter there.
    const lone = [
      chapters[1],
      { ...chapters[0], index: 3, book_offset: 300, start: 300, end: 300 },
    ];
    expect(chapterAt(lone, 400)?.index).toBe(3);
  });

  it('chapterAt keeps the first of equal markers that both have a length', () => {
    const chapters = [
      chapter({ index: 0, book_offset: 0, start: 0, end: 300, file_path: 'B/01.mp3' }),
      chapter({ index: 1, book_offset: 0, start: 0, end: 600, file_path: 'B/01.mp3' }),
    ];
    expect(chapterAt(chapters, 30)?.index).toBe(0);
  });

  it('chapterAt finds the active chapter and clamps below the first', () => {
    const chapters = [
      chapter({ index: 0, book_offset: 0 }),
      chapter({ index: 1, book_offset: 50 }),
    ];
    expect(chapterAt(chapters, 75)?.index).toBe(1);
    expect(chapterAt(chapters, -5)?.index).toBe(0);
    expect(chapterAt([], 10)).toBeNull();
  });
});

describe('chapterCountdowns', () => {
  const chapters = [
    chapter({ index: 0, book_offset: 0, start: 0, end: 60 }),
    chapter({ index: 1, book_offset: 60, start: 60, end: 200 }),
    chapter({ index: 2, book_offset: 200, start: 200, end: 320 }),
  ];

  it('lists the current chapter first, then the rest, with time until each end', () => {
    const out = chapterCountdowns(chapters, 90);
    expect(out.map((c) => c.chapter.index)).toEqual([1, 2]);
    expect(out[0].endPosition).toBe(200);
    expect(out[0].untilEnd).toBe(110); // 200 - 90
    expect(out[1].untilEnd).toBe(230); // 320 - 90
  });

  it('scales untilEnd by the playback rate (wall-clock), leaving endPosition alone', () => {
    const out = chapterCountdowns(chapters, 90, undefined, 2);
    expect(out[0].endPosition).toBe(200); // content position - unchanged by rate
    expect(out[0].untilEnd).toBe(55); // (200 - 90) / 2
    expect(out[1].untilEnd).toBe(115); // (320 - 90) / 2
  });

  it('applies rate to the maxSeconds window so it counts real listening time', () => {
    // 20 × 10min content. At 1x the hour window keeps 7; at 2x an hour of real time
    // spans 2h of content, so more chapters fit - the window is wall-clock.
    const at1x = chapterCountdowns(evenChapters(20, 600), 0, { minCount: 5, maxSeconds: 3600 }, 1);
    const at2x = chapterCountdowns(evenChapters(20, 600), 0, { minCount: 5, maxSeconds: 3600 }, 2);
    expect(at1x).toHaveLength(7);
    expect(at2x).toHaveLength(13); // ch ending at 13×600=7800s content = 3900s real, first past the hour
    expect(at2x[12].untilEnd).toBe(3900);
  });

  it('starts at the first chapter when before the first offset', () => {
    const out = chapterCountdowns(chapters, 0);
    expect(out.map((c) => c.chapter.index)).toEqual([0, 1, 2]);
    expect(out[0].untilEnd).toBe(60);
  });

  it('returns [] when there are no chapters', () => {
    expect(chapterCountdowns([], 10)).toEqual([]);
  });

  it('starts at the chapter in the playing file among chapters sharing a start', () => {
    // Two files of unknown length: both chapters start at book second 0.
    const tied = [
      chapter({ index: 0, file_index: 0, file_path: 'a', end: 300 }),
      chapter({ index: 1, file_index: 1, file_path: 'b', end: 200 }),
    ];
    expect(chapterCountdowns(tied, 50).map((c) => c.chapter.index)).toEqual([0, 1]);
    const inB = chapterCountdowns(tied, 50, undefined, 1, (path) => path === 'b');
    expect(inB.map((c) => c.chapter.index)).toEqual([1]);
    expect(inB[0].untilEnd).toBe(150);
  });

  // Build N back-to-back chapters of `len` seconds each, from offset 0.
  const evenChapters = (n: number, len: number) =>
    Array.from({ length: n }, (_, i) =>
      chapter({ index: i, book_offset: i * len, start: i * len, end: (i + 1) * len }),
    );

  it('keeps chapters through the one that crosses maxSeconds (inclusive)', () => {
    // 12 × 10min: countdowns 10,20,…,120min. First over 60min is the 70-min one.
    const out = chapterCountdowns(evenChapters(12, 600), 0, { minCount: 5, maxSeconds: 3600 });
    expect(out).toHaveLength(7);
    expect(out[6].untilEnd).toBe(4200); // 70 min - the chapter that crosses the hour
  });

  it('never shows fewer than minCount even when the hour is reached sooner', () => {
    // 10 × 20min: 20,40,60,80,… - the hour is crossed at the 4th, but min is 5.
    const out = chapterCountdowns(evenChapters(10, 1200), 0, { minCount: 5, maxSeconds: 3600 });
    expect(out).toHaveLength(5);
  });

  it('keeps every chapter when none reach maxSeconds', () => {
    const out = chapterCountdowns(evenChapters(3, 600), 0, { minCount: 5, maxSeconds: 3600 });
    expect(out).toHaveLength(3);
  });
});

describe('nextChapterEnd', () => {
  // 60s, then 140s, then 120s, back to back on the book timeline.
  const chapters = [
    chapter({ index: 0, book_offset: 0, start: 0, end: 60 }),
    chapter({ index: 1, book_offset: 60, start: 60, end: 200 }),
    chapter({ index: 2, book_offset: 200, start: 200, end: 320 }),
  ];

  it('returns the first chapter end further than minSeconds away', () => {
    const out = nextChapterEnd(chapters, 0, 1, 30);
    expect(out?.chapter.index).toBe(0);
    expect(out?.endPosition).toBe(60);
    expect(out?.untilEnd).toBe(60);
  });

  it('skips a chapter ending too soon to be worth arming - the "one more chapter" rule', () => {
    // 20s from the end of chapter 0: that boundary IS the one a timer would be stopping
    // at, so the next worthwhile target is the end of chapter 1.
    const out = nextChapterEnd(chapters, 40, 1, 30);
    expect(out?.chapter.index).toBe(1);
    expect(out?.endPosition).toBe(200);
  });

  it('measures the distance in wall-clock time, so the rate can rule a chapter out', () => {
    // 40s of content left in chapter 0: over the 30s bar at 1x, under it at 2x.
    expect(nextChapterEnd(chapters, 20, 1, 30)?.chapter.index).toBe(0);
    expect(nextChapterEnd(chapters, 20, 2, 30)?.chapter.index).toBe(1);
  });

  it('returns null when no chapter is far enough away (the caller falls back)', () => {
    expect(nextChapterEnd(chapters, 300, 1, 30)).toBeNull();
    expect(nextChapterEnd([], 0, 1, 30)).toBeNull();
  });

  it('reads a chapter end the same way the countdown list does', () => {
    // The whole point of sharing `chapterEndPosition`: the sheet's list and the shake's
    // retarget can never disagree about where a chapter ends.
    const fromList = chapterCountdowns(chapters, 40)[1];
    const fromScan = nextChapterEnd(chapters, 40, 1, 30);
    expect(fromScan?.endPosition).toBe(fromList.endPosition);
    expect(fromScan?.untilEnd).toBe(fromList.untilEnd);
  });

  it('takes the NEAREST qualifying end, not the first one in the array', () => {
    // Chapter ends are not guaranteed to ascend with the array: `buildBookQueue`
    // recomputes every `book_offset` through `chapterBookOffset`, whose `file_index`
    // fallback degrades to 0 preceding files for an out-of-range index - so stale or
    // duplicated chapter metadata puts a whole-book-length entry anywhere in the list.
    // Reading array order as position order would arm a four-hour "end of chapter" timer
    // here, and disagree with the list the sleep sheet shows (which locates the current
    // chapter with `chapterAt` and slices from there).
    const jumbled = [
      chapter({ index: 5, book_offset: 0, start: 0, end: 14_400 }), // ends 4h out
      chapter({ index: 1, book_offset: 60, start: 60, end: 200 }), // ends at 200
      chapter({ index: 2, book_offset: 200, start: 200, end: 320 }),
    ];
    const out = nextChapterEnd(jumbled, 40, 1, 30);
    expect(out?.endPosition).toBe(200);
    expect(out?.chapter.index).toBe(1);
    expect(out?.untilEnd).toBe(160);
  });

  it('still skips a nearer end that is inside the minSeconds bar', () => {
    // Nearest QUALIFYING: the "one more chapter" rule still comes first, so an end 20s
    // away is passed over for the next one even though it is nearer.
    const jumbled = [
      chapter({ index: 2, book_offset: 200, start: 200, end: 320 }),
      chapter({ index: 0, book_offset: 0, start: 0, end: 60 }), // 20s away: too close
    ];
    expect(nextChapterEnd(jumbled, 40, 1, 30)?.endPosition).toBe(320);
  });

  it('treats bad metadata (end before start) as a zero-length chapter', () => {
    const broken = [chapter({ index: 0, book_offset: 100, start: 200, end: 50 })];
    expect(chapterEndPosition(broken[0])).toBe(100);
    expect(nextChapterEnd(broken, 0, 1, 30)?.endPosition).toBe(100);
  });
});

describe('buildBookQueue transcode (web negotiation)', () => {
  // A client whose stream url shows the transcode option, so the test can see it.
  const transcodingApi = {
    coverUrl: (lib: number, path: string) => `cover:${lib}:${path}`,
    streamUrl: (lib: number, path: string, _download?: boolean, opts?: { transcode?: boolean }) =>
      `stream:${lib}:${path}${opts?.transcode ? ':transcode' : ''}`,
    authHeaders: () => ({}),
  } as unknown as ApiClient;
  const book = makeBook({
    rel_path: 'A/Book',
    is_folder: true,
    files: [
      { rel_path: 'A/Book/01.ac3', seq: 1, duration: 60, format: 'ac3', size: 5 },
      { rel_path: 'A/Book/02.ac3', seq: 2, duration: 100, format: 'ac3', size: 10 },
    ],
  });

  it('requests the transcoded stream for every file and flags the tracks', () => {
    const q = buildBookQueue(transcodingApi, 2, book, undefined, undefined, undefined, true);
    expect(q.tracks.map((t) => t.url)).toEqual([
      'stream:2:A/Book/01.ac3:transcode',
      'stream:2:A/Book/02.ac3:transcode',
    ]);
    expect(q.tracks.every((t) => t.transcoded === true)).toBe(true);
    // The timeline is unchanged: durations come from the file list, not the stream.
    expect(q.offsets).toEqual([0, 60]);
    expect(q.tracks[1].duration).toBe(100);
  });

  it('leaves a direct stream exactly as before (no flag key at all)', () => {
    const q = buildBookQueue(transcodingApi, 2, book);
    expect(q.tracks[0].url).toBe('stream:2:A/Book/01.ac3');
    expect('transcoded' in q.tracks[0]).toBe(false);
  });

  it('never transcodes a local file', () => {
    const local = { files: new Map([['A/Book/01.ac3', 'file:///01.ac3']]) };
    const q = buildBookQueue(transcodingApi, 2, book, undefined, local, undefined, true);
    expect(q.tracks[0]).toMatchObject({ url: 'file:///01.ac3' });
    expect(q.tracks[0].transcoded).toBeUndefined();
    // A file still streaming (a partial local map) does.
    expect(q.tracks[1]).toMatchObject({
      url: 'stream:2:A/Book/02.ac3:transcode',
      transcoded: true,
    });
  });

  it('cannot transcode without a client (an offline, all-local book)', () => {
    const local = {
      files: new Map([
        ['A/Book/01.ac3', 'file:///01.ac3'],
        ['A/Book/02.ac3', 'file:///02.ac3'],
      ]),
    };
    const q = buildBookQueue(null, 2, book, undefined, local, undefined, true);
    expect(q.tracks.some((t) => t.transcoded)).toBe(false);
  });
});

// Android's Media3 read a VBR MP3 with no seek header (139.42 s on the server) as 29.889 s.
describe('file lengths the engine measured short', () => {
  const queue = { tracks: [{ duration: 139.42 }, { duration: 138.69 }, {}] };

  it("takes the server's length when the engine's is unknown or far short", () => {
    expect(fileDurationOf(queue, 0, 29.889)).toBe(139.42);
    expect(fileDurationOf(queue, 0, 0)).toBe(139.42);
    expect(fileDurationOf(queue, 0, NaN)).toBe(139.42);
  });

  it("keeps the engine's within the tolerance, longer, or with no server length", () => {
    expect(fileDurationOf(queue, 0, 135)).toBe(135);
    expect(fileDurationOf(queue, 0, 150.05)).toBe(150.05);
    expect(fileDurationOf(queue, 2, 42)).toBe(42);
    expect(fileDurationOf(queue, 7, 42)).toBe(42);
  });

  it('a place is short of its file end only by more than the tolerance', () => {
    expect(shortOfFileEnd(queue, 0, 30)).toBe(true);
    expect(shortOfFileEnd(queue, 0, 135)).toBe(false);
    expect(shortOfFileEnd(queue, 2, 0)).toBe(false); // no server length
    expect(shortOfFileEnd(queue, 0, NaN)).toBe(false);
  });

  it("an end before the last file, or short of the last file's end, is not the book's", () => {
    const two = { tracks: queue.tracks.slice(0, 2) };
    expect(endsShortOfBook(two, 0, 139.42)).toBe(true);
    expect(endsShortOfBook(two, 1, 29.889)).toBe(true);
    expect(endsShortOfBook(two, 1, 134)).toBe(false);
    expect(endsShortOfBook({ tracks: [{}] }, 0, 3)).toBe(false); // unknown length: the engine's
  });
});

describe('restreamTracks (a re-pair while a book is loaded)', () => {
  /** A client on `token`, its media urls carrying it as the real one's do. */
  const clientOn = (token: string) =>
    ({
      coverUrl: (lib: number, path: string) => `cover:${lib}:${path}?token=${token}`,
      streamUrl: (lib: number, path: string, _d?: boolean, opts?: { transcode?: boolean }) =>
        `stream:${lib}:${path}${opts?.transcode ? ':transcode' : ''}?token=${token}`,
      authHeaders: () => ({ Authorization: `Bearer ${token}` }),
    }) as unknown as ApiClient;
  const book = makeBook({
    rel_path: 'A/Book',
    is_folder: true,
    files: [
      { rel_path: 'A/Book/01.mp3', seq: 1, duration: 60, format: 'mp3', size: 5 },
      { rel_path: 'A/Book/02.mp3', seq: 2, duration: 100, format: 'mp3', size: 10 },
    ],
  });

  it("gives each streamed track the new token's url, headers and cover, in the same order", () => {
    const q = buildBookQueue(clientOn('old'), 2, book);
    const next = restreamTracks(q.tracks, clientOn('new'), 2, 'A/Book');
    expect(next?.map((t) => [t.id, t.url, t.headers, t.artwork])).toEqual([
      [
        '2:A/Book/01.mp3',
        'stream:2:A/Book/01.mp3?token=new',
        { Authorization: 'Bearer new' },
        'cover:2:A/Book?token=new',
      ],
      [
        '2:A/Book/02.mp3',
        'stream:2:A/Book/02.mp3?token=new',
        { Authorization: 'Bearer new' },
        'cover:2:A/Book?token=new',
      ],
    ]);
    expect(next?.[1].duration).toBe(100);
  });

  it('keeps a transcoded stream transcoded and leaves a downloaded file and its cover alone', () => {
    const local = {
      files: new Map([['A/Book/01.mp3', 'file:///01.mp3']]),
      artwork: 'file:///c.jpg',
    };
    const q = buildBookQueue(clientOn('old'), 2, book, undefined, local, undefined, true);
    const next = restreamTracks(q.tracks, clientOn('new'), 2, 'A/Book');
    expect(next?.[0]).toBe(q.tracks[0]);
    expect(next?.[1]).toMatchObject({
      url: 'stream:2:A/Book/02.mp3:transcode?token=new',
      transcoded: true,
      artwork: 'file:///c.jpg',
    });
  });

  it('changes nothing with no client or the same token', () => {
    const q = buildBookQueue(clientOn('old'), 2, book);
    expect(restreamTracks(q.tracks, null, 2, 'A/Book')).toBeNull();
    expect(restreamTracks(q.tracks, clientOn('old'), 2, 'A/Book')).toBeNull();
  });
});
