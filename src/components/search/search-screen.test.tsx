import { act, fireEvent, render, screen } from '@testing-library/react-native';

const mockRouter = { push: jest.fn(), navigate: jest.fn() };
// A tile's actions menu (book actions, the player) has its own tests.
jest.mock('@/components/library/tile-actions', () => ({ TileActions: () => null }));
const mockOpenExternal = jest.fn();
jest.mock('@/lib/support', () => ({
  ...jest.requireActual('@/lib/support'),
  openExternalUrl: (url: string) => mockOpenExternal(url),
}));
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter;
  },
}));
jest.mock('@/api/provider', () => ({
  useCid: (id?: string) => id ?? 'a',
  useOptionalApi: () => ({ coverUrl: () => 'https://s/cover', authHeaders: () => ({}) }),
  useApis: () => [
    { connection: { id: 'a', name: 'Home Library' } },
    { connection: { id: 'b', name: "Maya's Shelf" } },
  ],
}));
let mockCaps: { browse_people?: boolean; collections?: boolean } | undefined = {
  browse_people: true,
  collections: true,
};
jest.mock('@/api/hooks', () => ({
  usePersonPortraits: () => undefined,
  useServerInfo: () => ({ data: { capabilities: {} } }),
  useCapability: (flag: 'browse_people' | 'collections') =>
    mockCaps === undefined ? undefined : !!mockCaps[flag],
  useAuthors: () => ({ data: { people: [{}, {}, {}], unknown: 0 } }),
  useNarrators: () => ({ data: undefined }),
  useSeriesList: () => ({ data: [{}, {}] }),
  useCollections: () => ({ data: [{}] }),
  useAllProgressAll: () => ({ progress: [], isLoading: false, error: null }),
  // A series result's mini shelf asks for that series' books.
  useAllLibraryBooks: (_lib: number, query: { series?: string }) => {
    mockSeriesBooks(query.series ?? '');
    return { books: [], complete: false, isLoading: true };
  },
  useProgressLookup: () => ({ progressOf: () => undefined }),
  useSavedProgress: () => undefined,
  useLibrariesAll: () => ({ libraries: mockLibraries }),
}));
let mockLibraries: { id: number; name: string; kind?: string }[] = [];
const mockSeriesBooks = jest.fn((_series: string) => undefined);
jest.mock('@/components/library/use-selected-library', () => ({
  useSelectedLibrary: () => ({
    selection: { connectionId: 'a', libraryId: 1 },
    library: { id: 1, name: 'Books' },
    groups: [{ libraries: [{ id: 1 }, { id: 2 }] }],
    isLoading: false,
  }),
}));
jest.mock('@/downloads/store', () => ({
  useIsDownloaded: () => false,
  useDownloadedCoverUri: () => null,
  // The offline state's hint: this device keeps downloads.
  useDownloads: (sel: (s: { supported: boolean }) => unknown) => sel({ supported: true }),
}));
jest.mock('@/components/player/mini-player', () => ({ useMiniPlayerInset: () => 0 }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => 'desktop',
}));

const source = { connectionId: 'a', connectionName: 'Home Library', libraryId: 1 };
const idle = () => ({ supported: true, isLoading: false, isError: false, retry: jest.fn() });
type Results = Record<string, unknown>;
const empty = (): Results => ({
  refusals: [],
  books: [],
  booksCapped: false,
  booksState: idle(),
  series: [],
  authors: [],
  narrators: [],
  peopleState: idle(),
  characters: { hits: [], total: 0, hidden: 0 },
  charactersState: idle(),
  settled: true,
  total: 0,
});
let mockResults: Results = empty();
const mockUseSearch = jest.fn((_q: string) => mockResults);
jest.mock('./use-search', () => ({ useSearch: (q: string) => mockUseSearch(q) }));

let mockDeviceOnline = true;
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  useDeviceOnline: () => mockDeviceOnline,
}));

/* eslint-disable import/first */
import { useReachability } from '@/api/reachability';
import { useRecentSearches, useSearchStore } from '@/stores/search';
import { useSession } from '@/stores/session';

