import type { Book, BookMetaSeries, BookMetaSeriesWork } from '@/api/types';
import { contentKey } from '@/lib/content-key';
import { seriesViews } from '@/lib/series-orderings';
import { seriesBook as book } from '@/testing/series-fixtures';

import {
  bookPlace,
  currentEntry,
  defaultSelection,
  type ElsewhereBook,
  inSeries,
  localEntries,
  localGaps,
  looseKey,
  metadataAnchor,
  pickRail,
  type ProgressLike,
  railEntries,
  sameSeriesTitle,
  seriesTitlePrefixes,
  type SeriesEntry,
  seriesOf,
  seriesStats,
  seriesTitlePosition,
  trackSegments,
  workRefs,
} from './series-model';

const CID = 'home';

function work(id: string, title: string, position: string, local?: Book): BookMetaSeriesWork {
  return {
    id,
    title,
    position,
    authors: [{ id: 'corey', name: 'James S. A. Corey' }],
    web_url: `https://meta/${id}`,
    ...(local ? { local: { library_id: local.library_id, path: local.rel_path } } : {}),
  };
}

const progress: Record<string, ProgressLike> = {};
const progressOf = (c: string, l: number, p: string) => progress[contentKey(c, l, p)];
const setProgress = (b: Book, p: Partial<ProgressLike>, cid = CID) => {
  progress[contentKey(cid, b.library_id, b.rel_path)] = {
    position: 0,
    duration: b.duration,
    finished: false,
    updated_at: '2026-10-01T00:00:00Z',
    ...p,
  };
};
const src = { connectionId: CID, connectionName: 'Home Library', progressOf };

beforeEach(() => {
  for (const k of Object.keys(progress)) delete progress[k];
});

describe('a book in several series', () => {
  const guards = book('Guards! Guards!', 8, {
    series: 'Discworld',
    series_list: [
      { name: 'Discworld', position: 8 },
      { name: 'Discworld: City Watch', position: 1 },
    ],
  });

  it('is in each, at its own place', () => {
    expect(seriesOf(guards).map((s) => s.name)).toEqual(['Discworld', 'Discworld: City Watch']);
    // Without a list (an older server, a one-series book): its main series only.
    expect(seriesOf(book('Leviathan Wakes', 1))).toEqual([{ name: 'The Expanse', position: 1 }]);
    expect(inSeries(guards, 'discworld - city watch')?.series_index).toBe(1);
    expect(inSeries(guards, 'Mort')).toBeUndefined();
  });

  it('stands in a series page as that series numbers it', () => {
    expect(inSeries(guards, 'Discworld: City Watch')).toMatchObject({
      series: 'Discworld: City Watch',
      series_index: 1,
    });
    expect(inSeries(guards, 'Discworld')).toBe(guards);
    const arms = book('Men at Arms', 2, { series: 'Discworld: City Watch' });
    const entries = localEntries(
      [arms, guards].map((b) => inSeries(b, 'Discworld: City Watch') ?? b),
      src,
    );
    expect(entries.map((e) => [e.position, e.title])).toEqual([
      ['1', 'Guards! Guards!'],
      ['2', 'Men at Arms'],
    ]);
  });
});

describe('localGaps', () => {
  it('lists the whole numbers missing below the highest', () => {
    expect(localGaps([1, 2, 4])).toEqual([3]);
    expect(localGaps([1, 3, 3.5])).toEqual([2]);
    expect(localGaps([2, 5])).toEqual([1, 3, 4]);
    expect(localGaps([0, 0])).toEqual([]);
  });

  it('draws no gaps for a mostly empty run', () => {
    expect(localGaps([400])).toEqual([]);
  });
});

describe('localEntries', () => {
  it('orders by series_index, unnumbered last, with "Book N" gaps', () => {
    const books = [book('Four', 4), book('Extra', 0), book('One', 1), book('Two', 2)];
    const entries = localEntries(books, src);
    expect(entries.map((e) => [e.kind, e.position, e.title])).toEqual([
      ['owned', '1', 'One'],
      ['owned', '2', 'Two'],
      ['ghost', '3', undefined],
      ['owned', '4', 'Four'],
      ['owned', '', 'Extra'],
    ]);
  });

  it('names an untitled book by its folder, as the rest of the app shows it', () => {
    const untitled = book('', 2, { rel_path: 'Corey/Expanse/Caliban' });
    const entries = localEntries([book('One', 1), untitled], src);
    expect(entries.map((e) => e.title)).toEqual(['One', 'Caliban']);
  });

  it("leaves a second recording's own number a gap: the work sits at its first book's place (fe#313)", () => {
    const one = book('One', 1, { work_id: 'w1' });
    // The same work, tagged 3 on its second recording.
    const oneAgain = book('One', 3, { work_id: 'w1', rel_path: 'Corey/Expanse/One (cast)' });
    const entries = localEntries([one, oneAgain, book('Four', 4)], src);
    expect(entries.map((e) => [e.kind, e.position])).toEqual([
      ['owned', '1'],
      ['ghost', '2'],
      ['ghost', '3'],
      ['owned', '4'],
    ]);
  });

  it('fills a gap from another server by series number', () => {
    const maya: ElsewhereBook = {
      ...book('Three', 3, { library_id: 1 }),
      connectionId: 'maya',
      connectionName: "Maya's Shelf",
    };
    const entries = localEntries([book('One', 1), book('Four', 4)], { ...src, elsewhere: [maya] });
    expect(entries[2]).toMatchObject({ kind: 'elsewhere', title: 'Three', position: '3' });
    expect(entries[2].copy).toMatchObject({ connectionId: 'maya', connectionName: "Maya's Shelf" });
    expect(entries[1]).toMatchObject({ kind: 'ghost', position: '2' });
  });
});

