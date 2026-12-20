import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { Dimensions, Platform, ScrollView, StyleSheet } from 'react-native';

import { ApiError } from '@/api/client';
import type { ReadingProgress } from '@/api/types';
import { backOrHome } from '@/lib/back-or-home';
import type { ShortcutKey } from '@/lib/keyboard';
import { readFontScale, scaleCapped } from '@/lib/text-scale';
import { mountWithPortal } from '@/testing/render-overlay';

import {
  type ReaderHostEvent,
  type ReaderHostHandle,
  type ReaderHostProps,
  ReaderStartError,
} from './reader-host-types';
import {
  adoptServerPlace,
  type ReadingRefused,
  type ReadingSaved,
  saveReaderPlace,
} from './reading-progress';

type Query = { data?: unknown; isError: boolean; error: unknown; refetch: jest.Mock };
let mockBook: Query;
let mockPlace: Query;
let mockEbooks: boolean | undefined = true;
/** The last `useReadingPlace` call: (libraryId, path, connectionId, enabled, hasLocalCopy). */
let mockPlaceArgs: unknown[] = [];
jest.mock('@/api/hooks', () => ({
  useBook: () => mockBook,
  useCapability: () => mockEbooks,
  useReadingPlace: (...args: unknown[]) => {
    mockPlaceArgs = args;
    return mockPlace;
  },
}));
// The book's download entry, and whether its EPUB is on the device (ebook-file's tests).
let mockDownload: { status: string; manifest: { ebookUri?: string } } | undefined;
jest.mock('@/downloads/store', () => ({
  useDownloadedEbook: () =>
    (mockDownload?.status === 'downloaded' && mockDownload.manifest.ebookUri) || undefined,
}));
// Read-along (its hooks' own tests): the book's map, and the narration of the player.
let mockMap: { sections: { href: string; spans: unknown[] }[] } | null = null;
jest.mock('./use-book-readalong', () => ({
  // As the hook does: nothing while the screen does not ask (`enabled`, its book not playing).
  useBookReadalong: (_ref: unknown, _book: unknown, _readable: boolean, enabled = true) => ({
    map: enabled ? mockMap : null,
    possible: mockMap !== null,
    pending: false,
  }),
}));
let mockNarrating = false;
let mockPlaying = true;
const mockToggle = jest.fn();
const mockSeek = jest.fn();
const mockPosition = jest.fn(() => ({ t: 12, rate: 1, playing: true }));
jest.mock('./narration', () => ({
  useNarration: () => ({
    narrating: mockNarrating,
    playing: mockPlaying,
    toggle: mockToggle,
    readalongPosition: mockPosition,
    onSeek: mockSeek,
  }),
}));
const mockHasLocalEbook = jest.fn(async (_ref: unknown) => true);
jest.mock('./ebook-file', () => ({ hasLocalEbook: (ref: unknown) => mockHasLocalEbook(ref) }));
jest.mock('@/api/provider', () => ({ useOptionalApi: () => ({}) }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/lib/back-or-home', () => ({ backOrHome: jest.fn() }));
// The status bar's props as the screen last set them.
let mockStatusBar: { hidden?: boolean } | null = null;
jest.mock('expo-status-bar', () => ({
  StatusBar: (props: { hidden?: boolean }) => {
    mockStatusBar = props;
    return null;
  },
}));
// Whether VoiceOver or TalkBack is on (screen-reader's own tests); the rest of the module
// is the real one (the toast starts its watch as it loads).
let mockScreenReader = false;
jest.mock('@/lib/screen-reader', () => ({
  ...jest.requireActual('@/lib/screen-reader'),
  useScreenReader: () => mockScreenReader,
}));
// Whether the reader is the screen on top (a page opened over it is not).
let mockFocused = true;
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useIsFocused: () => mockFocused,
}));
jest.mock('@/playback/progress-sync', () => ({ getDeviceId: () => Promise.resolve('dev') }));
// The connection while it needs signing in again (sign-in-again's own tests); the sign-in
// state itself is the real one.
let mockSignedOut: { id: string; name: string } | undefined;
jest.mock('@/components/layout/sign-in-again', () => ({
  ...jest.requireActual('@/components/layout/sign-in-again'),
  useSignedOutConnection: () => mockSignedOut,
}));

// The screen's keyboard shortcuts as it registers them (jest runs the native platform, where
// they never listen): what each matches, and what it does.
type Shortcut = { matches: (e: ShortcutKey, editable: boolean) => boolean; run: () => void };
const mockShortcuts: Shortcut[] = [];
jest.mock('@/lib/keyboard', () => ({
  useGlobalShortcut: (_enabled: boolean, matches: Shortcut['matches'], run: () => void) => {
    mockShortcuts.push({ matches, run });
  },
}));
/** The latest registered shortcut a key press matches, if any. */
const shortcutFor = (key: string, mods: Partial<ShortcutKey> = {}) =>
  mockShortcuts.findLast((s) =>
    s.matches({ key, metaKey: false, ctrlKey: false, altKey: false, ...mods }, false),
  );

// The host is the platform's part (its own tests): here it hands the screen the reader's
// messages and takes its page turns.
const mockHandle: ReaderHostHandle = {
  goto: jest.fn(),
  next: jest.fn(),
  prev: jest.fn(),
  follow: jest.fn(),
  syncPosition: jest.fn(),
};
let mockHost: ReaderHostProps | null = null;
jest.mock('./reader-host', () => ({
  ReaderHost: (props: ReaderHostProps) => {
    mockHost = props;
    jest
      .requireActual<typeof import('react')>('react')
      .useImperativeHandle(props.ref, () => mockHandle);
    return null;
  },
}));

let mockHeard: ((saved: ReadingSaved) => void) | null = null;
let mockRefused: ((refused: ReadingRefused) => void) | null = null;
jest.mock('./reading-progress', () => ({
  ...jest.requireActual('./reading-progress'),
  adoptServerPlace: jest.fn(() => Promise.resolve()),
  saveReaderPlace: jest.fn(() => new Promise(() => {})),
  flushReadingQueue: jest.fn(() => Promise.resolve()),
  onReadingSaved: (listener: (saved: ReadingSaved) => void) => {
    mockHeard = listener;
    return () => {
      mockHeard = null;
    };
  },
  onReadingRefused: (listener: (refused: ReadingRefused) => void) => {
    mockRefused = listener;
    return () => {
      mockRefused = null;
    };
  },
}));

/* eslint-disable import/first */
import { EbookStorageError, EbookTooLargeError } from './ebook-errors';
import { FOLLOW_PILL_ROOM } from './page-edge';
import { centreTapArrived, resetCentreTapForTests } from './reader-chrome';
import { focusHoldsBar, focusStaysIn, keyboardFocus, ReaderScreen } from './reader-screen';
import { loadAutoHide, loadReaderTheme, saveAutoHide, saveReaderTheme } from './reader-settings';
/* eslint-enable import/first */

