import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react-native';

import { ApiError } from '@/api/client';
import { ServerReadError } from '@/api/server-read-error';
import type { Book, QueueEntry } from '@/api/types';
import { setFontScale } from '@/testing/font-scale';
import { expectNativeTarget } from '@/testing/touch-target';

jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/api/hooks', () => ({
  useChapters: () => ({
    data: {
      duration: 101,
      files: [
        { rel_path: 'a', duration: 50, seq: 0 },
        { rel_path: 'b', duration: 51, seq: 1 },
      ],
    },
  }),
  useSavedProgress: () => undefined,
  useBook: (_lib: number, path: string) => ({ data: { title: `Title of ${path}` } }),
  useKnownBook: (_lib: number, path: string) => ({ title: `Title of ${path}` }),
}));
const mockQueue = jest.fn();
const mockUnqueue = jest.fn();
jest.mock('./use-up-next', () => ({ usePlayNow: () => jest.fn() }));
jest.mock('@/components/player/use-time-left', () => ({ usePlayingTimeLeft: () => '' }));
const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (h: unknown) => mockPush(h) } }));
let mockChapter: object | null = null;
let mockLive = false;
jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  return {
    usePlayer: create(() => ({ nowPlaying: null })),
    selectCurrentChapter: () => mockChapter,
    selectIsTransportLive: () => mockLive,
  };
});

/* eslint-disable import/first */
import { usePlayer } from '@/playback/store';
import { useSession } from '@/stores/session';
import { useSettings } from '@/stores/settings';

import { UpNextPanel, useQueuedLine } from './up-next-panel';
import { progressIndex } from './up-next-model';
/* eslint-enable import/first */

type Data = Parameters<typeof UpNextPanel>[0]['data'];
const entry = (path: string): QueueEntry => ({
  library_id: 1,
  path,
  added_at: '2026-10-06T10:00:00Z',
  book: { title: path, series: '', series_index: 0, author: 'A', duration: 60 } as Book,
});
const data = (over: Partial<Data> = {}): Data => ({
  entries: [],
  unread: null,
  keptOffline: false,
  isLoading: false,
  error: null,
  refetch: jest.fn(),
  progress: progressIndex([]),
  queuedSeconds: 0,
  suggestions: [],
  move: jest.fn(),
  clear: jest.fn(),
  actions: { queue: mockQueue, unqueue: mockUnqueue } as unknown as Data['actions'],
  busy: false,
  ...over,
});

beforeEach(() => {
  useSession.setState({
    connections: [{ id: 'c', name: 'Home Library' }] as never,
    defaultConnectionId: 'c',
  });
  mockPush.mockReset();
  mockQueue.mockReset();
  mockChapter = null;
});