describe('sameSeriesTitle', () => {
  const wimpy = ['Diary of a Wimpy Kid'];
  const same = (book: string, work: string, names: string[], position = '') =>
    sameSeriesTitle(book, work, position, seriesTitlePrefixes(names));

  // The server's TestTitleMatch (internal/upcoming/classify_test.go), line for line:
  // book title, member title, member position, prefix set, result.
  const sets: Record<string, string[]> = {
    wimpy,
    ph: ['The Primal Hunter', 'Primal Hunter'],
    ah: ['Azarinth Healer'],
    jb: ['Disney Classics'],
    tjb: ['The Jungle Book'],
    wing: ['Wing'],
    cafe: ['Café'],
    none: [],
  };
  const hl8 = 'Diary of a Wimpy Kid: Hard Luck (Book 8)';
  const ah5 = 'Azarinth Healer: A LitRPG Adventure (Book 5)';
  const mt13 = 'The Meltdown: Diary of a Wimpy Kid Book 13';
  it.each([
    [hl8, 'Hard Luck', '8', 'wimpy', 'loose'],
    [hl8, 'Hard Luck', '', 'wimpy', 'loose'],
    [hl8, 'Hard Luck', '7', 'wimpy', 'none'],
    [hl8, 'Hard Luck', '7-9', 'wimpy', 'none'],
    [hl8, 'Hard Luck (Book 9)', '', 'wimpy', 'none'],
    [hl8, 'Hard Luck, Book #8', '', 'wimpy', 'loose'],
    ['Hard Luck, Book #8.', 'Hard Luck', '8', 'wimpy', 'loose'],
    ['Hard Luck', 'Hard Luck (Book 8)', '8', 'wimpy', 'loose'],
    ['Hard Luck (Book 8)', 'Hard Luck (Book 8)', '3', 'wimpy', 'exact'],
    ['Hard Luck', 'Hard Luck', '', 'none', 'exact'],
    ['Diary of a Wimpy Kid Book 8', 'Diary of a Wimpy Kid Book 9', '9', 'wimpy', 'none'],
    ['The Diary of a Wimpy Kid: Old School', 'Old School', '10', 'wimpy', 'loose'],
    ['Primal Hunter 15', 'The Primal Hunter 16', '16', 'ph', 'none'],
    ['The Primal Hunter 16', 'Primal Hunter 16', '16', 'ph', 'loose'],
    [ah5, 'Azarinth Healer: A LitRPG Adventure', '1', 'ah', 'none'],
    [ah5, 'Azarinth Healer: A LitRPG Adventure', '5', 'ah', 'loose'],
    [ah5, 'Azarinth Healer: Book Five', '5', 'ah', 'none'],
    ['The Jungle Book 2', 'The Jungle Book 2', '14', 'jb', 'exact'],
    ['The Jungle Book 2', 'The Jungle Book 3', '', 'jb', 'none'],
    ['The Jungle Book 2', 'The Jungle Book', '1', 'jb', 'none'],
    ['Jungle Book 2', 'The Jungle Book 2', '2', 'tjb', 'loose'],
    ['Jungle Book 2', 'The Jungle Book 3', '3', 'tjb', 'none'],
    ['Notebook 2', 'Notebook 3', '', 'none', 'none'],
    ['', 'Hard Luck', '', 'wimpy', 'none'],
    ['!!!', '???', '', 'none', 'none'],
    // The series name may also end the title, before its "Book <n>".
    ['Hard Luck - Diary of a Wimpy Kid, Book 8', 'Hard Luck', '8', 'wimpy', 'loose'],
    ['Hard Luck - Diary of a Wimpy Kid, Book 8', 'Hard Luck', '7', 'wimpy', 'none'],
    [mt13, 'Diary of a Wimpy Kid: The Meltdown (Book 13)', '13', 'wimpy', 'loose'],
    [mt13, 'Diary of a Wimpy Kid: The Meltdown (Book 13)', '12', 'wimpy', 'none'],
    ['Hard Luck, Diary of a Wimpy Kid', 'Hard Luck', '8', 'wimpy', 'loose'],
    ['Hard Luck Diary of a Wimpy Kid', 'Hard Luck', '', 'wimpy', 'loose'],
    ['Hard Luck', 'Hard Luck - Diary of a Wimpy Kid', '8', 'wimpy', 'loose'],
    ['Hard Luck - The Diary of a Wimpy Kid, Book 8', 'Hard Luck', '8', 'wimpy', 'loose'],
    ['Last Ride - The Primal Hunter, Book 16', 'Last Ride', '16', 'ph', 'loose'],
    ['Last Ride: Primal Hunter Book 16', 'The Primal Hunter: Last Ride', '16', 'ph', 'loose'],
    // Neither a prefix nor a suffix: only "Book <n>" is read.
    ['Cabin Fever (Book 6)', 'Cabin Fever', '6', 'wimpy', 'loose'],
    ['Cabin Fever', 'The Long Haul', '9', 'wimpy', 'none'],
    // A title that is only the series name keeps its key.
    ['Diary of a Wimpy Kid', 'Diary of a Wimpy Kid', '1', 'wimpy', 'exact'],
    ['Diary of a Wimpy Kid', 'Hard Luck', '8', 'wimpy', 'none'],
    // Mid-title or inside a word, the name stays.
    ['Hard Luck: Diary of a Wimpy Kid Extras', 'Hard Luck Extras', '', 'wimpy', 'none'],
    ['Hard Luck: Diary of a Wimpy Kid Extras', 'Hard Luck', '8', 'wimpy', 'none'],
    ['Redwing', 'Red', '', 'wing', 'none'],
    // A decomposed accent (NFD, as macOS folder names) is part of its word.
    ['Cafe\u0301wing', 'Caf\u00e9', '', 'wing', 'none'],
    ['Caf\u00e9wing', 'Caf\u00e9', '', 'wing', 'none'],
    ['Cafe\u0301 - Wing', 'Caf\u00e9', '', 'wing', 'loose'],
    // The series name is cut from the front as whole words only too.
    ['Wingspan', 'Span', '', 'wing', 'none'],
    ['Wing: Span', 'Span', '', 'wing', 'loose'],
    ["Wing's Span", 'S Span', '', 'wing', 'loose'],
    ['Cafe\u0301s: Span', 'S: Span', '', 'cafe', 'none'],
    ['Cafe\u0301: Span', 'Span', '', 'cafe', 'loose'],
    // A "Book <n>" before the series name that ends the title.
    ['Hard Luck (Book 8) - Diary of a Wimpy Kid', 'Hard Luck', '8', 'wimpy', 'loose'],
    ['Hard Luck (Book 8) - Diary of a Wimpy Kid', 'Hard Luck', '7', 'wimpy', 'none'],
    ['Hard Luck, Book 8: The Diary of a Wimpy Kid', 'Hard Luck', '8', 'wimpy', 'loose'],
    ['Hard Luck (Book 8) - Extras', 'Hard Luck', '8', 'wimpy', 'none'],
    // Spelled out, one to twenty.
    ['Hard Luck (Book Eight)', 'Hard Luck', '8', 'wimpy', 'loose'],
    ['Hard Luck (Book Eight)', 'Hard Luck', '9', 'wimpy', 'none'],
    ['Hard Luck (Book Eight)', 'Hard Luck (Book 8)', '', 'wimpy', 'loose'],
    ['Hard Luck (Book Twenty-One)', 'Hard Luck', '21', 'wimpy', 'none'],
    // A mark is part of its word, so no "Book" starts after one.
    ['Cafe\u0301book 2', 'Caf\u00e9', '', 'none', 'none'],
    ['Caf\u00e9 Book 2', 'Cafe\u0301', '2', 'none', 'loose'],
  ])('%j names %j at %j (%s): %s', (book, member, position, set, want) => {
    expect(same(book, member, sets[set], position)).toBe(want);
  });

  it('matches the whole title, or the title inside the series name and "Book N"', () => {
    expect(same('Leviathan Wakes', 'leviathan  wakes!', [])).toBe('exact');
    // The series named with or without "The", on either side.
    expect(same('The Primal Hunter: Last Ride', 'Last Ride', ['Primal Hunter'])).toBe('loose');
    expect(same('Primal Hunter - Last Ride', 'Last Ride', ['The Primal Hunter'])).toBe('loose');
  });

  it('never drops a bare number, and a series name alone names nothing', () => {
    expect(same('Primal Hunter 15', 'Primal Hunter 16', ['Primal Hunter'])).toBe('none');
    expect(same('Primal Hunter 15', '16', ['Primal Hunter'])).toBe('none');
    expect(same('Diary of a Wimpy Kid (Book 1)', 'Hard Luck', wimpy)).toBe('none');
    expect(same('Hard Luck', 'Old School', wimpy)).toBe('none');
    // A series that only starts with the letters "the" keeps them.
    expect(same('Theodora: Rise', 'Rise', ['Theodora'])).toBe('loose');
    expect(same('Odora: Rise', 'Rise', ['Theodora'])).toBe('none');
  });

  it('reads "Book" only as a word of its own, and a position only as the server does', () => {
    // "Notebook 8" carries no number, so its rest keeps the "8".
    expect(same('Diary of a Wimpy Kid: Notebook 8', 'Notebook', wimpy, '8')).toBe('none');
    // A position the server can't read is none: any Book number goes.
    expect(same(hl8, 'Hard Luck', wimpy, 'eight')).toBe('loose');
    expect(same(hl8, 'Hard Luck', wimpy, ' 8.0 ')).toBe('loose');
    expect(same(hl8, 'Hard Luck', wimpy, '8-8')).toBe('loose');
  });

  it('gives the server\'s prefixes: a leading "the" word before any white space', () => {
    expect(seriesTitlePrefixes(['The\u0085Expanse'])).toEqual(['theexpanse', 'expanse']);
    expect(seriesTitlePrefixes(['The\ufeffExpanse'])).toEqual(['thetheexpanse', 'theexpanse']);
    expect(seriesTitlePrefixes(['The Expanse'])).toEqual(['theexpanse', 'expanse']);
    expect(seriesTitlePrefixes(['Expanse'])).toEqual(['theexpanse', 'expanse']);
    expect(seriesTitlePrefixes(['The\tExpanse'])).toEqual(['theexpanse', 'expanse']);
    expect(seriesTitlePrefixes(['The\u00a0Expanse'])).toEqual(['theexpanse', 'expanse']);
    expect(seriesTitlePrefixes(['The'])).toEqual(['thethe', 'the']);
    expect(seriesTitlePrefixes(['The !!'])).toEqual(['the']);
  });
});

