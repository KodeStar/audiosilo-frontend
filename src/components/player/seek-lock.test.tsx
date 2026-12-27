import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { Platform, type StyleProp, StyleSheet, type ViewStyle } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import {
  createGestureController,
  fireGestureHandler,
  getByGestureTestId,
} from 'react-native-gesture-handler/jest-utils';

import type { PlayerStoreMock } from '@/testing/player-store-mock';

// The lock on every surface: the same controls move the place unlocked, and only show the
// hint locked. Each surface's own suite covers what an unlocked press does in full.
jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useSegments: () => ['(app)'],
  usePathname: () => '/',
}));
jest.mock('expo-router/native-tabs', () => ({
  NativeTabs: { BottomAccessory: { usePlacement: () => 'regular' } },
}));
let mockLayout: 'phone' | 'desktop' = 'phone';
jest.mock('@/lib/layout', () => ({ useLayout: () => mockLayout }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/playback/store', () => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ...require('@/testing/player-store-mock').createPlayerStoreMock(),
  selectCurrentChapter: (s: { chapter?: unknown }) => s.chapter ?? null,
}));
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));
jest.mock('@/components/upnext/up-next-button', () => ({ UpNextButton: () => null }));
jest.mock('@/cast/cast-button', () => ({ CastButton: () => null }));
jest.mock('./use-playing-pins', () => ({ usePlayingPins: () => ({ bookmarks: [], notes: [] }) }));
const mockToast = jest.fn((_: { title: string; description?: string }) => 7);
const mockDismiss = jest.fn();
jest.mock('@/components/ui/toast', () => ({
  toast: (o: { title: string }) => mockToast(o),
  dismissToast: (id: number) => mockDismiss(id),
}));

/* eslint-disable import/first */
import { AccessoryPlayer } from '@/components/shell/accessory-player';
import { DockedPlayer } from '@/components/shell/docked-player';
import { useJumpUndo } from '@/playback/jump-undo';
import { useSettings } from '@/stores/settings';
import { playerStoreMock } from '@/testing/player-store-mock';

import { PlayerBookTimeline } from './book-timeline';
import { ChaptersPanel } from './companion/chapters-panel';
import { MiniPlayer } from './mini-player';
import { PlayerSeekBar } from './seek-bar';
import { SeekLockButton } from './seek-lock';
import { TransportControls } from './transport-controls';
/* eslint-enable import/first */

const CHAPTERS = [0, 600, 1200].map((s, i) => ({
  index: i,
  title: `Part ${i + 1}`,
  start: s,
  end: s + 600,
  book_offset: s,
  file_path: 'A/B/1.mp3',
}));
const moves = {
  skipSeconds: jest.fn(),
  seekBook: jest.fn(),
  seekInTrack: jest.fn(),
  goToTrack: jest.fn(),
};
const toggle = jest.fn(async () => undefined);
let player: PlayerStoreMock;

beforeEach(() => {
  jest.clearAllMocks();
  mockLayout = 'phone';
  player = playerStoreMock();
  player.reset();
  player.usePlayer.setState({
    nowPlaying: {
      connectionId: 'c1',
      libraryId: 1,
      path: 'A/B',
      title: 'The Way of Kings',
      cover: '',
      queue: { total: 1800, chapters: CHAPTERS, offsets: [0], tracks: [{ duration: 1800 }] },
    },
    chapter: CHAPTERS[1],
    snapshot: { state: 'paused', trackIndex: 0, position: 700, duration: 1800, rate: 1 },
    bookPosition: 700,
    toggle,
    ...moves,
  } as never);
  useSettings.setState({ skipForward: 30, skipBackward: 15, seekLocked: false });
  useJumpUndo.setState({ jump: null });
});
afterEach(() => useSettings.setState({ seekLocked: false }));

const moved = () => Object.values(moves).reduce((n, m) => n + m.mock.calls.length, 0);
const press = (name: string) => fireEvent.press(screen.getByRole('button', { name }));

