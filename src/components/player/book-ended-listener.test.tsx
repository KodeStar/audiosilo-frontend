import { act, render, waitFor } from '@testing-library/react-native';
import { AppState } from 'react-native';

import type { QueueEntry } from '@/api/types';
import type { UpNextAnswer } from '@/playback/up-next-resolver';

const mockRemove = jest.fn();
const mockQueueRead = jest.fn();
jest.mock('@/api/hooks', () => ({
  ...jest.requireActual('@/api/hooks'),
  removeFromQueue: (_cid: string, _client: unknown, v: unknown) => mockRemove(v),
}));
jest.mock('@/api/provider', () =>
  // `require` (not an import) because a jest.mock factory is hoisted above every import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/api-provider-mock').apiProviderMock({}),
);
const mockClient = { queue: () => mockQueueRead() };
jest.mock('@/api/connection-clients', () => ({ resolveClient: () => mockClient }));
const mockPush = jest.fn();
const mockReplace = jest.fn();
let mockPathname = '/library';
const mockBack = jest.fn();
const mockRouter = {
  push: (h: unknown) => mockPush(h),
  replace: (h: unknown) => mockReplace(h),
  back: () => mockBack(),
  canGoBack: () => true,
};
jest.mock('expo-router', () => ({
  router: mockRouter,
  useRouter: () => mockRouter,
  usePathname: () => mockPathname,
}));
const mockResolve = jest.fn();
jest.mock('@/playback/up-next-resolver', () => ({
  ...jest.requireActual('@/playback/up-next-resolver'),
  resolveUpNext: (...a: unknown[]) => mockResolve(...a),
}));
jest.mock('@/playback/up-next-sources', () => ({
  upNextSources: () => ({
    capabilities: async () => ({ queue: true, next_book: true }),
    folderNext: async () => ({ path: 'Series/Book 2' }),
  }),
}));
const mockStart = jest.fn();
let mockUnderWay = false;
/** Resolves once the start on its way ended (`endStart`). */
let mockSettled: Promise<boolean> = Promise.resolve(true);
jest.mock('./start-book', () => ({
  startBookInPlace: (t: unknown) => mockStart(t),
  startUnderWay: () => mockUnderWay,
  startsSettled: () => mockSettled,
}));
const mockFinishBook = jest.fn();
let mockPaused = false;
jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  return {
    pausedSincePlay: () => mockPaused,
    selectIsEnded: (s: { snapshot: { state: string } }) => s.snapshot.state === 'ended',
    selectBookKey: ({
      nowPlaying: np,
    }: {
      nowPlaying: { connectionId: string; libraryId: number; path: string } | null;
    }) => (np ? `${np.connectionId}:${np.libraryId}:${np.path}` : null),
    usePlayer: create(() => ({
      nowPlaying: null,
      snapshot: { state: 'playing' },
      finishBook: () => mockFinishBook(),
    })),
  };
});

/* eslint-disable import/first */
import { qk } from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { contentKey } from '@/lib/content-key';
import { finishedHref } from '@/lib/paths';
import { useEpisodeFetch } from '@/playback/episode-fetch';
import { pausePressed, playPressed, startPressed } from '@/playback/latest-press';
import { useSleepTimer } from '@/playback/sleep-timer';
import { usePlayer } from '@/playback/store';
import { useSettings } from '@/stores/settings';

import { BookEndedRoute, startBookEndWatch } from './book-ended-listener';
import { useAutoPlayHold } from './end-of-book';
/* eslint-enable import/first */

/** The mocked store holds only what the listener reads. */
const setPlayer = (state: object) =>
  (usePlayer as unknown as { setState: (s: object) => void }).setState(state);

const FINISHED = {
  connectionId: 'c1',
  libraryId: 1,
  path: 'Series/Book 1',
  title: 'Book 1',
  author: 'A',
  cover: '',
};
const entry = (path: string): QueueEntry => ({ library_id: 1, path, added_at: '' });

const headAnswer: UpNextAnswer = {
  next: {
    connectionId: 'c1',
    libraryId: 1,
    path: 'Other/Queued',
    title: 'Queued',
    author: '',
    duration: 0,
    source: 'queue',
    queueEntry: { library_id: 1, path: 'Other/Queued' },
  },
};

let stopWatch: () => void = () => {};
afterEach(() => stopWatch());

/** A book plays and reaches its end. `routed`: a root layout is mounted (else a car-only
 * session: Android's headless task, a CarPlay-first launch). */