describe("a title's place in its series (server#679)", () => {
  // The server's TestTitlePosition (internal/meta/seriestitle_test.go), line for line:
  // title, series, position.
  const kid = 'Diary of a Wimpy Kid';
  it.each([
    // Set off by a separator, or after the series' name.
    ['Diary of a Wimpy Kid, Book 8', kid, 8],
    ['Diary of a Wimpy Kid Book 8', kid, 8],
    ['The Diary of a Wimpy Kid: Book #8.', kid, 8],
    ['Hard Luck (Book 8)', kid, 8],
    ['Hard Luck [Book 08]', kid, 8],
    ['Hard Luck - Book 8', kid, 8],
    ['Hard Luck \u2013 Book 8', kid, 8],
    ['Hard Luck,\u00a0Book\u00a08', kid, 8],
    ['Book 8', kid, 8],
    ['Diary of a Wimpy Kid: Hard Luck (Book 8)', kid, 8],
    ['Hard Luck - Diary of a Wimpy Kid, Book 8', kid, 8],
    ['The Meltdown: Diary of a Wimpy Kid Book 13', kid, 13],
    ['Azarinth Healer: A LitRPG Adventure (Book 5)', 'Azarinth Healer', 5],
    // Before the series name that ends the title.
    ['Hard Luck (Book 8) - Diary of a Wimpy Kid', kid, 8],
    ['Hard Luck, Book 8 - The Diary of a Wimpy Kid', kid, 8],
    ['Hard Luck (Book 8) [Diary of a Wimpy Kid]', kid, 8],
    ['Hard Luck (Book 8) - Extras', kid, 0],
    ['The Jungle Book 2 - Disney Classics', 'Disney Classics', 0],
    // Spelled out, one to twenty.
    ['Diary of a Wimpy Kid, Book One', kid, 1],
    ['Diary of a Wimpy Kid: BOOK SIXTEEN', kid, 16],
    ['Hard Luck (Book Twenty)', kid, 20],
    ['Hard Luck (Book Twenty-One)', kid, 0],
    ['Hard Luck (Book Twenty One)', kid, 0],
    ['Hard Luck (Bookone)', kid, 0],
    ['Hard Luck (Book Eighth)', kid, 0],
    ['Hard Luck (Book VIII)', kid, 0],
    // A title that only holds the words.
    ['The Jungle Book 2', 'Disney Classics', 0],
    ['The Jungle Book 2', 'The Jungle Book', 0],
    ['The Jungle Book, Book 2', 'The Jungle Book', 2],
    ['Sketchbook 2', 'Sketches', 0],
    ['E-Book 2', 'Sketches', 0],
    ['Read This Book One', 'Sketches', 0],
    ['Book One of the Fallen', 'Sketches', 0],
    ['Never Read Book 2 First', 'Sketches', 0],
    ['Hard Luck, Book 8: The Return', kid, 0],
    // Several volumes, parts of one, or no whole number.
    ['Diary of a Wimpy Kid, Books 1-3', kid, 0],
    ['Diary of a Wimpy Kid, Book 1-3', kid, 0],
    ['Diary of a Wimpy Kid, Book 1 & 2', kid, 0],
    ['Diary of a Wimpy Kid, Book One and Two', kid, 0],
    ['Diary of a Wimpy Kid, Book 1, Book 2', kid, 0],
    ['Diary of a Wimpy Kid, Books One & Two, Book 3', kid, 0],
    ['Diary of a Wimpy Kid Omnibus, Book 2', kid, 0],
    ['Diary of a Wimpy Kid Boxed Set, Book 2', kid, 0],
    ['Diary of a Wimpy Kid, Volume 2, Book 1', kid, 0],
    ['Books 1-3 - Diary of a Wimpy Kid', kid, 0],
    ['Book 1 & 2 - Diary of a Wimpy Kid', kid, 0],
    ['Diary of a Wimpy Kid, Book 2.5', kid, 0],
    ['Diary of a Wimpy Kid, Book .5', kid, 0],
    ['Hard Luck (Book 2.5) - Diary of a Wimpy Kid', kid, 0],
    ['Diary of a Wimpy Kid, Book 0', kid, 0],
    ['Diary of a Wimpy Kid, Book 1984', kid, 0],
    // The number may be another series'.
    ['The Way of Kings (The Stormlight Archive, Book 1)', 'Cosmere', 0],
    ['The Way of Kings: The Stormlight Archive, Book 1', 'Cosmere', 0],
    ['The Way of Kings (The Stormlight Archive, Book 1)', 'The Stormlight Archive', 1],
    // Decomposed accents (NFD, as macOS folder names).
    ['Cafe\u0301book 2', 'Café', 0],
    ['Cafe\u0301 Book 2', 'Café', 2],
    ['Café, Book 2', 'Cafe\u0301', 2],
    ['Le Cafe\u0301 (Book 2) - Se\u0301rie', 'Série', 2],
    ['Wingspan Book 2', 'Wing', 0],
    ['', kid, 0],
  ])('%j in %j is at %i', (title, series, want) => {
    expect(seriesTitlePosition(title, series)).toBe(want);
  });

  it("is a book's place only without a number of its own, in one series", () => {
    const at = (index: number, extra: Partial<Book> = {}) =>
      bookPlace(book('Saga, Book 5', index, { series: 'Saga', ...extra }));
    expect(at(0)).toEqual({ start: 5 });
    expect(at(2.5)).toEqual({ start: 2.5 });
    expect(at(1, { series_index_end: 3 })).toEqual({ start: 1, end: 3 });
    const several = {
      series_list: [
        { name: 'Saga', position: 0 },
        { name: 'Another', position: 0 },
      ],
    };
    expect(at(0, several)).toEqual({ start: 0 });
    expect(at(2, several)).toEqual({ start: 2 });
  });

  it('orders, numbers and fills the local shelf', () => {
    const saga = (title: string, index = 0) => book(title, index, { series: 'Saga' });
    const entries = localEntries(
      [saga('Epilogue'), saga('Saga, Book Four'), saga('Dawn', 1), saga('Saga, Book 9', 2)],
      src,
    );
    expect(entries.map((e) => [e.kind, e.position, e.title])).toEqual([
      ['owned', '1', 'Dawn'],
      ['owned', '2', 'Saga, Book 9'],
      ['ghost', '3', undefined],
      ['owned', '4', 'Saga, Book Four'],
      ['owned', '', 'Epilogue'],
    ]);
    // Another server's copy fills the gap its title states.
    const maya = { ...saga('Saga, Book 3'), connectionId: 'maya', connectionName: "Maya's Shelf" };
    expect(
      localEntries([saga('Saga, Book Four'), saga('Dawn', 1), saga('Dusk', 2)], {
        ...src,
        elsewhere: [maya],
      }).map((e) => [e.kind, e.position]),
    ).toEqual([
      ['owned', '1'],
      ['owned', '2'],
      ['elsewhere', '3'],
      ['owned', '4'],
    ]);
  });
});

