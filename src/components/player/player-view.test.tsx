import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { PageScroll } from './page-scroll';

let mockLayout: 'phone' | 'tablet' | 'desktop' = 'phone';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/playback/store', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/player-store-mock').createPlayerStoreMock(),
);
jest.mock('@/api/hooks', () => ({ useBook: () => ({ data: { cover_color: { bg: '#334455' } } }) }));
// The pieces have their own tests; this one is about where they go.
jest.mock('./player-parts', () => {
  const { Text: T } = jest.requireActual('react-native');
  return {
    PlayerHeader: () => <T>header</T>,
    PlayerStatusLine: () => <T>status</T>,
    PlayerActions: ({ upNext }: { upNext: boolean }) => (
      <T>{upNext ? 'actions+upnext' : 'actions'}</T>
    ),
    CompanionChips: () => <T>chips</T>,
    PlayerErrorLine: () => null,
    PlayerColumn: ({ children }: { children: unknown }) => children,
  };
});
/** The page the inline companion scrolls with (`usePageScroll`), as it last saw it. */
let mockPage: PageScroll | null = null;
jest.mock('./companion/companion', () => {
  const { Text: T } = jest.requireActual('react-native');
  const { usePageScroll } = jest.requireActual('./page-scroll');
  return {
    Companion: ({ variant }: { variant: string }) => {
      mockPage = usePageScroll();
      return <T>{`companion ${variant}`}</T>;
    },
  };
});
let mockOnTip: ((showing: boolean) => void) | undefined;
let mockHoverTip: boolean | undefined;
jest.mock('./seek-bar', () => ({
  PlayerSeekBar: ({
    onTip,
    hoverTip,
    timesHidden,
  }: {
    onTip?: (showing: boolean) => void;
    hoverTip?: boolean;
    timesHidden?: boolean;
  }) => {
    mockOnTip = onTip;
    mockHoverTip = hoverTip;
    mockTimesHidden = !!timesHidden;
    return null;
  },
}));
let mockOnTimelineTip: ((showing: boolean) => void) | undefined;
let mockTimesHidden = false;
jest.mock('./book-timeline', () => ({
  PlayerBookTimeline: ({ onTip }: { onTip?: (showing: boolean) => void }) => {
    mockOnTimelineTip = onTip;
    return null;
  },
}));
jest.mock('./use-playing-pins', () => ({ usePlayingPins: () => ({ bookmarks: [], notes: [] }) }));
jest.mock('./transport-controls', () => {
  const { Text: T } = jest.requireActual('react-native');
  return {
    controlScale: jest.requireActual('./transport-controls').controlScale,
    TransportControls: ({ size, room }: { size: string; room: number }) => (
      <T testID="transport" accessibilityHint={String(room)}>{`transport ${size}`}</T>
    ),
  };
});
let mockHostLayout: string | undefined;
jest.mock('./player-sheet-host', () => ({
  PlayerSheetHost: ({ layout }: { layout?: string }) => {
    mockHostLayout = layout;
    return null;
  },
}));
let mockGraceOpen = false;
jest.mock('./grace-card', () => {
  const { Text: T } = jest.requireActual('react-native');
  return {
    GraceCard: ({ inline }: { inline?: boolean }) => <T>{inline ? 'grace inline' : 'grace'}</T>,
    useGraceCardOpen: () => mockGraceOpen,
  };
});
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));
jest.mock('@/components/library/cover-wash', () => ({ CoverWash: () => null }));

/* eslint-disable import/first */
import { setFontScale } from '@/testing/font-scale';
import { playerStoreMock } from '@/testing/player-store-mock';
import { hasStop, onAndroid } from '@/testing/touch-target';

import { useJumpUndo } from '@/playback/jump-undo';

import { useCompanion } from './companion/companion-store';
import { usePlayerSheets } from './player-sheets';
import { useShellMetrics } from '@/components/shell/shell-metrics';

import { PlayerView } from './player-view';
/* eslint-enable import/first */

