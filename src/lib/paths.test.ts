import { setConnectionAliases } from '@/lib/connection-id';
import {
  accountHref,
  connectionParam,
  authorHref,
  bookHref,
  collectionHref,
  downloadsHref,
  fileName,
  findLibrivoxHref,
  findShowsHref,
  finishedHref,
  libraryHref,
  narratorHref,
  parentPath,
  pathKey,
  cleanRelPath,
  parseCollectionParams,
  parseFindLibrivoxParams,
  parseFindShowsParams,
  parseConnectBook,
  parsePersonParams,
  parsePodcastParams,
  parseSeriesParams,
  pathLeaf,
  podcastShowHref,
  playerHref,
  segmentsToPath,
  seriesHref,
  householdHref,
  settingsHref,
  yearHref,
  youHref,
} from '@/lib/paths';

describe('pathKey', () => {
  it('is the same for both Unicode spellings of a path', () => {
    const path = 'Zoé/01 é.mp3';
    expect(path.normalize('NFC')).not.toBe(path.normalize('NFD'));
    expect(pathKey(path.normalize('NFD'))).toBe(pathKey(path.normalize('NFC')));
  });
});

describe('fileName', () => {
  it('names a file inside the book folder by its path there, else by its leaf', () => {
    expect(fileName('A/B/Disc 1/01.mp3', 'A/B')).toBe('Disc 1/01.mp3');
    expect(fileName('A/B.m4b', 'A/B.m4b')).toBe('B.m4b');
    expect(fileName('X/y.mp3', 'A/B')).toBe('y.mp3');
  });
});

describe('downloadsHref', () => {
  it("names the watch's connection apart from ?connection=, and tells one link from the next", () => {
    expect(downloadsHref('srv.7', 1000)).toEqual({
      pathname: '/downloads',
      params: { watch: 'srv.7', at: '1000' },
    });
  });
});

describe('connectionParam', () => {
  afterEach(() => setConnectionAliases({}));

  it('normalises the param to one string', () => {
    expect(connectionParam(undefined)).toBe('');
    expect(connectionParam('srv.3')).toBe('srv.3');
    expect(connectionParam(['srv.3', 'x'])).toBe('srv.3');
    expect(connectionParam([])).toBe('');
  });

  it('reads an old id the identity migration moved as its new one (a widget link, web history)', () => {
    setConnectionAliases({ srv: 'srv.3' });
    expect(connectionParam('srv')).toBe('srv.3');
    expect(connectionParam(['srv'])).toBe('srv.3');
    expect(connectionParam('other')).toBe('other');
  });
});

describe('segmentsToPath', () => {
  it('returns empty string for undefined', () => {
    expect(segmentsToPath(undefined)).toBe('');
  });

  it('passes a single string through', () => {
    expect(segmentsToPath('Author/Book')).toBe('Author/Book');
  });

  it('joins a string[] with slashes', () => {
    expect(segmentsToPath(['Author', 'Book', 'part1.mp3'])).toBe('Author/Book/part1.mp3');
  });
});

describe('pathLeaf', () => {
  it('returns empty string at the library root', () => {
    expect(pathLeaf('')).toBe('');
  });

  it('returns the only segment for a single-segment path', () => {
    expect(pathLeaf('Author')).toBe('Author');
  });

  it('returns the last segment for a nested path', () => {
    expect(pathLeaf('Author/Series/Book')).toBe('Book');
  });

  it('ignores a trailing slash', () => {
    expect(pathLeaf('Author/Book/')).toBe('Book');
  });
});

describe('cleanRelPath (fe#604)', () => {
  it.each([
    ['Author/Book', 'Author/Book'],
    ['Author/../Author/Book', 'Author/Book'],
    ['/Author//Book/', 'Author/Book'],
    ['./Author/./Book', 'Author/Book'],
    ['Author/Book/..', 'Author'],
    ['..', '..'],
    ['../../etc/passwd', '../../etc/passwd'],
    ['Author/../../x', '../x'],
    ['', ''],
  ])('%s reads as %s', (path, clean) => {
    expect(cleanRelPath(path)).toBe(clean);
  });
});