async function playThenEnd({ routed = true }: { routed?: boolean } = {}) {
  if (routed) await render(<BookEndedRoute />);
  stopWatch = startBookEndWatch();
  await act(async () => {
    setPlayer({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: FINISHED.path },
      snapshot: { state: 'playing' },
    });
  });
  await act(async () => {
    setPlayer({ snapshot: { state: 'ended' } });
  });
  // finishBook clears nowPlaying, as the real store does.
  await act(async () => {
    setPlayer({ nowPlaying: null, snapshot: { state: 'idle' } });
  });
}

let appState: string;
let appStateListeners: ((s: string) => void)[] = [];
/** The app comes back to the foreground. */
async function becomeActive() {
  appState = 'active';
  await act(async () => {
    for (const l of [...appStateListeners]) l('active');
  });
}
beforeEach(() => {
  appStateListeners = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _: string,
    l: (s: string) => void,
  ) => {
    appStateListeners.push(l);
    return {
      remove: () => {
        appStateListeners = appStateListeners.filter((x) => x !== l);
      },
    };
  }) as unknown as typeof AppState.addEventListener);
  mockStart.mockReset().mockResolvedValue(true);
  queryClient.clear();
  // The test client collects unobserved entries at once; this one stands in for the
  // queue the Up next badge keeps cached.
  queryClient.setQueryDefaults(qk.queue('c1'), { gcTime: Infinity });
  queryClient.setQueryDefaults(qk.server('c1'), { gcTime: Infinity });
  queryClient.setQueryData(qk.queue('c1'), [entry('Other/Queued'), entry(FINISHED.path)]);
  queryClient.setQueryData(qk.server('c1'), { capabilities: { queue: true } });
  mockRemove.mockReset().mockResolvedValue(undefined);
  mockQueueRead.mockReset().mockResolvedValue([entry(FINISHED.path)]);
  mockPush.mockReset();
  mockReplace.mockReset();
  mockBack.mockReset();
  mockResolve.mockReset().mockResolvedValue(headAnswer);
  mockFinishBook.mockReset().mockReturnValue(FINISHED);
  mockPaused = false;
  mockPathname = '/library';
  appState = 'active';
  Object.defineProperty(AppState, 'currentState', { get: () => appState, configurable: true });
  useSettings.setState({ autoPlayNext: true });
  setPlayer({ nowPlaying: null, snapshot: { state: 'idle' } });
  useSleepTimer.setState({ phase: 'idle', bookKey: null });
  useAutoPlayHold.setState({ key: null });
});

/** The finished book's identity, as the sleep timer and the hold key it. */
const FINISHED_KEY = contentKey('c1', 1, FINISHED.path);

