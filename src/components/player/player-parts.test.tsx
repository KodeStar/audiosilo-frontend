import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Platform } from 'react-native';

jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/playback/store', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/player-store-mock').createPlayerStoreMock(),
);
let mockOffline = false;
let mockPending = 0;
jest.mock('@/api/reachability', () => ({
  serverStatus: () => (mockOffline ? 'offline' : 'online'),
  useReachability: (sel: (s: { online: Record<string, boolean> }) => unknown) =>
    sel({ online: {} }),
}));
jest.mock('@/components/home/use-sync-pill', () => ({ usePendingSaves: () => mockPending }));
jest.mock('@/stores/session', () => ({
  useSession: (sel: (s: { connections: { id: string }[] }) => unknown) =>
    sel({ connections: [{ id: 'a' }] }),
  onConnectionRemoved: jest.fn(),
}));
jest.mock('@/api/hooks', () => ({
  useCapability: () => true,
  useLibrariesAll: () => ({ libraries: [] }),
}));
let mockUpNext: { supported: boolean | undefined; count: number } = { supported: true, count: 4 };
jest.mock('@/components/upnext/use-up-next', () => ({ useUpNextBadge: () => mockUpNext }));
const mockOpenUpNext = jest.fn();
jest.mock('@/components/upnext/up-next-store', () => ({ openUpNext: () => mockOpenUpNext() }));
const mockAddBookmark = jest.fn(async () => undefined);
jest.mock('./player-shortcuts', () => ({ addBookmarkHere: () => mockAddBookmark() }));
jest.mock('./undo-chip', () => {
  const { Text: T } = jest.requireActual('react-native');
  return {
    UndoChip: () => <T>Back to 1:00:00</T>,
    useUndoVisible: jest.requireActual('./undo-chip').useUndoVisible,
    UNDO_CHIP_HEIGHT: jest.requireActual('./undo-chip').UNDO_CHIP_HEIGHT,
  };
});

// The Text tab's rule (its own tests): whether the playing book's companion shows it.
let mockTextShown = false;
jest.mock('./companion/use-text-tab', () => ({ useTextTab: () => ({ shown: mockTextShown }) }));
jest.mock('@/api/provider', () => ({
  ConnectionScope: ({ children }: { children: unknown }) => children,
}));

/* eslint-disable import/first */
import { useJumpUndo } from '@/playback/jump-undo';
import { usePlayer } from '@/playback/store';
import { useTimeSavedStore } from '@/playback/time-saved';
import { useSettings } from '@/stores/settings';
import { setFontScale } from '@/testing/font-scale';
import { playerStoreMock } from '@/testing/player-store-mock';
import { mountWithPortal } from '@/testing/render-overlay';
import { expectNativeTarget, hasStop } from '@/testing/touch-target';

import {
  CompanionChips,
  PlayerActions,
  PlayerErrorLine,
  PlayerHeader,
  PlayerStatusLine,
} from './player-parts';
import { usePlayerSheets } from './player-sheets';
import { UNDO_CHIP_HEIGHT } from './undo-chip';
/* eslint-enable import/first */

const BOOK = {
  connectionId: 'a',
  libraryId: 1,
  path: 'Corey/Calibans War',
  queue: { chapters: [], total: 9000 },
};

async function mount(ui: ReactElement) {
  await act(async () => {
    render(ui);
  });
}

beforeEach(() => {
  const player = playerStoreMock();
  player.reset();
  player.usePlayer.setState({
    nowPlaying: BOOK,
    bookPosition: 3600,
    rate: 1.25,
    canRoutePick: false,
  } as never);
  mockOffline = false;
  mockPending = 0;
  mockUpNext = { supported: true, count: 4 };
  useJumpUndo.setState({ jump: null });
  usePlayerSheets.setState({ open: null });
  mockAddBookmark.mockClear();
});

