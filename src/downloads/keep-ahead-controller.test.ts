import { QueryClient } from '@tanstack/react-query';

import type { Book } from '@/api/types';

// The controller's collaborators, faked: one connection whose client answers from the
// maps below, a player store holding `nowPlaying`, and a downloads store recording what
// was queued.
jest.mock('@/api/provider', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { QueryClient: QC } = require('@tanstack/react-query');
  return { queryClient: new QC({ defaultOptions: { queries: { retry: false } } }) };
});
jest.mock('@/api/connection-clients', () => ({ resolveClient: jest.fn() }));
jest.mock('@/lib/network', () => ({
  canAutoDownload: jest.fn(async () => true),
  onNetworkChange: jest.fn(() => () => undefined),
}));
jest.mock('@/playback/next-book', () => ({ resolveNextBook: jest.fn(async () => null) }));
jest.mock('@/playback/store', () => ({
  usePlayer: {
    getState: jest.fn(() => ({ nowPlaying: null })),
    subscribe: jest.fn(() => () => {}),
  },
}));
jest.mock('@/downloads/engine', () => ({
  engine: { storageEstimate: jest.fn(async () => null) },
}));
jest.mock('@/downloads/store', () => ({
  isDeclined: jest.fn(() => false),
  onDeclined: jest.fn(() => () => {}),
  useDownloads: { getState: jest.fn(), subscribe: jest.fn(() => () => {}) },
}));

/* eslint-disable import/first */
import { resolveClient } from '@/api/connection-clients';
import { qk } from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { noteSuccess, useReachability } from '@/api/reachability';
import { engine } from '@/downloads/engine';
import { runKeepAhead, startKeepAhead, useKeepAhead } from '@/downloads/keep-ahead-controller';
import { SETTLE_MS } from '@/downloads/plan-runner';
import { isDeclined, onDeclined, useDownloads } from '@/downloads/store';
import { canAutoDownload, onNetworkChange } from '@/lib/network';
import { resolveNextBook } from '@/playback/next-book';
import { usePlayer } from '@/playback/store';
import { useSettings } from '@/stores/settings';
/* eslint-enable import/first */

const GB = 1024 ** 3;

function book(path: string, p: Partial<Book> = {}): Book {
  return {
    id: 1,
    library_id: 1,
    rel_path: path,
    is_folder: true,
    title: path,
    author: 'Author',
    series: 'S',
    series_index: 1,
    narrator: '',
    duration: 3600,
    format: 'm4b',
    size: 100 * 1024 ** 2,
    ...p,
  };
}

// Book N's next is book N+1, up to 5.
const nextOf = (path: string) => {
  const n = Number(path.replace('B', ''));
  return n < 5
    ? { source: 'series', next: { library_id: 1, path: `B${n + 1}` }, book: book(`B${n + 1}`) }
    : { source: 'none' };
};

let caps: Record<string, boolean>;
let queue: { library_id: number; path: string; added_at: string; book?: Book }[];
let progress: { library_id: number; path: string; finished: boolean }[];
const download = jest.fn();
let entries: Record<
  string,
  { status: string; bytes: number; totalBytes: number; manifest: unknown }
>;

const client = {
  serverInfo: jest.fn(async () => ({ capabilities: caps })),
  queue: jest.fn(async () => queue),
  allProgress: jest.fn(async () => progress),
  nextBook: jest.fn(async (_lib: number, path: string) => nextOf(path)),
  item: jest.fn(async (_lib: number, path: string) => book(path)),
  chapters: jest.fn(async (_lib: number, path: string) => ({ path, chapters: [], files: [] })),
};

beforeEach(() => {
  jest.clearAllMocks();
  download.mockReset();
  (queryClient as QueryClient).clear();
  caps = { queue: true, next_book: true };
  queue = [];
  progress = [];
  entries = {};
  (resolveClient as jest.Mock).mockReturnValue(client);
  // Implementations a test installed don't outlive it.
  (isDeclined as jest.Mock).mockReset().mockReturnValue(false);
  (resolveNextBook as jest.Mock).mockReset().mockResolvedValue(null);
  (canAutoDownload as jest.Mock).mockReset().mockResolvedValue(true);
  (usePlayer.getState as jest.Mock).mockReturnValue({
    nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'B1' },
  });
  (useDownloads.getState as jest.Mock).mockImplementation(() => ({
    supported: true,
    hydrated: true,
    entries,
    elsewhere: {},
    download,
  }));
  (engine.storageEstimate as jest.Mock).mockResolvedValue({
    scope: 'device',
    capacity: 128 * GB,
    free: 60 * GB,
  });
  useSettings.setState({ keepAhead: 2, autoDownloadNext: 'wifi' });
});

