import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { Dimensions } from 'react-native';

import type { PlayerStoreMock } from '@/testing/player-store-mock';

const mockPush = jest.fn();
let mockSegments = ['(app)'];
jest.mock('expo-router', () => ({
  router: { push: (...a: unknown[]) => mockPush(...a) },
  useSegments: () => mockSegments,
}));

let mockLayout: 'phone' | 'tablet' | 'desktop' = 'desktop';
jest.mock('@/lib/layout', () => ({ useLayout: () => mockLayout }));

let mockInsets = { top: 0, bottom: 0, left: 0, right: 0 };
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => mockInsets,
}));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/playback/store', () => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ...require('@/testing/player-store-mock').createPlayerStoreMock(),
  selectCurrentChapter: (s: { chapter?: unknown }) => s.chapter ?? null,
}));
// The cover, the scrubber and Up next have their own suites.
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));
// The scrubber's slider, as its props and a count of its mounts.
let mockSlider: { onStep?: (direction: 1 | -1) => void } = {};
let mockSliderMounts = 0;
jest.mock('@/components/ui/slider', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    Slider: (props: typeof mockSlider) => {
      mockSlider = props;
      useEffect(() => {
        mockSliderMounts += 1;
      }, []);
      return null;
    },
  };
});
jest.mock('@/components/upnext/up-next-button', () => {
  const { Text: RNText } = jest.requireActual('react-native');
  return {
    UpNextButton: ({ variant }: { variant: string }) => <RNText>{`upnext-${variant}`}</RNText>,
  };
});
// The Cast button, as a marker: mounting the real one can load the Cast sender script.
jest.mock('@/cast/cast-button', () => {
  const { View: RNView } = jest.requireActual('react-native');
  return { CastButton: ({ testID }: { testID?: string }) => <RNView testID={testID} /> };
});
let mockBookmarks: number[] = [];
jest.mock('@/components/player/use-playing-pins', () => ({
  usePlayingPins: () => ({ bookmarks: mockBookmarks, notes: [] }),
}));
const mockAddBookmark = jest.fn(() => Promise.resolve());
jest.mock('@/components/player/player-shortcuts', () => ({
  addBookmarkHere: (...a: unknown[]) => mockAddBookmark(...(a as [])),
}));

/* eslint-disable import/first */
import { setFontScale } from '@/testing/font-scale';
import { expectNativeTarget } from '@/testing/touch-target';
import { usePlayerSheets } from '@/components/player/player-sheets';
import { controlScale, scaledTransportWidth } from '@/components/player/transport-controls';
import { useReachability } from '@/api/reachability';
import { useEpisodeFetch } from '@/playback/episode-fetch';
import { UNDO_WINDOW_MS, useJumpUndo } from '@/playback/jump-undo';
import { useSleepTimer } from '@/playback/sleep-timer';
import { useSession } from '@/stores/session';
import { useSettings } from '@/stores/settings';
import { playerStoreMock } from '@/testing/player-store-mock';

import { dockActionsBounds, DockedPlayer, dockLayout, dockLockBox } from './docked-player';
import { useShellMetrics } from './shell-metrics';
/* eslint-enable import/first */

const BOOK = {
  connectionId: 'c1',
  libraryId: 1,
  path: 'A/B',
  title: 'The Way of Kings',
  author: 'Brandon Sanderson',
  cover: 'https://x/cover',
  queue: { total: 3600, chapters: [], offsets: [0] },
};
let player: PlayerStoreMock;
const showRoutePicker = jest.fn(() => Promise.resolve());

beforeEach(() => {
  jest.clearAllMocks();
  mockLayout = 'desktop';
  mockSegments = ['(app)'];
  mockBookmarks = [];
  mockInsets = { top: 0, bottom: 0, left: 0, right: 0 };
  mockSliderMounts = 0;
  player = playerStoreMock();
  player.reset();
  player.usePlayer.setState({
    nowPlaying: BOOK,
    bookPosition: 30,
    rate: 1.25,
    canRoutePick: true,
    showRoutePicker,
    skipSeconds: jest.fn(),
    seekBook: jest.fn(),
    seekInTrack: jest.fn(),
  } as never);
  useSettings.setState({ skipForward: 30, skipBackward: 15 });
  useSleepTimer.setState({ phase: 'idle', remaining: null, label: null });
  useJumpUndo.setState({ jump: null });
  usePlayerSheets.setState({ open: null });
  useSession.setState({
    connections: [{ id: 'c1', name: 'Hearthside', serverUrl: 'u', token: 't', user: {} as never }],
  });
  useReachability.setState({ online: {} });
});

/** A bar wide enough for every action at the default text size. */
const WIDE = 1440;

/** Render the dock and lay it out at `width`. */
async function renderAt(width: number) {
  await render(<DockedPlayer />);
  await fireEvent(screen.getByTestId('shell-docked-player'), 'layout', {
    nativeEvent: { layout: { x: 0, y: 0, width, height: 84 } },
  });
}

/** The actions column's bounds (`dockActionsBounds`): its style less the side padding it
 * always has. */
function actionsBounds() {
  const { paddingHorizontal, ...bounds } = screen.getByTestId('dock-actions').props.style;
  expect(paddingHorizontal).toBe(6);
  return bounds;
}

/** Lay out the hidden probe's three rows: the actions column measured (`DockActionsProbe`),
 * at its narrowest the widest sleep pill alone (`pill`). */
async function measureSides(all: number, tablet: number, pill = 140) {
  for (const [set, width] of [
    ['all', all],
    ['tablet', tablet],
    ['pill', pill],
  ] as const) {
    await fireEvent(
      screen.getByTestId(`dock-probe-${set}`, { includeHiddenElements: true }),
      'layout',
      { nativeEvent: { layout: { x: 0, y: 0, width, height: 36 } } },
    );
  }
}

/** A jump of more than a minute in the playing book: the Undo chip shows. */
const offerUndo = () =>
  act(async () =>
    useJumpUndo.setState({
      jump: {
        from: 62_810,
        bookKey: 'c1:1:A/B',
        at: Date.now(),
        until: Date.now() + UNDO_WINDOW_MS,
      },
    }),
  );