describe('parentPath', () => {
  it("returns '' at the library root", () => {
    expect(parentPath('')).toBe('');
  });

  it("returns '' for a single segment", () => {
    expect(parentPath('Author')).toBe('');
  });

  it('drops the last segment for a nested path', () => {
    expect(parentPath('Author/Series/Book')).toBe('Author/Series');
  });

  it('ignores a trailing slash', () => {
    expect(parentPath('Author/Book/')).toBe('Author');
  });
});

// The hrefs are FLAT routes (OBJECT form: route pattern + params) with the connection
// and library-relative path both as QUERY params. An imperative `router.push` can't
// resolve a tap into a route nested under a dynamic layout segment (it lands on the
// scope group's first child, `account`); flat routes + a query param push correctly.
// Expo Router builds the URL from the pattern + params.
describe('libraryHref', () => {
  it('omits path at the library root', () => {
    const expected = {
      pathname: '/library/[libraryId]',
      params: { libraryId: '7', connection: 'c1' },
    };
    expect(libraryHref('c1', 7)).toEqual(expected);
    expect(libraryHref('c1', 7, '')).toEqual(expected);
  });

  it('carries a sub-path as the `path` query param', () => {
    expect(libraryHref('c1', 7, 'Author/Book Title')).toEqual({
      pathname: '/library/[libraryId]',
      params: { libraryId: '7', connection: 'c1', path: 'Author/Book Title' },
    });
  });
});

describe('bookHref', () => {
  it('carries connection + path as query params on the flat book route', () => {
    expect(bookHref('c1', 3, 'Author/Book Title')).toEqual({
      pathname: '/book/[libraryId]',
      params: { libraryId: '3', connection: 'c1', path: 'Author/Book Title' },
    });
  });
  it('opens on a tab when asked', () => {
    expect(bookHref('c1', 3, 'B', 'characters')).toEqual({
      pathname: '/book/[libraryId]',
      params: { libraryId: '3', connection: 'c1', path: 'B', tab: 'characters' },
    });
  });
});

describe('accountHref', () => {
  it('builds the flat account route with the connection query param', () => {
    expect(accountHref('c1')).toEqual({ pathname: '/account', params: { connection: 'c1' } });
  });
});

describe('playerHref', () => {
  it('opens the player on a book, at its saved place by default', () => {
    expect(playerHref('c1', 3, 'A/B')).toEqual({
      pathname: '/player',
      params: { connection: 'c1', libraryId: '3', path: 'A/B' },
    });
  });

  it('carries a place: whole seconds (never below 0), or a file by index', () => {
    expect(playerHref('c1', 3, 'A/B', { position: 62_810.6 })).toMatchObject({
      params: { position: '62811' },
    });
    expect(playerHref('c1', 3, 'A/B', { position: -0.2 })).toMatchObject({
      params: { position: '0' },
    });
    expect(playerHref('c1', 3, 'A/B', { track: 2 })).toEqual({
      pathname: '/player',
      params: { connection: 'c1', libraryId: '3', path: 'A/B', track: '2' },
    });
  });
});

describe('finishedHref', () => {
  it('carries connection + path and defaults auto to 0 (early open)', () => {
    expect(finishedHref('c1', 3, 'Author/Book Title')).toEqual({
      pathname: '/finished',
      params: { connection: 'c1', libraryId: '3', path: 'Author/Book Title', auto: '0' },
    });
  });

  it('encodes an auto (natural-end) arrival as 1', () => {
    expect(finishedHref('c1', 3, 'Author/Book Title', true)).toEqual({
      pathname: '/finished',
      params: { connection: 'c1', libraryId: '3', path: 'Author/Book Title', auto: '1' },
    });
  });
});