const mount = (ui: React.ReactElement) => render(ui, { wrapper: GestureHandlerRootView });

/** Locks (or not), renders `ui`, runs `act`, and says how often the place moved and how
 * often the hint showed. */
async function tried(locked: boolean, ui: React.ReactElement, act: () => Promise<unknown>) {
  useSettings.setState({ seekLocked: locked });
  await mount(ui);
  await act();
  return { moved: moved(), hints: mockToast.mock.calls.length };
}
const name = (locked: boolean, label: string) => (locked ? `${label}, locked` : label);

describe.each([
  ['unlocked', false, { moved: 1, hints: 0 }],
  ['locked', true, { moved: 0, hints: 1 }],
])('the seek controls, %s', (_, locked, want) => {
  it.each(['Previous chapter', 'Back 15 seconds', 'Forward 30 seconds', 'Next chapter'])(
    'transport: %s',
    async (label) => {
      expect(await tried(locked, <TransportControls />, () => press(name(locked, label)))).toEqual(
        want,
      );
    },
  );

  it('the seek bar: a tap', async () => {
    const label = name(locked, 'Position in chapter');
    const got = await tried(locked, <PlayerSeekBar />, async () => {
      await fireEvent(screen.getByRole('adjustable', { name: label }), 'layout', {
        nativeEvent: { layout: { width: 300, height: 58 } },
      });
      fireGestureHandler(getByGestureTestId(`${label}-tap`), [{ x: 150 }]);
    });
    expect(got).toEqual(want);
  });

  it('the seek bar: a screen reader swipe', async () => {
    const got = await tried(locked, <PlayerSeekBar />, async () =>
      fireEvent(screen.getByRole('adjustable'), 'accessibilityAction', {
        nativeEvent: { actionName: 'increment' },
      }),
    );
    expect(got).toEqual(want);
  });

  it('the whole-book timeline: a tap', async () => {
    const label = name(locked, 'Whole-book timeline');
    const got = await tried(locked, <PlayerBookTimeline />, async () => {
      await fireEvent(screen.getByRole('adjustable', { name: label }), 'layout', {
        nativeEvent: { layout: { width: 300, height: 30 } },
      });
      fireGestureHandler(getByGestureTestId(`${label}-tap`), [{ x: 250 }]);
    });
    expect(got).toEqual(want);
  });

  it('the chapter list, whose sheet stays open for the hint', async () => {
    const onSelected = jest.fn();
    const got = await tried(locked, <ChaptersPanel onSelected={onSelected} />, async () =>
      fireEvent.press(screen.getByText('Part 3')),
    );
    expect(got).toEqual(want);
    expect(onSelected).toHaveBeenCalledTimes(locked ? 0 : 1);
  });

  it('the mini player', async () => {
    expect(
      await tried(locked, <MiniPlayer />, () => press(name(locked, 'Back 15 seconds'))),
    ).toEqual(want);
  });

  it('the iOS accessory', async () => {
    expect(
      await tried(locked, <AccessoryPlayer />, () => press(name(locked, 'Back 15 seconds'))),
    ).toEqual(want);
  });

  it('the dock: skip, and its scrubber', async () => {
    mockLayout = 'desktop';
    const label = name(locked, 'Position in chapter');
    const got = await tried(locked, <DockedPlayer />, async () => {
      await fireEvent(screen.getByTestId('shell-docked-player'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 1440, height: 84 } },
      });
      await press(name(locked, 'Back 15 seconds'));
      await fireEvent(screen.getByRole('adjustable', { name: label }), 'layout', {
        nativeEvent: { layout: { width: 300, height: 44 } },
      });
      fireGestureHandler(getByGestureTestId(`${label}-tap`), [{ x: 150 }]);
    });
    expect(got).toEqual({ moved: want.moved * 2, hints: want.hints * 2 });
  });
});

/** Whether a button's content is dimmed. */
const dimmed = (button: { children: unknown[] }) => {
  const content = button.children[0] as { props: { style?: StyleProp<ViewStyle> } };
  return (StyleSheet.flatten(content.props.style)?.opacity ?? 1) !== 1;
};

