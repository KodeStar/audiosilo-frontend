import { act, fireEvent, screen } from '@testing-library/react-native';

import { mountWithPortal } from '@/testing/render-overlay';

// --- router -------------------------------------------------------------------------
const mockDispatch = jest.fn();
const mockRouter = { navigate: jest.fn(), push: jest.fn() };
jest.mock('expo-router', () => ({
  useSegments: () => ['(app)', '(home)'],
  useNavigationContainerRef: () => ({ dispatch: mockDispatch }),
  get router() {
    return mockRouter;
  },
}));

jest.mock('@/lib/layout', () => ({ useLayout: () => 'desktop' }));
jest.mock('@/downloads/engine', () => ({ engine: { supported: true } }));
jest.mock('@/api/provider', () => ({
  useCid: (id?: string) => id ?? 'c1',
  useOptionalApi: () => null,
  useApi: () => ({
    coverUrl: (_lib: number, path: string, o?: { version?: string }) =>
      `https://x/cover?path=${path}${o?.version ? `&v=${o.version}` : ''}`,
    authHeaders: () => ({}),
  }),
  useApis: () => [{ connection: { id: 'c1', name: 'Hearthside' } }],
}));
// Each cover's image URL, by its label.
const mockCoverUris = new Map<string, string | undefined>();
jest.mock('@/components/ui/cover', () => ({
  Cover: ({ source, label }: { source?: { uri?: string }; label: string }) => {
    mockCoverUris.set(label, source?.uri);
    return null;
  },
}));

const mockSetPref = jest.fn();
jest.mock('@/theme/theme-provider', () => ({
  useTheme: () => ({
    scheme: 'light',
    pref: 'light',
    setPref: mockSetPref,
    // The provider's toggle, over the mocked setPref.
    toggleScheme: () => mockSetPref('dark'),
  }),
}));

const mockHolmes = {
  connectionId: 'c1',
  connectionName: 'Hearthside',
  library_id: 1,
  rel_path: 'Doyle/The Adventures of Sherlock Holmes',
  title: 'The Adventures of Sherlock Holmes',
  author: 'Arthur Conan Doyle',
  cover_version: 'cvH',
};
const mockHound = {
  ...mockHolmes,
  rel_path: 'Doyle/The Hound',
  title: 'The Hound of the Baskervilles',
  cover_version: undefined,
};
const mockSource = { connectionId: 'c1', connectionName: 'Hearthside', libraryId: 1 };
const mockIdle = { supported: true, isLoading: false, isError: false, retry: jest.fn() };
// The search model has its own tests (search-model.test.ts): here, what it hands over.
const mockSearch = jest.fn((q: string, _opts?: unknown) => {
  const lower = q.toLowerCase();
  const holmes = lower.includes('holmes');
  const dresden = lower.includes('dres');
  return {
    books: holmes
      ? [
          { ...mockHolmes, also: [] },
          { ...mockHound, also: [] },
        ]
      : [],
    booksState: mockIdle,
    series: dresden
      ? [
          {
            name: 'The Dresden Files',
            author: 'Jim Butcher',
            books: 4,
            duration: 1,
            positions: [],
            source: mockSource,
            also: [],
          },
        ]
      : [],
    authors: holmes
      ? [{ name: 'Sherlock Holmes Society', books: 2, duration: 1, source: mockSource, also: [] }]
      : [],
    narrators: [],
    peopleState: mockIdle,
    characters: dresden
      ? {
          hits: [
            {
              key: 'k1',
              name: 'Harry Dresden',
              role: 'protagonist',
              bookTitle: 'Storm Front',
              connectionId: 'c1',
              libraryId: 1,
              path: 'Butcher/Storm Front',
            },
          ],
          total: 1,
          hidden: 2,
          attributions: [],
        }
      : { hits: [], total: 0, hidden: 0, attributions: [] },
    charactersState: mockIdle,
    settled: true,
    total: 0,
  };
});
jest.mock('@/components/search/use-search', () => ({
  useSearch: (q: string, opts: unknown) => mockSearch(q, opts),
}));

