import { type InfiniteData, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react-native';
import { type ReactElement, type ReactNode, type Ref, useState } from 'react';
import { Platform, type ScrollViewInstance, type ScrollViewProps } from 'react-native';

import type {
  Book,
  BookMeta,
  Bookmark,
  BridgeJob,
  ChaptersResponse,
  Listing,
  Progress,
  ReadalongMap,
  ReadingProgress,
  User,
} from '@/api/types';
import type { PlaceOffer } from '@/playback/place-reconcile';
import type { LayoutClass } from '@/lib/layout';
import { setFontScale } from '@/testing/font-scale';
import { mountWithPortal } from '@/testing/render-overlay';

// The book page over stand-ins for its data (the hooks), the player (the shared store
// double) and the sections other suites own. What it pins: the primary action per state
// (and that it never restarts the loaded book), the layout by the MEASURED width, the
// hero's place, the Chapters tab's whole-book timeline for a book that is NOT playing,
// the Details tab, an unmatched book reading complete, and the load and error states.

const mockPush = jest.fn();
// The screen's own navigation's `setParams`: the one a move at mount must use, since a
// router's is dropped on a page load (CONVENTIONS "Navigation at mount", fe#310).
const mockSetParams = jest.fn();
const mockRouterSetParams = jest.fn();
let mockParams: Record<string, unknown> = { libraryId: '1', path: ['Author', 'Book'] };
jest.mock('expo-router', () => {
  const router = {
    push: (h: unknown) => mockPush(h),
    setParams: (p: unknown) => mockRouterSetParams(p),
  };
  const navigation = { setParams: (p: unknown) => mockSetParams(p) };
  return {
    router,
    useRouter: () => router,
    useNavigation: () => navigation,
    useIsFocused: () => true,
    useLocalSearchParams: () => mockParams,
  };
});

let mockBook: Book | undefined;
let mockBookLoading = false;
let mockBookError: unknown = null;
let mockBookPaused = false;
let mockDeviceOnline = true;
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  useDeviceOnline: () => mockDeviceOnline,
}));
const mockBookArgs = jest.fn();
let mockChapters: ChaptersResponse | undefined;
let mockProgress: Progress | null = null;
let mockProgressPending = false;
let mockMeta: BookMeta | undefined;
let mockMetaPaused = false;
let mockCaps: Record<string, boolean> = {};
let mockBridge: { version: string; features: string[] } | undefined;
let mockJobs: BridgeJob[] = [];
const mockMetaArgs = jest.fn();
const mockProgressArgs = jest.fn();
const mockFavouriteCid = jest.fn();
let mockScope = 'home';
const mockRefetch = jest.fn();
let mockPodcastLibrary = false;
// "Listen from where you read" (v2.8.0 B3b): the server's reading row and the map.
let mockReading: ReadingProgress | null = null;
let mockReadalongMap: ReadalongMap | undefined;
const mockReadingArgs = jest.fn();
const mockReadalongArgs = jest.fn();
// Track W's offer (Sync v2), standing in for the device id and mirror reads.
let mockListeningOffer: PlaceOffer | null | undefined = null;
jest.mock('@/components/book/listening-offer', () => ({
  ...jest.requireActual('@/components/book/listening-offer'),
  useListeningOffer: () => mockListeningOffer,
}));
let mockLibraries: { id: number; name: string }[] | undefined = [{ id: 1, name: 'Fiction' }];
jest.mock('@/components/podcasts/episode-page', () => ({
  EpisodePage: ({ path }: { path: string }) => {
    const { Text } = jest.requireActual('react-native');
    return <Text>{`Episode page for ${path}`}</Text>;
  },
}));
// The book as a list this device kept names it (`listedBook`), for a server that is down.
let mockListed: Partial<Book> | undefined;
const mockListedArgs = jest.fn();
jest.mock('@/api/hooks', () => ({
  ...jest.requireActual('@/api/hooks'),
  listedBook: (...args: unknown[]) => {
    mockListedArgs(...args);
    return mockListed;
  },
  useIsPodcastLibrary: () => mockPodcastLibrary,
  useBook: (...args: unknown[]) => {
    mockBookArgs(...args);
    return {
      data: mockBook,
      isLoading: mockBookLoading,
      isPaused: mockBookPaused,
      error: mockBookError,
      refetch: mockRefetch,
    };
  },
  useChapters: () => ({ data: mockChapters, isLoading: false }),
  useLibraries: () => ({ data: mockLibraries }),
  useCapability: (flag: string) => mockCaps[flag] ?? false,
  useServerInfo: () => ({ data: { capabilities: mockCaps, bridge: mockBridge }, isError: false }),
  useBridgeJobs: (
    _l: number,
    _p: string,
    opts: { enabled: boolean; select?: (jobs: BridgeJob[]) => unknown },
  ) =>
    opts.enabled
      ? { data: opts.select ? opts.select(mockJobs) : mockJobs, isSuccess: true }
      : { data: undefined, isSuccess: false },
  useBookMeta: (...args: unknown[]) => {
    mockMetaArgs(...args);
    return { data: mockMeta, isPaused: mockMetaPaused };
  },
  useBookProgress: (...args: unknown[]) => {
    mockProgressArgs(...args);
    return { data: mockProgressPending ? undefined : mockProgress, isPending: mockProgressPending };
  },
  useServerReadingProgress: (...args: unknown[]) => {
    mockReadingArgs(...args);
    return { data: args[3] ? mockReading : undefined };
  },
  useReadalong: (...args: unknown[]) => {
    mockReadalongArgs(...args);
    return { data: (args[2] as { enabled: boolean }).enabled ? mockReadalongMap : undefined };
  },
  useFavourites: () => ({ data: [] }),
  useToggleFavourite: (cid?: string) => {
    mockFavouriteCid(cid);
    return { mutate: jest.fn() };
  },
  useQueue: () => ({ data: undefined }),
  useRating: () => ({ data: null }),
  useMyRatings: () => ({ data: [], isError: false }),
  useSetRating: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock('@/api/provider', () => ({
  queryClient: new (jest.requireActual('@tanstack/react-query').QueryClient)(),
  useOptionalApi: () => null,
  // The route's scope ('' for a link without `?connection=`) falls back to the default.
  useCid: (id?: string) => id ?? (mockScope || 'home'),
  useScopedCid: () => mockScope,
}));
jest.mock('@/components/layout/content-scope', () => ({
  ContentScope: ({ children }: { children: ReactNode }) => children,
}));

let mockLayout: LayoutClass = 'desktop';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));

jest.mock('@/playback/store', () =>
  // `require` because a jest.mock factory is hoisted above every import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/player-store-mock').createPlayerStoreMock(),
);

const mockStartBook = jest.fn((..._args: unknown[]) => Promise.resolve());
jest.mock('@/components/player/use-play-book', () => ({
  usePlayBook: () => mockStartBook,
}));

let mockBookmarks: Bookmark[] = [];
const mockAnnotationsFor = jest.fn();
jest.mock('@/components/player/use-playing-pins', () => {
  const actual = jest.requireActual('@/components/player/use-playing-pins');
  return {
    ...actual,
    useBookAnnotations: (target: unknown) => {
      mockAnnotationsFor(target);
      return { bookmarks: mockBookmarks, notes: [], pins: actual.pinsOf(mockBookmarks, []) };
    },
  };
});

// Sections with their own data and tests.
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));
jest.mock('@/components/library/book-versions', () => ({ BookVersions: () => null }));
jest.mock('@/components/house/in-the-house-card', () => ({
  InTheHouseCard: ({ libraryId, path }: { libraryId: number; path: string }) => {
    const { Text } = jest.requireActual('react-native');
    return <Text>{`In the house: ${libraryId}/${path}`}</Text>;
  },
}));
jest.mock('@/components/library/bookmarks-section', () => ({ BookmarksSection: () => null }));
jest.mock('@/components/library/history-section', () => ({ HistorySection: () => null }));
jest.mock('@/components/library/notes-section', () => ({ NotesSection: () => null }));
jest.mock('@/components/library/download-control', () => ({
  DownloadControl: () => null,
  DownloadProgress: () => null,
}));
jest.mock('@/components/library/books/book-actions', () => ({
  BookActionsMenu: ({ trigger }: { trigger: ReactElement }) => trigger,
}));
jest.mock('@/components/library/use-queue-actions', () => ({
  useQueueActions: () => ({ supported: false }),
  findQueued: () => undefined,
}));
// The timeline's gesture needs the native runtime; its own suite covers it.
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('@/components/player/mini-player', () => ({ useMiniPlayerInset: () => 0 }));
const mockIsDownloaded = jest.fn((_cid: string, _libraryId: number, _path: string) => false);
jest.mock('@/downloads/store', () => ({
  useIsDownloaded: (cid: string, libraryId: number, path: string) =>
    mockIsDownloaded(cid, libraryId, path),
  useDownloadedEbook: () => undefined,
  useDownloadedReadalong: () => undefined,
  useDownloads: (select: (s: object) => unknown) => select({ supported: true }),
}));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));