describe('UpNextPanel', () => {
  it('shows cover-shaped placeholders while the queue loads', async () => {
    await render(<UpNextPanel cid="c" data={data({ entries: undefined, isLoading: true })} />);
    expect(screen.getByTestId('upnext-skeleton')).toBeTruthy();
  });

  it('says when the queue could not load, with Retry', async () => {
    const d = data({ entries: undefined, error: new Error('x') });
    await render(<UpNextPanel cid="c" data={d} />);
    expect(screen.getByText("Couldn't load Up next.")).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(d.refetch).toHaveBeenCalled();
  });

  it('shows a proxy refusal on the server check without offering a queue Retry', async () => {
    const error = new ServerReadError(new ApiError(403, 'forbidden', undefined, undefined, true));
    await render(
      <UpNextPanel cid="c" data={data({ entries: undefined, unread: 'failed', error })} />,
    );
    expect(screen.getByText(/sign-in proxy for Home Library turned this device away/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  // frontend#124: a refused session is the sign-in state, never a Retry.
  it('asks to sign in again, with no Retry, when the session was refused', async () => {
    useSession.setState({
      connections: [{ id: 'c', name: 'Home Library', needsReconnect: 'auth' }] as never,
    });
    await render(
      <UpNextPanel cid="c" data={data({ entries: undefined, error: new Error('x') })} />,
    );
    expect(screen.getByText('Sign in again to Home Library')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(screen.queryByText("Couldn't load Up next.")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  // fe#271: offline it said "Nothing queued" (the subline) over books that are queued.
  it('says offline, with no Retry, while the queue waits for the network', async () => {
    await render(
      <UpNextPanel
        cid="c"
        data={data({ entries: undefined, unread: 'offline', error: new Error('x') })}
      />,
    );
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.queryByText("Couldn't load Up next.")).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText('Nothing queued yet')).toBeNull();
  });

  it('keeps the list on screen when a refresh fails', async () => {
    await render(
      <UpNextPanel cid="c" data={data({ entries: [entry('Kept')], error: new Error('x') })} />,
    );
    expect(screen.getByText('Kept')).toBeTruthy();
    expect(screen.getByText(/Couldn't refresh Up next/)).toBeTruthy();
  });

  it.each<[string, Partial<Data>]>([
    ['unread', { entries: undefined, unread: 'offline' }],
    ['kept', { entries: [entry('Kept')], keptOffline: true }],
  ])('offers Reconnect for a signed-out server with an offline %s queue', async (_, queue) => {
    useSession.setState({
      connections: [{ id: 'c', name: 'Home Library', needsReconnect: 'auth' }] as never,
    });
    await render(<UpNextPanel cid="c" data={data(queue)} />);
    expect(screen.getByText('Sign in again to Home Library')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(screen.queryByText(/You're offline/)).toBeNull();
    if (queue.entries) expect(screen.getByText('Kept')).toBeTruthy();
  });

  // fe#271: offline, a kept list said "Couldn't refresh" with a Retry that cannot work.
  it('keeps the list with the offline line, no Retry, when its refresh cannot reach offline', async () => {
    await render(
      <UpNextPanel
        cid="c"
        data={data({ entries: [entry('Kept')], keptOffline: true, error: new Error('x') })}
      />,
    );
    expect(screen.getByText('Kept')).toBeTruthy();
    expect(screen.getByText("You're offline. This is the last list we had.")).toBeTruthy();
    expect(screen.queryByText(/Couldn't refresh Up next/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('has an empty state (no drop zone off the web desktop)', async () => {
    await render(<UpNextPanel cid="c" data={data()} />);
    expect(screen.getByText('Nothing queued yet')).toBeTruthy();
    expect(screen.queryByText('Clear')).toBeNull();
  });

  it('clears the visible entries in one go', async () => {
    const entries = [entry('One'), entry('Two')];
    const d = data({ entries });
    await render(<UpNextPanel cid="c" data={d} />);
    expect(screen.getByText('Up next · 2')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Clear Up next' }));
    expect(d.clear).toHaveBeenCalledWith(entries);
  });

  it('suggests books to queue and a ghost for the next work this server lacks', async () => {
    const onNavigate = jest.fn();
    await render(
      <UpNextPanel
        cid="c"
        onNavigate={onNavigate}
        data={data({
          suggestions: [
            { kind: 'next', ref: { library_id: 1, path: 'S/2' }, series: 'Saga' },
            {
              kind: 'progress',
              ref: { library_id: 1, path: 'P' },
              place: { position: 55, duration: 100, file: { path: 'b', pos: 5 } },
            },
            { kind: 'ghost', title: 'Book Three', position: '3', workId: 'w3' },
          ],
        })}
      />,
    );
    expect(screen.getByText('Continue the series and more')).toBeTruthy();
    expect(screen.getByText('Next in Saga')).toBeTruthy();
    expect(screen.getByText('54% · continue')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Add Title of S/2 to Up next' }));
    expect(mockQueue).toHaveBeenCalledWith(1, 'S/2');
    // No book is loaded, so there is no library to open the series in.
    expect(screen.getByText("Book Three isn't on Home Library")).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Title of P, 54% · continue' }));
    expect(onNavigate).toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalled();
  });

  // fe#267: the suggestion rows keep one line at the default size and wrap under large text.
  it('wraps the suggestions under large text', async () => {
    const props = {
      cid: 'c',
      data: data({
        suggestions: [
          { kind: 'next', ref: { library_id: 1, path: 'S/2' }, series: 'Saga' },
          { kind: 'ghost', title: 'Book Three', position: '3', workId: 'w3' },
        ],
      }),
    } as const;
    await render(<UpNextPanel {...props} />);
    expect(screen.getByText('Next in Saga').props.numberOfLines).toBe(1);
    expect(screen.getByText("Book Three isn't on Home Library").props.numberOfLines).toBe(2);
    try {
      await setFontScale(1.5);
      expect(screen.getByText('Next in Saga').props.numberOfLines).toBeUndefined();
      expect(
        screen.getByText("Book Three isn't on Home Library").props.numberOfLines,
      ).toBeUndefined();
    } finally {
      await setFontScale(1);
    }
  });

  // fe#267 PLAYER-04: under large text the Now playing card stacks, so the title takes the
  // card's full width below the cover and play/pause, and wraps.
  it('stacks the Now playing card under large text', async () => {
    usePlayer.setState({
      nowPlaying: {
        connectionId: 'c',
        libraryId: 1,
        path: 'F',
        title: 'Frankenstein; or, The Modern Prometheus',
        queue: { chapters: [] },
      },
    } as never);
    const title = 'Frankenstein; or, The Modern Prometheus';
    try {
      await render(<UpNextPanel cid="c" data={data()} />);
      const row = () => within(screen.getByTestId('upnext-now-row'));
      expect(row().getByText(title).props.numberOfLines).toBe(1);
      await setFontScale(1.5);
      expect(row().queryByText(title)).toBeNull();
      expect(row().getByLabelText('Play')).toBeTruthy();
      // Playing, or on its way there: a press pauses (fe#729).
      mockLive = true;
      await act(async () => usePlayer.setState({}));
      expect(row().getByLabelText('Pause')).toBeTruthy();
      // No line cap: it wraps, a too-wide word breaking onto the next line (text.test.tsx).
      expect(screen.getByText(title).props.numberOfLines).toBeUndefined();
    } finally {
      mockLive = false;
      await setFontScale(1);
      usePlayer.setState({ nowPlaying: null } as never);
    }
  });

  it('labels the auto-play switch for what it does today', async () => {
    useSettings.setState({ autoPlayNext: false });
    await render(<UpNextPanel cid="c" data={data()} />);
    const sw = screen.getByLabelText('Play the next book automatically');
    await fireEvent.press(sw);
    expect(useSettings.getState().autoPlayNext).toBe(true);
  });

  describe('with a podcast episode loaded (BRIDGE-12)', () => {
    const episode = {
      connectionId: 'c',
      libraryId: 1,
      path: 'Show/ep.mp3',
      title: 'Monday',
      queue: { chapters: [{ title: 'Monday', index: 0 }] },
    };
    afterEach(() => usePlayer.setState({ nowPlaying: null } as never));

    it("words the next and auto-play for an episode, and doesn't repeat its title", async () => {
      usePlayer.setState({
        nowPlaying: { ...episode, episode: { show_path: 'Show' } },
      } as never);
      // A file with no chapter marks: its one chapter is named after the episode.
      mockChapter = { title: 'Monday', index: 0 };
      await render(
        <UpNextPanel
          cid="c"
          data={data({
            suggestions: [
              { kind: 'next', ref: { library_id: 1, path: 'Show/ep2.mp3' }, series: '' },
            ],
          })}
        />,
      );
      expect(screen.getByText('Next episode')).toBeTruthy();
      expect(screen.queryByText('Next after this book')).toBeNull();
      expect(screen.getByLabelText('Play Up next automatically')).toBeTruthy();
      expect(screen.getAllByText('Monday')).toHaveLength(1);
    });

    it("doesn't repeat its title for a chapter mark named after it either", async () => {
      usePlayer.setState({
        nowPlaying: {
          ...episode,
          episode: { show_path: 'Show' },
          queue: {
            chapters: [
              { title: 'Monday', index: 0 },
              { title: 'Listener mail', index: 1 },
            ],
          },
        },
      } as never);
      mockChapter = { title: 'Monday', index: 0 };
      await render(<UpNextPanel cid="c" data={data({ suggestions: [] })} />);
      expect(screen.getAllByText('Monday')).toHaveLength(1);
    });

    it('keeps the book wording for a book', async () => {
      usePlayer.setState({ nowPlaying: episode } as never);
      await render(
        <UpNextPanel
          cid="c"
          data={data({
            suggestions: [{ kind: 'next', ref: { library_id: 1, path: 'B/2' }, series: '' }],
          })}
        />,
      );
      expect(screen.getByText('Next after this book')).toBeTruthy();
      expect(screen.getByLabelText('Play the next book automatically')).toBeTruthy();
    });
  });

  // STYLEGUIDE section 14: rem-sized buttons (`h-11`, `h-9`) are 38.5 and 31.5 pt on native.
  it("gives play/pause and the suggestions' + a 44 pt target on native", async () => {
    usePlayer.setState({
      nowPlaying: {
        connectionId: 'c',
        libraryId: 1,
        path: 'N',
        title: 'Now',
        queue: { chapters: [] },
      },
    } as never);
    await render(
      <UpNextPanel
        cid="c"
        data={data({
          suggestions: [{ kind: 'next', ref: { library_id: 1, path: 'S/2' }, series: 'Saga' }],
        })}
      />,
    );
    expectNativeTarget(screen.getByLabelText('Play'));
    expectNativeTarget(screen.getByLabelText('Add Title of S/2 to Up next'));
    usePlayer.setState({ nowPlaying: null } as never);
  });
});

describe('useQueuedLine', () => {
  const line = async (count: number | undefined, connections: object[]) => {
    useSession.setState({ connections: connections as never });
    return (await renderHook(() => useQueuedLine('c', 3600, count))).result.current;
  };
  const one = [{ id: 'c', name: 'Home Library' }];
  const two = [...one, { id: 'd', name: 'Cabin' }];

  it('says nothing of a queue not read: the server alone, among several', async () => {
    expect(await line(undefined, two)).toBe('Home Library');
    expect(await line(undefined, one)).toBe('');
  });

  it('says what is queued once it is read', async () => {
    expect(await line(0, two)).toBe('Home Library · Nothing queued');
    expect(await line(2, one)).toBe('1h queued');
  });
});
