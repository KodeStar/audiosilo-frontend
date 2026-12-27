import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import type { BookMetaRecap, Progress } from '@/api/types';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (h: unknown) => mockPush(h) } }));
let mockLayout = 'phone';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));
jest.mock('@/api/provider', () => ({
  ConnectionScope: ({ children }: { children: unknown }) => children,
}));
jest.mock('@/playback/store', () => ({
  usePlayer: (sel: (s: object) => unknown) => sel({ nowPlaying: null }),
}));
const mockCoverVersions: (string | undefined)[] = [];
jest.mock('@/components/library/book-cover', () => ({
  BookCover: ({ coverVersion }: { coverVersion?: string }) => {
    mockCoverVersions.push(coverVersion);
    return null;
  },
}));
// book-meta (the generated mark) pulls in CoverFrame, whose shadow hook reads the theme.
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
const mockClient = { name: 'the book’s own client' };
jest.mock('@/api/connection-clients', () => ({
  resolveClient: (id: string) => (id === 'c' ? mockClient : null),
}));
const mockRecover = jest.fn(async () => {});
jest.mock('@/playback/listening-outbox', () => ({ recoverOpenSpan: () => mockRecover() }));
const mockLookup = jest.fn();
jest.mock('@/playback/progress-sync', () => ({
  loadInitialProgress: (...a: unknown[]) => mockLookup(...a),
}));
const mockToast = jest.fn();
jest.mock('@/components/player/play-failed', () => ({
  playFailedToast: (...a: unknown[]) => mockToast(...a),
}));
const mockStart = jest.fn();
jest.mock('@/components/player/start-book', () => ({
  startBookInPlace: (...a: unknown[]) => mockStart(...a),
}));

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
// Ten chapters of 360 s; Home's row has the listener in chapter 10, past "up to 8".
const mockStarts = Array.from({ length: 10 }, (_, i) => i * 360);
const mockRecaps: BookMetaRecap[] = [
  { through: { chapter: 8 }, scope: 'book', text: 'Up to 8: the shroud is stolen.' },
];
let mockGenerated: { recaps?: boolean } | undefined;
jest.mock('@/components/library/use-book-community', () => ({
  useBookCommunity: () => ({
    metadata: true,
    book: { title: 'Mistborn', author: 'Brandon Sanderson' },
    enabled: true,
    chapterData: {
      chapters: mockStarts.map((s, i) => ({ title: `Part ${i + 1}`, book_offset: s })),
      files: [],
    },
    chapterStarts: mockStarts,
    work: { recaps: mockRecaps, generated: mockGenerated },
    loading: false,
  }),
}));

/* eslint-disable import/first */
import { overtaken, playPressed, startPressed } from '@/playback/latest-press';
import { SPAN_RECOVERY_WAIT_MS } from '@/playback/span-recovery';
import { colors } from '@/theme/tokens';

import { PreviouslyOnCard, resumeWithOverlap } from './previously-on';
/* eslint-enable import/first */

const at = { connectionId: 'c', libraryId: 1, path: 'Sanderson/Mistborn' };
/** Home's copy of the server's row: 14 days old. */
const saved = {
  connectionId: 'c',
  connectionName: 'Home',
  library_id: 1,
  path: at.path,
  position: 3570,
  duration: 3600,
  finished: false,
  playback_speed: 1.25,
  version: 0,
  device_id: 'other-device',
  updated_at: ago(14),
};
/** A place the resume lookup found (the server, the local mirror or the offline queue). */
const found = (over: Partial<Progress>) => ({
  kind: 'progress',
  progress: { ...saved, device_id: 'this-device', ...over },
});

beforeEach(() => {
  mockLayout = 'phone';
  mockCoverVersions.length = 0;
  mockGenerated = undefined;
  mockLookup.mockReset();
  mockStart.mockReset().mockResolvedValue(true);
  mockPush.mockReset();
});