describe('browse detail hrefs', () => {
  it('builds a local series link', () => {
    expect(seriesHref('c1', 3, { name: 'The Stormlight Archive' })).toEqual({
      pathname: '/series',
      params: { connection: 'c1', library: '3', name: 'The Stormlight Archive' },
    });
  });

  it('builds a community series link, with or without a local name', () => {
    expect(seriesHref('c1', 3, { work: 'w-42' })).toEqual({
      pathname: '/series',
      params: { connection: 'c1', library: '3', work: 'w-42' },
    });
    expect(seriesHref('c1', 3, { name: 'Dune', work: 'w-1' })).toMatchObject({
      params: { name: 'Dune', work: 'w-1' },
    });
  });

  it('builds author, narrator and collection links', () => {
    expect(authorHref('c', 1, 'Kramer & Reading')).toEqual({
      pathname: '/author',
      params: { connection: 'c', library: '1', name: 'Kramer & Reading' },
    });
    expect(narratorHref('c', 2, 'Kate Reading')).toEqual({
      pathname: '/narrator',
      params: { connection: 'c', library: '2', name: 'Kate Reading' },
    });
    expect(collectionHref('c', 7)).toEqual({
      pathname: '/collection',
      params: { connection: 'c', id: '7' },
    });
  });
});

describe('youHref', () => {
  it('is the plain root for Stats and names every other section', () => {
    expect(youHref()).toBe('/you');
    expect(youHref('stats')).toBe('/you');
    expect(youHref('year')).toEqual({ pathname: '/you', params: { section: 'year' } });
    expect(youHref('settings')).toEqual({ pathname: '/you', params: { section: 'settings' } });
  });

  it("carries the Journal's tab only on the Journal, and never the Diary", () => {
    expect(youHref('year', 'notes')).toEqual({ pathname: '/you', params: { section: 'year' } });
    expect(youHref('journal', 'diary')).toEqual({
      pathname: '/you',
      params: { section: 'journal' },
    });
    expect(youHref('journal', 'bookmarks')).toEqual({
      pathname: '/you',
      params: { section: 'journal', tab: 'bookmarks' },
    });
  });
});

describe('yearHref', () => {
  it('leaves out what is the default', () => {
    expect(yearHref()).toEqual({ pathname: '/year', params: {} });
    expect(yearHref({ year: 2025, connection: 'c2', card: 3 })).toEqual({
      pathname: '/year',
      params: { year: '2025', connection: 'c2', card: '3' },
    });
    expect(yearHref({ card: 0 })).toEqual({ pathname: '/year', params: {} });
  });
});

describe('householdHref', () => {
  it('is the Household page (8b-1)', () => {
    expect(householdHref()).toBe('/household');
  });

  it("is also the phone You hub's Household section", () => {
    expect(youHref('household')).toEqual({ pathname: '/you', params: { section: 'household' } });
  });
});

describe('settingsHref', () => {
  it('is the plain route for the preferences and names any other pane', () => {
    expect(settingsHref()).toBe('/settings');
    expect(settingsHref('preferences')).toBe('/settings');
    expect(settingsHref('accounts')).toEqual({
      pathname: '/settings',
      params: { section: 'accounts' },
    });
    expect(settingsHref('sleep')).toEqual({ pathname: '/settings', params: { section: 'sleep' } });
  });
});

describe('browse detail params', () => {
  it('round-trips a series link, keeping the name exactly', () => {
    expect(
      parseSeriesParams({ connection: 'c', library: '3', name: ' Dune ', work: ['w', 'x'] }),
    ).toEqual({ connectionId: 'c', libraryId: 3, name: ' Dune ', work: 'w' });
    expect(parseSeriesParams({ connection: 'c', library: '3', work: 'w' })).toEqual({
      connectionId: 'c',
      libraryId: 3,
      work: 'w',
    });
  });

  it('rejects a series link without a library or without a series', () => {
    expect(parseSeriesParams({ connection: 'c', name: 'Dune' })).toBeNull();
    expect(parseSeriesParams({ connection: 'c', library: 'x', name: 'Dune' })).toBeNull();
    expect(parseSeriesParams({ connection: 'c', library: '0', name: 'Dune' })).toBeNull();
    expect(parseSeriesParams({ connection: 'c', library: '3', name: '  ' })).toBeNull();
  });

  it('parses a person link', () => {
    expect(parsePersonParams({ connection: 'c', library: '2', name: 'Kate Reading' })).toEqual({
      connectionId: 'c',
      libraryId: 2,
      name: 'Kate Reading',
    });
    expect(parsePersonParams({ connection: 'c', library: '2' })).toBeNull();
    expect(parsePersonParams({ library: '-1', name: 'x' })).toBeNull();
  });

  it('parses a collection link', () => {
    expect(parseCollectionParams({ connection: 'c', id: '7' })).toEqual({
      connectionId: 'c',
      id: 7,
    });
    expect(parseCollectionParams({ connection: 'c', id: '7a' })).toBeNull();
    expect(parseCollectionParams({ connection: 'c' })).toBeNull();
  });

  it("parses a connect link's book", () => {
    expect(parseConnectBook({ book: '2', path: 'A/B & C?', uid: '5' })).toEqual({
      libraryId: 2,
      path: 'A/B & C?',
    });
    expect(parseConnectBook({ book: ['2', '3'], path: 'A' })).toEqual({ libraryId: 2, path: 'A' });
    // No book to end on: the flow ends as it always does.
    for (const book of ['', '0', '-1', '2x', '1e3', '9007199254740993', undefined]) {
      expect(parseConnectBook({ book, path: 'A', uid: '5' })).toBeNull();
    }
    expect(parseConnectBook({ book: '2', path: '  ', uid: '5' })).toBeNull();
    expect(parseConnectBook({ book: '2', uid: '5' })).toBeNull();
  });
});