/* eslint-disable import/first */
import { ApiError } from '@/api/client';
import { qk } from '@/api/hooks';
import { useReachability } from '@/api/reachability';
import { ADMIN, bridgeJob } from '@/testing/bridge-fixtures';
import { mockQueue, playerStoreMock } from '@/testing/player-store-mock';
import { useLibraryNames } from '@/stores/library-names';
import { useSession } from '@/stores/session';

import { BookScreen } from './book-page';
/* eslint-enable import/first */

const player = playerStoreMock();
const mockPlayBook = jest.fn((..._args: unknown[]) => Promise.resolve());

const BOOK: Book = {
  id: 1,
  library_id: 1,
  rel_path: 'Author/Book',
  is_folder: true,
  title: 'The Way of Kings',
  author: 'Brandon Sanderson',
  series: 'The Stormlight Archive',
  series_index: 1,
  narrator: 'Michael Kramer',
  duration: 3000,
  format: 'm4b',
  size: 30_000_000,
  codec: 'aac',
  published: '2010',
};

const CHAPTERS: ChaptersResponse = {
  library_id: 1,
  path: 'Author/Book',
  duration: 3000,
  is_folder: true,
  codec: 'aac',
  files: [
    { rel_path: 'Author/Book/book.m4b', seq: 0, duration: 3000, format: 'm4b', size: 30_000_000 },
  ],
  chapters: [0, 1000, 2000].map((start, i) => ({
    index: i,
    title: ['Prelude', 'Stormblessed', 'Honor Is Dead'][i],
    file_index: 0,
    file_path: 'Author/Book/book.m4b',
    start,
    end: start + 1000,
    book_offset: start,
  })),
};

const progressAt = (position: number, finished = false): Progress => ({
  library_id: 1,
  path: 'Author/Book',
  position,
  duration: 3000,
  finished,
  playback_speed: 1.25,
  version: 0,
  device_id: 'd',
  updated_at: '2026-10-01T00:00:00Z',
  ...(finished ? { finished_at: '2026-10-03T09:00:00Z' } : {}),
});

const THIS_BOOK = {
  connectionId: 'home',
  libraryId: 1,
  path: 'Author/Book',
  queue: mockQueue({ chapters: CHAPTERS.chapters, total: 3000 }),
};

/** Every test's query clients, emptied once its pages are gone. */
let clients: QueryClient[] = [];
/** A query client for one render. gcTime Infinity: an entry left behind holds no
 * five-minute collection timer, which kept the suite from exiting (fe#160); the map's own
 * short one goes with the client (`afterEach`). */
const testClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  clients.push(client);
  return client;
};
afterEach(async () => {
  await cleanup();
  for (const client of clients) client.clear();
  clients = [];
});

/** Renders the page and, for a measured width, lays it out at that width (the page
 * starts at 0, "not measured", which trusts the layout class). */
async function mountAt(layout: LayoutClass, width?: number, client = testClient()) {
  mockLayout = layout;
  await mountWithPortal(
    <QueryClientProvider client={client}>
      <BookScreen />
    </QueryClientProvider>,
  );
  if (width !== undefined) {
    await fireEvent(screen.getByTestId('book-page'), 'layout', {
      nativeEvent: { layout: { width, height: 900 } },
    });
  }
}

beforeEach(() => {
  mockParams = { libraryId: '1', path: ['Author', 'Book'] };
  mockBook = BOOK;
  mockPodcastLibrary = false;
  mockReading = null;
  mockReadalongMap = undefined;
  mockReadingArgs.mockClear();
  mockReadalongArgs.mockClear();
  mockListeningOffer = null;
  mockLibraries = [{ id: 1, name: 'Fiction' }];
  useLibraryNames.setState({ names: {} });
  mockBookLoading = false;
  mockBookError = null;
  mockBookPaused = false;
  mockDeviceOnline = true;
  mockBookArgs.mockClear();
  mockChapters = CHAPTERS;
  mockProgress = null;
  mockProgressPending = false;
  mockMeta = undefined;
  mockMetaPaused = false;
  mockCaps = {};
  mockBridge = undefined;
  mockJobs = [];
  mockMetaArgs.mockClear();
  mockProgressArgs.mockClear();
  mockFavouriteCid.mockClear();
  mockScope = 'home';
  mockSetParams.mockClear();
  mockRouterSetParams.mockClear();
  mockListed = undefined;
  mockListedArgs.mockClear();
  useReachability.setState({ online: {} });
  mockBookmarks = [];
  mockPush.mockClear();
  mockStartBook.mockClear();
  mockPlayBook.mockClear();
  player.reset();
  player.clearSpies();
  player.patch({ playBook: mockPlayBook } as never);
  useSession.setState({
    connections: [{ id: 'home', name: 'Hearthside', serverUrl: 'https://h', token: 't' }],
  } as never);
});

// Bridge Phase 2d-1: an episode gets its own page at the same link.
describe('book page, a podcast episode', () => {
  it('renders the episode page for an item that is an episode', async () => {
    mockBook = {
      ...BOOK,
      episode: {
        show_path: 'Author',
        published: null,
        season: null,
        episode: null,
        episode_type: 'full',
        explicit: false,
        downloaded: true,
        duration_source: 'file',
        removed: false,
      },
    };
    await mountAt('desktop');
    expect(screen.getByText('Episode page for Author/Book')).toBeTruthy();
    expect(screen.queryByTestId('book-page')).toBeNull();
  });

  it('renders it for any item of a podcast library, before the item is in', async () => {
    mockPodcastLibrary = true;
    mockBook = undefined;
    mockBookLoading = true;
    await mountAt('desktop');
    expect(screen.getByText('Episode page for Author/Book')).toBeTruthy();
  });

  it('keeps the book page for a book', async () => {
    await mountAt('desktop');
    expect(screen.queryByText(/Episode page/)).toBeNull();
    expect(screen.getByTestId('book-page')).toBeTruthy();
  });
});