const queued = () => download.mock.calls.map((c) => `${c[2].rel_path}:${c[4]}`);

describe('runKeepAhead', () => {
  it('does nothing while the setting is off', async () => {
    useSettings.setState({ keepAhead: 0 });
    await runKeepAhead();
    expect(useKeepAhead.getState().status).toBe('off');
    expect(client.serverInfo).not.toHaveBeenCalled();
  });

  it('discards an item read held across a book change and plans from the new book', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const reading = new Promise<void>((resolve) => {
      reached = resolve;
    });
    client.item.mockImplementationOnce(async (_lib, path) => {
      reached();
      await held;
      return book(path);
    });
    const old = runKeepAhead();
    await reading;
    (usePlayer.getState as jest.Mock).mockReturnValue({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'B3' },
    });
    release();
    await old;
    expect(queued()).toEqual([]);
    await runKeepAhead();
    expect(queued()).toEqual(['B4:keep-ahead', 'B5:keep-ahead']);
  });

  it('stops reading the previous series when the playing book changes during a lookup', async () => {
    client.nextBook.mockImplementationOnce(async (_lib, path) => {
      (usePlayer.getState as jest.Mock).mockReturnValue({
        nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'B3' },
      });
      return nextOf(path);
    });
    await runKeepAhead();
    expect(client.nextBook).toHaveBeenCalledTimes(1);
    expect(engine.storageEstimate).not.toHaveBeenCalled();
    expect(queued()).toEqual([]);
  });

  it('downloads the next books in the series, marked as kept ahead', async () => {
    await runKeepAhead();
    expect(queued()).toEqual(['B2:keep-ahead', 'B3:keep-ahead']);
    expect(useKeepAhead.getState().status).toBe('working');
    // The chain stops at the window: no third /next.
    expect(client.nextBook).toHaveBeenCalledTimes(2);
  });

  // The files it downloads are the ones the server has now: a chapters (or item) answer
  // read minutes ago is asked again, as the store's own download asks.
  it("asks for the book's item and chapters again unless read in the last 30 s", async () => {
    const minutesAgo = Date.now() - 5 * 60_000;
    const qc = queryClient as QueryClient;
    qc.setQueryData(['item', 'c1', 1, 'B2'], book('B2', { title: 'old' }), {
      updatedAt: minutesAgo,
    });
    qc.setQueryData(
      ['chapters', 'c1', 1, 'B2'],
      { path: 'B2', chapters: [], files: [] },
      {
        updatedAt: minutesAgo,
      },
    );
    await runKeepAhead();
    expect(client.item).toHaveBeenCalledWith(1, 'B2', expect.anything());
    expect(client.chapters).toHaveBeenCalledWith(1, 'B2', expect.anything());
  });

  it('takes Up next first, skipping finished and unindexed entries', async () => {
    queue = [
      { library_id: 1, path: 'Done', added_at: '', book: book('Done') },
      { library_id: 1, path: 'Ghost', added_at: '' },
      { library_id: 1, path: 'Q1', added_at: '', book: book('Q1') },
    ];
    progress = [{ library_id: 1, path: 'Done', finished: true }];
    await runKeepAhead();
    expect(queued()).toEqual(['Q1:keep-ahead', 'B2:keep-ahead']);
  });

  it('skips the series when the queue fills the window', async () => {
    queue = ['Q1', 'Q2'].map((p) => ({ library_id: 1, path: p, added_at: '', book: book(p) }));
    await runKeepAhead();
    expect(queued()).toEqual(['Q1:keep-ahead', 'Q2:keep-ahead']);
    expect(client.nextBook).not.toHaveBeenCalled();
  });

  it('asks nothing a server lacks: no queue read, folder order for the series', async () => {
    caps = {};
    (resolveNextBook as jest.Mock).mockImplementation(async (_c, _l, path: string) =>
      path === 'B1' ? { name: 'B2', path: 'B2', is_dir: true, is_book: true, size: 0 } : null,
    );
    await runKeepAhead();
    expect(client.queue).not.toHaveBeenCalled();
    expect(client.nextBook).not.toHaveBeenCalled();
    expect(queued()).toEqual(['B2:keep-ahead']);
  });

  it('respects the network rule', async () => {
    useSettings.setState({ autoDownloadNext: 'never' });
    await runKeepAhead();
    expect(useKeepAhead.getState().status).toBe('never');
    useSettings.setState({ autoDownloadNext: 'wifi' });
    (canAutoDownload as jest.Mock).mockResolvedValueOnce(false);
    await runKeepAhead();
    expect(useKeepAhead.getState().status).toBe('waiting');
    expect(download).not.toHaveBeenCalled();
  });

  // The plan's reads can wait for the network (a held query), and the network that comes
  // back may be mobile data: the rule read before them must not start a download after.
  it('asks the network rule again before a book starts', async () => {
    (canAutoDownload as jest.Mock).mockResolvedValueOnce(true).mockResolvedValue(false);
    await runKeepAhead();
    expect(client.item).toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it('never fetches again what the listener removed this session', async () => {
    (isDeclined as jest.Mock).mockImplementation((_c, _l, path: string) => path === 'B2');
    await runKeepAhead();
    expect(queued()).toEqual(['B3:keep-ahead']);
  });

  it('waits for the registry, and leaves what it already holds', async () => {
    (useDownloads.getState as jest.Mock).mockImplementation(() => ({
      supported: true,
      hydrated: false,
      entries,
      download,
    }));
    await runKeepAhead();
    expect(download).not.toHaveBeenCalled();
    (useDownloads.getState as jest.Mock).mockImplementation(() => ({
      supported: true,
      hydrated: true,
      entries: { 'c1:1:B2': { status: 'downloaded', bytes: 1, totalBytes: 1, manifest: {} } },
      elsewhere: {},
      download,
    }));
    await runKeepAhead();
    expect(queued()).toEqual(['B3:keep-ahead']);
    expect(client.nextBook).toHaveBeenCalled();
  });

  it('does not fill the disk', async () => {
    (engine.storageEstimate as jest.Mock).mockResolvedValue({
      scope: 'device',
      capacity: 32 * GB,
      free: 1.1 * GB,
    });
    await runKeepAhead();
    expect(download).not.toHaveBeenCalled();
    expect(useKeepAhead.getState().status).toBe('no-space');
  });

  it('plans nothing, quietly, when the server is unreachable', async () => {
    client.serverInfo.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await runKeepAhead();
    expect(useKeepAhead.getState().status).toBe('unknown');
    expect(download).not.toHaveBeenCalled();
  });

  it('plans past a book the downloads store will not keep, instead of working forever', async () => {
    // Playing B3: the window is B4, B5. This browser plays B4 transcoded.
    (usePlayer.getState as jest.Mock).mockReturnValue({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'B3' },
    });
    download.mockImplementation(async (_c, _l, item: Book) =>
      item.rel_path === 'B4' ? 'transcoded' : 'queued',
    );
    await runKeepAhead();
    expect(queued()).toEqual(['B4:keep-ahead', 'B5:keep-ahead']);
    expect(useKeepAhead.getState().slots.map((s) => s.state)).toEqual(['unavailable', 'start']);
    // Next time it is not asked again.
    download.mockClear();
    await runKeepAhead();
    expect(queued()).toEqual(['B5:keep-ahead']);
  });

  it('reads a book turned away for room as no room until the registry changes', async () => {
    // The list says Q8 is small; the full item the store reads is not.
    queue = ['Q8', 'Q9'].map((p) => ({ library_id: 1, path: p, added_at: '', book: book(p) }));
    download.mockImplementation(async (_c, _l, item: Book) =>
      item.rel_path === 'Q8' ? 'no-space' : 'queued',
    );
    await runKeepAhead();
    // Q9 was planned with the room Q8 was given: it waits behind it, as no room.
    expect(queued()).toEqual(['Q8:keep-ahead']);
    expect(useKeepAhead.getState().status).toBe('no-space');
    // Nothing changed: it is not asked again.
    download.mockClear();
    await runKeepAhead();
    expect(download).not.toHaveBeenCalled();
    // A download finished (or went): the room is worth asking about again.
    entries = { 'c1:1:Other': { status: 'downloaded', bytes: 1, totalBytes: 1, manifest: {} } };
    await runKeepAhead();
    expect(queued()).toEqual(['Q8:keep-ahead']);
  });

  it('plans a next book past queued episodes, which make way for it', async () => {
    // 1 GB of room after the reserve, and 1 GB of kept episodes waiting their turn.
    (engine.storageEstimate as jest.Mock).mockResolvedValue({
      scope: 'device',
      capacity: 64 * GB,
      free: 7.4 * GB,
    });
    const waiting = (origin: string) => ({
      'c1:7:Show/1.mp3': {
        status: 'queued',
        origin,
        bytes: 0,
        totalBytes: 0,
        manifest: { book: book('Show/1.mp3', { size: GB }) },
      },
    });
    entries = waiting('episodes');
    await runKeepAhead();
    expect(queued()).toEqual(['B2:keep-ahead', 'B3:keep-ahead']);
    // The listener's own download keeps its room.
    download.mockClear();
    entries = waiting('listener');
    await runKeepAhead();
    expect(queued()).toEqual([]);
    expect(useKeepAhead.getState().status).toBe('no-space');
  });

  it('is idle with nothing loaded', async () => {
    (usePlayer.getState as jest.Mock).mockReturnValue({ nowPlaying: null });
    await runKeepAhead();
    expect(useKeepAhead.getState().status).toBe('idle');
  });

  // Bridge Phase 2d-1: podcast episodes are never kept offline.
  it('is idle while an episode plays', async () => {
    (usePlayer.getState as jest.Mock).mockReturnValue({
      nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'B3', episode: true },
    });
    await runKeepAhead();
    expect(useKeepAhead.getState().status).toBe('idle');
    expect(download).not.toHaveBeenCalled();
  });

  it("skips Up next's episodes, told by their library's kind", async () => {
    queryClient.setQueryData(qk.libraries('c1'), [
      { id: 1, name: 'Books', kind: 'books' },
      { id: 7, name: 'Podcasts', kind: 'podcasts' },
    ]);
    queue = [
      { library_id: 7, path: 'Show/Ep', added_at: '', book: book('Show/Ep') },
      { library_id: 1, path: 'Q8', added_at: '', book: book('Q8') },
    ];
    await runKeepAhead();
    expect(queued()).toContain('Q8:keep-ahead');
    expect(queued()).not.toContain('Show/Ep:keep-ahead');
  });
});