describe('railEntries', () => {
  const lw = book('Leviathan Wakes', 1);
  const cw = book("Caliban's War", 2);
  const ng = book('Nemesis Games', 5, { rel_path: 'Corey/Expanse/05 - Nemesis' });
  const loose = book('Untagged Novella', 2.5);
  const series: BookMetaSeries = {
    id: 'the-expanse',
    name: 'The Expanse',
    position: '2',
    works: [
      work('lw', 'Leviathan Wakes', '1', lw),
      work('cw', "Caliban's War", '2', cw),
      work('ag', "Abaddon's Gate", '3'),
      work('cb', 'Cibola Burn', '4'),
      work('ng', 'Nemesis Games', '5'),
    ],
  };
  const view = seriesViews(series)[0];
  const maya: ElsewhereBook = {
    ...book("Abaddon's Gate", 3),
    connectionId: 'maya',
    connectionName: "Maya's Shelf",
  };

  it('places owned books, copies elsewhere and ghosts, in rail order', () => {
    const entries = railEntries(view, [lw, cw, ng, loose], { ...src, elsewhere: [maya] });
    expect(entries.map((e) => [e.kind, e.position, e.title])).toEqual([
      ['owned', '1', 'Leviathan Wakes'],
      ['owned', '2', "Caliban's War"],
      ['owned', '2.5', 'Untagged Novella'],
      ['elsewhere', '3', "Abaddon's Gate"],
      ['ghost', '4', 'Cibola Burn'],
      // Matched by title: the rail didn't place it.
      ['owned', '5', 'Nemesis Games'],
    ]);
    expect(entries[4]).toMatchObject({ webUrl: 'https://meta/cb', workId: 'cb' });
    expect(entries[0].key).toBe('w:lw');
  });

  it('ignores a same-titled book by another author on another server', () => {
    const other = { ...maya, author: 'Somebody Else' };
    const entries = railEntries(view, [lw, cw], { ...src, elsewhere: [other] });
    expect(entries[2]).toMatchObject({ kind: 'ghost', title: "Abaddon's Gate" });
  });

  it('dates a ghost by its first release: "Out" while ahead, its year once out', () => {
    const now = new Date('2026-10-30T12:00:00Z');
    const dated = {
      ...view,
      works: [
        work('lw', 'Leviathan Wakes', '1', lw),
        { ...work('ag', "Abaddon's Gate", '2'), release_date: '2026-11-12' },
        { ...work('cb', 'Cibola Burn', '3'), release_date: '2014-06' },
        { ...work('ng', 'Nemesis Games', '4'), release_date: '2026' },
        work('bb', 'Babylon', '5'),
      ],
    };
    const entries = railEntries(dated, [lw], { ...src, now });
    expect(entries.map((e) => [e.kind, e.outDate, e.year])).toEqual([
      ['owned', undefined, undefined],
      ['ghost', '2026-11-12', undefined],
      ['ghost', undefined, '2014'],
      // A bare year is out once that year has come.
      ['ghost', undefined, '2026'],
      ['ghost', undefined, undefined],
    ]);
    // The same ghost, read once its day has come, is out.
    const onTheDay = railEntries(dated, [lw], { ...src, now: new Date('2026-11-12T00:00:00Z') });
    expect([onTheDay[1].outDate, onTheDay[1].year]).toEqual([undefined, '2026']);
  });

  it('keeps a placed book from another library without its row', () => {
    const elsewhereLib = {
      ...view,
      works: [work('x', 'Kids One', '1', book('Kids One', 1, { library_id: 2 }))],
    };
    const [e] = railEntries(elsewhereLib, [], src);
    expect(e).toMatchObject({ kind: 'owned', title: 'Kids One' });
    expect(e.copy).toMatchObject({ libraryId: 2, book: undefined });
  });

  it('reads progress, the current book and stats', () => {
    setProgress(lw, { finished: true, position: 36_000 });
    setProgress(cw, { position: 14_400, updated_at: '2026-10-05T00:00:00Z' });
    setProgress(maya, { position: 3600 }, 'maya');
    const entries = railEntries(view, [lw, cw], { ...src, elsewhere: [maya] });
    expect(entries[1]).toMatchObject({ started: true, finished: false, fraction: 0.4 });
    expect(currentEntry(entries)?.title).toBe("Caliban's War");
    expect(defaultSelection(entries)?.title).toBe("Caliban's War");
    const stats = seriesStats(entries);
    expect(stats).toMatchObject({ entries: 5, owned: 2, elsewhere: 1, missing: 2, finished: 1 });
    expect(stats.aheadSeconds).toBeCloseTo(36_000 * 0.6 + 36_000 * 0.9);
    expect(trackSegments(entries).map((s) => s.state)).toEqual([
      'finished',
      'partial',
      'partial',
      'missing',
      'missing',
    ]);
  });
});

