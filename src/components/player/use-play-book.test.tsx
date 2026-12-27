import { act, renderHook } from '@testing-library/react-native';

const mockItem = jest.fn();
const mockChapters = jest.fn();
jest.mock('@/api/provider', () =>
  // `require` (not an import) because a jest.mock factory is hoisted above every import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/api-provider-mock').apiProviderMock({
    c: {
      item: (...a: unknown[]) => mockItem(...a),
      chapters: (...a: unknown[]) => mockChapters(...a),
    },
  }),
);
// The start resolves the book's client by its connection id (`startBookInPlace`): the
// same fake clients.
jest.mock('@/api/connection-clients', () => ({
  resolveClient: (id: string) =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('@/api/provider').useApiRegistry().clients.get(id) ?? null,
}));
const mockPush = jest.fn();
// A subscription to the route (re-renders on every navigation): must not be used.
const mockUseSegments = jest.fn(() => ['(app)']);
jest.mock('expo-router', () => ({
  router: { push: (h: unknown) => mockPush(h) },
  useSegments: () => mockUseSegments(),
}));
// The navigator, read at the press (`currentNavState`): the shell showing `mockPage`,
// with `mockTop` over it.
let mockTop = '(app)';
let mockPage: { name: string; params?: object } = { name: 'library/index' };
const mockNavReads = jest.fn();
jest.mock('@/lib/root-stack', () => ({
  ...jest.requireActual('@/lib/root-stack'),
  currentNavState: () => {
    mockNavReads();
    const shell = { name: '(app)', state: { routes: [mockPage] } };
    return mockTop === '(app)'
      ? { index: 0, routes: [shell] }
      : { index: 1, routes: [shell, { name: mockTop }] };
  },
}));
let mockLayout: 'phone' | 'tablet' | 'desktop' = 'desktop';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));
const mockPlayBook = jest.fn();
const mockToggle = jest.fn();
const mockSeekBook = jest.fn();
const mockGoToTrack = jest.fn();
const mockPlayOnThroughStall = jest.fn();
// Whether the move asked last still plays on (the store's `playOnDue`).
let mockPlayOnDue = true;
jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  return {
    playOnThroughStall: () => mockPlayOnThroughStall(),
    playOnDue: () => () => mockPlayOnDue,
    selectBookKey: (s: { key: string | null }) => s.key,
    selectIsTransportLive: (s: { live: boolean }) => s.live,
    usePlayer: create(() => ({
      key: null,
      nowPlaying: null,
      live: false,
      playBook: (...a: unknown[]) => mockPlayBook(...a),
      toggle: (...args: unknown[]) => mockToggle(...args),
      seekBook: (...args: unknown[]) => mockSeekBook(...args),
      goToTrack: (i: number) => mockGoToTrack(i),
    })),
  };
});

/* eslint-disable import/first */
import { queryClient } from '@/api/provider';
import { setConnectionAliases } from '@/lib/connection-id';
import { playedAfter, startPressed } from '@/playback/latest-press';
import { usePlayer } from '@/playback/store';

import { type PlayOptions, usePlayBook } from './use-play-book';
/* eslint-enable import/first */

const target = { connectionId: 'c', libraryId: 1, path: 'Book' };
// The loaded book by its content key, and as `selectIsLoaded` reads it (`nowPlaying`).
const setPlayer = (s: { key: string | null; live: boolean }) => {
  const [connectionId, libraryId, path] = s.key?.split(':') ?? [];
  const nowPlaying = s.key ? { connectionId, libraryId: Number(libraryId), path } : null;
  (usePlayer as unknown as { setState: (p: object) => void }).setState({ ...s, nowPlaying });
};

async function play(opts?: PlayOptions) {
  const { result } = await renderHook(() => usePlayBook());
  await act(async () => {
    await result.current(target, opts);
  });
}

beforeEach(() => {
  queryClient.clear();
  mockLayout = 'desktop';
  mockTop = '(app)';
  mockPage = { name: 'library/index' };
  mockNavReads.mockReset();
  mockUseSegments.mockClear();
  setPlayer({ key: null, live: false });
  mockItem.mockReset().mockResolvedValue({ rel_path: 'Book' });
  mockChapters.mockReset().mockResolvedValue({ files: [] });
  mockPlayBook.mockReset();
  mockToggle.mockReset();
  mockSeekBook.mockReset();
  mockGoToTrack.mockReset();
  mockPlayOnThroughStall.mockReset();
  mockPlayOnDue = true;
  mockPush.mockReset();
});

