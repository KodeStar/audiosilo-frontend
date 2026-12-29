import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Dimensions, Platform, Text, View } from 'react-native';
import type { StoreApi, UseBoundStore } from 'zustand';

// --- router -------------------------------------------------------------------------
let mockSegments: string[] = ['(app)', '(home)'];
let mockPathname = '/';
const mockDispatch = jest.fn();
const mockRouter = {
  navigate: jest.fn(),
  push: jest.fn(),
  back: jest.fn(),
  canGoBack: () => true,
};
const mockPressActiveTab = jest.fn();
jest.mock('@/lib/root-stack', () => ({
  ...jest.requireActual('@/lib/root-stack'),
  pressActiveTab: (tab: string) => mockPressActiveTab(tab),
}));
jest.mock('expo-router', () => ({
  useSegments: () => mockSegments,
  usePathname: () => mockPathname,
  useNavigationContainerRef: () => ({ dispatch: mockDispatch }),
  // A getter: the factory runs while the imports below load, before `mockRouter` exists.
  get router() {
    return mockRouter;
  },
}));

let mockPlacement: 'regular' | 'inline' = 'regular';
jest.mock('expo-router/native-tabs', () => ({
  NativeTabs: { BottomAccessory: { usePlacement: () => mockPlacement } },
}));

let mockLayout: 'phone' | 'tablet' | 'desktop' = 'desktop';
jest.mock('@/lib/layout', () => ({ useLayout: () => mockLayout }));

jest.mock('react-native-safe-area-context', () => {
  const { View: RNView } = jest.requireActual('react-native');
  return {
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
    SafeAreaView: RNView,
  };
});

jest.mock('@/downloads/engine', () => ({ engine: { supported: true } }));
// theme-provider side-effect-imports global.css (unparseable in Node).
jest.mock('@/theme/theme-provider', () => ({
  useTheme: () => ({ scheme: 'light', pref: 'light', setPref: jest.fn() }),
}));
jest.mock('@/api/provider', () => ({ useApi: () => ({ authHeaders: () => ({}) }) }));
// The cover and the bookmark ticks read the server; their own suites cover them.
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));
jest.mock('@/components/player/use-playing-pins', () => ({
  usePlayingPins: () => ({ bookmarks: [], notes: [] }),
}));

// --- player ---------------------------------------------------------------------------
type MockPlayer = {
  nowPlaying: null | {
    connectionId: string;
    libraryId: number;
    path: string;
    title: string;
    author: string;
    cover: string;
    queue: { total: number; chapters: { book_offset: number }[]; offsets: number[] };
  };
  snapshot: { state: string; trackIndex: number; position: number; duration: number };
  rate: number;
  toggle: jest.Mock;
  retry: jest.Mock;
  skipSeconds: jest.Mock;
  seekBook: jest.Mock;
  seekInTrack: jest.Mock;
  goToTrack: jest.Mock;
};
jest.mock('@/playback/store', () => {
  const { create: createStore } = jest.requireActual('zustand');
  const usePlayer = createStore(() => ({
    nowPlaying: null,
    snapshot: { state: 'paused', trackIndex: 0, position: 0, duration: 0 },
    rate: 1,
    toggle: jest.fn(),
    retry: jest.fn(),
    skipSeconds: jest.fn(),
    seekBook: jest.fn(),
    seekInTrack: jest.fn(),
    goToTrack: jest.fn(),
  }));
  return {
    usePlayer,
    selectBookPosition: () => 30,
    selectCurrentChapter: () => null,
    selectIsPlaying: (s: MockPlayer) => s.snapshot.state === 'playing',
    selectIsTransportLive: (s: MockPlayer) => ['playing', 'loading'].includes(s.snapshot.state),
  };
});

// The scrubber has its own suite; stub it here.
jest.mock('@/components/ui/slider', () => ({ Slider: () => null }));
// The Up next entry point has its own suite (upnext/up-next-button.test.tsx).
jest.mock('@/components/upnext/up-next-button', () => {
  const { Text: RNText } = jest.requireActual('react-native');
  return {
    UpNextButton: ({ variant }: { variant: string }) => <RNText>{`upnext-${variant}`}</RNText>,
  };
});

/* eslint-disable import/first */
import { useReachability } from '@/api/reachability';
import { switchLanguage } from '@/i18n';
import { setFontScale } from '@/testing/font-scale';
import { hidesLetters } from '@/testing/text-wrap';
import { useSleepTimer } from '@/playback/sleep-timer';
import { usePlayer } from '@/playback/store';
import { useSearchStore } from '@/stores/search';
import { useSession } from '@/stores/session';