const CFI_A = 'epubcfi(/6/4!/4/2/1:0)';
const CFI_B = 'epubcfi(/6/12!/4/2/1:0)';

const query = (data: unknown, error: unknown = null): Query => ({
  data,
  isError: error !== null,
  error,
  refetch: jest.fn(),
});

function row(p: Partial<ReadingProgress> = {}): ReadingProgress {
  return {
    library_id: 1,
    path: 'A/Book',
    cfi: CFI_B,
    progression: 0.6,
    version: 9,
    device_id: 'phone',
    device_name: 'Pixel 8',
    updated_at: '2026-10-01T10:00:00.000Z',
    ...p,
  };
}

function mount() {
  return mountWithPortal(<ReaderScreen connectionId="c1" libraryId={1} path="A/Book" />);
}

/** The reader says something to the screen. */
const say = (message: ReaderHostEvent) =>
  act(async () => {
    mockHost!.onMessage(message);
  });

/** The book shows, at `cfi`. */
async function opened(cfi = CFI_A, { rtl = false } = {}) {
  await waitFor(() => expect(mockHost).not.toBeNull());
  await say({ type: 'opened', title: 'Alice', toc: [], rtl });
  await say({ type: 'progress', cfi, fraction: 0.2, sectionLabel: '' });
}

/** The host made the reader document again (the app's WebView died, the web's frame
 * reloaded). */
const reopened = () =>
  act(async () => {
    mockHost!.onReopen!();
  });

/** The page edges on screen. */
const edges = () => screen.queryAllByLabelText(/^(Next|Previous) page$/);

/** A save of this book is answered with `kept` as the server's row; `seen`: this device
 * had seen it (its own save, or its own row at a version it acknowledged). */
const answered = (kept: ReadingProgress, seen = false) =>
  act(async () => {
    mockHeard!({
      connectionId: 'c1',
      libraryId: 1,
      path: 'A/Book',
      saved: { reading_progress: kept },
      seen,
    });
  });