describe('other recordings of a work (server#241)', () => {
  // Two recordings of Leviathan Wakes: the server's pick (Mays) and a full cast one.
  const lw = book('Leviathan Wakes', 1, { work_id: 'lw' });
  const lwCast = book('Leviathan Wakes', 1, {
    rel_path: 'Corey/Expanse/Leviathan Wakes (full cast)',
    narrator: 'A Full Cast',
    duration: 40_000,
    work_id: 'lw',
  });
  const cw = book("Caliban's War", 2, { work_id: 'cw' });
  // A third, in another library: only the server's `local_others` names it.
  const lwKids = book('Leviathan Wakes', 1, {
    library_id: 2,
    rel_path: 'Kids/Leviathan Wakes',
    narrator: 'Someone Else',
    work_id: 'lw',
  });
  const ref = (b: Book) => ({ library_id: b.library_id, path: b.rel_path });
  const view = seriesViews({
    id: 'the-expanse',
    name: 'The Expanse',
    position: '1',
    works: [
      { ...work('lw', 'Leviathan Wakes', '1', lw), local_others: [ref(lwCast), ref(lwKids)] },
      work('cw', "Caliban's War", '2', cw),
    ],
  })[0];

  it("stands one spine per work on a rail, the server's pick shown until one is started", () => {
    const entries = railEntries(view, [lw, lwCast, cw], { ...src, extraBooks: [lwKids] });
    expect(entries.map((e) => [e.key, e.position, e.title])).toEqual([
      ['w:lw', '1', 'Leviathan Wakes'],
      ['w:cw', '2', "Caliban's War"],
    ]);
    const [first, second] = entries;
    expect(first.copy?.path).toBe(lw.rel_path);
    expect(first.recordings?.map((r) => [r.copy.path, r.copy.book?.narrator])).toEqual([
      [lw.rel_path, 'Jefferson Mays'],
      [lwCast.rel_path, 'A Full Cast'],
      [lwKids.rel_path, 'Someone Else'],
    ]);
    // One recording: no picker.
    expect(second.recordings).toBeUndefined();
    expect(seriesStats(entries)).toMatchObject({ entries: 2, owned: 2 });
  });

  it('counts in progress and finished per work, a work held twice as one (fe#313)', () => {
    setProgress(lwCast, { position: 10_000, duration: 40_000 });
    setProgress(cw, { position: 36_000, finished: true });
    const entries = localEntries([lw, lwCast, cw], src);
    expect(entries).toHaveLength(2);
    expect(seriesStats(entries)).toMatchObject({
      entries: 2,
      owned: 2,
      missing: 0,
      inProgress: 1,
      finished: 1,
    });
  });

  it("shows the recording the listener is on, and keeps each one's own progress", () => {
    setProgress(lwCast, { position: 10_000, duration: 40_000 });
    const [e] = railEntries(view, [lw, lwCast, cw], { ...src, extraBooks: [lwKids] });
    expect(e.copy?.path).toBe(lwCast.rel_path);
    expect(e).toMatchObject({ narrator: 'A Full Cast', seconds: 40_000, started: true });
    expect(e.fraction).toBeCloseTo(0.25);
    expect(e.recordings?.map((r) => [r.started, r.fraction])).toEqual([
      [false, 0],
      [true, 0.25],
      [false, 0],
    ]);
  });

  it('prefers the one in progress over a finished one, and the latest of several', () => {
    const recs = [lw, lwCast, lwKids];
    setProgress(lw, { finished: true, position: 36_000, updated_at: '2026-10-09T00:00:00Z' });
    expect(railEntries(view, recs, src)[0].copy?.path).toBe(lw.rel_path);
    setProgress(lwKids, { position: 100, updated_at: '2026-10-02T00:00:00Z' });
    setProgress(lwCast, { position: 100, updated_at: '2026-10-03T00:00:00Z' });
    expect(railEntries(view, recs, src)[0].copy?.path).toBe(lwCast.rel_path);
  });

  it("groups the series' own books of one work the server did not place", () => {
    // An older answer without `local_others`, or a recording outside the rail's placement.
    const plain = seriesViews({
      ...view,
      id: 'x',
      position: '1',
      works: [work('cw', "Caliban's War", '2', cw)],
    })[0];
    const entries = railEntries(plain, [lw, lwCast, cw], src);
    expect(entries.map((e) => [e.key, e.position, e.recordings?.length])).toEqual([
      ['r:lw', '1', 2],
      ['w:cw', '2', undefined],
    ]);
  });

  it('places a book by its work id when the server did not', () => {
    const renamed = { ...lw, title: 'Leviathan Wakes (Unabridged)' };
    const unplaced = seriesViews({
      ...view,
      id: 'y',
      position: '1',
      works: [work('lw', 'Leviathan Wakes', '1')],
    })[0];
    const [e] = railEntries(unplaced, [renamed], src);
    expect(e).toMatchObject({ kind: 'owned', key: 'w:lw', title: 'Leviathan Wakes (Unabridged)' });
  });

  it("never places a book by title on a work when it is another of the rail's works", () => {
    // Two works share a title (the novel and its adaptation); only the adaptation is owned.
    const adaptation = book('Leviathan Wakes', 1, { work_id: 'lw-cast' });
    const both = seriesViews({
      ...view,
      id: 'z',
      position: '1',
      works: [
        work('lw', 'Leviathan Wakes', '1'),
        work('lw-cast', 'Leviathan Wakes', '1.5'),
        work('cw', "Caliban's War", '2'),
      ],
    })[0];
    expect(railEntries(both, [adaptation], src).map((e) => [e.key, e.kind])).toEqual([
      ['w:lw', 'ghost'],
      ['w:lw-cast', 'owned'],
      ['w:cw', 'ghost'],
    ]);
  });

  it('places an unmatched, unnumbered book by its title inside the series name (server#665)', () => {
    const wimpy = (title: string, extra: Partial<Book> = {}) =>
      book(title, 0, {
        series: 'Diary of a Wimpy Kid',
        author: 'Jeff Kinney',
        rel_path: `Kinney/${title}`,
        ...extra,
      });
    const hardLuck = wimpy('Diary of a Wimpy Kid: Hard Luck (Book 8)');
    const meltdown = wimpy('Diary of a Wimpy Kid - The Meltdown, Book 13');
    const rail = seriesViews({
      id: 'wimpy',
      name: 'Diary of a Wimpy Kid',
      position: '8',
      works: [
        { ...work('dk7', 'The Third Wheel', '7'), authors: [] },
        { ...work('dk8', 'Hard Luck', '8'), authors: [] },
        { ...work('dk13', 'The Meltdown', '13'), authors: [] },
        { ...work('dk21', 'Diper Överlöde', '21'), authors: [] },
      ],
    })[0];
    const entries = railEntries(rail, [hardLuck, meltdown], src);
    expect(entries.map((e) => [e.key, e.kind])).toEqual([
      ['w:dk7', 'ghost'],
      ['w:dk8', 'owned'],
      ['w:dk13', 'owned'],
      ['w:dk21', 'ghost'],
    ]);
    expect(seriesStats(entries).missing).toBe(2);

    // The series name after the title (edge QA): the same works, nothing left apart.
    const after = railEntries(
      rail,
      [
        wimpy('Hard Luck - Diary of a Wimpy Kid, Book 8'),
        wimpy('The Meltdown: Diary of a Wimpy Kid Book 13'),
      ],
      src,
    );
    expect(after.map((e) => [e.key, e.kind])).toEqual([
      ['w:dk7', 'ghost'],
      ['w:dk8', 'owned'],
      ['w:dk13', 'owned'],
      ['w:dk21', 'ghost'],
    ]);
  });

  it('places "X (Book 5)" at 5 or an unnumbered "X", never at "X" 1, an exact title first (server#665)', () => {
    const title = 'Azarinth Healer: A LitRPG Adventure (Book 5)';
    const ah5 = book(title, 0, { series: 'Azarinth Healer', rel_path: 'Rhaegar/AH5' });
    const rail = (...works: BookMetaSeriesWork[]) =>
      seriesViews({ id: 'ah', name: 'Azarinth Healer', position: '1', works })[0];
    const ah = (id: string, t: string, position: string) => ({
      ...work(id, `Azarinth Healer: ${t}`, position),
      authors: [],
    });
    const placed = (r: ReturnType<typeof rail>, elsewhere?: ElsewhereBook[]) =>
      railEntries(r, elsewhere ? [] : [ah5], { ...src, elsewhere }).map((e) => [e.key, e.kind]);
    // The member at 1 of the same title is book 1: the book stays apart, unnumbered, last.
    const numbered = rail(
      ah('ah1', 'A LitRPG Adventure', '1'),
      ah('ah2', 'Book Two', '2'),
      ah('ah5', 'Book Five', '5'),
    );
    expect(placed(numbered)).toEqual([
      ['w:ah1', 'ghost'],
      ['w:ah2', 'ghost'],
      ['w:ah5', 'ghost'],
      [`b:${contentKey(CID, ah5.library_id, ah5.rel_path)}`, 'owned'],
    ]);
    // An exact title beats an earlier, unnumbered member it names loosely.
    const exact = rail(ah('ahx', 'A LitRPG Adventure', ''), ah('ah4', 'Book Four', '4'), {
      ...work('ah5', title, '5'),
      authors: [],
    });
    expect(placed(exact)).toEqual([
      ['w:ahx', 'ghost'],
      ['w:ah4', 'ghost'],
      ['w:ah5', 'owned'],
    ]);
    // With no exact title, the unnumbered member takes it loosely.
    const unnumbered = rail(ah('ahx', 'A LitRPG Adventure', ''), ah('ah4', 'Book Four', '4'));
    expect(placed(unnumbered)).toEqual([
      ['w:ahx', 'owned'],
      ['w:ah4', 'ghost'],
    ]);
    // A copy on another server by the same rule.
    const maya: ElsewhereBook = { ...ah5, connectionId: 'maya', connectionName: "Maya's Shelf" };
    expect(placed(numbered, [maya]).map(([, kind]) => kind)).toEqual(['ghost', 'ghost', 'ghost']);
    expect(placed(exact, [maya]).map(([, kind]) => kind)).toEqual(['ghost', 'ghost', 'elsewhere']);
  });

  it('never moves a book on to a later work its title names when its own is held (server#665)', () => {
    // "Hard Luck" unnumbered (held by the server's placement) and "Hard Luck" at 8 (an
    // adaptation): the book names the first, as Upcoming holds it, so it stays apart.
    const held = book('Hard Luck', 0, { series: 'Diary of a Wimpy Kid', rel_path: 'Kinney/HL' });
    const again = book('Diary of a Wimpy Kid: Hard Luck', 0, {
      series: 'Diary of a Wimpy Kid',
      rel_path: 'Kinney/HL again',
    });
    const rail = seriesViews({
      id: 'wk',
      name: 'Diary of a Wimpy Kid',
      position: '8',
      works: [
        { ...work('hl', 'Hard Luck', '', held), authors: [] },
        { ...work('hl8', 'Hard Luck', '8'), authors: [] },
      ],
    })[0];
    expect(railEntries(rail, [held, again], src).map((e) => [e.key, e.kind])).toEqual([
      ['w:hl', 'owned'],
      ['w:hl8', 'ghost'],
      [`b:${contentKey(CID, again.library_id, again.rel_path)}`, 'owned'],
    ]);
    // One that states its number is the work there (server#679), as Upcoming holds it.
    const hl8 = { ...again, title: 'Diary of a Wimpy Kid: Hard Luck (Book 8)' };
    expect(railEntries(rail, [held, hl8], src).map((e) => [e.key, e.kind])).toEqual([
      ['w:hl', 'owned'],
      ['w:hl8', 'owned'],
    ]);
  });

  it('places by title only a book with no known work, and never off its own number (fe#621)', () => {
    const wimpy = (title: string, index: number, extra: Partial<Book> = {}) =>
      book(title, index, { series: 'Wimpy Kid', rel_path: `Kinney/${title}`, ...extra });
    const rail = seriesViews({
      id: 'wk',
      name: 'Diary of a Wimpy Kid',
      position: '8',
      works: [
        { ...work('dk3', 'The Last Straw', '3'), authors: [] },
        { ...work('dk8', 'Hard Luck', '8'), authors: [] },
        { ...work('box', 'Hard Luck and More', '8-10'), authors: [] },
        { ...work('extra', 'Do-It-Yourself Book', ''), authors: [] },
      ],
    })[0];
    const shown = (b: Book) =>
      railEntries(rail, [b], src)
        .filter((e) => e.kind === 'owned')
        .map((e) => [e.key, e.position]);
    const apart = (b: Book) => `b:${contentKey(CID, b.library_id, b.rel_path)}`;
    const title = 'Hard Luck, Diary of a Wimpy Kid';
    expect(shown(wimpy(title, 0))).toEqual([['w:dk8', '8']]);
    expect(shown(wimpy(title, 8))).toEqual([['w:dk8', '8']]);
    // Numbered 3 (wrongly): the server's Upcoming holds 3 by it, never 8 by its title.
    const three = wimpy(title, 3);
    expect(shown(three)).toEqual([[apart(three), '3']]);
    // A work the rail doesn't list is what the book is.
    const known = wimpy(title, 0, { work_id: 'another' });
    expect(shown(known)).toEqual([[apart(known), '']]);
    // A range only at that range, an unnumbered work only for an unnumbered book.
    const omnibus = wimpy('Hard Luck and More', 8, { series_index_end: 10 });
    expect(shown(omnibus)).toEqual([['w:box', '8-10']]);
    const single = wimpy('Hard Luck and More', 8);
    expect(shown(single)).toEqual([[apart(single), '8']]);
    expect(shown(wimpy('Do-It-Yourself Book', 0))).toEqual([['w:extra', '']]);
    const numbered = wimpy('Do-It-Yourself Book', 12);
    expect(shown(numbered)).toEqual([[apart(numbered), '12']]);
  });

  it('reads a title against the main order first, whichever order is shown (fe#621)', () => {
    const hl = book('Hard Luck', 0, { series: 'Wimpy', rel_path: 'Kinney/HL' });
    const a = { ...work('a', 'Wimpy: Hard Luck', '1'), authors: [] };
    const b = { ...work('b', 'Hard Luck, Wimpy', '2'), authors: [] };
    const views = seriesViews({
      id: 'main',
      name: 'Wimpy',
      position: '1',
      works: [a, b],
      orderings: [
        {
          id: 'story',
          name: 'Wimpy (story order)',
          ordering_of: 'main',
          works: [
            { ...b, position: '1' },
            { ...a, position: '2' },
          ],
        },
      ],
    });
    const owned = (i: number) =>
      railEntries(views[i], [hl], { ...src, mainWorks: [a, b] })
        .filter((e) => e.kind === 'owned')
        .map((e) => e.key);
    expect(owned(0)).toEqual(['w:a']);
    expect(owned(1)).toEqual(['w:a']);
  });

  it('never places a book by a stripped title on another number, or on another work', () => {
    const hunter = (title: string, extra: Partial<Book> = {}) =>
      book(title, 0, { series: 'Primal Hunter', rel_path: `Zogarth/${title}`, ...extra });
    const rail = seriesViews({
      id: 'ph',
      name: 'The Primal Hunter',
      position: '16',
      works: [
        { ...work('ph16', 'The Primal Hunter 16', '16'), authors: [] },
        { ...work('ph17', 'Last Ride', '17'), authors: [] },
      ],
    })[0];
    // Book 15 is not book 16: a bare number is never dropped.
    expect(railEntries(rail, [hunter('Primal Hunter 15')], src).map((e) => e.kind)).toEqual([
      'ghost',
      'ghost',
      'owned',
    ]);
    // A title naming Last Ride, but the book is known to be the rail's other work.
    const known = hunter('The Primal Hunter: Last Ride', { work_id: 'ph16' });
    const entries = railEntries(rail, [known], src);
    expect(entries.map((e) => [e.key, e.kind])).toEqual([
      ['w:ph16', 'owned'],
      ['w:ph17', 'ghost'],
    ]);
  });

  it("keeps a book where the server placed it, never also on its work id's entry", () => {
    // Console-matched to Leviathan Wakes (its work id), placed by the server at Caliban's
    // War (its ASIN's work): that entry's alone, whether placed as `local` or an other.
    const matched = book("Caliban's War", 2, {
      rel_path: "Corey/Expanse/Caliban's War (matched)",
      work_id: 'lw',
    });
    const asLocal = seriesViews({
      ...view,
      id: 'p',
      works: [work('lw', 'Leviathan Wakes', '1', lw), work('cw', "Caliban's War", '2', matched)],
    })[0];
    const asOther = seriesViews({
      ...view,
      id: 'q',
      works: [
        work('lw', 'Leviathan Wakes', '1', lw),
        { ...work('cw', "Caliban's War", '2', cw), local_others: [ref(matched)] },
      ],
    })[0];
    // And with no `local` on the earlier work: its work id match skips a placed book too.
    const unplaced = seriesViews({
      ...view,
      id: 'r',
      works: [work('lw', 'Leviathan Wakes', '1'), work('cw', "Caliban's War", '2', matched)],
    })[0];
    const paths = (es: SeriesEntry[]) =>
      es.map((e) => [e.key, (e.recordings?.map((r) => r.copy) ?? [e.copy]).map((c) => c?.path)]);
    expect(paths(railEntries(asLocal, [lw, matched], src))).toEqual([
      ['w:lw', [lw.rel_path]],
      ['w:cw', [matched.rel_path]],
    ]);
    expect(paths(railEntries(asOther, [lw, cw, matched], src))).toEqual([
      ['w:lw', [lw.rel_path]],
      ['w:cw', [cw.rel_path, matched.rel_path]],
    ]);
    expect(paths(railEntries(unplaced, [matched], src))).toEqual([
      ['w:lw', [undefined]],
      ['w:cw', [matched.rel_path]],
    ]);
    // Nor does the title fallback: a book titled like the earlier work, with no work id,
    // placed by the server at the later one.
    const titled = book('Leviathan Wakes', 2, { rel_path: 'Corey/Expanse/LW (placed at 2)' });
    const byTitle = seriesViews({
      ...view,
      id: 's',
      works: [work('lw', 'Leviathan Wakes', '1'), work('cw', "Caliban's War", '2', titled)],
    })[0];
    expect(paths(railEntries(byTitle, [titled], src))).toEqual([
      ['w:lw', [undefined]],
      ['w:cw', [titled.rel_path]],
    ]);
  });

  it("is one entry per work on a local shelf (the Library's cards), started one shown", () => {
    setProgress(lwCast, { position: 5000 });
    const entries = localEntries([cw, lwCast, lw], src);
    expect(entries.map((e) => [e.key, e.position, e.copy?.path])).toEqual([
      ['r:lw', '1', lwCast.rel_path],
      [`b:${contentKey(CID, 1, cw.rel_path)}`, '2', cw.rel_path],
    ]);
    expect(entries[0].recordings).toHaveLength(2);
    expect(entries.filter((e) => e.started)).toHaveLength(1);
  });

  it("is exactly today's shelf when the server sends no work ids", () => {
    const old = [lw, lwCast, cw].map(({ work_id: _, ...b }) => b);
    const entries = localEntries(old, src);
    expect(entries).toHaveLength(3);
    expect(entries.every((e) => e.recordings === undefined && e.key.startsWith('b:'))).toBe(true);
    const plainView = seriesViews({
      ...view,
      works: [work('lw', 'Leviathan Wakes', '1', lw), work('cw', "Caliban's War", '2', cw)],
    })[0];
    expect(railEntries(plainView, old, src).map((e) => [e.key, e.recordings])).toEqual([
      ['w:lw', undefined],
      // Its own spine, at its own number, as before.
      [`b:${contentKey(CID, 1, lwCast.rel_path)}`, undefined],
      ['w:cw', undefined],
    ]);
  });
});