import { useAndroidTabLabels } from './android-tab-labels';
import { AccessoryPlayer } from './accessory-player';
import { DockedPlayer } from './docked-player';
import { usePalette } from './palette-store';
import { PhoneTabBar } from './phone-tab-bar';
import { useShellMetrics } from './shell-metrics';
import { TopBar } from './top-bar';
/* eslint-enable import/first */

const player = usePlayer as unknown as UseBoundStore<StoreApi<MockPlayer>>;

const book = {
  connectionId: 'c1',
  libraryId: 1,
  path: 'A/B',
  title: 'The Way of Kings',
  author: 'Brandon Sanderson',
  cover: 'https://x/cover',
  queue: { total: 3600, chapters: [{ book_offset: 0 }, { book_offset: 600 }], offsets: [0] },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockSegments = ['(app)', '(home)'];
  mockLayout = 'desktop';
  player.setState({
    nowPlaying: null,
    snapshot: { state: 'paused', trackIndex: 0, position: 0, duration: 0 },
  });
});

describe('PhoneTabBar', () => {
  it('labels the five destinations and marks the active one selected', async () => {
    mockSegments = ['(app)', '(library)', 'book', '[libraryId]'];
    await render(<PhoneTabBar />);
    for (const label of ['Home', 'Library', 'Search', 'Downloads', 'Me']) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    expect(screen.getByLabelText('Library')).toBeSelected();
    expect(screen.getByLabelText('Home')).not.toBeSelected();
  });

  it('keeps each label in its fifth below large text and lets large labels wrap', async () => {
    await render(<PhoneTabBar />);
    // A label too long for its slot ends in "..." instead of widening the tab: French
    // "Téléchargements" at a 20 px browser font pushed "Moi" off a 320 px screen.
    expect(screen.getByText('Downloads').props.numberOfLines).toBe(1);
    expect(screen.getByText('Downloads').props.style).toBeUndefined();
    expect(screen.getByLabelText('Downloads').props.className).not.toMatch(/min-w|basis-auto/);
    try {
      await setFontScale(2);
      expect(screen.getByText('Downloads').props.numberOfLines).toBeUndefined();
      // It wraps, and a word wider than its tab breaks onto the next line with every letter
      // shown: nothing clips it or ends it in "...".
      expect(hidesLetters(screen.getByText('Downloads'))).toBe(false);
      expect(screen.getByLabelText('Downloads').props.className).toContain('basis-auto');
    } finally {
      await setFontScale(1);
    }
  });

  it('jumps to another tab (keeping its stack) and pops the active one to its root', async () => {
    await render(<PhoneTabBar />);
    await fireEvent.press(screen.getByLabelText('Search'));
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'JUMP_TO',
      payload: { name: '(search)' },
    });
    // Home is the active tab: pressing it pops its stack to the root.
    await fireEvent.press(screen.getByLabelText('Home'));
    expect(mockPressActiveTab).toHaveBeenCalledWith('(home)');
    expect(mockRouter.navigate).not.toHaveBeenCalled();
  });
});

describe('Android tab label measurement', () => {
  it('feeds the translated system-font measurement back into the native bar', async () => {
    function Labels() {
      const { probe, labelStyle } = useAndroidTabLabels();
      return (
        <>
          {probe}
          <Text testID="drawn-size" style={labelStyle} />
        </>
      );
    }
    try {
      await act(async () => {
        await switchLanguage('fr');
      });
      await render(<Labels />);
      const probe = screen.getByText(/Téléchargements/, { includeHiddenElements: true });
      expect(probe).toHaveProp('allowFontScaling', false);
      expect(screen.queryByText(/Téléchargements/)).toBeNull();
      const slot = Dimensions.get('window').width / 5;
      // Too wide for the slot at 12 sp, narrow enough at the 10 sp floor.
      const measured = Math.ceil(slot * 1.1);
      await fireEvent(probe, 'layout', { nativeEvent: { layout: { width: measured } } });
      // The default text size keeps the system's 12 sp (the name ends in "...").
      expect(screen.getByTestId('drawn-size').props.style.fontSize).toBeCloseTo(12, 2);
      await setFontScale(2);
      const drawn = screen.getByTestId('drawn-size').props.style.fontSize * 2;
      expect(drawn).toBeLessThan(12);
      expect(drawn).toBeGreaterThanOrEqual(10);
      expect((drawn * measured) / 12).toBeLessThan(slot);
    } finally {
      await setFontScale(1);
      await act(async () => {
        await switchLanguage('en');
      });
    }
  });
});