// LibriVox L6.
describe('findLibrivoxHref / parseFindLibrivoxParams', () => {
  it('links a library, and reads the link back', () => {
    expect(findLibrivoxHref('c', 5)).toEqual({
      pathname: '/find-librivox',
      params: { connection: 'c', library: '5' },
    });
    expect(parseFindLibrivoxParams({ connection: 'c', library: '5' })).toEqual({ libraryId: 5 });
    // The connection is the page's scope (`useCid`), not a param read here.
    expect(parseFindLibrivoxParams({ library: '5' })).toEqual({ libraryId: 5 });
    expect(parseFindLibrivoxParams({ connection: 'c' })).toBeNull();
    expect(parseFindLibrivoxParams({ library: 'x' })).toBeNull();
  });
});

// Bridge Phase 2d-2.
describe('findShowsHref / parseFindShowsParams', () => {
  it('links a library, on its section when given', () => {
    expect(findShowsHref('c', 5)).toEqual({
      pathname: '/find-shows',
      params: { connection: 'c', library: '5' },
    });
    expect(findShowsHref('c', 5, 'import')).toEqual({
      pathname: '/find-shows',
      params: { connection: 'c', library: '5', section: 'import' },
    });
  });

  it('reads a link back, the section only when it is one', () => {
    expect(parseFindShowsParams({ connection: 'c', library: '5', section: 'address' })).toEqual({
      libraryId: 5,
      section: 'address',
    });
    expect(parseFindShowsParams({ connection: 'c', library: '5', section: 'nope' })).toEqual({
      libraryId: 5,
      section: null,
    });
    expect(parseFindShowsParams({ connection: 'c' })).toBeNull();
    expect(parseFindShowsParams({ library: '0' })).toBeNull();
  });
});

// Bridge Phase 2d-1.
describe('podcastShowHref / parsePodcastParams', () => {
  it('links a show by its folder, with its order when given', () => {
    expect(podcastShowHref('c', 5, 'Daily News')).toEqual({
      pathname: '/podcast',
      params: { connection: 'c', library: '5', show: 'Daily News' },
    });
    expect(podcastShowHref('c', 5, 'Daily News', 'oldest')).toEqual({
      pathname: '/podcast',
      params: { connection: 'c', library: '5', show: 'Daily News', order: 'oldest' },
    });
  });

  it('reads a show link back, the order only when it is one', () => {
    expect(parsePodcastParams({ connection: 'c', library: '5', show: 'Daily News' })).toEqual({
      connectionId: 'c',
      libraryId: 5,
      show: 'Daily News',
      order: null,
    });
    expect(
      parsePodcastParams({ connection: 'c', library: '5', show: 'S', order: 'oldest' })?.order,
    ).toBe('oldest');
    expect(
      parsePodcastParams({ connection: 'c', library: '5', show: 'S', order: 'shuffle' })?.order,
    ).toBeNull();
  });

  it('rejects a show link without a library or a show', () => {
    expect(parsePodcastParams({ connection: 'c', show: 'S' })).toBeNull();
    expect(parsePodcastParams({ connection: 'c', library: '5' })).toBeNull();
    expect(parsePodcastParams({ connection: 'c', library: '0', show: 'S' })).toBeNull();
  });
});