const mockProgressOptions = jest.fn();
// Each Continue listening book's `/item`, by path (PLAYER-03: titled by it): none known
// unless a test says so.
let mockItemTitles: Record<string, string> = {};
// Each one's `cover_version`, by path; and the progress row's own (an older server: none).
let mockItemVersions: Record<string, string> = {};
let mockRowVersion: string | undefined = 'cvA';
const mockItemReads = jest.fn();
jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueries: ({
    queries,
    combine,
  }: {
    queries: { queryKey: unknown[]; enabled?: boolean }[];
    combine: (r: { data?: { title?: string; cover_version?: string } }[]) => unknown;
  }) => {
    mockItemReads(queries.map((q) => ({ path: q.queryKey[3], enabled: q.enabled })));
    return combine(
      queries.map((q) => {
        const title = mockItemTitles[q.queryKey[3] as string];
        const cover_version = mockItemVersions[q.queryKey[3] as string];
        return { data: title || cover_version ? { title, cover_version } : undefined };
      }),
    );
  },
}));
jest.mock('@/api/hooks', () => ({
  usePersonPortraits: () => undefined,
  itemQuery: (cid: string, _client: unknown, libraryId: number, path: string) => ({
    queryKey: ['item', cid, libraryId, path],
  }),
  useSavedProgress: () => undefined,
  // One server, libraries unnamed: no source line (useSourceLabeller has its own tests).
  useSourceLabeller: () => () => undefined,
  useAllProgressAll: (options: unknown) => ({
    _: mockProgressOptions(options),
    progress: [
      {
        connectionId: 'c1',
        connectionName: 'Hearthside',
        library_id: 1,
        path: 'Carroll/Alice',
        position: 300,
        duration: 1200,
        finished: false,
        updated_at: '2026-10-05T10:00:00Z',
        cover_version: mockRowVersion,
      },
    ],
    isLoading: false,
    error: null,
  }),
}));

let mockUpNext: { supported: boolean | undefined; count: number } = {
  supported: undefined,
  count: 0,
};
jest.mock('@/components/upnext/use-up-next', () => ({ useUpNextBadge: () => mockUpNext }));
const mockOpenUpNext = jest.fn();
jest.mock('@/components/upnext/up-next-store', () => ({ openUpNext: () => mockOpenUpNext() }));

const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ toast: (o: unknown) => mockToast(o) }));

const mockStartDuration = jest.fn();
const mockStartChapterTimer = jest.fn();
jest.mock('@/playback/sleep-timer', () => ({
  useSleepTimer: {
    getState: () => ({
      startDuration: mockStartDuration,
      startChapterTimer: mockStartChapterTimer,
    }),
  },
}));

jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  const chapter = { index: 0, title: 'Stave One' };
  const usePlayer = create(() => ({
    nowPlaying: {
      connectionId: 'c1',
      title: 'A Christmas Carol',
      queue: { chapters: [{ index: 0, title: 'Stave One' }] },
    },
    snapshot: { state: 'paused' },
    toggle: jest.fn(),
  }));
  return {
    usePlayer,
    selectIsTransportLive: (s: { snapshot: { state: string } }) =>
      ['playing', 'loading'].includes(s.snapshot.state),
    selectCurrentChapter: () => chapter,
  };
});

/* eslint-disable import/first */
import { useRecentSearches } from '@/stores/search';
import { useSession } from '@/stores/session';

import { CommandPalette } from './command-palette';
import { usePalette } from './palette-store';
/* eslint-enable import/first */

const keyPress = (key: string) =>
  fireEvent(screen.getByTestId('palette-input'), 'keyPress', {
    nativeEvent: { key },
    preventDefault: jest.fn(),
  });

async function openWith(query = '') {
  await mountWithPortal(<CommandPalette />);
  await act(async () => usePalette.getState().openPalette());
  if (query) {
    await fireEvent.changeText(screen.getByTestId('palette-input'), query);
    // The search waits for the typing to settle.
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
  }
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockItemTitles = {};
  mockItemVersions = {};
  mockRowVersion = 'cvA';
  mockUpNext = { supported: undefined, count: 0 };
  usePalette.setState({ open: false, query: '' });
  useRecentSearches.setState({ recent: [] });
  useSession.setState({
    connections: [{ id: 'c1', name: 'Hearthside', serverUrl: 'u', token: 't', user: {} as never }],
    defaultConnectionId: 'c1',
  });
});
afterEach(() => {
  jest.useRealTimers();
});