describe('startKeepAhead', () => {
  afterEach(() => jest.useRealTimers());
  // Let a plan that has started finish its awaited reads (React Query settles its
  // fetches on zero-delay timers).
  const drain = async () => {
    for (let i = 0; i < 20; i++) await jest.advanceTimersByTimeAsync(0);
  };

  it('plans once things settle, once per burst of changes, and stops on teardown', async () => {
    jest.useFakeTimers();
    const stop = startKeepAhead();
    expect(client.serverInfo).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(SETTLE_MS);
    await drain();
    expect(download).toHaveBeenCalledTimes(2);

    // Three quick changes to the setting: one plan, SETTLE_MS after the last.
    (queryClient as QueryClient).clear();
    entries = {};
    download.mockClear();
    useSettings.setState({ keepAhead: 1 });
    await jest.advanceTimersByTimeAsync(SETTLE_MS / 2);
    useSettings.setState({ keepAhead: 3 });
    await jest.advanceTimersByTimeAsync(SETTLE_MS / 2);
    useSettings.setState({ keepAhead: 2 });
    await jest.advanceTimersByTimeAsync(SETTLE_MS - 1);
    expect(download).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await drain();
    expect(queued()).toEqual(['B2:keep-ahead', 'B3:keep-ahead']);

    stop();
    download.mockClear();
    useSettings.setState({ keepAhead: 3 });
    await jest.advanceTimersByTimeAsync(SETTLE_MS * 2);
    await drain();
    expect(download).not.toHaveBeenCalled();
  });

  // fe#468: the Downloads page said "downloading" with the Wi-Fi gone.
  describe('what it says once something changes', () => {
    let stop: () => void;
    const slots = () => useKeepAhead.getState().slots.map((s) => `${s.book.path}:${s.state}`);
    beforeEach(async () => {
      jest.useFakeTimers();
      stop = startKeepAhead();
      for (let i = 0; i < 3; i++) {
        await jest.advanceTimersByTimeAsync(SETTLE_MS);
        await drain();
      }
      expect(useKeepAhead.getState().status).toBe('working');
      download.mockClear();
    });
    afterEach(() => stop());

    it('follows the network at once, also while its reads are held, and starts nothing', async () => {
      (queryClient as QueryClient).clear();
      client.serverInfo.mockClear().mockReturnValueOnce(new Promise(() => {}) as never);
      (canAutoDownload as jest.Mock).mockResolvedValue(false);
      const networkChanged = (onNetworkChange as jest.Mock).mock.calls.at(-1)?.[0];
      networkChanged();
      await drain();
      expect(useKeepAhead.getState().status).toBe('waiting');
      expect(slots()).toEqual(['B2:waiting', 'B3:waiting']);
      expect(client.serverInfo).not.toHaveBeenCalled();
      // Its own plan is held for the network: a change since still shows.
      await jest.advanceTimersByTimeAsync(SETTLE_MS);
      await drain();
      expect(client.serverInfo).toHaveBeenCalledTimes(1);
      (canAutoDownload as jest.Mock).mockResolvedValue(true);
      networkChanged();
      await drain();
      expect(useKeepAhead.getState().status).toBe('working');
      expect(download).not.toHaveBeenCalled();
    });

    it('follows the settings at once: fewer books, never, off', async () => {
      useSettings.setState({ keepAhead: 1 });
      await drain();
      expect(slots()).toEqual(['B2:start']);
      useSettings.setState({ autoDownloadNext: 'never' });
      await drain();
      expect(useKeepAhead.getState()).toEqual({ status: 'never', slots: [] });
      useSettings.setState({ keepAhead: 0, autoDownloadNext: 'wifi' });
      await drain();
      expect(useKeepAhead.getState()).toEqual({ status: 'off', slots: [] });
      expect(download).not.toHaveBeenCalled();
    });

    // fe#732: X on a "Waiting for Wi-Fi" row left it on the Downloads page.
    it('drops a planned book at once when it is declined, also while its reads are held', async () => {
      (canAutoDownload as jest.Mock).mockResolvedValue(false);
      (onNetworkChange as jest.Mock).mock.calls.at(-1)?.[0]();
      await drain();
      expect(slots()).toEqual(['B2:waiting', 'B3:waiting']);
      (queryClient as QueryClient).clear();
      client.serverInfo.mockReturnValueOnce(new Promise(() => {}) as never);
      await jest.advanceTimersByTimeAsync(SETTLE_MS);
      await drain();
      const cancelled = new Set<string>();
      (isDeclined as jest.Mock).mockImplementation((_c, _l, path) => cancelled.has(path));
      const decline = (path: string) => {
        cancelled.add(path);
        (onDeclined as jest.Mock).mock.calls.at(-1)?.[0]();
      };
      decline('B2');
      expect(slots()).toEqual(['B2:declined', 'B3:waiting']);
      expect(useKeepAhead.getState().status).toBe('waiting');
      decline('B3');
      expect(slots()).toEqual(['B2:declined', 'B3:declined']);
      expect(useKeepAhead.getState().status).toBe('declined');
      // A book that was not planned changes nothing.
      const before = useKeepAhead.getState();
      decline('Other');
      expect(useKeepAhead.getState()).toBe(before);
      // Back on Wi-Fi it is still declined.
      (canAutoDownload as jest.Mock).mockResolvedValue(true);
      (onNetworkChange as jest.Mock).mock.calls.at(-1)?.[0]();
      await drain();
      expect(slots()).toEqual(['B2:declined', 'B3:declined']);
      expect(download).not.toHaveBeenCalled();
    });

    it('plans again once a book is declined, for the one it leaves room for', async () => {
      (engine.storageEstimate as jest.Mock).mockResolvedValue({
        scope: 'device',
        capacity: 10 * GB,
        free: GB + 150 * 1024 ** 2,
      });
      await jest.advanceTimersByTimeAsync(SETTLE_MS);
      download.mockClear();
      (isDeclined as jest.Mock).mockImplementation((_c, _l, path) => path === 'B2');
      (onDeclined as jest.Mock).mock.calls.at(-1)?.[0]();
      expect(download).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(SETTLE_MS);
      await drain();
      expect(queued()).toEqual(['B3:keep-ahead']);
    });

    it('says nothing of the books after another one than is loaded now', async () => {
      (usePlayer.getState as jest.Mock).mockReturnValue({
        nowPlaying: { connectionId: 'c1', libraryId: 1, path: 'B4' },
      });
      (canAutoDownload as jest.Mock).mockResolvedValue(false);
      (onNetworkChange as jest.Mock).mock.calls.at(-1)?.[0]();
      await drain();
      expect(useKeepAhead.getState().status).toBe('working');
    });
  });

  // fe#732: the store asks the network rule once, as a book starts, and a next book's turn in
  // the queue passes it by on mobile data.
  describe('a next book started on mobile data', () => {
    let stop: () => void;
    const settle = async () => {
      await jest.advanceTimersByTimeAsync(SETTLE_MS);
      await drain();
    };
    const network = async (allowed: boolean) => {
      (canAutoDownload as jest.Mock).mockResolvedValue(allowed);
      (onNetworkChange as jest.Mock).mock.calls.at(-1)?.[0]();
      await settle();
    };
    const load = async (path: string | null) => {
      const prev = usePlayer.getState();
      const next = { nowPlaying: path ? { connectionId: 'c1', libraryId: 1, path } : null };
      (usePlayer.getState as jest.Mock).mockReturnValue(next);
      (usePlayer.subscribe as jest.Mock).mock.calls.at(-1)?.[0](next, prev);
      await settle();
    };
    const hold = (path: string, status: string, origin = 'keep-ahead') => {
      entries[`c1:1:${path}`] = { status, origin, bytes: 0, totalBytes: 1, manifest: {} } as never;
    };
    beforeEach(async () => {
      jest.useFakeTimers();
      useSettings.setState({ keepAhead: 1 });
      stop = startKeepAhead();
      await settle();
      await settle();
      await network(false);
      download.mockReset().mockResolvedValue('queued');
      await load('B2');
      expect(queued()).toEqual([]);
    });
    afterEach(() => stop());

    it('is downloaded first once the rule allows it, and asked no more once it is here', async () => {
      await network(true);
      expect(queued()).toEqual(['B2:keep-ahead', 'B3:keep-ahead']);
      // Its turn came on mobile data again: dropped, so asked once more.
      await network(false);
      await network(true);
      expect(queued().filter((b) => b === 'B2:keep-ahead')).toHaveLength(2);
      for (const path of ['B2', 'B3']) hold(path, 'downloaded');
      await network(true);
      // Gone since (its room was wanted): not fetched again.
      delete entries['c1:1:B2'];
      download.mockClear();
      await network(true);
      expect(queued()).toEqual([]);
    });

    it.each(['queued', 'downloading'])('is left alone while it is %s', async (status) => {
      hold('B2', status);
      await network(true);
      expect(queued()).toEqual(['B3:keep-ahead']);
      // Passed by after all.
      delete entries['c1:1:B2'];
      await network(true);
      expect(queued()).toContain('B2:keep-ahead');
    });

    it('stays as it is on mobile data, and with automatic downloads on Never', async () => {
      await network(false);
      useSettings.setState({ autoDownloadNext: 'never' });
      await network(true);
      expect(queued()).toEqual([]);
    });

    it('does not start when the Wi-Fi goes again while its item is read', async () => {
      (queryClient as QueryClient).clear();
      client.item.mockClear();
      // The page's status, then the plan, then the start.
      (canAutoDownload as jest.Mock)
        .mockResolvedValue(false)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true);
      (onNetworkChange as jest.Mock).mock.calls.at(-1)?.[0]();
      await settle();
      expect(client.item).toHaveBeenCalledWith(1, 'B2', expect.anything());
      expect(queued()).toEqual([]);
    });

    it('is not started again once the listener cancelled or removed it', async () => {
      (isDeclined as jest.Mock).mockImplementation((_c, _l, path: string) => path === 'B2');
      await network(true);
      expect(queued()).toEqual(['B3:keep-ahead']);
    });

    it('is not retried after its download failed', async () => {
      hold('B2', 'error');
      await network(true);
      delete entries['c1:1:B2'];
      await network(true);
      expect(queued()).not.toContain('B2:keep-ahead');
    });

    it('is asked about again, before the next ones, once room may have come free', async () => {
      const refuse = (paths: string[]) =>
        download.mockImplementation(async (_c, _l, item: Book) =>
          paths.includes(item.rel_path) ? 'no-space' : 'queued',
        );
      hold('Full', 'downloaded'); // the marks for room outlive a test, for this registry
      refuse(['B2', 'B3']);
      await network(true);
      expect(queued()).toEqual(['B2:keep-ahead', 'B3:keep-ahead']);
      // Nothing freed room: neither is asked about.
      download.mockClear();
      await network(true);
      expect(queued()).toEqual([]);
      hold('Other', 'downloaded');
      refuse([]);
      await network(true);
      expect(queued()).toEqual(['B2:keep-ahead', 'B3:keep-ahead']);
    });

    it('is not started again once cancelled or removed, room or not', async () => {
      hold('Full 2', 'downloaded');
      download.mockResolvedValue('no-space');
      await network(true);
      expect(queued()).toContain('B2:keep-ahead');
      (isDeclined as jest.Mock).mockImplementation((_c, _l, path: string) => path === 'B2');
      hold('Other', 'downloaded');
      download.mockClear();
      await network(true);
      expect(queued()).toEqual(['B3:keep-ahead']);
    });

    it('is left alone once another book plays', async () => {
      await load(null);
      await load('B5');
      await network(true);
      expect(queued()).toEqual([]);
    });

    it('is still asked about when the same book is loaded again', async () => {
      await load(null);
      await load('B2');
      await network(true);
      expect(queued()).toContain('B2:keep-ahead');
    });

    it('is left alone once it is finished', async () => {
      progress = [{ library_id: 1, path: 'B2', finished: true }];
      (queryClient as QueryClient).clear();
      await network(true);
      expect(queued()).toEqual(['B3:keep-ahead']);
    });
  });

  // Another Wi-Fi or a VPN reads as the same network (`onNetworkChange` says nothing).
  it('plans again once the server of the loaded book answers after it was down', async () => {
    jest.useFakeTimers();
    client.serverInfo.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const stop = startKeepAhead();
    const back = async (cid: string) => {
      useReachability.setState({ online: { [cid]: false } });
      noteSuccess(cid);
      await jest.advanceTimersByTimeAsync(SETTLE_MS);
      await drain();
    };
    await jest.advanceTimersByTimeAsync(SETTLE_MS);
    await drain();
    expect(useKeepAhead.getState().status).toBe('unknown');
    await back('c2');
    expect(queued()).toEqual([]);
    await back('c1');
    expect(queued()).toEqual(['B2:keep-ahead', 'B3:keep-ahead']);
    stop();
  });

  it("plans again when the launch's offline check says this browser keeps nothing", async () => {
    jest.useFakeTimers();
    const stop = startKeepAhead();
    // The first plan, and the one its queue read asks for, settled.
    for (let i = 0; i < 3; i++) {
      await jest.advanceTimersByTimeAsync(SETTLE_MS);
      await drain();
    }
    expect(useKeepAhead.getState().status).toBe('working');

    // The check answers after the registry was read: the books it was starting are refused.
    const state = { supported: false, hydrated: true, entries, download };
    (useDownloads.getState as jest.Mock).mockImplementation(() => state);
    const registryChanged = (useDownloads.subscribe as jest.Mock).mock.calls.at(-1)?.[0];
    registryChanged(state, { ...state, supported: true });
    await jest.advanceTimersByTimeAsync(SETTLE_MS);
    await drain();
    expect(useKeepAhead.getState().status).toBe('idle');
    stop();
  });
});