// CONNECT-03: a book that did not load because the session ended is the sign-in state.
describe('book page, signed out', () => {
  it('shows the sign-in state, and no Retry, when the session ended', async () => {
    useSession.setState({
      connections: [
        {
          id: 'home',
          name: 'Hearthside',
          serverUrl: 'https://h',
          token: 't',
          needsReconnect: 'auth',
        },
      ],
    } as never);
    mockBook = undefined;
    await mountAt('desktop');
    expect(screen.getByText('Sign in again to Hearthside')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(screen.queryByText('Could not load this book.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  // The book is asked again when the page opens and held for the network: the session
  // has still ended, and the page will not show once the server answers.
  it('keeps the sign-in state while the book waits for the network', async () => {
    useSession.setState({
      connections: [
        {
          id: 'home',
          name: 'Hearthside',
          serverUrl: 'https://h',
          token: 't',
          needsReconnect: 'auth',
        },
      ],
    } as never);
    mockBook = undefined;
    mockBookPaused = true;
    await mountAt('desktop');
    expect(screen.getByText('Sign in again to Hearthside')).toBeTruthy();
    expect(screen.queryByText("You're offline")).toBeNull();
  });

  it('keeps the error with a Retry while signed in', async () => {
    mockBook = undefined;
    await mountAt('desktop');
    expect(screen.getByText('Could not load this book.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

// A book not read yet is held for the network: the page said "Could not load" with a Retry
// that could not work. A downloaded book's page is seeded, so it never gets here.
describe('book page, offline with the book not read', () => {
  it('says offline, with no Retry, while the book waits for the network', async () => {
    mockBook = undefined;
    mockBookPaused = true;
    await mountAt('desktop');
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(
      screen.getByText(
        "This page shows once its server answers. Books you've downloaded are in Downloads.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Could not load this book.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('says offline, with no Retry, when it failed with no network on the device', async () => {
    mockDeviceOnline = false;
    mockBook = undefined;
    mockBookError = new TypeError('Network request failed');
    await mountAt('desktop');
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('keeps the error with a Retry when it failed with a network on the device', async () => {
    mockBook = undefined;
    mockBookError = new TypeError('Network request failed');
    await mountAt('desktop');
    expect(screen.queryByText("You're offline")).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  // fe#603: reloaded while its server was down, the page said "Could not load this book."
  // with a Retry, and the book shown a moment before was gone.
  it("says its server isn't answering, keeping the book as a list named it", async () => {
    useReachability.setState({ online: { home: false } });
    mockBook = undefined;
    mockBookError = new TypeError('Network request failed');
    mockListed = {
      library_id: 1,
      rel_path: 'Author/Book',
      title: 'The Way of Kings',
      author: 'Brandon Sanderson',
    };
    await mountAt('desktop');
    expect(mockListedArgs).toHaveBeenCalledWith('home', 1, 'Author/Book');
    expect(screen.getByTestId('kept-book')).toBeTruthy();
    expect(screen.getByRole('header', { name: 'The Way of Kings' })).toBeTruthy();
    expect(screen.getByText("Hearthside isn't answering")).toBeTruthy();
    expect(
      screen.getByText(
        'This is the last copy we had. The page loads again once the server answers.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Could not load this book.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it("says its server isn't answering with no copy of the book on this device", async () => {
    useReachability.setState({ online: { home: false } });
    mockBook = undefined;
    mockBookError = new TypeError('Network request failed');
    await mountAt('desktop');
    expect(screen.queryByTestId('kept-book')).toBeNull();
    expect(screen.getByText("Hearthside isn't answering")).toBeTruthy();
    expect(screen.getByText('This page loads again once the server answers.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it("keeps the server's refusal (not in the library) when the device has since gone offline", async () => {
    mockDeviceOnline = false;
    mockBook = undefined;
    mockBookError = new ApiError(404, 'not found');
    await mountAt('desktop');
    expect(screen.queryByText("You're offline")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('shows a book it holds, whatever the network', async () => {
    mockDeviceOnline = false;
    mockBookPaused = true;
    await mountAt('desktop');
    expect(screen.queryByText("You're offline")).toBeNull();
    expect(screen.getByTestId('book-page')).toBeTruthy();
  });
});

// CONNECT-13: a book the server answers 404, 403 or 400 for isn't in the library; Retry
// can't help. frontend#129: a link that can't name a book asks nothing.
describe('a book that is not in the library', () => {
  it.each([404, 403, 400])('shows not-in-library with Back and Home for a %i', async (status) => {
    mockBook = undefined;
    mockBookError = new ApiError(status, 'nope');
    await mountAt('desktop');
    expect(screen.getByText("This book isn't in the library")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Go to Home' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  // A proxy in front of the server turned the read away (fe#295): it says nothing of the
  // book, and Retry gets past once the proxy headers are fixed.
  it("never reads a proxy's 403 as not in the library", async () => {
    mockBook = undefined;
    mockBookError = new ApiError(403, 'Forbidden', undefined, undefined, true);
    await mountAt('desktop');
    expect(screen.queryByText("This book isn't in the library")).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it.each([
    ['a library id that is not a number', { libraryId: 'abc', path: 'Author/Book' }],
    ['no path', { libraryId: '1' }],
  ])('asks nothing for %s', async (_name, params) => {
    mockParams = params;
    await mountAt('desktop');
    expect(screen.getByText("This book isn't in the library")).toBeTruthy();
    expect(mockBookArgs).not.toHaveBeenCalled();
  });
});

// A link without `?connection=` is the default server's book, never a blank page.
describe('book page without a connection param', () => {
  it("acts on the default server's book", async () => {
    mockScope = '';
    await mountAt('desktop');
    expect(screen.getByTestId('book-page')).toBeTruthy();
    expect(mockFavouriteCid).toHaveBeenCalledWith('home');
    expect(mockFavouriteCid).not.toHaveBeenCalledWith('');
  });
});

// frontend#130: path is the identity (CROSS-REPO section 1).
describe('book page, a track file path', () => {
  it("moves the route to the book's path before any place is read under the file's", async () => {
    mockParams = { libraryId: '1', path: 'Author/Book/book.m4b' };
    mockProgress = progressAt(1500);
    await mountAt('desktop');
    expect(mockSetParams).toHaveBeenCalledWith({ path: 'Author/Book' });
    expect(mockRouterSetParams).not.toHaveBeenCalled();
    expect(screen.queryByTestId('book-page')).toBeNull();
    expect(mockProgressArgs).not.toHaveBeenCalled();

    // The route now names the book: the page, with the book's place.
    mockParams = { libraryId: '1', path: 'Author/Book' };
    await screen.rerender(
      <QueryClientProvider client={testClient()}>
        <BookScreen />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('book-page')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume chapter 2' })).toBeTruthy();
    expect(mockProgressArgs.mock.calls.every(([, path]) => path === 'Author/Book')).toBe(true);
    expect(mockSetParams).toHaveBeenCalledTimes(1);
  });

  it('asks for no place under the file path while the item is still on its way', async () => {
    mockParams = { libraryId: '1', path: 'Author/Book/book.m4b' };
    mockBook = undefined;
    mockBookLoading = true;
    await mountAt('desktop');
    expect(mockProgressArgs).toHaveBeenCalled();
    expect(mockProgressArgs.mock.calls.every(([, , enabled]) => enabled === false)).toBe(true);
  });

  it('leaves the route alone for the book path', async () => {
    await mountAt('desktop');
    expect(mockSetParams).not.toHaveBeenCalled();
    expect(screen.getByTestId('book-page')).toBeTruthy();
  });

  // fe#604: another spelling of the book's own path opened the right book, but its crumbs
  // read "Books > Author > .. > Author > Book" and the address kept the odd spelling.
  it.each([
    'Author/../Author/Book',
    'Author//Book',
    '/Author/Book',
    'Author/./Book/',
    'Author/Book/../Book/book.m4b',
  ])("moves %s to the book's rel_path", async (spelling) => {
    mockParams = { libraryId: '1', path: spelling };
    await mountAt('desktop');
    expect(mockSetParams).toHaveBeenCalledWith({ path: 'Author/Book' });
    expect(screen.queryByTestId('book-page')).toBeNull();
  });

  it.each([
    // Another book's folder spelled through this one's: the server answered another book.
    'Other/../Elsewhere/Book',
    // Not this book at all once cleaned (a path that leaves the library stays as it is).
    '../Author/Book',
  ])('leaves %s alone when it is no spelling of the book it got', async (spelling) => {
    mockParams = { libraryId: '1', path: spelling };
    await mountAt('desktop');
    expect(mockSetParams).not.toHaveBeenCalled();
  });
});

// server#193: the browse row opened a folder the scan had not reached (`pending_book`),
// and this page's read indexed it, so the listing that flagged it is read again.
describe('book page, a folder the scan had not reached', () => {
  const listing = (pending: boolean): InfiniteData<Listing> => ({
    pageParams: [0],
    pages: [
      {
        path: 'Author',
        entries: [
          {
            name: 'Book',
            path: 'Author/Book',
            is_dir: true,
            is_audio: false,
            size: 0,
            mod_time: 0,
            ...(pending ? { pending_book: true } : { is_book: true }),
          },
        ],
        total: 1,
        offset: 0,
      },
    ],
  });

  it('marks the listing that flagged it stale, so going back shows its title', async () => {
    const client = testClient();
    client.setQueryData(qk.browse('home', 1, 'Author'), listing(true));
    await mountAt('desktop', undefined, client);
    expect(client.getQueryState(qk.browse('home', 1, 'Author'))?.isInvalidated).toBe(true);
  });

  it('leaves a listing alone that already held the book', async () => {
    const client = testClient();
    client.setQueryData(qk.browse('home', 1, 'Author'), listing(false));
    await mountAt('desktop', undefined, client);
    expect(client.getQueryState(qk.browse('home', 1, 'Author'))?.isInvalidated).toBe(false);
  });
});

describe('book page primary action', () => {
  it('says Resume chapter N for a book in progress, and plays it through the one play path', async () => {
    mockProgress = progressAt(1500);
    await mountAt('desktop');
    // 1500 s is in the second of three chapters.
    await fireEvent.press(screen.getByRole('button', { name: 'Resume chapter 2' }));
    expect(mockStartBook).toHaveBeenCalledWith(
      { connectionId: 'home', libraryId: 1, path: 'Author/Book' },
      { toggle: true },
    );
    expect(screen.queryByText('Listen')).toBeNull();
  });

  it('gives each listening figure a row of its own under large text', async () => {
    mockProgress = progressAt(1500);
    await mountAt('desktop');
    expect(screen.getByTestId('book-listening-speed').props.className).toContain('w-1/2');
    try {
      await setFontScale(2);
      expect(screen.getByTestId('book-listening-speed').props.className).toContain('w-full');
      expect(screen.getByTestId('book-listening-speed').props.className).not.toContain('w-1/2');
    } finally {
      await setFontScale(1);
    }
  });

  it('highlights the playing file when the chapter offsets tie', async () => {
    const files = ['p1', 'p2'].map((rel_path, seq) => ({
      ...CHAPTERS.files[0],
      rel_path,
      seq,
      duration: 0,
    }));
    const chapters = files.map((f, i) => ({
      ...CHAPTERS.chapters[i],
      file_path: f.rel_path,
      start: 0,
      book_offset: 0,
    }));
    mockChapters = { ...CHAPTERS, files, chapters };
    // The player names p2. Its chapter number in the partial queue can differ from the page's.
    player.patch({
      nowPlaying: {
        ...THIS_BOOK,
        queue: { total: 3000, chapters: [{ ...chapters[1], index: 0 }] },
      },
      bookPosition: 15,
      snapshot: { ...player.usePlayer.getState().snapshot, state: 'paused' },
    });
    await mountAt('desktop');
    expect(screen.getByRole('button', { name: 'Resume chapter 2' })).toBeTruthy();
  });

  // #348: the saved place's file names the row only while the place shown is the saved one;
  // a live place (the book still holds the player while another loads) is not in it.
  it('never reads the saved file place against a live place that moved on from it', async () => {
    const files = [
      ['p1', 1000],
      ['p2', 0],
      ['p3', 2000],
    ].map(([rel_path, duration], seq) => ({
      ...CHAPTERS.files[0],
      rel_path: rel_path as string,
      seq,
      duration: duration as number,
    }));
    // p2's length is unknown: its chapter and p3's both start at 1000.
    const chapters = files.map((f, i) => ({
      ...CHAPTERS.chapters[i],
      file_path: f.rel_path,
      start: 0,
      book_offset: i === 0 ? 0 : 1000,
    }));
    mockChapters = { ...CHAPTERS, files, chapters };
    mockProgress = { ...progressAt(1500), file: { path: 'p3', pos: 500 } } as never;
    player.patch({
      nowPlaying: { ...THIS_BOOK, queue: { total: 3000, chapters } },
      loadingBook: 'home:1:Author/Other',
      bookPosition: 1200,
      snapshot: { ...player.usePlayer.getState().snapshot, state: 'paused' },
    });
    await mountAt('desktop');
    // 1200 s live: the first of the chapters at 1000 (p2's), not p3's from the saved place.
    expect(screen.getByRole('button', { name: 'Resume chapter 2' })).toBeTruthy();
  });

  it('says Pause while this book plays, and never restarts it', async () => {
    mockProgress = progressAt(1500);
    player.patch({
      nowPlaying: THIS_BOOK as never,
      bookPosition: 1600,
      snapshot: { ...player.usePlayer.getState().snapshot, state: 'playing' },
    });
    // 1024 less a 360 Up next drawer.
    await mountAt('desktop', 664);
    await fireEvent.press(screen.getByRole('button', { name: 'Pause' }));
    // The play path toggles the loaded book in place.
    expect(mockStartBook).toHaveBeenCalledWith(expect.anything(), { toggle: true });
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  // Another device (or the other app on this phone) moved the saved place on while this
  // one held the book loaded and paused. The press toggles the loaded book in place, so
  // it plays from the PLAYER's place: the button and the hero must name that one, as the
  // time left beside them already does, not the higher saved one.
  it('names the loaded book by the place a press plays from, not a further saved one', async () => {
    mockProgress = progressAt(2500);
    player.patch({
      nowPlaying: THIS_BOOK as never,
      bookPosition: 500,
      snapshot: { ...player.usePlayer.getState().snapshot, state: 'paused' },
    });
    await mountAt('desktop');
    expect(screen.getByRole('button', { name: 'Resume chapter 1' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resume chapter 3' })).toBeNull();
  });

  // fe#644: the page reads the loaded book's place again (`reread`) only while it is paused.
  const rereadOf = () => (mockProgressArgs.mock.lastCall?.[4] as { reread?: boolean })?.reread;

  it.each([
    ['paused', true],
    ['playing', false],
  ])("reads the loaded book's place again on opening while %s: %s", async (state, reread) => {
    player.patch({ nowPlaying: THIS_BOOK as never, bookPosition: 500 });
    player.setPlayState(state);
    await mountAt('desktop');
    expect(rereadOf()).toBe(reread);
  });

  it('keeps the cached place of a book not loaded', async () => {
    await mountAt('desktop');
    expect(rereadOf()).toBe(false);
  });

  it('offers a new book from the start and a finished one again, with its date and stars', async () => {
    await mountAt('tablet');
    expect(screen.getByRole('button', { name: 'Start listening' })).toBeTruthy();

    mockProgress = progressAt(3000, true);
    mockCaps = { ratings: true };
    await mountAt('tablet');
    expect(screen.getByRole('button', { name: 'Listen again' })).toBeTruthy();
    expect(screen.getByText(/^Finished (3 Oct|Oct 3)$/)).toBeTruthy();
    expect(screen.getAllByRole('radio')).toHaveLength(5);
  });
});

// v2.8.0 B3b: one place offer under the actions, Track W's or the reading place's.
describe('book page, listen from where you read', () => {
  const READ_BOOK: Book = {
    ...BOOK,
    ebook: { path: 'Author/Book/book.epub', size: 1000 },
    readalong: { state: 'ready', generated_at: '2026-12-01T00:00:00Z' },
  };
  const MAP: ReadalongMap = {
    format: 'audiosilo-readalong/v1',
    ebook: { file: 'book.epub', sha256: 'f'.repeat(64) },
    audio: { duration: 3000, files: [] },
    granularity: 'sentence',
    generator: { name: 'audiosilo-bridge', version: '0.8.0' },
    generated_at: '2026-12-01T00:00:00Z',
    coverage: { text: 1, audio: 1 },
    sections: [
      {
        href: 'c1.xhtml',
        spans: [
          { cfi: 'epubcfi(/6/4!/4/2/2,/1:0,/1:40)', start: 10, end: 20 },
          { cfi: 'epubcfi(/6/42!/4/2/26,/1:600,/1:700)', start: 1250, end: 1260 },
        ],
      },
    ],
  };
  const KOBO: ReadingProgress = {
    library_id: 1,
    path: 'Author/Book',
    cfi: 'epubcfi(/6/42!/4/2/26/1:650)',
    progression: 0.45,
    version: 4,
    device_id: 'reader:41',
    device_name: 'Kobo Clara',
    updated_at: '2026-12-16T10:00:00Z',
    source: 'koreader',
  };

  // Whether the page ever asked for the read-along map.
  const mapAsked = () =>
    mockReadalongArgs.mock.calls.some((call) => (call[2] as { enabled?: boolean }).enabled);

  beforeEach(() => {
    mockBook = READ_BOOK;
    mockCaps = { readalong: true, ebooks: true };
    mockProgress = progressAt(600);
    mockReading = KOBO;
    mockReadalongMap = MAP;
  });

  it('offers the sentence the e-reader is at, and Listen from there plays it', async () => {
    await mountAt('desktop');
    expect(
      await screen.findByText('Your e-reader (Kobo Clara) is further: Chapter 2, 4:10'),
    ).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Listen from there: Chapter 2, 4:10'));
    expect(mockStartBook).toHaveBeenCalledWith(
      { connectionId: 'home', libraryId: 1, path: 'Author/Book' },
      { at: { position: 1250 } },
    );
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  // fe#470: asked with the same arguments, so under one query key (one request for both).
  it('asks the Read button and the offer of one reading row', async () => {
    await mountAt('desktop');
    expect(await screen.findByRole('button', { name: 'Read the ebook · 45%' })).toBeTruthy();
    expect(await screen.findByTestId('listen-from-reading')).toBeTruthy();
    const asked = mockReadingArgs.mock.calls
      .filter((args) => args[3])
      .map((args) => args.slice(0, 3));
    expect(new Set(asked.map((args) => JSON.stringify(args)))).toEqual(
      new Set([JSON.stringify([1, 'Author/Book', 'home'])]),
    );
  });

  it('names the chapter by its offset in the files, not the server book_offset', async () => {
    // The server's offsets drifted (1200 for a chapter its file starts at 1000): the place
    // is named where a press plays from, 250 s into Chapter 2.
    mockChapters = {
      ...CHAPTERS,
      chapters: CHAPTERS.chapters.map((ch, i) => ({ ...ch, book_offset: [0, 1200, 2000][i] })),
    };
    await mountAt('desktop');
    expect(
      await screen.findByText('Your e-reader (Kobo Clara) is further: Chapter 2, 4:10'),
    ).toBeTruthy();
  });

  it("shows Track W's line instead, and reads no map", async () => {
    mockCaps = { ...mockCaps, listening_sync: true };
    mockProgress = { ...progressAt(600), version: 2, device_id: 'watch', device_name: 'Watch' };
    mockListeningOffer = { position: 2100, deviceName: 'Watch', key: 'watch|t' };
    await mountAt('desktop');
    expect(screen.getByTestId('listening-offer')).toBeTruthy();
    expect(screen.getByText('On Watch: Chapter 3, 1:40')).toBeTruthy();
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', false);
    expect(mockReadalongArgs).toHaveBeenLastCalledWith(
      1,
      'Author/Book',
      expect.objectContaining({ enabled: false }),
      'home',
    );
  });

  it('offers a place further on in the audio though its progression reads as behind', async () => {
    // Listening a third of the way through the audio, the e-reader 10% through the pages
    // (back matter, or audio of part of the book): the map puts the place at 1250 s.
    mockProgress = progressAt(1000);
    mockReading = { ...KOBO, cfi: 'epubcfi(/6/42!/4/2/26/1:620)', progression: 0.1 };
    await mountAt('desktop');
    expect(
      await screen.findByText('Your e-reader (Kobo Clara) is further: Chapter 2, 4:10'),
    ).toBeTruthy();
  });

  it('reads a place behind the listening one off the map once, and never offers it', async () => {
    // A CFI of its own: `useMapNotes` outlives each test's page.
    mockProgress = progressAt(2400);
    mockReading = { ...KOBO, cfi: 'epubcfi(/6/42!/4/2/26/1:610)' };
    await mountAt('desktop');
    expect(mapAsked()).toBe(true);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
    // The page again later, the same reading row standing: no map read again.
    await screen.unmount();
    mockReadalongArgs.mockClear();
    await mountAt('desktop');
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', true);
    expect(mapAsked()).toBe(false);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it('reads a place before the first sentence off the map once, and never offers it', async () => {
    // The e-reader at the front matter: the map has no time there (`timeAtCfi` undefined),
    // and that answer is kept like any other.
    mockReading = { ...KOBO, cfi: 'epubcfi(/6/2!/4/2/1:0)', progression: 0.01 };
    await mountAt('desktop');
    expect(mapAsked()).toBe(true);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
    await screen.unmount();
    mockReadalongArgs.mockClear();
    await mountAt('desktop');
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', true);
    expect(mapAsked()).toBe(false);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it('asks nothing for a finished book', async () => {
    mockProgress = progressAt(3000, true);
    await mountAt('desktop');
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', false);
    expect(mapAsked()).toBe(false);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it('never fetches the map when listening is newer than reading', async () => {
    mockProgress = { ...progressAt(600), updated_at: '2026-12-16T11:00:00Z' };
    await mountAt('desktop');
    expect(mapAsked()).toBe(false);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it('offers nothing within 30 s of the listening place', async () => {
    mockProgress = progressAt(1230);
    await mountAt('desktop');
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it('asks nothing of a server without readalong, nor for a map not ready', async () => {
    mockCaps = { ebooks: true };
    await mountAt('desktop');
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', false);
    mockCaps = { readalong: true, ebooks: true };
    mockBook = { ...READ_BOOK, readalong: { state: 'stale' } };
    await mountAt('desktop');
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', false);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it('asks no map again for a reading place already placed on it', async () => {
    await mountAt('desktop');
    expect(
      await screen.findByText('Your e-reader (Kobo Clara) is further: Chapter 2, 4:10'),
    ).toBeTruthy();
    // The page again later, with a client of its own (its map collected meanwhile).
    await screen.unmount();
    mockReadalongArgs.mockClear();
    await mountAt('desktop');
    expect(
      await screen.findByText('Your e-reader (Kobo Clara) is further: Chapter 2, 4:10'),
    ).toBeTruthy();
    expect(mapAsked()).toBe(false);
  });

  it('asks nothing while the listening place is still on its way', async () => {
    mockProgressPending = true;
    await mountAt('desktop');
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', false);
    expect(mapAsked()).toBe(false);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it("asks nothing while Track W's offer is not known yet", async () => {
    mockListeningOffer = undefined;
    await mountAt('desktop');
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', false);
    expect(mapAsked()).toBe(false);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it('keeps a pressed offer answered when its line comes back after a play', async () => {
    await mountAt('desktop');
    await fireEvent.press(await screen.findByLabelText('Listen from there: Chapter 2, 4:10'));
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
    // Played (the line unmounts), then paused before the place was read again: the same
    // offer stands, and stays answered.
    await act(async () => {
      player.usePlayer.setState({
        nowPlaying: THIS_BOOK as never,
        bookPosition: 600,
        snapshot: { ...player.usePlayer.getState().snapshot, state: 'playing' },
      });
    });
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', false);
    await act(async () => {
      player.setPlayState('paused');
    });
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', true);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });

  it('asks nothing while the book plays', async () => {
    player.patch({
      nowPlaying: THIS_BOOK as never,
      bookPosition: 600,
      snapshot: { ...player.usePlayer.getState().snapshot, state: 'playing' },
    });
    await mountAt('desktop');
    expect(mockReadingArgs).toHaveBeenLastCalledWith(1, 'Author/Book', 'home', false);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });
});

describe('book page tabs', () => {
  // The Bookmarks and Notes tabs read and write their entries under the route's path; the
  // tab counts and the pins must read the same ones, or an add there never moves them.
  it("counts and pins the annotations under the route's path, not the book's rel_path", async () => {
    mockBook = { ...BOOK, rel_path: 'Author/Book/' };
    await mountAt('desktop');
    expect(mockAnnotationsFor).toHaveBeenLastCalledWith({
      connectionId: 'home',
      libraryId: 1,
      path: 'Author/Book',
    });
  });

  it("reads the download under the book's rel_path, the key the download was kept under", async () => {
    mockBook = { ...BOOK, rel_path: 'Author/Book/' };
    await mountAt('desktop');
    expect(mockIsDownloaded).toHaveBeenLastCalledWith('home', 1, 'Author/Book/');
  });
});

describe('book page aside', () => {
  it("keeps the book's description and explains why its community details are missing offline", async () => {
    mockCaps = { metadata: true };
    mockMetaPaused = true;
    mockBook = { ...BOOK, description: 'Description from the library' };
    await mountAt('desktop');
    expect(screen.getByText('Description from the library')).toBeTruthy();
    expect(screen.getByText(/offline.*community details/i)).toBeTruthy();
  });

  it('asks the In the house card about this book', async () => {
    await mountAt('desktop');
    expect(screen.getByText('In the house: 1/Author/Book')).toBeTruthy();
  });

  // server#241: the item's other recordings of the work, each opening its own page.
  it('lists the other recordings the item names, and none for an older server', async () => {
    await mountAt('desktop');
    expect(screen.queryByText('Other recordings in your library')).toBeNull();
    mockBook = {
      ...BOOK,
      work_id: 'w_wok',
      other_recordings: [
        {
          ...BOOK,
          rel_path: 'Author/Book (Graphic Audio)',
          narrator: 'A Full Cast',
          duration: 7200,
        },
      ],
    };
    await mountAt('desktop');
    expect(screen.getByText('Other recordings in your library')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Read by A Full Cast, 2h' }));
    expect(mockPush).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ libraryId: '1', path: 'Author/Book (Graphic Audio)' }),
      }),
    );
  });
});

describe('book page hero', () => {
  it("shows the listener's place: percent, chapter and time left at the book's speed", async () => {
    mockProgress = progressAt(1500);
    await mountAt('desktop');
    expect(screen.getByText('50%')).toBeTruthy();
    expect(screen.getByText(/ · Chapter 2 of 3$/)).toBeTruthy();
    // 1500 s left at 1.25x is 20 minutes.
    expect(screen.getByText('20m left at 1.25×')).toBeTruthy();
  });

  it('opens the series, the author and the narrator from the eyebrow and byline', async () => {
    mockCaps = { browse_people: true };
    await mountAt('desktop');
    await fireEvent.press(
      screen.getByRole('link', { name: 'Open the series The Stormlight Archive' }),
    );
    await fireEvent.press(screen.getByRole('link', { name: 'Books by Brandon Sanderson' }));
    await fireEvent.press(screen.getByRole('link', { name: 'Books read by Michael Kramer' }));
    const paths = mockPush.mock.calls.map(([h]) => (h as { pathname: string }).pathname);
    expect(paths).toEqual(['/series', '/author', '/narrator']);
  });

  it('opens each series a book is in from its own part of the eyebrow', async () => {
    mockBook = {
      ...BOOK,
      series_list: [
        { name: 'The Stormlight Archive', position: 1 },
        { name: 'The Cosmere', position: 4 },
      ],
    };
    await mountAt('desktop');
    await fireEvent.press(screen.getByRole('link', { name: 'Open the series The Cosmere' }));
    expect(mockPush).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pathname: '/series',
        params: expect.objectContaining({ name: 'The Cosmere' }),
      }),
    );
  });

  it('keeps a narrator without a page as plain text', async () => {
    mockCaps = { browse_people: false };
    await mountAt('desktop');
    expect(screen.queryByRole('link', { name: 'Books read by Michael Kramer' })).toBeNull();
    expect(screen.getByText('Michael Kramer')).toBeTruthy();
  });
});

// PLAYER-08/09: the crumbs end in the book's title, and offline name the library as the
// server last listed it.
describe('book page crumbs', () => {
  const crumbText = () =>
    within(screen.getByTestId('book-crumbs'))
      .getAllByText(/./)
      .map((n) => n.props.children as string);

  it("end in the book's title, not its folder name", async () => {
    await mountAt('phone', 390);
    expect(crumbText()).toEqual(['Fiction', 'Author', 'The Way of Kings']);
    const last = within(screen.getByTestId('book-crumbs')).getByText('The Way of Kings');
    expect(last.props.numberOfLines).toBe(1);
  });

  it('name the library as the server last listed it while the list cannot be read', async () => {
    mockLibraries = undefined;
    useLibraryNames.setState({ names: { home: { '1': 'Books' } } });
    await mountAt('desktop');
    expect(crumbText()[0]).toBe('Books');
    expect(screen.queryByText('Library')).toBeNull();
  });

  it('fall back to "Library" for a library never listed on this device', async () => {
    mockLibraries = undefined;
    useLibraryNames.setState({ names: { other: { '1': 'Books' } } });
    await mountAt('desktop');
    expect(crumbText()[0]).toBe('Library');
  });

  it('prefer the live name over the kept one', async () => {
    useLibraryNames.setState({ names: { home: { '1': 'Old name' } } });
    await mountAt('desktop');
    expect(crumbText()[0]).toBe('Fiction');
  });
});

describe('book page layout', () => {
  it('puts the aside beside the tabs on a roomy page and between hero and tabs when narrow', async () => {
    await mountAt('desktop', 1376);
    expect(screen.getByTestId('book-body-2')).toBeTruthy();
    await mountAt('desktop', 664);
    expect(screen.getByTestId('book-body-1')).toBeTruthy();
    await mountAt('phone', 400);
    expect(screen.getByTestId('book-body-1')).toBeTruthy();
  });

  it('opens on the tab a link asks for, and adds Details on every book', async () => {
    mockParams = { ...mockParams, tab: 'details' };
    await mountAt('desktop');
    expect(screen.getByTestId('book-tab-details')).toBeTruthy();
    expect(screen.getByText('Direct play')).toBeTruthy();
  });
});

describe('book page chapters tab', () => {
  it("draws a not-playing book's whole-book timeline with its bookmark pins", async () => {
    mockProgress = progressAt(1500);
    mockBookmarks = [{ id: 1, position: 500 } as Bookmark, { id: 2, position: 2500 } as Bookmark];
    await mountAt('desktop');
    expect(screen.getByTestId('book-whole-timeline')).toBeTruthy();
    expect(screen.getAllByTestId('timeline-bookmark')).toHaveLength(2);
    // Chapter 1 is behind the listener, 2 is where they are.
    expect(screen.getByRole('button', { name: /^Prelude, listened, has a bookmark/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Stormblessed, you're here/ })).toBeTruthy();
    // The tab counts what it holds.
    expect(screen.getByTestId('book-tab-chapters')).toHaveTextContent(/Chapters\s*3/);
    expect(screen.getByTestId('book-tab-bookmarks')).toHaveTextContent(/Bookmarks\s*2/);
  });

  // Where the jump goes (the player on a phone, in place elsewhere, the loaded book
  // seeking) is the one play path's (`playRoute`, its own table).
  it('jumps to a chapter through the one play path, for the playing book too', async () => {
    const target = { connectionId: 'home', libraryId: 1, path: 'Author/Book' };
    await mountAt('desktop');
    await fireEvent.press(screen.getByRole('button', { name: /^Honor Is Dead/ }));
    expect(mockStartBook).toHaveBeenLastCalledWith(target, {
      at: { position: 2000, file: { path: 'Author/Book/book.m4b', pos: 2000 } },
    });

    player.patch({ nowPlaying: THIS_BOOK as never });
    await mountAt('phone');
    await fireEvent.press(screen.getByRole('button', { name: /^Stormblessed/ }));
    expect(mockStartBook).toHaveBeenLastCalledWith(target, {
      at: { position: 1000, file: { path: 'Author/Book/book.m4b', pos: 1000 } },
    });
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  it("shows no source caption for the files' own chapters", async () => {
    await mountAt('desktop');
    expect(screen.queryByTestId(/^book-chapters-/)).toBeNull();
    expect(screen.queryByText('Chapters from the AudioSilo community database')).toBeNull();
  });

  // A community recording's list; Bridge Phase 1d: chapters a Bridge found in the narration;
  // Bridge Phase 2c-2: an episode file's own marks; bridge#186: an episode's chapter list from
  // its feed, or the timestamps in its show notes; server#240: a list an admin edited in the
  // console. Each says so with its own caption, and only that one.
  it.each([
    ['community', 'book-chapters-community', 'Chapters from the AudioSilo community database'],
    ['generated', 'book-chapters-generated', 'Chapters found in the narration on this server'],
    ['id3_chap', 'book-chapters-id3-chap', 'Chapters from the episode file'],
    ['podcast_chapters', 'book-chapters-podcast-chapters', "Chapters from the show's chapter list"],
    ['show_notes', 'book-chapters-show-notes', 'Chapters from the show notes'],
    ['edited', 'book-chapters-edited', 'Chapters edited on this server'],
  ] as const)('captions %s chapters, and never the parts', async (source, testID, caption) => {
    mockChapters = { ...CHAPTERS, chapters_source: source };
    await mountAt('desktop');
    expect(screen.getAllByTestId(/^book-chapters-/).map((c) => c.props.testID)).toEqual([testID]);
    expect(screen.getByText(caption)).toBeTruthy();
    // The rows are the chapters as ever.
    expect(screen.getByRole('button', { name: /^Stormblessed/ })).toBeTruthy();

    // Parts the player makes are not that list: no caption under them.
    mockBook = { ...BOOK, duration: 2 * 3600 };
    mockChapters = { ...CHAPTERS, duration: 2 * 3600, chapters: [], chapters_source: source };
    await mountAt('desktop');
    expect(screen.getByText('This book has no chapter marks')).toBeTruthy();
    expect(screen.queryByTestId(/^book-chapters-/)).toBeNull();
  });

  // A newer server may name a source this build does not know: no caption, never a raw
  // translation key.
  it('shows no source caption for a chapters source it does not know', async () => {
    mockChapters = { ...CHAPTERS, chapters_source: 'retimed' };
    await mountAt('desktop');
    expect(screen.queryByTestId(/^book-chapters-/)).toBeNull();
    expect(screen.queryByText(/book\.chapters\./)).toBeNull();
    expect(screen.getByRole('button', { name: /^Stormblessed/ })).toBeTruthy();
  });

  it('lists a long chapterless file in parts, and says why', async () => {
    mockBook = { ...BOOK, duration: 2 * 3600 };
    mockChapters = { ...CHAPTERS, duration: 2 * 3600, chapters: [] };
    await mountAt('desktop');
    expect(screen.getByTestId('book-tab-chapters')).toHaveTextContent(/Parts\s*4/);
    expect(screen.getByText('This book has no chapter marks')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Part 3/ })).toBeTruthy();
  });
});

describe('book page details tab', () => {
  it('lists the files with an about-kbps bitrate and the path the progress keys on', async () => {
    mockParams = { ...mockParams, tab: 'details' };
    await mountAt('desktop', 1376);
    expect(screen.getByText('book.m4b').props.numberOfLines).toBe(2);
    expect(screen.getByText('about 80 kbps')).toBeTruthy();
    expect(screen.getByText('Path on Hearthside')).toBeTruthy();
    expect(screen.getByText('Author/Book')).toBeTruthy();
  });

  it('gives the filename its own uncapped row at large text sizes even on a wide page', async () => {
    const name = 'Volume one - The collected short stories - Side A.m4b';
    mockParams = { ...mockParams, tab: 'details' };
    mockChapters = {
      ...CHAPTERS,
      files: [{ ...CHAPTERS.files[0], rel_path: `Author/Book/${name}` }],
    };
    try {
      await setFontScale(3.1);
      await mountAt('desktop', 1376);
      expect(screen.getByText(name).props.numberOfLines).toBeUndefined();
      expect(screen.getByText(/ · about 80 kbps · /)).toBeTruthy();
    } finally {
      await setFontScale(1);
    }
  });

  it('says converted for this browser on web when the server transcodes it', async () => {
    const os = Platform.OS;
    Platform.OS = 'web';
    try {
      mockParams = { ...mockParams, tab: 'details' };
      mockBook = { ...BOOK, codec: 'ac3', direct_playable: false };
      mockChapters = { ...CHAPTERS, codec: 'ac3', direct_playable: false };
      mockCaps = { transcode: true };
      await mountAt('desktop');
      expect(screen.getByText('Converted for this browser')).toBeTruthy();
      expect(screen.getByText(/can't play AC-3, so Hearthside converts it/)).toBeTruthy();
    } finally {
      Platform.OS = os;
    }
  });
});

describe('book page states', () => {
  it('reads complete for an unmatched book without a description', async () => {
    await mountAt('desktop');
    expect(
      screen.getByText('The Way of Kings by Brandon Sanderson, read by Michael Kramer.'),
    ).toBeTruthy();
  });

  it('shows a page-shaped skeleton while loading, and an error with retry', async () => {
    mockBook = undefined;
    mockBookLoading = true;
    await mountAt('desktop');
    expect(screen.getByTestId('book-skeleton')).toBeTruthy();

    mockBookLoading = false;
    await mountAt('desktop');
    expect(screen.getByText('Could not load this book.')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(mockRefetch).toHaveBeenCalled();
  });

  it('takes a very long CJK title', async () => {
    mockBook = { ...BOOK, title: '三体'.repeat(40), series: '' };
    await mountAt('phone', 400);
    expect(screen.getByRole('header')).toHaveTextContent('三体'.repeat(40));
  });
});

describe('book page Bridge (generated characters and recaps)', () => {
  const signIn = (user: User) =>
    useSession.setState({
      connections: [{ id: 'home', name: 'Hearthside', serverUrl: 'https://h', token: 't', user }],
    } as never);
  const bridgeOn = () => {
    mockCaps = { metadata: true, bridge: true };
    mockBridge = { version: '0.2.0', features: ['sidecars'] };
  };
  const characters = [{ id: 'ada', name: 'Ada Quill', reveal: { chapter: 1 } }];
  const recaps = [{ through: { chapter: 0 }, text: 'Before the book begins.' }];

  // A book the community doesn't know (no match), whose characters and recaps the Bridge
  // generated on this server: the server answers matched:false with a work.
  it("shows an unmatched book's generated characters and recaps, marked as generated", async () => {
    mockCaps = { metadata: true };
    // No ASIN or ISBN: the server's `generated` flag is what asks for its /meta.
    mockBook = { ...BOOK, generated: true };
    mockMeta = {
      matched: false,
      work: {
        id: '',
        title: 'The Way of Kings',
        authors: [],
        language: '',
        characters,
        recaps,
        generated: { characters: true, recaps: true },
      },
    };
    await mountAt('desktop');
    expect(screen.getByTestId('book-tab-characters')).toBeTruthy();
    expect(screen.getByTestId('book-tab-recaps')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('book-tab-characters'));
    expect(screen.getByText('Ada Quill')).toBeTruthy();
    expect(screen.getByText('Generated on this server')).toBeTruthy();
    // No community credit for generated content, and no AudioSilo Meta link.
    expect(screen.queryByText(/CC BY-SA/)).toBeNull();
    expect(screen.queryByText('View on AudioSilo Meta')).toBeNull();
  });

  // Bridge 1c: an unmatched book whose only generated content is its description.
  it("shows an unmatched book's generated description in About, marked", async () => {
    mockCaps = { metadata: true };
    mockBook = { ...BOOK, generated: true, description: undefined };
    mockMeta = {
      matched: false,
      work: {
        id: '',
        title: 'The Way of Kings',
        authors: [],
        language: '',
        generated_description: { text: 'A storm-wracked world, told from its opening.' },
        generated: { description: true },
      },
    };
    await mountAt('desktop');
    expect(screen.getByText('A storm-wracked world, told from its opening.')).toBeTruthy();
    expect(screen.getByTestId('about-generated-mark')).toBeTruthy();
    // A description alone opens no Characters or Recaps tab.
    expect(screen.queryByTestId('book-tab-characters')).toBeNull();
    expect(screen.queryByTestId('book-tab-recaps')).toBeNull();
    expect(screen.queryByText('View on AudioSilo Meta')).toBeNull();
  });

  // One Bridge run writes all three: About's chip and the open panel's are told apart.
  it("marks About's generated description and the generated panel each on its own", async () => {
    mockCaps = { metadata: true };
    mockBook = { ...BOOK, generated: true, description: undefined };
    mockMeta = {
      matched: false,
      work: {
        id: '',
        title: 'The Way of Kings',
        authors: [],
        language: '',
        characters,
        recaps,
        generated_description: { text: 'A storm-wracked world, told from its opening.' },
        generated: { characters: true, recaps: true, description: true },
      },
    };
    await mountAt('desktop');
    await fireEvent.press(screen.getByTestId('book-tab-characters'));
    expect(screen.getByTestId('about-generated-mark')).toBeTruthy();
    expect(screen.getByTestId('generated-mark')).toBeTruthy();
    expect(screen.getAllByText('Generated on this server')).toHaveLength(2);
  });

  it('marks only the dimension that was generated', async () => {
    mockCaps = { metadata: true };
    mockBook = { ...BOOK, asin: 'B0' };
    mockMeta = {
      matched: true,
      work: {
        id: 'w',
        title: 'The Way of Kings',
        authors: [],
        language: 'en',
        characters,
        recaps,
        generated: { characters: true },
      },
      web_url: 'https://meta.audiosilo.app/work?id=w',
    };
    await mountAt('desktop');
    await fireEvent.press(screen.getByTestId('book-tab-characters'));
    expect(screen.getByTestId('generated-mark')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('book-tab-recaps'));
    expect(screen.queryByTestId('generated-mark')).toBeNull();
  });

  // /meta is keyed by the book's own path, as every other surface (and a finished
  // Bridge job's refresh) keys it, whatever path the route was opened with.
  it("asks /meta by the book's own path, not the route's", async () => {
    mockCaps = { metadata: true };
    mockParams = { libraryId: '1', path: ['Author', 'Book', 'Disc 1'] };
    mockBook = { ...BOOK, asin: 'B0' };
    await mountAt('desktop');
    // The route moves to the book's own path first (frontend#130), then the page asks.
    expect(mockSetParams).toHaveBeenCalledWith({ path: 'Author/Book' });
    expect(mockMetaArgs).not.toHaveBeenCalled();
    mockParams = { libraryId: '1', path: 'Author/Book' };
    await screen.rerender(
      <QueryClientProvider client={testClient()}>
        <BookScreen />
      </QueryClientProvider>,
    );
    expect(mockMetaArgs).toHaveBeenLastCalledWith(1, 'Author/Book', true);
  });

  // LibriVox L5: a newer server answers a book with no ASIN or ISBN from the match saved
  // in its console; an older one answers matched:false without asking upstream.
  it('asks /meta for a book with no ASIN or ISBN and nothing generated', async () => {
    mockCaps = { metadata: true };
    await mountAt('desktop');
    expect(mockMetaArgs).toHaveBeenLastCalledWith(1, 'Author/Book', true);
  });

  it('never asks /meta before the book is in, nor without the metadata flag', async () => {
    mockCaps = { metadata: true };
    mockBook = undefined;
    mockBookLoading = true;
    await mountAt('desktop');
    expect(mockMetaArgs).toHaveBeenLastCalledWith(1, 'Author/Book', false);
    mockCaps = {};
    mockBook = BOOK;
    mockBookLoading = false;
    await mountAt('desktop');
    expect(mockMetaArgs).toHaveBeenLastCalledWith(1, 'Author/Book', false);
  });

  it('renders an unmatched book with no ids as without /meta', async () => {
    mockCaps = { metadata: true };
    mockMeta = { matched: false };
    await mountAt('desktop');
    expect(screen.getByText('About')).toBeTruthy();
    expect(screen.queryByTestId('book-tab-characters')).toBeNull();
    expect(screen.queryByTestId('book-tab-recaps')).toBeNull();
    expect(screen.queryByText('View on AudioSilo Meta')).toBeNull();
    expect(screen.queryByText('Also free on LibriVox')).toBeNull();
  });

  it('shows a console-matched LibriVox book with no ids as matched, with its link', async () => {
    mockCaps = { metadata: true };
    mockMeta = {
      matched: true,
      work: { id: 'w', title: 'The Way of Kings', authors: [], language: 'en' },
      recording: {
        id: 'r',
        narrators: [],
        librivox: { id: 47, url: 'https://librivox.org/the-way-of-kings/' },
      },
      web_url: 'https://meta.audiosilo.app/work?id=w',
    };
    await mountAt('desktop');
    expect(screen.getByText('View on AudioSilo Meta')).toBeTruthy();
    expect(screen.getByText('Also free on LibriVox')).toBeTruthy();
  });

  it('keeps an unmatched book with nothing generated as before: no community tabs', async () => {
    mockCaps = { metadata: true };
    mockBook = { ...BOOK, asin: 'B0' };
    mockMeta = { matched: false };
    await mountAt('desktop');
    expect(screen.queryByTestId('book-tab-characters')).toBeNull();
    expect(screen.queryByTestId('book-tab-recaps')).toBeNull();
  });

  it('offers an admin "Generate characters, recaps and a description" for a book with neither', async () => {
    signIn(ADMIN);
    bridgeOn();
    mockMeta = { matched: false };
    await mountAt('desktop');
    await fireEvent.press(screen.getByTestId('generate-action'));
    // The confirmation opens (its estimate is the Bridge suite's business).
    expect(screen.getByText('The Bridge reads The Way of Kings', { exact: false })).toBeTruthy();
  });

  it('never offers it to a non-admin, nor on a server whose Bridge lacks sidecars', async () => {
    signIn({ ...ADMIN, role: 'user' });
    bridgeOn();
    mockMeta = { matched: false };
    await mountAt('desktop');
    expect(screen.queryByTestId('generate-action')).toBeNull();

    signIn(ADMIN);
    mockBridge = { version: '0.1.0', features: ['verify'] };
    await mountAt('desktop');
    expect(screen.queryByTestId('generate-action')).toBeNull();
  });

  // Its Generate could send nothing once the person may not generate (the Bridge went
  // offline: the flag is off), and it must not come back by itself afterwards.
  it('closes the confirmation with the permission, and keeps it closed', async () => {
    signIn(ADMIN);
    bridgeOn();
    mockMeta = { matched: false };
    await mountAt('desktop');
    await fireEvent.press(screen.getByTestId('generate-action'));
    const lead = 'The Bridge reads The Way of Kings';
    expect(screen.getByText(lead, { exact: false })).toBeTruthy();
    await act(async () => {
      signIn({ ...ADMIN, role: 'user' });
    });
    expect(screen.queryByText(lead, { exact: false })).toBeNull();
    await act(async () => {
      signIn(ADMIN);
    });
    expect(screen.queryByText(lead, { exact: false })).toBeNull();
  });

  // Bridge Phase 1e: one offer rule with the console. A matched work the community gives
  // both characters and recaps offers no Generate; an admin is told why, with a link to
  // the Characters tab.
  const covered = (): BookMeta => ({
    matched: true,
    work: { id: 'w', title: 'The Way of Kings', authors: [], language: 'en', characters, recaps },
    web_url: 'https://meta.audiosilo.app/work?id=w',
  });

  it('tells an admin the community covers a book, and opens its Characters tab', async () => {
    signIn(ADMIN);
    bridgeOn();
    mockBook = { ...BOOK, asin: 'B0' };
    mockMeta = covered();
    await mountAt('desktop');
    expect(
      screen.getByText('The community already has characters and recaps for this book'),
    ).toBeTruthy();
    expect(screen.queryByTestId('generate-action')).toBeNull();
    expect(screen.queryByText('Ada Quill')).toBeNull();
    await fireEvent.press(screen.getByTestId('generate-covered-open'));
    expect(screen.getByText('Ada Quill')).toBeTruthy();
  });

  // react-native-web's ScrollView gives a forwarded ref its node only at mount (its host
  // ref callback is a stable instance method), unlike the native mock: emulated for this
  // test alone, so a ref the page first passes on an update stays null as it does on the
  // web. The skeleton mounts the scroller, so the ref must already ride on it.
  it('scrolls the Characters tab into view from the covered line after the book loads', async () => {
    const RN = jest.requireActual<typeof import('react-native')>('react-native');
    const NativeScrollView = RN.ScrollView;
    function MountRefScrollView({
      ref,
      ...props
    }: ScrollViewProps & { ref?: Ref<ScrollViewInstance> }) {
      const [mountRef] = useState(() => ref);
      return <NativeScrollView {...props} ref={mountRef} />;
    }
    // Jest 30's spyOn takes a getter only on a non-function key, and RN 0.88 types
    // ScrollView as a function component.
    const scrollView = jest
      .spyOn(RN as unknown as { ScrollView: object }, 'ScrollView', 'get')
      .mockReturnValue(MountRefScrollView);
    const scrollTo = jest.mocked(NativeScrollView.prototype.scrollTo);
    const { default: nativeMethods } = jest.requireActual<{
      default: { measureLayout: jest.Mock };
    }>('@react-native/jest-preset/jest/MockNativeMethods');
    scrollTo.mockClear();
    nativeMethods.measureLayout.mockImplementation(
      (_to: unknown, success: (x: number, y: number) => void) => success(0, 640),
    );
    try {
      signIn(ADMIN);
      bridgeOn();
      mockMeta = covered();
      mockBook = undefined;
      mockBookLoading = true;
      await mountAt('desktop');
      expect(screen.getByTestId('book-skeleton')).toBeTruthy();
      mockBook = { ...BOOK, asin: 'B0' };
      mockBookLoading = false;
      // A new user object re-renders the page (its Generate model reads the session).
      await act(async () => signIn({ ...ADMIN }));
      await fireEvent.press(screen.getByTestId('generate-covered-open'));
      await waitFor(() =>
        expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ y: 640 })),
      );
    } finally {
      scrollView.mockRestore();
      nativeMethods.measureLayout.mockReset();
    }
  });

  it('never shows a listener the covered line', async () => {
    signIn({ ...ADMIN, role: 'user' });
    bridgeOn();
    mockBook = { ...BOOK, asin: 'B0' };
    mockMeta = covered();
    await mountAt('desktop');
    expect(screen.queryByTestId('generate-covered')).toBeNull();
    expect(screen.queryByTestId('generate-action')).toBeNull();
  });

  it('offers Generate for a book the community has characters but no recaps for', async () => {
    signIn(ADMIN);
    bridgeOn();
    mockBook = { ...BOOK, asin: 'B0' };
    const meta = covered();
    mockMeta = { ...meta, work: { ...meta.work!, recaps: [] } };
    await mountAt('desktop');
    expect(screen.getByTestId('generate-action')).toBeTruthy();
    expect(screen.queryByTestId('generate-covered')).toBeNull();
  });

  it('shows the running job where the action was', async () => {
    signIn(ADMIN);
    bridgeOn();
    mockMeta = { matched: false };
    mockJobs = [bridgeJob({ id: 4, progress: { step: 'fact_pass' } })];
    await mountAt('desktop');
    expect(screen.getByTestId('generate-status')).toBeTruthy();
    expect(screen.getByText('Reading for facts')).toBeTruthy();
    expect(screen.queryByTestId('generate-action')).toBeNull();
  });

  // Bridge Phase 1e: a community whole-book summary beside a recap list generated here
  // keeps its credit, and only the list wears the generated mark.
  it('keeps a community summary credited beside generated recaps', async () => {
    mockCaps = { metadata: true };
    mockBook = { ...BOOK, asin: 'B0' };
    mockMeta = {
      matched: true,
      work: {
        id: 'w',
        title: 'The Way of Kings',
        authors: [],
        language: 'en',
        recaps,
        recap_summary: { in_short: 'The whole book, ending included.' },
        generated: { recaps: true, recap_summary: false },
        attribution: {
          credit: 'AudioSilo Meta community contributors',
          license: 'CC BY-SA 4.0',
          license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
          source_url: 'https://meta.audiosilo.app/work?id=w',
        },
      },
      web_url: 'https://meta.audiosilo.app/work?id=w',
    };
    await mountAt('desktop');
    await fireEvent.press(screen.getByTestId('book-tab-recaps'));
    expect(screen.getByTestId('recaps-generated-mark')).toBeTruthy();
    expect(screen.queryByTestId('summary-generated-mark')).toBeNull();
    expect(screen.queryByTestId('generated-mark')).toBeNull();
    expect(screen.getByText(/Community notes from/)).toBeTruthy();
  });

  // A matched work keeps its community credit for what the community wrote (here its
  // characters); the recaps generated on this server carry none of it.
  it('credits the community under its own dimension only', async () => {
    mockCaps = { metadata: true };
    mockBook = { ...BOOK, asin: 'B0' };
    mockMeta = {
      matched: true,
      work: {
        id: 'w',
        title: 'The Way of Kings',
        authors: [],
        language: 'en',
        characters,
        recaps,
        generated: { recaps: true },
        attribution: {
          credit: 'AudioSilo Meta community contributors',
          license: 'CC BY-SA 4.0',
          license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
          source_url: 'https://meta.audiosilo.app/work?id=w',
        },
      },
      web_url: 'https://meta.audiosilo.app/work?id=w',
    };
    await mountAt('desktop');
    await fireEvent.press(screen.getByTestId('book-tab-recaps'));
    expect(screen.getByTestId('generated-mark')).toBeTruthy();
    expect(screen.queryByText(/Community notes from/)).toBeNull();
    await fireEvent.press(screen.getByTestId('book-tab-characters'));
    expect(screen.queryByTestId('generated-mark')).toBeNull();
    expect(screen.getByText(/Community notes from/)).toBeTruthy();
  });

  // server#218: everything of this book's was generated here, but the earlier books below
  // are the community's, so the generated parts wear their own marks rather than one
  // heading the whole panel. A work whose content was all generated carries no
  // `attribution`, and the earlier books' rows each carry their own work's credit.
  it("marks the generated parts above the earlier books' community ones", async () => {
    mockCaps = { metadata: true };
    mockBook = { ...BOOK, asin: 'B0', series_index: 2 };
    mockMeta = {
      matched: true,
      work: {
        id: 'w',
        title: 'Words of Radiance',
        authors: [],
        language: 'en',
        characters,
        recaps,
        generated: { characters: true, recaps: true, recap_summary: false },
      },
      series: [
        {
          id: 'stormlight',
          name: 'The Stormlight Archive',
          position: '2',
          works: [
            {
              id: 'twok',
              title: 'The Way of Kings',
              position: '1',
              authors: [],
              web_url: 'https://meta.audiosilo.app/work?id=twok',
            },
          ],
        },
      ],
      web_url: 'https://meta.audiosilo.app/work?id=w',
    };
    await mountAt('desktop');
    await fireEvent.press(screen.getByTestId('book-tab-recaps'));
    expect(screen.getByText('Previous books')).toBeTruthy();
    expect(screen.getByTestId('recaps-generated-mark')).toBeTruthy();
    expect(screen.queryByTestId('generated-mark')).toBeNull();
    expect(screen.queryByText(/Community notes from/)).toBeNull();
    await fireEvent.press(screen.getByTestId('book-tab-characters'));
    expect(screen.getByTestId('generated-mark')).toBeTruthy();
    expect(screen.queryByText(/Community notes from/)).toBeNull();
  });
});