describe('defaultSelection', () => {
  it('falls back to the first unfinished owned book, then the first entry', () => {
    const a = book('A', 1);
    const b = book('B', 2);
    setProgress(a, { finished: true, position: 36_000 });
    expect(defaultSelection(localEntries([a, b], src))?.title).toBe('B');
    setProgress(b, { finished: true, position: 36_000 });
    expect(defaultSelection(localEntries([a, b], src))?.title).toBe('A');
    expect(defaultSelection([])).toBeUndefined();
  });
});

describe('pickRail', () => {
  const lw = book('Leviathan Wakes', 1);
  const main: BookMetaSeries = {
    id: 'hp',
    name: 'Harry Potter',
    position: '1',
    works: [work('ps', 'Stone', '1')],
  };
  const fry: BookMetaSeries = {
    id: 'hp-fry',
    name: 'Harry Potter (Narrated by Stephen Fry)',
    position: '1',
    works: [work('ps', 'Stone', '1', lw), work('x', 'X', '2')],
  };
  const keys = new Set([contentKey(CID, lw.library_id, lw.rel_path)]);

  it('prefers the rail holding the linked work, then the name, then placement', () => {
    const opts = { connectionId: CID, ownedKeys: keys };
    expect(pickRail([main, fry], { ...opts, workId: 'x' })).toBe(fry);
    expect(pickRail([fry, main], { ...opts, name: 'harry potter' })).toBe(main);
    expect(pickRail([main, fry], { ...opts, name: 'Something else' })).toBe(fry);
    expect(pickRail([main], { ...opts, ownedKeys: new Set() })).toBeUndefined();
    expect(pickRail(undefined, opts)).toBeUndefined();
  });

  it("counts a work whose pick is elsewhere when the series' own book is another recording", () => {
    // server#241: the pick is the recording in another library, this one rides beside it.
    const elsewhere = { library_id: 2, path: 'Kids/Stone' };
    const others: BookMetaSeries = {
      ...fry,
      works: [
        {
          ...work('ps', 'Stone', '1'),
          local: elsewhere,
          local_others: [{ library_id: lw.library_id, path: lw.rel_path }],
        },
      ],
    };
    expect(pickRail([main, others], { connectionId: CID, ownedKeys: keys })).toBe(others);
  });
});