describe('PlayerStatusLine', () => {
  it('says the place is synced, how much is heard and the time left at the speed', async () => {
    await mount(<PlayerStatusLine />);
    expect(screen.getByText('Synced · 40% of the book · 1h 12m left at 1.25×')).toBeTruthy();
  });

  it('says the place is kept on the device while the server is offline or saves wait', async () => {
    mockOffline = true;
    await mount(<PlayerStatusLine />);
    expect(screen.getByText(/^Saved on this device, will sync · 40%/)).toBeTruthy();
  });

  it('counts queued saves as not synced yet', async () => {
    mockPending = 2;
    await mount(<PlayerStatusLine />);
    expect(screen.getByText(/^Saved on this device, will sync/)).toBeTruthy();
  });

  it('says "of the episode" for a podcast episode', async () => {
    usePlayer.setState({ nowPlaying: { ...BOOK, episode: true } } as never);
    await mount(<PlayerStatusLine />);
    expect(screen.getByText('Synced · 40% of the episode · 1h 12m left at 1.25×')).toBeTruthy();
  });

  // fe#739: loose, touching it focused the whole column of controls.
  it.each([
    ['android', true],
    ['ios', false],
  ] as const)('on %s, it and the error line are stops of their own: %s', async (os, own) => {
    const prevOS = Platform.OS;
    Platform.OS = os;
    try {
      const { snapshot } = usePlayer.getState();
      usePlayer.setState({ snapshot: { ...snapshot, state: 'error' } } as never);
      await mount(
        <>
          <PlayerStatusLine />
          <PlayerErrorLine />
        </>,
      );
      expect(hasStop(screen.getByText(/40% of the book/))).toBe(own);
      expect(hasStop(screen.getByText('Playback stopped. Your place is saved.'))).toBe(own);
    } finally {
      Platform.OS = prevOS;
    }
  });

  it('becomes the Undo chip while a jump can be undone', async () => {
    useJumpUndo.setState({
      jump: { bookKey: 'a:1:Corey/Calibans War', from: 3600, at: 1, until: Date.now() + 9000 },
    } as never);
    await mount(<PlayerStatusLine />);
    expect(screen.getByText('Back to 1:00:00')).toBeTruthy();
    expect(screen.queryByText(/Synced/)).toBeNull();
    // The band reserves the chip's own height (fe#256), as the dock's band does.
    expect(screen.getByTestId('player-undo-band')).toHaveStyle({ minHeight: UNDO_CHIP_HEIGHT });
  });
});

// STYLEGUIDE section 14: 44 pt targets. A rem is 14 pt on iOS and Android, so the 2.75
// rem (`h-11`) buttons and pills were 38.5 pt there without their hit slop.
describe('touch targets on native', () => {
  it('gives the header buttons, the action pills and the companion chips 44 pt', async () => {
    usePlayer.setState({ canRoutePick: true });
    await mountWithPortal(
      <>
        <PlayerHeader onClose={jest.fn()} onChapters={jest.fn()} />
        <PlayerActions wide upNext />
        <CompanionChips />
      </>,
    );
    for (const label of [
      'Minimise player',
      'Lock the seek controls',
      'More',
      'Playback speed, 1.25×',
      'Add a bookmark',
      'Audio output',
      "Who's who",
      'Chapters',
    ]) {
      expectNativeTarget(screen.getByLabelText(label));
    }
    expectNativeTarget(screen.getByTestId('player-upnext'));
  });
});

// At a 32 px browser font the rem buttons were 88 px wide each, and the padlock lay over the
// title on a 320 px screen (fe#245). On the web the header's buttons and gaps are px.
describe('PlayerHeader on the web', () => {
  it('keeps its buttons and gaps the same size at every text size', async () => {
    await mountWithPortal(<PlayerHeader onClose={jest.fn()} onChapters={jest.fn()} />);
    for (const label of ['Minimise player', 'More']) {
      expect(screen.getByLabelText(label)).toHaveProp(
        'className',
        expect.stringMatching(/web:h-\[44px\] web:w-\[44px\]/),
      );
    }
    expect(screen.getByLabelText('Lock the seek controls')).toHaveStyle({ width: 44, height: 44 });
    expect(screen.getByTestId('player-header')).toHaveProp(
      'className',
      expect.stringContaining('web:gap-[8px]'),
    );
  });
});