describe('dockLayout', () => {
  it('shows every action from 1284, the tablet set below, and drops the scrubber below 800', () => {
    expect(dockLayout(1440)).toMatchObject({ allActions: true, scrubber: true });
    expect(dockLayout(1284)).toMatchObject({ allActions: true, scrubber: true });
    expect(dockLayout(1283)).toMatchObject({ allActions: false, scrubber: true });
    expect(dockLayout(1144)).toMatchObject({ allActions: false, scrubber: true });
    expect(dockLayout(1024)).toMatchObject({ allActions: false, scrubber: true });
    expect(dockLayout(900)).toMatchObject({ allActions: false, scrubber: true });
    expect(dockLayout(700)).toMatchObject({ allActions: false, scrubber: false });
  });

  it('sizes the middle column to leave the side columns room for their actions', () => {
    // 1300: 1300 - 64 (padding and gaps) - 2 x 390 = 456 for the transport and scrubber.
    expect(dockLayout(1300).centre).toBe(456);
    // Never wider than 560, never narrower than 300 while it has the scrubber.
    expect(dockLayout(1880).centre).toBe(560);
    // 1280 and 1144 keep the tablet set rather than squeeze the scrubber (fe#256).
    expect(dockLayout(1280).centre).toBe(560);
    expect(dockLayout(1144).centre).toBe(560);
    // 1024, the tablet set: 960 - 2 x 220.
    expect(dockLayout(1024).centre).toBe(520);
    expect(dockLayout(834).centre).toBe(330);
    expect(dockLayout(800).centre).toBe(300);
    // No scrubber: the transport alone.
    expect(dockLayout(700).centre).toBe(228);
  });

  it('leaves each side room for its actions with the sleep pill at its widest, at every width', () => {
    // Every action with a running "10:05:00" or "Keep going" is about 388 wide; the tablet
    // set about 210 (fe#244 review: at 330 they reached the scrubber's labels). From 640,
    // where the dock starts: below 800 an equal side column was (width - 292) / 2, and
    // "Keep going" sat over the next-chapter button up to about 692.
    const tight: number[] = [];
    for (let width = 640; width <= 1900; width += 1) {
      const { allActions, centre, centred } = dockLayout(width);
      const need = allActions ? 388 : 210;
      // The bar's padding and gaps are 64 in all. Equal columns each get half the rest;
      // a content-sized actions column takes what it needs, and the book column (its
      // padding and a 48 cover: 60) the remainder.
      const rest = width - 64 - centre;
      if (centred ? rest / 2 < need : rest - need < 60) tight.push(width);
    }
    expect(tight).toEqual([]);
  });

  // An equal side column would be (width - 64 - 228) / 2: 174 at 640 and 219.5 at 731,
  // under the 220 the tablet set is given.
  it.each([640, 680, 711, 731])(
    'at %i gives up the centre: equal side columns would be narrower than the tablet set',
    (width) => {
      expect(dockLayout(width)).toEqual({
        allActions: false,
        scrubber: false,
        labelsBelow: false,
        centre: 228,
        centred: false,
        stacked: false,
      });
    },
  );

  it('centres the transport again from 732, the first width whose side columns fit the tablet set', () => {
    // (732 - 64 - 228) / 2 is 220.
    expect(dockLayout(732)).toEqual({
      allActions: false,
      scrubber: false,
      labelsBelow: false,
      centre: 228,
      centred: true,
      stacked: false,
    });
    // And at every width above it, with or without the scrubber row, whatever the actions.
    const offCentre: number[] = [];
    for (let width = 732; width <= 1900; width += 1) {
      if (!dockLayout(width).centred) offCentre.push(width);
    }
    expect(offCentre).toEqual([]);
  });

  it('puts the transport below the book and actions only where large text leaves no equal columns', () => {
    expect(dockLayout(640, 2)).toMatchObject({ centred: false, stacked: true });
    expect(dockLayout(1500, 2)).toMatchObject({ centred: true, stacked: false });
    // The default size gives up the centre at 640 but keeps one row.
    expect(dockLayout(640)).toMatchObject({ centred: false, stacked: false });
  });

  it('stacks below large text where the grown transport and actions leave the book no room', () => {
    // A 20 px browser font: 576 inner, a 285 transport and about 275 of actions left the
    // book about 16 px (and less with a running sleep pill), so the columns overlapped.
    expect(dockLayout(640, 1.25)).toMatchObject({ centred: false, stacked: true });
    // A wider dock still has room for the book beside them.
    expect(dockLayout(760, 1.1)).toMatchObject({ stacked: false });
    // Never at the default size or below, at any width.
    for (let width = 600; width <= 1440; width += 4) {
      expect(dockLayout(width).stacked).toBe(false);
      expect(dockLayout(width, 0.85).stacked).toBe(false);
    }
  });

  it('never squeezes or hides the scrubber from 800: larger text stacks it instead', () => {
    // A 32 px font at 1280 left the scrubber a 30 px stub between its labels; a 20 px font
    // hid it on 800 and 832 docks, which show it at the default size.
    // Stacked, the actions share their row with the book alone: 1248 - 780 leaves the
    // book 468, room for every action.
    expect(dockLayout(1280, 2)).toEqual({
      allActions: true,
      scrubber: true,
      labelsBelow: false,
      centre: 560,
      centred: false,
      stacked: true,
    });
    expect(dockLayout(800, 1.25)).toMatchObject({ scrubber: true, centre: 560, stacked: true });
    expect(dockLayout(832, 1.25)).toMatchObject({ scrubber: true, centre: 560, stacked: true });
    // Where it fits beside the side columns it stays there, as at the default size.
    expect(dockLayout(1280, 1.25)).toMatchObject({ scrubber: true, centre: 560, stacked: false });
    // Its track keeps 100 beside its labels (200 at the default size, grown with the text).
    for (const scale of [1, 1.1, 1.25, 1.5, 2, 3.1]) {
      for (let width = 800; width <= 1880; width += 4) {
        const { scrubber, centre, labelsBelow } = dockLayout(width, scale);
        expect(scrubber).toBe(true);
        expect(labelsBelow).toBe(false);
        expect(centre - 200 * scale).toBeGreaterThanOrEqual(100);
      }
    }
    // Below 800 the dock has no scrubber at any size.
    expect(dockLayout(799, 2).scrubber).toBe(false);
  });

  it('lays out the default size as before the scrubber minimum, at every width', () => {
    // The scrubber row's minimum (100 + 200) is the default's CENTRE_MIN: nothing moves.
    for (let width = 600; width <= 1880; width += 2) {
      const inner = width - 64;
      const { allActions, scrubber, centre, centred, stacked } = dockLayout(width);
      // Every action only beside a comfortable scrubber row (fe#256: from 300 before).
      expect(allActions).toBe(inner - 780 >= 440);
      expect(scrubber).toBe(width >= 800);
      const side = allActions ? 390 : 220;
      expect(centre).toBe(scrubber ? Math.min(560, Math.max(300, inner - 2 * side)) : 228);
      expect(centred).toBe(scrubber || inner - 228 >= 2 * side);
      expect(stacked).toBe(false);
    }
  });
});