describe('resumeWithOverlap', () => {
  it('starts 30 s before a newer place this device holds, at its speed', async () => {
    // Launch recovery brings the mirror up to this device's newer offline place.
    mockRecover.mockImplementationOnce(async () => {
      await Promise.resolve();
      mockLookup.mockResolvedValue(
        found({ position: 5000, playback_speed: 1.5, updated_at: ago(13) }),
      );
    });
    await expect(resumeWithOverlap(at, saved)).resolves.toBe(true);
    expect(mockLookup).toHaveBeenCalledWith(mockClient, 'c', 1, at.path);
    expect(mockStart).toHaveBeenCalledWith(
      at,
      { position: 4970, speed: 1.5 },
      { press: expect.any(Number) },
    );
  });

  it('starts from the row Home has when the lookup fails, finds nothing or finds it finished', async () => {
    for (const lookup of [
      { kind: 'failed' },
      { kind: 'empty' },
      found({ position: 3600, finished: true, updated_at: ago(1) }),
    ]) {
      mockStart.mockClear();
      mockLookup.mockResolvedValue(lookup);
      await resumeWithOverlap(at, saved);
      expect(mockStart).toHaveBeenCalledWith(
        at,
        { position: 3540, speed: 1.25 },
        { press: expect.any(Number) },
      );
    }
  });

  it('waits for a recovery that never ends for a while only', async () => {
    jest.useFakeTimers();
    try {
      mockRecover.mockImplementationOnce(() => new Promise<void>(() => {}));
      mockLookup.mockResolvedValue({ kind: 'empty' });
      const resuming = resumeWithOverlap(at, saved);
      await jest.advanceTimersByTimeAsync(SPAN_RECOVERY_WAIT_MS);
      await expect(resuming).resolves.toBe(true);
      expect(mockStart).toHaveBeenCalledWith(
        at,
        { position: 3540, speed: 1.25 },
        { press: expect.any(Number) },
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the row Home has over an older local record (the server unreachable)', async () => {
    mockLookup.mockResolvedValue(found({ position: 1000, updated_at: ago(30) }));
    await resumeWithOverlap(at, saved);
    expect(mockStart).toHaveBeenCalledWith(
      at,
      { position: 3540, speed: 1.25 },
      { press: expect.any(Number) },
    );
  });
});

describe('PreviouslyOnCard', () => {
  // The card shows Home's row (chapter 10); Resume must still start from the newer place.
  it('resumes from the newest place, then opens the player over the book page on a phone', async () => {
    mockLookup.mockResolvedValue(
      found({ position: 5000, playback_speed: 1.5, updated_at: ago(13) }),
    );
    await render(<PreviouslyOnCard at={at} saved={saved} />);
    expect(screen.getByText('You left Mistborn in Part 10.')).toBeTruthy();
    await fireEvent.press(screen.getByText('Resume, with 30 seconds of overlap'));
    await waitFor(() =>
      expect(mockPush.mock.calls.map((c) => c[0].pathname)).toEqual([
        '/book/[libraryId]',
        '/player',
      ]),
    );
    expect(mockStart).toHaveBeenCalledWith(
      at,
      { position: 4970, speed: 1.5 },
      { press: expect.any(Number) },
    );
  });

  // fe#716, fe#659: the listener presses something else while the resume reads its place: no
  // player opens, no error.
  it.each([
    ['the loaded book was played', playPressed],
    ['another book was started', startPressed],
  ])('opens and says nothing when %s meanwhile', async (what, press) => {
    let finish!: (v: unknown) => void;
    mockLookup.mockReturnValue(new Promise((r) => (finish = r)));
    mockStart.mockResolvedValue(false);
    const other = { ...at, path: `Sanderson/Overtaken/${what}` };
    await render(<PreviouslyOnCard at={other} saved={{ ...saved, path: other.path }} />);
    mockPush.mockClear();
    await fireEvent.press(screen.getByText('Resume, with 30 seconds of overlap'));
    press();
    await act(async () => finish({ kind: 'empty' }));
    expect(overtaken((mockStart.mock.calls[0][2] as { press: number }).press)).toBe(true);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockToast).not.toHaveBeenCalled();
    // The book never started: its recap and Resume stay.
    expect(screen.getByText('Resume, with 30 seconds of overlap')).toBeTruthy();
  });

  it('leaves Home once the book started', async () => {
    mockLookup.mockResolvedValue({ kind: 'empty' });
    mockStart.mockResolvedValue(true);
    const other = { ...at, path: 'Sanderson/Started' };
    await render(<PreviouslyOnCard at={other} saved={{ ...saved, path: other.path }} />);
    await fireEvent.press(screen.getByText('Resume, with 30 seconds of overlap'));
    await waitFor(() => expect(screen.queryByTestId('previously-on')).toBeNull());
  });

  // The card is always dark (a scoped theme), but the Resume spinner took the app theme's
  // colour: in light mode a near-white spinner on the dark scope's near-white button.
  it("spins in the card's dark ink while resuming, whatever the app theme", async () => {
    let finish!: (v: unknown) => void;
    mockLookup.mockReturnValue(new Promise((r) => (finish = r)));
    // Another book: the test above resumed (and so dismissed) Mistborn's card.
    const other = { ...at, path: 'Sanderson/Elantris' };
    await render(<PreviouslyOnCard at={other} saved={{ ...saved, path: other.path }} />);
    await fireEvent.press(screen.getByText('Resume, with 30 seconds of overlap'));
    type Node = { type: string; props: { color?: string }; children?: (Node | string)[] | null };
    const find = (n: Node | string | null): Node | null => {
      if (!n || typeof n === 'string') return null;
      if (n.type === 'ActivityIndicator') return n;
      for (const c of n.children ?? []) {
        const hit = find(c);
        if (hit) return hit;
      }
      return null;
    };
    const tree = screen.toJSON() as Node | Node[] | null;
    const spinner = (Array.isArray(tree) ? tree : [tree]).map(find).find(Boolean);
    expect(spinner?.props.color).toBe(colors.dark.primaryForeground);
    expect(colors.dark.primaryForeground).not.toBe(colors.light.primaryForeground);
    await act(async () => finish({ kind: 'empty' }));
  });

  // Recaps a Bridge generated on this server (Phase 1a) say so where the credit goes.
  it('marks recaps generated on this server, and only those', async () => {
    const other = { ...at, path: 'Sanderson/Warbreaker' };
    await render(<PreviouslyOnCard at={other} saved={{ ...saved, path: other.path }} />);
    expect(screen.queryByText('Generated on this server')).toBeNull();
    mockGenerated = { recaps: true };
    const generated = { ...at, path: 'Sanderson/Skyward' };
    await render(<PreviouslyOnCard at={generated} saved={{ ...saved, path: generated.path }} />);
    expect(screen.getByText('Generated on this server')).toBeTruthy();
  });

  // Home's Now card beside it asks for the row's version; the same URL here, before
  // and after the book loads, is one fetch.
  it("draws the cover at Home's row's version", async () => {
    mockLayout = 'tablet';
    const other = { ...at, path: 'Sanderson/Elantris-cover' };
    await render(
      <PreviouslyOnCard at={other} saved={{ ...saved, path: other.path, cover_version: 'v7' }} />,
    );
    expect(mockCoverVersions.length).toBeGreaterThan(0);
    expect(new Set(mockCoverVersions)).toEqual(new Set(['v7']));
  });
});