import { SearchScreen } from './search-screen';
/* eslint-enable import/first */

async function type(text: string) {
  await fireEvent.changeText(screen.getByTestId('search-input'), text);
  await act(async () => {
    jest.advanceTimersByTime(350);
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockCaps = { browse_people: true, collections: true };
  mockResults = empty();
  mockLibraries = [{ id: 1, name: 'Books' }];
  useSearchStore.setState({ query: '' });
  useRecentSearches.setState({ recent: [] });
  useSession.setState({ defaultConnectionId: 'a' });
  useReachability.setState({ online: {} });
  mockDeviceOnline = true;
});
afterEach(() => jest.useRealTimers());

describe('SearchScreen, nothing typed', () => {
  it('shows a refused /server once for the affected result groups', async () => {
    useSession.setState({
      connections: [{ id: 'a', name: 'Home', serverUrl: 'u', token: 't', user: {} as never }],
    });
    mockResults = { ...empty(), refusals: [{ connectionId: 'a', proxy: true }] };
    await render(<SearchScreen />);
    await type('kaladin');
    expect(screen.getAllByText(/sign-in proxy for Home turned this device away/)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText(/No matches for/)).toBeNull();
  });

  it('offers the recent searches and the Browse cards with the library counts', async () => {
    useRecentSearches.setState({ recent: ['kaladin'] });
    await render(<SearchScreen />);
    expect(screen.getByText('Recent searches')).toBeTruthy();
    expect(screen.getByText('In Books')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Authors, 3' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Series, 2' })).toBeTruthy();
    // Narrators still loading: named without a count.
    expect(screen.getByRole('button', { name: 'Narrators' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Collections, 1' })).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: 'Series, 2' }));
    expect(mockRouter.navigate).toHaveBeenCalledWith({
      pathname: '/library',
      params: { mode: 'series' },
    });

    await fireEvent.press(screen.getByRole('button', { name: 'Search for kaladin' }));
    expect(useSearchStore.getState().query).toBe('kaladin');
  });

  it('leaves out cards the server lacks, prompts with nothing to offer, and waits for /server', async () => {
    mockCaps = { browse_people: false, collections: false };
    await render(<SearchScreen />);
    expect(screen.getByText('Find your next listen')).toBeTruthy();
    expect(screen.queryByText('Browse')).toBeNull();

    mockCaps = undefined;
    await render(<SearchScreen />);
    expect(screen.queryByText('Find your next listen')).toBeNull();
    expect(screen.queryByText('Browse')).toBeNull();
  });

  it('clears the recent searches', async () => {
    useRecentSearches.setState({ recent: ['kaladin', 'amos'] });
    await render(<SearchScreen />);
    await fireEvent.press(screen.getByRole('button', { name: 'Clear recent searches' }));
    expect(useRecentSearches.getState().recent).toEqual([]);
  });
});

describe('SearchScreen, results', () => {
  it('groups books, series, people and met characters, and only counts the others', async () => {
    mockResults = {
      ...empty(),
      books: [
        {
          connectionId: 'a',
          connectionName: 'Home Library',
          library_id: 1,
          rel_path: "Expanse/Caliban's War",
          title: "Caliban's War",
          author: 'James S. A. Corey',
          also: [{ connectionId: 'b', connectionName: "Maya's Shelf" }],
        },
      ],
      series: [
        {
          name: 'The Expanse',
          author: 'James S. A. Corey',
          books: 4,
          duration: 1,
          positions: [],
          source,
          also: [],
        },
      ],
      authors: [{ name: 'James S. A. Corey', books: 4, duration: 1, source, also: [] }],
      characters: {
        hits: [
          {
            key: 'k',
            name: 'Praxidike Meng',
            role: 'supporting',
            bookTitle: "Caliban's War",
            connectionId: 'a',
            libraryId: 1,
            path: "Expanse/Caliban's War",
            attribution: {
              credit: 'AudioSilo Meta contributors',
              license: 'CC BY-SA 4.0',
              license_url: '',
              source_url: 'https://meta.example/work?id=calibans-war',
            },
          },
        ],
        total: 1,
        hidden: 2,
      },
      total: 4,
    };
    await render(<SearchScreen />);
    await type('  meng ');
    expect(mockUseSearch).toHaveBeenLastCalledWith('meng');
    expect(
      screen.getByText('4 results for "meng" across Home Library + Maya\'s Shelf'),
    ).toBeTruthy();

    await fireEvent(screen.getByTestId('search-books'), 'layout', {
      nativeEvent: { layout: { width: 900 } },
    });
    expect(
      screen.getByRole('button', { name: "Caliban's War, Also on Maya's Shelf" }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'The Expanse, Series, James S. A. Corey · 1s, 4 books, Home Library',
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'James S. A. Corey, Author, 4 books, Home Library' }),
    ).toBeTruthy();
    // Only the series on screen ask for their books.
    expect(new Set(mockSeriesBooks.mock.calls.map((c) => c[0]))).toEqual(new Set(['The Expanse']));
    expect(screen.getByText("Only people you've already met")).toBeTruthy();
    expect(
      screen.getByText('2 more matches after your place in the book, hidden to avoid spoilers.'),
    ).toBeTruthy();
    await fireEvent.press(
      screen.getByRole('link', { name: 'AudioSilo Meta contributors, opens the source page' }),
    );
    expect(mockOpenExternal).toHaveBeenCalledWith('https://meta.example/work?id=calibans-war');
    // No deed URL: the licence stays text.
    expect(screen.getByText('CC BY-SA 4.0')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Licence/ })).toBeNull();

    // Opening a result opens the book and keeps the search.
    await fireEvent.press(
      screen.getByRole('button', { name: "Praxidike Meng, Supporting · Caliban's War" }),
    );
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/book/[libraryId]',
      params: { libraryId: '1', connection: 'a', path: "Expanse/Caliban's War" },
    });
    expect(useRecentSearches.getState().recent).toEqual(['meng']);
  });

  // Two books' credits read alike but link different pages: each names its book.
  it('names the book on each credit when the characters come from several', async () => {
    const credit = (source_url: string) => ({
      credit: 'AudioSilo Meta contributors',
      license: 'CC BY-SA 4.0',
      license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      source_url,
    });
    const hit = (name: string, bookTitle: string, source_url: string) => ({
      key: name,
      name,
      bookTitle,
      connectionId: 'a',
      libraryId: 1,
      path: `Expanse/${bookTitle}`,
      attribution: credit(source_url),
    });
    mockResults = {
      ...empty(),
      characters: {
        hits: [
          hit('James Holden', "Caliban's War", 'https://meta.example/work?id=calibans-war'),
          hit('Julie Mao', 'Leviathan Wakes', ''),
        ],
        total: 2,
        hidden: 0,
      },
      total: 2,
    };
    await render(<SearchScreen />);
    await type('j');
    await fireEvent.press(
      screen.getByRole('link', {
        name: "Caliban's War · AudioSilo Meta contributors, opens the source page",
      }),
    );
    expect(mockOpenExternal).toHaveBeenCalledWith('https://meta.example/work?id=calibans-war');
    // No source page: the credit stays text.
    expect(screen.getByText('Leviathan Wakes · AudioSilo Meta contributors')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^Leviathan Wakes/ })).toBeNull();
    // Each licence opens its deed.
    const deeds = screen.getAllByRole('link', { name: 'Licence: CC BY-SA 4.0' });
    expect(deeds).toHaveLength(2);
    await fireEvent.press(deeds[1]);
    expect(mockOpenExternal).toHaveBeenLastCalledWith(
      'https://creativecommons.org/licenses/by-sa/4.0/',
    );
  });

  it('says when nothing matches, once every group has answered', async () => {
    mockResults = { ...empty(), settled: false };
    await render(<SearchScreen />);
    await type('zebra');
    expect(screen.getByText('Searching')).toBeTruthy();
    expect(screen.queryByText('Nothing called "zebra" on your servers')).toBeNull();

    mockResults = empty();
    await type('zebras');
    expect(screen.getByText('Nothing called "zebras" on your servers')).toBeTruthy();
  });

  // server#666: Search's books search never looks in a podcast library.
  it('says no books, and that podcasts are not searched, with a podcast library', async () => {
    mockLibraries = [
      { id: 1, name: 'Books' },
      { id: 2, name: 'Shows', kind: 'podcasts' },
    ];
    await render(<SearchScreen />);
    await type('romesh');
    expect(screen.getByText('No books called "romesh"')).toBeTruthy();
    expect(
      screen.getByText("Search doesn't look in podcasts yet. Your shows are in Library > Shows."),
    ).toBeTruthy();
    expect(screen.queryByText('Nothing called "romesh" on your servers')).toBeNull();
  });

  // fe#615: a server answered with as many books as Search asks for, so there may be more.
  it('reads 50+ when a server listed as many books as Search asks for', async () => {
    const books = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        connectionId: 'a',
        connectionName: 'Home Library',
        library_id: 1,
        rel_path: `Baldree/Book ${i}`,
        title: `Book ${i}`,
        author: 'Travis Baldree',
        also: [],
      }));
    useReachability.setState({ online: { b: false } });
    mockResults = { ...empty(), books: books(50), booksCapped: true, total: 50 };
    await render(<SearchScreen />);
    await type('baldree');
    expect(screen.getByText('50+ results for "baldree"')).toBeTruthy();
    expect(screen.getByText('50+')).toBeTruthy();
    expect(screen.getByText('Show the first 50')).toBeTruthy();

    mockResults = { ...empty(), books: books(49), total: 49 };
    await type('baldree t');
    expect(screen.getByText('49 results for "baldree t"')).toBeTruthy();
    expect(screen.getByText('49')).toBeTruthy();
    expect(screen.getByText('Show all 49')).toBeTruthy();
  });

  // fe#179: with no network the app holds its requests, so no group loads or fails and no
  // server is marked down by one: nothing found is the offline state, not "nothing called".
  it('says offline, not that nothing matches, when the device has no network', async () => {
    mockDeviceOnline = false;
    mockResults = empty();
    await render(<SearchScreen />);
    await type('zebra');
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.queryByText('Nothing called "zebra" on your servers')).toBeNull();
  });

  it('says offline when no server is answering', async () => {
    useReachability.setState({ online: { a: false, b: false } });
    mockResults = empty();
    await render(<SearchScreen />);
    await type('zebra');
    expect(
      screen.getByText("Search asks your servers. Books you've downloaded are in Downloads."),
    ).toBeTruthy();
  });

  it("shows a group's failure with Retry, without hiding the others", async () => {
    const retry = jest.fn();
    mockResults = {
      ...empty(),
      authors: [{ name: 'Jim Butcher', books: 7, duration: 1, source, also: [] }],
      charactersState: { supported: true, isLoading: false, isError: true, retry },
      total: 1,
    };
    await render(<SearchScreen />);
    await type('jim');
    expect(screen.getByText('Jim Butcher')).toBeTruthy();
    expect(screen.getByText("Characters couldn't be checked just now.")).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalled();
  });

  // CONNECT-15: a server that isn't answering is named, and the heading counts only the
  // servers searched.
  describe('with one server not answering', () => {
    const results = () => ({
      ...empty(),
      authors: [{ name: 'Jim Butcher', books: 7, duration: 1, source, also: [] }],
      total: 1,
    });

    it('names it, and leaves it out of the heading', async () => {
      useReachability.setState({ online: { b: false } });
      mockResults = results();
      await render(<SearchScreen />);
      await type('jim');
      expect(screen.getByText('1 result for "jim"')).toBeTruthy();
      expect(screen.queryByText(/across/)).toBeNull();
      expect(screen.getByText("Not searched: Maya's Shelf isn't answering.")).toBeTruthy();
    });

    it('says offline when the device has no network', async () => {
      mockDeviceOnline = false;
      useReachability.setState({ online: { b: false } });
      mockResults = results();
      await render(<SearchScreen />);
      await type('jim');
      expect(screen.getByText("Offline, so not searched: Maya's Shelf")).toBeTruthy();
    });
  });
});
