import { render, renderHook, screen } from '@testing-library/react-native';

import { mountWithPortal } from '@/testing/render-overlay';

// The player's screens on the real store: a book whose start failed as its place could not be
// looked up shows the place this device last knew of it, not 0:00 and 0% (fe#729).
jest.mock('@/playback/service', () => ({ createPlaybackService: () => ({}) }));
// As in the speed sheet's own suite.
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));

const mockAddBookmark = jest.fn(async (..._a: unknown[]) => ({}));
jest.mock('@/api/connection-clients', () => ({
  ...jest.requireActual('@/api/connection-clients'),
  resolveClient: () => ({ addBookmark: mockAddBookmark }),
}));

/* eslint-disable import/first */
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { queryClient } from '@/api/provider';
import { usePlaceIn } from '@/components/annotations/use-book-place';
import i18n from '@/i18n';
import { useSleepTimer } from '@/playback/sleep-timer';
import { selectBookKey, usePlayer } from '@/playback/store';
import {
  continueListeningProps,
  sleepActivityProps,
  type SleepTimerActivityProps,
  sleepTiming,
  widgetMark,
  writeDecision,
} from '@/widgets/widget-model';
import { runWidgetSync } from '@/widgets/widget-sync.ios';

import { BookProgressLine } from './book-progress';
import { addBookmarkHere } from './player-shortcuts';
import { SleepSheet } from './sleep-timer-button';
import { SpeedSheet } from './speed-button';
import { usePlayingSegment } from './use-playing-segment';
import { usePlayingTimeLeft } from './use-time-left';
/* eslint-enable import/first */

const chapter = (index: number) => ({
  index,
  title: `Chapter ${index + 1}`,
  start: index * 1000,
  end: (index + 1) * 1000,
  book_offset: index * 1000,
  file_index: 0,
  file_path: 'P',
});

beforeEach(() =>
  usePlayer.setState({
    nowPlaying: {
      connectionId: 'c1',
      libraryId: 1,
      path: 'P',
      title: 'P',
      author: '',
      cover: '',
      queue: {
        tracks: [{ id: '1:P', url: '', duration: 4000 }],
        offsets: [0],
        total: 4000,
        chapters: [0, 1, 2, 3].map(chapter),
      },
      unreadPlace: { trackIndex: 0, position: 2100 },
    } as never,
    snapshot: { state: 'error', trackIndex: 0, position: 0, duration: 0, rate: 1 },
    rate: 1,
  }),
);
afterEach(() => usePlayer.setState({ nowPlaying: null }));

it('places the scrubber, the progress line and the time left there', async () => {
  const { result } = await renderHook(() => ({
    segment: usePlayingSegment(),
    left: usePlayingTimeLeft(),
  }));
  expect(result.current.segment).toMatchObject({ segment: { start: 2000 }, elapsed: 100 });
  expect(result.current.left).toContain('31m');
  const line = await render(<BookProgressLine total={4000} className="h-0.5" />);
  expect(JSON.stringify(line.toJSON())).toContain('52.5%');
});

it("counts the speed sheet's time left from there", async () => {
  await mountWithPortal(<SpeedSheet visible onClose={jest.fn()} />);
  expect(screen.getByText(/^31m left in the book/)).toBeTruthy();
});

it('offers the sleep timer the chapters from there on', async () => {
  await mountWithPortal(<SleepSheet visible onClose={jest.fn()} />);
  expect(screen.getByRole('button', { name: /^This chapter, Chapter 3,/ })).toBeTruthy();
});

// fe#734: the iOS widget said chapter 1 and 0% meanwhile.
it('puts the widget there, and at a place chosen since', () => {
  const props = () => continueListeningProps(usePlayer.getState(), i18n.t, undefined);
  expect(props()).toMatchObject({ chapterTitle: 'Chapter 3', progress: 0.525 });
  expect(props()?.timeLeft).toContain('31m');
  const before = widgetMark(usePlayer.getState(), 0);
  expect(before).toMatchObject({ chapterIndex: 2, position: 2100 });
  const { unreadPlace: _, ...np } = usePlayer.getState().nowPlaying!;
  usePlayer.setState({ nowPlaying: np });
  expect(props()).toMatchObject({ chapterTitle: 'Chapter 1', progress: 0 });
  expect(writeDecision(before, widgetMark(usePlayer.getState(), 0))).toBe('now');
});

it("counts the Live Activity's end of the chapter from there", () => {
  const player = usePlayer.getState();
  const timer = {
    phase: 'running',
    endsAt: null,
    frozenAt: null,
    pauseAtPosition: 3000,
    bookKey: selectBookKey(player),
  } as const;
  const timing = sleepTiming(timer, player, 0);
  expect(timing).toEqual({ endsAt: 900_000, pausedAt: 0 });
  expect(sleepActivityProps(timing!, player, i18n.t, undefined)?.chapterTitle).toBe('Chapter 3');
});

it("names the chapter in the Live Activity again when the listener chose the book's first", () => {
  const { nowPlaying, snapshot } = usePlayer.getState();
  const now = Date.now();
  const timer = useSleepTimer.getState();
  const bookKey = selectBookKey(usePlayer.getState());
  useSleepTimer.setState({ phase: 'running', endsAt: now + 1_800_000, frozenAt: now, bookKey });
  const named: (string | undefined)[] = [];
  const show = (props: SleepTimerActivityProps) => named.push(props.chapterTitle);
  const stop = runWidgetSync({
    widget: { updateSnapshot: () => {}, getTimeline: async () => [] },
    activity: {
      start: (props) => {
        show(props);
        return { update: async (p: SleepTimerActivityProps) => void show(p) } as never;
      },
      getInstances: () => [],
    },
    prepareCovers: () => new Promise(() => {}),
    clearCovers: () => {},
    isForeground: () => true,
    onForeground: () => () => {},
    t: () => i18n.t.bind(i18n) as typeof i18n.t,
    now: () => now,
  });
  // As the store shows a place the listener chose: the same `nowPlaying`, changed in place.
  delete nowPlaying!.unreadPlace;
  usePlayer.setState({ snapshot: { ...snapshot, position: 5 } });
  stop();
  useSleepTimer.setState(timer);
  expect(named).toEqual(['Chapter 3', 'Chapter 1']);
});

it('bookmarks the place shown, as its button says', async () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const target = { connectionId: 'c1', libraryId: 1, path: 'P' };
  const { result } = await renderHook(() => usePlaceIn(target), { wrapper });
  expect(result.current).toBe(2100);
  await addBookmarkHere(i18n.t);
  expect(mockAddBookmark).toHaveBeenCalledWith(1, 'P', 2100, '');
});
