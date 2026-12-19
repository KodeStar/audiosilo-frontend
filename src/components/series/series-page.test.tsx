import { fireEvent, render, screen, within } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import type { Book, BookMeta, BookRef } from '@/api/types';
import { contentKey } from '@/lib/content-key';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (h: unknown) => mockPush(h) } }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/components/player/mini-player', () => ({ useMiniPlayerInset: () => 0 }));
jest.mock('@/downloads/store', () => ({
  useIsDownloaded: () => false,
  useDownloadedCoverUri: () => null,
  useDownloads: (select: (s: object) => unknown) => select({ supported: true }),
}));
let mockDeviceOnline = true;
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  useDeviceOnline: () => mockDeviceOnline,
}));
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => 'desktop',
}));
const mockOpenUrl = jest.fn();
jest.mock('@/lib/support', () => ({ openExternalUrl: (u: string) => mockOpenUrl(u) }));
jest.mock('@/api/provider', () => ({
  useCid: () => 'home',
  useOptionalApi: () => ({ coverUrl: () => 'https://s/c', authHeaders: () => ({}) }),
  useApis: () => [],
}));
jest.mock('@/stores/session', () => ({
  useSession: (sel: (s: unknown) => unknown) =>
    sel({ connections: [{ id: 'home', name: 'Home Library' }] }),
  useConnectionName: (id: string) => (id === 'home' ? 'Home Library' : ''),
  onConnectionRemoved: () => undefined,
}));

let mockCaps: Record<string, boolean | undefined> = {};
let mockMeta: BookMeta | undefined;
let mockMetaLoading = false;
const mockMetaCalls: { path: string; enabled: boolean }[] = [];
jest.mock('@/api/hooks', () => ({
  useSavedProgress: () => undefined,
  useServerInfo: () => ({ data: { capabilities: {} } }),
  useCapability: (flag: string) => mockCaps[flag],
  useBookMeta: (_lib: number, path: string, enabled: boolean) => {
    mockMetaCalls.push({ path, enabled });
    return {
      data: enabled && !mockMetaLoading ? mockMeta : undefined,
      isLoading: enabled && mockMetaLoading,
    };
  },
  useMetaWork: () => ({ isLoading: false, data: undefined }),
  useProgressLookup: () => ({
    progressOf: (c: string, l: number, p: string) => mockProgress[`${c}:${l}:${p}`],
    loadingOf: () => false,
  }),
}));

const mockQueue = jest.fn();
jest.mock('@/components/library/use-queue-actions', () => ({
  useQueueActions: () => ({
    supported: true,
    pending: false,
    isQueued: () => false,
    queue: (...a: unknown[]) => mockQueue(...a),
    unqueue: jest.fn(),
  }),
}));
const mockPlay = jest.fn(() => Promise.resolve());
jest.mock('@/components/player/use-play-book', () => ({ usePlayBook: () => mockPlay }));
let mockResumeChapter = { number: 7, title: 'Chapter 7' };
jest.mock('./use-resume-chapter', () => ({ useResumeChapter: () => mockResumeChapter }));
// The keep-ahead shortcut has its own tests (it reads the downloads and settings stores).
jest.mock('./keep-ahead-card', () => ({ KeepAheadCard: () => null }));

type BooksResult = {
  books: Book[];
  isLoading: boolean;
  isIdle: boolean;
  complete: boolean;
  offline?: boolean;
  error: unknown;
  retry: jest.Mock;
};
let mockBooks: BooksResult;
let mockElsewhere: unknown[] = [];
const mockProgress: Record<
  string,
  { position: number; duration: number; finished: boolean; updated_at: string }
> = {};
// The rows read for what the rail places outside the series' own books.
const mockPlaced = jest.fn((_cid: string, _refs: BookRef[]): Book[] => []);
jest.mock('./use-series-data', () => ({
  useElsewhereBooks: () => mockElsewhere,
  usePlacedBooks: (cid: string, refs: BookRef[]) => mockPlaced(cid, refs),
  // The series' books (each in this series: the fixtures are in no other).
  useSeriesBooks: () => mockBooks,
}));