describe('usePlayBook', () => {
  // One per visible Library row: reading "player on top" through a subscription
  // re-rendered every row on every navigation. It is read at the press instead.
  it('reads where the player is only when pressed, never while rendering', async () => {
    mockLayout = 'phone';
    const { result } = await renderHook(() => usePlayBook());
    expect(mockNavReads).not.toHaveBeenCalled();
    expect(mockUseSegments).not.toHaveBeenCalled();
    await act(async () => {
      await result.current(target);
    });
    expect(mockNavReads).toHaveBeenCalledTimes(1);
  });

  it('starts a book under the dock on tablet and desktop, through its own connection', async () => {
    await play();
    expect(mockItem).toHaveBeenCalledWith(1, 'Book', expect.anything());
    expect(mockPlayBook).toHaveBeenCalledWith(
      'c',
      1,
      { rel_path: 'Book' },
      { files: [] },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      expect.any(Number),
    );
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('opens the full player on a phone, over the book page when asked', async () => {
    mockLayout = 'phone';
    await play();
    expect(mockPush.mock.calls.map((c) => c[0].pathname)).toEqual(['/player']);
    mockPush.mockReset();
    await play({ viaBookPage: true });
    expect(mockPush.mock.calls.map((c) => c[0].pathname)).toEqual(['/book/[libraryId]', '/player']);
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  it('dates the resume of a paused book from its chapter press before a slow seek', async () => {
    setPlayer({ key: 'c:1:Book', live: false });
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      mockSeekBook.mockImplementationOnce(async () => {
        clock.mockReturnValue(now + 1000);
      });
      await play({ at: { position: 40 } });
      expect(mockToggle).toHaveBeenCalledWith(now);
    } finally {
      clock.mockRestore();
    }
  });

  it('plays on a book live at the press that stopped during the seek, dated at the press', async () => {
    setPlayer({ key: 'c:1:Book', live: true });
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      mockSeekBook.mockImplementationOnce(async () => {
        // A stall's watchdog fired while the seek was out.
        setPlayer({ key: 'c:1:Book', live: false });
        clock.mockReturnValue(now + 1000);
      });
      await play({ at: { position: 40 } });
      expect(mockToggle).toHaveBeenCalledWith(now);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([false, true])(
    'a pause pressed while the seek was out ends the play it asked (live after: %s)',
    async (live) => {
      setPlayer({ key: 'c:1:Book', live: true });
      mockSeekBook.mockImplementationOnce(async () => {
        setPlayer({ key: 'c:1:Book', live });
        mockPlayOnDue = false;
      });
      await play({ at: { position: 40 } });
      expect(mockToggle).not.toHaveBeenCalled();
      expect(mockPlayOnThroughStall).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['another book started', 'c:1:Other'],
    ['it was unloaded', null],
  ])('%s while the seek was out: that one is not played', async (_what, key) => {
    setPlayer({ key: 'c:1:Book', live: false });
    mockSeekBook.mockImplementationOnce(async () => setPlayer({ key, live: false }));
    await play({ at: { position: 40 } });
    expect(mockToggle).not.toHaveBeenCalled();
    expect(mockPlayOnThroughStall).not.toHaveBeenCalled();
  });

  it('a book still live once its seek was asked plays on through a stall of it', async () => {
    setPlayer({ key: 'c:1:Book', live: true });
    mockSeekBook.mockImplementationOnce(async () => {
      expect(mockPlayOnThroughStall).not.toHaveBeenCalled(); // after the move, not before
    });
    await play({ at: { position: 40 } });
    expect(mockPlayOnThroughStall).toHaveBeenCalledTimes(1);
    expect(mockToggle).not.toHaveBeenCalled();
    // One stopped during the seek is played on at once instead.
    mockSeekBook.mockImplementationOnce(async () => setPlayer({ key: 'c:1:Book', live: false }));
    await play({ at: { position: 40 } });
    expect(mockPlayOnThroughStall).toHaveBeenCalledTimes(1);
    expect(mockToggle).toHaveBeenCalledTimes(1);
    // A Play with no move asked leaves its stalls to the watchdog.
    setPlayer({ key: 'c:1:Book', live: true });
    await play();
    expect(mockPlayOnThroughStall).toHaveBeenCalledTimes(1);
  });

  it('plays a loaded book on (never pausing it) unless the button is a toggle', async () => {
    setPlayer({ key: 'c:1:Book', live: true });
    await play();
    expect(mockToggle).not.toHaveBeenCalled();
    setPlayer({ key: 'c:1:Book', live: false });
    await play();
    expect(mockToggle).toHaveBeenCalledTimes(1);
    setPlayer({ key: 'c:1:Book', live: true });
    await play({ toggle: true });
    expect(mockToggle).toHaveBeenCalledTimes(2);
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  // Another tab's identity migration renamed the connection (`old` -> `c`) after this tab
  // loaded the book: the book page's toggle (`selectIsLoaded`) pauses it, never loads it again.
  it('toggles a book loaded under the id its connection was renamed from', async () => {
    setConnectionAliases({ old: 'c' });
    try {
      setPlayer({ key: 'old:1:Book', live: true });
      await play({ toggle: true });
      expect(mockToggle).toHaveBeenCalledTimes(1);
      expect(mockPlayBook).not.toHaveBeenCalled();
      expect(mockItem).not.toHaveBeenCalled();
    } finally {
      setConnectionAliases({});
    }
  });

  it('plays the loaded book on as it opens the player on a phone, when it was paused (fe#280)', async () => {
    mockLayout = 'phone';
    setPlayer({ key: 'c:1:Book', live: false });
    await play();
    expect(mockPush.mock.calls.map((c) => c[0].pathname)).toEqual(['/player']);
    expect(mockToggle).toHaveBeenCalledTimes(1);
    // Playing already: never paused by it.
    setPlayer({ key: 'c:1:Book', live: true });
    await play();
    expect(mockToggle).toHaveBeenCalledTimes(1);
    // Another book: the player starts it.
    setPlayer({ key: 'c:1:Other', live: false });
    await play();
    expect(mockToggle).toHaveBeenCalledTimes(1);
  });

  it('jumps the loaded book paused before it plays on, the player opened with no jump left', async () => {
    mockLayout = 'phone';
    const order: string[] = [];
    mockSeekBook.mockImplementation(() => order.push('seek'));
    mockToggle.mockImplementation(() => order.push('toggle'));
    setPlayer({ key: 'c:1:Book', live: false });
    await play({ at: { position: 1000 } });
    expect(order).toEqual(['seek', 'toggle']);
    expect(mockPush.mock.calls.map((c) => c[0])).toEqual([
      { pathname: '/player', params: { connection: 'c', libraryId: '1', path: 'Book' } },
    ]);
  });

  // Which way each press goes is `playRoute`'s (its table); these pin the wiring.
  it('opens the player at the place, and over no second copy of the book page', async () => {
    mockLayout = 'phone';
    await play({ viaBookPage: true, at: { position: 62_810 } });
    expect(mockPush.mock.calls.map((c) => c[0])).toEqual([
      expect.objectContaining({ pathname: '/book/[libraryId]' }),
      {
        pathname: '/player',
        params: { connection: 'c', libraryId: '1', path: 'Book', position: '62810' },
      },
    ]);
    mockPush.mockReset();
    mockPage = {
      name: 'book/[libraryId]',
      params: { connection: 'c', libraryId: '1', path: 'Book' },
    };
    await play({ viaBookPage: true, at: { track: 2 } });
    expect(mockPush.mock.calls.map((c) => c[0])).toEqual([
      {
        pathname: '/player',
        params: { connection: 'c', libraryId: '1', path: 'Book', track: '2' },
      },
    ]);
  });

  it('keeps a chapter in its named file on a loaded book and in the phone link', async () => {
    const at = { position: 120, file: { path: 'B/02.mp3', pos: 20.5 } };
    setPlayer({ key: 'c:1:Book', live: true });
    await play({ at });
    expect(mockSeekBook).toHaveBeenCalledWith(120, at.file);
    setPlayer({ key: null, live: false });
    mockLayout = 'phone';
    await play({ at });
    expect(mockPush.mock.lastCall?.[0]).toMatchObject({
      params: { position: '120', file: at.file.path, filePos: '20.5' },
    });
  });

  it('jumps the loaded book there and plays it on, also when it was paused', async () => {
    setPlayer({ key: 'c:1:Book', live: false });
    await play({ at: { position: 1000 } });
    expect(mockSeekBook).toHaveBeenCalledWith(1000, undefined);
    expect(mockToggle).toHaveBeenCalledTimes(1);
    setPlayer({ key: 'c:1:Book', live: true });
    await play({ at: { track: 3 } });
    expect(mockGoToTrack).toHaveBeenCalledWith(3);
    expect(mockToggle).toHaveBeenCalledTimes(1);
    expect(mockPlayBook).not.toHaveBeenCalled();
  });

  // fe#716: told at the press, so a start still on its way gives way, and one made while the
  // jump lands does not.
  it.each([true, false])(
    'a play of the loaded book is the last press (playing: %s)',
    async (live) => {
      setPlayer({ key: 'c:1:Book', live });
      const before = startPressed();
      let after = 0;
      // Another book is asked for while the jump lands.
      mockSeekBook.mockImplementationOnce(async () => {
        after = startPressed();
      });
      await play({ at: { position: 1000 } });
      expect([playedAfter(before), playedAfter(after)]).toEqual([true, false]);
    },
  );

  it('starts another book in place at the place, under the open player on a phone', async () => {
    mockLayout = 'phone';
    mockTop = 'player';
    await play({ at: { position: 2000 } });
    expect(mockPlayBook).toHaveBeenCalledWith(
      'c',
      1,
      { rel_path: 'Book' },
      { files: [] },
      2000,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      expect.any(Number),
    );
    expect(mockPush).not.toHaveBeenCalled();
  });
});
