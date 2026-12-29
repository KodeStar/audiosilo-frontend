import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen } from '@testing-library/react-native';
import { AppState } from 'react-native';

import type { QueueEntry, UserStats } from '@/api/types';
import { setFontScale } from '@/testing/font-scale';
import { mockQueue } from '@/testing/player-store-mock';
import { mountWithPortal } from '@/testing/render-overlay';
import type { UpNextAnswer } from '@/playback/up-next-resolver';

const mockReplace = jest.fn();
jest.mock('expo-router', () => ({
  router: {
    replace: (h: unknown) => mockReplace(h),
    back: jest.fn(),
    canGoBack: () => true,
    push: jest.fn(),
  },
}));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
let mockEntry: { status: string; progress: number } | undefined;
jest.mock('@/downloads/store', () => ({ useDownloadEntry: () => mockEntry }));
let mockLayout: 'phone' | 'desktop' = 'desktop';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));
jest.mock('@/stores/session', () => ({
  ...jest.requireActual('@/stores/session'),
  useConnectionName: () => 'Hearthside',
}));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ toast: (o: unknown) => mockToast(o) }));
jest.mock('@/lib/support', () => ({ openExternalUrl: jest.fn() }));
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));

const mockStart = jest.fn();
let mockAppState = 'active';
let mockUnderWay = false;
jest.mock('./start-book', () => ({
  startBookInPlace: (t: unknown) => mockStart(t),
  startUnderWay: () => mockUnderWay,
}));
const mockFinishBook = jest.fn();
const mockStop = jest.fn();
jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  return {
    selectBookPosition: (s: { position: number }) => s.position,
    usePlayer: create(() => ({
      nowPlaying: null,
      snapshot: { state: 'idle' },
      rate: 1,
      position: 0,
      finishBook: () => mockFinishBook(),
      stop: () => mockStop(),
    })),
  };
});

const mockHistory = jest.fn();
jest.mock('@/api/provider', () => {
  const { QueryClient: QC } = jest.requireActual('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } }),
    useOptionalApi: () => ({
      history: (...a: unknown[]) => mockHistory(...a),
      coverUrl: () => 'https://s/cover',
      authHeaders: () => ({}),
    }),
    useCid: (id?: string) => id || 'c1',
    ConnectionScope: ({ children }: { children: unknown }) => children,
  };
});

let mockCaps: Record<string, boolean | undefined> = {};
let mockMeta: unknown;
let mockPublisher: string | undefined;
let mockEnded = true;
let mockSavedFinished = false;
let mockSavedSpeed = 1.25;
let mockStats: UserStats | undefined;
type MockRating = { library_id: number; path: string; rating: number; note: string };
let mockRating: MockRating | null | undefined = null;
let mockMyRatings: MockRating[] | undefined = [];
const mockSetRating = jest.fn();
const mockRemove = jest.fn();
jest.mock('@/api/hooks', () => {
  const { CapabilityError, cachedCapability, historyQuery, qk, queueQuery } =
    jest.requireActual('@/api/hooks');
  return {
    CapabilityError,
    cachedCapability,
    historyQuery,
    qk,
    queueQuery,
    useCapability: (flag: string) => mockCaps[flag],
    useBook: () => ({
      data: {
        title: 'The Way of Kings',
        author: 'Brandon Sanderson',
        narrator: 'Michael Kramer',
        series: 'The Stormlight Archive',
        series_index: 1,
        duration: 36_000,
        asin: 'B003ZWFO7E',
        published: '2010-08-31',
        publisher: mockPublisher,
      },
    }),
    useBookMeta: () => ({ data: mockMeta }),
    useBookProgress: () => ({
      data: { playback_speed: mockSavedSpeed, finished: mockSavedFinished },
    }),
    useMyStats: () => ({ data: mockStats, isLoading: false }),
    useAllProgressAll: () => ({ progress: [] }),
    useRating: () => ({ data: mockRating }),
    useMyRatings: () => ({ data: mockMyRatings, isError: false }),
    useSetRating: () => ({ mutateAsync: mockSetRating, isPending: false }),
    removeFromQueue: (_cid: string, _client: unknown, v: unknown) => mockRemove(v),
  };
});

jest.mock('@/api/connection-clients', () => ({ resolveClient: () => ({}) }));

