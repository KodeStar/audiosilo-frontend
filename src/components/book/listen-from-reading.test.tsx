import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react-native';
import type { ReactNode } from 'react';

jest.mock('@/playback/store', () =>
  // `require` because a jest.mock factory is hoisted above every import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/player-store-mock').createPlayerStoreMock(),
);
// Whether the book page is the screen on show (not under the reader).
let mockFocused = true;
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useIsFocused: () => mockFocused,
}));
// The hook's reads (`useListenFromReading`): the flags on, the row and the map below.
let mockRow: unknown;
const mockFetchMap = jest.fn();
jest.mock('@/api/hooks', () => {
  const { skipToken, useQuery } = jest.requireActual('@tanstack/react-query');
  const actual = jest.requireActual('@/api/hooks');
  return {
    ...actual,
    useCapability: () => true,
    useServerReadingProgress: () => ({ data: mockRow }),
    // `useReadalong`'s own query, its request `mockFetchMap`.
    useReadalong: (
      lib: number,
      path: string,
      { enabled, generatedAt, ...hold }: { enabled: boolean; generatedAt: string },
      cid: string,
    ) =>
      useQuery({
        queryKey: actual.qk.readalong(cid, lib, path, generatedAt),
        queryFn: enabled ? () => mockFetchMap() : skipToken,
        staleTime: Infinity,
        retry: false,
        ...hold,
      }),
  };
});
// The download's copy of the map.
let mockKept: string | undefined;
const mockReadKept = jest.fn();
jest.mock('@/downloads/store', () => ({
  ...jest.requireActual('@/downloads/store'),
  useDownloadedReadalong: () => mockKept,
  readDownloadedReadalong: () => mockReadKept(),
}));
// This device, and how far its server's clock is ahead.
let mockSkew = 0;
jest.mock('@/playback/progress-sync', () => ({
  ...jest.requireActual('@/playback/progress-sync'),
  getDeviceId: async () => 'this-device',
  knownSkew: async () => mockSkew,
}));
// This device's reader saves, as the hook hears them.
const mockSavedListeners = new Set<(heard: unknown) => void>();
jest.mock('@/reader/reading-progress', () => ({
  ...jest.requireActual('@/reader/reading-progress'),
  onReadingSaved: (listener: (heard: unknown) => void) => {
    mockSavedListeners.add(listener);
    return () => mockSavedListeners.delete(listener);
  },
}));

/* eslint-disable import/first */
import { qk } from '@/api/query-keys';
import { noteSuccess, useReachability } from '@/api/reachability';
import type { BookFile, Progress, ReadingProgress } from '@/api/types';
import { type DeviceClock, readingSavedAt } from '@/reader/reading-progress';
import { useSession } from '@/stores/session';

import {
  ListenFromReadingLine,
  listenFromReadingOffer,
  listeningSideOf,
  type ListeningSide,
  readingNewer,
  type ReadingOffer,
  useListenFromReading,
} from './listen-from-reading';
/* eslint-enable import/first */

// "Listen from where you read" (v2.8.0 B3b): the pure gates of decision 15 and the line.

const reading = (p: Partial<ReadingProgress> = {}) => ({
  cfi: 'epubcfi(/6/42!/4/2/26/1:650)',
  progression: 0.62,
  updated_at: '2026-12-16T10:00:00Z',
  device_id: 'reader:41',
  device_name: 'Kobo Clara',
  source: 'koreader' as const,
  ...p,
});
const at = (iso: string) => Date.parse(iso);
const listening = (p: Partial<NonNullable<ListeningSide>> = {}): ListeningSide => ({
  position: 600,
  savedAt: at('2026-12-16T09:00:00Z'),
  finished: false,
  ...p,
});
const CLOCK: DeviceClock = { deviceId: 'this-device', skewMs: 0 };