/* eslint-disable import/first */
import { useSeriesOrderings } from '@/stores/series-orderings';
import { mountWithPortal } from '@/testing/render-overlay';
import { seriesBook as book } from '@/testing/series-fixtures';

import { SeriesPage } from './series-page';
/* eslint-enable import/first */

const lw = book('Leviathan Wakes', 1, { asin: 'B1' });
const cw = book("Caliban's War", 2, { asin: 'B2' });
const ng = book('Nemesis Games', 5);

function loaded(books: Book[]): BooksResult {
  return {
    books,
    isLoading: false,
    isIdle: false,
    complete: true,
    error: null,
    retry: jest.fn(),
  };
}

beforeEach(() => {
  mockDeviceOnline = true;
  mockCaps = { metadata: false };
  mockMeta = undefined;
  mockMetaLoading = false;
  mockMetaCalls.length = 0;
  mockElsewhere = [];
  mockPlaced.mockReset().mockReturnValue([]);
  for (const k of Object.keys(mockProgress)) delete mockProgress[k];
  mockPush.mockClear();
  mockQueue.mockClear();
  mockPlay.mockClear();
  mockOpenUrl.mockClear();
});

describe('SeriesPage, local series', () => {
  it('shows the owned books with "Book N" ghosts for the gaps, and never asks for metadata the server lacks', async () => {
    mockBooks = loaded([ng, lw, cw]);
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.getByRole('header', { name: 'The Expanse' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Book 3, Not in your library' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Book 4, Not in your library' })).toBeTruthy();
    expect(mockMetaCalls.every((c) => !c.enabled)).toBe(true);
    // Nothing started: the first unfinished owned book is face-out, with "Queue it".
    expect(screen.getByRole('header', { name: 'Leviathan Wakes' })).toBeTruthy();
    await fireEvent.press(screen.getAllByRole('button', { name: /^Queue it/ })[0]);
    expect(mockQueue).toHaveBeenCalledWith(1, lw.rel_path);
  });

  it('numbers an omnibus "1-3" and draws no ghosts for the books it holds', async () => {
    const omnibus = book('The First Trilogy', 1, { series_index_end: 3 });
    mockBooks = loaded([ng, omnibus]);
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.getAllByText('1-3').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Book 2, Not in your library' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Book 3, Not in your library' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Book 4, Not in your library' })).toBeTruthy();
  });

  // HORIZONTAL_SCROLLER: on native a growing row would swallow the column under it.
  it('keeps the bookcase to its own height (no native flex-grow)', async () => {
    mockBooks = loaded([lw, cw, ng]);
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    const shelf = screen.getByTestId('bookcase-scroller');
    expect(StyleSheet.flatten(shelf.props.style)?.flexGrow).toBe(0);
  });

  it('turns a chosen spine face-out', async () => {
    mockBooks = loaded([lw, cw, ng]);
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    await fireEvent.press(screen.getByRole('button', { name: 'Book 5, Nemesis Games' }));
    expect(screen.getByRole('header', { name: 'Nemesis Games' })).toBeTruthy();
  });

  it('says what went wrong, with Retry, when nothing loaded', async () => {
    mockBooks = { ...loaded([]), error: new Error('down') };
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.getByText("Couldn't load this series")).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(mockBooks.retry).toHaveBeenCalled();
  });

  it('keeps the books it has when a later page fails', async () => {
    mockBooks = { ...loaded([lw]), error: new Error('down') };
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.queryByText("Couldn't load this series")).toBeNull();
    expect(screen.getByRole('header', { name: 'Leviathan Wakes' })).toBeTruthy();
  });

  it('shows skeletons while loading and an empty state for an unknown series', async () => {
    mockBooks = { ...loaded([]), isLoading: true, complete: false };
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.getByTestId('series-skeleton', { includeHiddenElements: true })).toBeTruthy();
    mockBooks = loaded([]);
    await render(<SeriesPage libraryId={1} name="Nope" />);
    expect(screen.getByText('Nothing in this series here')).toBeTruthy();
  });

  // The first page is held for the network, which counts as loading: the skeleton never
  // ended where the page used to fail with a Retry.
  describe('offline with nothing loaded', () => {
    it('says offline, not a skeleton, while the books wait for the network', async () => {
      mockBooks = { ...loaded([]), isLoading: true, complete: false, offline: true };
      await render(<SeriesPage libraryId={1} name="The Expanse" />);
      expect(screen.getByText("You're offline")).toBeTruthy();
      expect(
        screen.getByText(
          "This page shows once its server answers. Books you've downloaded are in Downloads.",
        ),
      ).toBeTruthy();
      expect(screen.queryByTestId('series-skeleton', { includeHiddenElements: true })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('says offline, with no Retry, when they failed with no network on the device', async () => {
      mockDeviceOnline = false;
      mockBooks = { ...loaded([]), complete: false, error: new TypeError('offline') };
      await render(<SeriesPage libraryId={1} name="The Expanse" />);
      expect(screen.getByText("You're offline")).toBeTruthy();
      expect(screen.queryByText("Couldn't load this series")).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });
  });

  it('keeps the books it holds while a later page waits for the network', async () => {
    mockDeviceOnline = false;
    mockBooks = { ...loaded([lw]), complete: false, offline: true };
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.queryByText("You're offline")).toBeNull();
    expect(screen.getByRole('header', { name: 'Leviathan Wakes' })).toBeTruthy();
  });
});

