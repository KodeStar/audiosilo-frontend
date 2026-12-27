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

/* eslint-disable import/first */
import { usePlayer } from '@/playback/store';

import { BookProgressLine } from './book-progress';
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