describe('while locked', () => {
  it('announces a control as disabled and dims it, and says what unlocks it', async () => {
    useSettings.setState({ seekLocked: true });
    await render(<TransportControls />);
    const next = screen.getByRole('button', { name: 'Next chapter, locked' });
    expect(next).toBeDisabled();
    expect(dimmed(next)).toBe(true);
    await press('Next chapter, locked');
    expect(mockToast).toHaveBeenLastCalledWith({
      title: 'Seek controls locked',
      description: 'Tap the padlock in the player to unlock them.',
    });
    // Another press replaces the hint, it does not stack a second.
    await press('Next chapter, locked');
    expect(mockDismiss).toHaveBeenCalledWith(7);
  });

  it('keeps play live, and the chapter rows readable', async () => {
    useSettings.setState({ seekLocked: true });
    await render(
      <>
        <TransportControls />
        <ChaptersPanel />
      </>,
    );
    await press('Play');
    expect(toggle).toHaveBeenCalledTimes(1);
    const row = screen.getByRole('button', { name: /^Part 3.*, locked$/ });
    expect(row).toBeDisabled();
    expect(dimmed(row)).toBe(false);
  });

  // Android switches a view announced as disabled off: a touch lands only on a child of it.
  it('takes a press anywhere on the button on Android, its slop included', async () => {
    const prevOS = Platform.OS;
    Platform.OS = 'android';
    try {
      useSettings.setState({ seekLocked: true });
      await render(<TransportControls />);
      const next = screen.getByRole('button', { name: 'Next chapter, locked' });
      const surface = within(next).getByTestId('seek-lock-surface');
      expect(StyleSheet.flatten(surface.props.style)).toEqual({
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
      });
      expect(surface).toHaveProp('hitSlop', next.props.hitSlop);
      await fireEvent.press(surface);
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(moved()).toBe(0);
      await act(async () => useSettings.setState({ seekLocked: false }));
      expect(screen.queryByTestId('seek-lock-surface')).toBeNull();
    } finally {
      Platform.OS = prevOS;
    }
  });

  it('shows one hint for a drag, no scrub, and none for a scroll that starts on the bar', async () => {
    useSettings.setState({ seekLocked: true });
    await mount(<PlayerSeekBar />);
    const label = 'Position in chapter, locked';
    await fireEvent(screen.getByRole('adjustable'), 'layout', {
      nativeEvent: { layout: { width: 300, height: 58 } },
    });
    const scroll = createGestureController(getByGestureTestId(`${label}-pan`));
    scroll.begin({ x: 50 });
    scroll.fail();
    expect(mockToast).not.toHaveBeenCalled();
    const drag = createGestureController(getByGestureTestId(`${label}-pan`));
    drag.begin({ x: 50 });
    drag.activate({ x: 80 });
    await act(async () => drag.update({ x: 200 }));
    expect(screen.queryByText(/in the book/)).toBeNull();
    drag.end({ x: 200 });
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(moved()).toBe(0);
  });
});

describe('SeekLockButton', () => {
  it('is a toggle that locks and unlocks, and takes the hint away', async () => {
    await render(
      <>
        <SeekLockButton size={44} iconSize={19} testID="lock" />
        <TransportControls />
      </>,
    );
    const lock = screen.getByLabelText('Lock the seek controls');
    expect(lock).toHaveProp('accessibilityState', { checked: false });
    await fireEvent.press(lock);
    expect(useSettings.getState().seekLocked).toBe(true);
    expect(screen.getByTestId('lock')).toHaveProp('accessibilityState', { checked: true });
    await press('Next chapter, locked');
    mockDismiss.mockClear();
    await fireEvent.press(screen.getByTestId('lock'));
    expect(useSettings.getState().seekLocked).toBe(false);
    expect(mockDismiss).toHaveBeenCalledWith(7);
  });
});