const mockResolve = jest.fn();
jest.mock('@/playback/up-next-resolver', () => ({
  ...jest.requireActual('@/playback/up-next-resolver'),
  resolveUpNext: (...a: unknown[]) => mockResolve(...a),
}));
jest.mock('@/playback/up-next-sources', () => ({ upNextSources: () => ({}) }));

/* eslint-disable import/first */
import { queryClient } from '@/api/provider';
import { contentKey } from '@/lib/content-key';
import { formatReleaseDate } from '@/lib/format';
import { playerHref } from '@/lib/paths';
import { pausePressed, playPressed, startPressed } from '@/playback/latest-press';
import { usePlayer } from '@/playback/store';
import { useSettings } from '@/stores/settings';

import { EndCredits } from './end-credits';
import { useAutoPlayHold } from './end-of-book';
/* eslint-enable import/first */

const PATH = 'Sanderson/The Way of Kings';
/** One file of 1000 s, of known length. */
const QUEUE = mockQueue({ chapters: [], total: 1000 });
const setPlayer = (s: object) =>
  (usePlayer as unknown as { setState: (s: object) => void }).setState(s);

const queueHead: UpNextAnswer = {
  next: {
    connectionId: 'c1',
    libraryId: 1,
    path: 'Weir/Project Hail Mary',
    title: 'Project Hail Mary',
    author: 'Andy Weir',
    duration: 58_000,
    source: 'queue',
    queueEntry: { library_id: 1, path: 'Weir/Project Hail Mary' },
  },
};
const seriesNext: UpNextAnswer = {
  next: {
    connectionId: 'c1',
    libraryId: 1,
    path: 'Sanderson/Words of Radiance',
    title: 'Words of Radiance',
    author: 'Brandon Sanderson',
    duration: 173_700,
    source: 'series',
    series: { name: 'The Stormlight Archive', position: '2' },
  },
};

function stats(finished: { path: string; title: string }[], total: number): UserStats {
  return {
    range: '2026',
    from: '',
    to: '',
    timezone: 'UTC',
    utc_offset: 0,
    totals: { listened: 0, sessions: 0, books: 0, finished: total },
    previous: { listened: 0, sessions: 0, books: 0, finished: 0 },
    estimated: 0,
    days: [],
    hour_weekday: [],
    top_books: [],
    top_authors: [],
    top_narrators: [],
    top_series: [],
    finished_books: finished.map((b) => ({
      library_id: 1,
      path: b.path,
      title: b.title,
      author: 'A',
      finished_at: '',
    })),
    playback: [],
    clients: [],
  };
}

async function mount() {
  const view = await mountWithPortal(
    <QueryClientProvider client={queryClient as QueryClient}>
      <EndCredits connectionId="c1" libraryId={1} path={PATH} ended={mockEnded} />
    </QueryClientProvider>,
  );
  // Let the next book and the history settle.
  await act(async () => {});
  return view;
}