describe('readingNewer (the map-free gates)', () => {
  it('holds for a reading row newer than the listening place', () => {
    expect(readingNewer({ reading: reading(), listening: listening(), clock: CLOCK })).toBe(true);
  });

  it('holds with no listening place at all, or one with no stamp', () => {
    expect(readingNewer({ reading: reading(), listening: null, clock: CLOCK })).toBe(true);
    expect(
      readingNewer({ reading: reading(), listening: listening({ savedAt: 0 }), clock: CLOCK }),
    ).toBe(true);
  });

  it('fails with no reading row', () => {
    expect(readingNewer({ reading: null, listening: listening(), clock: CLOCK })).toBe(false);
    expect(readingNewer({ reading: undefined, listening: null, clock: CLOCK })).toBe(false);
  });

  it('fails when listening is as new or newer (playing from there closes the offer)', () => {
    const same = '2026-12-16T10:00:00Z';
    expect(
      readingNewer({
        reading: reading({ updated_at: same }),
        listening: listening({ savedAt: at(same) }),
        clock: CLOCK,
      }),
    ).toBe(false);
    expect(
      readingNewer({
        reading: reading(),
        listening: listening({ savedAt: at('2026-12-16T11:00:00Z') }),
        clock: CLOCK,
      }),
    ).toBe(false);
  });

  it('fails for a finished book', () => {
    expect(
      readingNewer({ reading: reading(), listening: listening({ finished: true }), clock: CLOCK }),
    ).toBe(false);
  });

  it("holds whatever the row's progression: pages and audio do not line up", () => {
    // Listening 80% through the audio, the e-reader 30% through the pages (a recording of
    // part of the book, or back matter): only the map can say which is further.
    expect(
      readingNewer({
        reading: reading({ progression: 0.3 }),
        listening: listening({ position: 2400 }),
        clock: CLOCK,
      }),
    ).toBe(true);
  });
});

describe('listenFromReadingOffer', () => {
  const offer = (time: number | undefined, l: ListeningSide = listening()) =>
    listenFromReadingOffer({ reading: reading(), listening: l, clock: CLOCK, time });

  it("offers the sentence's time when it is more than 30 s past the listening place", () => {
    expect(offer(1800)).toEqual({
      position: 1800,
      deviceName: 'Kobo Clara',
      source: 'koreader',
      here: false,
      key: 'reader:41|2026-12-16T10:00:00Z',
    });
  });

  it('never offers to move back, nor within 30 s', () => {
    expect(offer(300)).toBeNull();
    expect(offer(600)).toBeNull();
    expect(offer(630)).toBeNull();
    expect(offer(630.5)).not.toBeNull();
  });

  it('offers nothing without a time (no map, a stale one, before its first sentence)', () => {
    expect(offer(undefined)).toBeNull();
  });

  it('measures from the start when nothing was heard', () => {
    expect(offer(31, null)?.position).toBe(31);
    expect(offer(30, null)).toBeNull();
  });

  it('offers nothing when a map-free gate fails, whatever the time', () => {
    expect(offer(1800, listening({ finished: true }))).toBeNull();
    expect(offer(1800, listening({ savedAt: at('2026-12-17T00:00:00Z') }))).toBeNull();
  });

  it("carries no source for a player's reading place", () => {
    const got = listenFromReadingOffer({
      reading: reading({ source: undefined, device_name: 'Pixel 8' }),
      listening: listening(),
      clock: CLOCK,
      time: 1800,
    });
    expect(got).toEqual({
      position: 1800,
      deviceName: 'Pixel 8',
      here: false,
      key: 'reader:41|2026-12-16T10:00:00Z',
    });
  });

  it("knows this device's own reading place", () => {
    const own = { source: undefined, device_id: 'this-device', device_name: 'Pixel 8' };
    const got = listenFromReadingOffer({
      reading: reading(own),
      listening: listening(),
      clock: CLOCK,
      time: 1800,
    });
    expect(got?.here).toBe(true);
  });
});