describe('ReaderScreen', () => {
  beforeEach(() => {
    // The reader's taps reach this app (a page turn hides the bar), but for the test of the
    // fallback that waits for the first.
    centreTapArrived();
    mockHasLocalEbook.mockReset().mockResolvedValue(true);
    jest.clearAllMocks();
    mockHost = null;
    mockShortcuts.length = 0;
    mockBook = query({ title: 'Alice', ebook: { path: 'A/Book/alice.epub', size: 1 } });
    mockPlace = query({ place: null, fromServer: null, unseen: null });
    mockEbooks = true;
    mockDownload = undefined;
    mockSignedOut = undefined;
    mockMap = null;
    mockNarrating = false;
    mockPlaying = true;
    mockScreenReader = false;
    mockFocused = true;
    mockStatusBar = null;
  });

  describe('saving the place', () => {
    it('never saves where the book landed on opening, only where the reader moves (fe#172)', async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await unmount();
      expect(saveReaderPlace).not.toHaveBeenCalled();
    });

    it('saves the first move after the landing', async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      await unmount();
      expect(saveReaderPlace).toHaveBeenCalledWith({}, 'c1', 1, 'A/Book', {
        cfi: CFI_B,
        progression: 0.3,
      });
    });

    it("shows a relayout's page but saves nothing for it, keeping the place it held (fe#172)", async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      // A rotation lands on a page that starts a little earlier: shown, not saved.
      await say({ type: 'progress', cfi: CFI_A, fraction: 0.29, sectionLabel: '', relayout: true });
      // The page turn hid the top bar (fe#246): a centre tap shows it.
      await say({ type: 'centreTap' });
      expect(screen.getByText('29% through the book')).toBeTruthy();
      await unmount();
      expect(saveReaderPlace).toHaveBeenCalledTimes(1);
      expect(saveReaderPlace).toHaveBeenCalledWith({}, 'c1', 1, 'A/Book', {
        cfi: CFI_B,
        progression: 0.3,
      });
    });

    it('lands again without a save after Try again', async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await say({ type: 'error', code: 'section', message: 'x' });
      await fireEvent.press(screen.getByText('Try again'));
      await opened(CFI_B);
      await unmount();
      expect(saveReaderPlace).not.toHaveBeenCalled();
    });
  });

  // Phase 3d: the top bar and the frame say an ebook a Bridge wrote from the narration is one.
  describe('an ebook written from the narration', () => {
    it('leads the caption and names the frame with it', async () => {
      mockBook = query({
        title: 'Alice',
        ebook: { path: 'A/Book/.audiosilo/readalong.epub', size: 1, source: 'transcript' },
      });
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      expect(mockHost!.title).toBe('Alice, written from the narration');
      // Before the reader says where it is: the label alone.
      expect(screen.getByText('From the narration')).toBeTruthy();
      await opened(CFI_A);
      expect(screen.getByText('From the narration · 20% through the book')).toBeTruthy();
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.5, sectionLabel: 'Chapter II' });
      // The page turn hid the top bar (fe#246): a centre tap shows it.
      await say({ type: 'centreTap' });
      expect(screen.getByText('From the narration · Chapter II · 50%')).toBeTruthy();
    });

    it('says nothing of it for an ebook of its own', async () => {
      await mount();
      await opened(CFI_A);
      expect(mockHost!.title).toBe('Alice, the ebook');
      expect(screen.getByText('20% through the book')).toBeTruthy();
      expect(screen.queryByText(/From the narration/)).toBeNull();
    });
  });

  describe('a save the server refused (CONNECT-04)', () => {
    const refuse = (path = 'A/Book') =>
      act(async () => {
        mockRefused!({ connectionId: 'c1', libraryId: 1, path, status: 401 });
      });

    it("says the place wasn't saved, until a save of the book goes through", async () => {
      await mount();
      await opened();
      await refuse('B/Other');
      expect(screen.queryByTestId('reader-not-saved')).toBeNull();
      await refuse();
      expect(screen.getByText(/Your place wasn't saved to the server/)).toBeTruthy();
      await answered(row({ device_id: 'dev', cfi: CFI_A, progression: 0.2 }), true);
      expect(screen.queryByTestId('reader-not-saved')).toBeNull();
    });

    it('is put away with OK', async () => {
      await mount();
      await opened();
      await refuse();
      await fireEvent.press(screen.getByText('OK'));
      expect(screen.queryByTestId('reader-not-saved')).toBeNull();
    });

    it('offers Reconnect when the sign-in ended', async () => {
      mockSignedOut = { id: 'c1', name: 'Home Library' };
      await mount();
      await opened();
      await refuse();
      expect(screen.getByText('Sign in again to Home Library')).toBeTruthy();
      expect(screen.getByText('Reconnect')).toBeTruthy();
      expect(screen.queryByText('OK')).toBeNull();
    });

    it('stays put away after OK while later saves are refused, until one goes through', async () => {
      await mount();
      await opened();
      await refuse();
      await fireEvent.press(screen.getByText('OK'));
      await refuse();
      expect(screen.queryByTestId('reader-not-saved')).toBeNull();
      await answered(row({ device_id: 'dev', cfi: CFI_A, progression: 0.2 }), true);
      await refuse();
      expect(screen.getByTestId('reader-not-saved')).toBeTruthy();
    });

    it('shows the sign-in row after OK once the sign-in has ended', async () => {
      await mount();
      await opened();
      await refuse();
      await fireEvent.press(screen.getByText('OK'));
      mockSignedOut = { id: 'c1', name: 'Home Library' };
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      expect(screen.getByText('Reconnect')).toBeTruthy();
    });

    it('stacks with an offer that waits, never over it', async () => {
      await mount();
      await opened();
      await answered(row());
      await refuse();
      const notSaved = screen.getByTestId('reader-not-saved');
      const offer = screen.getByTestId('reader-jump-offer');
      expect(notSaved.parent).toBe(offer.parent);
      expect(String(offer.parent?.props.className)).toContain('absolute');
    });
  });

  describe('a sign-in that ended (CONNECT-04)', () => {
    it('shows the sign-in state with Reconnect, never Try again, when the place lookup got a 401', async () => {
      mockSignedOut = { id: 'c1', name: 'Home Library' };
      mockPlace = query(undefined, new ApiError(401, 'unauthorized'));
      await mount();
      expect(screen.getByText('Sign in again to Home Library')).toBeTruthy();
      expect(screen.getByText('Reconnect')).toBeTruthy();
      expect(screen.queryByText('Try again')).toBeNull();
    });

    it('shows it for a fetch that failed while the connection needs signing in again', async () => {
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      mockSignedOut = { id: 'c1', name: 'Home Library' };
      await act(async () => mockHost!.onLoadError(new TypeError('Failed to fetch')));
      expect(screen.getByText('Sign in again to Home Library')).toBeTruthy();
      expect(screen.queryByText('Try again')).toBeNull();
    });

    it('says so in its own words before the connection is flagged', async () => {
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      await act(async () => mockHost!.onLoadError(new ApiError(401, 'unauthorized')));
      expect(screen.getByText('Sign in again to read')).toBeTruthy();
      expect(screen.queryByText('Try again')).toBeNull();
    });
  });

  it('says a part of the book that did not load, with Try again (fe#164)', async () => {
    await mount();
    await opened();
    const first = mockHost;
    await say({ type: 'error', code: 'section', message: 'TypeError' });
    expect(screen.getByText("Couldn't load the ebook")).toBeTruthy();
    expect(screen.getByText(/A part of the book didn't load/)).toBeTruthy();
    await fireEvent.press(screen.getByText('Try again'));
    await waitFor(() => expect(mockHost).not.toBe(first));
  });

  it('narrows the page edges to the margin on a phone, clear of the text (PLAYER-06)', async () => {
    const width = jest.spyOn(Dimensions, 'get');
    try {
      width.mockReturnValue({ width: 390, height: 844, scale: 1, fontScale: 1 });
      const { unmount } = await mount();
      await opened();
      expect(screen.getByLabelText('Next page').props.className).toMatch(/\bw-6\b/);
      await unmount();
      width.mockReturnValue({ width: 1280, height: 800, scale: 1, fontScale: 1 });
      await mount();
      await opened();
      expect(screen.getByLabelText('Next page').props.className).toMatch(/\bw-11\b/);
    } finally {
      width.mockRestore();
    }
  });

  describe('the contents (PLAYER-05)', () => {
    const toc = [
      { label: 'Chapter I', href: 'c1.xhtml', depth: 0 },
      { label: 'Chapter II', href: 'c2.xhtml', depth: 0 },
      { label: 'Chapter III', href: 'c3.xhtml', depth: 0 },
    ];

    it('marks the current entry and opens scrolled to it', async () => {
      const scrollTo = jest.mocked(ScrollView.prototype.scrollTo);
      scrollTo.mockClear();
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      await say({ type: 'opened', title: 'Alice', toc, rtl: false });
      await say({ type: 'progress', cfi: CFI_A, fraction: 0.5, sectionLabel: 'Chapter II' });
      await fireEvent.press(screen.getByLabelText('Contents'));

      const current = screen.getByRole('button', { name: 'Chapter II' });
      expect(current).toHaveProp('aria-current', 'location');
      expect(screen.getByRole('button', { name: 'Chapter I' })).not.toHaveProp('aria-current');
      await fireEvent(current, 'layout', { nativeEvent: { layout: { y: 600 } } });
      expect(scrollTo).toHaveBeenCalledWith({ y: 504, animated: false });
      // Once per opening: a later layout leaves the reader's own scrolling alone.
      await fireEvent(current, 'layout', { nativeEvent: { layout: { y: 900 } } });
      expect(scrollTo).toHaveBeenCalledTimes(1);
    });

    it('draws only the rows near the current entry of a long contents (fe#165)', async () => {
      const long = Array.from({ length: 2000 }, (_, i) => ({
        label: `Entry ${i}`,
        href: `e${i}.xhtml`,
        depth: 0,
      }));
      const shown = () => screen.getAllByRole('button', { name: /^Entry / }).length;
      const scrollTo = jest.mocked(ScrollView.prototype.scrollTo);
      scrollTo.mockClear();
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      await say({ type: 'opened', title: 'Alice', toc: long, rtl: false });
      await say({ type: 'progress', cfi: CFI_A, fraction: 0.5, sectionLabel: 'Entry 1500' });
      await fireEvent.press(screen.getByLabelText('Contents'));

      expect(screen.getByRole('button', { name: 'Entry 1500' })).toHaveProp(
        'aria-current',
        'location',
      );
      expect(screen.getByRole('button', { name: 'Entry 1498' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Entry 0' })).toBeNull();
      expect(shown()).toBeLessThan(50);
      // Rows of one height: the list opens two rows above the current one, at their offset.
      const list = screen.getByTestId('reader-toc');
      const rowHeight = scaleCapped(44, readFontScale(), 3.2);
      const offset = 1498 * rowHeight;
      await fireEvent(list, 'layout', { nativeEvent: { layout: { width: 320, height: 600 } } });
      await fireEvent(list, 'contentSizeChange', 320, 2000 * rowHeight);
      expect(scrollTo).toHaveBeenCalledWith({ y: offset, animated: false });
      // And stays there once scrolled: a list opened with no known offsets went back to
      // the first entries at the first scroll.
      await fireEvent.scroll(list, {
        nativeEvent: {
          contentOffset: { x: 0, y: offset + 20 },
          contentSize: { width: 320, height: 2000 * rowHeight },
          layoutMeasurement: { width: 320, height: 600 },
        },
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 100));
      });
      expect(screen.getByRole('button', { name: 'Entry 1500' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Entry 0' })).toBeNull();
      expect(shown()).toBeLessThan(100);
    });

    it('opens a long contents at its top and scrolls down when the current entry is near its end', async () => {
      const long = Array.from({ length: 200 }, (_, i) => ({
        label: `Entry ${i}`,
        href: `e${i}.xhtml`,
        depth: 0,
      }));
      const scrollTo = jest.mocked(ScrollView.prototype.scrollTo);
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      await say({ type: 'opened', title: 'Alice', toc: long, rtl: false });
      await say({ type: 'progress', cfi: CFI_A, fraction: 0.99, sectionLabel: 'Entry 199' });
      await fireEvent.press(screen.getByLabelText('Contents'));

      // Opened at 197, the three rows below it fill no window: the list would draw from 197
      // and leave the rows above it blank. It opens at its top instead.
      const list = screen.getByTestId('reader-toc');
      expect(list).toHaveProp('initialScrollIndex', undefined);
      expect(screen.getByRole('button', { name: 'Entry 0' })).toBeTruthy();
      // Then, once laid out, as far toward the entry as the list scrolls.
      const rowHeight = scaleCapped(44, readFontScale(), 3.2);
      scrollTo.mockClear();
      await fireEvent(list, 'layout', { nativeEvent: { layout: { width: 320, height: 600 } } });
      expect(scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ y: 200 * rowHeight - 600, animated: false }),
      );
      // Once per opening: a later layout (a rotation) leaves the reader's scrolling alone.
      scrollTo.mockClear();
      await fireEvent(list, 'layout', { nativeEvent: { layout: { width: 600, height: 320 } } });
      expect(scrollTo).not.toHaveBeenCalled();
    });
  });

  it('draws the page black once Black is chosen, and keeps it on this device (fe#246)', async () => {
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    expect(mockHost!.theme).toEqual({
      scheme: 'light',
      background: '#ffffff',
      foreground: '#121c36',
    });
    await say({ type: 'opened', title: 'Alice', toc: [], rtl: false });
    await fireEvent.press(screen.getByLabelText('Reading settings'));
    await fireEvent.press(await screen.findByText('Black'));
    await waitFor(() =>
      expect(mockHost!.theme).toEqual({
        scheme: 'dark',
        background: '#000000',
        foreground: '#e7ebf4',
      }),
    );
    await expect(loadReaderTheme()).resolves.toBe('black');
    await saveReaderTheme('follow');
  });

  describe('immersive mode (fe#246)', () => {
    // Also under an open menu, which hides the page from a screen reader.
    const bar = () => screen.queryByLabelText('Close the reader', { includeHiddenElements: true });
    const turn = () => say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
    const statusBarHidden = () => mockStatusBar?.hidden;
    // Back on for the next test, whatever this one did (or where it stopped).
    afterEach(() => saveAutoHide(true));

    it('hides the top bar and the status bar at the first page turn, and a centre tap shows them', async () => {
      await mount();
      await opened();
      // The landing is no page turn.
      expect(bar()).toBeTruthy();
      expect(statusBarHidden()).toBe(false);
      await turn();
      expect(bar()).toBeNull();
      expect(statusBarHidden()).toBe(true);
      // The page edges keep turning pages with the bar away.
      await fireEvent.press(screen.getByLabelText('Next page'));
      expect(mockHandle.next).toHaveBeenCalled();
      await say({ type: 'centreTap' });
      expect(bar()).toBeTruthy();
      expect(statusBarHidden()).toBe(false);
      // A second tap puts it away again.
      await say({ type: 'centreTap' });
      expect(bar()).toBeNull();
    });

    it('moves the page down clear of the bar while it lies over it, never by a new layout (fe#601)', async () => {
      const { rerender } = await mount();
      await opened();
      const page = () => StyleSheet.flatten(screen.getByTestId('reader-page').props.style);
      const measured = (height: number) =>
        fireEvent(screen.getByTestId('reader-bar'), 'layout', {
          nativeEvent: { layout: { height } },
        });
      await measured(57);
      expect(page()).toEqual({ transform: [{ translateY: 25 }] });
      await turn();
      expect(page()).toEqual({ transform: [{ translateY: 0 }] });
      await say({ type: 'centreTap' });
      expect(page()).toEqual({ transform: [{ translateY: 25 }] });
      // Never between the two clicks that select a word: the first one shows the bar.
      expect(screen.getByTestId('reader-page').props.className).toMatch(/\bweb:delay-300\b/);
      // A screen reader on: the bar sits above the page, which stays where it is.
      mockScreenReader = true;
      await rerender(<ReaderScreen connectionId="c1" libraryId={1} path="A/Book" />);
      expect(page()).toEqual({});
    });

    it('in the app, shows the bar at each page turn until a centre tap has arrived', async () => {
      resetCentreTapForTests();
      await mount();
      await opened();
      await turn();
      expect(bar()).toBeTruthy();
      expect(statusBarHidden()).toBe(false);
      await say({ type: 'progress', cfi: CFI_A, fraction: 0.2, sectionLabel: '' });
      expect(bar()).toBeTruthy();
      // The first centre tap: taps reach the app, so the next turn hides the bar as usual.
      await say({ type: 'centreTap' });
      expect(bar()).toBeNull();
      await say({ type: 'centreTap' });
      expect(bar()).toBeTruthy();
      await turn();
      expect(bar()).toBeNull();
    });

    it('keeps the bar while the narration turns the page it follows', async () => {
      mockNarrating = true;
      mockMap = { sections: [{ href: 'c1.xhtml', spans: [] }] };
      await mount();
      await opened();
      await act(async () => {
        mockHost!.onFollowing!(true);
      });
      await turn();
      expect(bar()).toBeTruthy();
    });

    it('hides the bar when the reader turns the page away from the narration', async () => {
      mockNarrating = true;
      mockMap = { sections: [{ href: 'c1.xhtml', spans: [] }] };
      await mount();
      await opened();
      await act(async () => {
        mockHost!.onFollowing!(true);
      });
      // The reader document says the place first, then that it stopped following.
      await turn();
      expect(bar()).toBeTruthy();
      await act(async () => {
        mockHost!.onFollowing!(false);
      });
      expect(bar()).toBeNull();
    });

    it('keeps the bar while its menu is open', async () => {
      await mount();
      await opened();
      await fireEvent.press(screen.getByLabelText('Reading settings'));
      await screen.findByText('Hide while reading');
      await turn();
      expect(bar()).toBeTruthy();
    });

    it('keeps the bar with a screen reader on, the bar above the page', async () => {
      mockScreenReader = true;
      await mount();
      await opened();
      await turn();
      expect(bar()).toBeTruthy();
      expect(statusBarHidden()).toBe(false);
    });

    it('keeps the bar while no book shows (a failure said over it)', async () => {
      await mount();
      await opened();
      await say({ type: 'error', code: 'section', message: 'x' });
      await say({ type: 'centreTap' });
      expect(bar()).toBeTruthy();
    });

    it('turns auto-hide off from the reader menu and keeps it off on this device', async () => {
      await mount();
      await opened();
      await fireEvent.press(screen.getByLabelText('Reading settings'));
      const item = await screen.findByText('Hide while reading');
      await fireEvent.press(item);
      await waitFor(async () => expect(await loadAutoHide()).toBe(false));
      await turn();
      expect(bar()).toBeTruthy();
      expect(statusBarHidden()).toBe(false);
    });

    it('opens with the bar kept when auto-hide was turned off before', async () => {
      await saveAutoHide(false);
      await mount();
      await opened();
      await turn();
      expect(bar()).toBeTruthy();
    });

    it('shows the status bar while a page opened over the reader is on top', async () => {
      const { rerender } = await mount();
      await opened();
      await turn();
      expect(statusBarHidden()).toBe(true);
      // Reconnect's sign-in pushed over it: the reader stays mounted, its bar hidden.
      mockFocused = false;
      await rerender(<ReaderScreen connectionId="c1" libraryId={1} path="A/Book" />);
      expect(bar()).toBeNull();
      expect(statusBarHidden()).toBe(false);
    });
  });

  describe("the web's hidden top bar (fe#246)", () => {
    const turn = () => say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
    const topBar = () => screen.getByTestId('reader-top-bar');
    const slidAway = () => /(^|\s)-translate-y-full(\s|$)/.test(String(topBar().props.className));
    let prevOS: typeof Platform.OS;
    beforeEach(() => {
      prevOS = Platform.OS;
      Platform.OS = 'web';
    });
    afterEach(() => {
      Platform.OS = prevOS;
    });

    it('stays in the page while hidden, slid off the top, for a screen reader to reach', async () => {
      await mount();
      await opened();
      expect(slidAway()).toBe(false);
      await turn();
      expect(slidAway()).toBe(true);
      // Hidden from sight only: a virtual cursor still reaches Close and Contents.
      expect(screen.getByLabelText('Close the reader')).toBeTruthy();
      expect(screen.getByLabelText('Contents')).toBeTruthy();
      await say({ type: 'centreTap' });
      expect(slidAway()).toBe(false);
    });

    it("shows for the keyboard's focus arriving in it while hidden", async () => {
      await mount();
      await opened();
      await turn();
      expect(slidAway()).toBe(true);
      const target = {
        tagName: 'DIV',
        matches: (selector: string) => selector === ':focus-visible',
      };
      await fireEvent(topBar(), 'focus', { nativeEvent: { target } });
      expect(slidAway()).toBe(false);
    });

    it('comes before the book, so Close is the first Tab stop and Shift+Tab from the book meets it', async () => {
      await mount();
      await opened();
      const tree = JSON.stringify(screen.toJSON());
      expect(tree.indexOf('"reader-top-bar"')).toBeGreaterThan(-1);
      expect(tree.indexOf('"reader-top-bar"')).toBeLessThan(tree.indexOf('"reader-page"'));
    });
  });

  describe("the web's keyboard focus on the screen's controls (fe#246)", () => {
    const element = (tagName: string, focusVisible: boolean) => ({
      tagName,
      matches: (selector: string) => selector === ':focus-visible' && focusVisible,
    });

    it("holds the bar for a keyboard's focus on the screen's controls, not a click's or the book's", () => {
      expect(keyboardFocus({ target: element('DIV', true) })).toBe(true);
      expect(keyboardFocus({ target: element('DIV', false) })).toBe(false);
      // The book's frame: focus in the book is the reader's, reading.
      expect(keyboardFocus({ target: element('IFRAME', true) })).toBe(false);
      expect(keyboardFocus({})).toBe(false);
    });

    it("holds the bar for any focus that came into it hidden, not a click's on it shown", () => {
      const button = element('DIV', false);
      const bar = { contains: (node: unknown) => node === button };
      // A screen reader's focus, with no focus ring, in the hidden bar.
      expect(focusHoldsBar({ target: button }, bar, true, false)).toBe(true);
      // Kept as it moves within the bar once shown.
      expect(focusHoldsBar({ target: button }, bar, false, true)).toBe(true);
      // A click on the bar showing: its wait runs.
      expect(focusHoldsBar({ target: button }, bar, false, false)).toBe(false);
      // Outside the bar, only the keyboard's holds.
      expect(focusHoldsBar({ target: element('DIV', false) }, bar, true, true)).toBe(false);
      expect(focusHoldsBar({ target: element('DIV', true) }, null, false, false)).toBe(true);
    });

    it('lets the focus move between the controls, and leave into the book', () => {
      const edge = element('DIV', true);
      const frame = element('IFRAME', true);
      const screenRoot = { contains: (node: unknown) => node === edge || node === frame };
      const blur = (relatedTarget: unknown) =>
        focusStaysIn({ currentTarget: screenRoot, nativeEvent: { relatedTarget } });
      expect(blur(edge)).toBe(true);
      expect(blur(frame)).toBe(false);
      expect(blur(null)).toBe(false);
      expect(blur(element('DIV', true))).toBe(false);
    });
  });

  it('reads a download holding the EPUB offline, the capability unknown', async () => {
    mockEbooks = undefined;
    mockDownload = { status: 'downloaded', manifest: { ebookUri: 'file:///d/book.epub' } };
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    expect(mockPlaceArgs[3]).toBe(true);
    // The offline lookup asks whether the EPUB is here: the download's copy, or the cache
    // file at the ebook's size.
    const hasLocalCopy = mockPlaceArgs[4] as () => Promise<boolean>;
    await expect(hasLocalCopy()).resolves.toBe(true);
    expect(mockHasLocalEbook).toHaveBeenCalledWith({
      connectionId: 'c1',
      libraryId: 1,
      path: 'A/Book',
      size: 1,
      saved: 'file:///d/book.epub',
    });
  });

  it("never counts the cache file this screen's own host fetched as a held EPUB (fe#164, fe#193)", async () => {
    // No download: the host fetches the EPUB into the app's cache while the place is still
    // looked up, and says so as the fetch starts.
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    await act(async () => mockHost!.onFetch!());
    mockHasLocalEbook.mockResolvedValue(true);
    const hasLocalCopy = mockPlaceArgs[4] as () => Promise<boolean>;
    await expect(hasLocalCopy()).resolves.toBe(false);
  });

  it('counts a cache file the host did not fetch, as it is when asked (fe#193)', async () => {
    mockHasLocalEbook.mockResolvedValue(true);
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    const hasLocalCopy = mockPlaceArgs[4] as () => Promise<boolean>;
    await expect(hasLocalCopy()).resolves.toBe(true);
    // Asked again, not a snapshot from the mount: a copy gone since is no copy.
    mockHasLocalEbook.mockResolvedValue(false);
    await expect(hasLocalCopy()).resolves.toBe(false);
  });

  it('waits, never looking up a place, with the capability unknown and no downloaded EPUB', async () => {
    mockEbooks = undefined;
    mockDownload = { status: 'downloaded', manifest: {} };
    await mount();
    expect(mockPlaceArgs[3]).toBe(false);
    expect(mockHost).toBeNull();
  });

  it('hands the host the book’s connection and its ebook’s size (the app’s cache rule)', async () => {
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    expect(mockHost).toMatchObject({
      connectionId: 'c1',
      libraryId: 1,
      path: 'A/Book',
      ebookSize: 1,
    });
  });

  it('offers another device’s further place, and Stay acknowledges it', async () => {
    await mount();
    await opened();
    await answered(row());
    expect(screen.getByText('On Pixel 8 you were at 60%. Jump there?')).toBeTruthy();
    expect(adoptServerPlace).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Stay'));
    expect(adoptServerPlace).toHaveBeenCalledWith('c1', 1, 'A/Book', row());
    expect(screen.queryByTestId('reader-jump-offer')).toBeNull();
  });

  // v2.8.0 B3b: a place KOReader pushed says it came from the e-reader.
  it("names an e-reader's place as the e-reader's, and Jump goes there", async () => {
    await mount();
    await opened();
    await answered(row({ source: 'koreader', device_name: 'Kobo Clara', progression: 0.62 }));
    expect(
      screen.getByText('On your e-reader (Kobo Clara) you were at 62%. Jump there?'),
    ).toBeTruthy();
    await fireEvent.press(screen.getByText('Jump'));
    expect(mockHandle.goto).toHaveBeenCalledWith({ cfi: CFI_B });
  });

  it('says "your e-reader" for an e-reader place with no name', async () => {
    await mount();
    await opened();
    await answered(row({ source: 'koreader', device_name: '' }));
    expect(screen.getByText('On your e-reader you were at 60%. Jump there?')).toBeTruthy();
  });

  // fe#321: the Stay waited for the next page turn to be saved, so the other device's place
  // stood meanwhile; and it is saved only once the acknowledgement has landed.
  it('Stay saves the page on screen at once, after the acknowledgement', async () => {
    let adopted = () => {};
    jest
      .mocked(adoptServerPlace)
      .mockImplementationOnce(() => new Promise<void>((resolve) => (adopted = resolve)));
    await mount();
    await opened();
    await answered(row());
    await fireEvent.press(screen.getByText('Stay'));
    expect(saveReaderPlace).not.toHaveBeenCalled();
    await act(async () => adopted());
    expect(saveReaderPlace).toHaveBeenCalledWith({}, 'c1', 1, 'A/Book', {
      cfi: CFI_A,
      progression: expect.any(Number),
    });
  });

  it('keeps a Stay offer dismissed when an earlier save answers during acknowledgement', async () => {
    let adopted = () => {};
    jest
      .mocked(adoptServerPlace)
      .mockImplementationOnce(() => new Promise<void>((resolve) => (adopted = resolve)));
    await mount();
    await opened();
    await answered(row({ version: 9 }));
    await fireEvent.press(screen.getByText('Stay'));
    await answered(row({ version: 9 }));
    expect(screen.queryByText('Stay')).toBeNull();
    await answered(row({ version: 8 }));
    expect(screen.queryByText('Stay')).toBeNull();
    await act(async () => adopted());
    await answered(row({ version: 10, progression: 0.7 }));
    expect(screen.getByText('On Pixel 8 you were at 70%. Jump there?')).toBeTruthy();
  });

  // fe#172: the page it landed on starts before the place it opened at (here 0.25 into the
  // book, on the page from 0.2); a Stay before any move saves that place, not the page start.
  it('Stay before any move saves the place it opened at, not the page it landed on', async () => {
    const opening = 'epubcfi(/6/4!/4/2/7:120)';
    mockPlace = query({
      place: { cfi: opening, progression: 0.25, device_id: 'dev', updated_at: '2026-10-01' },
      fromServer: null,
    });
    await mount();
    await opened(CFI_A);
    await answered(row());
    await fireEvent.press(screen.getByText('Stay'));
    await waitFor(() =>
      expect(saveReaderPlace).toHaveBeenCalledWith({}, 'c1', 1, 'A/Book', {
        cfi: opening,
        progression: 0.25,
      }),
    );
  });

  it('jumps there, and acknowledges it', async () => {
    await mount();
    await opened();
    await answered(row());
    await fireEvent.press(screen.getByText('Jump'));
    expect(mockHandle.goto).toHaveBeenCalledWith({ cfi: CFI_B });
    expect(adoptServerPlace).toHaveBeenCalledWith('c1', 1, 'A/Book', row());
  });

  // fe#173: an offline session replayed from Home, answered with the tablet's place while no
  // reader was open. Opening at the newer local place offers Jump at once, not after the
  // first page turn's save is answered.
  it('offers a row this device has not seen as it opens at a local place, with no save', async () => {
    mockPlace = query({
      place: { cfi: CFI_A, progression: 0.2, device_id: 'dev', updated_at: '2026-10-02' },
      fromServer: null,
      unseen: row(),
    });
    await mount();
    await opened(CFI_A);
    expect(screen.getByText('On Pixel 8 you were at 60%. Jump there?')).toBeTruthy();
    expect(saveReaderPlace).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Jump'));
    expect(mockHandle.goto).toHaveBeenCalledWith({ cfi: CFI_B });
    expect(adoptServerPlace).toHaveBeenCalledWith('c1', 1, 'A/Book', row());
  });

  it('never lets the open’s unseen row replace a newer answer heard while it was looked up', async () => {
    mockPlace = query(undefined);
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    // A close-save still on its way as the book reopened: its answer, this device's own row.
    await answered(row({ cfi: CFI_A, progression: 0.2, device_id: 'dev', version: 10 }), true);
    mockPlace = query({
      place: { cfi: CFI_A, progression: 0.2, device_id: 'dev', updated_at: '2026-10-02' },
      fromServer: null,
      unseen: row(),
    });
    await opened(CFI_A);
    expect(screen.queryByTestId('reader-jump-offer')).toBeNull();
  });

  it('judges an answer heard before the first page against that page', async () => {
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    await answered(row());
    expect(screen.queryByTestId('reader-jump-offer')).toBeNull();
    await opened(CFI_A);
    expect(screen.getByTestId('reader-jump-offer')).toBeTruthy();
  });

  it('offers nothing when the book opens where an answer heard first kept it', async () => {
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    await answered(row());
    await opened(CFI_B);
    expect(screen.queryByTestId('reader-jump-offer')).toBeNull();
    expect(adoptServerPlace).toHaveBeenCalledWith('c1', 1, 'A/Book', row());
  });

  it('acknowledges another device’s place the reader is already at, offering nothing', async () => {
    await mount();
    await opened(CFI_B);
    await answered(row());
    expect(screen.queryByTestId('reader-jump-offer')).toBeNull();
    expect(adoptServerPlace).toHaveBeenCalledWith('c1', 1, 'A/Book', row());
  });

  it('offers nothing for a place this device had seen (its own save)', async () => {
    await mount();
    await opened();
    await answered(row({ device_id: 'dev' }), true);
    expect(screen.queryByTestId('reader-jump-offer')).toBeNull();
    expect(adoptServerPlace).not.toHaveBeenCalled();
  });

  it('says so when where the book opens could not be found out, and looks again', async () => {
    mockPlace = query(undefined, new TypeError('offline'));
    await mount();
    expect(await screen.findByText("Couldn't load the ebook")).toBeTruthy();
    expect(mockHost).toBeNull();
    await fireEvent.press(screen.getByText('Try again'));
    expect(mockPlace.refetch).toHaveBeenCalled();
  });

  it('says the book is gone when the server has no ebook for it', async () => {
    mockBook = query(undefined, new ApiError(404, 'not found'));
    await mount();
    expect(await screen.findByText("This ebook isn't in the library")).toBeTruthy();
  });

  it('says the reader did not start, with Try again', async () => {
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    await act(async () => mockHost!.onLoadError(new ReaderStartError()));
    expect(screen.getByText("The reader didn't start")).toBeTruthy();
    // The app's reader is a WebView that stopped: no browser or proxy to blame.
    expect(screen.getByText(/^The ebook reader stopped\./)).toBeTruthy();
    expect(screen.getByText('Try again')).toBeTruthy();
  });

  it('names the browser when the web reader did not start', async () => {
    const prevOS = Platform.OS;
    try {
      Platform.OS = 'web';
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      await act(async () => mockHost!.onLoadError(new ReaderStartError()));
      expect(screen.getByText(/^The ebook reader didn't run in this browser\./)).toBeTruthy();
      expect(screen.queryByText(/^The ebook reader stopped\./)).toBeNull();
    } finally {
      Platform.OS = prevOS;
    }
  });

  it('says a book that never opened cannot be opened, with no Try again', async () => {
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    await say({ type: 'error', code: 'unreadable', message: 'not a zip' });
    expect(screen.getByText("This ebook can't be opened")).toBeTruthy();
    expect(screen.queryByText('Try again')).toBeNull();
  });

  describe('an EPUB the device could not take (fe#172)', () => {
    it('says a book too large for the reader, with no Try again', async () => {
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      await act(async () => mockHost!.onLoadError(new EbookTooLargeError(600 * 1024 * 1024)));
      expect(screen.getByText('This ebook is too large')).toBeTruthy();
      expect(screen.getByText(/up to 512 MB/)).toBeTruthy();
      expect(screen.queryByText("Couldn't load the ebook")).toBeNull();
      expect(screen.queryByText('Try again')).toBeNull();
    });

    it('says so when the reader could not take the transfer', async () => {
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      await say({ type: 'error', code: 'tooLarge', message: 'RangeError' });
      expect(screen.getByText('This ebook is too large')).toBeTruthy();
    });

    it('says a full disk, never the fetch notice, with Try again', async () => {
      await mount();
      await waitFor(() => expect(mockHost).not.toBeNull());
      const first = mockHost;
      await act(async () => mockHost!.onLoadError(new EbookStorageError('no space')));
      expect(screen.getByText('Not enough space for the ebook')).toBeTruthy();
      expect(screen.queryByText("Couldn't load the ebook")).toBeNull();
      await fireEvent.press(screen.getByText('Try again'));
      await waitFor(() => expect(mockHost).not.toBe(first));
    });
  });

  it('hides the page edges, the toolbar and the offer while the reader is made again', async () => {
    await mount();
    await opened();
    await answered(row());
    expect(edges()).toHaveLength(2);
    expect(screen.getByLabelText('Contents')).toBeTruthy();
    expect(screen.getByTestId('reader-jump-offer')).toBeTruthy();
    await reopened();
    expect(edges()).toHaveLength(0);
    expect(screen.queryByLabelText('Contents')).toBeNull();
    expect(screen.queryByTestId('reader-jump-offer')).toBeNull();
    // Its next `opened`: the book shows again, and the offer with it.
    await say({ type: 'opened', title: 'Alice', toc: [], rtl: false });
    expect(edges()).toHaveLength(2);
    expect(screen.getByTestId('reader-jump-offer')).toBeTruthy();
  });

  it('says a reopen that fails as a reader that stopped, with Try again', async () => {
    await mount();
    await opened();
    await reopened();
    // The memory pressure that took the last WebView fails the new one's open.
    await say({ type: 'error', code: 'unreadable', message: 'RangeError: allocation failed' });
    expect(screen.getByText("The reader didn't start")).toBeTruthy();
    expect(screen.queryByText("This ebook can't be opened")).toBeNull();
    expect(screen.getByText('Try again')).toBeTruthy();
  });

  it('shows no page edges after Try again until the book shows again', async () => {
    await mount();
    await opened();
    // The app's host gave up while the book showed (its last WebView died after `opened`).
    await act(async () => mockHost!.onLoadError(new ReaderStartError()));
    await fireEvent.press(screen.getByText('Try again'));
    // A new host, and nothing over it until its book shows.
    expect(screen.queryByText("The reader didn't start")).toBeNull();
    expect(edges()).toHaveLength(0);
    await say({ type: 'opened', title: 'Alice', toc: [], rtl: false });
    expect(edges()).toHaveLength(2);
  });

  it('opens again where the reader was on Try again, not where the screen first opened', async () => {
    mockPlace = query({
      place: { cfi: CFI_A, progression: 0.2, device_id: 'dev', updated_at: '2026-10-01' },
      fromServer: null,
    });
    await mount();
    await waitFor(() => expect(mockHost?.at).toEqual({ cfi: CFI_A, fraction: 0.2 }));
    await opened(CFI_A);
    await say({ type: 'progress', cfi: CFI_B, fraction: 0.6, sectionLabel: 'II' });
    await act(async () => mockHost!.onLoadError(new ReaderStartError()));
    await fireEvent.press(screen.getByText('Try again'));
    // The new host (the next attempt) opens at the last page shown.
    await waitFor(() => expect(mockHost?.at).toEqual({ cfi: CFI_B, fraction: 0.6 }));
  });

  it('opens again at the place it held on Try again, not where a relayout showed (fe#172)', async () => {
    await mount();
    await opened(CFI_A);
    await say({ type: 'progress', cfi: CFI_B, fraction: 0.6, sectionLabel: 'II' });
    await say({ type: 'progress', cfi: CFI_A, fraction: 0.59, sectionLabel: 'II', relayout: true });
    await act(async () => mockHost!.onLoadError(new ReaderStartError()));
    await fireEvent.press(screen.getByText('Try again'));
    await waitFor(() => expect(mockHost?.at).toEqual({ cfi: CFI_B, fraction: 0.6 }));
  });

  it('turns a right-to-left book forward from the left edge', async () => {
    await mount();
    await opened(CFI_A, { rtl: true });
    // The edges in order: left, then right.
    const [left, right] = screen.getAllByLabelText(/^(Next|Previous) page$/);
    expect([left.props.accessibilityLabel, right.props.accessibilityLabel]).toEqual([
      'Next page',
      'Previous page',
    ]);
    await fireEvent.press(left);
    expect(mockHandle.next).toHaveBeenCalled();
    expect(mockHandle.prev).not.toHaveBeenCalled();
    jest.clearAllMocks();
    shortcutFor('ArrowLeft')!.run();
    expect(mockHandle.next).toHaveBeenCalled();
    expect(mockHandle.prev).not.toHaveBeenCalled();
  });

  it('leaves an arrow with Cmd, Ctrl or Alt to the browser (Back)', async () => {
    await mount();
    await opened();
    expect(shortcutFor('ArrowLeft')).toBeDefined();
    for (const mod of ['metaKey', 'ctrlKey', 'altKey'] as const) {
      expect(shortcutFor('ArrowLeft', { [mod]: true })).toBeUndefined();
      expect(shortcutFor('ArrowRight', { [mod]: true })).toBeUndefined();
    }
  });

  it('closes on Escape pressed in the book', async () => {
    await mount();
    await opened();
    await say({ type: 'escape' });
    expect(backOrHome).toHaveBeenCalled();
  });

  it('starts on the book while where it opens is still looked up, and hands it over once known (fe#164)', async () => {
    mockPlace = query(undefined);
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    expect(mockHost!.placeKnown).toBe(false);
  });

  it('hands the book over at once when where it opens is known', async () => {
    await mount();
    await waitFor(() => expect(mockHost).not.toBeNull());
    expect(mockHost!.placeKnown).toBe(true);
  });

  describe('Follow narration (Bridge Phase 3c)', () => {
    const MAP = { sections: [{ href: 'c1.xhtml', spans: [{ cfi: CFI_A, start: 0, end: 5 }] }] };
    const mapOk = () =>
      act(async () => {
        mockHost!.onReadalongState!({ state: 'ok', unresolved: 0 });
      });
    const follows = (value: boolean) =>
      act(async () => {
        mockHost!.onFollowing!(value);
      });

    beforeEach(() => {
      mockMap = MAP;
      mockNarrating = true;
    });

    it('sends no map, and offers nothing, while another book plays', async () => {
      mockNarrating = false;
      await mount();
      await opened();
      expect(mockHost!.readalongMap).toBeNull();
      // Its map could still come: the host identifies the EPUB as it opens.
      expect(mockHost!.readalongPossible).toBe(true);
      expect(screen.queryByTestId('readalong-follow')).toBeNull();
      expect(screen.queryByLabelText('Pause')).toBeNull();
      expect(screen.queryByLabelText('Play')).toBeNull();
    });

    it('pauses and resumes this book through the shared player without saving a following place', async () => {
      const view = await mount();
      await opened(CFI_A);
      await mapOk();
      await follows(true);
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      await fireEvent.press(screen.getByLabelText('Pause'));
      expect(mockToggle).toHaveBeenCalledTimes(1);
      mockPlaying = false;
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      await fireEvent.press(screen.getByLabelText('Play'));
      expect(mockToggle).toHaveBeenCalledTimes(2);
      await view.unmount();
      expect(saveReaderPlace).not.toHaveBeenCalled();
    });

    it('tells the host of a book with no map at all, so it opens unhashed (fe#234)', async () => {
      mockMap = null;
      await mount();
      await opened();
      expect(mockHost!.readalongPossible).toBe(false);
    });

    it('hands the host the map, the narration and the seek while this book plays', async () => {
      await mount();
      await opened();
      expect(mockHost!.readalongMap).toBe(MAP);
      expect(mockHost!.readalongPosition).toBe(mockPosition);
      expect(mockHost!.onSeek).toBe(mockSeek);
      // The full-screen reader waits for the listener: it never follows by itself.
      expect(mockHost!.followNarration).toBeUndefined();
    });

    it('ends the page above the follow pill while it shows (fe#192)', async () => {
      await mount();
      await opened();
      const room = () =>
        StyleSheet.flatten(screen.getByTestId('reader-page').props.style).paddingBottom;
      expect(room()).toBeUndefined();
      await mapOk();
      expect(room()).toBe(FOLLOW_PILL_ROOM);
      await follows(true);
      expect(room()).toBeUndefined();
    });

    it('offers Follow narration once the reader takes the map, and follows on a press', async () => {
      await mount();
      await opened();
      expect(screen.queryByTestId('readalong-follow')).toBeNull();
      await mapOk();
      await fireEvent.press(screen.getByText('Follow narration'));
      expect(mockHandle.follow).toHaveBeenCalled();
      await follows(true);
      expect(screen.queryByTestId('readalong-follow')).toBeNull();
    });

    it('offers Back to narration once the listener turned away', async () => {
      await mount();
      await opened();
      await mapOk();
      await follows(true);
      await follows(false);
      await fireEvent.press(screen.getByText('Back to narration'));
      expect(mockHandle.follow).toHaveBeenCalled();
    });

    it('saves no place while it follows the narration', async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await mapOk();
      await follows(true);
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      await unmount();
      expect(saveReaderPlace).not.toHaveBeenCalled();
    });

    it('saves where the listener is once they turn away, and every move after', async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await mapOk();
      await follows(true);
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      await follows(false);
      await unmount();
      expect(saveReaderPlace).toHaveBeenCalledTimes(1);
      expect(saveReaderPlace).toHaveBeenCalledWith({}, 'c1', 1, 'A/Book', {
        cfi: CFI_B,
        progression: 0.3,
      });
    });

    it('saves again, and offers Follow narration, after Try again of a reader that followed', async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await mapOk();
      await follows(true);
      await say({ type: 'error', code: 'section', message: 'x' });
      await fireEvent.press(screen.getByText('Try again'));
      // The new reader document has never followed, so it says nothing of following.
      await opened(CFI_A);
      await mapOk();
      expect(screen.getByText('Follow narration')).toBeTruthy();
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      await unmount();
      expect(saveReaderPlace).toHaveBeenCalledTimes(1);
    });

    it('saves again once the map is gone, though no reader said it stopped following', async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await mapOk();
      await follows(true);
      // Another book plays: the map goes, with no reader document there to say so.
      mockNarrating = false;
      await say({ type: 'loading', value: false });
      expect(mockHost!.readalongMap).toBeNull();
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      await unmount();
      expect(saveReaderPlace).toHaveBeenCalledTimes(1);
    });

    it('drops a save waiting to go when it starts following', async () => {
      const { unmount } = await mount();
      await opened(CFI_A);
      await mapOk();
      await say({ type: 'progress', cfi: CFI_B, fraction: 0.3, sectionLabel: '' });
      await follows(true);
      await unmount();
      expect(saveReaderPlace).not.toHaveBeenCalled();
    });
  });
});