describe('metadataAnchor', () => {
  it('asks about the tagged book the listener is on, else the first tagged one', () => {
    const a = book('A', 1);
    const b = book('B', 2, { asin: 'B00' });
    const c = book('C', 3, { isbn: '978' });
    expect(metadataAnchor([c, a, b], CID, progressOf)).toBe(b);
    setProgress(c, { position: 10 });
    expect(metadataAnchor([c, a, b], CID, progressOf)).toBe(c);
    expect(metadataAnchor([a], CID, progressOf)).toBeUndefined();
  });
});

describe('looseKey', () => {
  it('ignores case, accents and punctuation', () => {
    expect(looseKey("Caliban's War")).toBe(looseKey('CALIBANS  WAR'));
    expect(looseKey('J.K. Rowling')).toBe(looseKey('J. K. Rowling'));
    expect(looseKey('Émile')).toBe('emile');
  });

  // The server's match.SeriesKey cases (pkg/match/serieskey_test.go): Upcoming and the
  // series page hold the same books only while the keys agree.
  it("is the server's SeriesKey", () => {
    expect(looseKey('  the expanse! ')).toBe('theexpanse');
    expect(looseKey('Thé Éxpanse')).toBe('theexpanse');
    expect(looseKey('Mistborn: Era 2')).toBe('mistbornera2');
    expect(looseKey('Ⅻ Kingdoms')).toBe('xiikingdoms');
    expect(looseKey('Война и мир')).toBe('воинаимир');
    expect(looseKey('ﬁre')).toBe('fire');
    expect(looseKey('第〇巻')).toBe('第〇巻');
    expect(looseKey('--')).toBe('');
    // Each letter lowercased alone, as Go's strings.ToLower: no final sigma.
    expect(looseKey('ΟΔΥΣΣΕΙΑΣ')).toBe('οδυσσειασ');
  });
});