describe('TopBar', () => {
  beforeEach(() => {
    useSession.setState({
      connections: [
        { id: 'c1', name: 'Hearthside', serverUrl: 'u', token: 't', user: {} as never },
        { id: 'c2', name: "Maya's Shelf", serverUrl: 'v', token: 't', user: {} as never },
      ],
      defaultConnectionId: 'c1',
      user: { username: 'chris' } as never,
    });
  });

  const layout = async (id: string, width: number, height = 38) =>
    fireEvent(screen.getByTestId(id), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width, height } },
    });

  it('lists Home, Library, Downloads and You, with the server line', async () => {
    await render(<TopBar />);
    expect(screen.getByTestId('top-bar-(home)')).toBeSelected();
    expect(screen.getByTestId('top-bar-(library)')).not.toBeSelected();
    expect(screen.getByTestId('top-bar-(library)')).toBeTruthy();
    expect(screen.getByTestId('top-bar-(offline)')).toBeTruthy();
    // The phone's "Me" tab is the top bar's "You".
    expect(screen.getByTestId('top-bar-(me)')).toHaveProp('accessibilityLabel', 'You');
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.queryByTestId('top-bar-(search)')).toBeNull();
    expect(screen.getByText('Hearthside + 1 more')).toBeTruthy();
    expect(screen.getByText('chris')).toBeTruthy();
    expect(screen.getByText('upnext-bar')).toBeTruthy();
  });

  it('is at least 64 tall, so larger text grows it rather than cutting the name', async () => {
    await render(<TopBar />);
    expect(screen.getByTestId('top-bar-row').props.className).toContain('min-h-[64px]');
    expect(screen.getByTestId('top-bar-row').props.className).not.toMatch(/(^| )h-\[64px\]/);
  });

  it('drops the destination labels on a tablet', async () => {
    mockLayout = 'tablet';
    await render(<TopBar />);
    expect(screen.getByLabelText('Library')).toBeTruthy();
    expect(screen.queryByText('Library')).toBeNull();
  });

  // fe#305: at a 32 px browser font the labelled tabs ran under the mark at 1280 and
  // covered "AudioSilo" at 1024. Where they do not fit, the desktop drops to icons.
  it('drops the destination labels on a desktop whose middle is too narrow for them', async () => {
    await render(<TopBar />);
    await layout('top-bar-tabs', 520);
    await layout('top-bar-middle', 560);
    expect(screen.queryByText('Library')).toBeNull();
    expect(screen.getByLabelText('Library')).toBeTruthy();
    // The icons' narrower width is not taken for the labels' own.
    await layout('top-bar-tabs', 180);
    await layout('top-bar-middle', 560);
    expect(screen.queryByText('Library')).toBeNull();
    // A wider window has room again.
    await layout('top-bar-middle', 900);
    expect(screen.getByText('Library')).toBeTruthy();
  });

  // fe#721: at a 32 px browser font a 640 px bar has no room for the name either; the icons
  // ran over it, and a longer server line pushed the whole page wide.
  it('drops the name and server line where even the icons have no room', async () => {
    mockLayout = 'tablet';
    await render(<TopBar />);
    const name = () => screen.queryByText('AudioSilo');
    await layout('top-bar-name', 180);
    await layout('top-bar-tabs', 182);
    // A hidden shell measures nothing at all: no reason to drop anything.
    await layout('top-bar-middle', 0, 0);
    expect(name()).toBeTruthy();
    // Squeezed to nothing beside a long name is a measure like any other.
    await layout('top-bar-middle', 0);
    expect(name()).toBeNull();
    expect(screen.queryByText('Hearthside + 1 more')).toBeNull();
    // The room the name left is not room for its return: 182 + 16 + 38 beside its 180.
    await layout('top-bar-middle', 236 + 180);
    expect(name()).toBeNull();
    await layout('top-bar-middle', 236 + 180 + 2);
    expect(name()).toBeTruthy();
    // Beside the name just as wide as it needs, it stays.
    await layout('top-bar-middle', 236);
    expect(name()).toBeTruthy();
    // Another server line is measured afresh.
    await layout('top-bar-middle', 235);
    expect(name()).toBeNull();
    await act(async () => useReachability.setState({ online: { c2: false } }));
    expect(name()).toBeTruthy();
    await act(async () => useReachability.setState({ online: {} }));
  });

  // The web measures a moment after it saw the change (react-native-web's `onLayout`), by when
  // the name may have gone: taken as the middle beside it, the room it left brought it back
  // over the icons, and with the middle as wide as before nothing measured it again.
  it('reads a late measure of the middle against the name as it is by then', async () => {
    mockLayout = 'tablet';
    await render(<TopBar />);
    await layout('top-bar-name', 180);
    await layout('top-bar-tabs', 182);
    const early = screen.getByTestId('top-bar-middle').props.onLayout;
    await layout('top-bar-middle', 235);
    expect(screen.queryByText('AudioSilo')).toBeNull();
    await act(async () =>
      early({ nativeEvent: { layout: { x: 0, y: 0, width: 235 + 180, height: 38 } } }),
    );
    expect(screen.queryByText('AudioSilo')).toBeNull();
  });

  // Under a short server line the name is as wide as "AudioSilo": another line changes no
  // width, and a view that keeps its width is never laid out again.
  it('measures the name afresh for another server line of the same width', async () => {
    mockLayout = 'tablet';
    await render(<TopBar />);
    const before = screen.getByTestId('top-bar-name');
    await act(async () => useReachability.setState({ online: { c2: false } }));
    expect(screen.getByTestId('top-bar-name') === before).toBe(false);
    await act(async () => useReachability.setState({ online: {} }));
  });

  it('opens the command palette from the omnisearch on web', async () => {
    const prevOS = Platform.OS;
    Platform.OS = 'web';
    try {
      usePalette.setState({ open: false });
      await render(<TopBar />);
      await fireEvent.press(screen.getByTestId('top-bar-search'));
      expect(usePalette.getState().open).toBe(true);
      expect(mockDispatch).not.toHaveBeenCalled();
    } finally {
      Platform.OS = prevOS;
      usePalette.setState({ open: false });
    }
  });

  it('jumps to Search and asks it to focus from the omnisearch on a native tablet', async () => {
    const before = useSearchStore.getState().focusRequest;
    await render(<TopBar />);
    await fireEvent.press(screen.getByTestId('top-bar-search'));
    expect(useSearchStore.getState().focusRequest).toBe(before + 1);
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'JUMP_TO',
      payload: { name: '(search)' },
    });
  });

  it("marks settings as the current page with aria-current, not a tab's aria-selected", async () => {
    // Settings is a page of whichever tab pushed it: the tab stays the selected one.
    mockSegments = ['(app)', '(library)', 'settings'];
    mockPathname = '/settings';
    await render(<TopBar />);
    const settings = screen.getByTestId('top-bar-settings');
    expect(settings).toHaveProp('aria-current', 'page');
    expect(settings.props['aria-selected']).toBeUndefined();
    expect(screen.getByTestId('top-bar-(library)')).toBeSelected();
    mockSegments = ['(app)', '(me)'];
    mockPathname = '/you';
    await render(<TopBar />);
    expect(screen.getByTestId('top-bar-settings').props['aria-current']).toBeUndefined();
    expect(screen.getByTestId('top-bar-(me)')).toBeSelected();
    mockSegments = ['(app)', '(home)'];
    mockPathname = '/';
  });

  it('opens settings on the current tab, and names the profile menu after the user', async () => {
    await render(<TopBar />);
    await fireEvent.press(screen.getByLabelText('Settings'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings');
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(screen.getByTestId('top-bar-profile')).toHaveProp(
      'accessibilityLabel',
      'Servers and account, chris',
    );
  });
});