beforeEach(() => {
  queryClient.clear();
  queryClient.setQueryData(['queue', 'c1'], [
    { library_id: 1, path: 'Weir/Project Hail Mary', added_at: '' },
  ] satisfies QueueEntry[]);
  queryClient.setQueryData(['server', 'c1'], { capabilities: { queue: true } });
  mockCaps = { queue: true, next_book: true, ratings: true, user_stats: true };
  mockMeta = undefined;
  mockPublisher = undefined;
  mockStats = undefined;
  mockEnded = true;
  mockSavedFinished = false;
  mockSavedSpeed = 1.25;
  mockRating = null;
  mockMyRatings = [];
  mockEntry = undefined;
  mockLayout = 'desktop';
  mockReplace.mockReset();
  mockToast.mockReset();
  mockFinishBook.mockReset();
  mockStop.mockReset().mockResolvedValue(undefined);
  mockStart.mockReset().mockResolvedValue(true);
  mockAppState = 'active';
  Object.defineProperty(AppState, 'currentState', { get: () => mockAppState, configurable: true });
  mockRemove.mockReset().mockResolvedValue(undefined);
  mockSetRating.mockReset().mockResolvedValue({});
  mockResolve.mockReset().mockResolvedValue(queueHead);
  mockHistory.mockReset().mockResolvedValue([
    { started_at: '2026-10-01T20:00:00Z', ended_at: '2026-10-01T21:30:00Z' },
    { started_at: '2026-10-04T20:00:00Z', ended_at: '2026-10-04T21:00:00Z' },
  ]);
  useSettings.setState({ autoPlayNext: false, defaultRate: 1 });
  setPlayer({
    nowPlaying: null,
    snapshot: { state: 'idle' },
    rate: 1,
    position: 0,
  });
  useAutoPlayHold.setState({ key: null });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('EndCredits', () => {
  it('shows the finished book, its listening and the queue head as up next', async () => {
    await mount();
    expect(screen.getByText('End of book')).toBeTruthy();
    expect(screen.getByText('The Way of Kings')).toBeTruthy();
    expect(screen.getByText('Brandon Sanderson · read by Michael Kramer')).toBeTruthy();
    expect(screen.getByText('2h 30m')).toBeTruthy();
    expect(screen.getByText('2 days')).toBeTruthy();
    expect(screen.getByText('1.25×')).toBeTruthy();
    // The eyebrow of a reason without values (the queue's) renders as written.
    expect(screen.getByText('Up next · from your queue')).toBeTruthy();
    expect(screen.getByText('Project Hail Mary').props.numberOfLines).toBe(2);
    expect(screen.getByText('16h 6m · Streams from Hearthside')).toBeTruthy();
    expect(mockHistory).toHaveBeenCalledWith(1, PATH, 500);
  });

  it.each(['phone', 'desktop'] as const)(
    'centres the End of book eyebrow on the page (%s): equal side slots around it',
    async (layout) => {
      mockLayout = layout;
      await mount();
      const eyebrow = screen.getByText('End of book');
      const classes = (el: { props: { className?: unknown } }) => String(el.props.className ?? '');
      expect(classes(eyebrow)).toContain('text-center');
      // Not flex-1 itself: that centred it on the gap between two buttons of different
      // widths, off the page's centre line.
      expect(classes(eyebrow)).not.toContain('flex-1');
      for (const id of ['end-credits-bar-start', 'end-credits-bar-end']) {
        expect(classes(screen.getByTestId(id))).toContain('flex-1');
      }
      expect(classes(screen.getByTestId('end-credits-bar-start'))).toContain('justify-start');
      expect(classes(screen.getByTestId('end-credits-bar-end'))).toContain('justify-end');
    },
  );

  // fe#267: at iOS's AX5 "Credits" wrapped a letter per line beside the eyebrow and the
  // three tiles cut their labels ("Tim...").
  it('under large text gives the eyebrow its own row and stacks the tiles', async () => {
    const classes = (el: { props: { className?: unknown } }) => String(el.props.className ?? '');
    try {
      await setFontScale(3);
      await mount();
      expect(classes(screen.getByTestId('end-credits-bar-end'))).toContain('shrink-0');
      expect(classes(screen.getByTestId('end-credits-bar-end'))).not.toContain('flex-1');
      expect(classes(screen.getByTestId('end-credits-tiles'))).not.toContain('flex-row');
      for (const tile of screen.getAllByTestId('end-credits-tile')) {
        expect(classes(tile)).toContain('w-full');
      }
      expect(screen.getByText('Time listened').props.numberOfLines).toBeUndefined();
      expect(screen.getByText('Project Hail Mary').props.numberOfLines).toBeUndefined();
      expect(screen.getByText('Up next · from your queue').props.numberOfLines).toBeUndefined();
      expect(
        screen.getByText('16h 6m · Streams from Hearthside').props.numberOfLines,
      ).toBeUndefined();
    } finally {
      await setFontScale(1);
    }
  });

  it("says the speed the book plays at: its saved one, else the listener's default", async () => {
    mockSavedSpeed = 0;
    useSettings.setState({ defaultRate: 1.1 });
    await mount();
    expect(screen.getByText('1.1×')).toBeTruthy();
  });

  it('Play now plays the queue head and takes it off Up next', async () => {
    await mount();
    await fireEvent.press(screen.getByLabelText('Play Project Hail Mary now'));
    // Started here, in place: the player route only shows it.
    expect(mockStart).toHaveBeenCalledWith(queueHead.next);
    expect(mockReplace).toHaveBeenCalledWith(playerHref('c1', 1, 'Weir/Project Hail Mary'));
    expect(mockFinishBook).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: 'Weir/Project Hail Mary' });
  });

  // fe#716: another loaded book was played while the next one was read.
  it('says nothing of a start the loaded book took over', async () => {
    mockStart.mockImplementationOnce(async () => {
      playPressed();
      return false;
    });
    await mount();
    await fireEvent.press(screen.getByLabelText('Play Project Hail Mary now'));
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('a start that fails says so, stops the countdown and leaves Play now to try again', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    mockStart.mockRejectedValueOnce(new Error('offline'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await mount();
    await act(async () => {
      jest.advanceTimersByTime(15_500);
    });
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith({
      title: "Couldn't start Project Hail Mary. Try again.",
    });
    expect(mockReplace).not.toHaveBeenCalled();
    // Nothing left the queue for a book that never started.
    expect(mockRemove).not.toHaveBeenCalled();
    expect(screen.queryByLabelText(/Starts in/)).toBeNull();
    await act(async () => {
      jest.advanceTimersByTime(20_000);
    });
    expect(mockStart).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByText('Play now'));
    expect(mockStart).toHaveBeenCalledTimes(2);
    expect(mockReplace).toHaveBeenCalledWith(playerHref('c1', 1, 'Weir/Project Hail Mary'));
    warn.mockRestore();
  });

  it('closed while the next book starts, it plays on without the player taking over', async () => {
    let started: (ok: boolean) => void = () => {};
    mockStart.mockReturnValueOnce(new Promise<boolean>((r) => (started = r)));
    const view = await mount();
    await fireEvent.press(screen.getByLabelText('Play Project Hail Mary now'));
    await view.unmount();
    await act(async () => started(true));
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: 'Weir/Project Hail Mary' });
  });

  it('counts down 15 seconds, then plays the queue head', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    await mount();
    expect(screen.getByLabelText('Starts in 15 seconds')).toBeTruthy();
    expect(screen.getByText('Not now')).toBeTruthy();
    await act(async () => {
      jest.advanceTimersByTime(14_000);
    });
    expect(mockReplace).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(1_500);
    });
    expect(mockReplace).toHaveBeenCalledWith(playerHref('c1', 1, 'Weir/Project Hail Mary'));
    expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: 'Weir/Project Hail Mary' });
  });

  // fe#716: a book asked for from the car while the credits count down is still being read.
  it('a countdown that runs out while another start is on its way starts nothing', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    mockUnderWay = true;
    try {
      await mount();
      await act(async () => {
        jest.advanceTimersByTime(16_000);
      });
      expect(mockStart).not.toHaveBeenCalled();
      expect(mockToast).not.toHaveBeenCalled();
      // A press is the listener's, and starts it all the same.
      await fireEvent.press(screen.getByLabelText('Play Project Hail Mary now'));
      expect(mockStart).toHaveBeenCalledTimes(1);
    } finally {
      mockUnderWay = false;
    }
  });

  // Another book was started meanwhile (the car, a headset) and has loaded, or was paused again:
  // the countdown replaced it, or played over the pause.
  it.each<[string, () => void]>([
    ['a start', () => void startPressed()],
    ['a play', playPressed],
    ['a pause', pausePressed],
    [
      'a book the player took over with no press told',
      () =>
        setPlayer({
          nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'Other', queue: QUEUE },
          snapshot: { state: 'playing' },
        }),
    ],
  ])('%s after the countdown began ends it, and Play now still starts', async (_what, press) => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    await mount();
    await act(async () => {
      jest.advanceTimersByTime(5_000);
      press();
    });
    await act(async () => {
      jest.advanceTimersByTime(20_000);
    });
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalled();
    expect(screen.queryByLabelText(/Starts in/)).toBeNull();
    await fireEvent.press(screen.getByLabelText('Play Project Hail Mary now'));
    expect(mockStart).toHaveBeenCalledTimes(1);
  });

  it('presses made before the book ended leave the countdown be', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    mockEnded = false;
    setPlayer({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: PATH, queue: QUEUE },
      snapshot: { state: 'playing' },
      position: 990,
    });
    await mount();
    pausePressed();
    playPressed();
    await act(async () => {
      setPlayer({ nowPlaying: null, snapshot: { state: 'idle' } });
    });
    await act(async () => {
      jest.advanceTimersByTime(16_000);
    });
    expect(mockStart).toHaveBeenCalledTimes(1);
  });

  it('a countdown that runs out in the background starts the book in place, then shows the player on return', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    mockAppState = 'background';
    let onChange: ((s: string) => void) | undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _: string,
      l: (s: string) => void,
    ) => {
      onChange = l;
      return { remove: () => (onChange = undefined) };
    }) as unknown as typeof AppState.addEventListener);
    await mount();
    await act(async () => {
      jest.advanceTimersByTime(15_500);
    });
    expect(mockStart).toHaveBeenCalledWith(queueHead.next);
    // No modal from the background (iOS came back to a black screen).
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: 'Weir/Project Hail Mary' });
    mockAppState = 'active';
    await act(async () => onChange?.('active'));
    expect(mockReplace).toHaveBeenCalledWith(playerHref('c1', 1, 'Weir/Project Hail Mary'));
  });

  it('counts only the time it saw: woken hours later, the countdown goes on from where it stopped', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    await mount();
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    expect(screen.getByLabelText('Starts in 10 seconds')).toBeTruthy();
    // The phone locks with the credits up: the app is suspended, and no tick runs for an
    // hour. The first tick after waking must not read that hour as countdown.
    jest.setSystemTime(Date.now() + 3_600_000);
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    expect(mockStart).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Starts in 10 seconds')).toBeTruthy();
    await act(async () => {
      jest.advanceTimersByTime(9_000);
    });
    expect(mockStart).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(1_500);
    });
    expect(mockStart).toHaveBeenCalledWith(queueHead.next);
  });

  it('holds the countdown for a book that ended under the sleep timer, keeping Play now', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    useAutoPlayHold.setState({ key: contentKey('c1', 1, PATH) });
    await mount();
    expect(screen.queryByLabelText(/Starts in/)).toBeNull();
    expect(screen.queryByText('Not now')).toBeNull();
    await act(async () => {
      jest.advanceTimersByTime(20_000);
    });
    expect(mockStart).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Play now'));
    expect(mockStart).toHaveBeenCalledWith(queueHead.next);
  });

  it('opened before the end, starts nothing when the book ends under the sleep timer', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    mockEnded = false;
    setPlayer({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: PATH, queue: QUEUE },
      snapshot: { state: 'playing' },
      position: 990,
    });
    await mount();
    expect(screen.getByText('Starting in 10s')).toBeTruthy();
    // The end, as startBookEndWatch handles it: the hold for this book, then finishBook.
    await act(async () => {
      useAutoPlayHold.setState({ key: contentKey('c1', 1, PATH) });
      setPlayer({ nowPlaying: null, snapshot: { state: 'idle' } });
    });
    await act(async () => {
      jest.advanceTimersByTime(20_000);
    });
    expect(mockStart).not.toHaveBeenCalled();
    expect(screen.getByText('Play now')).toBeTruthy();
  });

  it('Not now stops the countdown and keeps Play now', async () => {
    jest.useFakeTimers();
    useSettings.setState({ autoPlayNext: true });
    await mount();
    await fireEvent.press(screen.getByText('Not now'));
    await act(async () => {
      jest.advanceTimersByTime(20_000);
    });
    expect(mockReplace).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Starts in 15 seconds')).toBeNull();
    expect(screen.getByText('Play now')).toBeTruthy();
  });

  it('a book still playing mid-way counts its remaining audio; Play now leaves it unfinished', async () => {
    useSettings.setState({ autoPlayNext: true });
    mockEnded = false;
    queryClient.setQueryData(['queue', 'c1'], [
      { library_id: 1, path: 'Weir/Project Hail Mary', added_at: '' },
      { library_id: 1, path: PATH, added_at: '' },
    ] satisfies QueueEntry[]);
    setPlayer({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: PATH, queue: QUEUE },
      snapshot: { state: 'playing' },
      rate: 1.5,
      position: 865,
    });
    await mount();
    // 135 s of audio at 1.5x end in 90 s.
    expect(screen.getByText('Starting in 1m 30s')).toBeTruthy();
    // No ring: nothing starts before the book ends.
    expect(screen.queryByLabelText(/Starts in/)).toBeNull();
    expect(screen.getByText('1.5×')).toBeTruthy();
    await fireEvent.press(screen.getByText('Play now'));
    await act(async () => {});
    // Opened early from the full player: the listener only wanted what's next. The book
    // stops with its place saved, is not finished (so its download stays) and stays on
    // Up next; only the next book, which now plays, leaves the queue.
    expect(mockFinishBook).not.toHaveBeenCalled();
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(mockStart).toHaveBeenCalledWith(queueHead.next);
    expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: 'Weir/Project Hail Mary' }]]);
    expect(mockReplace).toHaveBeenCalledWith(playerHref('c1', 1, 'Weir/Project Hail Mary'));
  });

  it('Play now finishes a loaded book within the end tolerance and takes it off Up next even when the next fails to start', async () => {
    mockEnded = false;
    queryClient.setQueryData(['queue', 'c1'], [
      { library_id: 1, path: 'Weir/Project Hail Mary', added_at: '' },
      { library_id: 1, path: PATH, added_at: '' },
    ] satisfies QueueEntry[]);
    setPlayer({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: PATH, queue: QUEUE },
      snapshot: { state: 'playing', trackIndex: 0 },
      position: 997,
    });
    mockStart.mockRejectedValueOnce(new Error('offline'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await mount();
    await fireEvent.press(screen.getByText('Play now'));
    await act(async () => {});
    expect(mockFinishBook).toHaveBeenCalledTimes(1);
    expect(mockStop).not.toHaveBeenCalled();
    // It is finished: it leaves Up next; the next book, which did not start, stays.
    expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: PATH }]]);
    warn.mockRestore();
  });

  it('Play now never finishes a book paused at the end of a partial download (D3, fe#185)', async () => {
    mockEnded = false;
    queryClient.setQueryData(['queue', 'c1'], [
      { library_id: 1, path: 'Weir/Project Hail Mary', added_at: '' },
      { library_id: 1, path: PATH, added_at: '' },
    ] satisfies QueueEntry[]);
    // Its queue is the downloaded part: the place at its end is not the book's end.
    setPlayer({
      nowPlaying: {
        connectionId: 'c1',
        libraryId: 1,
        path: PATH,
        queue: { ...QUEUE, partial: { bookDuration: 3000 } },
      },
      snapshot: { state: 'paused', trackIndex: 0 },
      position: 1000,
    });
    await mount();
    await fireEvent.press(screen.getByText('Play now'));
    await act(async () => {});
    expect(mockFinishBook).not.toHaveBeenCalled();
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: 'Weir/Project Hail Mary' }]]);
  });

  // fe#663: a file of unknown length plays on past the next one's start, and past the total.
  it('Play now never finishes a book playing in a file of unknown length', async () => {
    mockEnded = false;
    setPlayer({
      nowPlaying: {
        connectionId: 'c1',
        libraryId: 1,
        path: PATH,
        queue: {
          tracks: [{ duration: 600 }, {}, { duration: 400 }],
          offsets: [0, 600, 600],
          total: 1000,
        },
      },
      snapshot: { state: 'playing', trackIndex: 1 },
      position: 1100,
    });
    await mount();
    await fireEvent.press(screen.getByText('Play now'));
    await act(async () => {});
    expect(mockFinishBook).not.toHaveBeenCalled();
    expect(mockStop).toHaveBeenCalledTimes(1);
  });

  it('Play now finishes a book opened by its end that is still loaded', async () => {
    setPlayer({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: PATH, queue: QUEUE },
      snapshot: { state: 'ended' },
      position: 1000,
    });
    await mount();
    await fireEvent.press(screen.getByText('Play now'));
    await act(async () => {});
    expect(mockFinishBook).toHaveBeenCalledTimes(1);
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockStart).toHaveBeenCalledWith(queueHead.next);
  });

  it('takes the book off Up next when opened by its end', async () => {
    queryClient.setQueryData(['queue', 'c1'], [
      { library_id: 1, path: 'Weir/Project Hail Mary', added_at: '' },
      { library_id: 1, path: PATH, added_at: '' },
    ] satisfies QueueEntry[]);
    await mount();
    expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: PATH }]]);
  });

  it('leaves the queue alone when opened for a book that has not ended', async () => {
    mockEnded = false;
    queryClient.setQueryData(['queue', 'c1'], [
      { library_id: 1, path: PATH, added_at: '' },
    ] satisfies QueueEntry[]);
    await mount();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('names the series place of a series next and where it plays from', async () => {
    mockResolve.mockResolvedValue(seriesNext);
    mockEntry = { status: 'downloading', progress: 0.52 };
    await mount();
    expect(screen.getByText('Up next · The Stormlight Archive, book 2')).toBeTruthy();
    expect(screen.getByText('48h 15m · Downloading, 52%')).toBeTruthy();
    await fireEvent.press(screen.getByText('Play now'));
    // Not from the queue: nothing to take off it.
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('shows a community next book that is not on this server as a ghost, never played', async () => {
    mockResolve.mockResolvedValue({
      next: null,
      unplaced: { title: 'Words of Radiance', position: '2', webUrl: 'https://meta/w2' },
    });
    useSettings.setState({ autoPlayNext: true });
    await mount();
    expect(screen.getByText('The next book is not on this server')).toBeTruthy();
    expect(
      screen.getByText(
        'Next in the series: book 2, Words of Radiance, which is not on this server.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Play now')).toBeNull();
  });

  it('says the series has ended when nothing follows', async () => {
    mockResolve.mockResolvedValue({ next: null });
    await mount();
    expect(screen.getByText('End of the series')).toBeTruthy();
    expect(
      screen.getByText("That's every book in The Stormlight Archive on this server so far."),
    ).toBeTruthy();
  });

  it('rates the book with a toast, keeping the saved note', async () => {
    mockRating = { library_id: 1, path: PATH, rating: 2, note: 'Slow start' };
    await mount();
    const group = screen.getByLabelText('Your rating');
    expect(group).toBeTruthy();
    expect(screen.getByLabelText('2 stars')).toBeChecked();
    expect(screen.getByLabelText('4 stars')).not.toBeChecked();
    await fireEvent.press(screen.getByLabelText('4 stars'));
    expect(mockSetRating).toHaveBeenCalledWith({
      libraryId: 1,
      path: PATH,
      rating: 4,
      note: 'Slow start',
    });
    await act(async () => {});
    expect(mockToast).toHaveBeenCalledWith({ title: 'Rating saved' });
    expect(screen.getByLabelText('4 stars')).toBeChecked();
  });

  it('waits for the saved rating before taking one: a PUT without its note erases it', async () => {
    mockRating = undefined; // the GET is on its way (or failed)
    await mount();
    expect(screen.getByLabelText('4 stars')).toBeDisabled();
    await fireEvent.press(screen.getByLabelText('4 stars'));
    expect(mockSetRating).not.toHaveBeenCalled();
  });

  it("keeps the note of the book's rating when the finished path is one of its parts", async () => {
    // A part/disc path rates its book, but the GET of exactly that path finds nothing.
    mockRating = null;
    mockMyRatings = [
      { library_id: 1, path: 'Sanderson/The Way', rating: 5, note: 'Not this one' },
      { library_id: 2, path: 'Sanderson', rating: 1, note: 'Another library' },
      {
        library_id: 1,
        path: PATH.slice(0, PATH.lastIndexOf('/')),
        rating: 3,
        note: 'Disc 2 drags',
      },
    ];
    await mount();
    expect(screen.getByLabelText('3 stars')).toBeChecked();
    await fireEvent.press(screen.getByLabelText('4 stars'));
    expect(mockSetRating).toHaveBeenCalledWith(expect.objectContaining({ note: 'Disc 2 drags' }));
  });

  it('hides the rating without the ratings capability', async () => {
    mockCaps = { ...mockCaps, ratings: false };
    await mount();
    expect(screen.queryByText('How was it?')).toBeNull();
    expect(screen.queryByLabelText('Your rating')).toBeNull();
  });

  it('puts the book on the year shelf with its number when the stats have the year', async () => {
    mockStats = stats(
      [
        { path: 'B/Two', title: 'Two' },
        { path: 'A/One', title: 'One' },
      ],
      2,
    );
    await mount();
    expect(screen.getByText('Book 3 this year · you finished')).toBeTruthy();
    expect(screen.getByLabelText('3 books finished this year')).toBeTruthy();
  });

  it('numbers only a finished book: reopened later, the saved progress decides', async () => {
    mockStats = stats([{ path: 'A/One', title: 'One' }], 1);
    mockEnded = false;
    await mount();
    expect(screen.queryByText(/this year · you finished/)).toBeNull();
  });

  it('numbers a book reopened later whose saved progress is finished', async () => {
    mockStats = stats(
      [
        { path: PATH, title: 'The Way of Kings' },
        { path: 'A/One', title: 'One' },
      ],
      2,
    );
    mockEnded = false;
    mockSavedFinished = true;
    await mount();
    expect(screen.getByText('Book 2 this year · you finished')).toBeTruthy();
  });

  it('shows no year number without the stats capability', async () => {
    mockCaps = { ...mockCaps, user_stats: false };
    await mount();
    expect(screen.queryByText(/this year · you finished/)).toBeNull();
  });

  it('opens the credits with the path on the server', async () => {
    await mount();
    const page = () => screen.getByTestId('end-credits-page', { includeHiddenElements: true });
    expect(page().props.accessibilityElementsHidden).toBe(false);
    await fireEvent.press(screen.getByText('Credits'));
    expect(screen.getByText('Written by')).toBeTruthy();
    // The page behind the dialog is out of a screen reader's reach (fe#305).
    expect(page().props.accessibilityElementsHidden).toBe(true);
    expect(page().props.importantForAccessibility).toBe('no-hide-descendants');
    expect(screen.getByText('Read by')).toBeTruthy();
    expect(screen.getByText('Released')).toBeTruthy();
    // The date the listener's way, never the stored `2010-08-31`.
    expect(screen.getByText(formatReleaseDate('2010-08-31'))).toBeTruthy();
    expect(screen.queryByText('2010-08-31')).toBeNull();
    expect(screen.getByText(PATH)).toBeTruthy();
  });

  it("shows the matched recording's release date, as the book page does", async () => {
    // A match fills the book's `published` with the year the work was first published:
    // "Released" is this audiobook's own date.
    mockCaps = { ...mockCaps, metadata: true };
    mockMeta = {
      matched: true,
      work: { id: 'w1', title: 'The Way of Kings' },
      recording: { id: 'r1', narrators: [], release_date: '2011-03-15', publisher: 'Macmillan' },
    };
    await mount();
    await fireEvent.press(screen.getByText('Credits'));
    expect(screen.getByText(formatReleaseDate('2011-03-15'))).toBeTruthy();
    expect(screen.queryByText(formatReleaseDate('2010-08-31'))).toBeNull();
    // No publisher of the server's own: the recording's.
    expect(screen.getByText('Macmillan')).toBeTruthy();
  });

  it.each([
    ['https://meta.example/work?id=w1', true],
    ['javascript:alert(1)', false],
    ['', false],
  ])("links the community credit to the work's page %j only when http(s)", async (url, link) => {
    mockCaps = { ...mockCaps, metadata: true };
    mockMeta = {
      matched: true,
      work: {
        id: 'w1',
        title: 'The Way of Kings',
        attribution: {
          credit: 'AudioSilo Meta contributors',
          license: 'CC BY-SA 4.0',
          license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
          source_url: url,
        },
      },
      recording: { id: 'r1', narrators: [] },
    };
    await mount();
    await fireEvent.press(screen.getByText('Credits'));
    expect(screen.getByText('AudioSilo Meta contributors · CC BY-SA 4.0')).toBeTruthy();
    expect(
      screen.queryAllByRole('link', { name: 'AudioSilo Meta contributors · CC BY-SA 4.0' }),
    ).toHaveLength(link ? 1 : 0);
  });

  it("shows the server's own publisher before the recording's, as the book page does", async () => {
    // An admin's edit or an Audiobookshelf metadata.json: on a book nothing matched, too.
    mockPublisher = 'Tor Books';
    mockCaps = { ...mockCaps, metadata: true };
    mockMeta = {
      matched: true,
      work: { id: 'w1', title: 'The Way of Kings' },
      recording: { id: 'r1', narrators: [], publisher: 'Macmillan' },
    };
    await mount();
    await fireEvent.press(screen.getByText('Credits'));
    expect(screen.getByText('Tor Books')).toBeTruthy();
    expect(screen.queryByText('Macmillan')).toBeNull();
  });
});