describe('the end-of-book flow', () => {
  it('finishes the book and opens the end credits, which take it off Up next', async () => {
    await playThenEnd();
    expect(mockFinishBook).toHaveBeenCalledTimes(1);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
    // In the foreground the credits screen decides what plays.
    expect(mockResolve).not.toHaveBeenCalled();
  });

  it('reads the queue when it is not cached, on a server known to have one', async () => {
    mockPathname = '/finished';
    queryClient.clear();
    queryClient.setQueryData(qk.server('c1'), { capabilities: { queue: true } });
    await playThenEnd();
    expect(mockQueueRead).toHaveBeenCalled();
    await waitFor(() =>
      expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: FINISHED.path }),
    );
  });

  it('sends nothing on a server without a queue', async () => {
    mockPathname = '/finished';
    queryClient.clear();
    queryClient.setQueryData(qk.server('c1'), { capabilities: { queue: false } });
    await playThenEnd();
    expect(mockQueueRead).not.toHaveBeenCalled();
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it('does not navigate again when the credits are already showing, and drops the book', async () => {
    mockPathname = '/finished';
    await playThenEnd();
    expect(mockFinishBook).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    // Credits opened early do not drop it themselves (they were not opened by the end).
    expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: FINISHED.path }]]);
  });

  it('in the background starts the queue head in place, never navigating', async () => {
    appState = 'background';
    mockPathname = '/player';
    await playThenEnd();
    expect(mockResolve).toHaveBeenCalledWith(expect.anything(), FINISHED, { queueOnly: false });
    await waitFor(() => expect(mockStart).toHaveBeenCalledWith(headAnswer.next));
    // Presenting the player modal from the background left iOS on a black screen.
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    // Both leave the queue: the finished one at once, then the one now playing.
    await waitFor(() =>
      expect(mockRemove.mock.calls).toEqual([
        [{ libraryId: 1, path: FINISHED.path }],
        [{ libraryId: 1, path: 'Other/Queued' }],
      ]),
    );
    // Back in the foreground the mini player shows the new book: nothing opens.
    await act(async () => {
      setPlayer({ nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'Other/Queued' } });
    });
    await becomeActive();
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  // fe#716: the listener asked for another book just before this one ended.
  it('starts nothing in the background while a start of the listener is on its way', async () => {
    appState = 'background';
    mockUnderWay = true;
    let settle!: (stands: boolean) => void;
    mockSettled = new Promise((resolve) => (settle = resolve));
    try {
      await playThenEnd();
      await waitFor(() => expect(mockResolve).toHaveBeenCalled());
      await act(async () => {});
      expect(mockStart).not.toHaveBeenCalled();
      // The credits stand back for it too, and show once it came to nothing.
      setPlayer({ nowPlaying: null });
      await becomeActive();
      expect(mockPush).not.toHaveBeenCalled();
      mockUnderWay = false;
      await act(async () => settle(true));
      expect(mockPush.mock.calls).toEqual([[finishedHref('c1', 1, FINISHED.path, true)]]);
    } finally {
      mockUnderWay = false;
      mockSettled = Promise.resolve(true);
    }
  });

  // Started, and loaded, or paused again, while Up next was still being looked up (the car, a
  // headset): the next book replaced it. The same with the screen on after an episode.
  describe.each([
    ['a book, in the background', 'background', FINISHED],
    ['an episode, in the foreground', 'active', { ...FINISHED, episode: true as const }],
  ])('the lookup after %s', (_what, state, finished) => {
    let answer!: (a: UpNextAnswer) => void;
    beforeEach(async () => {
      appState = state;
      mockFinishBook.mockReturnValue(finished);
      mockResolve.mockReturnValue(new Promise<UpNextAnswer>((resolve) => (answer = resolve)));
      // Presses from before the end hold nothing back.
      startPressed();
      pausePressed();
      playPressed();
      await playThenEnd();
    });
    const other = { connectionId: 'c1', libraryId: 1, path: 'Other/Car' };

    it.each<[string, () => void]>([
      ['a start', () => void startPressed()],
      ['a pause', pausePressed],
      [
        'a book the player took over with no press told',
        () => setPlayer({ nowPlaying: other, snapshot: { state: 'playing' } }),
      ],
    ])('starts nothing over %s meanwhile', async (_press, press) => {
      press();
      await act(async () => answer(headAnswer));
      expect(mockStart).not.toHaveBeenCalled();
    });

    it('starts the next book, slow as it was, with nothing pressed', async () => {
      await act(async () => answer(headAnswer));
      expect(mockStart).toHaveBeenCalledWith(headAnswer.next);
    });
  });

  it('finishes a book already ended when the watch starts (the activity came back)', async () => {
    await render(<BookEndedRoute />);
    await act(async () => {
      setPlayer({
        nowPlaying: { connectionId: 'c1', libraryId: 1, path: FINISHED.path },
        snapshot: { state: 'ended' },
      });
    });
    expect(mockFinishBook).not.toHaveBeenCalled();
    stopWatch = startBookEndWatch();
    await act(async () => {});
    expect(mockFinishBook).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
  });

  describe('a car-only session: no root layout mounted (fe#158)', () => {
    it('finishes the book and starts the queue head in place, never navigating', async () => {
      await playThenEnd({ routed: false });
      expect(mockFinishBook).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(mockStart).toHaveBeenCalledWith(headAnswer.next));
      expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: FINISHED.path });
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockReplace).not.toHaveBeenCalled();
    });

    it('with nothing next, the end credits wait for the phone app to open', async () => {
      appState = 'background';
      mockResolve.mockResolvedValue({ next: null });
      await playThenEnd({ routed: false });
      await waitFor(() => expect(appStateListeners).toHaveLength(1));
      await becomeActive();
      // In front, but no navigator yet: nothing opens until the root layout is there.
      expect(mockPush).not.toHaveBeenCalled();
      await render(<BookEndedRoute />);
      expect(mockPush).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
      expect(mockPush).toHaveBeenCalledTimes(1);
    });
  });

  it('in the background with nothing next opens the end credits only once back', async () => {
    appState = 'background';
    mockResolve.mockResolvedValue({ next: null });
    await playThenEnd();
    await waitFor(() => expect(appStateListeners).toHaveLength(1));
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    // The finished book left Up next at the end, not when the credits open.
    await waitFor(() =>
      expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: FINISHED.path }]]),
    );
    await becomeActive();
    expect(mockPush).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('in the background with auto-play off opens the end credits once back, without resolving', async () => {
    appState = 'background';
    useSettings.setState({ autoPlayNext: false });
    await playThenEnd();
    await waitFor(() => expect(appStateListeners).toHaveLength(1));
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    // Off Up next already: the deferred credits may never open (the app ended overnight).
    await waitFor(() =>
      expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: FINISHED.path }]]),
    );
    await becomeActive();
    expect(mockPush).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
  });

  it('in the background a next book that fails to start falls back to the credits on return', async () => {
    appState = 'background';
    mockStart.mockRejectedValue(new Error('offline'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await playThenEnd();
    await waitFor(() => expect(appStateListeners).toHaveLength(1));
    expect(mockPush).not.toHaveBeenCalled();
    // The finished book leaves Up next; the one that did not start stays.
    expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: FINISHED.path }]]);
    await becomeActive();
    expect(mockPush).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
    warn.mockRestore();
  });

  it('in the background under a sleep timer starts nothing and opens the credits on return', async () => {
    appState = 'background';
    // The listener set a timer for this book (End of book, or minutes still left) and slept.
    useSleepTimer.setState({ phase: 'running', bookKey: FINISHED_KEY });
    await playThenEnd();
    await waitFor(() => expect(appStateListeners).toHaveLength(1));
    // The next book would play to nobody all night, moving its saved place by hours.
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
    // The credits hold their countdown for this book.
    expect(useAutoPlayHold.getState().key).toBe(FINISHED_KEY);
    await becomeActive();
    expect(mockPush).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
  });

  // fe#681: the pause landed just as the last file ended, so the engine ended the book.
  it('after a pause as it ended starts nothing, and the credits hold their countdown', async () => {
    appState = 'background';
    mockPaused = true;
    await playThenEnd();
    await waitFor(() => expect(appStateListeners).toHaveLength(1));
    expect(mockFinishBook).toHaveBeenCalledTimes(1); // finished all the same
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
    expect(useAutoPlayHold.getState().key).toBe(FINISHED_KEY);
    await becomeActive();
    expect(mockPush).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
  });

  it('an end without a timer plays on, and is not held by an earlier night', async () => {
    appState = 'background';
    useAutoPlayHold.setState({ key: FINISHED_KEY });
    // A timer armed for another book does not stop this one.
    useSleepTimer.setState({ phase: 'running', bookKey: contentKey('c1', 1, 'Other/Book') });
    await playThenEnd();
    expect(useAutoPlayHold.getState().key).toBeNull();
    await waitFor(() => expect(mockStart).toHaveBeenCalledWith(headAnswer.next));
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('after several ends while away, opens one credits screen: the last book’s (fe#354)', async () => {
    appState = 'background';
    mockResolve.mockResolvedValue({ next: null });
    await playThenEnd();
    await waitFor(() => expect(appStateListeners).toHaveLength(1));
    // The car starts another book, and it ends too before the app is opened.
    const second = { ...FINISHED, path: 'Other/Book', title: 'Other' };
    mockFinishBook.mockReturnValue(second);
    await act(async () => {
      setPlayer({
        nowPlaying: { connectionId: 'c1', libraryId: 1, path: second.path },
        snapshot: { state: 'playing' },
      });
    });
    await act(async () => {
      setPlayer({ snapshot: { state: 'ended' } });
    });
    await act(async () => {
      setPlayer({ nowPlaying: null, snapshot: { state: 'idle' } });
    });
    await waitFor(() => expect(appStateListeners).toHaveLength(2));
    await becomeActive();
    expect(mockPush.mock.calls).toEqual([[finishedHref('c1', 1, second.path, true)]]);
  });

  it('does not open the deferred credits over a book started meanwhile', async () => {
    appState = 'background';
    mockResolve.mockResolvedValue({ next: null });
    await playThenEnd();
    await waitFor(() => expect(appStateListeners).toHaveLength(1));
    await act(async () => {
      setPlayer({ nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'Other/Book' } });
    });
    await becomeActive();
    expect(mockPush).not.toHaveBeenCalled();
    // No credits to take it off Up next: the end already did.
    expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: FINISHED.path }]]);
  });

  // fe#731: the credits opened over the player that was about to show the book just tapped.
  describe('in the foreground, with a start of the listener on its way', () => {
    let endStart: (stands: boolean) => Promise<void>;
    beforeEach(async () => {
      mockFinishBook.mockImplementation(() => {
        setPlayer({ nowPlaying: null });
        return FINISHED;
      });
      mockPathname = '/player';
      mockUnderWay = true;
      let settle!: (stands: boolean) => void;
      mockSettled = new Promise((resolve) => (settle = resolve));
      endStart = async (stands) => {
        mockUnderWay = false;
        await act(async () => settle(stands));
      };
      await playThenEnd();
    });
    afterEach(() => {
      mockUnderWay = false;
      mockSettled = Promise.resolve(true);
    });

    it('opens no credits over it, and takes the finished book off Up next at once', async () => {
      expect(mockReplace).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: FINISHED.path }),
      );
      setPlayer({ nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'Asked' } });
      await endStart(true);
      expect(mockReplace).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalled();
    });

    it('opens them once that start came to nothing', async () => {
      await endStart(true);
      expect(mockReplace).toHaveBeenCalledWith(finishedHref('c1', 1, FINISHED.path, true));
    });
  });

  it('a series next that was not queued leaves the queue alone', async () => {
    appState = 'background';
    mockResolve.mockResolvedValue({
      next: { ...headAnswer.next, path: 'Series/Book 2', source: 'series', queueEntry: undefined },
    });
    await playThenEnd();
    await waitFor(() =>
      expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ path: 'Series/Book 2' })),
    );
    expect(mockPush).not.toHaveBeenCalled();
    // Only the finished book left the queue.
    await waitFor(() =>
      expect(mockRemove.mock.calls).toEqual([[{ libraryId: 1, path: FINISHED.path }]]),
    );
  });
});