describe('DockedPlayer', () => {
  it('renders nothing until a book is loaded', async () => {
    await render(
      <View>
        <DockedPlayer />
        <Text>page</Text>
      </View>,
    );
    expect(screen.queryByTestId('shell-docked-player')).toBeNull();
  });

  it('publishes its measured top edge for the toasts, and withdraws it on unmount', async () => {
    player.setState({ nowPlaying: book });
    await render(<DockedPlayer />);
    await fireEvent(screen.getByTestId('shell-docked-player'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 1024, height: 105 } },
    });
    expect(useShellMetrics.getState().edges.dock).toBe(105);
    await screen.unmount();
    expect(useShellMetrics.getState().edges.dock).toBeUndefined();
  });

  it('carries the labelled transport once a book is loaded', async () => {
    player.setState({ nowPlaying: book });
    await render(<DockedPlayer />);
    expect(screen.getByTestId('shell-docked-player')).toBeTruthy();
    for (const label of [
      'Previous chapter',
      'Back 15 seconds',
      'Play',
      'Forward 30 seconds',
      'Next chapter',
      'Expand player',
      'Open the full player for The Way of Kings',
    ]) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    // No current chapter here: the heading is the title, the line under it the author.
    expect(screen.getByText('Brandon Sanderson')).toBeTruthy();
    expect(screen.getByText('upnext-dock')).toBeTruthy();
  });

  it('says the time left in the book at the listening speed (frontend#50)', async () => {
    player.setState({ nowPlaying: book, rate: 1.25 });
    await render(<DockedPlayer />);
    // The scrubber row carries it, on a bar of 800 or more (jest's window is 750 wide).
    await fireEvent(screen.getByTestId('shell-docked-player'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 1280, height: 84 } },
    });
    // (3600 - 30) / 1.25 = 2856 s.
    expect(screen.getByText('47m left at 1.25×')).toBeTruthy();
  });

  it('plays, skips by chapter and expands to the full player', async () => {
    player.setState({ nowPlaying: book });
    await render(<DockedPlayer />);
    await fireEvent.press(screen.getByLabelText('Play'));
    expect(player.getState().toggle).toHaveBeenCalled();
    await fireEvent.press(screen.getByLabelText('Next chapter'));
    expect(player.getState().seekBook).toHaveBeenCalledWith(600);
    await fireEvent.press(screen.getByLabelText('Expand player'));
    expect(mockRouter.push).toHaveBeenCalledWith('/player');
  });
});