describe('CommandPalette', () => {
  it('opens on actions, Continue listening and Go to, as a combobox over a listbox', async () => {
    await openWith();
    // (React Native's host input keeps role/aria-expanded; aria-activedescendant and
    // aria-controls reach the DOM on web only, so the option ids are checked instead.)
    const input = screen.getByTestId('palette-input');
    expect(input).toHaveProp('role', 'combobox');
    expect(input).toHaveProp('aria-expanded', true);
    expect(screen.getAllByRole('option')[0]).toHaveProp('nativeID', 'palette-option-0');
    expect(screen.getAllByRole('option')[0]).toBeSelected();
    expect(screen.getByText('Resume Stave One')).toBeTruthy();
    expect(screen.getByText('Sleep in 30 minutes')).toBeTruthy();
    expect(screen.getByText('Sleep at end of chapter')).toBeTruthy();
    expect(screen.getByLabelText('Continue listening')).toHaveProp('role', 'group');
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByText('25% listened')).toBeTruthy();
    expect(screen.getByLabelText('Go to')).toBeTruthy();
    expect(screen.getByText('Journal')).toBeTruthy();
    // Five actions, one book in progress, three destinations, Your listening, Year in
    // listening, the Journal, Settings and Household.
    expect(screen.getByText('14 results · Hearthside')).toBeTruthy();
  });

  it('searches books, moves with the arrows and opens the active one with Enter', async () => {
    await openWith('holmes');
    expect(screen.getByLabelText('Books')).toHaveProp('role', 'group');
    expect(
      screen.getByLabelText('The Adventures of Sherlock Holmes, Arthur Conan Doyle'),
    ).toBeTruthy();
    const options = screen.getAllByRole('option');
    // Two books, then one author.
    expect(options).toHaveLength(3);
    expect(options[0]).toBeSelected();
    expect(screen.getByLabelText('Authors')).toHaveProp('role', 'group');

    await keyPress('ArrowDown');
    expect(screen.getAllByRole('option')[1]).toBeSelected();
    await keyPress('ArrowDown');
    await keyPress('ArrowDown'); // clamped at the end
    expect(screen.getAllByRole('option')[2]).toBeSelected();
    await keyPress('ArrowUp');
    await keyPress('ArrowUp');
    await keyPress('ArrowDown');

    await keyPress('Enter');
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/book/[libraryId]',
      params: { libraryId: '1', connection: 'c1', path: 'Doyle/The Hound' },
    });
    expect(usePalette.getState().open).toBe(false);
    expect(useRecentSearches.getState().recent).toEqual(['holmes']);
  });

  it("versions each cover's URL by its row's cover_version", async () => {
    mockCoverUris.clear();
    await openWith();
    // A Continue listening row: its progress row's own version.
    expect(mockCoverUris.get('Alice')).toBe('https://x/cover?path=Carroll/Alice&v=cvA');
    await fireEvent.changeText(screen.getByTestId('palette-input'), 'holmes');
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    expect(mockCoverUris.get('The Adventures of Sherlock Holmes')).toBe(
      'https://x/cover?path=Doyle/The Adventures of Sherlock Holmes&v=cvH',
    );
    // A book without one (an older server) asks without a version.
    expect(mockCoverUris.get('The Hound of the Baskervilles')).toBe(
      'https://x/cover?path=Doyle/The Hound',
    );
  });

  it("versions a Continue listening row without its own by its book's, as Home does", async () => {
    mockRowVersion = undefined;
    mockItemVersions = { 'Carroll/Alice': 'cvItem' };
    mockCoverUris.clear();
    await openWith();
    expect(mockCoverUris.get('Alice')).toBe('https://x/cover?path=Carroll/Alice&v=cvItem');
  });

  it("bolds the match at the line's own label size", async () => {
    await openWith('holmes');
    // Two books carry "Holmes"; both highlights are label-sized (a bare nested <Text>
    // fell back to the larger `body` size).
    const [match] = screen.getAllByText('Holmes');
    const classes = String(match.props.className);
    expect(classes).toContain('font-sans-bold');
    expect(classes).toContain('text-brand-ink');
    expect(classes).toContain('text-sm');
    expect(classes).not.toContain('text-base');
  });

  it("titles Continue listening by each book's item, not its folder (PLAYER-03)", async () => {
    mockItemTitles = { 'Carroll/Alice': "Alice's Adventures in Wonderland" };
    await openWith();
    expect(screen.getByText("Alice's Adventures in Wonderland")).toBeTruthy();
    expect(screen.queryByText('Alice')).toBeNull();
    expect(mockItemReads).toHaveBeenLastCalledWith([{ path: 'Carroll/Alice', enabled: true }]);
    // Not while a query is typed.
    await fireEvent.changeText(screen.getByTestId('palette-input'), 'holmes');
    await act(async () => jest.runOnlyPendingTimers());
    expect(mockItemReads).toHaveBeenLastCalledWith([{ path: 'Carroll/Alice', enabled: false }]);
  });

  it('reads Continue listening from the cache, and not at all while a query is typed', async () => {
    await openWith();
    expect(mockProgressOptions).toHaveBeenLastCalledWith({
      enabled: true,
      refetchOnMount: false,
    });
    await fireEvent.changeText(screen.getByTestId('palette-input'), 'holmes');
    await act(async () => jest.runOnlyPendingTimers());
    expect(mockProgressOptions).toHaveBeenLastCalledWith({
      enabled: false,
      refetchOnMount: false,
    });
  });

  it('runs the sleep action and confirms it with a toast', async () => {
    await openWith('30 min');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await keyPress('Enter');
    expect(mockStartDuration).toHaveBeenCalledWith(30);
    expect(mockToast).toHaveBeenCalledWith({
      title: 'Sleep in 30 minutes',
      description: 'Fades out over the last 30 seconds',
    });
  });

  it('opens Up next only where the server has a queue', async () => {
    await openWith('up next');
    expect(screen.queryByText('Open Up next')).toBeNull();

    mockUpNext = { supported: true, count: 4 };
    await act(async () => usePalette.getState().close());
    await act(async () => usePalette.getState().openPalette());
    await fireEvent.changeText(screen.getByTestId('palette-input'), 'up next');
    expect(screen.getByText('4 books queued')).toBeTruthy();
    await fireEvent.press(screen.getByText('Open Up next'));
    expect(mockOpenUpNext).toHaveBeenCalledTimes(1);
  });

  it('goes to a tab with JUMP_TO and switches the appearance', async () => {
    await openWith('library');
    await keyPress('Enter');
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'JUMP_TO',
      payload: { name: '(library)' },
    });

    await act(async () => usePalette.getState().openPalette());
    await fireEvent.changeText(screen.getByTestId('palette-input'), 'dark');
    await fireEvent.press(screen.getByText('Switch to dark appearance'));
    expect(mockSetPref).toHaveBeenCalledWith('dark');

    // The Journal: the You hub's section, opened as the Me tab's root.
    await act(async () => usePalette.getState().openPalette());
    await fireEvent.changeText(screen.getByTestId('palette-input'), 'journal');
    await fireEvent.press(screen.getByText('Journal'));
    expect(mockRouter.navigate).toHaveBeenCalledWith({
      pathname: '/you',
      params: { section: 'journal' },
    });

    // Settings: a page pushed on the current tab.
    await act(async () => usePalette.getState().openPalette());
    await fireEvent.changeText(screen.getByTestId('palette-input'), 'settings');
    await fireEvent.press(screen.getByText('Settings'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings');

    // Household (8b-1): a page pushed on the current tab too.
    await act(async () => usePalette.getState().openPalette());
    await fireEvent.changeText(screen.getByTestId('palette-input'), 'household');
    await fireEvent.press(screen.getByText('Household'));
    expect(mockRouter.push).toHaveBeenCalledWith('/household');
  });

  it('says so when nothing matches, and offers recent searches on an empty query', async () => {
    useRecentSearches.setState({ recent: ['holmes'] });
    await openWith('zebra');
    expect(screen.getByText('Nothing called "zebra"')).toBeTruthy();
    expect(screen.getByText('0 results · Hearthside')).toBeTruthy();

    await fireEvent.changeText(screen.getByTestId('palette-input'), '');
    await fireEvent.press(screen.getByText('holmes'));
    expect(usePalette.getState().query).toBe('holmes');
  });

  it('searches with the shared model, from the cached progress', async () => {
    await openWith('holmes');
    expect(mockSearch).toHaveBeenLastCalledWith('holmes', { refetchProgress: false });
  });

  it('lists series and met characters, and only counts the others (not an option)', async () => {
    await openWith('dres');
    expect(screen.getByLabelText('Series')).toHaveProp('role', 'group');
    expect(screen.getByLabelText('The Dresden Files, 4 books · Jim Butcher')).toBeTruthy();
    expect(screen.getByLabelText('Harry Dresden, Protagonist · Storm Front')).toBeTruthy();
    expect(screen.getByText('2 more matches after your place in the book')).toBeTruthy();
    expect(screen.getByText('Hidden to avoid spoilers')).toBeTruthy();
    // The series and the character are the options; the count is not one.
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.getByText('2 results · Hearthside')).toBeTruthy();

    await keyPress('ArrowDown');
    await keyPress('Enter');
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/book/[libraryId]',
      params: { libraryId: '1', connection: 'c1', path: 'Butcher/Storm Front' },
    });
  });
});
