import { seriesBook as book } from '@/testing/series-fixtures';

import {
  bookSeriesPlace,
  looseKey,
  sameSeriesName,
  sameSeriesTitle,
  seriesTitlePosition,
  seriesTitlePrefixes,
  seriesTitleReader,
} from './series-title';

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

describe('sameSeriesName', () => {
  // As the server's Upcoming resolves a local series (`seriesOf`, match.NormalizeSeries).
  it.each([
    ['The Expanse', 'the expanse!', true],
    ['The Primal Hunter', 'Primal Hunter', true],
    ['Dragon Heart Series', 'Dragon Heart', true],
    ['A Song of Ice and Fire', 'Song of Ice and Fire Series', true],
    ['Series', 'The Series', true],
    ['City Watch', 'Discworld', false],
    ['Wimpy Kid', 'Diary of a Wimpy Kid', false],
    ['Theodora', 'Odora', false],
    ['', '', false],
    ['?!', '!!', false],
  ])('%j and %j: %s', (a, b, want) => {
    expect(sameSeriesName(a, b)).toBe(want);
    expect(sameSeriesName(b, a)).toBe(want);
  });
});

describe('sameSeriesTitle', () => {
  const wimpy = ['Diary of a Wimpy Kid'];
  const same = (book: string, work: string, names: string[], position = '') => {
    const read = seriesTitleReader(names);
    return sameSeriesTitle(read(book), read(work), position);
  };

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
    santi: ['三体'],
    naruto: ['ナルト'],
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
    // The series' name and a number alone name the member of that number, a number alone none.
    ['The Primal Hunter: Book Two', 'Primal Hunter: Book Two', '2', 'ph', 'loose'],
    ['Primal Hunter, Book 2', 'Book Two', '', 'ph', 'loose'],
    ['The Primal Hunter: Book Two', 'Primal Hunter: Book Two', '3', 'ph', 'none'],
    ['The Primal Hunter: Book Two', 'Primal Hunter: Book Three', '', 'ph', 'none'],
    ['The Primal Hunter: Book Two', 'Primal Hunter', '2', 'ph', 'none'],
    ['Book Two', 'Primal Hunter: Book Two', '2', 'ph', 'none'],
    // Scripts written without spaces: the name may end before any letter.
    ['三体死神永生', '死神永生', '3', 'santi', 'loose'],
    ['ナルト外伝', '外伝', '', 'naruto', 'loose'],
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
    ['Diary of a Wimpy Kid! Book 8', kid, 8],
    ['Diary of a Wimpy Kid: Diary of a Wimpy Kid Book 1', kid, 1],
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
    [
      'Words of Radiance (1 of 5) [Dramatized Adaptation]: The Stormlight Archive, Book 2',
      'The Stormlight Archive',
      0,
    ],
    ['Mistborn Era 2, Book 1', 'Mistborn', 0],
    ['Mistborn Era 2, Book 1', 'Mistborn: Era 2', 1],
    ['Shadows of Self: Mistborn Era 2, Book 2', 'Mistborn: Era 2', 2],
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
    ['Star Wars: Dark Force Rising (The Thrawn Trilogy, Book 2)', 'Star Wars', 0],
    ['Star Wars (The Thrawn Trilogy, Book 2)', 'Star Wars', 0],
    ['Star Wars - Dark Force Rising - The Thrawn Trilogy, Book 2', 'Star Wars', 0],
    ['Star Wars: Dark Force Rising (Star Wars, Book 2)', 'Star Wars', 2],
    [
      'The Chronicles of Narnia: The Lion, the Witch and the Wardrobe (Book 2)',
      'The Chronicles of Narnia',
      2,
    ],
    ['The Scions of Shannara: The Heritage of Shannara, Book 1', 'Shannara', 0],
    ['Dune: House Atreides (Prelude to Dune, Book 1)', 'Dune', 0],
    ['Prelude to Dune Book 1', 'Dune', 0],
    // Its name may hold brackets of its own, the book's series' too.
    [
      'Drenai [chronological order]: Legend (Drenai [publication order], Book 1)',
      'Drenai [chronological order]',
      0,
    ],
    ['Gauntlet Wars (Star Force Universe (Jyr), Book 87)', 'Gauntlet Wars', 0],
    [
      'Drenai [publication order]: Legend (Drenai [publication order], Book 1)',
      'Drenai [publication order]',
      1,
    ],
    ['Drenai: Legend [Unabridged] (Book 1)', 'Drenai', 1],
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

  // The server's TestBookPosition (internal/meta/seriestitle_test.go), row for row: the book's own
  // number, its title, whether it is in several series, and whether an admin cleared its number.
  it.each([
    [0, 'Saga, Book 5', false, false, 5],
    [2.5, 'Saga, Book 5', false, false, 2.5],
    [2, 'Saga, Book 5', true, false, 2],
    [0, 'Saga, Book 5', true, false, 0],
    [0, 'Saga', false, false, 0],
    [0, 'Saga, Book 5', false, true, 0],
    [2, 'Saga, Book 5', false, true, 2],
    [0, 'Saga, Book 5', true, true, 0],
  ])(
    "places a book numbered %d, titled %j (several series %s, cleared %s) at %d: its title's number only without its own",
    (index, title, several, cleared, want) => {
      const series_list = [
        { name: 'Saga', position: index },
        { name: 'Another', position: 0 },
      ];
      const b = book(title, index, {
        series: 'Saga',
        ...(several ? { series_list } : {}),
        ...(cleared ? { series_unnumbered: true } : {}),
      });
      expect(bookSeriesPlace(b)).toEqual({ start: want });
    },
  );

  it('keeps the end of a range of its own', () => {
    const b = book('Saga, Book 5', 1, { series: 'Saga', series_index_end: 3 });
    expect(bookSeriesPlace(b)).toEqual({ start: 1, end: 3 });
  });
});
