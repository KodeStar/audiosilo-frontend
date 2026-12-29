import { Platform } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

// The full player route (`src/app/player.tsx`): when it starts its book and when it jumps
// to its `?position=` / `?track=`. The test lives here because a file under `src/app` is a
// route to Expo Router.

let mockParams: Record<string, string | undefined> = {};
const mockSetParams = jest.fn();
const mockNavigation = { setParams: (p: object) => mockSetParams(p) };
const mockToast = jest.fn();
jest.mock('@/components/player/play-failed', () => ({
  playFailedToast: (err: unknown) => mockToast(err),
}));
const mockRouter = { back: jest.fn(), canGoBack: jest.fn(() => false), dismissTo: jest.fn() };
jest.mock('expo-router', () => ({
  // Read at call time: the factory runs before this file's consts are set.
  router: {
    back: () => mockRouter.back(),
    canGoBack: () => mockRouter.canGoBack(),
    dismissTo: (href: string) => mockRouter.dismissTo(href),
  },
  useLocalSearchParams: () => mockParams,
  useNavigation: () => mockNavigation,
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
// Stable objects, as React Query hands them out: a refetch alone never re-runs the effect.
let mockBook: object = { rel_path: 'Author/Book', title: 'The Book' };
const plainBook = mockBook;
let mockPodcastFetch: boolean | undefined = false;
const mockChapters = {
  chapters: [],
  files: [{ rel_path: 'Author/Book/a.m4b', duration: 3600 }],
};
// The book query as the route sees it; `null`: the book above, loaded.
let mockBookQuery: object | null = null;
const mockBookOpts: unknown[] = [];
jest.mock('@/api/hooks', () => ({
  useBook: (_l: number, _p: string, _c: string, opts: unknown) => {
    mockBookOpts.push(opts);
    return mockBookQuery ?? { data: mockBook };
  },
  useCapability: () => mockPodcastFetch,
  useChapters: () => ({ data: mockChapters, isLoading: false }),
}));
// The episode fetch (Bridge Phase 2d-1): its store is real, its requests are not.
const mockRequestFetch = jest.fn();
jest.mock('@/playback/episode-fetch', () => {
  const { create } = jest.requireActual('zustand');
  const actual = jest.requireActual('@/playback/episode-fetch');
  return {
    useEpisodeFetch: create(() => ({ pending: null })),
    needsEpisodeFetch: actual.needsEpisodeFetch,
    requestEpisodeFetch: (...a: unknown[]) => mockRequestFetch(...a),
    cancelEpisodeFetchUnless: jest.fn(),
    cancelEpisodeFetchOf: jest.fn(),
  };
});
jest.mock('@/components/podcasts/episode-fetch-panel', () => {
  const { View } = jest.requireActual('react-native');
  return { EpisodeFetchPanel: () => <View testID="episode-fetch-panel" /> };
});
jest.mock('@/api/provider', () => ({ useCid: (id?: string) => id ?? 'c' }));
jest.mock('@/components/player/player-view', () => ({ PlayerView: () => null }));
const mockDismissBookmarkToast = jest.fn();
jest.mock('@/components/player/player-shortcuts', () => ({
  dismissBookmarkToast: () => mockDismissBookmarkToast(),
}));
const mockDrop = jest.fn();
jest.mock('@/components/player/drop-started', () => ({
  dropStartedBook: (...a: unknown[]) => mockDrop(...a),
}));
// A start made outside the route (the car's): where it reads its book.
const mockSource = jest.fn();
jest.mock('@/playback/book-source', () => ({
  bookSourceOf: (...a: unknown[]) => mockSource(...a),
}));
const mockSeekBook = jest.fn();
const mockGoToTrack = jest.fn();
const mockPlayBook = jest.fn();
jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  return {
    usePlayer: create(() => ({
      nowPlaying: null,
      seekBook: (...args: unknown[]) => mockSeekBook(...args),
      goToTrack: (index: number) => mockGoToTrack(index),
      playBook: (...a: unknown[]) => mockPlayBook(...a),
    })),
  };
});

/* eslint-disable import/first */
import { ApiError } from '@/api/client';
import { useReachability } from '@/api/reachability';
import PlayerScreen from '@/app/player';
import {
  rememberRouteStart,
  READ_WAIT_MS,
  ROUTE_START_WAIT_MS,
  startBookInPlace,
  startUnderWay,
} from '@/components/player/start-book';
import { setConnectionAliases } from '@/lib/connection-id';
import { engineTick } from '@/playback/engine-ticks';
import {
  overtaken,
  pausedAfter,
  pausePressed,
  playPressed,
  startPressed,
} from '@/playback/latest-press';
import { rememberPlayerPress, resetTabClaimsForTests } from '@/playback/playing-claim';
import { useEpisodeFetch } from '@/playback/episode-fetch';
import { usePlayer } from '@/playback/store';
import { resetProfilesForTests, useProfiles } from '@/stores/profiles';
import { useSession } from '@/stores/session';
import { fakeBrowser } from '@/testing/fake-browser';
/* eslint-enable import/first */

/** The route's book, still being read from its server. */
const READING = { data: undefined, isLoading: true, fetchStatus: 'fetching' };

type Loaded = { connectionId: string; libraryId: number; path: string } | null;
const THIS_BOOK = { connectionId: 'c', libraryId: 1, path: 'Author/Book' };

/** The store's write of `nowPlaying` (each call a NEW object, as every store write is). */
const setNowPlaying = (nowPlaying: Loaded) =>
  (usePlayer as unknown as { setState: (p: object) => void }).setState({
    nowPlaying: nowPlaying ? { ...nowPlaying } : null,
  });

/** The route's params: this book, plus the jump. */
const routeTo = (jump: { position?: string; track?: string; file?: string; filePos?: string }) => {
  mockParams = { connection: 'c', libraryId: '1', path: 'Author/Book', ...jump };
};

beforeEach(() => {
  // The route's connection is signed in (an unknown one gets the not-found state:
  // `useRouteConnection`).
  useSession.setState({ connections: [{ id: 'c' } as never] });
  useReachability.setState({ online: {} });
  setNowPlaying(null);
  mockSeekBook.mockReset();
  mockGoToTrack.mockReset();
  mockPlayBook.mockReset().mockResolvedValue(undefined);
  mockDrop.mockReset();
  mockSetParams.mockReset();
  mockToast.mockReset();
  mockDismissBookmarkToast.mockReset();
  mockRequestFetch.mockReset();
  mockBook = plainBook;
  mockBookQuery = null;
  mockBookOpts.length = 0;
  mockPodcastFetch = false;
  useEpisodeFetch.setState({ pending: null });
});

describe('the player route', () => {
  it('jumps to its position once, not again when the store replaces the playing book', async () => {
    setNowPlaying(THIS_BOOK);
    routeTo({ position: '600' });
    await render(<PlayerScreen />);
    expect(mockSeekBook.mock.calls).toEqual([[600]]);
    // The book's download lands while it plays: the store swaps it to the local files,
    // replacing nowPlaying with a new object for the SAME book. The listener has moved
    // on since the jump; jumping again would throw them back to 600 and save it.
    await act(async () => setNowPlaying(THIS_BOOK));
    await act(async () => setNowPlaying(THIS_BOOK));
    expect(mockSeekBook.mock.calls).toEqual([[600]]);
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  // Another tab's identity migration renamed the connection (`old` -> `c`) after this tab
  // loaded the book: it is the route's book still, so it is jumped in, never started again.
  it('jumps in a book loaded under the id its connection was renamed from', async () => {
    setConnectionAliases({ old: 'c' });
    try {
      setNowPlaying({ ...THIS_BOOK, connectionId: 'old' });
      routeTo({ position: '600' });
      await render(<PlayerScreen />);
      expect(mockSeekBook.mock.calls).toEqual([[600]]);
      expect(mockPlayBook).not.toHaveBeenCalled();
    } finally {
      setConnectionAliases({});
    }
  });

  // fe#197 PLAYER-13: the "Bookmark added" toast goes with the player.
  it('takes the bookmark toast down when it closes', async () => {
    setNowPlaying(THIS_BOOK);
    routeTo({});
    const screen = await render(<PlayerScreen />);
    expect(mockDismissBookmarkToast).not.toHaveBeenCalled();
    await screen.unmount();
    expect(mockDismissBookmarkToast).toHaveBeenCalledTimes(1);
  });

  it('jumps again for a navigation with another position', async () => {
    setNowPlaying(THIS_BOOK);
    routeTo({ position: '600' });
    const r = await render(<PlayerScreen />);
    routeTo({ position: '900' });
    await r.rerender(<PlayerScreen />);
    expect(mockSeekBook.mock.calls).toEqual([[600], [900]]);
  });

  it('carries a chapter file and its in-file seconds through a cold start and a later jump', async () => {
    routeTo({ position: '87', file: 'p/2', filePos: '17.5' });
    const r = await render(<PlayerScreen />);
    expect(mockPlayBook.mock.calls.map((call) => call.slice(0, 6))).toEqual([
      ['c', 1, mockBook, mockChapters, 87, { path: 'p/2', pos: 17.5 }],
    ]);
    await act(async () => setNowPlaying(THIS_BOOK));
    routeTo({ position: '87', file: 'p/1', filePos: '17.5' });
    await r.rerender(<PlayerScreen />);
    expect(mockSeekBook.mock.calls).toEqual([[87, { path: 'p/1', pos: 17.5 }]]);
  });

  it("keeps a chapter's file when bad metadata starts it below 0", async () => {
    setNowPlaying(THIS_BOOK);
    routeTo({ position: '0', file: 'p/2', filePos: '-2' });
    await render(<PlayerScreen />);
    expect(mockSeekBook.mock.calls).toEqual([[0, { path: 'p/2', pos: -2 }]]);
  });

  it('goes to its track once in the same way', async () => {
    setNowPlaying(THIS_BOOK);
    routeTo({ track: '3' });
    await render(<PlayerScreen />);
    await act(async () => setNowPlaying(THIS_BOOK));
    expect(mockGoToTrack.mock.calls).toEqual([[3]]);
    expect(mockSeekBook).not.toHaveBeenCalled();
  });

  it('dates a web start from its press before the route mounts and loads its book', async () => {
    const os = Platform.OS;
    const Channel = globalThis.BroadcastChannel;
    const clock = jest.spyOn(Date, 'now');
    try {
      Platform.OS = 'web';
      globalThis.BroadcastChannel = fakeBrowser({ broadcast: true }).tab()
        .BroadcastChannel as typeof BroadcastChannel;
      resetTabClaimsForTests();
      clock.mockReturnValue(1000);
      rememberPlayerPress('c', 'c:1:Author/Book');
      clock.mockReturnValue(2000);
      routeTo({});
      mockBookQuery = READING;
      const screen = await render(<PlayerScreen />);
      expect(mockPlayBook).not.toHaveBeenCalled();
      mockBookQuery = null;
      clock.mockReturnValue(3000);
      await screen.rerender(<PlayerScreen />);
      expect(mockPlayBook.mock.calls[0][9]).toBe(1000);
    } finally {
      clock.mockRestore();
      resetTabClaimsForTests();
      globalThis.BroadcastChannel = Channel;
      Platform.OS = os;
    }
  });

  // fe#716: the loaded book is played (from the car) while this one is still read from its server.
  describe('a press on the loaded book while the route reads its own', () => {
    const OTHER = { connectionId: 'c', libraryId: 1, path: 'Author/Loaded' };
    async function pressWhileReading(press: () => void) {
      setNowPlaying(OTHER);
      routeTo({});
      mockBookQuery = READING;
      const r = await render(<PlayerScreen />);
      press();
      mockBookQuery = null;
      await r.rerender(<PlayerScreen />);
      return r;
    }

    it('a play: the route starts nothing, also once the store changes', async () => {
      const r = await pressWhileReading(playPressed);
      expect(mockPlayBook).not.toHaveBeenCalled();
      await act(async () => setNowPlaying(OTHER));
      await r.rerender(<PlayerScreen />);
      expect(mockPlayBook).not.toHaveBeenCalled();
    });

    it('a start of another book (the car): the route starts nothing', async () => {
      await pressWhileReading(startPressed);
      expect(mockPlayBook).not.toHaveBeenCalled();
    });

    it('a pause: the start goes on with its press, which the store loads paused', async () => {
      await pressWhileReading(pausePressed);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
      expect(pausedAfter(mockPlayBook.mock.calls[0][10] as number)).toBe(true);
    });

    it('a pause: an episode still to fetch is not fetched', async () => {
      mockPodcastFetch = true;
      mockBook = { ...plainBook, episode: { show_path: 'Show', downloaded: false } };
      await pressWhileReading(pausePressed);
      expect(mockRequestFetch).not.toHaveBeenCalled();
      expect(mockPlayBook).not.toHaveBeenCalled();
    });
  });

  // fe#731: the rest of the app asks `startUnderWay` before it plays, closes or opens anything by
  // itself (the loaded book's end does).
  describe('its start, while another book plays', () => {
    const OTHER = { connectionId: 'c', libraryId: 1, path: 'Author/Loaded' };
    beforeEach(() => {
      setNowPlaying(OTHER);
      routeTo({});
      mockBookQuery = READING;
    });

    it('is on its way from the tap until its book is loaded', async () => {
      rememberRouteStart('c:1:Author/Book');
      expect(startUnderWay()).toBe(true);
      const r = await render(<PlayerScreen />);
      expect(startUnderWay()).toBe(true);
      let loads!: () => void;
      mockPlayBook.mockReturnValue(new Promise<void>((done) => (loads = done)));
      mockBookQuery = null;
      await r.rerender(<PlayerScreen />);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
      expect(startUnderWay()).toBe(true);
      await act(async () => {
        setNowPlaying(THIS_BOOK);
        loads();
      });
      expect(startUnderWay()).toBe(false);
      expect(mockSetParams).not.toHaveBeenCalled();
    });

    it("is a link's too, and over once the player is closed", async () => {
      const r = await render(<PlayerScreen />);
      expect(startUnderWay()).toBe(true);
      await r.unmount();
      expect(startUnderWay()).toBe(false);
    });

    it('goes on when the player is closed after its book was read', async () => {
      mockBookQuery = null;
      let loads!: () => void;
      mockPlayBook.mockReturnValue(new Promise<void>((done) => (loads = done)));
      const r = await render(<PlayerScreen />);
      await r.unmount();
      expect(startUnderWay()).toBe(true);
      await act(async () => loads());
      expect(startUnderWay()).toBe(false);
      expect(mockSetParams).not.toHaveBeenCalled();
    });

    it("is over, and says so, when its book can't be read", async () => {
      const r = await render(<PlayerScreen />);
      const error = new TypeError('Network request failed');
      mockBookQuery = { data: undefined, isError: true, error, fetchStatus: 'idle' };
      await r.rerender(<PlayerScreen />);
      expect(startUnderWay()).toBe(false);
      expect(mockToast.mock.calls).toEqual([[error]]);
      // The page is the loaded book's player now, and the same link is a new start.
      expect(mockSetParams).toHaveBeenCalledTimes(1);
      await r.rerender(<PlayerScreen />);
      expect(mockToast).toHaveBeenCalledTimes(1);
    });

    it('is over when the device is offline and holds no copy', async () => {
      mockBookQuery = { data: undefined, isLoading: false, fetchStatus: 'paused' };
      await render(<PlayerScreen />);
      expect(startUnderWay()).toBe(false);
      expect(mockToast).toHaveBeenCalledTimes(1);
    });

    it('is over when its book is never answered, and starts it when it is', async () => {
      jest.useFakeTimers();
      try {
        const r = await render(<PlayerScreen />);
        expect(startUnderWay()).toBe(true);
        // By an engine event: with the screen off the request's own timeout never runs.
        jest.setSystemTime(Date.now() + READ_WAIT_MS);
        await act(async () => engineTick());
        expect(startUnderWay()).toBe(false);
        mockBookQuery = null;
        await r.rerender(<PlayerScreen />);
        expect(mockPlayBook).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it("is over when the store never has its place, and the store's start goes on", async () => {
      jest.useFakeTimers();
      try {
        mockBookQuery = null;
        let loads!: () => void;
        mockPlayBook.mockReturnValue(new Promise<void>((done) => (loads = done)));
        await render(<PlayerScreen />);
        jest.setSystemTime(Date.now() + READ_WAIT_MS - 1);
        await act(async () => engineTick());
        expect(startUnderWay()).toBe(true);
        jest.setSystemTime(Date.now() + 1);
        await act(async () => engineTick());
        expect(startUnderWay()).toBe(false);
        await act(async () => loads());
        expect(mockPlayBook).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    // Nothing was loaded at the press; the car started a book while this one was read.
    it("leaves the page to a book loaded since, when its own can't be read", async () => {
      setNowPlaying(null);
      const r = await render(<PlayerScreen />);
      await act(async () => setNowPlaying(OTHER));
      const error = new TypeError('Network request failed');
      mockBookQuery = { data: undefined, isError: true, error, fetchStatus: 'idle' };
      await r.rerender(<PlayerScreen />);
      expect(startUnderWay()).toBe(false);
      expect(mockToast).not.toHaveBeenCalled();
      expect(mockSetParams).toHaveBeenCalledTimes(1);
    });

    it('is over, with the page saying why, for a book that is not in the library', async () => {
      const error = new ApiError(404, 'not found');
      mockBookQuery = { data: undefined, isError: true, error, fetchStatus: 'idle' };
      const r = await render(<PlayerScreen />);
      expect(startUnderWay()).toBe(false);
      expect(r.getByTestId('not-in-library-book')).toBeTruthy();
      expect(mockToast).not.toHaveBeenCalled();
      expect(mockSetParams).not.toHaveBeenCalled();
    });

    it('is over when its server never says whether it fetches the episode', async () => {
      jest.useFakeTimers();
      try {
        mockBook = { ...plainBook, episode: { show_path: 'Show', downloaded: false } };
        mockPodcastFetch = undefined;
        mockBookQuery = null;
        await render(<PlayerScreen />);
        expect(startUnderWay()).toBe(true);
        // By an engine event: Android stops the timers with the screen off.
        jest.setSystemTime(Date.now() + ROUTE_START_WAIT_MS);
        await act(async () => engineTick());
        expect(startUnderWay()).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    // fe#729: the same link opened again named the book the route already named, and started
    // nothing.
    it('called off by a play of the loaded book, the same link starts it again at once', async () => {
      const r = await render(<PlayerScreen />);
      await act(async () => playPressed());
      // Still being read: the page is the loaded book's already.
      expect(startUnderWay()).toBe(false);
      expect(mockSetParams).toHaveBeenCalledTimes(1);
      mockParams = {};
      await r.rerender(<PlayerScreen />);
      routeTo({});
      await r.rerender(<PlayerScreen />);
      expect(startUnderWay()).toBe(true);
      mockBookQuery = null;
      await r.rerender(<PlayerScreen />);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
    });

    it('called off by a play of the loaded book, the same link starts it again', async () => {
      const r = await render(<PlayerScreen />);
      playPressed();
      mockBookQuery = null;
      await r.rerender(<PlayerScreen />);
      expect(mockPlayBook).not.toHaveBeenCalled();
      expect(mockToast).not.toHaveBeenCalled();
      expect(mockSetParams.mock.calls).toEqual([
        [
          {
            connection: undefined,
            libraryId: undefined,
            path: undefined,
            position: undefined,
            track: undefined,
            file: undefined,
            filePos: undefined,
          },
        ],
      ]);
      mockParams = {};
      await r.rerender(<PlayerScreen />);
      routeTo({});
      await r.rerender(<PlayerScreen />);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
      expect(overtaken(mockPlayBook.mock.calls[0][10] as number)).toBe(false);
    });
  });

  // Nothing is loaded, this book is tapped on the phone, then another in the car: this one is
  // over, and the other's reads can still fail.
  describe('a start of another book that wins with nothing loaded', () => {
    const LATER = { connectionId: 'c', libraryId: 1, path: 'Author/Later' };
    const COULD_NOT = "Couldn't start this book. Try again.";
    async function laterStart() {
      routeTo({ position: '600' });
      rememberRouteStart('c:1:Author/Book');
      mockBookQuery = READING;
      const r = await render(<PlayerScreen />);
      let settle!: { answer: (source: object) => void; fail: (err: Error) => void };
      mockSource
        .mockReset()
        .mockReturnValue(new Promise((answer, fail) => (settle = { answer, fail })));
      const later = startBookInPlace(LATER).catch(() => false);
      mockBookQuery = null;
      await r.rerender(<PlayerScreen />);
      return { r, later, ...settle };
    }

    it('waits for it, then says this one could not start, and Retry starts it', async () => {
      const { r, later, fail } = await laterStart();
      expect(r.queryByText(COULD_NOT)).toBeNull();
      await act(async () => {
        fail(new Error('offline'));
        await later;
      });
      // Not started by itself.
      expect(await r.findByText(COULD_NOT)).toBeTruthy();
      expect(mockPlayBook).not.toHaveBeenCalled();
      mockPlayBook.mockImplementation(async () => setNowPlaying(THIS_BOOK));
      await fireEvent.press(r.getByText('Retry'));
      expect(r.queryByText(COULD_NOT)).toBeNull();
      expect(mockPlayBook.mock.calls.map((call) => [call[2], call[4]])).toEqual([[mockBook, 600]]);
      expect(overtaken(mockPlayBook.mock.calls[0][10] as number)).toBe(false);
    });

    // A full-screen modal: on an iPhone nothing else leaves it.
    it('can be closed from there', async () => {
      const { r, later, fail } = await laterStart();
      await act(async () => {
        fail(new Error('offline'));
        await later;
      });
      await r.findByText(COULD_NOT);
      mockRouter.canGoBack.mockReturnValueOnce(true);
      mockRouter.back.mockClear();
      await fireEvent.press(r.getByText('Close'));
      expect(mockRouter.back).toHaveBeenCalledTimes(1);
    });

    it('shows the other book once it plays, with no word of this one', async () => {
      const { r, later, answer } = await laterStart();
      mockPlayBook.mockImplementation(async () => setNowPlaying(LATER));
      await act(async () => {
        answer({ book: { rel_path: LATER.path }, local: true });
        await later;
      });
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
      expect(r.queryByText(COULD_NOT)).toBeNull();
    });

    it("shows the other's fetch while its server fetches it", async () => {
      const { r, later, fail } = await laterStart();
      await act(async () => {
        useEpisodeFetch.setState({ pending: { key: 'c:1:Show/E', phase: 'waiting' } as never });
        fail(new Error('handed on'));
        await later;
      });
      expect(await r.findByTestId('episode-fetch-panel')).toBeTruthy();
    });

    it('says so too when it was overtaken while the store looked its place up', async () => {
      let end!: () => void;
      mockPlayBook.mockReturnValueOnce(new Promise<void>((done) => (end = done)));
      routeTo({});
      const r = await render(<PlayerScreen />);
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
      expect(r.queryByText(COULD_NOT)).toBeNull();
      await act(async () => end());
      expect(await r.findByText(COULD_NOT)).toBeTruthy();
    });
  });

  // A link by one of the book's own files (a stale Up next entry, fe#147): the store has the book
  // under its own path.
  it("keeps its book when that is played again, also on a link by a part's path", async () => {
    routeTo({});
    mockParams.path = 'Author/Book/part-1.m4b';
    rememberRouteStart('c:1:Author/Book/part-1.m4b');
    await render(<PlayerScreen />);
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
    await act(async () => setNowPlaying(THIS_BOOK));
    await act(async () => {
      pausePressed();
      playPressed();
    });
    expect(mockSetParams).not.toHaveBeenCalled();
  });

  // The dock opens the loaded book's player while a start of another one is on its way.
  it('a route that shows the loaded book ends no start', async () => {
    const other = startPressed();
    setNowPlaying(THIS_BOOK);
    routeTo({});
    await render(<PlayerScreen />);
    expect(overtaken(other)).toBe(false);
  });

  it('starts a book that is not playing at its position, then never jumps there again', async () => {
    routeTo({ position: '600' });
    await render(<PlayerScreen />);
    expect(mockPlayBook.mock.calls.map((call) => call.slice(0, 6))).toEqual([
      ['c', 1, mockBook, mockChapters, 600, undefined],
    ]);
    // The book you're on leaves Up next (PLAYER-04), once, after its start.
    await waitFor(() =>
      expect(mockDrop.mock.calls).toEqual([['c', 1, 'Author/Book', 'Author/Book']]),
    );
    // playBook loads the book (already at 600), then the hot-swap replaces it.
    await act(async () => setNowPlaying(THIS_BOOK));
    await act(async () => setNowPlaying(THIS_BOOK));
    expect(mockSeekBook).not.toHaveBeenCalled();
    expect(mockPlayBook).toHaveBeenCalledTimes(1);
  });

  it("shows the gate for another person's book, and starts it once they are chosen", async () => {
    try {
      useProfiles.setState({
        hydrated: true,
        profiles: [
          { id: 'me', name: 'Chris', connectionIds: ['mine'] },
          { id: 'sam', name: 'Sam', connectionIds: ['c'] },
        ],
        activeProfileId: 'me',
      });
      routeTo({});
      // Its tap is dropped at the gate: a play since (of the other person's book) ends nothing.
      rememberRouteStart('c:1:Author/Book');
      const r = await render(<PlayerScreen />);
      expect(r.getByTestId('other-person-gate', { includeHiddenElements: true })).toBeTruthy();
      expect(mockPlayBook).not.toHaveBeenCalled();
      playPressed();
      // The switch: the start the gate held back happens now (no latch recorded it).
      await act(async () => useProfiles.setState({ activeProfileId: 'sam' }));
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
      expect(overtaken(mockPlayBook.mock.calls[0][10] as number)).toBe(false);
    } finally {
      resetProfilesForTests();
    }
  });

  describe('an episode not on its server yet (Bridge Phase 2d-1)', () => {
    const episodeBook = {
      rel_path: 'Author/Book',
      title: 'Monday',
      episode: { show_path: 'Author', downloaded: false },
    };

    it('hands it to the fetch, never to playBook, and shows the fetch in its place', async () => {
      mockBook = episodeBook;
      mockPodcastFetch = true;
      routeTo({ position: '30' });
      const r = await render(<PlayerScreen />);
      expect(mockPlayBook).not.toHaveBeenCalled();
      expect(mockRequestFetch.mock.calls).toEqual([
        [
          { connectionId: 'c', libraryId: 1, path: 'Author/Book' },
          episodeBook,
          { position: 30, track: undefined },
          { askedAt: undefined },
        ],
      ]);
      await act(async () =>
        useEpisodeFetch.setState({
          pending: { key: 'c:1:Author/Book', phase: 'waiting' } as never,
        }),
      );
      expect(r.getByTestId('episode-fetch-panel')).toBeTruthy();
      // Asked once: a re-render (the fetch's progress) does not ask again.
      await r.rerender(<PlayerScreen />);
      expect(mockRequestFetch).toHaveBeenCalledTimes(1);
    });

    it("waits for the server's flags before choosing how to start it", async () => {
      mockBook = episodeBook;
      mockPodcastFetch = undefined;
      routeTo({});
      const r = await render(<PlayerScreen />);
      expect(mockPlayBook).not.toHaveBeenCalled();
      expect(mockRequestFetch).not.toHaveBeenCalled();
      mockPodcastFetch = true;
      await r.rerender(<PlayerScreen />);
      expect(mockRequestFetch).toHaveBeenCalledTimes(1);
    });

    it('plays it as before on a server that does not fetch on demand', async () => {
      mockBook = episodeBook;
      mockPodcastFetch = false;
      routeTo({});
      await render(<PlayerScreen />);
      expect(mockRequestFetch).not.toHaveBeenCalled();
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
    });

    it("shows the next episode's fetch once its own episode ended, nothing loaded", async () => {
      mockBook = { ...episodeBook, episode: { show_path: 'Author', downloaded: true } };
      mockPodcastFetch = true;
      setNowPlaying(THIS_BOOK);
      routeTo({});
      const r = await render(<PlayerScreen />);
      // Up next's head, an episode still to fetch, while this one plays.
      await act(async () =>
        useEpisodeFetch.setState({ pending: { key: 'c:1:Show/Next', phase: 'waiting' } as never }),
      );
      expect(r.queryByTestId('episode-fetch-panel')).toBeNull();
      // It ends: nothing is loaded, and the fetch shows in its place.
      await act(async () => setNowPlaying(null));
      expect(r.getByTestId('episode-fetch-panel')).toBeTruthy();
      expect(mockPlayBook).not.toHaveBeenCalled();
    });

    it("never shows another episode's fetch before its own book starts", async () => {
      useEpisodeFetch.setState({ pending: { key: 'c:1:Show/Other', phase: 'waiting' } as never });
      // Still looking its place up.
      mockPlayBook.mockReturnValue(new Promise(() => {}));
      routeTo({});
      const r = await render(<PlayerScreen />);
      expect(r.queryByTestId('episode-fetch-panel')).toBeNull();
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
    });

    it('plays a downloaded episode at once', async () => {
      mockBook = { ...episodeBook, episode: { show_path: 'Author', downloaded: true } };
      mockPodcastFetch = true;
      routeTo({});
      await render(<PlayerScreen />);
      expect(mockRequestFetch).not.toHaveBeenCalled();
      expect(mockPlayBook).toHaveBeenCalledTimes(1);
    });
  });
});

// CONNECT-03: a route whose book isn't there, or the player opened bare with nothing
// loaded, says so with Close and Home instead of an endless spinner.
describe('a player route with no book to show', () => {
  it('shows not-in-library for a book the server answers 404 for, with no start', async () => {
    mockBookQuery = { data: undefined, error: new ApiError(404, 'not found'), isError: true };
    routeTo({});
    const r = await render(<PlayerScreen />);
    expect(r.getByTestId('not-in-library-book')).toBeTruthy();
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  it('shows not-in-library for a 404 even while another book plays', async () => {
    setNowPlaying({ connectionId: 'c', libraryId: 1, path: 'Other/Book' });
    mockBookQuery = { data: undefined, error: new ApiError(404, 'not found'), isError: true };
    routeTo({});
    const r = await render(<PlayerScreen />);
    expect(r.getByTestId('not-in-library-book')).toBeTruthy();
  });

  it('plays on a book still in the cache whose refetch is a 404 (a moved download)', async () => {
    mockBookQuery = { data: mockBook, error: new ApiError(404, 'not found'), isError: true };
    routeTo({});
    const r = await render(<PlayerScreen />);
    expect(r.queryByTestId('not-in-library-book')).toBeNull();
    await waitFor(() => expect(mockPlayBook).toHaveBeenCalled());
  });

  it('asks nothing for a library id that is not a number (frontend#129)', async () => {
    mockBookQuery = { data: undefined, error: null, isError: false };
    mockParams = { connection: 'c', libraryId: 'abc', path: 'Author/Book' };
    const r = await render(<PlayerScreen />);
    expect(r.getByTestId('not-in-library-book')).toBeTruthy();
    expect(mockBookOpts.every((o) => (o as { enabled: boolean }).enabled === false)).toBe(true);
  });

  it('says nothing is playing when opened bare with nothing loaded', async () => {
    mockBookQuery = { data: undefined, error: null, isError: false };
    mockParams = {};
    const r = await render(<PlayerScreen />);
    expect(r.getByTestId('not-in-library-nothing')).toBeTruthy();
    // Close on a cold load (nothing to go back to) goes Home.
    await fireEvent.press(r.getByText('Close'));
    expect(mockRouter.dismissTo).toHaveBeenCalledWith('/');
  });

  it('opened bare shows the loaded book', async () => {
    setNowPlaying(THIS_BOOK);
    mockBookQuery = { data: undefined, error: null, isError: false };
    mockParams = {};
    const r = await render(<PlayerScreen />);
    expect(r.queryByTestId('not-in-library-nothing')).toBeNull();
  });

  it('keeps a Retry for a failure that may pass', async () => {
    const refetch = jest.fn();
    mockBookQuery = { data: undefined, error: new ApiError(503, 'busy'), isError: true, refetch };
    routeTo({});
    const r = await render(<PlayerScreen />);
    expect(r.queryByTestId('not-in-library-book')).toBeNull();
    expect(startUnderWay()).toBe(false);
    await fireEvent.press(r.getByText('Retry'));
    expect(refetch).toHaveBeenCalled();
    // A press of its own, on its way again.
    expect(startUnderWay()).toBe(true);
  });

  // fe#603: opened while its server is down, the player said "Could not load this book."
  // with a Retry that cannot work.
  it("says its server isn't answering, with no Retry, when the server is down", async () => {
    useReachability.setState({ online: { c: false } });
    mockBookQuery = {
      data: undefined,
      error: new TypeError('Network request failed'),
      isError: true,
      refetch: jest.fn(),
    };
    routeTo({});
    const r = await render(<PlayerScreen />);
    expect(r.getByText("The server isn't answering")).toBeTruthy();
    expect(r.getByText('This page loads again once the server answers.')).toBeTruthy();
    expect(r.queryByText('Could not load this book.')).toBeNull();
    expect(r.queryByText('Retry')).toBeNull();
  });
});