describe('dockLayout with the measured actions column (fe#256)', () => {
  it('follows the measures: narrower sets show more, wider ones less', () => {
    // A 14 pt rem (native) makes narrower pills: every action from 1164, centred from 700.
    const native = { all: 330, tablet: 190 };
    expect(dockLayout(1164, 1, native)).toMatchObject({ allActions: true, centre: 440 });
    expect(dockLayout(1163, 1, native).allActions).toBe(false);
    expect(dockLayout(700).centred).toBe(false);
    expect(dockLayout(700, 1, native).centred).toBe(true);
    // A longer "Keep going" in another language: the scrubber row gives way to it.
    expect(dockLayout(1024, 1, { all: 430, tablet: 260 }).centre).toBe(440);
  });

  it('shows every action only beside a comfortable scrubber row, at any size', () => {
    for (const scale of [1, 1.1, 1.25, 1.5, 2, 3.1]) {
      for (let width = 640; width <= 1880; width += 2) {
        const { allActions, stacked, centre } = dockLayout(width, scale);
        if (allActions && !stacked) expect(centre).toBeGreaterThanOrEqual(440);
      }
    }
    // An 11" iPad in landscape (1194) keeps the tablet set and a 560 scrubber row.
    expect(dockLayout(1194)).toMatchObject({ allActions: false, centre: 560 });
  });

  it('keeps the scrubber past 4x on an 800 to 1031 dock, its times under the track', () => {
    for (let width = 800; width <= 1031; width += 1) {
      expect(dockLayout(width, 4.5)).toMatchObject({
        scrubber: true,
        labelsBelow: true,
        stacked: true,
        centre: width - 32,
      });
    }
    // Where the row holds the labels beside the track (1000 at 4.5x), they stay there.
    expect(dockLayout(1032, 4.5)).toMatchObject({ labelsBelow: false, centre: 1000 });
    expect(dockLayout(799, 4.5).scrubber).toBe(false);
  });

  it('stacked, shows every action where the book keeps its room beside them', () => {
    // 832 at 1.25: 800 - 487.5 leaves the book 312, over its 160.
    expect(dockLayout(832, 1.25)).toMatchObject({ stacked: true, allActions: true });
    // Measured wider, the book would keep 100: the tablet set.
    expect(dockLayout(832, 1.25, { all: 700, tablet: 280 })).toMatchObject({
      stacked: true,
      allActions: false,
    });
    // Below 800 too.
    expect(dockLayout(780, 1.5, { all: 400, tablet: 330 })).toMatchObject({
      stacked: true,
      allActions: true,
    });
  });
});

/** Measured on the web at 4.5x (a 72 px root): the tablet set and the widest sleep pill
 * ("Keep going", 479.5) with the row's 6 a side. */
const WEB_45 = { tablet: 727.5, pill: 491.5 };

describe('dockActionsBounds', () => {
  // The bar's row is the width less its 16 padding a side. Stacked, the book keeps its
  // cover (48), its padding, gap and frame (26) and 54 for its title where it can.
  const stacked = { centred: false, stacked: true };

  it('keeps the tablet floor beside the transport and none on equal columns', () => {
    const sides = { tablet: 236, pill: 140 };
    expect(dockActionsBounds(680, sides, { centred: false, stacked: false })).toEqual({
      minWidth: 236,
    });
    expect(dockActionsBounds(1440, sides, { centred: true, stacked: false })).toBeUndefined();
  });

  it('stacked, leaves the book its cover, chrome and title', () => {
    // 2x on a 640 bar: the floor (374) fits under 608 - 48 - 26 - 54.
    expect(dockActionsBounds(640, { tablet: 374, pill: 280 }, stacked)).toEqual({
      minWidth: 374,
      maxWidth: 480,
    });
    // The desktop's 56 cover leaves 8 less.
    expect(dockActionsBounds(640, { tablet: 374, pill: 280 }, stacked, 56)).toEqual({
      minWidth: 374,
      maxWidth: 472,
    });
    // 4.5x on the web: the floor never fits, the title keeps its 54 from 700.
    expect(dockActionsBounds(700, WEB_45, stacked)).toEqual({ maxWidth: 540 });
    expect(dockActionsBounds(800, WEB_45, stacked)).toEqual({ maxWidth: 640 });
  });

  it('stacked, never narrower than the widest sleep pill, the title giving way first', () => {
    // A 640 bar at 4.5x: 534 beside the cover holds the 491.5 pill, the title gets 42.5.
    expect(dockActionsBounds(640, WEB_45, stacked)).toEqual({ maxWidth: 491.5 });
    // Wider than what the cover leaves (a long "Keep going" in another language): the
    // actions take the whole row, under the book.
    expect(dockActionsBounds(640, { tablet: 800, pill: 540 }, stacked)).toEqual({
      width: '100%',
    });
    // Whatever the size and width: beside the book the actions hold their widest pill and
    // leave the book its cover and chrome, and its title where the pill allows.
    for (const scale of [1.25, 2, 3, 4.5, 6]) {
      const sides = { tablet: 220 * scale, pill: 107 * scale + 12 };
      for (let width = 640; width <= 1100; width += 3) {
        const bounds = dockActionsBounds(width, sides, stacked);
        const beside = width - 32 - 48 - 26;
        if (bounds?.maxWidth === undefined) {
          expect(bounds).toEqual({ width: '100%' });
          expect(sides.pill).toBeGreaterThan(beside);
        } else {
          expect(bounds.maxWidth).toBeGreaterThanOrEqual(sides.pill);
          expect(bounds.maxWidth).toBeLessThanOrEqual(beside);
          expect(beside - bounds.maxWidth).toBeGreaterThanOrEqual(
            Math.min(54, beside - sides.pill),
          );
        }
      }
    }
  });
});