describe('AccessoryPlayer', () => {
  beforeEach(() => {
    mockLayout = 'phone';
  });

  it('is a pure function of the store and its placement', async () => {
    player.setState({
      nowPlaying: book,
      snapshot: { state: 'playing', trackIndex: 0, position: 0, duration: 0 },
    });
    mockPlacement = 'regular';
    await render(<AccessoryPlayer />);
    expect(screen.getByTestId('accessory-player-regular')).toBeTruthy();
    expect(screen.getByLabelText('Pause')).toBeTruthy();
    expect(screen.getByLabelText('Back 15 seconds')).toBeTruthy();
    await screen.unmount();

    mockPlacement = 'inline';
    await render(<AccessoryPlayer />);
    expect(screen.getByTestId('accessory-player-inline')).toBeTruthy();
    // The minimised pill keeps play/pause only.
    expect(screen.queryByLabelText('Back 15 seconds')).toBeNull();
    expect(screen.getByLabelText('Pause')).toBeTruthy();
  });

  it('puts the sleep countdown first, with the chapter line, in the regular pill only', async () => {
    player.setState({ nowPlaying: book });
    useSleepTimer.setState({ phase: 'running', remaining: 724 });
    try {
      mockPlacement = 'regular';
      await render(<AccessoryPlayer />);
      expect(screen.getByTestId('mini-sleep')).toHaveTextContent('12:04 ·');
      expect(
        screen.getByTestId('chapter-progress-fill', { includeHiddenElements: true }),
      ).toBeTruthy();
      await screen.unmount();

      // The inline pill beside the minimised bar is narrow: cover, heading, play.
      mockPlacement = 'inline';
      await render(<AccessoryPlayer />);
      expect(screen.getByText('The Way of Kings')).toBeTruthy();
      expect(screen.queryByTestId('mini-sleep')).toBeNull();
      expect(
        screen.queryByTestId('chapter-progress-fill', { includeHiddenElements: true }),
      ).toBeNull();
    } finally {
      useSleepTimer.setState({ phase: 'idle', remaining: null });
    }
  });

  it('offers Retry after a playback error', async () => {
    player.setState({
      nowPlaying: book,
      snapshot: { state: 'error', trackIndex: 0, position: 0, duration: 0 },
    });
    mockPlacement = 'inline';
    await render(<AccessoryPlayer />);
    await fireEvent.press(screen.getByLabelText('Retry'));
    expect(player.getState().retry).toHaveBeenCalled();
  });

  it('renders nothing with no book', async () => {
    mockPlacement = 'regular';
    await render(<AccessoryPlayer />);
    expect(screen.queryByTestId('accessory-player-regular')).toBeNull();
  });

  it('renders nothing on tablet and desktop, where the bar (and its accessory) is hidden', async () => {
    player.setState({ nowPlaying: book });
    mockPlacement = 'regular';
    mockLayout = 'tablet';
    await render(<AccessoryPlayer />);
    expect(screen.queryByTestId('accessory-player-regular')).toBeNull();
  });
});
