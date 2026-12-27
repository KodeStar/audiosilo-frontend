import { useSettings } from '@/stores/settings';

import { runTrackKey } from './track-keys';

const player = () => ({
  nowPlaying: {
    queue: {
      total: 1800,
      chapters: [0, 600, 1200].map((book_offset) => ({ book_offset })),
      offsets: [0],
    },
  },
  snapshot: { trackIndex: 0, position: 700 },
  seekBook: jest.fn(),
  seekInTrack: jest.fn(),
  goToTrack: jest.fn(),
  skipSeconds: jest.fn(),
});

afterEach(() => useSettings.setState({ headphoneKeys: 'skip', skipForward: 30, skipBackward: 15 }));

it('skips by the skip lengths by default', () => {
  useSettings.setState({ skipForward: 45, skipBackward: 10 });
  const p = player();
  runTrackKey(p, 1);
  runTrackKey(p, -1);
  expect(p.skipSeconds.mock.calls).toEqual([[45], [-10]]);
  expect(p.seekBook).not.toHaveBeenCalled();
});

it('steps by chapter where the listener chose it', () => {
  useSettings.setState({ headphoneKeys: 'chapter' });
  const p = player();
  runTrackKey(p, 1);
  runTrackKey(p, -1);
  expect(p.seekBook.mock.calls).toEqual([[1200], [600]]);
  expect(p.skipSeconds).not.toHaveBeenCalled();
});

// The seek lock is against a touch: the buttons in the ear stay live.
it('works while the seek controls are locked', () => {
  useSettings.setState({ seekLocked: true });
  const p = player();
  runTrackKey(p, 1);
  expect(p.skipSeconds).toHaveBeenCalledWith(30);
  useSettings.setState({ seekLocked: false });
});