describe('CompanionChips', () => {
  afterEach(() => {
    mockTextShown = false;
  });

  it('offers a Text chip while the companion shows the Text tab, in its order (fe#192)', async () => {
    await mountWithPortal(<CompanionChips />);
    expect(screen.queryByLabelText('Text')).toBeNull();
    mockTextShown = true;
    await mountWithPortal(<CompanionChips />);
    const labels = [
      'player-chip-who',
      'player-chip-story',
      'player-chip-text',
      'player-chip-chapters',
    ];
    for (const id of labels) expect(screen.getByTestId(id)).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Text'));
    });
    expect(usePlayerSheets.getState().open).toBe('companion');
    expectNativeTarget(screen.getByLabelText('Text'));
  });

  // fe#267: one scrolling row at the default size; under large text the chips wrap, so
  // none is cut off at the edge.
  it('wraps the chips onto rows under large text', async () => {
    await mountWithPortal(<CompanionChips />);
    expect(String(screen.getByTestId('player-companion-chips').props.className)).not.toContain(
      'flex-wrap',
    );
    try {
      await setFontScale(1.5);
      await mountWithPortal(<CompanionChips />);
      expect(String(screen.getByTestId('player-companion-chips').props.className)).toContain(
        'flex-wrap',
      );
      expectNativeTarget(screen.getByLabelText("Who's who"));
    } finally {
      await setFontScale(1);
    }
  });

  it("offers no Who's who or Story so far for a podcast episode", async () => {
    await mountWithPortal(<CompanionChips />);
    expect(screen.getByLabelText("Who's who")).toBeTruthy();
    usePlayer.setState({ nowPlaying: { ...BOOK, episode: true } } as never);
    await mountWithPortal(<CompanionChips />);
    expect(screen.getAllByLabelText('Chapters').length).toBeGreaterThan(0);
    expect(screen.queryByLabelText("Who's who")).toBeNull();
    expect(screen.queryByLabelText('Story so far')).toBeNull();
  });
});

describe('PlayerActions', () => {
  it('opens the speed and sleep sheets and adds a bookmark in one tap', async () => {
    await mount(<PlayerActions wide upNext />);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Playback speed, 1.25×'));
    });
    expect(usePlayerSheets.getState().open).toBe('speed');
    await act(async () => {
      fireEvent.press(screen.getByTestId('player-sleep'));
    });
    expect(usePlayerSheets.getState().open).toBe('sleep');
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Add a bookmark'));
    });
    expect(mockAddBookmark).toHaveBeenCalledTimes(1);
  });

  // fe#305: at iOS AX5 the speed "1.2x" and Up next "4" pills clipped their words in a
  // fixed h-11; a min height lets the pill grow with its text.
  it('gives the text pills a min height, not a fixed one, at the largest text', async () => {
    usePlayer.setState({ canRoutePick: true });
    try {
      await setFontScale(3);
      await mount(<PlayerActions wide upNext />);
      for (const id of ['player-speed', 'player-sleep', 'player-upnext', 'player-output']) {
        const cls = String(screen.getByTestId(id).props.className).split(/\s+/);
        expect(cls).toContain('min-h-11');
        expect(cls).not.toContain('h-11');
      }
    } finally {
      await setFontScale(1);
    }
  });

  it('offers Up next with its count where asked and the server has a queue', async () => {
    await mount(<PlayerActions wide upNext />);
    expect(screen.getByText('4')).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByTestId('player-upnext'));
    });
    expect(mockOpenUpNext).toHaveBeenCalled();
  });

  it('leaves out Up next on a desktop and on a server without a queue', async () => {
    await mount(<PlayerActions wide upNext={false} />);
    expect(screen.queryByTestId('player-upnext')).toBeNull();
    mockUpNext = { supported: false, count: 0 };
    await mount(<PlayerActions wide upNext />);
    expect(screen.queryByTestId('player-upnext')).toBeNull();
  });

  it('shows the output picker only where the device can pick one', async () => {
    await mount(<PlayerActions wide upNext />);
    expect(screen.queryByTestId('player-output')).toBeNull();
  });

  describe('the effects state', () => {
    const realOS = Platform.OS;
    beforeEach(() => {
      useSettings.setState({ smartSpeed: false, voiceBoost: false });
      useTimeSavedStore.setState({ lifetime: 0, books: {} });
    });
    afterEach(() => {
      Platform.OS = realOS;
    });

    it('is not there while both effects are off', async () => {
      await mount(<PlayerActions wide upNext />);
      expect(screen.queryByTestId('player-effects')).toBeNull();
    });

    it('reads the time Smart Speed saved and opens the speed sheet, where its switch is', async () => {
      Platform.OS = 'android'; // Smart Speed runs on Android only
      useSettings.setState({ smartSpeed: true });
      useTimeSavedStore.setState({ lifetime: 7860, books: {} });
      await mount(<PlayerActions wide upNext />);
      expect(screen.getByText('Saved 2h 11m')).toBeTruthy();
      await act(async () => {
        fireEvent.press(screen.getByLabelText('Smart speed and voice boost: Saved 2h 11m'));
      });
      expect(usePlayerSheets.getState().open).toBe('speed');
    });

    it('stays off the phone row, which is full', async () => {
      useSettings.setState({ voiceBoost: true });
      await mount(<PlayerActions wide={false} upNext />);
      expect(screen.queryByTestId('player-effects')).toBeNull();
    });
  });
});