const chapters = [
  {
    index: 0,
    title: 'Prologue',
    book_offset: 0,
    start: 0,
    end: 100,
    file_path: 'a',
    file_index: 0,
  },
  {
    index: 1,
    title: 'Holden',
    book_offset: 100,
    start: 100,
    end: 200,
    file_path: 'a',
    file_index: 0,
  },
];
const BOOK = {
  connectionId: 'a',
  libraryId: 1,
  path: 'Corey/Calibans War',
  title: "Caliban's War",
  author: 'James S. A. Corey',
  cover: '',
  queue: { chapters, total: 200, tracks: [{ id: 'a:x' }] },
};

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
};
const inSafeArea = (ui: ReactElement) => (
  <SafeAreaProvider initialMetrics={METRICS}>{ui}</SafeAreaProvider>
);
async function mount(ui: ReactElement) {
  await act(async () => {
    render(inSafeArea(ui));
  });
}

beforeEach(() => {
  mockGraceOpen = false;
  const player = playerStoreMock();
  player.reset();
  player.usePlayer.setState({ nowPlaying: BOOK, bookPosition: 150 } as never);
  usePlayerSheets.setState({ open: null });
  useCompanion.setState({ tab: null });
  useJumpUndo.setState({ jump: null });
});

describe('PlayerView', () => {
  it('phone: medium transport, Up next among the actions, companion chips, no companion inline', async () => {
    mockLayout = 'phone';
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(screen.getByTestId('player-phone')).toBeTruthy();
    expect(screen.getByText('transport md')).toBeTruthy();
    expect(screen.getByText('actions+upnext')).toBeTruthy();
    expect(screen.getByText('chips')).toBeTruthy();
    expect(screen.queryByText(/^companion /)).toBeNull();
  });

  // fe#739: loose, touching the line focused the whole column of controls.
  it('makes the title and author a stop of their own on Android', () =>
    onAndroid(async () => {
      mockLayout = 'phone';
      await mount(<PlayerView onClose={jest.fn()} />);
      expect(hasStop(screen.getByText("Caliban's War · James S. A. Corey"))).toBe(true);
    }));

  it('fits the transport to the laid-out column after browser text or padding changes', async () => {
    mockLayout = 'phone';
    await mount(<PlayerView onClose={jest.fn()} />);
    const column = screen.getByTestId('player-controls-column');
    for (const width of [350, 280]) {
      await fireEvent(column, 'layout', { nativeEvent: { layout: { width } } });
      expect(screen.getByTestId('transport')).toHaveProp('accessibilityHint', String(width));
    }
  });

  it('tablet: the companion sits below the controls', async () => {
    mockLayout = 'tablet';
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(screen.getByText('transport lg')).toBeTruthy();
    expect(screen.getByText('companion inline')).toBeTruthy();
    expect(screen.queryByText('chips')).toBeNull();
    expect(screen.getByText('actions+upnext')).toBeTruthy();
  });

  it("tablet: a tap in the inline companion acts with the keyboard up (the Notes composer's Add)", async () => {
    mockLayout = 'tablet';
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(screen.getByTestId('player-page').props.keyboardShouldPersistTaps).toBe('handled');
  });

  it("tablet: the inline companion follows the page's scroll (its long Chapters list)", async () => {
    mockLayout = 'tablet';
    mockPage = null;
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(mockPage).not.toBeNull();
    await fireEvent.scroll(screen.getByTestId('player-page'), {
      nativeEvent: { contentOffset: { x: 0, y: 300 } },
    });
    expect(mockPage!.get().y).toBe(300);
  });

  it("tablet: a page mounted again (after the desktop's) starts at its top", async () => {
    mockLayout = 'tablet';
    mockPage = null;
    await mount(<PlayerView onClose={jest.fn()} />);
    await fireEvent.scroll(screen.getByTestId('player-page'), {
      nativeEvent: { contentOffset: { x: 0, y: 3000 } },
    });
    // Turned to a desktop's width (its own scroller) and back: a new page, at offset 0.
    const widen = (from: string, width: number) =>
      act(async () => {
        fireEvent(screen.getByTestId(from), 'layout', {
          nativeEvent: { layout: { width, height: 900, x: 0, y: 0 } },
        });
      });
    await widen('player-tablet', 1200);
    expect(screen.getByTestId('player-desktop')).toBeTruthy();
    await widen('player-desktop', 800);
    expect(screen.getByTestId('player-page')).toBeTruthy();
    expect(mockPage!.get().y).toBe(0);
  });

  it('desktop: a companion column, and Up next stays in the drawer', async () => {
    mockLayout = 'desktop';
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(screen.getByTestId('player-companion-column')).toBeTruthy();
    expect(screen.getByText('companion column')).toBeTruthy();
    expect(screen.getByText('actions')).toBeTruthy();
  });

  it('lays out by its measured width, not the window class', async () => {
    mockLayout = 'desktop';
    await mount(<PlayerView onClose={jest.fn()} />);
    await act(async () => {
      fireEvent(screen.getByTestId('player-desktop'), 'layout', {
        nativeEvent: { layout: { width: 800, height: 900, x: 0, y: 0 } },
      });
    });
    expect(screen.getByTestId('player-tablet')).toBeTruthy();
  });

  // fe#724: the toasts over the player sit below it under large text (`toastTopOffset`).
  it("publishes its header's bottom edge while it is mounted", async () => {
    mockLayout = 'phone';
    await mount(<PlayerView onClose={jest.fn()} />);
    await act(async () => {
      fireEvent(screen.getByTestId('player-header-band'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 118, x: 0, y: 0 } },
      });
    });
    expect(useShellMetrics.getState().playerHeader).toBe(118);
    await screen.unmount();
    expect(useShellMetrics.getState().playerHeader).toBeUndefined();
  });

  // fe#740: scrolled, the page brings the play button up to where the toasts were.
  it('says when there is more room under its transport row, under large text on a phone', async () => {
    mockLayout = 'phone';
    // The page's content starts at 118 in the window and the row 400 below that.
    const { default: nativeMethods } = jest.requireActual<{
      default: { measureInWindow: jest.Mock };
    }>('@react-native/jest-preset/jest/MockNativeMethods');
    nativeMethods.measureInWindow.mockImplementation(function (
      this: { props: { testID?: string } },
      done: (x: number, y: number) => void,
    ) {
      done(0, this.props.testID === 'player-transport' ? 518 : 118);
    });
    const high = () => !!useShellMetrics.getState().playerTransportHigh;
    const scrollTo = (y: number) =>
      fireEvent.scroll(screen.getByTestId('player-page'), {
        nativeEvent: { contentOffset: { x: 0, y } },
      });
    try {
      await setFontScale(2);
      await mount(<PlayerView onClose={jest.fn()} />);
      await fireEvent(screen.getByTestId('player-transport'), 'layout', {
        nativeEvent: { layout: { width: 320, height: 88, x: 0, y: 0 } },
      });
      expect(high()).toBe(false); // The page's own height is not known yet.
      await fireEvent(screen.getByTestId('player-page'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 600, x: 0, y: 118 } },
      });
      expect(high()).toBe(false);
      // The two sides are even with the row's 88 in the middle of the 600: 256 over and under it.
      await scrollTo(400 - 256);
      expect(high()).toBe(false);
      await scrollTo(400 - 255);
      expect(high()).toBe(true);
      // Off, it measures nothing as the page lays out; on again, it knows its place at once.
      await setFontScale(1);
      expect(high()).toBe(false);
      nativeMethods.measureInWindow.mockClear();
      await fireEvent(screen.getByTestId('player-page'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 600, x: 0, y: 118 } },
      });
      expect(nativeMethods.measureInWindow).not.toHaveBeenCalled();
      await setFontScale(2);
      expect(high()).toBe(true);
      await screen.unmount();
      expect(high()).toBe(false);
    } finally {
      nativeMethods.measureInWindow.mockReset();
      await setFontScale(1);
    }
  });

  // Mounted again, the row would drop the keyboard focus on one of its buttons.
  it('keeps its transport row mounted as the text turns large or the page a tablet', async () => {
    mockLayout = 'phone';
    try {
      await mount(<PlayerView onClose={jest.fn()} />);
      const row = screen.getByTestId('transport');
      // By `===`: a failed `toBe` would print both trees.
      const kept = () => screen.getByTestId('transport') === row;
      await setFontScale(2);
      expect(kept()).toBe(true);
      mockLayout = 'tablet';
      await screen.rerender(inSafeArea(<PlayerView onClose={jest.fn()} />));
      expect(screen.getByTestId('player-tablet')).toBeTruthy();
      expect(kept()).toBe(true);
    } finally {
      await setFontScale(1);
    }
  });

  it('opens the chapters from the title as a sheet on a phone', async () => {
    mockLayout = 'phone';
    await mount(<PlayerView onClose={jest.fn()} />);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Holden, show chapters'));
    });
    expect(usePlayerSheets.getState().open).toBe('chapters');
  });

  it('asks for the chapters on a desktop too: its sheet host, told the layout, picks the column', async () => {
    mockLayout = 'desktop';
    await mount(<PlayerView onClose={jest.fn()} />);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Holden, show chapters'));
    });
    expect(usePlayerSheets.getState().open).toBe('chapters');
    expect(mockHostLayout).toBe('desktop');
  });

  it.each(['phone', 'tablet', 'desktop'] as const)(
    '%s: the grace card takes the status line place, in the flow, never over the controls',
    async (layout) => {
      mockLayout = layout;
      mockGraceOpen = true;
      await mount(<PlayerView onClose={jest.fn()} />);
      expect(screen.getByText('grace inline')).toBeTruthy();
      expect(screen.queryByText('grace')).toBeNull();
      expect(screen.queryByText('status')).toBeNull();
    },
  );

  it('shows the status line while no grace card is up', async () => {
    mockLayout = 'phone';
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(screen.getByText('status')).toBeTruthy();
    expect(screen.queryByText(/^grace/)).toBeNull();
  });

  it("makes way for the seek bar's tip: the status slot fades while it shows", async () => {
    mockLayout = 'desktop';
    await mount(<PlayerView onClose={jest.fn()} />);
    const slot = () => screen.getByTestId('player-status-slot', { includeHiddenElements: true });
    expect(slot().props.style).toBeUndefined();
    await act(async () => mockOnTip?.(true));
    expect(slot().props.style).toEqual({ opacity: 0 });
    await act(async () => mockOnTip?.(false));
    expect(slot().props.style).toBeUndefined();
  });

  it("keeps the seek bar's hover tip off the Undo chip while it can be undone", async () => {
    // A click on the bar (the web) leaves the pointer on it: its hover tip would hide the
    // status slot, and the chip in it, for the chip's whole life.
    mockLayout = 'desktop';
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(mockHoverTip).toBe(true);
    const now = Date.now();
    const jump = { from: 30, bookKey: 'a:1:Corey/Calibans War', until: now + 10_000, at: now };
    await act(async () => useJumpUndo.setState({ jump }));
    expect(mockHoverTip).toBe(false);
    // Another book's undo is not this player's chip.
    await act(async () => useJumpUndo.setState({ jump: { ...jump, bookKey: 'a:1:Other' } }));
    expect(mockHoverTip).toBe(true);
  });

  it('keeps the hover tip while the grace card holds the status slot, chip or not', async () => {
    mockLayout = 'desktop';
    mockGraceOpen = true;
    const now = Date.now();
    useJumpUndo.setState({
      jump: { from: 30, bookKey: 'a:1:Corey/Calibans War', until: now + 10_000, at: now },
    });
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(mockHoverTip).toBe(true);
  });

  it("makes way for the timeline's tip: the seek bar's times row hides while it shows", async () => {
    mockLayout = 'phone';
    await mount(<PlayerView onClose={jest.fn()} />);
    expect(mockTimesHidden).toBe(false);
    await act(async () => mockOnTimelineTip?.(true));
    expect(mockTimesHidden).toBe(true);
    // The status slot is not in its way.
    const slot = screen.getByTestId('player-status-slot', { includeHiddenElements: true });
    expect(slot.props.style).toBeUndefined();
    await act(async () => mockOnTimelineTip?.(false));
    expect(mockTimesHidden).toBe(false);
  });
});