// fe#643: a listening row carries the server's clock, a reading row the clock of whoever
// saved it. Times below are the true ones; `ahead` is how far this device's clock is fast
// (negative: slow), the server's right.
describe('the two clocks', () => {
  const MIN = 60_000;
  const T = at('2026-12-16T10:00:00Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const clockOf = (ahead: number): DeviceClock => ({ deviceId: 'this-device', skewMs: -ahead });
  const heard = (trueTime: number, ahead: number) =>
    listeningSideOf(
      { position: 600, finished: false, version: 3, updated_at: iso(trueTime) } as Progress,
      undefined,
      -ahead,
    );
  const own = (stamp: number) =>
    reading({ source: undefined, device_id: 'this-device', updated_at: iso(stamp) });

  it.each([
    ['right', 0],
    ['4 min fast', 4 * MIN],
    ['4 min slow', -4 * MIN],
    ['10 min slow', -10 * MIN],
    ['an hour slow', -60 * MIN],
  ])("reads this device's own save by its own clock: %s", (_name, ahead) => {
    const clock = clockOf(ahead);
    const listening = heard(T, ahead);
    // Read a minute after listening, then a minute before it, stamped by this clock.
    expect(readingNewer({ reading: own(T + MIN + ahead), listening, clock })).toBe(true);
    expect(readingNewer({ reading: own(T - MIN + ahead), listening, clock })).toBe(false);
  });

  it.each([
    ['10 min fast', 10 * MIN],
    ['an hour fast', 60 * MIN],
  ])("reads this device's own save re-stamped by the server by its clock: %s", (_name, ahead) => {
    // More than the server believes, so the row holds its own time.
    const clock = clockOf(ahead);
    const listening = heard(T, ahead);
    expect(readingNewer({ reading: own(T + MIN), listening, clock })).toBe(true);
    expect(readingNewer({ reading: own(T - MIN), listening, clock })).toBe(false);
  });

  // Another device's too (fe#683): read there, then listened here since, the offer goes,
  // whichever way this device's clock is off.
  describe.each([
    ["an e-reader's push", {}],
    ["another device's save", { source: undefined, device_id: 'phone' }],
  ])("reads %s by the server's clock", (_origin, origin) => {
    it.each([
      ['right', 0],
      ['10 min fast', 10 * MIN],
      ['10 min slow', -10 * MIN],
      ['an hour fast', 60 * MIN],
      ['an hour slow', -60 * MIN],
    ])('this clock %s', (_name, ahead) => {
      const clock = clockOf(ahead);
      const listening = heard(T, ahead);
      const read = (trueTime: number) => reading({ ...origin, updated_at: iso(trueTime) });
      expect(readingNewer({ reading: read(T + MIN), listening, clock })).toBe(true);
      expect(readingNewer({ reading: read(T - MIN), listening, clock })).toBe(false);
    });
  });

  it('reads an unreadable stamp as none', () => {
    expect(readingSavedAt(reading({ updated_at: 'soon' }), CLOCK)).toBe(0);
  });

  it('never hides a newer place behind a record read from this device alone', () => {
    // Offline, a download's place can be the server's row kept here, which no longer says so:
    // heard at T, stamped by a server 10 min ahead.
    const skewMs = 10 * MIN;
    const kept = { position: 600, finished: false, version: 0, updated_at: iso(T + skewMs) };
    const listening = listeningSideOf(kept as Progress, undefined, skewMs);
    const clock: DeviceClock = { deviceId: 'this-device', skewMs };
    const push = reading({ updated_at: iso(T + MIN + skewMs) });
    expect(readingNewer({ reading: push, listening, clock })).toBe(true);
    expect(readingNewer({ reading: own(T + MIN), listening, clock })).toBe(true);
    expect(readingNewer({ reading: own(T - MIN), listening, clock })).toBe(false);
    // An unreadable stamp is still none.
    const bad = { ...kept, updated_at: 'soon' } as Progress;
    expect(listeningSideOf(bad, undefined, skewMs)?.savedAt).toBe(0);
  });

  it("takes the newer of this device's record and the server's row beside it", () => {
    const row = { position: 500, version: 3, finished: false, updated_at: iso(T) } as Progress;
    const mine = { ...row, position: 600, version: 0, updated_at: iso(T + 2 * MIN) };
    const side = (skew: number) => listeningSideOf({ ...mine, server: row }, undefined, skew);
    expect(side(0)).toEqual({ position: 600, savedAt: T + 2 * MIN, finished: false });
    // The server's clock 10 min slow: its row is the newer one.
    expect(side(-10 * MIN)?.savedAt).toBe(T + 10 * MIN);
    expect(listeningSideOf(null, 0, 0)).toBeNull();
    expect(listeningSideOf(null, 40, 0)).toEqual({ position: 40, savedAt: 0, finished: false });
  });
});

describe('ListenFromReadingLine', () => {
  const CHAPTERS = [0, 1000, 2000].map((book_offset, i) => ({
    book_offset,
    title: `Chapter ${i + 1}`,
  }));
  const line = (o: Partial<ReadingOffer>, onPlay = jest.fn()) =>
    render(
      <ListenFromReadingLine
        offer={{ position: 1250, deviceName: 'Kobo Clara', here: false, key: 'k', ...o }}
        chapters={CHAPTERS}
        onPlay={onPlay}
      />,
    );

  it('names an e-reader, with and without its name', async () => {
    await line({ source: 'koreader' });
    expect(screen.getByText('Your e-reader (Kobo Clara) is further: Chapter 2, 4:10')).toBeTruthy();
    await line({ source: 'koreader', deviceName: '' });
    expect(screen.getByText('Your e-reader is further: Chapter 2, 4:10')).toBeTruthy();
  });

  it('names another device, or none', async () => {
    await line({ deviceName: 'Pixel 8' });
    expect(screen.getByText('You read further on Pixel 8: Chapter 2, 4:10')).toBeTruthy();
    await line({ deviceName: '' });
    expect(screen.getByText('You read further: Chapter 2, 4:10')).toBeTruthy();
  });

  it('says here for a place this very device read to, not its own name', async () => {
    await line({ deviceName: 'Pixel 8', here: true });
    expect(screen.getByText('You read further here: Chapter 2, 4:10')).toBeTruthy();
  });

  it('plays from the place on Listen from there, and goes', async () => {
    const onPlay = jest.fn();
    await line({ source: 'koreader' }, onPlay);
    // The accessible name starts with the visible text (WCAG 2.5.3).
    expect(screen.getByText('Listen from there')).toBeTruthy();
    await fireEvent.press(
      screen.getByRole('button', { name: 'Listen from there: Chapter 2, 4:10' }),
    );
    expect(onPlay).toHaveBeenCalledWith(1250);
    expect(screen.queryByTestId('listen-from-reading')).toBeNull();
  });
});

describe('useListenFromReading', () => {
  beforeEach(() => {
    target = TARGET;
    files = undefined;
    mockRow = undefined;
    mockKept = undefined;
    mockSkew = 0;
    mockFocused = true;
    mockFetchMap.mockReset();
    mockReadKept.mockReset();
  });
  let clients: QueryClient[] = [];
  afterEach(async () => {
    // The pages first: an entry let go of after its client is cleared starts a timer.
    await cleanup();
    for (const client of clients) client.clear();
    clients = [];
  });
  const TARGET = { connectionId: 'c1', libraryId: 1, path: 'Author/Book' };
  const G1 = '2026-12-01T00:00:00Z';
  let target = TARGET;
  /** The audio files the book's item lists. */
  let files: BookFile[] | undefined;
  /** The book's page opened, with a client of its own unless given one. */
  const open = async ({
    client = new QueryClient(),
    generated_at = G1,
    progress = null,
  }: { client?: QueryClient; generated_at?: string; progress?: Progress | null } = {}) => {
    clients.push(client);
    const hook = await renderHook(
      (p: { generated_at: string }) =>
        useListenFromReading({
          target,
          book: {
            ebook: { path: 'Author/Book/book.epub', size: 1000 },
            readalong: { state: 'ready', generated_at: p.generated_at },
            files,
          },
          progress,
          here: undefined,
          playing: false,
          otherOffer: false,
        }),
      {
        initialProps: { generated_at },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await act(async () => undefined);
    return hook;
  };
  const row = (p: Partial<ReadingProgress> = {}): ReadingProgress => ({
    library_id: 1,
    path: 'Author/Book',
    version: 5,
    ...reading({ source: undefined, device_id: 'phone', device_name: 'Pixel 8' }),
    ...p,
  });
  const heard = (p: Record<string, unknown>) =>
    act(async () => {
      for (const listener of mockSavedListeners) {
        listener({ connectionId: 'c1', libraryId: 1, path: 'Author/Book', seen: true, ...p });
      }
    });

  it("takes this device's reader saves of the book as the server's reading row", async () => {
    const client = new QueryClient();
    const hook = await open({ client });
    const key = qk.readingProgress('c1', 1, 'Author/Book');
    await heard({ saved: { reading_progress: row() } });
    expect(client.getQueryData(key)).toEqual(row());
    // Another book's save, or another connection's, is not this row.
    await heard({
      path: 'Other/Book',
      saved: { reading_progress: row({ cfi: 'epubcfi(/6/2!)' }) },
    });
    await heard({
      connectionId: 'c2',
      saved: { reading_progress: row({ cfi: 'epubcfi(/6/2!)' }) },
    });
    expect(client.getQueryData(key)).toEqual(row());
    // Gone with the page: nothing more is heard.
    await hook.unmount();
    expect(mockSavedListeners.size).toBe(0);
  });

  it('keeps a save over a read of the row that answers after it', async () => {
    const client = new QueryClient();
    const hook = await open({ client });
    const key = qk.readingProgress('c1', 1, 'Author/Book');
    // A read asked before the save, answered after it with the row from before.
    let answer!: (row: ReadingProgress) => void;
    const read = client
      .fetchQuery({ queryKey: key, queryFn: () => new Promise((r) => (answer = r)) })
      .catch(() => undefined);
    const saved = row({ cfi: 'epubcfi(/6/44!/4/2/2/1:0)', updated_at: '2026-12-16T12:00:00Z' });
    await heard({ saved: { reading_progress: saved } });
    await act(async () => {
      answer(row());
      await read;
    });
    expect(client.getQueryData(key)).toEqual(saved);
    await hook.unmount();
  });

  describe('the map', () => {
    const MAP = {
      audio: { duration: 0, files: [] as { path: string; duration: number }[] },
      sections: [
        {
          href: 'c.xhtml',
          spans: [{ cfi: 'epubcfi(/6/42!/4/2/26,/1:600,/1:700)', start: 1250, end: 1260 }],
        },
      ],
    };
    const MAP_FILE = (path: string) => ({ path, duration: 1000 });
    let book = 0;
    // A book of its own per test: what a map said is kept for the launch.
    beforeEach(() => {
      target = { ...TARGET, path: `Author/Map ${++book}` };
      mockRow = row({ path: target.path });
      mockFetchMap.mockResolvedValue(MAP);
    });
    afterEach(() => jest.restoreAllMocks());

    it('places the reading place, and asks for no map again on the next visit', async () => {
      const first = await open();
      await waitFor(() => expect(first.result.current?.position).toBe(1250));
      await first.unmount();
      const again = await open();
      await waitFor(() => expect(again.result.current?.position).toBe(1250));
      expect(mockFetchMap).toHaveBeenCalledTimes(1);
    });

    // fe#725: the sentence is in the second file, which the book has 4 s earlier than the map.
    it("offers the sentence's place in the book's own files, asked again once they change", async () => {
      mockFetchMap.mockResolvedValue({
        ...MAP,
        audio: { duration: 2000, files: ['1.mp3', '2.mp3'].map(MAP_FILE) },
      });
      const lasting = (first: number) =>
        ['1.mp3', '2.mp3'].map((name, i) => ({
          rel_path: `${target.path}/${name}`,
          seq: i,
          duration: i === 0 ? first : 1000,
          format: 'mp3',
          size: 1,
        }));
      files = lasting(996);
      const first = await open();
      await waitFor(() => expect(first.result.current?.position).toBe(1246));
      await first.unmount();
      const again = await open();
      await waitFor(() => expect(again.result.current?.position).toBe(1246));
      expect(mockFetchMap).toHaveBeenCalledTimes(1);
      await again.unmount();
      files = lasting(1010);
      const later = await open();
      await waitFor(() => expect(later.result.current?.position).toBe(1260));
    });

    // The page stays mounted under the reader, which saves a place per page read: the map,
    // let go between two of them, was read again (up to 16 MiB) for each.
    it('asks for no map under the reader, and once back for the last place read', async () => {
      mockFocused = false;
      const hook = await open();
      for (const offset of [620, 630, 640]) {
        mockRow = row({ path: target.path, cfi: `epubcfi(/6/42!/4/2/26/1:${offset})` });
        await hook.rerender({ generated_at: G1 });
        await act(async () => undefined);
      }
      expect(mockFetchMap).not.toHaveBeenCalled();
      mockFocused = true;
      await hook.rerender({ generated_at: G1 });
      await waitFor(() => expect(hook.result.current?.position).toBe(1250));
      expect(mockFetchMap).toHaveBeenCalledTimes(1);
    });

    it('asks for no map that just failed, until a visit ten minutes on', async () => {
      mockFetchMap.mockRejectedValue(new Error('not a map'));
      const first = await open();
      await waitFor(() => expect(mockFetchMap).toHaveBeenCalledTimes(1));
      // The failure heard by the page.
      await act(async () => new Promise((r) => setTimeout(r, 0)));
      await first.unmount();
      // Another page of the book read meanwhile: the same broken map.
      mockRow = row({ path: target.path, cfi: 'epubcfi(/6/42!/4/2/26/1:690)' });
      const again = await open();
      expect(again.result.current).toBeNull();
      expect(mockFetchMap).toHaveBeenCalledTimes(1);
      // A map made again is another map.
      await again.rerender({ generated_at: '2026-12-02T00:00:00Z' });
      await waitFor(() => expect(mockFetchMap).toHaveBeenCalledTimes(2));
      await again.unmount();
      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
      mockFetchMap.mockResolvedValue(MAP);
      const later = await open({ generated_at: '2026-12-02T00:00:00Z' });
      await waitFor(() => expect(later.result.current?.position).toBe(1250));
    });

    it('asks again at once for a map that failed while its server was down', async () => {
      mockFetchMap.mockRejectedValueOnce(new Error('down'));
      const hook = await open();
      await waitFor(() => expect(mockFetchMap).toHaveBeenCalledTimes(1));
      await act(async () => new Promise((r) => setTimeout(r, 0)));
      expect(hook.result.current).toBeNull();
      // Another server back says nothing of this one.
      useReachability.setState({ online: { c1: false, c2: false } });
      await act(async () => noteSuccess('c2'));
      expect(mockFetchMap).toHaveBeenCalledTimes(1);
      await act(async () => noteSuccess('c1'));
      await waitFor(() => expect(hook.result.current?.position).toBe(1250));
      expect(mockFetchMap).toHaveBeenCalledTimes(2);
    });

    it("reads a download's own copy of the map, not the server's", async () => {
      mockKept = G1;
      mockReadKept.mockResolvedValue(MAP);
      const hook = await open();
      await waitFor(() => expect(hook.result.current?.position).toBe(1250));
      expect(mockFetchMap).not.toHaveBeenCalled();
    });

    it.each([
      ['another map', '2026-11-01T00:00:00Z', MAP],
      ['one that cannot be read', G1, null],
    ])("reads the server's when the download holds %s", async (_name, kept, copy) => {
      mockKept = kept;
      mockReadKept.mockResolvedValue(copy);
      const hook = await open();
      await waitFor(() => expect(hook.result.current?.position).toBe(1250));
      expect(mockFetchMap).toHaveBeenCalledTimes(1);
    });

    it('lets the map go once the place is read, the page still open', async () => {
      const client = new QueryClient();
      const hook = await open({ client });
      await waitFor(() => expect(hook.result.current?.position).toBe(1250));
      const query = client
        .getQueryCache()
        .find({ queryKey: qk.readalong('c1', 1, target.path, G1) });
      expect(query?.getObserversCount()).toBe(0);
      expect(query?.gcTime).toBe(30_000);
    });

    it('forgets what the maps of a removed connection said', async () => {
      useSession.setState({
        connections: [
          { id: 'c1', name: 'One', serverUrl: 'https://one', token: 't' },
          { id: 'c2', name: 'Two', serverUrl: 'https://two', token: 't' },
        ],
      } as never);
      const first = await open();
      await waitFor(() => expect(first.result.current?.position).toBe(1250));
      await first.unmount();
      await act(() => useSession.getState().removeConnection('c1'));
      const again = await open();
      await waitFor(() => expect(again.result.current?.position).toBe(1250));
      expect(mockFetchMap).toHaveBeenCalledTimes(2);
    });

    it("offers this device's own place by its own clock, and says so", async () => {
      // The server 2 hours ahead. Listened (its clock) at 11:00, 09:00 here; read here 10:00.
      mockSkew = 2 * 3_600_000;
      mockRow = row({ path: target.path, device_id: 'this-device' });
      const progress = {
        library_id: 1,
        path: target.path,
        position: 600,
        duration: 3000,
        finished: false,
        playback_speed: 1,
        version: 4,
        device_id: 'phone',
        updated_at: '2026-12-16T11:00:00Z',
      };
      const hook = await open({ progress });
      await waitFor(() => expect(hook.result.current?.here).toBe(true));
    });
  });
});