describe('dockLockBox', () => {
  it('fits beside the transport, inside the middle column, wherever there is a scrubber', () => {
    for (const text of [1, 1.25, 1.5, 2, 3, 4.5]) {
      for (let width = 800; width <= 1900; width += 1) {
        const { centre } = dockLayout(width, text);
        const box = dockLockBox(centre, text)!;
        const transport = scaledTransportWidth('sm', controlScale('sm', text, centre));
        expect(box).not.toBeNull();
        expect(box.left).toBeGreaterThanOrEqual((centre + transport) / 2);
        expect(box.left + box.size).toBeLessThanOrEqual(centre);
        expect(box.size).toBeGreaterThanOrEqual(32);
      }
    }
  });

  it('is left out where the transport is the whole column', () => {
    expect(dockLockBox(dockLayout(700).centre, 1)).toBeNull();
    expect(dockLockBox(dockLayout(640, 2).centre, 2)).toBeNull();
  });
});

describe('DockedPlayer', () => {
  it('has the padlock beside the transport, but not on a bar without the scrubber', async () => {
    await renderAt(WIDE);
    const lock = screen.getByTestId('dock-seek-lock');
    expect(within(screen.getByTestId('dock-centre')).getByTestId('dock-seek-lock')).toBe(lock);
    expectNativeTarget(lock);
    await fireEvent.press(lock);
    expect(useSettings.getState().seekLocked).toBe(true);
    useSettings.setState({ seekLocked: false });
    await fireEvent(screen.getByTestId('shell-docked-player'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 700, height: 84 } },
    });
    expect(screen.queryByTestId('dock-seek-lock')).toBeNull();
  });

  it('lays out from the measured actions once the probe has its width', async () => {
    await renderAt(1200);
    // The estimates: 1136 - 780 leaves the scrubber row 356, under 440.
    expect(screen.queryByTestId('dock-speed')).toBeNull();
    await measureSides(300, 200);
    // Measured: 1136 - 600 = 536.
    expect(screen.getByTestId('dock-speed')).toBeTruthy();
    expect(screen.getByTestId('dock-centre').props.style).toMatchObject({ width: 536 });
    // The probe is hidden from screen readers and holds no control (nor a second Cast).
    const probe = screen.getByTestId('dock-probe-all', { includeHiddenElements: true });
    expect(screen.queryByTestId('dock-probe-all')).toBeNull();
    const hidden = { includeHiddenElements: true };
    expect(within(probe).queryAllByRole('button', hidden)).toHaveLength(0);
    expect(screen.getAllByTestId('dock-cast', hidden)).toHaveLength(1);
  });

  it('keeps a content-sized actions column as wide as its widest sleep pill (a steady transport)', async () => {
    mockLayout = 'tablet';
    await renderAt(680);
    // Before the probe is laid out, the estimate.
    expect(screen.getByTestId('dock-actions')).toHaveStyle({ minWidth: 220 });
    await measureSides(420, 236);
    const floors: unknown[] = [];
    for (const state of [
      { phase: 'idle', remaining: null, label: null },
      {
        phase: 'running',
        remaining: 36_300,
        label: { key: 'player.sleepTimer.minutes', params: { count: 15 } },
      },
      { phase: 'grace', remaining: 20 },
    ] as const) {
      await act(async () => useSleepTimer.setState(state as never));
      expect(screen.getByTestId('dock-actions').props.className).toContain('shrink-0 basis-auto');
      floors.push(actionsBounds());
    }
    expect(floors).toEqual([{ minWidth: 236 }, { minWidth: 236 }, { minWidth: 236 }]);
  });

  it('withdraws its edge and forgets its width while hidden', async () => {
    await renderAt(WIDE);
    expect(screen.getByTestId('dock-cast')).toBeTruthy();
    expect(useShellMetrics.getState().edges.dock).toBe(84);
    mockSegments = ['player'];
    await screen.rerender(<DockedPlayer />);
    expect(screen.queryByTestId('shell-docked-player')).toBeNull();
    expect(useShellMetrics.getState().edges.dock).toBeUndefined();
    // Shown again on a narrower window: its first frame lays out for the window, not for
    // the width it had (which drew, and mounted, the Cast button).
    const spy = jest
      .spyOn(Dimensions, 'get')
      .mockReturnValue({ width: 1100, height: 800, scale: 1, fontScale: 1 });
    try {
      mockSegments = ['(app)'];
      await screen.rerender(<DockedPlayer />);
      expect(screen.queryByTestId('dock-cast')).toBeNull();
      expect(useShellMetrics.getState().edges.dock).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the scrubber mounted as the row stacks and its labels move under it', async () => {
    try {
      await setFontScale(1.25);
      await renderAt(1280);
      expect(screen.getByTestId('dock-row').props.className).toContain('flex-row');
      expect(mockSliderMounts).toBe(1);
      await fireEvent(screen.getByTestId('shell-docked-player'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 832, height: 160 } },
      });
      expect(screen.getByTestId('dock-row').props.className).not.toContain('flex-row');
      await setFontScale(4.5);
      expect(screen.getByTestId('dock-scrubber-labels')).toBeTruthy();
      expect(screen.getByTestId('dock-centre')).toHaveStyle({ width: 800 });
      expect(screen.getByText('47m left at 1.25×').props.numberOfLines).toBeUndefined();
      await setFontScale(1.25);
      expect(screen.queryByTestId('dock-scrubber-labels')).toBeNull();
      await fireEvent(screen.getByTestId('shell-docked-player'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 1280, height: 84 } },
      });
      expect(screen.getByTestId('dock-row').props.className).toContain('flex-row');
      expect(mockSliderMounts).toBe(1);
    } finally {
      await setFontScale(1);
    }
  });

  it("skips by the listener's skip lengths on the scrubber's arrow keys", async () => {
    const skipSeconds = jest.fn();
    player.usePlayer.setState({ skipSeconds } as never);
    useSettings.setState({ skipForward: 45, skipBackward: 10 });
    await renderAt(WIDE);
    mockSlider.onStep?.(1);
    mockSlider.onStep?.(-1);
    expect(skipSeconds.mock.calls).toEqual([[45], [-10]]);
  });

  it('floats the Undo chip over the transport, inside the side insets', async () => {
    mockInsets = { top: 0, bottom: 0, left: 20, right: 10 };
    await renderAt(WIDE);
    await offerUndo();
    expect(screen.getByTestId('dock-undo')).toHaveStyle({ paddingLeft: 20, paddingRight: 10 });
    // Off the centre (680: a content-sized actions column), moved to the transport's
    // centre: a book ending at 284 puts it at 284 + 16 + 114, in a 650 row 89 right of
    // its middle.
    mockLayout = 'tablet';
    await renderAt(680);
    const layBook = (width: number) =>
      fireEvent(screen.getByTestId('dock-book'), 'layout', {
        nativeEvent: { layout: { x: 16, y: 0, width, height: 68 } },
      });
    await layBook(268);
    expect(screen.getByTestId('dock-undo')).toHaveStyle({
      paddingLeft: 20 + 178,
      paddingRight: 10,
    });
    // The book takes the squeeze and the transport moves with no change to its own size
    // (which the web's onLayout would never report): the chip follows the book's end.
    await layBook(218);
    expect(screen.getByTestId('dock-undo')).toHaveStyle({
      paddingLeft: 20 + 78,
      paddingRight: 10,
    });
  });

  it('stacked at 4.5x, bounds the actions by the row and wraps them, idle or timing', async () => {
    mockLayout = 'tablet';
    try {
      await setFontScale(4.5);
      for (const [width, bounds] of [
        [640, { maxWidth: 491.5 }],
        [731, { maxWidth: 571 }],
        [800, { maxWidth: 640 }],
      ] as const) {
        await renderAt(width);
        await measureSides(1400, WEB_45.tablet, WEB_45.pill);
        for (const state of [
          { phase: 'idle', remaining: null, label: null },
          { phase: 'running', remaining: 36_300, label: null },
        ] as const) {
          await act(async () => useSleepTimer.setState(state as never));
          expect(screen.getByTestId('dock-row').props.className).not.toContain('flex-row');
          // The same whether a timer runs or not: from the widest pill, not the one showing.
          expect(actionsBounds()).toEqual(bounds);
          expect(screen.getByTestId('dock-actions').props.className).toContain('flex-wrap');
        }
        await act(async () =>
          useSleepTimer.setState({ phase: 'idle', remaining: null, label: null }),
        );
      }
      // A pill wider than the cover leaves: the actions take the whole row, which wraps.
      await renderAt(640);
      await measureSides(1400, WEB_45.tablet, 560);
      expect(actionsBounds()).toEqual({ width: '100%' });
      expect(screen.getByTestId('dock-actions').parent?.props.className).toContain('flex-wrap');
      // At 2x the tablet floor still fits beside the book: kept, a steady book column.
      await setFontScale(2);
      await renderAt(640);
      await measureSides(900, 374, 280);
      expect(actionsBounds()).toEqual({
        minWidth: 374,
        maxWidth: 480,
      });
    } finally {
      await setFontScale(1);
    }
  });

  it('gives the enlarged transport its own row on a narrow dock and grows the bar with it', async () => {
    try {
      await setFontScale(2);
      await renderAt(640);
      expect(screen.getByTestId('dock-centre')).toHaveStyle({ width: 330 });
      expect(screen.getByLabelText('Play')).toHaveStyle({ height: 66, width: 66 });
      expect(screen.getByTestId('dock-row').props.className).not.toContain('flex-row');
      expect(screen.getByTestId('dock-row')).toHaveStyle({ minHeight: 84 });
      // Room above and below, so the window's bottom edge never cuts the play button.
      expect(screen.getByTestId('dock-row')).toHaveStyle({ paddingVertical: 8 });
      // The same beside the book and actions, where the grown transport is the tallest.
      await renderAt(1500);
      expect(screen.getByTestId('dock-row').props.className).toContain('flex-row');
      expect(screen.getByTestId('dock-row')).toHaveStyle({ paddingVertical: 8 });
    } finally {
      await setFontScale(1);
    }
  });

  it('gives the transport and a full-size scrubber their own row where the text leaves no room', async () => {
    try {
      await setFontScale(2);
      await renderAt(1280);
      expect(screen.getByTestId('dock-centre')).toHaveStyle({ width: 560 });
      expect(screen.getByTestId('dock-row').props.className).not.toContain('flex-row');
      expect(screen.getByText('47m left at 1.25×')).toBeTruthy();
    } finally {
      await setFontScale(1);
    }
  });

  it('carries every action on a wide bar, all labelled', async () => {
    await renderAt(WIDE);
    for (const label of [
      'Previous chapter',
      'Back 15 seconds',
      'Play',
      'Forward 30 seconds',
      'Next chapter',
      'Playback speed, 1.25×',
      'Sleep timer',
      'Add a bookmark',
      'Audio output',
      'Expand player',
      'Open the full player for The Way of Kings',
    ]) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    expect(screen.getByText('1.25×')).toBeTruthy();
    expect(screen.getByText('upnext-dock')).toBeTruthy();
    // No chapter: the heading is the title, so the line under it is the author alone.
    expect(screen.getByText('The Way of Kings')).toBeTruthy();
    expect(screen.getByText('Brandon Sanderson')).toBeTruthy();
    expect(screen.queryByText('The Way of Kings · Brandon Sanderson')).toBeNull();
  });

  it('keeps the book and author under a chapter heading', async () => {
    player.usePlayer.setState({ chapter: { title: 'Prologue', index: 0 } } as never);
    await renderAt(WIDE);
    expect(screen.getByText('Prologue')).toBeTruthy();
    expect(screen.getByText('The Way of Kings · Brandon Sanderson')).toBeTruthy();
  });

  it('names an episode once, then its show', async () => {
    player.usePlayer.setState({
      nowPlaying: { ...BOOK, title: 'Episode 12', author: 'LibriVox' },
    } as never);
    await renderAt(1280);
    expect(screen.getAllByText('Episode 12')).toHaveLength(1);
    expect(screen.getByText('LibriVox')).toBeTruthy();
    expect(screen.queryByText(/Episode 12 ·/)).toBeNull();
  });

  // The server gives a single-file episode or book ONE chapter named after it: no chapter.
  it('treats a lone chapter named after an episode as none', async () => {
    const lone = { title: 'Current generation', index: 0 };
    player.usePlayer.setState({
      nowPlaying: {
        ...BOOK,
        title: 'Current generation',
        author: 'Fixture Publisher',
        queue: { ...BOOK.queue, chapters: [lone] },
      },
      chapter: lone,
    } as never);
    await renderAt(1280);
    expect(screen.getAllByText('Current generation')).toHaveLength(1);
    expect(screen.getByText('Fixture Publisher')).toBeTruthy();
    expect(screen.queryByText(/Current generation ·/)).toBeNull();
  });

  it('keeps a lone chapter named otherwise as the heading', async () => {
    const lone = { title: 'Prologue', index: 0 };
    player.usePlayer.setState({
      nowPlaying: { ...BOOK, queue: { ...BOOK.queue, chapters: [lone] } },
      chapter: lone,
    } as never);
    await renderAt(1280);
    expect(screen.getByText('Prologue')).toBeTruthy();
    expect(screen.getByText('The Way of Kings · Brandon Sanderson')).toBeTruthy();
  });

  // 2.25 rem pills are 31.5 pt on native (a 14 pt rem): their slop makes up 44.
  it('gives its pills a 44 pt target on native', async () => {
    await renderAt(WIDE);
    for (const id of ['dock-speed', 'dock-bookmark', 'dock-output', 'dock-expand']) {
      expectNativeTarget(screen.getByTestId(id));
    }
  });

  it('shows output only where the engine can pick a route', async () => {
    player.usePlayer.setState({ canRoutePick: false } as never);
    await renderAt(WIDE);
    expect(screen.queryByTestId('dock-output')).toBeNull();
  });

  it('hides speed, bookmark and output at tablet widths, keeping sleep, Up next and expand', async () => {
    mockLayout = 'tablet';
    await renderAt(900);
    expect(screen.queryByTestId('dock-speed')).toBeNull();
    expect(screen.queryByTestId('dock-bookmark')).toBeNull();
    expect(screen.queryByTestId('dock-output')).toBeNull();
    expect(screen.getByTestId('dock-sleep')).toBeTruthy();
    expect(screen.getByText('upnext-dock')).toBeTruthy();
    expect(screen.getByTestId('dock-expand')).toBeTruthy();
    // The scrubber row (and its time left) still fits.
    expect(screen.getByText('47m left at 1.25×')).toBeTruthy();
  });

  it('drops the scrubber row on a narrow bar, keeping the transport', async () => {
    mockLayout = 'tablet';
    await renderAt(700);
    expect(screen.queryByText('47m left at 1.25×')).toBeNull();
    expect(screen.getByLabelText('Play')).toBeTruthy();
  });

  it('opens the speed and sleep sheets through the shared sheet store', async () => {
    await renderAt(WIDE);
    await fireEvent.press(screen.getByTestId('dock-speed'));
    expect(usePlayerSheets.getState().open).toBe('speed');
    await fireEvent.press(screen.getByLabelText('Sleep timer'));
    expect(usePlayerSheets.getState().open).toBe('sleep');
  });

  it('adds a bookmark here, picks an output, and expands to the full player', async () => {
    await renderAt(WIDE);
    await fireEvent.press(screen.getByTestId('dock-bookmark'));
    expect(mockAddBookmark).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByTestId('dock-output'));
    expect(showRoutePicker).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByTestId('dock-expand'));
    expect(mockPush).toHaveBeenCalledWith('/player');
    await fireEvent.press(screen.getByLabelText('Open the full player for The Way of Kings'));
    expect(mockPush).toHaveBeenCalledTimes(2);
  });

  it('turns the sleep pill brand-soft with its countdown while a timer runs', async () => {
    await renderAt(1280);
    expect(screen.getByLabelText('Sleep timer').props.className).not.toContain('bg-brand-soft');
    await act(async () =>
      useSleepTimer.setState({
        phase: 'running',
        remaining: 724,
        label: { key: 'player.sleepTimer.minutes', params: { count: 15 } },
      }),
    );
    const pill = screen.getByLabelText('Sleep timer, 15 min, 12:04 left');
    expect(pill.props.className).toContain('bg-brand-soft');
    expect(screen.getByText('12:04')).toBeTruthy();
  });

  it('labels a timer whose label takes no values (end of book) in full', async () => {
    useSleepTimer.setState({
      phase: 'running',
      remaining: 724,
      label: { key: 'player.sleepTimer.endOfBook' },
    });
    await renderAt(1280);
    expect(screen.getByLabelText('Sleep timer, End of book, 12:04 left')).toBeTruthy();
  });

  it('says "Keep going" in the grace window, labelled for what the sheet can do', async () => {
    useSleepTimer.setState({ phase: 'grace', remaining: 20 });
    await renderAt(1280);
    expect(screen.getByText('Keep going')).toBeTruthy();
    expect(screen.getByLabelText('Keep listening')).toBeTruthy();
  });

  it('shows the Undo chip only after a jump in this book', async () => {
    await renderAt(1280);
    expect(screen.queryByLabelText(/^Back to /)).toBeNull();
    await offerUndo();
    expect(screen.getByLabelText('Back to 17:26:50')).toBeTruthy();
  });

  /** The props that place the three columns and the scrubber row. */
  const geometry = () => ({
    row: screen.getByTestId('dock-row').props.style,
    book: screen.getByTestId('dock-book').props.className,
    centre: [
      screen.getByTestId('dock-centre').props.style,
      screen.getByTestId('dock-centre').props.className,
    ],
    actions: screen.getByTestId('dock-actions').props.className,
    scrubber: screen.queryByText('47m left at 1.25×') !== null,
  });

  it.each([834, 1280, 1880])(
    'at %i the Undo chip moves nothing in the bar: it floats above it (fe#244)',
    async (width) => {
      mockLayout = width >= 1024 ? 'desktop' : 'tablet';
      await renderAt(width);
      const before = geometry();
      expect(before.scrubber).toBe(true);
      await offerUndo();
      expect(screen.getByLabelText('Back to 17:26:50')).toBeTruthy();
      expect(geometry()).toEqual(before);
      // The chip is in the band above the bar, not in a column.
      expect(screen.getByTestId('dock-undo').props.style).toMatchObject({ bottom: '100%' });
      expect(screen.getByTestId('dock-actions')).not.toContainElement(
        screen.getByTestId('undo-chip'),
      );
      // Its ten seconds are up: still nothing moved.
      await act(async () => useJumpUndo.setState({ jump: null }));
      expect(screen.queryByTestId('undo-chip')).toBeNull();
      expect(geometry()).toEqual(before);
    },
  );

  it('keeps the transport centred: the side columns flex equally from nothing', async () => {
    await renderAt(1300);
    // Equal side columns, and the same padding on both sides, put the middle on the centre.
    for (const id of ['dock-book', 'dock-actions']) {
      expect(screen.getByTestId(id).props.className).toEqual(
        expect.stringContaining('flex-1 basis-0'),
      );
      expect(screen.getByTestId(id).props.className).toContain('min-w-0');
    }
    // A basis of 0 still counts padding: the book's 6 a side is matched by the actions'.
    expect(screen.getByTestId('dock-book')).toHaveStyle({ padding: 6, gap: 12 });
    expect(screen.getByTestId('dock-actions')).toHaveStyle({ paddingHorizontal: 6 });
    expect(screen.getByTestId('dock-row').props.style).toMatchObject({ paddingHorizontal: 16 });
    expect(screen.getByTestId('dock-row').props.style.paddingVertical).toBeUndefined();
    expect(screen.getByTestId('dock-centre').props.style).toMatchObject({ width: 456 });
    expect(screen.getByTestId('dock-centre').props.className).toContain('shrink-0');
    // Equal columns need no floor under the actions.
    expect(actionsBounds()).toEqual({});
  });

  it.each([640, 680, 711])(
    'at %i sizes the actions to their content and lets the book take the squeeze',
    async (width) => {
      mockLayout = 'tablet';
      useSleepTimer.setState({ phase: 'grace', remaining: 20 });
      await renderAt(width);
      expect(screen.getByText('Keep going')).toBeTruthy();
      // The actions column is as wide as its pills and never shrinks under the transport.
      const actions = screen.getByTestId('dock-actions').props.className;
      expect(actions).toContain('shrink-0 basis-auto');
      expect(actions).not.toContain('flex-1');
      expect(actions).not.toContain('min-w-0');
      // The book column still flexes and may shrink: it takes what is left.
      const book = screen.getByTestId('dock-book').props.className;
      expect(book).toContain('min-w-0 flex-1 basis-0');
      // The transport alone, at its own width, not shrunk either.
      expect(screen.getByTestId('dock-centre').props.style).toMatchObject({ width: 228 });
      expect(screen.getByTestId('dock-centre').props.className).toContain('shrink-0');
      expect(screen.queryByText('47m left at 1.25×')).toBeNull();
    },
  );

  it('goes back to equal side columns at 732', async () => {
    mockLayout = 'tablet';
    useSleepTimer.setState({ phase: 'grace', remaining: 20 });
    await renderAt(732);
    for (const id of ['dock-book', 'dock-actions']) {
      expect(screen.getByTestId(id).props.className).toContain('min-w-0 flex-1 basis-0');
      expect(screen.getByTestId(id).props.className).not.toContain('basis-auto');
    }
    expect(screen.getByTestId('dock-centre').props.style).toMatchObject({ width: 228 });
  });

  describe('before its first layout', () => {
    const windowIs = (width: number) =>
      jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height: 800, scale: 1, fontScale: 1 });
    afterEach(() => jest.restoreAllMocks());

    it('lays out for the real window, not a form factor guess: no Cast button on a 1100 desktop', async () => {
      // 1024 to 1143 is a desktop too narrow for every action; a guess of 1280 drew them
      // all over the scrubber for a frame, and mounted the Cast button.
      windowIs(1100);
      await render(<DockedPlayer />);
      expect(screen.queryByTestId('dock-cast')).toBeNull();
      expect(screen.queryByTestId('dock-speed')).toBeNull();
      expect(screen.queryByTestId('dock-bookmark')).toBeNull();
      expect(screen.getByTestId('dock-expand')).toBeTruthy();
      // 1100 - 64 - 2 x 220, capped at 560.
      expect(screen.getByTestId('dock-centre').props.style).toMatchObject({ width: 560 });
    });

    it('shows every action at once on a window with room for them', async () => {
      windowIs(1300);
      await render(<DockedPlayer />);
      expect(screen.getByTestId('dock-cast')).toBeTruthy();
      expect(screen.getByTestId('dock-speed')).toBeTruthy();
      expect(screen.getByTestId('dock-centre').props.style).toMatchObject({ width: 456 });
    });

    it('takes the measured width over the window once the bar is laid out', async () => {
      windowIs(1280);
      await renderAt(900);
      expect(screen.queryByTestId('dock-cast')).toBeNull();
      // 900 - 64 - 2 x 220.
      expect(screen.getByTestId('dock-centre').props.style).toMatchObject({ width: 396 });
    });
  });

  it.each([
    [1024, false, 520],
    [1300, true, 456],
  ])(
    'at %i with a running sleep timer the actions keep clear of the transport',
    async (width, all, centre) => {
      useSleepTimer.setState({
        phase: 'running',
        remaining: 3900,
        label: { key: 'player.sleepTimer.minutes', params: { count: 90 } },
      });
      await renderAt(width);
      expect(screen.getByText('1:05:00')).toBeTruthy();
      expect(Boolean(screen.queryByTestId('dock-speed'))).toBe(all);
      // The middle column the sweep above checks leaves room for the widest set shown.
      expect(screen.getByTestId('dock-centre').props.style).toMatchObject({ width: centre });
    },
  );

  it('gives way to the sleep grace card: no chip, and no band, while the card is open', async () => {
    await renderAt(1280);
    await offerUndo();
    expect(screen.getByTestId('undo-chip')).toBeTruthy();
    await act(async () => useSleepTimer.setState({ phase: 'grace', remaining: 20 }));
    expect(screen.queryByTestId('undo-chip')).toBeNull();
    // The card sits on the bar itself, so the chip expiring later does not move it.
    expect(useShellMetrics.getState().edges.dock).toBe(84);
    await act(async () => useJumpUndo.setState({ jump: null }));
    expect(useShellMetrics.getState().edges.dock).toBe(84);
    // The card closed with the chip still live: the chip and its band come back.
    await offerUndo();
    await act(async () => useSleepTimer.setState({ phase: 'idle', remaining: null, label: null }));
    expect(screen.getByTestId('undo-chip')).toBeTruthy();
    expect(useShellMetrics.getState().edges.dock).toBe(84 + 42);
  });

  it('lifts the toasts over the Undo chip while it shows', async () => {
    await renderAt(1280);
    expect(useShellMetrics.getState().edges.dock).toBe(84);
    await offerUndo();
    expect(useShellMetrics.getState().edges.dock).toBe(84 + 42);
    await act(async () => useJumpUndo.setState({ jump: null }));
    expect(useShellMetrics.getState().edges.dock).toBe(84);
  });

  it('renders nothing under the full player (its leaves would redraw behind it)', async () => {
    mockSegments = ['player'];
    await render(<DockedPlayer />);
    expect(screen.queryByTestId('shell-docked-player')).toBeNull();
  });

  it('ticks the bookmarks in the current segment over the scrubber', async () => {
    mockBookmarks = [100, 1800, 5000];
    await renderAt(1280);
    // No chapters: the segment is the whole book (3600 s), so 5000 is outside it.
    expect(
      screen.getAllByTestId('dock-bookmark-tick', { includeHiddenElements: true }),
    ).toHaveLength(2);
  });

  it('says where the place lives, truthfully', async () => {
    await renderAt(1280);
    expect(screen.getByText('Synced')).toBeTruthy();
    await act(async () => player.setPlayState('playing'));
    expect(screen.getByText('Synced just now')).toBeTruthy();
    await act(async () => useReachability.setState({ online: { c1: false } }));
    expect(screen.getByText('Saved on this device, will sync')).toBeTruthy();
    await act(async () =>
      useSession.setState({
        connections: [
          {
            id: 'c1',
            name: 'Hearthside',
            serverUrl: 'u',
            token: 't',
            user: {} as never,
            needsReconnect: 'auth',
          },
        ],
      }),
    );
    expect(screen.getByText('Saved on this device, sign in again to sync')).toBeTruthy();
    // A download playing on after its server was removed: no claim either way.
    await act(async () => useSession.setState({ connections: [] }));
    expect(screen.queryByTestId('dock-sync-state')).toBeNull();
  });

  it('publishes its measured top edge for the toasts, and withdraws it on unmount', async () => {
    await render(<DockedPlayer />);
    await fireEvent(screen.getByTestId('shell-docked-player'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 1024, height: 105 } },
    });
    expect(useShellMetrics.getState().edges.dock).toBe(105);
    await screen.unmount();
    expect(useShellMetrics.getState().edges.dock).toBeUndefined();
  });

  // Bridge Phase 2d-1: an episode fetched while another book plays on (decision 6.4).
  describe('while an episode is fetched', () => {
    const PENDING = {
      key: 'c1:5:Show/Ep.mp3',
      target: { connectionId: 'c1', libraryId: 5, path: 'Show/Ep.mp3' },
      title: 'Monday',
      show: 'Daily News',
      opts: {},
      phase: 'waiting' as const,
      status: null,
      code: null,
    };
    afterEach(async () => {
      await act(async () => useEpisodeFetch.setState({ pending: null }));
    });

    it('shows the fetch strip over the playing book', async () => {
      useEpisodeFetch.setState({ pending: PENDING });
      await renderAt(1280);
      expect(screen.getByTestId('episode-fetch-strip')).toBeTruthy();
      expect(screen.getByText('Monday')).toBeTruthy();
      expect(screen.getByLabelText('Previous chapter')).toBeTruthy();
    });

    it('is the whole bar when nothing is loaded, and gone once it ends', async () => {
      player.usePlayer.setState({ nowPlaying: null } as never);
      useEpisodeFetch.setState({ pending: PENDING });
      await render(<DockedPlayer />);
      expect(screen.getByTestId('episode-fetch-strip')).toBeTruthy();
      expect(screen.queryByLabelText('Previous chapter')).toBeNull();
      await act(async () => useEpisodeFetch.setState({ pending: null }));
      expect(screen.queryByTestId('shell-docked-player')).toBeNull();
    });
  });
});