// Bridge Phase 2d-1: an episode has no end credits.
describe('the end-of-book flow, a podcast episode', () => {
  beforeEach(() => {
    mockFinishBook.mockReturnValue({ ...FINISHED, episode: true });
  });

  it('never opens the credits; it leaves Up next and plays its next item in place', async () => {
    await playThenEnd();
    await waitFor(() => expect(mockStart).toHaveBeenCalledWith(headAnswer.next));
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: FINISHED.path });
    // Up next only: neither the series nor the folder follow an episode.
    expect(mockResolve).toHaveBeenCalledWith(
      expect.anything(),
      { ...FINISHED, episode: true },
      { queueOnly: true },
    );
  });

  it('stops with nothing next, closing a full player left open on it', async () => {
    mockResolve.mockResolvedValue({ next: null });
    // The real store's finishBook clears nowPlaying at once.
    mockFinishBook.mockImplementation(() => {
      setPlayer({ nowPlaying: null });
      return { ...FINISHED, episode: true };
    });
    mockPathname = '/player';
    await playThenEnd();
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  // fe#716: Up next's Play over the full player, just before the episode ended.
  describe('a start of the listener on its way over the full player', () => {
    let endStart: (stands: boolean) => Promise<void>;
    beforeEach(async () => {
      mockFinishBook.mockImplementation(() => {
        setPlayer({ nowPlaying: null });
        return { ...FINISHED, episode: true };
      });
      mockPathname = '/player';
      mockUnderWay = true;
      let settle!: (stands: boolean) => void;
      mockSettled = new Promise((resolve) => (settle = resolve));
      endStart = async (stands) => {
        mockUnderWay = false;
        await act(async () => settle(stands));
      };
      await playThenEnd();
      await waitFor(() => expect(mockResolve).toHaveBeenCalled());
      await act(async () => {});
    });
    afterEach(() => {
      mockUnderWay = false;
      mockSettled = Promise.resolve(true);
      useEpisodeFetch.setState({ pending: null });
    });

    it('leaves it open for that start, also once its book is loaded', async () => {
      expect(mockStart).not.toHaveBeenCalled();
      expect(mockBack).not.toHaveBeenCalled();
      setPlayer({ nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'Asked' } });
      await endStart(true);
      expect(mockBack).not.toHaveBeenCalled();
    });

    // With nothing loaded the player is a spinner with no way out.
    it('closes it once that start came to nothing', async () => {
      await endStart(true);
      expect(mockBack).toHaveBeenCalledTimes(1);
    });

    it('leaves it open for an episode it handed to its fetch, and for a press since', async () => {
      useEpisodeFetch.setState({ pending: { key: 'c1:1:Show/E' } as never });
      await endStart(true);
      expect(mockBack).not.toHaveBeenCalled();
      useEpisodeFetch.setState({ pending: null });
      await endStart(false);
      expect(mockBack).not.toHaveBeenCalled();
    });
  });

  it('plays nothing on with auto-play off, or under the sleep timer', async () => {
    useSettings.setState({ autoPlayNext: false });
    await playThenEnd();
    await waitFor(() =>
      expect(mockRemove).toHaveBeenCalledWith({ libraryId: 1, path: FINISHED.path }),
    );
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });
});