describe('a range (an omnibus of books 1-3)', () => {
  const omnibus = book('The First Trilogy', 1, { series_index_end: 3 });

  it('fills every whole number in it, so no gap is drawn for them', () => {
    expect(localGaps([{ start: 1, end: 3 }, 5])).toEqual([4]);
    expect(localGaps([{ start: 1, end: 3 }, 4])).toEqual([]);
    expect(localGaps([{ start: 2, end: 4 }])).toEqual([1]);
    expect(localGaps([{ start: 1.5, end: 3 }, 5])).toEqual([1, 4]);
  });

  it('is one entry, at its start, numbered "1-3"', () => {
    const entries = localEntries([book('Six', 6), omnibus, book('Four', 4)], src);
    expect(entries.map((e) => [e.kind, e.position, e.title])).toEqual([
      ['owned', '1-3', 'The First Trilogy'],
      ['owned', '4', 'Four'],
      ['ghost', '5', undefined],
      ['owned', '6', 'Six'],
    ]);
  });

  it('fills every gap it covers once, from another server', () => {
    const maya: ElsewhereBook = {
      ...book('The Second Trilogy', 4, { series_index_end: 6 }),
      connectionId: 'maya',
      connectionName: "Maya's Shelf",
    };
    const entries = localEntries([omnibus, book('Eight', 8)], { ...src, elsewhere: [maya] });
    expect(entries.map((e) => [e.kind, e.position])).toEqual([
      ['owned', '1-3'],
      ['elsewhere', '4-6'],
      ['ghost', '7'],
      ['owned', '8'],
    ]);
  });

  it('carries its range into each series it is in, and only there', () => {
    const both = book('Tales', 2, {
      series: 'Anthologies',
      series_list: [
        { name: 'Anthologies', position: 2 },
        { name: 'The Expanse', position: 1, position_end: 3 },
      ],
    });
    expect(inSeries(both, 'The Expanse')).toMatchObject({ series_index: 1, series_index_end: 3 });
    expect(inSeries(both, 'Anthologies')?.series_index_end).toBeUndefined();
    const main = book('Main', 1, { series_index_end: 3 });
    expect(seriesOf(main)).toEqual([{ name: 'The Expanse', position: 1, position_end: 3 }]);
    expect(inSeries(main, 'The Expanse')).toBe(main);
  });

  describe('on a rail', () => {
    const view = seriesViews({
      id: 'the-expanse',
      name: 'The Expanse',
      position: '1',
      works: [
        work('w1', 'Leviathan Wakes', '1'),
        work('w2', "Caliban's War", '2'),
        work('w3', "Abaddon's Gate", '3'),
        work('w4', 'Cibola Burn', '4'),
      ],
    })[0];

    it('holds the ghosts in its range: an owned omnibus the rail does not list', () => {
      const entries = railEntries(view, [omnibus], src);
      expect(entries.map((e) => [e.kind, e.position, e.title])).toEqual([
        ['owned', '1-3', 'The First Trilogy'],
        ['ghost', '4', 'Cibola Burn'],
      ]);
      expect(seriesStats(entries)).toMatchObject({ entries: 2, owned: 1, missing: 1 });
    });

    it('shows an omnibus the server placed at the entry it starts at by its range', () => {
      const placed = {
        ...view,
        works: [work('w1', 'Leviathan Wakes', '1', omnibus), ...view.works.slice(1)],
      };
      const entries = railEntries(placed, [omnibus], src);
      expect(entries.map((e) => [e.kind, e.position, e.title])).toEqual([
        ['owned', '1-3', 'The First Trilogy'],
        ['ghost', '4', 'Cibola Burn'],
      ]);
    });

    it('lists an omnibus the server placed at its range and at its start once', () => {
      const placed = {
        ...view,
        // As the server places it: on its start ("1") and on its range.
        works: [
          work('w1', 'Leviathan Wakes', '1', omnibus),
          ...view.works.slice(1, 3),
          work('o', 'The First Trilogy', '1-3', omnibus),
          view.works[3],
        ],
      };
      const entries = railEntries(placed, [omnibus], src);
      expect(entries.map((e) => [e.kind, e.position, e.key])).toEqual([
        ['owned', '1-3', 'w:o'],
        ['ghost', '4', 'w:w4'],
      ]);
      expect(seriesStats(entries)).toMatchObject({ owned: 1, missing: 1 });
    });

    it('holds them from a rail entry whose position is a range', () => {
      const placed = book('Omnibus', 1, { rel_path: 'Corey/Expanse/Omnibus' });
      const withOmnibus = {
        ...view,
        works: [work('o', 'Omnibus', '1 - 3', placed), ...view.works],
      };
      const entries = railEntries(withOmnibus, [placed], src);
      expect(entries.map((e) => [e.kind, e.position])).toEqual([
        ['owned', '1-3'],
        ['ghost', '4'],
      ]);
    });

    it('never hides an owned book, nor a ghost beside a single position', () => {
      const two = book('Two (Local Title)', 2);
      const entries = railEntries(view, [omnibus, two], src);
      expect(entries.map((e) => [e.kind, e.position])).toEqual([
        ['owned', '1-3'],
        ['owned', '2'],
        ['ghost', '4'],
      ]);
      // A single position holds nothing but itself, as before ranges.
      expect(railEntries(view, [two], src).map((e) => [e.kind, e.position])).toEqual([
        ['ghost', '1'],
        ['ghost', '2'],
        ['owned', '2'],
        ['ghost', '3'],
        ['ghost', '4'],
      ]);
    });

    it('keeps a ghost omnibus, which separate books never hide', () => {
      const withOmnibus = { ...view, works: [...view.works, work('o', 'Omnibus', '1-3')] };
      const entries = railEntries(withOmnibus, [book('Leviathan Wakes', 1)], src);
      expect(entries.map((e) => [e.kind, e.position])).toEqual([
        ['owned', '1'],
        ['ghost', '2'],
        ['ghost', '3'],
        ['ghost', '4'],
        ['ghost', '1-3'],
      ]);
    });
  });
});

describe('workRefs', () => {
  it("lists a rail work's pick first, then its other recordings, else nothing", () => {
    const pick = { library_id: 1, path: 'A' };
    const others = [
      { library_id: 2, path: 'B' },
      { library_id: 1, path: 'C' },
    ];
    const w = work('w1', 'One', '1');
    expect(workRefs({ ...w, local: pick, local_others: others })).toEqual([pick, ...others]);
    expect(workRefs({ ...w, local_others: others })).toEqual(others);
    expect(workRefs(w)).toEqual([]);
  });
});