describe('SeriesPage, community rail', () => {
  const work = (id: string, title: string, position: string, local?: Book) => ({
    id,
    title,
    position,
    authors: [{ id: 'c', name: 'James S. A. Corey' }],
    web_url: `https://meta/${id}`,
    ...(local ? { local: { library_id: 1, path: local.rel_path } } : {}),
  });

  beforeEach(() => {
    mockCaps = { metadata: true };
    mockBooks = loaded([lw, cw]);
    mockProgress[contentKey('home', 1, cw.rel_path)] = {
      position: 14_400,
      duration: 36_000,
      finished: false,
      updated_at: '2026-10-05T00:00:00Z',
    };
    mockMeta = {
      matched: true,
      web_url: 'https://meta/cw',
      work: { id: 'cw', title: "Caliban's War", authors: [], language: 'en' },
      series: [
        {
          id: 'the-expanse',
          name: 'The Expanse',
          position: '2',
          works: [
            work('lw', 'Leviathan Wakes', '1', lw),
            work('cw', "Caliban's War", '2', cw),
            work('ag', "Abaddon's Gate", '3'),
            work('cb', 'Cibola Burn', '4'),
          ],
        },
      ],
    };
    mockElsewhere = [
      {
        ...book("Abaddon's Gate", 3, { rel_path: 'Corey/AG' }),
        connectionId: 'maya',
        connectionName: "Maya's Shelf",
      },
    ];
  });

  it('asks about the book you are on and shows the whole series', async () => {
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(mockMetaCalls.some((c) => c.enabled && c.path === cw.rel_path)).toBe(true);
    // The book you're on is face-out, resuming at its chapter.
    expect(screen.getByRole('header', { name: "Caliban's War" })).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: "Resume chapter 7, Caliban's War" }));
    expect(mockPlay).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: 'home', libraryId: 1, path: cw.rel_path }),
    );
    expect(screen.getByText('40% into book 2 · 26h of listening ahead')).toBeTruthy();
  });

  it("names the chapter by its title when the book's numbering contradicts it", async () => {
    // After a Prologue, the 7th chapter is titled "Chapter 6": the player says so too.
    mockResumeChapter = { number: 7, title: 'Chapter 6' };
    try {
      await render(<SeriesPage libraryId={1} name="The Expanse" />);
      expect(screen.getByRole('button', { name: "Resume Chapter 6, Caliban's War" })).toBeTruthy();
    } finally {
      mockResumeChapter = { number: 7, title: 'Chapter 7' };
    }
  });

  it('waits for the rail before laying out, instead of reflowing from the local series', async () => {
    mockMetaLoading = true;
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.getByTestId('series-skeleton', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.queryByText('2 entries')).toBeNull();
    mockMetaLoading = false;
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.queryByTestId('series-skeleton', { includeHiddenElements: true })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Book 4, Cibola Burn, Not in your library' }),
    ).toBeTruthy();
  });

  // With metadata on the page waits for every page of the series before it lays out; a
  // page held for the network never arrives, so the books it holds show as a local series.
  it('lays out what it holds, not a skeleton, while a later page waits for the network', async () => {
    mockBooks = { ...loaded([lw, cw]), complete: false, offline: true };
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.queryByTestId('series-skeleton', { includeHiddenElements: true })).toBeNull();
    expect(screen.queryByText("You're offline")).toBeNull();
    expect(screen.getAllByText('2 entries').length).toBeGreaterThan(0);
  });

  it('links a book on no server out to AudioSilo Meta', async () => {
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Book 4, Cibola Burn, Not in your library' }),
    );
    await fireEvent.press(
      screen.getAllByRole('link', { name: 'View on AudioSilo Meta, Cibola Burn' })[0],
    );
    expect(mockOpenUrl).toHaveBeenCalledWith('https://meta/cb');
  });

  it('opens a copy on another server there', async () => {
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    await fireEvent.press(
      screen.getByRole('button', { name: "Book 3, Abaddon's Gate, On Maya's Shelf" }),
    );
    await fireEvent.press(screen.getByRole('button', { name: "Listen on Maya's Shelf" }));
    expect(mockPush).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ connection: 'maya' }) }),
    );
  });

  it('falls back to the local series when the metadata does not match', async () => {
    mockMeta = { matched: false };
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.queryByText(/Cibola Burn/)).toBeNull();
    expect(screen.getByRole('header', { name: "Caliban's War" })).toBeTruthy();
  });

  it('switches the reading order, remembered for the family', async () => {
    const series = (mockMeta as { series: { works: unknown[] }[] }).series[0];
    Object.assign(series, {
      ordering: 'publication',
      orderings: [
        {
          id: 'expanse-chrono',
          name: 'The Expanse (chronological)',
          ordering: 'chronological',
          ordering_of: 'the-expanse',
          position: '2',
          works: [...series.works].reverse(),
        },
      ],
    });
    await render(<SeriesPage libraryId={1} name="The Expanse" />);
    expect(screen.getByText('The order the books came out.')).toBeTruthy();
    await fireEvent.press(screen.getByRole('radio', { name: 'Chronological' }));
    expect(useSeriesOrderings.getState().picks['the-expanse']).toBe('expanse-chrono');
    expect(screen.getByText('The order the story happens in.')).toBeTruthy();
    expect(screen.getByText('In story order')).toBeTruthy();
  });

  it("reads a series tagged as a variant by that order's numbers, in the main order too", async () => {
    useSeriesOrderings.setState({ picks: {} });
    const chrono = 'The Expanse (chronological)';
    const series = (mockMeta as { series: { works: unknown[] }[] }).series[0];
    Object.assign(series, {
      ordering: 'publication',
      orderings: [
        {
          id: 'expanse-chrono',
          name: chrono,
          ordering: 'chronological',
          ordering_of: 'the-expanse',
          works: [work('cb', 'Cibola Burn', '1'), work('cw', "Caliban's War", '2', cw)],
        },
      ],
    });
    mockBooks = loaded([
      { ...cw, series: chrono },
      { ...book('Cibola Burn', 1), series: chrono },
    ]);
    await render(<SeriesPage libraryId={1} name={chrono} />);
    expect(screen.getByText('The order the books came out.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Book 4, Cibola Burn' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Book \d, Cibola Burn, Not in/ })).toBeNull();
  });

  // server#241: a work held in two recordings is one spine, with a picker of both.
  describe('a work in two recordings', () => {
    const lwCast = book('Leviathan Wakes', 1, {
      rel_path: 'Corey/Leviathan Wakes (full cast)',
      narrator: 'A Full Cast',
      duration: 40_000,
      work_id: 'lw',
    });

    beforeEach(() => {
      mockBooks = loaded([{ ...lw, work_id: 'lw' }, lwCast, { ...cw, work_id: 'cw' }]);
      const series = (mockMeta as { series: { works: Record<string, unknown>[] }[] }).series[0];
      series.works[0].local_others = [{ library_id: 1, path: lwCast.rel_path }];
      mockProgress[contentKey('home', 1, lwCast.rel_path)] = {
        position: 10_000,
        duration: 40_000,
        finished: false,
        updated_at: '2026-10-01T00:00:00Z',
      };
    });

    it('counts the work once and lists each recording with its own progress', async () => {
      await mountWithPortal(<SeriesPage libraryId={1} name="The Expanse" />);
      // Four works on the rail, not five spines.
      expect(screen.getAllByText('4 entries').length).toBeGreaterThan(0);
      expect(screen.queryByRole('dialog')).toBeNull();
      await fireEvent.press(
        screen.getAllByRole('button', {
          name: '2 recordings, choose a recording of Leviathan Wakes',
        })[0],
      );
      expect(screen.getByText('Recordings of Leviathan Wakes')).toBeTruthy();
      const list = screen.getByTestId('series-recordings');
      expect(
        within(list).getByRole('button', { name: 'Read by Jefferson Mays, 10h' }),
      ).toBeTruthy();
      const cast = within(list).getByRole('button', {
        name: 'Read by A Full Cast, 11h 6m · 25% listened',
      });
      await fireEvent.press(cast);
      expect(mockPush).toHaveBeenCalledWith(
        expect.objectContaining({
          params: expect.objectContaining({ connection: 'home', path: lwCast.rel_path }),
        }),
      );
    });

    it('reads an unplayed recording outside the series only when the picker opens (fe#313)', async () => {
      const lwKids = book('Leviathan Wakes', 1, {
        rel_path: 'Elsewhere/Leviathan Wakes (abridged)',
        narrator: 'Someone Else',
        duration: 20_000,
        work_id: 'lw',
      });
      const series = (mockMeta as { series: { works: Record<string, unknown>[] }[] }).series[0];
      series.works[0].local_others = [
        { library_id: 1, path: lwCast.rel_path },
        { library_id: 1, path: lwKids.rel_path },
      ];
      mockPlaced.mockImplementation((_cid, refs) =>
        refs.some((r) => r.path === lwKids.rel_path) ? [lwKids] : [],
      );
      const asked = () =>
        mockPlaced.mock.calls.some(([, refs]) => refs.some((r) => r.path === lwKids.rel_path));
      await mountWithPortal(<SeriesPage libraryId={1} name="The Expanse" />);
      expect(asked()).toBe(false);
      await fireEvent.press(
        screen.getAllByRole('button', {
          name: '3 recordings, choose a recording of Leviathan Wakes',
        })[0],
      );
      expect(asked()).toBe(true);
      const list = screen.getByTestId('series-recordings');
      expect(
        within(list).getByRole('button', { name: 'Read by Someone Else, 5h 33m' }),
      ).toBeTruthy();
    });

    it('shows no chip when the server sends no work ids (an older server)', async () => {
      mockBooks = loaded([lw, lwCast, cw].map(({ work_id: _, ...b }) => b));
      const series = (mockMeta as { series: { works: Record<string, unknown>[] }[] }).series[0];
      delete series.works[0].local_others;
      await mountWithPortal(<SeriesPage libraryId={1} name="The Expanse" />);
      expect(screen.queryByRole('button', { name: /recordings/ })).toBeNull();
      expect(screen.getAllByText('5 entries').length).toBeGreaterThan(0);
    });
  });
});
