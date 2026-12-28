import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';

import type { ApiClient } from '@/api/client';
import type { Book, BookFile, ChaptersResponse } from '@/api/types';
import type { KeptReadalong, RefusedReadalong } from '@/downloads/readalong-file';
import type { DownloadEntry, DownloadManifest, DownloadOrigin } from '@/downloads/types';

// The store resolves its file storage from './engine' (Metro picks the per-platform
// impl) and reads `engine.supported` at import time. Mock it with a fully-featured
// fake so we drive relocateEntry / hydrate / the download queue without a device.
// Every method now leads with `connectionId` (per-server scoping); `localUri` echoes
// its inputs so a test can read back exactly what filename the store derived for each
// file (the only way to observe the private `fileName`/`relocateEntry` helpers). The
// mock object must live inside the factory (babel hoists jest.mock above the imports,
// so an outer const isn't initialised yet when the store first requires it); we read
// it back via require() below.
jest.mock('@/downloads/engine', () => ({
  engine: {
    supported: true,
    localUri: jest.fn(
      (connectionId: string, libraryId: number, path: string, name: string) =>
        `live:${connectionId}:${libraryId}:${path}:${name}`,
    ),
    fileExists: jest.fn(async (_uri: string) => true),
    removeBook: jest.fn(async (_cid: string, _libraryId: number, _path: string) => {}),
    downloadFile: jest.fn(),
    storageEstimate: jest.fn(async () => null),
    verify: undefined,
    probe: undefined,
    totalBytesUsed: jest.fn(async () => 0),
    // iOS's rename of an old `<i>.mka` (set per test; the web engine has none).
    renameFile: undefined,
    removeFile: jest.fn(
      async (_cid: string, _libraryId: number, _path: string, _name: string) => {},
    ),
    // The offline companion's payload file (its IO goes through offline-meta, mocked
    // below); only its presence gates keeping metadata.
    writeText: jest.fn(async () => true),
  },
}));

// The offline companion (offline-meta.ts has its own tests): the store's part is WHEN it
// keeps, restores and fills in a book's metadata, observed through these fakes.
const mockCapture = jest.fn(async (_e: DownloadEntry): Promise<unknown> => null);
const mockWriteMeta = jest.fn(async (_e: DownloadEntry, _p: unknown) => true);
const mockReadMeta = jest.fn(async (_e: DownloadEntry): Promise<unknown> => null);
const mockRemoveMeta = jest.fn(async (_e: DownloadEntry) => {});
const mockSeedMeta = jest.fn();
const mockSeedServer = jest.fn();
const mockSeedQuery = jest.fn();
const mockHasMetadata = jest.fn(async (_cid: string) => true);
const mockCanMatch = jest.fn((_e: DownloadEntry) => true);
const mockSaveSnapshot = jest.fn(async (..._a: unknown[]) => {});
const mockRelease = jest.fn();
// The session has read its connections unless a test says otherwise (`resumeEpisodeWaits`
// waits for that).
const mockSessionReady = jest.fn(async () => {});
// Each connection's kept `/server` answer (server-snapshots.test.ts): the store only
// carries over the one an old payload file holds.
jest.mock('@/api/server-snapshots', () => ({
  seedServerSnapshot: (...a: unknown[]) => mockSeedServer(...a),
  saveServerSnapshot: (...a: unknown[]) => mockSaveSnapshot(...a),
}));
jest.mock('@/downloads/offline-meta', () => ({
  canMatch: (e: DownloadEntry) => mockCanMatch(e),
  captureOfflineMeta: (e: DownloadEntry) => mockCapture(e),
  writeOfflineMeta: (e: DownloadEntry, p: unknown) => mockWriteMeta(e, p),
  readOfflineMeta: (e: DownloadEntry) => mockReadMeta(e),
  removeOfflineMeta: (e: DownloadEntry) => mockRemoveMeta(e),
  seedOfflineMeta: (...a: unknown[]) => mockSeedMeta(...a),
  seedQuery: (...a: unknown[]) => mockSeedQuery(...a),
  serverHasMetadata: (cid: string) => mockHasMetadata(cid),
  whenSessionReady: () => mockSessionReady(),
  releaseOfflineBook: (...a: unknown[]) => mockRelease(...a),
}));

// The app reader's cached EPUB (ebook-file.native.ts has its own tests): a download takes
// it instead of fetching the book again.
const mockCachedEbook = jest.fn(async (_ref: unknown): Promise<string | null> => null);
jest.mock('@/reader/ebook-file', () => ({
  cachedEbookUri: (ref: unknown) => mockCachedEbook(ref),
}));

// A download's read-along map (readalong-file.ts has its own tests): the store's part is
// WHEN it fetches, keeps and drops one. The pure rules are the real ones.
const mockFetchReadalong = jest.fn(
  async (..._a: unknown[]): Promise<KeptReadalong | RefusedReadalong | undefined> => undefined,
);
/** A map the download kept, as `fetchReadalongFile` resolves it. */
const keptMap = (generatedAt: string, ebookSha256 = 'sha-1', bytes = 300): KeptReadalong => ({
  generatedAt,
  ebookSha256,
  bytes,
});
const mockRemoveReadalong = jest.fn(async (_ref: unknown) => {});
jest.mock('@/downloads/readalong-file', () => ({
  ...jest.requireActual('@/downloads/readalong-file'),
  fetchReadalongFile: (...a: unknown[]) => mockFetchReadalong(...a),
  removeReadalongFile: (ref: unknown) => mockRemoveReadalong(ref),
  readReadalongFile: jest.fn(async () => null),
}));

// The wait for an episode its server must fetch first (episode-ready.ts has its own tests):
// the store's part is what it does as the wait moves, driven through the hooks it hands in.
type MockWait = {
  ref: { key: string; connectionId: string; libraryId: number; path: string };
  hooks: { onStatus: (s: unknown) => void; onEnd: (e: unknown) => void };
  opts: { retry?: boolean } | undefined;
};
const mockWaits: MockWait[] = [];
const mockStopWaiting = jest.fn();
jest.mock('@/downloads/episode-ready', () => ({
  waitForEpisode: (ref: MockWait['ref'], hooks: MockWait['hooks'], opts?: MockWait['opts']) =>
    mockWaits.push({ ref, hooks, opts }),
  stopWaiting: (key: string) => mockStopWaiting(key),
  isWaiting: () => false,
}));

// The launch's restore waits for the JS thread to be idle: here, the next turn.
(globalThis as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback = (cb) =>
  setTimeout(cb, 0);

// The connection-clients seam: runOne resolves each entry's own client via resolveClient.
jest.mock('@/api/connection-clients', () => ({
  resolveClient: jest.fn(() => null),
}));

// The store registers an onConnectionRemoved purge at import time.
jest.mock('@/stores/session', () => ({
  onConnectionRemoved: jest.fn(() => () => {}),
}));

// The network rule an automatic episode download is asked again once its wait ends.
const mockCanAutoDownload = jest.fn(async (_mode: string) => true);
jest.mock('@/lib/network', () => ({
  canAutoDownload: (mode: string) => mockCanAutoDownload(mode),
}));

// Avoid pulling the real React Query client / hooks graph into the unit test.
// `getQueryData` answers the web transcode guard's cached `/server` read.
const mockGetQueryData = jest.fn((..._a: unknown[]): unknown => undefined);
// The full item/chapters lookup of a list-shape book on web (by query key).
const mockFetchQuery = jest.fn((_o: { queryKey: unknown[] }): Promise<unknown> =>
  Promise.reject(new Error('not mocked')),
);
// The read that always settles, offline included (hooks.test.ts covers it): the same fake
// fetch, recorded on its own so a test can tell which read was asked.
const mockFetchFailFast = jest.fn((o: { queryKey: unknown[] }) => mockFetchQuery(o));
// The query cache's listeners (`startChapterRefresh` subscribes one).
const mockCacheListeners = new Set<(event: unknown) => void>();
jest.mock('@/api/provider', () => ({
  queryClient: {
    getQueryCache: () => ({
      subscribe: (l: (event: unknown) => void) => {
        mockCacheListeners.add(l);
        return () => mockCacheListeners.delete(l);
      },
    }),
    setQueryData: jest.fn(),
    invalidateQueries: jest.fn(),
    getQueryData: (...a: unknown[]) => mockGetQueryData(...a),
    fetchQuery: (o: { queryKey: unknown[] }) => mockFetchQuery(o),
  },
}));
/** A server answer landing in the query cache under `queryKey` (`manual`: the store's own
 * seed), as the cache's listeners see it. */
function emitAnswer(queryKey: unknown[], data: unknown, manual?: boolean) {
  for (const l of mockCacheListeners) {
    l({ type: 'updated', query: { queryKey }, action: { type: 'success', data, manual } });
  }
}
// The show's cached episode lists (its own tests): what a fetched episode marks them with.
const mockMarkEpisodeGone = jest.fn();
const mockMarkEpisodeOnServer = jest.fn();
jest.mock('@/api/podcast-cache', () => ({
  markEpisodeGone: (...a: unknown[]) => mockMarkEpisodeGone(...a),
  markEpisodeOnServer: (...a: unknown[]) => mockMarkEpisodeOnServer(...a),
}));
const mockFetchServerProgress = jest.fn(async (..._a: unknown[]): Promise<unknown> => null);
jest.mock('@/api/hooks', () => ({
  useSavedProgress: () => undefined,
  fetchServerProgress: (...a: unknown[]) => mockFetchServerProgress(...a),
  cachedCapability: (cid: string, flag: string) => {
    const info = mockGetQueryData(['server', cid]) as
      { capabilities: Record<string, boolean> } | undefined;
    return info ? !!info.capabilities[flag] : undefined;
  },
  cachedShowTitle: (cid: string, lib: number, showPath: string | undefined) => {
    const shows = mockGetQueryData(['podcastShows', cid, lib]) as
      { path: string; title: string }[] | undefined;
    return shows?.find((s) => s.path === showPath)?.title || undefined;
  },
  qk: {
    item: (cid: string, lib: number, path: string) => ['item', cid, lib, path],
    progress: (cid: string, lib: number, path: string) => ['progress', cid, lib, path],
    chapters: (cid: string, lib: number, path: string) => ['chapters', cid, lib, path],
    bookMeta: (cid: string, lib: number, path: string) => ['bookMeta', cid, lib, path],
    server: (cid: string) => ['server', cid],
    podcastShows: (cid: string, lib: number) => ['podcastShows', cid, lib],
    podcastFetch: (cid: string, lib: number, path: string) => ['podcastFetch', cid, lib, path],
    podcastEpisodesOfLibrary: (cid: string, lib: number) => ['podcastEpisodes', cid, lib],
    podcastEpisodesOfShow: (cid: string, lib: number, show: string) => [
      'podcastEpisodes',
      cid,
      lib,
      show,
    ],
  },
  fetchFailFast: (o: { queryKey: unknown[] }) => mockFetchFailFast(o),
  itemQuery: (cid: string, _c: unknown, lib: number, path: string) => ({
    queryKey: ['item', cid, lib, path],
  }),
  chaptersQuery: (cid: string, _c: unknown, lib: number, path: string) => ({
    queryKey: ['chapters', cid, lib, path],
  }),
  // The real helper's reading of `qk.chapters` / `qk.item` (hooks.test.ts covers it).
  bookKeyParts: ([k, cid, libraryId, path]: unknown[], kind: string) =>
    k === kind ? { cid, libraryId, path } : null,
}));

// Imported after the mocks so the store binds to the fakes above.
/* eslint-disable import/first */
import { resolveClient } from '@/api/connection-clients';
import { splitDownloads } from '@/downloads/downloads-view';
import { engine } from '@/downloads/engine';
import {
  downloadBookLength,
  downloadEndsBefore,
  isKeptOffline,
  isPartChapters,
  refreshKeptMeta,
} from '@/downloads/kept-offline';
import { bookFileSpecs } from '@/playback/book-queue';
import { readMirror } from '@/playback/progress-sync';
import {
  downloadedCountFor,
  downloadedEntryOf,
  downloadKey,
  adoptStartedChapters,
  isDeclined,
  onDeclined,
  refreshedChapters,
  reviveEntry,
  startChapterRefresh,
  startItemRefresh,
  useDownloadedCoverUri,
  useDownloadedEbook,
  useDownloadedReadalong,
  useDownloadEntry,
  useDownloadProgress,
  useDownloads,
  useDownloadState,
  useIsDownloaded,
} from '@/downloads/store';
import { onConnectionRemoved } from '@/stores/session';
import { useSettings } from '@/stores/settings';
/* eslint-enable import/first */

// Typed handle to the mocked engine's jest.fn members.
const mockEngine = engine as unknown as {
  supported: boolean;
  localUri: jest.Mock | undefined;
  fileExists: jest.Mock;
  removeBook: jest.Mock;
  downloadFile: jest.Mock;
  storageEstimate: jest.Mock;
  verify: ((uri: string) => Promise<boolean>) | undefined;
  probe: (() => Promise<boolean>) | undefined;
  renameFile: jest.Mock | undefined;
  removeFile: jest.Mock;
  copyFile: jest.Mock | undefined;
};

const mockResolveClient = resolveClient as jest.Mock;

// The purge callback the store registered at import (captured before clearAllMocks): the
// last one, after the progress mirror's own (the store imports progress-sync first).
const removalCleanup = (onConnectionRemoved as jest.Mock).mock.calls.at(-1)?.[0] as (
  id: string,
) => Promise<void>;

// The default localUri implementation (restored between tests after any override).
const defaultLocalUri = (connectionId: string, libraryId: number, path: string, name: string) =>
  `live:${connectionId}:${libraryId}:${path}:${name}`;

const KEY = 'audiosilo.downloads';

// The platform a test starts on (tests that pick one get it back in beforeEach).
const defaultOS = Platform.OS;

function makeBook(p: Partial<Book> = {}): Book {
  return {
    id: 1,
    library_id: 2,
    rel_path: 'A/Book',
    is_folder: true,
    title: 'A Book',
    author: 'Author',
    series: '',
    series_index: 0,
    narrator: '',
    duration: 0,
    format: 'mp3',
    size: 0,
    ...p,
  };
}

/** A book of three 100-byte files, `A/Book/00.mp3` to `02.mp3`. */
function threeFileBook(): Book {
  return makeBook({
    files: [0, 1, 2].map((i) => ({
      rel_path: `A/Book/0${i}.mp3`,
      seq: i,
      duration: 60,
      format: 'mp3',
      size: 100,
    })),
  });
}

function downloadedEntry(p: Partial<DownloadEntry> = {}): DownloadEntry {
  const book = makeBook();
  const manifest: DownloadManifest = {
    book,
    chapters: null,
    files: [
      { relPath: 'A/Book/01.mp3', localUri: 'stale:01' },
      { relPath: 'A/Book/02.mp3', localUri: 'stale:02' },
    ],
    coverUri: 'stale:cover',
    savedAt: '2026-01-01T00:00:00Z',
  };
  return {
    connectionId: 'c1',
    libraryId: 2,
    path: 'A/Book',
    title: 'A Book',
    status: 'downloaded',
    progress: 1,
    bytes: 0,
    totalBytes: 0,
    manifest,
    ...p,
  };
}

async function seed(registry: Record<string, DownloadEntry>) {
  await AsyncStorage.setItem(KEY, JSON.stringify(registry));
}

async function readPersisted(): Promise<Record<string, DownloadEntry>> {
  const raw = await AsyncStorage.getItem(KEY);
  return raw ? (JSON.parse(raw) as Record<string, DownloadEntry>) : {};
}

/** Let a save of the registry land: it reads the stored registry under its lock first
 * (promises only, so it lands under fake timers too). */
async function saved(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(async () => {
  await AsyncStorage.clear();
  jest.clearAllMocks();
  // Reset to the default (well-behaved) engine behaviour between tests. A prior test
  // may have replaced localUri with undefined (the web no-op case), so re-install it.
  mockEngine.supported = true;
  mockEngine.localUri = jest.fn(defaultLocalUri);
  mockEngine.fileExists.mockResolvedValue(true);
  mockEngine.removeBook.mockResolvedValue(undefined);
  // clearAllMocks keeps implementations: a test's downloadFile must not reach the next.
  mockEngine.downloadFile.mockReset();
  mockEngine.verify = undefined;
  mockEngine.probe = undefined;
  mockEngine.renameFile = undefined;
  mockEngine.removeFile.mockReset().mockResolvedValue(undefined);
  mockEngine.copyFile = undefined;
  mockCachedEbook.mockReset().mockResolvedValue(null);
  Platform.OS = defaultOS;
  // Reset the connection-clients seam so a per-test override can't leak.
  mockResolveClient.mockReset().mockReturnValue(null);
  mockCapture.mockReset().mockResolvedValue(null);
  mockWriteMeta.mockReset().mockResolvedValue(true);
  mockReadMeta.mockReset().mockResolvedValue(null);
  mockHasMetadata.mockReset().mockResolvedValue(true);
  mockCanMatch.mockReset().mockReturnValue(true);
  mockFetchReadalong.mockReset().mockResolvedValue(undefined);
  mockGetQueryData.mockReset().mockReturnValue(undefined);
  // Clear any entries leaked from a prior test (the store is a module singleton).
  useDownloads.setState({ entries: {}, hydrated: false, supported: true });
});

describe('downloadKey', () => {
  it('composes (connectionId, libraryId, path)', () => {
    expect(downloadKey('c1', 2, 'A/Book')).toBe('c1:2:A/Book');
  });

  it('scopes the same (libraryId, path) separately per connection', () => {
    expect(downloadKey('c1', 2, 'A/Book')).not.toBe(downloadKey('c2', 2, 'A/Book'));
  });
});

describe('downloadedCountFor', () => {
  it('counts only fully-downloaded entries belonging to the connection', () => {
    const entries = {
      [downloadKey('c1', 2, 'A')]: downloadedEntry({ path: 'A' }),
      [downloadKey('c1', 2, 'B')]: downloadedEntry({ path: 'B', status: 'downloading' }),
      [downloadKey('c2', 2, 'A')]: downloadedEntry({ connectionId: 'c2' }),
    };
    expect(downloadedCountFor(entries, 'c1')).toBe(1);
    expect(downloadedCountFor(entries, 'c2')).toBe(1);
    expect(downloadedCountFor(entries, 'c3')).toBe(0);
  });
});

describe('downloadedEntryOf', () => {
  it("answers a book's entry only once it is fully downloaded, on its own connection", () => {
    const a = downloadedEntry({ path: 'A' });
    useDownloads.setState({
      entries: {
        [downloadKey('c1', 2, 'A')]: a,
        [downloadKey('c1', 2, 'B')]: downloadedEntry({ path: 'B', status: 'downloading' }),
      },
    });
    expect(downloadedEntryOf({ connectionId: 'c1', libraryId: 2, path: 'A' })).toBe(a);
    expect(downloadedEntryOf({ connectionId: 'c1', libraryId: 2, path: 'B' })).toBeUndefined();
    expect(downloadedEntryOf({ connectionId: 'c2', libraryId: 2, path: 'A' })).toBeUndefined();
    useDownloads.setState({ entries: {} });
  });
});

describe('useDownloadedEbook', () => {
  it("answers a finished download's EPUB, never an unfinished one's or an empty uri", async () => {
    const withEbook = (p: Partial<DownloadEntry>, ebookUri: string) => {
      const e = downloadedEntry(p);
      return { ...e, manifest: { ...e.manifest, ebookUri } };
    };
    useDownloads.setState({
      entries: {
        [downloadKey('c1', 2, 'A')]: withEbook({ path: 'A' }, 'file:///d/A/book.epub'),
        [downloadKey('c1', 2, 'B')]: withEbook({ path: 'B', status: 'downloading' }, 'x'),
        [downloadKey('c1', 2, 'C')]: withEbook({ path: 'C' }, ''),
        [downloadKey('c1', 2, 'D')]: downloadedEntry({ path: 'D' }),
      },
    });
    const uri = async (path: string) =>
      (await renderHook(() => useDownloadedEbook('c1', 2, path))).result.current;
    expect(await uri('A')).toBe('file:///d/A/book.epub');
    for (const path of ['B', 'C', 'D', 'E']) expect(await uri(path)).toBeUndefined();
    useDownloads.setState({ entries: {} });
  });
});

describe('the narrow download selectors', () => {
  const key = downloadKey('c1', 2, 'A/Book');
  const patch = (p: Partial<DownloadEntry>) =>
    act(async () => {
      const s = useDownloads.getState();
      useDownloads.setState({ entries: { ...s.entries, [key]: { ...s.entries[key], ...p } } });
    });

  afterEach(() => useDownloads.setState({ entries: {} }));

  it('re-render nothing on progress ticks, and update when the download finishes', async () => {
    useDownloads.setState({
      entries: { [key]: downloadedEntry({ status: 'downloading', progress: 0.1, bytes: 10 }) },
    });
    const renders = { status: 0, cover: 0, entry: 0 };
    const status = await renderHook(() => {
      renders.status++;
      return useIsDownloaded('c1', 2, 'A/Book');
    });
    const cover = await renderHook(() => {
      renders.cover++;
      return useDownloadedCoverUri('c1', 2, 'A/Book');
    });
    // The control: a subscriber of the whole entry sees every tick.
    await renderHook(() => {
      renders.entry++;
      return useDownloadEntry('c1', 2, 'A/Book');
    });
    expect(status.result.current).toBe(false);
    expect(cover.result.current).toBeNull();
    const before = { ...renders };

    for (const progress of [0.2, 0.4, 0.6]) await patch({ progress, bytes: progress * 100 });
    expect(renders.entry).toBe(before.entry + 3);
    expect(renders.status).toBe(before.status);
    expect(renders.cover).toBe(before.cover);

    await patch({ status: 'downloaded', progress: 1 });
    expect(status.result.current).toBe(true);
    expect(cover.result.current).toBe('stale:cover');
    expect(renders.status).toBe(before.status + 1);
    expect(renders.cover).toBe(before.cover + 1);
  });

  // frontend#187: a book's actions menu (useDownloadControls) reads the state only, so a
  // downloading book's menus stay still; the progress line reads the numbers.
  it('split the state from the progress: only the progress re-renders per tick', async () => {
    useDownloads.setState({
      entries: { [key]: downloadedEntry({ status: 'downloading', progress: 0.1, bytes: 10 }) },
    });
    const renders = { state: 0, progress: 0 };
    const state = await renderHook(() => {
      renders.state++;
      return useDownloadState('c1', 2, 'A/Book');
    });
    const numbers = await renderHook(() => {
      renders.progress++;
      return useDownloadProgress('c1', 2, 'A/Book');
    });
    expect(state.result.current).toEqual({ status: 'downloading', failure: undefined });
    const before = { ...renders };

    for (const progress of [0.2, 0.4, 0.6]) await patch({ progress, bytes: progress * 100 });
    expect(renders.state).toBe(before.state);
    expect(renders.progress).toBe(before.progress + 3);
    expect(numbers.result.current).toMatchObject({ progress: 0.6, bytes: 60 });

    const full = { kind: 'storage', kept: 0 } as const;
    await patch({ status: 'error', error: 'Disk full', failure: full });
    expect(state.result.current).toEqual({ status: 'error', failure: full });
    expect(renders.state).toBe(before.state + 1);
  });

  it('answer no state and zero progress for a book with no download', async () => {
    expect((await renderHook(() => useDownloadState('c1', 2, 'None'))).result.current).toEqual({
      status: undefined,
      failure: undefined,
    });
    expect((await renderHook(() => useDownloadProgress('c1', 2, 'None'))).result.current).toEqual({
      progress: 0,
      bytes: 0,
      totalBytes: 0,
    });
  });

  it('answer false and null for a book with no download or one that failed', async () => {
    useDownloads.setState({ entries: { [key]: downloadedEntry({ status: 'error' }) } });
    expect((await renderHook(() => useIsDownloaded('c1', 2, 'A/Book'))).result.current).toBe(false);
    expect((await renderHook(() => useDownloadedCoverUri('c1', 2, 'A/Book'))).result.current).toBe(
      null,
    );
    expect((await renderHook(() => useIsDownloaded('c2', 2, 'A/Book'))).result.current).toBe(false);
  });
});

describe('relocateEntry (via hydrate)', () => {
  it('rewrites each saved file uri to engine.localUri(cid, libraryId, path, fileName(i, relPath)) and the cover to cover.jpg', async () => {
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: downloadedEntry() });

    await useDownloads.getState().hydrate();

    const e = useDownloads.getState().entries[key];
    expect(e).toBeDefined();
    // fileName(0, 'A/Book/01.mp3') === '0.mp3'; fileName(1, '…/02.mp3') === '1.mp3'.
    expect(e.manifest.files.map((f) => f.localUri)).toEqual([
      'live:c1:2:A/Book:0.mp3',
      'live:c1:2:A/Book:1.mp3',
    ]);
    // The cover is always re-resolved to the fixed 'cover.jpg' name.
    expect(e.manifest.coverUri).toBe('live:c1:2:A/Book:cover.jpg');
    // relPaths are preserved (only the absolute uri is rewritten).
    expect(e.manifest.files.map((f) => f.relPath)).toEqual(['A/Book/01.mp3', 'A/Book/02.mp3']);
  });

  it('is a no-op when engine.localUri is undefined (web)', async () => {
    // Web: localUri stable cache key, not a path → no relocation.
    mockEngine.localUri = undefined;
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: downloadedEntry() });

    await useDownloads.getState().hydrate();

    const e = useDownloads.getState().entries[key];
    expect(e.manifest.files.map((f) => f.localUri)).toEqual(['stale:01', 'stale:02']);
    expect(e.manifest.coverUri).toBe('stale:cover');
  });

  it('leaves a null cover null after relocation', async () => {
    const entry = downloadedEntry();
    entry.manifest.coverUri = null;
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: entry });

    await useDownloads.getState().hydrate();

    expect(useDownloads.getState().entries[key].manifest.coverUri).toBeNull();
  });
});

/** Hydrate one entry with these files and return the relocated uris. */
async function relocated(files: { relPath: string; localUri: string }[]): Promise<string[]> {
  const entry = downloadedEntry();
  entry.manifest.files = files;
  entry.manifest.coverUri = null;
  const key = downloadKey('c1', 2, 'A/Book');
  await seed({ [key]: entry });
  await useDownloads.getState().hydrate();
  return useDownloads.getState().entries[key]?.manifest.files.map((f) => f.localUri) ?? [];
}

describe('fileName extension handling (observed via the relocated uri)', () => {
  // The relocated uri is `live:<cid>:<lib>:<path>:<fileName(i, relPath)>`, so the
  // segment after the last ':' is exactly what `fileName` produced for that file.
  async function relocatedNameFor(relPath: string): Promise<string> {
    const [uri = ''] = await relocated([{ relPath, localUri: 'stale' }]);
    return uri.slice(uri.lastIndexOf(':') + 1);
  }

  it("keeps the extension when the dot is after the last slash ('A/B/track.mp3' → '0.mp3')", async () => {
    expect(await relocatedNameFor('A/B/track.mp3')).toBe('0.mp3');
  });

  it("yields just the index for a dotless name ('noext' → '0')", async () => {
    expect(await relocatedNameFor('noext')).toBe('0');
  });

  it('adds no extension when the only dot is in a parent dir, not the filename', async () => {
    // 'a.b/track' - the dot precedes the last slash, so it is not an extension.
    expect(await relocatedNameFor('a.b/track')).toBe('0');
  });

  it("names a Matroska file '.mp3' on iOS only (AVFoundation goes by the extension)", async () => {
    Platform.OS = 'ios';
    expect(await relocatedNameFor('A/B/track.mka')).toBe('0.mp3');
    expect(await relocatedNameFor('A/B/TRACK.MKA')).toBe('0.mp3');
    // Media3 sniffs the bytes and the web goes by Content-Type: raw Matroska keeps its name.
    for (const os of ['android', 'web'] as const) {
      Platform.OS = os;
      expect(await relocatedNameFor('A/B/track.mka')).toBe('0.mka');
    }
  });

  it('leaves every other extension as it is', async () => {
    for (const os of ['ios', 'android'] as const) {
      Platform.OS = os;
      expect(await relocatedNameFor('A/B/track.m4b')).toBe('0.m4b');
      expect(await relocatedNameFor('A/B/track.MP3')).toBe('0.MP3');
      expect(await relocatedNameFor('A/B/track.flac')).toBe('0.flac');
    }
  });
});

describe('relocateEntry keeps a saved file its own name', () => {
  // A real engine's uri ends in `/<name>` (the default fake's `:<name>` does not), so a
  // second hydrate reads the persisted name back as a device's would.
  const fileUri = (c: string, l: number, p: string, n: string) =>
    `file:///root/${c}/${l}/${encodeURIComponent(p)}/${n}`;
  const at = (name: string) => fileUri('c1', 2, 'A/Book', name);
  const key = downloadKey('c1', 2, 'A/Book');
  const uris = () => useDownloads.getState().entries[key]?.manifest.files.map((f) => f.localUri);
  async function hydrateAgain() {
    useDownloads.setState({ entries: {}, hydrated: false });
    await useDownloads.getState().hydrate();
  }

  /** Files on "disk", which `fileExists` and `renameFile` act on. */
  let disk: Set<string>;
  function onDisk(...names: string[]) {
    disk = new Set(names.map(at));
    mockEngine.localUri = jest.fn(fileUri);
    mockEngine.fileExists.mockImplementation(async (uri: string) => disk.has(uri));
    renameWorks();
  }
  const renames = () => mockEngine.renameFile?.mock.calls ?? [];
  function renameWorks() {
    mockEngine.renameFile = jest.fn(async (from: string, to: string) => {
      const dest = from.slice(0, from.lastIndexOf('/') + 1) + to;
      if (!disk.has(from) || disk.has(dest)) return false;
      disk.delete(from);
      disk.add(dest);
      return true;
    });
  }

  it("an existing '.mka' download still resolves to its file on Android and the web", async () => {
    renameWorks();
    for (const os of ['android', 'web'] as const) {
      Platform.OS = os;
      expect(
        await relocated([
          { relPath: 'A/Book/01.mka', localUri: 'file:///old/root/c1/2/A%2FBook/0.mka' },
          { relPath: 'A/Book/02.mka', localUri: 'https://host/_offline/c1/2/A%2FBook/1.mka' },
        ]),
      ).toEqual(['live:c1:2:A/Book:0.mka', 'live:c1:2:A/Book:1.mka']);
      expect(renames()).toEqual([]);
    }
  });

  it('keeps a stored name of a later index, else falls back to fileName', async () => {
    Platform.OS = 'ios';
    expect(
      await relocated([
        // Saved as index 3 (a list with gone files before it, fe#158): its own name.
        { relPath: 'A/Book/01.mka', localUri: 'file:///old/root/3.mka' },
        { relPath: 'A/Book/02.mka', localUri: 'file:///old/root/track.mka' },
        { relPath: 'A/Book/03.mka', localUri: '' },
        // Percent-escaped in the uri, so not the name on disk.
        { relPath: 'A/Book/04.mka', localUri: 'file:///old/root/3.m%20ka' },
      ]),
    ).toEqual([
      'live:c1:2:A/Book:3.mka',
      'live:c1:2:A/Book:1.mp3',
      'live:c1:2:A/Book:2.mp3',
      'live:c1:2:A/Book:3.mp3',
    ]);
  });

  it('keeps the name across launches on Android (the next hydrate reads the persisted uri back)', async () => {
    Platform.OS = 'android';
    onDisk('0.mka');
    expect(await relocated([{ relPath: 'A/Book/01.mka', localUri: at('0.mka') }])).toEqual([
      at('0.mka'),
    ]);
    await hydrateAgain();
    expect(uris()).toEqual([at('0.mka')]);
    expect(renames()).toEqual([]);
  });

  it("renames an old '<i>.mka' to '<i>.mp3' on disk on iOS, saves it, and leaves it there next launch", async () => {
    Platform.OS = 'ios';
    onDisk('0.mka', '1.m4a');
    expect(
      await relocated([
        { relPath: 'A/Book/01.mka', localUri: at('0.mka') },
        { relPath: 'A/Book/02.m4a', localUri: at('1.m4a') },
      ]),
    ).toEqual([at('0.mp3'), at('1.m4a')]);
    expect(renames()).toEqual([[at('0.mka'), '0.mp3']]);
    expect([...disk]).toEqual(expect.arrayContaining([at('0.mp3'), at('1.m4a')]));
    expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
    expect((await readPersisted())[key]?.manifest.files.map((f) => f.localUri)).toEqual([
      at('0.mp3'),
      at('1.m4a'),
    ]);
    mockEngine.renameFile?.mockClear();
    await hydrateAgain();
    expect(uris()).toEqual([at('0.mp3'), at('1.m4a')]);
    expect(renames()).toEqual([]);
  });

  it('keeps the old name, and the download, when the rename fails or throws', async () => {
    Platform.OS = 'ios';
    for (const fail of [async () => false, async () => Promise.reject(new Error('EPERM'))]) {
      onDisk('0.mka');
      mockEngine.renameFile = jest.fn(fail);
      expect(await relocated([{ relPath: 'A/Book/01.mka', localUri: at('0.mka') }])).toEqual([
        at('0.mka'),
      ]);
      expect(renames()).toEqual([[at('0.mka'), '0.mp3']]);
      expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
      expect(disk.has(at('0.mka'))).toBe(true);
    }
  });

  it('keeps the download when the rename moved the file but reported failure', async () => {
    Platform.OS = 'ios';
    for (const settle of [false, 'throw'] as const) {
      onDisk('0.mka');
      mockEngine.renameFile = jest.fn(async (from: string, to: string) => {
        disk.delete(from);
        disk.add(at(to));
        if (settle === 'throw') throw new Error('late failure');
        return false;
      });
      expect(await relocated([{ relPath: 'A/Book/01.mka', localUri: at('0.mka') }])).toEqual([
        at('0.mp3'),
      ]);
      expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
      expect(mockEngine.removeBook).not.toHaveBeenCalled();
    }
  });

  it("finds a file an earlier launch renamed before it saved the registry ('0.mka' listed, '0.mp3' on disk)", async () => {
    Platform.OS = 'ios';
    onDisk('0.mp3');
    expect(await relocated([{ relPath: 'A/Book/01.mka', localUri: at('0.mka') }])).toEqual([
      at('0.mp3'),
    ]);
    expect(renames()).toEqual([]);
    expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
  });

  // fe#158: a launch that found a file gone lists only the ones still there, so a kept
  // file's place in the list is no longer its index; the next launch must still find it.
  it('keeps a file listed after a gone one under its own name across launches', async () => {
    Platform.OS = 'android';
    onDisk('0.mp3', '2.mp3');
    const entry = downloadedEntry();
    entry.manifest.book = threeFileBook();
    entry.manifest.coverUri = null;
    entry.manifest.files = [0, 1, 2].map((i) => ({
      relPath: `A/Book/0${i}.mp3`,
      localUri: at(`${i}.mp3`),
    }));
    await seed({ [key]: entry });
    await useDownloads.getState().hydrate();
    expect(uris()).toEqual([at('0.mp3'), at('2.mp3')]);

    await hydrateAgain();
    expect(uris()).toEqual([at('0.mp3'), at('2.mp3')]);
    expect(useDownloads.getState().entries[key]?.failure).toEqual({
      kind: 'missing',
      kept: 2 / 3,
    });
  });

  // fe#153: with both names on disk the rename never landed, and the entry kept naming the
  // `.mka` iOS can't play, trying again every launch.
  it("gives the listed '.mka' the '.mp3' name when both are on disk, once", async () => {
    Platform.OS = 'ios';
    onDisk('0.mka', '0.mp3');
    mockEngine.removeFile.mockImplementation(
      async (_c: string, _l: number, _p: string, name: string) => void disk.delete(at(name)),
    );
    expect(await relocated([{ relPath: 'A/Book/01.mka', localUri: at('0.mka') }])).toEqual([
      at('0.mp3'),
    ]);
    expect(mockEngine.removeFile).toHaveBeenCalledWith('c1', 2, 'A/Book', '0.mp3');
    expect(renames()).toEqual([[at('0.mka'), '0.mp3']]);
    expect([...disk]).toEqual([at('0.mp3')]);
    expect((await readPersisted())[key]?.manifest.files.map((f) => f.localUri)).toEqual([
      at('0.mp3'),
    ]);
    mockEngine.renameFile?.mockClear();
    await hydrateAgain();
    expect(renames()).toEqual([]);
  });

  it('never drops a copy the entry lists under the other name', async () => {
    Platform.OS = 'ios';
    // Saved as index 3 by its stored name, beside a later file whose own name is `3.mp3`.
    onDisk('3.mka', '3.mp3');
    expect(
      await relocated([
        { relPath: 'A/Book/01.mka', localUri: at('3.mka') },
        { relPath: 'A/Book/04.mp3', localUri: at('3.mp3') },
      ]),
    ).toEqual([at('3.mka'), at('3.mp3')]);
    expect(mockEngine.removeFile).not.toHaveBeenCalled();
    expect([...disk].sort()).toEqual([at('3.mka'), at('3.mp3')]);
  });

  it('keeps an iOS .mka name where the engine cannot rename', async () => {
    Platform.OS = 'ios';
    onDisk('0.mka');
    mockEngine.renameFile = undefined;
    expect(await relocated([{ relPath: 'A/Book/01.mka', localUri: at('0.mka') }])).toEqual([
      at('0.mka'),
    ]);
  });
});

describe('a new download names each file by fileName', () => {
  async function savedNames(): Promise<string[]> {
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: (_lib: number, p: string) => `stream:${p}`,
    } as unknown as ApiClient);
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
    const book = makeBook({
      files: ['01.mka', '02.m4a', '03.mp3'].map((n, i) => ({
        rel_path: `A/Book/${n}`,
        seq: i,
        duration: 60,
        format: n.slice(3),
        size: 100,
      })),
    });
    useDownloads.getState().download('c1', 2, book);
    await new Promise((r) => setTimeout(r, 0));

    const audio = mockEngine.downloadFile.mock.calls.filter((c) => c[3] !== 'cover.jpg');
    expect(audio.map((c) => c[4])).toEqual([
      'stream:A/Book/01.mka',
      'stream:A/Book/02.m4a',
      'stream:A/Book/03.mp3',
    ]);
    const e = useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')];
    expect(e?.status).toBe('downloaded');
    expect(e?.manifest.files.map((f) => f.localUri)).toEqual(
      audio.map((c) => `live:c1:2:A/Book:${c[3]}`),
    );
    return audio.map((c) => c[3] as string);
  }

  it("saves a '.mka' track as '<i>.mp3' on iOS and every other file under its own extension", async () => {
    Platform.OS = 'ios';
    expect(await savedNames()).toEqual(['0.mp3', '1.m4a', '2.mp3']);
  });

  it("keeps '.mka' on Android", async () => {
    Platform.OS = 'android';
    expect(await savedNames()).toEqual(['0.mka', '1.m4a', '2.mp3']);
  });
});

describe("a download's size and the files it leaves (fe#153, fe#197)", () => {
  const key = downloadKey('c1', 2, 'A/Book');
  const entry = () => useDownloads.getState().entries[key];
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };
  function api() {
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: (_lib: number, p: string) => `stream:${p}`,
    } as unknown as ApiClient);
  }
  /** A book of `.mka` files, each listed at 1000 bytes. */
  const mkaBook = (n: number) =>
    makeBook({
      files: Array.from({ length: n }, (_, i) => ({
        rel_path: `A/Book/0${i}.mka`,
        seq: i,
        duration: 60,
        format: 'mka',
        size: 1000,
      })),
    });

  it('takes the bytes each file came to, not the larger size the book lists (a remuxed MP3)', async () => {
    api();
    const seen: number[] = [];
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string, _u, onProgress?: (w: number, t: number) => void) => {
        if (name !== 'cover.jpg') {
          seen.push(entry()?.totalBytes ?? -1);
          onProgress?.(800, 800);
        }
        return `live:c1:2:A/Book:${name}`;
      },
    );
    useDownloads.getState().download('c1', 2, mkaBook(2));
    await settle();
    // The second file's progress counts against the first's real size.
    expect(seen).toEqual([0, 1800]);
    expect(entry()).toMatchObject({ status: 'downloaded', bytes: 1600, totalBytes: 1600 });
    expect(entry()?.manifest.files.map((f) => f.bytes)).toEqual([800, 800]);
  });

  it('counts a kept file an older app listed as 0 bytes at the size the book lists', async () => {
    api();
    await seed({
      [key]: {
        ...downloadedEntry(),
        status: 'error',
        failure: { kind: 'network', kept: 0.5 },
        manifest: {
          ...downloadedEntry().manifest,
          book: mkaBook(2),
          files: [{ relPath: 'A/Book/00.mka', localUri: 'live:c1:2:A/Book:0.mka', bytes: 0 }],
        },
      },
    });
    mockEngine.localUri = undefined;
    await useDownloads.getState().hydrate();
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string, _u, onProgress?: (w: number, t: number) => void) => {
        if (name !== 'cover.jpg') onProgress?.(800, 800);
        return `live:c1:2:A/Book:${name}`;
      },
    );
    useDownloads.getState().download('c1', 2, mkaBook(2));
    await settle();
    expect(entry()).toMatchObject({ status: 'downloaded', bytes: 1800, totalBytes: 1800 });
  });

  it("removes the '.mka' an older iOS app left of a file it now saves as '.mp3'", async () => {
    Platform.OS = 'ios';
    api();
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///docs/c1/2/A%2FBook/${name}`,
    );
    useDownloads.getState().download('c1', 2, mkaBook(2));
    await settle();
    expect(entry()?.status).toBe('downloaded');
    expect(mockEngine.removeFile.mock.calls).toEqual([
      ['c1', 2, 'A/Book', '0.mka'],
      ['c1', 2, 'A/Book', '1.mka'],
    ]);
  });

  it("never removes a kept file's '.mka', nor anything on Android", async () => {
    Platform.OS = 'ios';
    api();
    // A failed attempt kept the first file under its old name (its rename failed).
    await seed({
      [key]: {
        ...downloadedEntry(),
        status: 'error',
        failure: { kind: 'network', kept: 0.5 },
        manifest: {
          ...downloadedEntry().manifest,
          book: mkaBook(2),
          files: [{ relPath: 'A/Book/00.mka', localUri: 'file:///docs/c1/2/A%2FBook/0.mka' }],
        },
      },
    });
    mockEngine.localUri = undefined;
    await useDownloads.getState().hydrate();
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///docs/c1/2/A%2FBook/${name}`,
    );
    useDownloads.getState().download('c1', 2, mkaBook(2));
    await settle();
    expect(entry()?.status).toBe('downloaded');
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '1.mp3']);
    expect(mockEngine.removeFile.mock.calls).toEqual([['c1', 2, 'A/Book', '1.mka']]);

    Platform.OS = 'android';
    mockEngine.removeFile.mockClear();
    useDownloads.setState({ entries: {} });
    useDownloads.getState().download('c1', 2, mkaBook(2));
    await settle();
    expect(entry()?.status).toBe('downloaded');
    expect(mockEngine.removeFile).not.toHaveBeenCalled();
  });

  it('empties the folder of a failure that finished no file before the row shows it', async () => {
    api();
    let shown: string | undefined;
    mockEngine.removeBook.mockImplementation(async () => {
      shown = entry()?.status;
    });
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name !== 'cover.jpg') throw new Error('Network request failed');
      return `live:c1:2:A/Book:${name}`;
    });
    useDownloads.getState().download('c1', 2, mkaBook(1));
    await settle();
    expect(entry()).toMatchObject({ status: 'error', failure: { kept: 0 } });
    expect(mockEngine.removeBook).toHaveBeenCalledTimes(1);
    expect(shown).toBe('downloading');

    // The web's next launch leaves the row (saved with no file) alone.
    Platform.OS = 'web';
    mockEngine.removeBook.mockClear();
    useDownloads.setState({ entries: {}, hydrated: false });
    await useDownloads.getState().hydrate();
    expect(entry()?.status).toBe('error');
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
  });

  it('keeps the folder of a failure that finished a file', async () => {
    api();
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === '1.mka' || name === '1.mp3') throw new Error('Network request failed');
      return `live:c1:2:A/Book:${name}`;
    });
    useDownloads.getState().download('c1', 2, mkaBook(2));
    await settle();
    expect(entry()).toMatchObject({ status: 'error', failure: { kept: 0.5 } });
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
  });
});

describe('a download behind an auth proxy (fe#167)', () => {
  it("fetches the audio and the cover with the connection's proxy headers for their URLs, never kept", async () => {
    const proxyHeadersFor = jest.fn((url: string) =>
      url.startsWith('https://away/') ? { 'X-Proxy': 'proxy-secret' } : undefined,
    );
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'https://away/cover',
      proxyHeadersFor,
      streamUrl: (_lib: number, p: string) => `https://away/stream?path=${p}`,
    } as unknown as ApiClient);
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
    useDownloads.getState().download('c1', 2, makeBook());
    await new Promise((r) => setTimeout(r, 0));

    const calls = mockEngine.downloadFile.mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) expect(c[7]).toEqual({ 'X-Proxy': 'proxy-secret' });
    const e = useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')];
    expect(e?.status).toBe('downloaded');
    expect(JSON.stringify(e)).not.toContain('proxy-secret');
  });
});

// v2.5.1 PLAYER-01: the place a download opens at offline is its server's. The book's own
// progress read keeps it in the mirror (`fetchServerProgress`, hooks.test.ts covers the
// keep-newest write); the download asks it once its entry is there, so the read keeps it.
describe("a download keeps its server's place", () => {
  function client() {
    const api = {
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: (_lib: number, p: string) => `stream:${p}`,
    };
    mockResolveClient.mockReturnValue(api as unknown as ApiClient);
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => `live:${name}`);
    return api;
  }

  async function downloadIt() {
    useDownloads.getState().download('c1', 2, threeFileBook());
    await new Promise((r) => setTimeout(r, 0));
  }

  it("reads the book's progress as the download starts, with the book kept", async () => {
    let keptAtRead: boolean | undefined;
    mockFetchServerProgress.mockImplementationOnce(async (...a: unknown[]) => {
      const [, cid, lib, path] = a as [unknown, string, number, string];
      keptAtRead = isKeptOffline(cid, lib, path);
      return null;
    });
    const api = client();
    await downloadIt();
    expect(mockFetchServerProgress).toHaveBeenCalledWith(
      api,
      'c1',
      2,
      'A/Book',
      expect.any(AbortSignal),
    );
    expect(keptAtRead).toBe(true);
  });

  it('downloads the book when the progress read fails', async () => {
    mockFetchServerProgress.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    client();
    await downloadIt();
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')]?.status).toBe(
      'downloaded',
    );
  });

  // The progress route failing while the files download (a 5xx, a timeout): the place the
  // book page read is kept, its server's own row, so the book still opens there offline.
  it("keeps the cached answer's server row when the progress read fails", async () => {
    const server = {
      library_id: 2,
      path: 'A/Book',
      position: 3570,
      duration: 5100,
      finished: false,
      playback_speed: 1,
      version: 3,
      device_id: 'phone',
      updated_at: '2026-10-28T20:00:00Z',
    };
    // The page showed this device's own newer place, with the server's row beside it.
    const shown = { ...server, position: 3600, version: 0, device_id: 'me', server };
    mockFetchServerProgress.mockRejectedValueOnce(new Error('HTTP 503'));
    mockGetQueryData.mockImplementation((key: unknown) =>
      Array.isArray(key) && key[0] === 'progress' ? shown : undefined,
    );
    client();
    try {
      await downloadIt();
    } finally {
      mockGetQueryData.mockImplementation(() => undefined);
    }
    expect(await readMirror('c1', 2, 'A/Book')).toMatchObject({
      position: 3570,
      device_id: 'phone',
    });
  });

  it('tells the progress read which books are kept', async () => {
    expect(isKeptOffline('c1', 2, 'A/Book')).toBe(false);
    useDownloads.setState({ entries: { [downloadKey('c1', 2, 'A/Book')]: downloadedEntry() } });
    expect(isKeptOffline('c1', 2, 'A/Book')).toBe(true);
    expect(isKeptOffline('c2', 2, 'A/Book')).toBe(false);
    // A download that failed is neither on the device nor on its way.
    useDownloads.setState({
      entries: { [downloadKey('c1', 2, 'A/Book')]: downloadedEntry({ status: 'error' }) },
    });
    expect(isKeptOffline('c1', 2, 'A/Book')).toBe(false);
  });
});

describe("a book's ebook rides along with its download (Bridge Phase 3b-2)", () => {
  const withEbook = () =>
    makeBook({
      files: [{ rel_path: 'A/Book/01.mp3', seq: 0, duration: 60, format: 'mp3', size: 100 }],
      ebook: { path: 'A/Book/Book.epub', size: 1000 },
    });
  function api() {
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: (_lib: number, p: string) => `stream:${p}`,
      ebookRequest: (lib: number, p: string) => ({
        url: `ebook:${lib}:${p}`,
        headers: { Authorization: 'Bearer t' },
      }),
    } as unknown as ApiClient);
  }
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };
  const entry = () => useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')];

  it('saves it as book.epub with the Authorization header (never a token in the url)', async () => {
    api();
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();

    const call = mockEngine.downloadFile.mock.calls.find((c) => c[3] === 'book.epub');
    expect(call?.[4]).toBe('ebook:2:A/Book');
    expect(call?.[7]).toEqual({ Authorization: 'Bearer t' });
    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.manifest.ebookUri).toBe('live:c1:2:A/Book:book.epub');
  });

  it('never fails the audio when the ebook fails: the book is downloaded without it', async () => {
    api();
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === 'book.epub') throw new Error('server returned HTTP 404');
      return `live:c1:2:A/Book:${name}`;
    });
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();

    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.manifest.ebookUri).toBeUndefined();
    // Its size on the device is the audio's, not the audio's and the missing ebook's.
    expect(entry()?.totalBytes).toBe(100);
  });

  it('a cancel while the ebook downloads cancels the book', async () => {
    api();
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === 'book.epub') {
        // The listener cancels mid-transfer, and the engine rejects.
        useDownloads.getState().cancel('c1', 2, 'A/Book');
        throw abort;
      }
      return `live:c1:2:A/Book:${name}`;
    });
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();

    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual([
      'cover.jpg',
      '0.mp3',
      'book.epub',
    ]);
    // Deleted by the cancel, and again by the download once the transfer stopped (it can
    // write after the cancel's delete): the book never carries on without its ebook.
    expect(mockEngine.removeBook).toHaveBeenCalledTimes(2);
    expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'A/Book');
    expect(entry()).toBeUndefined();
  });

  it('comes after the audio: an attempt that fails on the audio never fetches it, a retry once', async () => {
    api();
    const book = makeBook({ files: threeFileBook().files, ebook: withEbook().ebook });
    const names = () => mockEngine.downloadFile.mock.calls.map((c) => c[3]);
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === '2.mp3') throw new TypeError('Failed to fetch');
      return `live:c1:2:A/Book:${name}`;
    });
    useDownloads.getState().download('c1', 2, book);
    await settle();

    expect(names()).toEqual(['cover.jpg', '0.mp3', '1.mp3', '2.mp3']);
    expect(entry()?.status).toBe('error');
    expect(entry()?.failure).toEqual({ kind: 'network', kept: 2 / 3 });

    // The retry fetches the file that failed, then the ebook.
    mockEngine.downloadFile.mockClear();
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
    useDownloads.getState().download('c1', 2, book);
    await settle();

    expect(names()).toEqual(['cover.jpg', '2.mp3', 'book.epub']);
    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.manifest.ebookUri).toBe('live:c1:2:A/Book:book.epub');
  });

  it('asks for no ebook for a book without one', async () => {
    api();
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
    useDownloads.getState().download('c1', 2, makeBook({ files: withEbook().files }));
    await settle();

    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '0.mp3']);
    expect(entry()?.manifest.ebookUri).toBeUndefined();
  });

  it('counts the ebook in the progress, the total and the bytes kept', async () => {
    api();
    const seen: { progress: number; totalBytes: number }[] = [];
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string, _u, onProgress?: (w: number, t: number) => void) => {
        if (name === 'book.epub') {
          // The audio is done: the button must not read 100% while the ebook downloads.
          const e = entry();
          seen.push({ progress: e.progress, totalBytes: e.totalBytes });
          onProgress?.(1000, 1000);
        } else if (name === '0.mp3') onProgress?.(100, 100);
        return `live:c1:2:A/Book:${name}`;
      },
    );
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();

    expect(seen).toEqual([{ progress: 0.5, totalBytes: 1100 }]);
    expect(entry()).toMatchObject({ status: 'downloaded', progress: 1, bytes: 1100 });
  });

  // Everything it will hold is here: its total is that, not the sizes the book lists (with
  // the ebook it carries on without).
  it('gives a download saved but not servable the bytes it holds as its total too', async () => {
    api();
    mockEngine.verify = async () => false;
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string, _u, onProgress?: (w: number, t: number) => void) => {
        if (name === 'book.epub') throw new Error('Network request failed');
        if (name === '0.mp3') onProgress?.(100, 100);
        return `live:c1:2:A/Book:${name}`;
      },
    );
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();

    expect(entry()).toMatchObject({
      status: 'error',
      failure: { kind: 'unservable' },
      bytes: 100,
      totalBytes: 100,
    });
  });

  it("takes the app reader's cached copy instead of fetching the ebook again", async () => {
    api();
    mockEngine.copyFile = jest.fn(
      async (_c: string, _l: number, _p: string, name: string) => `live:c1:2:A/Book:${name}`,
    );
    mockCachedEbook.mockResolvedValue('cache:reader/book-1000.epub');
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();

    expect(mockCachedEbook).toHaveBeenCalledWith({
      connectionId: 'c1',
      libraryId: 2,
      path: 'A/Book',
      size: 1000,
    });
    expect(mockEngine.copyFile).toHaveBeenCalledWith(
      'c1',
      2,
      'A/Book',
      'book.epub',
      'cache:reader/book-1000.epub',
    );
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '0.mp3']);
    expect(entry()?.manifest.ebookUri).toBe('live:c1:2:A/Book:book.epub');
    // The copied EPUB's size, and the audio's as the book lists it (the engine said none).
    expect(entry()?.bytes).toBe(1100);
  });

  it("a cancel while the reader's copy is looked up drops the copy landing after it", async () => {
    api();
    mockEngine.copyFile = jest.fn(
      async (_c: string, _l: number, _p: string, name: string) => `live:c1:2:A/Book:${name}`,
    );
    mockCachedEbook.mockImplementation(async () => {
      useDownloads.getState().cancel('c1', 2, 'A/Book');
      return 'cache:reader/book-1000.epub';
    });
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();

    // The copy takes no signal: it lands after the cancel's delete, and goes with it.
    const copiedAt = mockEngine.copyFile.mock.invocationCallOrder[0];
    expect(mockEngine.removeBook).toHaveBeenCalledTimes(2);
    expect(mockEngine.removeBook.mock.invocationCallOrder.at(-1)).toBeGreaterThan(copiedAt);
    expect(entry()).toBeUndefined();
  });

  it('fetches the ebook when there is no cached copy, or copying it fails', async () => {
    api();
    mockEngine.copyFile = jest.fn(async () => {
      throw new Error('disk full');
    });
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
    mockCachedEbook.mockResolvedValue('cache:reader/book-1000.epub');
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();

    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toContain('book.epub');
    expect(entry()?.manifest.ebookUri).toBe('live:c1:2:A/Book:book.epub');
  });

  it('relocates a saved ebook to book.epub under the live root, and adds none', async () => {
    const key = downloadKey('c1', 2, 'A/Book');
    const saved = downloadedEntry();
    saved.manifest.ebookUri = 'stale:book.epub';
    await seed({ [key]: saved, [downloadKey('c1', 2, 'B')]: downloadedEntry({ path: 'B' }) });

    await useDownloads.getState().hydrate();

    const entries = useDownloads.getState().entries;
    expect(entries[key].manifest.ebookUri).toBe('live:c1:2:A/Book:book.epub');
    expect(entries[downloadKey('c1', 2, 'B')].manifest.ebookUri).toBeUndefined();
  });
});

describe("a book's read-along map rides along with its EPUB (Bridge Phase 3c)", () => {
  const REF = { connectionId: 'c1', libraryId: 2, path: 'A/Book' };
  const key = downloadKey('c1', 2, 'A/Book');
  const withEbook = (p: Partial<Book> = {}) =>
    makeBook({
      files: [{ rel_path: 'A/Book/01.mp3', seq: 0, duration: 60, format: 'mp3', size: 100 }],
      ebook: { path: 'A/Book/Book.epub', size: 1000 },
      ...p,
    });
  const API = {
    coverUrl: () => 'cover',
    proxyHeadersFor: () => undefined,
    streamUrl: (_lib: number, p: string) => `stream:${p}`,
    ebookRequest: () => ({ url: 'ebook', headers: {} }),
  } as unknown as ApiClient;
  /** The server's flags as the cache holds them. */
  const serves = (readalong: boolean) =>
    mockGetQueryData.mockImplementation((k: unknown) =>
      Array.isArray(k) && k[0] === 'server' ? { capabilities: { readalong } } : undefined,
    );
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };
  const entry = () => useDownloads.getState().entries[key];

  beforeEach(() => {
    mockResolveClient.mockReturnValue(API);
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `live:c1:2:A/Book:${name}`,
    );
  });

  it('keeps the map beside book.epub, with which map it is', async () => {
    serves(true);
    mockFetchReadalong.mockResolvedValue(keptMap('g1'));
    useDownloads
      .getState()
      .download('c1', 2, withEbook({ readalong: { state: 'ready', generated_at: 'g1' } }));
    await settle();
    expect(mockFetchReadalong).toHaveBeenCalledWith(API, REF, { signal: expect.any(AbortSignal) });
    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.manifest).toMatchObject({
      ebookUri: 'live:c1:2:A/Book:book.epub',
      readalongGeneratedAt: 'g1',
    });
  });

  it("asks for the map once the server's flag is known, though it was not when the download began", async () => {
    // A download resumed at launch: the server's answer lands while the audio transfers.
    mockGetQueryData.mockImplementation(() => undefined);
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name !== 'cover.jpg') serves(true);
      return `live:c1:2:A/Book:${name}`;
    });
    mockFetchReadalong.mockResolvedValue(keptMap('g1'));
    useDownloads
      .getState()
      .download('c1', 2, withEbook({ readalong: { state: 'ready', generated_at: 'g1' } }));
    await settle();
    expect(mockFetchReadalong).toHaveBeenCalledWith(API, REF, { signal: expect.any(AbortSignal) });
    expect(entry()?.manifest.readalongGeneratedAt).toBe('g1');
  });

  it("counts the map's bytes in the download's size and keeps the ebook's sha (fe#193)", async () => {
    serves(true);
    mockFetchReadalong.mockResolvedValue(keptMap('g1', 'sha-1', 300));
    useDownloads
      .getState()
      .download('c1', 2, withEbook({ readalong: { state: 'ready', generated_at: 'g1' } }));
    await settle();
    expect(entry()).toMatchObject({ status: 'downloaded', bytes: 1400, totalBytes: 1400 });
    expect(entry()?.manifest).toMatchObject({ readalongBytes: 300, ebookSha256: 'sha-1' });
  });

  it('names the map it kept in its book, the seed offline (one made again meanwhile)', async () => {
    serves(true);
    mockFetchReadalong.mockResolvedValue(keptMap('g2'));
    useDownloads
      .getState()
      .download('c1', 2, withEbook({ readalong: { state: 'ready', generated_at: 'g1' } }));
    await settle();
    expect(entry()?.manifest.readalongGeneratedAt).toBe('g2');
    expect(entry()?.manifest.book.readalong).toEqual({ state: 'ready', generated_at: 'g2' });
  });

  it('asks for none from a server without maps, for a stale map, or without the EPUB', async () => {
    serves(false);
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();
    expect(mockFetchReadalong).not.toHaveBeenCalled();
    expect(entry()?.manifest.readalongGeneratedAt).toBeUndefined();

    await useDownloads.getState().remove('c1', 2, 'A/Book');
    serves(true);
    useDownloads
      .getState()
      .download('c1', 2, withEbook({ readalong: { state: 'stale', reason: 'audio_changed' } }));
    await settle();
    expect(mockFetchReadalong).not.toHaveBeenCalled();

    await useDownloads.getState().remove('c1', 2, 'A/Book');
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === 'book.epub') throw new Error('HTTP 404');
      return `live:c1:2:A/Book:${name}`;
    });
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();
    expect(mockFetchReadalong).not.toHaveBeenCalled();
  });

  it('downloads the book without a map it could not get', async () => {
    serves(true);
    useDownloads.getState().download('c1', 2, withEbook());
    await settle();
    expect(mockFetchReadalong).toHaveBeenCalled();
    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.manifest.readalongGeneratedAt).toBeUndefined();
    expect(entry()?.manifest.book.readalong).toBeUndefined();
  });

  it("names the kept map's generated_at only with the EPUB beside it", async () => {
    const e = downloadedEntry();
    e.manifest = { ...e.manifest, readalongGeneratedAt: 'g1' };
    useDownloads.setState({ entries: { [key]: e } });
    const { result, rerender } = await renderHook(() => useDownloadedReadalong('c1', 2, 'A/Book'));
    expect(result.current).toBeUndefined();
    await act(async () => {
      useDownloads.setState({
        entries: { [key]: { ...e, manifest: { ...e.manifest, ebookUri: 'book' } } },
      });
    });
    await rerender({});
    expect(result.current).toBe('g1');
  });

  describe('startItemRefresh', () => {
    const answer = (data: unknown, manual?: boolean, k: unknown[] = ['item', 'c1', 2, 'A/Book']) =>
      emitAnswer(k, data, manual);
    // Each test's download is its own (`savedAt`): the refresh tries a map once per download
    // and launch, and this module's launch lasts the whole file.
    let saves = 0;
    /** A download keeping the map `generatedAt`, with `patch` (its manifest's fields merged). */
    const kept = (
      generatedAt = 'g1',
      patch: Partial<Omit<DownloadEntry, 'manifest'>> & {
        manifest?: Partial<DownloadManifest>;
      } = {},
    ) => {
      const { manifest, ...fields } = patch;
      const e = { ...downloadedEntry(), ...fields };
      e.manifest = {
        ...e.manifest,
        book: { ...e.manifest.book, readalong: { state: 'ready', generated_at: generatedAt } },
        ebookUri: 'live:book.epub',
        readalongGeneratedAt: generatedAt,
        savedAt: `2026-01-02T00:00:00.${String(++saves).padStart(3, '0')}Z`,
        ...manifest,
      };
      useDownloads.setState({ entries: { [key]: e } });
      return e;
    };
    let stop: () => void = () => {};
    beforeEach(() => {
      serves(true);
      stop = startItemRefresh();
    });
    afterEach(() => stop());

    it('takes an /item answer the cache held before it started (the web starts it after paint)', async () => {
      stop();
      const e = kept('g1');
      const made = makeBook({ readalong: { state: 'ready', generated_at: 'g2' } });
      mockGetQueryData.mockImplementation((k: unknown) => {
        if (!Array.isArray(k)) return undefined;
        if (k[0] === 'server') return { capabilities: { readalong: true } };
        return k[0] === 'item' && k[3] === 'A/Book' ? made : undefined;
      });
      mockFetchReadalong.mockResolvedValue(keptMap('g2'));
      stop = startItemRefresh();
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalledWith(API, REF, { ebookSha256: undefined });
      expect(entry()?.manifest.readalongGeneratedAt).toBe('g2');
      // The store's own seed (the download's book, naming the map it keeps) changes nothing.
      stop();
      mockFetchReadalong.mockClear();
      useDownloads.setState({ entries: { [key]: e } });
      mockGetQueryData.mockImplementation((k: unknown) => {
        if (!Array.isArray(k)) return undefined;
        if (k[0] === 'server') return { capabilities: { readalong: true } };
        return k[0] === 'item' ? e.manifest.book : undefined;
      });
      stop = startItemRefresh();
      await settle();
      expect(mockFetchReadalong).not.toHaveBeenCalled();
      expect(mockRemoveReadalong).not.toHaveBeenCalled();
      expect(entry()).toBe(e);
    });

    it("takes an /item answer that landed before the launch's hydrate read the registry", async () => {
      const e = kept('g1');
      useDownloads.setState({ entries: {}, hydrated: false });
      await seed({ [key]: e });
      const made = makeBook({ readalong: { state: 'ready', generated_at: 'g2' } });
      mockGetQueryData.mockImplementation((k: unknown) => {
        if (!Array.isArray(k)) return undefined;
        if (k[0] === 'server') return { capabilities: { readalong: true } };
        return k[0] === 'item' && k[3] === 'A/Book' ? made : undefined;
      });
      mockFetchReadalong.mockResolvedValue(keptMap('g2'));
      await useDownloads.getState().hydrate();
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalledWith(API, REF, { ebookSha256: undefined });
    });

    it('fetches the map again once it was made again, and its book names it (the seed offline)', async () => {
      kept('g1');
      mockFetchReadalong.mockResolvedValue(keptMap('g2'));
      answer(makeBook({ readalong: { state: 'ready', generated_at: 'g2', coverage: 0.9 } }));
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalledWith(API, REF, { ebookSha256: undefined });
      expect(entry()?.manifest.readalongGeneratedAt).toBe('g2');
      expect(entry()?.manifest.book.readalong).toEqual({
        state: 'ready',
        generated_at: 'g2',
        coverage: 0.9,
      });
    });

    it("asks only for a map of the download's own ebook, keeping its sha and size (fe#193)", async () => {
      kept('g1', {
        bytes: 1000,
        totalBytes: 1000,
        manifest: { ebookSha256: 'sha-1', readalongBytes: 300 },
      });
      mockFetchReadalong.mockResolvedValue(keptMap('g2', 'sha-1', 500));
      answer(makeBook({ readalong: { state: 'ready', generated_at: 'g2' } }));
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalledWith(API, REF, { ebookSha256: 'sha-1' });
      // The new map's bytes replace the old one's.
      expect(entry()).toMatchObject({ bytes: 1200, totalBytes: 1200 });
      expect(entry()?.manifest).toMatchObject({
        readalongGeneratedAt: 'g2',
        readalongBytes: 500,
        ebookSha256: 'sha-1',
      });
    });

    it('keeps the map of its own ebook when the one made again is refused, and remembers the refusal', async () => {
      const mine = kept('g1', { manifest: { ebookSha256: 'sha-1' } });
      // fetchReadalongFile refuses a map of another ebook: nothing kept, nothing written.
      mockFetchReadalong.mockResolvedValue({ refused: 'g2' });
      answer(makeBook({ readalong: { state: 'ready', generated_at: 'g2' } }));
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalledWith(API, REF, { ebookSha256: 'sha-1' });
      expect(entry()?.manifest).toEqual({ ...mine.manifest, readalongRefused: 'g2' });
      expect(mockRemoveReadalong).not.toHaveBeenCalled();
      // The next launch (another try key) does not fetch the same map again (fe#202) ...
      mockFetchReadalong.mockClear();
      const refused = entry()!;
      useDownloads.setState({
        entries: {
          [key]: { ...refused, manifest: { ...refused.manifest, savedAt: '2026-02-01T00:00:00Z' } },
        },
      });
      answer(makeBook({ readalong: { state: 'ready', generated_at: 'g2' } }));
      await settle();
      expect(mockFetchReadalong).not.toHaveBeenCalled();
      // ... but one made again, and keeping it clears the refusal.
      mockFetchReadalong.mockResolvedValue(keptMap('g3', 'sha-1'));
      answer(makeBook({ readalong: { state: 'ready', generated_at: 'g3' } }));
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalledTimes(1);
      expect(entry()?.manifest.readalongGeneratedAt).toBe('g3');
      expect(entry()?.manifest.readalongRefused).toBeUndefined();
    });

    it("fetches no map for a download that never kept one when the server's ebook changed size", async () => {
      const e = kept('g1');
      useDownloads.setState({
        entries: {
          [key]: {
            ...e,
            manifest: {
              ...e.manifest,
              readalongGeneratedAt: undefined,
              book: { ...e.manifest.book, ebook: { path: 'A/Book/Book.epub', size: 1000 } },
            },
          },
        },
      });
      const ebook = { path: 'A/Book/Book.epub', size: 2000 };
      answer(makeBook({ ebook, readalong: { state: 'ready', generated_at: 'g2' } }));
      await settle();
      expect(mockFetchReadalong).not.toHaveBeenCalled();
      // The same size: fetched, and its ebook's sha kept from then on.
      mockFetchReadalong.mockResolvedValue(keptMap('g3', 'sha-3'));
      answer(
        makeBook({
          ebook: { ...ebook, size: 1000 },
          readalong: { state: 'ready', generated_at: 'g3' },
        }),
      );
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalledWith(API, REF, { ebookSha256: undefined });
      expect(entry()?.manifest).toMatchObject({ readalongGeneratedAt: 'g3', ebookSha256: 'sha-3' });
    });

    it('takes a dropped map out of the size, keeping the ebook sha', async () => {
      kept('g1', {
        bytes: 1300,
        totalBytes: 1300,
        manifest: { ebookSha256: 'sha-1', readalongBytes: 300 },
      });
      answer(makeBook());
      await settle();
      expect(entry()).toMatchObject({ bytes: 1000, totalBytes: 1000 });
      expect(entry()?.manifest).toMatchObject({ ebookSha256: 'sha-1' });
      expect(entry()?.manifest.readalongBytes).toBeUndefined();
    });

    it('keeps the map it has when the new one could not be fetched', async () => {
      const e = kept('g1');
      mockFetchReadalong.mockResolvedValue(undefined);
      answer(makeBook({ readalong: { state: 'ready', generated_at: 'g2' } }));
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalled();
      expect(entry()).toBe(e);
      expect(mockRemoveReadalong).not.toHaveBeenCalled();
    });

    it("keeps a map the server calls stale while it fits the download's own EPUB (fe#193)", async () => {
      // Its sha known: every map it kept was checked against it, whatever the server's ebook.
      const e = kept('g1', { manifest: { ebookSha256: 'sha-1' } });
      answer(
        makeBook({
          ebook: { path: 'A/Book/Book.epub', size: 2000 },
          readalong: { state: 'stale', reason: 'ebook_changed' },
        }),
      );
      await settle();
      expect(mockRemoveReadalong).not.toHaveBeenCalled();
      expect(entry()).toBe(e);
      // No sha known: the same, even once the server's ebook changed size (fe#202): the
      // download's own EPUB did not change.
      const sized = kept('g1');
      answer(makeBook({ readalong: { state: 'stale', reason: 'audio_changed' } }));
      answer(
        makeBook({
          ebook: { path: 'A/Book/Book.epub', size: 2000 },
          readalong: { state: 'stale', reason: 'ebook_changed' },
        }),
      );
      await settle();
      expect(mockRemoveReadalong).not.toHaveBeenCalled();
      expect(entry()).toBe(sized);
    });

    it('drops a map the server has no more, sha known or not', async () => {
      kept('g1');
      answer(makeBook());
      await settle();
      expect(mockRemoveReadalong).toHaveBeenCalledWith(REF);
      expect(entry()?.manifest.readalongGeneratedAt).toBeUndefined();
      kept('g1', { manifest: { ebookSha256: 'sha-1' } });
      answer(makeBook());
      await settle();
      expect(mockRemoveReadalong).toHaveBeenCalledTimes(2);
      expect(entry()?.manifest.readalongGeneratedAt).toBeUndefined();
      expect(mockFetchReadalong).not.toHaveBeenCalled();
    });

    it('leaves the same map, a seed, another book and an older server alone', async () => {
      const e = kept('g1');
      answer(makeBook({ readalong: { state: 'ready', generated_at: 'g1' } }));
      answer(makeBook(), true);
      answer(makeBook(), false, ['item', 'c1', 2, 'B/Other']);
      answer(makeBook(), false, ['chapters', 'c1', 2, 'A/Book']);
      serves(false);
      answer(makeBook());
      await settle();
      expect(entry()).toBe(e);
      expect(mockFetchReadalong).not.toHaveBeenCalled();
      expect(mockRemoveReadalong).not.toHaveBeenCalled();
    });

    it('tries a map that keeps failing once per launch, not on every answer', async () => {
      kept('g1');
      const made = makeBook({ readalong: { state: 'ready', generated_at: 'g9' } });
      answer(made);
      await settle();
      answer(made);
      await settle();
      expect(mockFetchReadalong).toHaveBeenCalledTimes(1);
      expect(entry()?.manifest.readalongGeneratedAt).toBe('g1');
    });
  });
});

describe('hydrate pruning', () => {
  it('keeps a fully-present downloaded entry', async () => {
    mockEngine.fileExists.mockResolvedValue(true);
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: downloadedEntry() });

    await useDownloads.getState().hydrate();

    expect(useDownloads.getState().entries[key]).toBeDefined();
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
    // The cleaned registry is persisted back.
    expect(Object.keys(await readPersisted())).toEqual([key]);
  });

  it('prunes and removeBook-s an entry whose files are missing on disk', async () => {
    mockEngine.fileExists.mockResolvedValue(false); // a file vanished after a rebuild
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: downloadedEntry() });

    await useDownloads.getState().hydrate();

    expect(useDownloads.getState().entries[key]).toBeUndefined();
    expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'A/Book');
    expect(await readPersisted()).toEqual({});
  });

  it('keeps a downloaded book with one file gone, and the rest of its folder (fe#158)', async () => {
    mockEngine.fileExists.mockResolvedValueOnce(false).mockResolvedValue(true);
    const key = downloadKey('c1', 2, 'A/Book');
    const entry = downloadedEntry();
    entry.manifest.book = makeBook({
      files: ['01', '02'].map((n, seq) => ({
        rel_path: `A/Book/${n}.mp3`,
        seq,
        duration: 60,
        format: 'mp3',
        size: 100,
      })),
    });
    await seed({ [key]: entry });

    await useDownloads.getState().hydrate();

    const kept = useDownloads.getState().entries[key];
    expect(kept).toMatchObject({ status: 'error', failure: { kind: 'missing', kept: 1 / 2 } });
    expect(kept?.manifest.files.map((f) => f.relPath)).toEqual(['A/Book/02.mp3']);
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
  });

  it('keeps an entry whose files are not where it says while an identity move is on its way', async () => {
    const { setIdentityMovePending } =
      jest.requireActual<typeof import('@/lib/connection-id')>('@/lib/connection-id');
    mockEngine.fileExists.mockResolvedValue(false); // moved to the new id's folder already
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: downloadedEntry() });
    setIdentityMovePending(true);
    try {
      await useDownloads.getState().hydrate();
      expect(useDownloads.getState().entries[key]).toBeDefined();
      expect(mockEngine.removeBook).not.toHaveBeenCalled();
      expect(await readPersisted()).toHaveProperty([key]);

      // One file found where it says and one not: neither trimmed to a failure.
      mockEngine.fileExists.mockReset();
      mockEngine.fileExists.mockResolvedValueOnce(false).mockResolvedValue(true);
      await useDownloads.getState().hydrate();
      expect(useDownloads.getState().entries[key]).toMatchObject({ status: 'downloaded' });
      expect(useDownloads.getState().entries[key]?.manifest.files).toHaveLength(2);
    } finally {
      setIdentityMovePending(false);
    }
  });

  // v2.5.1 PLAYER-04: most books are one M4B, so a reload mid-download finished no file
  // and the book vanished from Downloads with no word.
  it('keeps a download that finished no file before the app closed, to retry', async () => {
    const entry = downloadedEntry({ status: 'downloading', progress: 0.1 });
    entry.manifest.files = [];
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: entry });

    await useDownloads.getState().hydrate();

    expect(useDownloads.getState().entries[key]).toMatchObject({
      status: 'error',
      progress: 0,
      failure: { kind: 'interrupted', kept: 0 },
      manifest: { files: [], coverUri: null },
    });
    // Its partial bytes go; the row stays.
    expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'A/Book');
    expect((await readPersisted())[key]?.status).toBe('error');
  });

  /** A failure and a waiting episode, each saved with no file. */
  const savedWithNoFile = async () => {
    const failed = downloadedEntry({
      status: 'error',
      progress: 0,
      failure: { kind: 'interrupted', kept: 0 },
    });
    failed.manifest.files = [];
    failed.manifest.coverUri = null;
    const waiting = downloadedEntry({
      path: 'B/Book',
      status: 'queued',
      serverFetch: { percent: null },
    });
    waiting.manifest.files = [];
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: failed, [downloadKey('c1', 2, 'B/Book')]: waiting });
    return key;
  };

  // fe#197: on the web a row saved with no file holds nothing, and emptying it read the whole
  // media cache again on every launch.
  it('leaves alone a failure, or a waiting episode, saved with no file on the web', async () => {
    Platform.OS = 'web';
    const key = await savedWithNoFile();

    await useDownloads.getState().hydrate();

    expect(useDownloads.getState().entries[key]).toMatchObject({ status: 'error' });
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
  });

  // A 2.4.x-2.6.x app emptied a failure's folder only at its next launch, and Android leaves
  // the partial file where it was being written: the launch after the update finds it.
  it.each(['android', 'ios'] as const)(
    'empties the folder of a failure saved with no file in the app (%s)',
    async (os) => {
      Platform.OS = os;
      const key = await savedWithNoFile();

      await useDownloads.getState().hydrate();

      expect(useDownloads.getState().entries[key]).toMatchObject({
        status: 'error',
        failure: { kind: 'interrupted', kept: 0 },
      });
      expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'A/Book');
    },
  );

  it('drops a keep-ahead download that finished no file (keep-ahead plans it again)', async () => {
    const entry = downloadedEntry({ status: 'downloading', origin: 'keep-ahead' });
    entry.manifest.files = [];
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: entry });

    await useDownloads.getState().hydrate();

    expect(useDownloads.getState().entries[key]).toBeUndefined();
    expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'A/Book');
  });

  it('retries a kept row with no finished file from the start', async () => {
    const entry = downloadedEntry({ status: 'downloading', progress: 0.4 });
    entry.manifest.files = [];
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: entry });
    await useDownloads.getState().hydrate();
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: (_lib: number, p: string) => `stream:${p}`,
    } as unknown as ApiClient);
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => `live:${name}`);

    await expect(useDownloads.getState().download('c1', 2, entry.manifest.book)).resolves.toBe(
      'queued',
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
  });

  it('keeps an interrupted download as a failure holding its finished files', async () => {
    const key = downloadKey('c1', 2, 'A/Book');
    const entry = downloadedEntry({ status: 'downloading', progress: 0.5 });
    entry.manifest.book = threeFileBook();
    entry.manifest.files = [{ relPath: 'A/Book/00.mp3', localUri: 'stale:0', bytes: 100 }];
    await seed({ [key]: entry });

    await useDownloads.getState().hydrate();

    const revived = useDownloads.getState().entries[key];
    expect(revived).toMatchObject({
      status: 'error',
      progress: 1 / 3,
      bytes: 100,
      failure: { kind: 'interrupted', kept: 1 / 3 },
    });
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
    expect((await readPersisted())[key]?.status).toBe('error');
  });

  it('keeps a kept failure, and its folder, with the files still there when one is gone', async () => {
    const key = downloadKey('c1', 2, 'A/Book');
    const entry = downloadedEntry({ status: 'error', failure: { kind: 'network', kept: 2 / 3 } });
    entry.manifest.book = threeFileBook();
    mockEngine.fileExists.mockImplementation(async (uri: string) => !uri.endsWith(':1.mp3'));
    await seed({ [key]: entry });

    await useDownloads.getState().hydrate();

    const kept = useDownloads.getState().entries[key];
    expect(kept).toMatchObject({ status: 'error', failure: { kind: 'network', kept: 1 / 3 } });
    expect(kept?.manifest.files).toHaveLength(1);
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
  });

  it('prunes a downloaded entry that has no files', async () => {
    const entry = downloadedEntry();
    entry.manifest.files = [];
    const key = downloadKey('c1', 2, 'A/Book');
    await seed({ [key]: entry });

    await useDownloads.getState().hydrate();

    expect(useDownloads.getState().entries[key]).toBeUndefined();
  });

  it('sets hydrated and marks itself unsupported when the engine is not supported', async () => {
    mockEngine.supported = false;
    await useDownloads.getState().hydrate();
    expect(useDownloads.getState().hydrated).toBe(true);
    expect(useDownloads.getState().supported).toBe(false);
  });
});

describe('reviveEntry', () => {
  const failed = (over: Partial<DownloadEntry> = {}) => {
    const e = downloadedEntry({
      status: 'error',
      error: 'Failed to fetch',
      failure: { kind: 'network', kept: 0.9 },
      ...over,
    });
    e.manifest.book = threeFileBook();
    return e;
  };
  /** Revived with `present` saying which listed files are on disk (all of them by default). */
  const revive = (e: DownloadEntry, present = e.manifest.files.map(() => true)) =>
    reviveEntry(e, present);

  it('keeps a downloaded book as it is', () => {
    const e = downloadedEntry();
    expect(revive(e)).toBe(e);
  });

  it("keeps a failure's cause, with the share its files really hold", () => {
    expect(revive(failed())).toMatchObject({
      status: 'error',
      error: 'Failed to fetch',
      failure: { kind: 'network', kept: 2 / 3 },
      progress: 2 / 3,
    });
  });

  it('calls a download the app closed in the middle of interrupted', () => {
    for (const status of ['queued', 'downloading'] as const) {
      expect(revive(failed({ status, failure: undefined }))?.failure).toEqual({
        kind: 'interrupted',
        kept: 2 / 3,
      });
    }
  });

  it('drops a downloaded book with no file left on the device', () => {
    expect(revive(downloadedEntry(), [false, false])).toBeNull();
    const none = downloadedEntry();
    none.manifest.files = [];
    expect(revive(none)).toBeNull();
  });

  // fe#158: one file gone dropped the whole download, and its folder with the rest.
  it('keeps a downloaded book with a file gone as a failure holding the rest, to retry', () => {
    const e = downloadedEntry();
    e.manifest.files = e.manifest.files.map((f) => ({ ...f, bytes: 40 }));
    // Never "all of it kept", whatever the book's own file list says.
    expect(revive(e, [false, true])).toMatchObject({
      status: 'error',
      failure: { kind: 'missing', kept: 1 / 2 },
      progress: 1 / 2,
      bytes: 40,
      manifest: { files: [{ relPath: 'A/Book/02.mp3', localUri: 'stale:02', bytes: 40 }] },
    });
  });

  it('drops a keep-ahead download with a file gone (keep-ahead plans it again)', () => {
    expect(revive(downloadedEntry({ origin: 'keep-ahead' }), [false, true])).toBeNull();
    // The book the listener started keeps its files, to retry.
    expect(revive(downloadedEntry({ origin: 'auto' }), [false, true])?.failure?.kind).toBe(
      'missing',
    );
  });

  it("keeps a failure's files still there, with its cause", () => {
    expect(revive(failed(), [true, false])).toMatchObject({
      status: 'error',
      failure: { kind: 'network', kept: 1 / 3 },
      manifest: { files: [{ relPath: 'A/Book/01.mp3' }] },
    });
    // None left: a row to retry from the start, with nothing listed.
    expect(revive(failed(), [false, false])).toMatchObject({
      failure: { kind: 'network', kept: 0 },
      manifest: { files: [], coverUri: null },
    });
  });

  it('keeps a failure or a cut-short download with no finished file, to retry', () => {
    const none = failed();
    none.manifest.files = [];
    expect(revive(none, [])).toMatchObject({
      status: 'error',
      error: 'Failed to fetch',
      failure: { kind: 'network', kept: 0 },
      progress: 0,
    });
    for (const status of ['queued', 'downloading'] as const) {
      const cut = failed({ status, failure: undefined, error: undefined });
      cut.manifest.files = [];
      expect(revive(cut, [])?.failure).toEqual({ kind: 'interrupted', kept: 0 });
    }
    const ahead = failed({ origin: 'keep-ahead' });
    ahead.manifest.files = [];
    expect(revive(ahead, [])).toBeNull();
  });

  // v2.5.1 PLAYER-03: on web, a download whose files all landed was cut short only at the
  // check that the service worker plays it; "the app closed" misled.
  it('says a web download with every file saved still has to be checked', () => {
    const all = failed({ status: 'downloading', failure: undefined });
    all.manifest.files = [0, 1, 2].map((i) => ({
      relPath: `A/Book/0${i}.mp3`,
      localUri: `x:${i}`,
    }));
    mockEngine.verify = async () => true;
    expect(revive(all)?.failure).toEqual({ kind: 'unservable', kept: 1 });
    // A book with an ebook may have been cut short fetching it (after the audio).
    const withEbook = {
      ...all,
      manifest: {
        ...all.manifest,
        book: { ...all.manifest.book, ebook: { path: 'A/Book/Book.epub', size: 1000 } },
      },
    };
    expect(revive(withEbook)?.failure).toEqual({ kind: 'interrupted', kept: 1 });
    mockEngine.verify = undefined;
    expect(revive(all)?.failure).toEqual({ kind: 'interrupted', kept: 1 });
  });
});

describe("refreshing a downloaded book's chapters", () => {
  // The two files `downloadedEntry` lists, as the server's chapters answer names them.
  const fresh = (
    paths = ['A/Book/01.mp3', 'A/Book/02.mp3'],
    over: Partial<ChaptersResponse> = {},
  ): ChaptersResponse => ({
    library_id: 2,
    path: 'A/Book',
    duration: 120,
    is_folder: true,
    files: paths.map((rel_path, seq) => ({ rel_path, seq, duration: 60, format: 'mp3', size: 1 })),
    chapters: paths.map((file_path, index) => ({
      index,
      title: `Chapter ${index + 1}`,
      file_index: index,
      file_path,
      start: 0,
      end: 60,
      book_offset: index * 60,
    })),
    chapters_source: 'community',
    ...over,
  });
  /** The order a downloaded book's queue plays its files in: its chapters'. */
  const playOrder = (manifest: DownloadManifest) =>
    bookFileSpecs(manifest.book, manifest.chapters ?? undefined).map((s) => s.path);
  /** The query cache holds `data` as A/Book's chapters answer. */
  const cacheHolds = (data: ChaptersResponse) =>
    mockGetQueryData.mockImplementation((k: unknown) =>
      Array.isArray(k) && k[0] === 'chapters' && k[3] === 'A/Book' ? data : undefined,
    );
  afterEach(() => mockGetQueryData.mockReset());

  describe('refreshedChapters', () => {
    it('takes the fresh chapters when the audio files are the same', () => {
      const e = downloadedEntry();
      const next = refreshedChapters(e.manifest, fresh());
      expect(next?.chapters?.chapters_source).toBe('community');
      // Only the chapters move: the local audio and the rest stay as they were.
      expect(next).toEqual({ ...e.manifest, chapters: fresh() });
      expect(next?.files).toBe(e.manifest.files);
    });

    it('leaves the manifest alone when the files differ (a re-download)', () => {
      const e = downloadedEntry();
      expect(refreshedChapters(e.manifest, fresh(['A/Book/01.mp3']))).toBeNull();
      expect(refreshedChapters(e.manifest, fresh(['A/Book/01.mp3', 'A/Book/03.mp3']))).toBeNull();
      expect(refreshedChapters(e.manifest, fresh(['A/Book/01.mp3', 'A/Book/01.mp3']))).toBeNull();
      expect(
        refreshedChapters(e.manifest, fresh(['A/Book/01.mp3', 'A/Book/02.mp3', 'A/Book/03.mp3'])),
      ).toBeNull();
    });

    it('never takes the same files in another order (only a start that plays it does)', () => {
      const e = downloadedEntry();
      e.manifest.chapters = fresh(undefined, { chapters_source: undefined });
      expect(refreshedChapters(e.manifest, fresh(['A/Book/02.mp3', 'A/Book/01.mp3']))).toBeNull();
    });

    it('keeps each file on its own audio across a launch once its book took a new order', async () => {
      // Two extensions: a file named for another one's index would be missing on disk, and
      // the launch would drop the book and delete its folder.
      const paths = ['A/Book/01.mp3', 'A/Book/02.m4a'];
      const e = downloadedEntry();
      e.manifest.chapters = fresh(paths, { chapters_source: undefined });
      e.manifest.files = [
        { relPath: paths[0], localUri: 'live:c1:2:A/Book:0.mp3' },
        { relPath: paths[1], localUri: 'live:c1:2:A/Book:1.m4a' },
      ];
      const onDisk = new Set(e.manifest.files.map((f) => f.localUri));
      mockEngine.fileExists.mockImplementation(async (uri: string) => onDisk.has(uri));
      const key = downloadKey('c1', 2, 'A/Book');
      useDownloads.setState({ entries: { [key]: e } });
      adoptStartedChapters(
        { connectionId: 'c1', libraryId: 2, path: 'A/Book' },
        fresh([paths[1], paths[0]]),
      );
      await seed({ [key]: useDownloads.getState().entries[key] });

      await useDownloads.getState().hydrate();

      const after = useDownloads.getState().entries[key];
      expect(after?.status).toBe('downloaded');
      expect(mockEngine.removeBook).not.toHaveBeenCalled();
      expect(after.manifest.files).toEqual(e.manifest.files);
      expect(playOrder(after.manifest)).toEqual([paths[1], paths[0]]);
    });

    it('leaves the manifest alone when a file at the same path changed size (replaced in place)', () => {
      const e = downloadedEntry();
      e.manifest.chapters = fresh(undefined, { chapters_source: undefined });
      const replaced = fresh();
      replaced.files = replaced.files.map((f, i) => (i === 1 ? { ...f, size: 2 } : f));
      expect(refreshedChapters(e.manifest, replaced)).toBeNull();
      // The same sizes: the community chapters are taken.
      expect(refreshedChapters(e.manifest, fresh())?.chapters?.chapters_source).toBe('community');
    });

    it('reads the files from the chapters when the answer lists none', () => {
      const e = downloadedEntry();
      expect(refreshedChapters(e.manifest, fresh(undefined, { files: [] }))).not.toBeNull();
    });

    it('changes nothing when the saved chapters are already these', () => {
      const e = downloadedEntry();
      e.manifest.chapters = fresh();
      expect(refreshedChapters(e.manifest, fresh())).toBeNull();
      // An unchanged refetch hands back the very same object.
      expect(refreshedChapters(e.manifest, e.manifest.chapters)).toBeNull();
    });
  });

  describe('startChapterRefresh', () => {
    const answer = (data: unknown, manual?: boolean, key = ['chapters', 'c1', 2, 'A/Book']) =>
      emitAnswer(key, data, manual);
    let stop: () => void = () => {};
    // Fake timers, so the save `persistSoon` holds runs here and never leaks into the
    // next test (it would hold that test's save behind its own).
    beforeEach(() => {
      jest.useFakeTimers();
      stop = startChapterRefresh();
    });
    afterEach(() => {
      stop();
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    });

    it("saves the server's new chapters for a downloaded book with the same files", async () => {
      const e = downloadedEntry();
      useDownloads.setState({ entries: { [downloadKey('c1', 2, 'A/Book')]: e } });
      answer(fresh());
      const now = useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')];
      expect(now.manifest.chapters).toEqual(fresh());
      expect(now.manifest.files).toBe(e.manifest.files);
    });

    it('saves a burst of answers once, a moment later', async () => {
      // Each book with its own two files, answered with its own.
      const bFiles = ['B/Book/01.mp3', 'B/Book/02.mp3'];
      const a = downloadedEntry();
      const b = downloadedEntry({ path: 'B/Book' });
      b.manifest = {
        ...b.manifest,
        book: makeBook({ rel_path: 'B/Book' }),
        files: bFiles.map((relPath, i) => ({ relPath, localUri: `stale:b${i}` })),
      };
      useDownloads.setState({
        entries: { [downloadKey('c1', 2, 'A/Book')]: a, [downloadKey('c1', 2, 'B/Book')]: b },
      });
      // The in-memory AsyncStorage's setItem is a jest.fn (jest.setup.ts): count its calls.
      const save = AsyncStorage.setItem as jest.Mock;
      save.mockClear();
      answer(fresh());
      answer(fresh(bFiles, { path: 'B/Book' }), false, ['chapters', 'c1', 2, 'B/Book']);
      expect(save).not.toHaveBeenCalled();
      jest.advanceTimersByTime(2000);
      await saved();
      expect(save).toHaveBeenCalledTimes(1);
      const stored = await readPersisted();
      for (const k of Object.keys(stored)) {
        expect(stored[k].manifest.chapters?.chapters_source).toBe('community');
      }
      expect(Object.keys(stored)).toHaveLength(2);
    });

    it('leaves it alone when the files differ, the answer is a seed, or the book is not downloaded', () => {
      const e = downloadedEntry();
      const key = downloadKey('c1', 2, 'A/Book');
      useDownloads.setState({ entries: { [key]: e } });
      // Another file, before the book's last one (which the download holds).
      answer(fresh(['A/Book/09.mp3', 'A/Book/02.mp3']));
      answer(fresh(), true);
      answer(fresh(), false, ['item', 'c1', 2, 'A/Book']);
      answer(fresh(), false, ['chapters', 'c2', 2, 'A/Book']);
      expect(useDownloads.getState().entries[key]).toBe(e);
      const queued = downloadedEntry({ status: 'queued' });
      useDownloads.setState({ entries: { [key]: queued } });
      answer(fresh());
      expect(useDownloads.getState().entries[key]).toBe(queued);
    });

    it('keeps whether the download ends before the book does, by each answer (D3, fe#185)', () => {
      const key = downloadKey('c1', 2, 'A/Book');
      const e = downloadedEntry();
      useDownloads.setState({ entries: { [key]: e } });
      // The server's book now ends with a file the download lacks.
      answer(fresh(['A/Book/01.mp3', 'A/Book/02.mp3', 'A/Book/03.mp3']));
      const now = useDownloads.getState().entries[key].manifest;
      expect(now.endsBefore).toBe('A/Book/03.mp3');
      // Only that: its chapters name other files, so they stay the download's.
      expect(now.chapters).toBe(e.manifest.chapters);
      // An intro the download lacks is not an early end.
      answer(fresh(['A/Book/00.mp3', 'A/Book/01.mp3', 'A/Book/02.mp3']));
      expect(useDownloads.getState().entries[key].manifest).not.toHaveProperty('endsBefore');
      // Nor is a book whose server no longer has the file.
      useDownloads.setState({
        entries: { [key]: { ...e, manifest: { ...e.manifest, endsBefore: 'A/Book/03.mp3' } } },
      });
      answer(fresh());
      expect(useDownloads.getState().entries[key].manifest).not.toHaveProperty('endsBefore');
    });

    // Pixel 6a: a listen over such a download sent the downloaded part's length, and the
    // server refused every one (duration_mismatch). The download keeps the book's.
    it("keeps the server's book length with an early end, and drops it with the end", () => {
      const key = downloadKey('c1', 2, 'A/Book');
      const e = downloadedEntry();
      useDownloads.setState({ entries: { [key]: e } });
      const three = ['A/Book/01.mp3', 'A/Book/02.mp3', 'A/Book/03.mp3'];
      answer(fresh(three, { duration: 180 }));
      expect(useDownloads.getState().entries[key].manifest).toMatchObject({
        endsBefore: 'A/Book/03.mp3',
        bookDuration: 180,
      });
      // A later answer with the same end and a new length takes it; one with none keeps it.
      answer(fresh(three, { duration: 181 }));
      expect(useDownloads.getState().entries[key].manifest.bookDuration).toBe(181);
      answer(fresh(three, { duration: 0 }));
      expect(useDownloads.getState().entries[key].manifest.bookDuration).toBe(181);
      answer(fresh());
      const whole = useDownloads.getState().entries[key].manifest;
      expect(whole).not.toHaveProperty('endsBefore');
      expect(whole).not.toHaveProperty('bookDuration');
    });

    it('tells the listening outbox the book length of an early-ending download only', async () => {
      const key = downloadKey('c1', 2, 'A/Book');
      const e = downloadedEntry();
      useDownloads.setState({ entries: { [key]: e } });
      expect(await downloadBookLength('c1', 2, 'A/Book')).toBeUndefined();
      useDownloads.setState({
        entries: { [key]: { ...e, manifest: { ...e.manifest, endsBefore: 'A/Book/03.mp3' } } },
      });
      expect(await downloadBookLength('c1', 2, 'A/Book')).toBe(0); // its length not known
      answer(fresh(['A/Book/01.mp3', 'A/Book/02.mp3', 'A/Book/03.mp3'], { duration: 180 }));
      expect(await downloadBookLength('c1', 2, 'A/Book')).toBe(180);
    });

    describe('a new file order', () => {
      const key = downloadKey('c1', 2, 'A/Book');
      const ref = { connectionId: 'c1', libraryId: 2, path: 'A/Book' };
      const reordered = () => fresh(['A/Book/02.mp3', 'A/Book/01.mp3']);
      const order = () => playOrder(useDownloads.getState().entries[key].manifest);
      beforeEach(() => {
        // Downloaded from the server's old answer (its own chapters, in the old order).
        const e = downloadedEntry();
        e.manifest.chapters = fresh(undefined, { chapters_source: undefined });
        useDownloads.setState({ entries: { [key]: e } });
      });

      it('never comes from a background answer: JS cannot see what a native engine holds', async () => {
        const e = useDownloads.getState().entries[key];
        answer(reordered());
        expect(useDownloads.getState().entries[key]).toBe(e);
        // Nor from one the cache held when launch read the registry.
        await seed({ [key]: e });
        cacheHolds(reordered());
        await useDownloads.getState().hydrate();
        expect(useDownloads.getState().entries[key].manifest.chapters).toEqual(e.manifest.chapters);
      });

      it('is taken by a start that played it, with its chapters, nothing downloaded again', async () => {
        const e = useDownloads.getState().entries[key];
        adoptStartedChapters(ref, reordered());
        const now = useDownloads.getState().entries[key];
        expect(now.manifest.chapters).toEqual(reordered());
        expect(order()).toEqual(['A/Book/02.mp3', 'A/Book/01.mp3']);
        // The local files stay as the download wrote them (a file's index is its name on disk).
        expect(now.manifest.files).toBe(e.manifest.files);
        // Saved at once: a JS restart right after the start must find the order it played.
        await saved();
        expect((await readPersisted())[key]?.manifest.chapters).toEqual(reordered());
      });

      it('is not taken from a start whose chapters name other files, or another size', () => {
        const e = useDownloads.getState().entries[key];
        adoptStartedChapters(ref, fresh(['A/Book/02.mp3', 'A/Book/03.mp3']));
        adoptStartedChapters(ref, fresh(['A/Book/02.mp3']));
        const resized = reordered();
        resized.files = resized.files.map((f) =>
          f.rel_path === 'A/Book/01.mp3' ? { ...f, size: 2 } : f,
        );
        adoptStartedChapters(ref, resized);
        adoptStartedChapters({ ...ref, path: 'B/Book' }, reordered());
        // The same order is the background refresh's to take, not a start's (it can be older).
        adoptStartedChapters(ref, fresh());
        expect(useDownloads.getState().entries[key]).toBe(e);
      });
    });

    it('takes the answers the cache held before it started, and saves them', async () => {
      stop();
      const key = downloadKey('c1', 2, 'A/Book');
      useDownloads.setState({ entries: { [key]: downloadedEntry() } });
      const save = AsyncStorage.setItem as jest.Mock;
      save.mockClear();
      // The cache answers for the downloaded book only.
      mockGetQueryData.mockImplementation((key) =>
        JSON.stringify(key) === JSON.stringify(['chapters', 'c1', 2, 'A/Book'])
          ? fresh()
          : undefined,
      );
      try {
        stop = startChapterRefresh();
      } finally {
        mockGetQueryData.mockImplementation(() => undefined);
      }
      expect(useDownloads.getState().entries[key].manifest.chapters).toEqual(fresh());
      jest.advanceTimersByTime(2000);
      await saved();
      expect(save).toHaveBeenCalledTimes(1);
      expect((await readPersisted())[key]?.manifest.chapters).toEqual(fresh());
    });

    // fe#273: a partial download from before fe#272 had no book length until the server
    // answered again; the answer the cache already held gave it none.
    it("takes the book's end and length from an answer the cache held before it started", () => {
      stop();
      const key = downloadKey('c1', 2, 'A/Book');
      const e = downloadedEntry();
      useDownloads.setState({
        entries: { [key]: { ...e, manifest: { ...e.manifest, endsBefore: 'A/Book/03.mp3' } } },
      });
      const three = fresh(['A/Book/01.mp3', 'A/Book/02.mp3', 'A/Book/03.mp3'], { duration: 180 });
      mockGetQueryData.mockImplementation(() => three);
      try {
        stop = startChapterRefresh();
      } finally {
        mockGetQueryData.mockImplementation(() => undefined);
      }
      expect(useDownloads.getState().entries[key].manifest).toMatchObject({
        endsBefore: 'A/Book/03.mp3',
        bookDuration: 180,
      });
    });

    it('changes nothing at start when the cache holds only the manifest seed', () => {
      stop();
      const key = downloadKey('c1', 2, 'A/Book');
      const e = downloadedEntry();
      e.manifest.chapters = fresh();
      useDownloads.setState({ entries: { [key]: e } });
      // The seed is the manifest's own chapters (`seedOfflineMeta`), here a copy.
      mockGetQueryData.mockImplementation(() => fresh());
      try {
        stop = startChapterRefresh();
      } finally {
        mockGetQueryData.mockImplementation(() => undefined);
      }
      expect(useDownloads.getState().entries[key]).toBe(e);
    });

    // D3: the seed names only the downloaded files; read as an answer it said the download
    // holds the book's end, and the start's sweep dropped where the book really ends.
    it("keeps a partial download's end when the cache holds only the manifest seed", () => {
      stop();
      const key = downloadKey('c1', 2, 'A/Book');
      const e = downloadedEntry();
      e.manifest.chapters = fresh();
      e.manifest.endsBefore = 'A/Book/03.mp3';
      e.manifest.bookDuration = 180;
      useDownloads.setState({ entries: { [key]: e } });
      const seed = e.manifest.chapters;
      mockGetQueryData.mockImplementation(() => seed);
      try {
        stop = startChapterRefresh();
      } finally {
        mockGetQueryData.mockImplementation(() => undefined);
      }
      expect(useDownloads.getState().entries[key]).toBe(e);
    });

    // The saved-place lists count on them only while the server is away (`savedTimeline`).
    it("says a launch's seed is only a part of the book when the download ends early", async () => {
      const key = downloadKey('c1', 2, 'A/Book');
      const seeded = async (endsBefore?: string) => {
        const e = downloadedEntry();
        e.manifest.chapters = fresh();
        if (endsBefore) e.manifest.endsBefore = endsBefore;
        await seed({ [key]: e });
        mockSeedQuery.mockClear();
        await useDownloads.getState().hydrate();
        const call = mockSeedQuery.mock.calls.find(([k]) => (k as string[])[0] === 'chapters')!;
        return isPartChapters(call[1] as object);
      };
      expect(await seeded('A/Book/03.mp3')).toBe(true);
      expect(await seeded()).toBe(false);
    });

    it('stops listening once unsubscribed', () => {
      const e = downloadedEntry();
      const key = downloadKey('c1', 2, 'A/Book');
      useDownloads.setState({ entries: { [key]: e } });
      stop();
      answer(fresh());
      expect(useDownloads.getState().entries[key]).toBe(e);
    });
  });

  // `startChapterRefresh` sees only answers for a book already downloaded: one that landed
  // before (while the files did, or before launch read the registry) is taken from the cache.
  describe('an answer that landed before the book was downloaded', () => {
    const key = downloadKey('c1', 2, 'A/Book');

    it('is taken when the download finishes', async () => {
      mockResolveClient.mockReturnValue({
        coverUrl: () => 'cover',
        proxyHeadersFor: () => undefined,
        streamUrl: (_lib: number, p: string) => `stream:${p}`,
      } as unknown as ApiClient);
      mockEngine.downloadFile.mockImplementation(
        async (_c, _l, _p, name: string) => `local:${name}`,
      );
      const before = fresh(undefined, { chapters_source: undefined });
      cacheHolds(fresh());
      useDownloads.getState().download('c1', 2, makeBook({ files: before.files }), before);
      await new Promise((r) => setTimeout(r, 0));
      const done = useDownloads.getState().entries[key];
      expect(done?.status).toBe('downloaded');
      expect(done?.manifest.chapters).toEqual(fresh());
    });

    it('is taken when launch reads the registry, and saved', async () => {
      await seed({ [key]: downloadedEntry() });
      cacheHolds(fresh());
      await useDownloads.getState().hydrate();
      expect(useDownloads.getState().entries[key]?.manifest.chapters).toEqual(fresh());
      expect((await readPersisted())[key]?.manifest.chapters).toEqual(fresh());
    });
  });
});

describe('hydrate concurrency', () => {
  it('preserves an entry added by a concurrent download() during hydrate', async () => {
    const savedKey = downloadKey('c1', 2, 'A/Book');
    await seed({ [savedKey]: downloadedEntry() });
    // Fire a download() for a different book while hydrate is mid-flight (on the first
    // fileExists probe of the entry being hydrated) - the exact clobber window.
    mockEngine.fileExists.mockImplementationOnce(async () => {
      useDownloads.getState().download('c1', 3, makeBook({ rel_path: 'Z/New' }));
      return true;
    });

    await useDownloads.getState().hydrate();

    // The hydrated entry survives AND the concurrently-added one is not clobbered by the
    // final set() rebuilt from the stale start-of-hydrate snapshot.
    expect(useDownloads.getState().entries[savedKey]?.status).toBe('downloaded');
    const concurrent = useDownloads.getState().entries[downloadKey('c1', 3, 'Z/New')];
    expect(concurrent).toBeDefined();
    expect(concurrent?.path).toBe('Z/New');
    // ...and it's persisted too, not just in memory.
    expect(Object.keys(await readPersisted())).toEqual(
      expect.arrayContaining([savedKey, downloadKey('c1', 3, 'Z/New')]),
    );
  });
});

describe('hydrate holds off what needs the registry', () => {
  const savedKey = downloadKey('c1', 2, 'A/Book');

  // fe#273: unread, it answered "no early end" for every book.
  it("the download end check rejects until the registry is read, then answers the download's", async () => {
    useDownloads.setState({ hydrated: false, entries: {} });
    await expect(downloadEndsBefore('c1', 2, 'A/Book')).rejects.toThrow('not read');
    const e = downloadedEntry();
    await seed({ [savedKey]: { ...e, manifest: { ...e.manifest, endsBefore: 'A/Book/03.mp3' } } });
    await useDownloads.getState().hydrate();
    await expect(downloadEndsBefore('c1', 2, 'A/Book')).resolves.toBe('A/Book/03.mp3');
  });

  it('a download() of a saved book during hydrate answers exists, never fetching over it', async () => {
    await seed({ [savedKey]: downloadedEntry() });
    let outcome: Promise<unknown> | undefined;
    mockEngine.fileExists.mockImplementationOnce(async () => {
      outcome = useDownloads.getState().download('c1', 2, makeBook());
      return true;
    });
    await useDownloads.getState().hydrate();
    await expect(outcome).resolves.toBe('exists');
    expect(mockEngine.downloadFile).not.toHaveBeenCalled();
    expect(useDownloads.getState().entries[savedKey]?.status).toBe('downloaded');
  });

  // Native has one runtime: the registry it last wrote stands for the stored one, and a
  // save does not read it again first.
  it('native saves read the stored registry once, then write from the copy they wrote', async () => {
    const other = downloadKey('c1', 2, 'B/Book');
    await seed({ [savedKey]: downloadedEntry(), [other]: downloadedEntry({ path: 'B/Book' }) });
    await useDownloads.getState().hydrate();
    const reads = () =>
      (AsyncStorage.getItem as jest.Mock).mock.calls.filter(([k]) => k === KEY).length;
    await useDownloads.getState().remove('c1', 2, 'A/Book');
    const first = reads();
    await useDownloads.getState().remove('c1', 2, 'B/Book');
    expect(reads()).toBe(first);
    expect(await readPersisted()).toEqual({});
  });

  // Another web tab playing the book hears of the removal only from the stored registry.
  it('a removal is saved before its files are deleted', async () => {
    await seed({ [savedKey]: downloadedEntry() });
    await useDownloads.getState().hydrate();
    const save = AsyncStorage.setItem as jest.Mock;
    save.mockClear();
    mockEngine.removeBook.mockClear();
    await useDownloads.getState().remove('c1', 2, 'A/Book');
    const writes = save.mock.invocationCallOrder.filter((_, i) => save.mock.calls[i][0] === KEY);
    expect(writes).not.toHaveLength(0);
    expect(writes[0]).toBeLessThan(mockEngine.removeBook.mock.invocationCallOrder[0]);
    expect(await readPersisted()).toEqual({});
  });

  it('a save during hydrate never writes over the saved registry', async () => {
    await seed({ [savedKey]: downloadedEntry() });
    let mid: Record<string, DownloadEntry> | undefined;
    mockEngine.fileExists.mockImplementationOnce(async () => {
      // cancel() saves the registry; mid-hydrate the live entries are still empty.
      useDownloads.getState().cancel('c1', 9, 'Other');
      await new Promise((r) => setTimeout(r, 0));
      mid = await readPersisted();
      return true;
    });
    await useDownloads.getState().hydrate();
    expect(Object.keys(mid ?? {})).toEqual([savedKey]);
    expect(Object.keys(await readPersisted())).toEqual([savedKey]);
  });

  // fe#153: the cancel deleted the files at once, and the read's merge put the entry back.
  it('a cancel() during hydrate stays cancelled, its files deleted after the read', async () => {
    await seed({ [savedKey]: { ...downloadedEntry(), status: 'error' } });
    let deletedMidRead = false;
    mockEngine.fileExists.mockImplementationOnce(async () => {
      useDownloads.getState().cancel('c1', 2, 'A/Book');
      await new Promise((r) => setTimeout(r, 0));
      deletedMidRead = mockEngine.removeBook.mock.calls.length > 0;
      return true;
    });
    await useDownloads.getState().hydrate();
    await saved();
    expect(deletedMidRead).toBe(false);
    expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'A/Book');
    expect(useDownloads.getState().entries[savedKey]).toBeUndefined();
    expect((await readPersisted())[savedKey]).toBeUndefined();
  });

  it('reads the saved entries side by side, not one after another', async () => {
    const other = downloadKey('c1', 2, 'B/Book');
    await seed({ [savedKey]: downloadedEntry(), [other]: downloadedEntry({ path: 'B/Book' }) });
    // The first book's check waits until the second book's has started.
    let started!: () => void;
    const secondStarted = new Promise<void>((r) => (started = r));
    mockEngine.fileExists.mockImplementation(async (uri: string) => {
      if (uri.includes('B/Book')) started();
      else await secondStarted;
      return true;
    });
    await useDownloads.getState().hydrate();
    expect(Object.keys(useDownloads.getState().entries)).toEqual([savedKey, other]);
  });

  // A failed read ends the launch's wait: a read still under way then would empty or rename
  // a folder under the download that stopped waiting for it.
  it("ends every entry's read before a failed read is thrown on", async () => {
    const other = downloadKey('c1', 2, 'B/Book');
    await seed({ [savedKey]: downloadedEntry(), [other]: downloadedEntry({ path: 'B/Book' }) });
    let otherRead = false;
    mockEngine.fileExists.mockImplementation(async (uri: string) => {
      if (!uri.includes('B/Book')) throw new Error('storage gone');
      await new Promise((r) => setTimeout(r, 0));
      otherRead = true;
      return false;
    });
    await expect(useDownloads.getState().hydrate()).rejects.toThrow('storage gone');
    expect(otherRead).toBe(true);
    expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'B/Book');
  });

  // Under a storage that fails, nothing more is relocated, renamed or emptied than was
  // already under way.
  it('starts no further read once one has failed', async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `N/Book ${i}`);
    await seed(
      Object.fromEntries(
        paths.map((path) => [downloadKey('c1', 2, path), downloadedEntry({ path })]),
      ),
    );
    const asked = new Set<string>();
    mockEngine.fileExists.mockImplementation(async (uri: string) => {
      const path = paths.find((p) => uri.includes(`${p}:`) || uri.includes(`${p}/`));
      if (path) asked.add(path);
      await new Promise((r) => setTimeout(r, 0));
      throw new Error('storage gone');
    });
    await expect(useDownloads.getState().hydrate()).rejects.toThrow('storage gone');
    expect(asked.size).toBeGreaterThan(0);
    expect(asked.size).toBeLessThanOrEqual(8);
  });

  it('a remove() during hydrate stays removed', async () => {
    await seed({ [savedKey]: downloadedEntry() });
    let removed: Promise<void> | undefined;
    mockEngine.fileExists.mockImplementationOnce(async () => {
      removed = useDownloads.getState().remove('c1', 2, 'A/Book');
      return true;
    });
    await useDownloads.getState().hydrate();
    await removed;
    expect(useDownloads.getState().entries[savedKey]).toBeUndefined();
    expect((await readPersisted())[savedKey]).toBeUndefined();
  });
});

// v2.5.1 PLAYER-03: with no service worker controlling the page, a download ran to 100%
// and was then refused, its bytes held. It is refused up front now.
describe("download() waits for the launch's offline check", () => {
  function client() {
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: (_lib: number, p: string) => `stream:${p}`,
    } as unknown as ApiClient);
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => `live:${name}`);
  }

  it('refuses a download asked for while the check runs, when it fails', async () => {
    client();
    let answer!: (ok: boolean) => void;
    mockEngine.probe = () => new Promise<boolean>((r) => (answer = r));
    // fe#600: what the store offers is final only once the check has settled.
    useDownloads.setState({ supportChecked: false });
    const hydrated = useDownloads.getState().hydrate();
    await new Promise((r) => setTimeout(r, 0));
    expect(useDownloads.getState().supportChecked).toBe(false);

    const outcome = useDownloads.getState().download('c1', 2, threeFileBook());
    answer(false);
    await expect(outcome).resolves.toBe('unsupported');
    await hydrated;
    expect(useDownloads.getState().supportChecked).toBe(true);

    expect(mockEngine.downloadFile).not.toHaveBeenCalled();
    expect(useDownloads.getState().entries).toEqual({});
    expect(useDownloads.getState().supported).toBe(false);
    // And any later ask, whoever asks.
    await expect(
      useDownloads.getState().download('c1', 2, threeFileBook(), undefined, 'keep-ahead'),
    ).resolves.toBe('unsupported');
  });

  it('stops waiting on the check once it is over, when the launch read failed', async () => {
    client();
    await seed({ [downloadKey('c1', 2, 'Old/Book')]: downloadedEntry({ path: 'Old/Book' }) });
    mockEngine.fileExists.mockRejectedValueOnce(new Error('storage gone'));
    mockEngine.probe = async () => true;
    await expect(useDownloads.getState().hydrate()).rejects.toThrow('storage gone');

    await expect(useDownloads.getState().download('c1', 2, threeFileBook())).resolves.toBe(
      'queued',
    );
    await new Promise((r) => setTimeout(r, 0));
  });

  it('gives up on a book the listener cancelled while it waited for the check', async () => {
    client();
    let answer!: (ok: boolean) => void;
    mockEngine.probe = () => new Promise<boolean>((r) => (answer = r));
    const hydrated = useDownloads.getState().hydrate();
    await new Promise((r) => setTimeout(r, 0));

    const outcome = useDownloads.getState().download('c1', 2, threeFileBook());
    useDownloads.getState().cancel('c1', 2, 'A/Book');
    answer(true);
    await expect(outcome).resolves.toBe('declined');
    await hydrated;
    await new Promise((r) => setTimeout(r, 0));
    expect(mockEngine.downloadFile).not.toHaveBeenCalled();
    expect(useDownloads.getState().entries).toEqual({});
  });

  it('lets it through once the check passes', async () => {
    client();
    let answer!: (ok: boolean) => void;
    mockEngine.probe = () => new Promise<boolean>((r) => (answer = r));
    const hydrated = useDownloads.getState().hydrate();
    await new Promise((r) => setTimeout(r, 0));

    const outcome = useDownloads.getState().download('c1', 2, threeFileBook());
    answer(true);
    await expect(outcome).resolves.toBe('queued');
    await hydrated;
    await new Promise((r) => setTimeout(r, 0));

    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')]?.status).toBe(
      'downloaded',
    );
  });
});

describe('download() per-connection routing', () => {
  function fakeApi(): ApiClient {
    return {
      coverUrl: jest.fn((lib: number, path: string) => `cover:${lib}:${path}`),
      proxyHeadersFor: () => undefined,
      streamUrl: jest.fn((lib: number, path: string) => `stream:${lib}:${path}`),
    } as unknown as ApiClient;
  }

  function routeClients(map: Record<string, ApiClient | null>) {
    mockResolveClient.mockImplementation((cid: string) => map[cid] ?? null);
  }

  async function settle() {
    // Let the async runQueue/runOne microtasks drain (two macrotasks to be safe).
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  }

  it('stamps the entry connectionId and errors when that connection is gone', async () => {
    mockResolveClient.mockReturnValue(null); // connection removed → unroutable
    const key = downloadKey('c2', 2, 'A/Book');
    useDownloads.getState().download('c2', 2, makeBook());
    await settle();

    const e = useDownloads.getState().entries[key];
    expect(e?.connectionId).toBe('c2');
    expect(e?.status).toBe('error');
    expect(e?.error).toBe('Server connection removed');
  });

  it('resolves each entry through its OWN connection client (no shared-client race)', async () => {
    const c1 = fakeApi();
    const c2 = fakeApi();
    routeClients({ c1, c2 });
    mockEngine.downloadFile.mockResolvedValue('file:uri');

    useDownloads.getState().download('c1', 2, makeBook({ rel_path: 'A/One' }));
    useDownloads.getState().download('c2', 2, makeBook({ rel_path: 'A/Two' }));
    await settle();

    // Each download used its own server's client to build the media URLs.
    expect(c1.streamUrl as jest.Mock).toHaveBeenCalled();
    expect(c2.streamUrl as jest.Mock).toHaveBeenCalled();
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'A/One')]?.status).toBe(
      'downloaded',
    );
    expect(useDownloads.getState().entries[downloadKey('c2', 2, 'A/Two')]?.status).toBe(
      'downloaded',
    );
  });
});

// fe#166: podcast episodes download (D1); one not on its server waits there first, off the
// one-at-a-time queue (D2).
describe('podcast episodes', () => {
  const info = (downloaded: boolean, over: Partial<NonNullable<Book['episode']>> = {}) => ({
    show_path: 'Show',
    published: null,
    season: null,
    episode: null,
    episode_type: 'full',
    explicit: false,
    downloaded,
    duration_source: 'file',
    removed: false,
    ...over,
  });
  const episodeBook = (downloaded: boolean, over: Partial<Book> = {}) =>
    makeBook({
      rel_path: 'Show/Monday.mp3',
      is_folder: false,
      title: 'Monday',
      size: 100,
      episode: info(downloaded),
      ...over,
    });
  const chapters = {
    chapters: [],
    files: [{ rel_path: 'Show/Monday.mp3', seq: 0, duration: 60, format: 'mp3', size: 100 }],
  } as unknown as ChaptersResponse;
  const key = downloadKey('c1', 2, 'Show/Monday.mp3');
  const entry = () => useDownloads.getState().entries[key];
  const api = {
    coverUrl: (lib: number, path: string) => `cover:${lib}:${path}`,
    proxyHeadersFor: () => undefined,
    streamUrl: (lib: number, path: string) => `stream:${lib}:${path}`,
  } as unknown as ApiClient;
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };

  beforeEach(() => {
    mockWaits.length = 0;
    mockStopWaiting.mockReset();
    mockResolveClient.mockReturnValue(api);
    mockEngine.downloadFile.mockImplementation(
      async (_c: string, _l: number, path: string, name: string) => `local:${path}:${name}`,
    );
    mockGetQueryData.mockImplementation((k: unknown) =>
      Array.isArray(k) && k[0] === 'podcastShows'
        ? [{ path: 'Show', title: 'The Show' }]
        : undefined,
    );
  });
  afterEach(() => {
    mockFetchQuery.mockReset().mockRejectedValue(new Error('not mocked'));
  });

  it('downloads an episode its server has, as a book (no longer unsupported)', async () => {
    await expect(
      useDownloads.getState().download('c1', 2, episodeBook(true), chapters),
    ).resolves.toBe('queued');
    await settle();
    expect(mockWaits).toHaveLength(0);
    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.manifest.files.map((f) => f.relPath)).toEqual(['Show/Monday.mp3']);
    // The show's title goes with it (the Downloads page's second line).
    expect(entry()?.manifest.showTitle).toBe('The Show');
  });

  // fe#279: "Keep the latest episodes" and its prune.
  describe('the latest episodes', () => {
    const kept = (over: Partial<DownloadEntry> = {}) =>
      downloadedEntry({
        connectionId: 'c1',
        libraryId: 2,
        path: 'Show/Monday.mp3',
        origin: 'episodes',
        manifest: { ...downloadedEntry().manifest, book: episodeBook(true) },
        ...over,
      });
    const hold = (e: DownloadEntry) => useDownloads.setState({ entries: { [key]: e } });
    const prune = () => useDownloads.getState().prune('c1', 2, 'Show/Monday.mp3');
    beforeEach(() => {
      useSettings.setState({ keepEpisodes: 1, autoDownloadNext: 'wifi' });
      mockFetchQuery.mockImplementation(async ({ queryKey }) =>
        queryKey[0] === 'item' ? episodeBook(true) : chapters,
      );
    });
    afterEach(() => {
      useSettings.setState({ keepEpisodes: 0 });
      mockCanAutoDownload.mockReset().mockResolvedValue(true);
    });

    it('downloads one its server holds, and never asks a server to fetch one', async () => {
      const ask = (book: Book) =>
        useDownloads.getState().download('c1', 2, book, chapters, 'episodes');
      await expect(ask(episodeBook(false))).resolves.toBe('declined');
      expect(mockWaits).toHaveLength(0);
      expect(entry()).toBeUndefined();
      await expect(ask(episodeBook(true))).resolves.toBe('queued');
      await settle();
      expect(entry()).toMatchObject({ status: 'downloaded', origin: 'episodes' });
    });

    it.each<[string, () => void]>([
      [
        'its server let the file go',
        () => mockFetchQuery.mockImplementation(async () => episodeBook(false)),
      ],
      // Streaming one its server may not have would have the server fetch it.
      [
        'its server can’t say whether it has it',
        () => mockFetchQuery.mockImplementation(async () => Promise.reject(new Error('down'))),
      ],
      ['the device left Wi-Fi', () => mockCanAutoDownload.mockResolvedValue(false)],
      ['the setting was turned off', () => useSettings.setState({ keepEpisodes: 0 })],
    ])('drops one waiting its turn once %s', async (_what, change) => {
      change();
      await useDownloads.getState().download('c1', 2, episodeBook(true), chapters, 'episodes');
      await settle();
      expect(entry()).toBeUndefined();
      expect(mockEngine.downloadFile).not.toHaveBeenCalled();
      expect(isDeclined('c1', 2, 'Show/Monday.mp3')).toBe(false);
    });

    // A queue of two, by the real cache's rule: an item read less than `staleTime` ago is
    // not asked for again.
    describe('with its item read a moment ago', () => {
      const tuesdayKey = downloadKey('c1', 2, 'Show/Tuesday.mp3');
      const tuesday = () => useDownloads.getState().entries[tuesdayKey];
      const onServer = { 'Show/Monday.mp3': true, 'Show/Tuesday.mp3': true };
      const episode = (path: keyof typeof onServer) =>
        episodeBook(onServer[path], { rel_path: path });
      const askBoth = async () => {
        for (const path of ['Show/Monday.mp3', 'Show/Tuesday.mp3'] as const) {
          const files = [{ ...chapters.files[0], rel_path: path }];
          await useDownloads
            .getState()
            .download('c1', 2, episode(path), { ...chapters, files }, 'episodes');
        }
      };
      const streamed = () =>
        mockEngine.downloadFile.mock.calls
          .map((c: unknown[]) => String(c[4]))
          .filter((url: string) => url.startsWith('stream:'));
      let asked: string[];
      beforeEach(() => {
        onServer['Show/Monday.mp3'] = onServer['Show/Tuesday.mp3'] = true;
        asked = [];
        mockFetchQuery.mockImplementation(async (o) => {
          const path = o.queryKey[3] as keyof typeof onServer;
          if ((o as { staleTime?: number }).staleTime) return episodeBook(true, { rel_path: path });
          asked.push(path);
          return episode(path);
        });
      });

      it('asks the server again at the turn of one that waited, and only for that one', async () => {
        let land!: () => void;
        mockEngine.downloadFile.mockImplementationOnce(async () => 'cover');
        mockEngine.downloadFile.mockImplementationOnce(
          () => new Promise((r) => (land = () => r('local:monday'))),
        );
        await askBoth();
        await settle();
        // Started as it was queued, on the item its planner just read.
        expect(entry()?.status).toBe('downloading');
        expect(asked).toEqual([]);
        // The file of the one behind it goes meanwhile.
        onServer['Show/Tuesday.mp3'] = false;
        land();
        await settle();
        expect(entry()?.status).toBe('downloaded');
        expect(asked).toEqual(['Show/Tuesday.mp3']);
        expect(tuesday()).toBeUndefined();
        // The lists say so too, or its planner would ask for it again.
        expect(mockMarkEpisodeGone.mock.calls.map((c) => c.slice(1))).toEqual([
          ['c1', 2, 'Show', 'Show/Tuesday.mp3'],
        ]);
        expect(streamed()).toEqual(['stream:2:Show/Monday.mp3']);
      });

      it.each<[string, number, boolean]>([
        ['drops', 503, false],
        ['drops', 404, false],
        ['fails', 503, true],
        ['fails', 500, false],
      ])('%s one whose stream answers %i (still listed: %s)', async (end, status, listed) => {
        mockEngine.downloadFile.mockImplementation(async (...a: unknown[]) => {
          if (a[4] !== 'stream:2:Show/Monday.mp3') return 'local';
          onServer['Show/Monday.mp3'] = listed;
          throw new Error(`Download failed (${status})`);
        });
        await askBoth();
        await settle();
        if (end === 'drops') expect(entry()).toBeUndefined();
        else expect(entry()).toMatchObject({ status: 'error', failure: { status } });
        expect(isDeclined('c1', 2, 'Show/Monday.mp3')).toBe(false);
        expect(tuesday()?.status).toBe('downloaded');
      });

      it('drops one whose stream answers 503 while its item can’t be read', async () => {
        mockEngine.downloadFile.mockImplementation(async (...a: unknown[]) => {
          if (a[4] !== 'stream:2:Show/Monday.mp3') return 'local';
          mockFetchQuery.mockRejectedValue(new Error('busy'));
          throw new Error('Download failed (503)');
        });
        await useDownloads
          .getState()
          .download('c1', 2, episode('Show/Monday.mp3'), chapters, 'episodes');
        await settle();
        // A server that is down: planned again once it answers, not left as a failure that is
        // never retried. The lists keep what they say.
        expect(entry()).toBeUndefined();
        expect(isDeclined('c1', 2, 'Show/Monday.mp3')).toBe(false);
        expect(mockMarkEpisodeGone).not.toHaveBeenCalled();
      });
    });

    it('leaves one the listener asked for while it was being checked', async () => {
      let answer!: (book: Book) => void;
      mockFetchQuery.mockImplementation(() => new Promise((r) => (answer = r as typeof answer)));
      await useDownloads.getState().download('c1', 2, episodeBook(true), chapters, 'episodes');
      await settle();
      void useDownloads.getState().download('c1', 2, episodeBook(true), chapters);
      answer(episodeBook(false));
      await settle();
      expect(entry()).toMatchObject({ origin: 'listener', status: 'downloaded' });
    });

    it('prunes its own, files and all, without marking it declined', async () => {
      hold(kept());
      await expect(prune()).resolves.toBe(true);
      expect(entry()).toBeUndefined();
      expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'Show/Monday.mp3');
      expect(isDeclined('c1', 2, 'Show/Monday.mp3')).toBe(false);
    });

    it.each<[string, Partial<DownloadEntry>]>([
      ["the listener's", { origin: 'listener' }],
      ['one saved before origins existed', { origin: undefined }],
      ['one downloaded when it was started', { origin: 'auto' }],
      ["a book's", { origin: 'keep-ahead' }],
      ['one being transferred', { status: 'downloading' }],
    ])('never prunes %s', async (_what, over) => {
      hold(kept(over));
      await expect(prune()).resolves.toBe(false);
      expect(entry()).toBeDefined();
      expect(mockEngine.removeBook).not.toHaveBeenCalled();
    });

    it('never prunes one another tab is running', async () => {
      hold(kept({ status: 'queued' }));
      useDownloads.setState({ elsewhere: { [key]: true } });
      await expect(prune()).resolves.toBe(false);
      expect(entry()).toBeDefined();
      useDownloads.setState({ elsewhere: {} });
    });

    it("becomes the listener's once they ask for it, so it is never pruned", async () => {
      hold(kept());
      await expect(
        useDownloads.getState().download('c1', 2, episodeBook(true), chapters),
      ).resolves.toBe('exists');
      expect(entry()?.origin).toBe('listener');
      await expect(prune()).resolves.toBe(false);
      // An automatic ask takes nothing over.
      hold(kept());
      await useDownloads.getState().download('c1', 2, episodeBook(true), chapters, 'auto');
      expect(entry()?.origin).toBe('episodes');
    });

    it('is dropped by a launch that finds it cut short, never left to retry', () => {
      const none: boolean[] = [false, false];
      expect(reviveEntry(kept({ status: 'downloading' }), none)).toBeNull();
      expect(reviveEntry(kept(), [true, false])).toBeNull();
      expect(reviveEntry(kept(), [true, true])).not.toBeNull();
    });

    // An upgrade: a registry an older app saved has no download of this rule's.
    it("keeps every download of an older app's registry, and prunes none of it", async () => {
      const older = kept({ origin: undefined });
      const started = kept({ origin: 'auto', path: 'Show/Tuesday.mp3' });
      const startedKey = downloadKey('c1', 2, 'Show/Tuesday.mp3');
      await AsyncStorage.setItem(KEY, JSON.stringify({ [key]: older, [startedKey]: started }));
      useDownloads.setState({ entries: {}, hydrated: false });
      await useDownloads.getState().hydrate();
      expect(entry()).toMatchObject({ status: 'downloaded' });
      expect(useDownloads.getState().entries[startedKey]).toMatchObject({ origin: 'auto' });
      await expect(prune()).resolves.toBe(false);
      await expect(useDownloads.getState().prune('c1', 2, 'Show/Tuesday.mp3')).resolves.toBe(false);
      expect(mockEngine.removeBook).not.toHaveBeenCalled();
    });
  });

  it("looks an episode given without chapters up first (the row's list shape)", async () => {
    const full = episodeBook(true, { description: 'full' });
    mockFetchQuery.mockImplementation(async ({ queryKey }) =>
      queryKey[0] === 'item' ? full : chapters,
    );
    await useDownloads.getState().download('c1', 2, episodeBook(true));
    await settle();
    expect(entry()?.manifest.book.description).toBe('full');
    expect(entry()?.manifest.chapters).toBe(chapters);
  });

  it('waits for an absent episode given without chapters before reading either', async () => {
    mockFetchQuery.mockClear();
    await expect(useDownloads.getState().download('c1', 2, episodeBook(false))).resolves.toBe(
      'queued',
    );
    // On the row at once, with nothing asked: both are read once its server has the file.
    expect(mockFetchQuery).not.toHaveBeenCalled();
    expect(mockWaits).toHaveLength(1);
    expect(entry()).toMatchObject({ status: 'queued', serverFetch: { percent: null } });
    mockFetchQuery.mockImplementation(async ({ queryKey }) =>
      queryKey[0] === 'item' ? episodeBook(true) : chapters,
    );
    mockWaits[0].hooks.onEnd({ kind: 'ready' });
    await settle();
    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.manifest.chapters).toBe(chapters);
  });

  it('reads nothing before the wait on web either, its list shape decided once ready (fe#280)', async () => {
    const prevOS = Platform.OS;
    Platform.OS = 'web';
    try {
      mockFetchQuery.mockClear();
      await expect(useDownloads.getState().download('c1', 2, episodeBook(false))).resolves.toBe(
        'queued',
      );
      expect(mockFetchQuery).not.toHaveBeenCalled();
      expect(mockWaits).toHaveLength(1);
    } finally {
      Platform.OS = prevOS;
    }
  });

  it('an absent episode waits off the queue while other books download, then downloads', async () => {
    await expect(
      useDownloads.getState().download('c1', 2, episodeBook(false), chapters),
    ).resolves.toBe('queued');
    expect(mockWaits).toHaveLength(1);
    expect(mockWaits[0].ref).toEqual({
      key,
      connectionId: 'c1',
      libraryId: 2,
      path: 'Show/Monday.mp3',
    });
    expect(mockWaits[0].opts).toEqual({ retry: false });
    expect(entry()).toMatchObject({ status: 'queued', serverFetch: { percent: null } });

    // Another download runs meanwhile: the episode holds up nothing.
    useDownloads.getState().download('c1', 2, makeBook({ rel_path: 'A/Other' }));
    await settle();
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'A/Other')]?.status).toBe(
      'downloaded',
    );
    expect(entry()?.status).toBe('queued');
    expect(mockEngine.downloadFile.mock.calls.some((c) => c[2] === 'Show/Monday.mp3')).toBe(false);

    // The server's fetch moves: the row says how far, and the episode page and an open row
    // menu read it (fe#280).
    const { queryClient } = jest.requireMock('@/api/provider');
    const fetching = { state: 'fetching', bytes_received: 400, bytes_total: 1000 } as const;
    mockWaits[0].hooks.onStatus(fetching);
    expect(entry()?.serverFetch).toEqual({ percent: 40 });
    expect(queryClient.setQueryData).toHaveBeenCalledWith(
      ['podcastFetch', 'c1', 2, 'Show/Monday.mp3'],
      fetching,
    );

    // On the server: read again (its file's own size), then downloaded like any book.
    const ready = episodeBook(true);
    mockFetchQuery.mockImplementation(async ({ queryKey }) =>
      queryKey[0] === 'item' ? ready : chapters,
    );
    mockWaits[0].hooks.onEnd({ kind: 'ready' });
    await settle();
    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.serverFetch).toBeUndefined();
    expect(entry()?.manifest.book.episode?.downloaded).toBe(true);
    // Marked on its server in the show's cached lists, by its item (fe#280).
    expect(mockMarkEpisodeOnServer).toHaveBeenLastCalledWith(
      queryClient,
      'c1',
      2,
      'Show',
      'Show/Monday.mp3',
      ready,
    );
  });

  it('downloads it even when the read after ready fails, its lists left to be read again', async () => {
    const absent = episodeBook(false);
    await useDownloads.getState().download('c1', 2, absent, chapters);
    mockWaits[0].hooks.onEnd({ kind: 'ready' });
    await settle();
    expect(entry()?.status).toBe('downloaded');
    expect(entry()?.manifest.book.episode?.downloaded).toBe(true);
    // The lists are given the older answer, which marks nothing (`markEpisodeOnServer`).
    expect(mockMarkEpisodeOnServer.mock.calls.at(-1)?.[5]).toBe(absent);
  });

  it("fails a fetch its server couldn't make, with the code; Retry POSTs", async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    mockWaits[0].hooks.onEnd({ kind: 'failed', code: 'too_large' });
    expect(entry()).toMatchObject({
      status: 'error',
      failure: { kind: 'serverFetch', code: 'too_large', kept: 0 },
    });
    expect(entry()?.serverFetch).toBeUndefined();
    await saved();
    expect((await readPersisted())[key]?.status).toBe('error');

    await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters);
    expect(mockWaits).toHaveLength(2);
    expect(mockWaits[1].opts).toEqual({ retry: true });
    expect(entry()).toMatchObject({ status: 'queued', serverFetch: { percent: null } });
  });

  it("saves a Retry's POST until its server answers it (fe#280)", async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    mockWaits[0].hooks.onEnd({ kind: 'failed', code: null });
    await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters);
    expect(entry()?.serverFetch).toEqual({ percent: null, refetch: true });
    await saved();
    expect((await readPersisted())[key]?.serverFetch).toEqual({ percent: null, refetch: true });
    // Five on their way already: the POST is asked again, still owed.
    mockWaits[1].hooks.onStatus({ state: 'unavailable', error: { code: 'fetch_limit' } } as never);
    expect(entry()?.serverFetch).toEqual({ percent: null, refetch: true });
    // Still owed when that refusal names how far an earlier fetch got.
    mockWaits[1].hooks.onStatus({
      state: 'unavailable',
      error: { code: 'fetch_limit' },
      bytes_received: 400,
      bytes_total: 1000,
    } as never);
    expect(entry()?.serverFetch).toEqual({ percent: 40, refetch: true });
    // The server took the POST: the fetch is on its way, and a restart asks the stream.
    mockWaits[1].hooks.onStatus({ state: 'queued' });
    expect(entry()?.serverFetch).toEqual({ percent: null });
    await saved();
    expect((await readPersisted())[key]?.serverFetch).toEqual({ percent: null });
  });

  it('a Retry signed out before its POST got through POSTs after the sign-in (fe#280)', async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    mockWaits[0].hooks.onEnd({ kind: 'failed', code: null });
    await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters);
    mockWaits[1].hooks.onEnd({ kind: 'signedOut' });
    expect(entry()?.failure).toEqual({ kind: 'signedOut', kept: 0, refetch: true });
    await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters);
    expect(mockWaits[2].opts).toEqual({ retry: true });
    mockWaits[2].hooks.onEnd({ kind: 'noAccess' });
    expect(entry()?.failure).toEqual({ kind: 'noAccess', kept: 0, refetch: true });
  });

  it("an automatic download that starts the entry first sends the Retry's owed POST (fe#280)", async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    mockWaits[0].hooks.onEnd({ kind: 'failed', code: null });
    await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters);
    mockWaits[1].hooks.onEnd({ kind: 'signedOut' });
    expect(entry()?.failure).toEqual({ kind: 'signedOut', kept: 0, refetch: true });
    // The book started again (an automatic download) before the listener's next Retry: the
    // POST they asked for goes with it, and stays owed until the server takes it.
    await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters, 'auto');
    expect(mockWaits[2].opts).toEqual({ retry: true });
    expect(entry()?.serverFetch).toEqual({ percent: null, refetch: true });
    mockWaits[2].hooks.onEnd({ kind: 'signedOut' });
    expect(entry()?.failure).toEqual({ kind: 'signedOut', kept: 0, refetch: true });
    await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters);
    expect(mockWaits[3].opts).toEqual({ retry: true });
  });

  it("an automatic download's own retry never POSTs (the server's cool-down stands)", async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters, 'auto');
    mockWaits[0].hooks.onEnd({ kind: 'failed', code: null });
    expect(entry()?.failure).toEqual({ kind: 'serverFetch', kept: 0 });
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters, 'auto');
    expect(mockWaits).toHaveLength(2);
    expect(mockWaits[1].opts).toEqual({ retry: false });
  });

  it('reads the lists again when the feed gave the episode another identity', async () => {
    const { queryClient } = jest.requireMock('@/api/provider');
    queryClient.invalidateQueries.mockClear();
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    mockWaits[0].hooks.onEnd({ kind: 'failed', code: 'identity_changed' });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['item', 'c1', 2, 'Show/Monday.mp3'],
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['podcastEpisodes', 'c1', 2],
    });
  });

  describe('an automatic download whose wait ends', () => {
    afterEach(() => mockCanAutoDownload.mockReset().mockResolvedValue(true));

    it('downloads while the network rule still lets it', async () => {
      await useDownloads.getState().download('c1', 2, episodeBook(false), chapters, 'auto');
      mockWaits[0].hooks.onEnd({ kind: 'ready' });
      await settle();
      expect(mockCanAutoDownload).toHaveBeenCalled();
      expect(entry()?.status).toBe('downloaded');
    });

    it('is dropped, undeclined, when the rule no longer lets it start (mobile data now)', async () => {
      await useDownloads.getState().download('c1', 2, episodeBook(false), chapters, 'auto');
      mockCanAutoDownload.mockResolvedValue(false);
      mockWaits[0].hooks.onEnd({ kind: 'ready' });
      await settle();
      expect(entry()).toBeUndefined();
      expect(mockEngine.downloadFile).not.toHaveBeenCalled();
      expect(isDeclined('c1', 2, 'Show/Monday.mp3')).toBe(false);
    });

    it("never asks the rule for the listener's own download", async () => {
      await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
      mockCanAutoDownload.mockResolvedValue(false);
      mockWaits[0].hooks.onEnd({ kind: 'ready' });
      await settle();
      expect(mockCanAutoDownload).not.toHaveBeenCalled();
      expect(entry()?.status).toBe('downloaded');
    });
  });

  it('drops one this browser turns out to play transcoded, once its file is known', async () => {
    const prevOS = Platform.OS;
    Platform.OS = 'web';
    try {
      mockGetQueryData.mockImplementation((k: unknown) =>
        Array.isArray(k) && k[0] === 'server' ? { capabilities: { transcode: true } } : undefined,
      );
      await useDownloads
        .getState()
        .download('c1', 2, episodeBook(false, { direct_playable: true }), chapters);
      expect(mockWaits).toHaveLength(1);
      mockFetchQuery.mockImplementation(async ({ queryKey }) =>
        queryKey[0] === 'item'
          ? episodeBook(true, { direct_playable: false, codec: 'ac3' })
          : chapters,
      );
      mockWaits[0].hooks.onEnd({ kind: 'ready' });
      await settle();
      expect(entry()).toBeUndefined();
      expect(mockEngine.downloadFile).not.toHaveBeenCalled();
    } finally {
      Platform.OS = prevOS;
    }
  });

  it('fails as removed when its connection went while it waited', async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    mockWaits[0].hooks.onEnd({ kind: 'removed' });
    expect(entry()?.failure).toEqual({ kind: 'removed' });
  });

  it('a cancel while it waits stops the wait, and its end changes nothing', async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    useDownloads.getState().cancel('c1', 2, 'Show/Monday.mp3');
    expect(mockStopWaiting).toHaveBeenCalledWith(key);
    expect(entry()).toBeUndefined();
    mockWaits[0].hooks.onEnd({ kind: 'ready' });
    await settle();
    expect(entry()).toBeUndefined();
    expect(mockEngine.downloadFile).not.toHaveBeenCalled();
  });

  it('a cancel while it is read again after ready wins', async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    let answer!: (b: Book) => void;
    mockFetchQuery.mockImplementation(({ queryKey }) =>
      queryKey[0] === 'item' ? new Promise((r) => (answer = r)) : Promise.resolve(chapters),
    );
    mockWaits[0].hooks.onEnd({ kind: 'ready' });
    useDownloads.getState().cancel('c1', 2, 'Show/Monday.mp3');
    answer(episodeBook(true));
    await settle();
    expect(entry()).toBeUndefined();
    expect(mockEngine.downloadFile).not.toHaveBeenCalled();
  });

  it('asks its server again for an episode whose file the server no longer had (a 503)', async () => {
    useDownloads.setState({
      entries: {
        [key]: {
          ...downloadedEntry({ path: 'Show/Monday.mp3' }),
          status: 'error',
          failure: { kind: 'server', status: 503, kept: 0 },
          manifest: { ...downloadedEntry().manifest, book: episodeBook(true), files: [] },
        },
      },
    });
    await useDownloads.getState().download('c1', 2, episodeBook(true), chapters);
    expect(mockWaits).toHaveLength(1);
    expect(mockWaits[0].opts).toEqual({ retry: false });
  });

  describe('a launch with an episode that was waiting (fe#280)', () => {
    const waiting: DownloadEntry = {
      ...downloadedEntry({ path: 'Show/Monday.mp3' }),
      status: 'queued',
      progress: 0,
      serverFetch: { percent: 40 },
      manifest: { ...downloadedEntry().manifest, book: episodeBook(false), files: [] },
    };
    afterEach(() => {
      mockSessionReady.mockImplementation(async () => {});
    });

    it('keeps the wait', () => {
      expect(reviveEntry(waiting, [])).toBe(waiting);
    });

    it('waits again for its server, from the stream', async () => {
      await seed({ [key]: waiting });
      await useDownloads.getState().hydrate();
      await settle();
      expect(entry()).toMatchObject({ status: 'queued', serverFetch: { percent: 40 } });
      expect(mockWaits).toHaveLength(1);
      expect(mockWaits[0].ref).toEqual({
        key,
        connectionId: 'c1',
        libraryId: 2,
        path: 'Show/Monday.mp3',
      });
      expect(mockWaits[0].opts).toEqual({ retry: false });
      mockFetchQuery.mockImplementation(async ({ queryKey }) =>
        queryKey[0] === 'item' ? episodeBook(true) : chapters,
      );
      mockWaits[0].hooks.onEnd({ kind: 'ready' });
      await settle();
      expect(entry()?.status).toBe('downloaded');
    });

    it('asks the POST again for a Retry the server had not answered (fe#280)', async () => {
      await seed({ [key]: { ...waiting, serverFetch: { percent: null, refetch: true } } });
      await useDownloads.getState().hydrate();
      await settle();
      expect(mockWaits).toHaveLength(1);
      expect(mockWaits[0].opts).toEqual({ retry: true });
    });

    it("keeps a Retry's POST owed when files a failed attempt finished are gone (fe#280)", async () => {
      // The wait is over (a download cut short), whatever is left of its files.
      const owing: DownloadEntry = {
        ...waiting,
        serverFetch: { percent: null, refetch: true },
        manifest: { ...waiting.manifest, files: downloadedEntry().manifest.files },
      };
      expect(reviveEntry(owing, [true, false])).toMatchObject({
        status: 'error',
        failure: { kind: 'interrupted', refetch: true },
      });
      expect(reviveEntry(owing, [false, false])?.failure).toEqual({
        kind: 'interrupted',
        kept: 0,
        refetch: true,
      });
      // A wait that owed none owes none.
      const plain = { ...owing, serverFetch: { percent: null } };
      expect(reviveEntry(plain, [true, false])?.failure).not.toHaveProperty('refetch');
      expect(reviveEntry(plain, [false, false])?.failure).toEqual({ kind: 'interrupted', kept: 0 });

      // The launch: the Retry on that row POSTs.
      mockEngine.fileExists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await seed({ [key]: owing });
      await useDownloads.getState().hydrate();
      await settle();
      expect(entry()).toMatchObject({ status: 'error', failure: { refetch: true } });
      expect(entry()?.serverFetch).toBeUndefined();
      await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters);
      expect(mockWaits[0].opts).toEqual({ retry: true });
    });

    it("keeps a Retry's POST owed when it is cut short with no client (fe#280)", async () => {
      mockResolveClient.mockReturnValue(null);
      await seed({ [key]: { ...waiting, serverFetch: { percent: null, refetch: true } } });
      await useDownloads.getState().hydrate();
      await settle();
      expect(entry()).toMatchObject({
        status: 'error',
        failure: { kind: 'interrupted', kept: 0, refetch: true },
      });
      mockResolveClient.mockReturnValue(api);
      await useDownloads.getState().download('c1', 2, entry()!.manifest.book, chapters);
      expect(mockWaits[0].opts).toEqual({ retry: true });
    });

    it('waits for the session to read its connections first', async () => {
      let ready = () => {};
      mockSessionReady.mockImplementation(() => new Promise<void>((r) => (ready = r)));
      await seed({ [key]: waiting });
      await useDownloads.getState().hydrate();
      expect(mockWaits).toHaveLength(0);
      ready();
      await settle();
      expect(mockWaits).toHaveLength(1);
    });

    it('is a download cut short, to retry, when its connection has no client', async () => {
      mockResolveClient.mockReturnValue(null);
      await seed({ [key]: waiting });
      await useDownloads.getState().hydrate();
      await settle();
      expect(mockWaits).toHaveLength(0);
      expect(entry()).toMatchObject({
        status: 'error',
        failure: { kind: 'interrupted', kept: 0 },
      });
      expect(entry() && 'serverFetch' in entry()!).toBe(false);
      expect((await readPersisted())[key]?.status).toBe('error');
    });

    it("is gone, never left waiting with nothing asking, for keep-ahead's with no client", async () => {
      mockResolveClient.mockReturnValue(null);
      await seed({ [key]: { ...waiting, origin: 'keep-ahead' } });
      await useDownloads.getState().hydrate();
      await settle();
      expect(mockWaits).toHaveLength(0);
      expect(entry()).toBeUndefined();
      expect((await readPersisted())[key]).toBeUndefined();
      expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'Show/Monday.mp3');
    });

    it("is a download cut short where the launch's check says this browser can't play one", async () => {
      mockEngine.probe = async () => false;
      await seed({ [key]: waiting });
      await useDownloads.getState().hydrate();
      await settle();
      expect(mockWaits).toHaveLength(0);
      expect(entry()).toMatchObject({ status: 'error', failure: { kind: 'interrupted' } });
    });
  });

  it('says a wait its server ended by refusing the listener (401, 403) in its own words', async () => {
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    mockWaits[0].hooks.onEnd({ kind: 'signedOut' });
    expect(entry()).toMatchObject({ status: 'error', failure: { kind: 'signedOut', kept: 0 } });
    // Retry waits on its server again, from the stream.
    await useDownloads.getState().download('c1', 2, episodeBook(false), chapters);
    expect(mockWaits).toHaveLength(2);
    expect(mockWaits[1].opts).toEqual({ retry: false });
    mockWaits[1].hooks.onEnd({ kind: 'noAccess' });
    expect(entry()?.failure).toEqual({ kind: 'noAccess', kept: 0 });
  });
});

describe('download() refuses a book this browser plays transcoded', () => {
  const prevOS = Platform.OS;
  afterEach(() => {
    Platform.OS = prevOS;
    mockGetQueryData.mockReset();
  });
  const ac3 = () => makeBook({ direct_playable: false, codec: 'ac3' });

  it('is a no-op on web when the server transcodes it (its raw files would not play offline)', async () => {
    Platform.OS = 'web';
    mockGetQueryData.mockReturnValue({ capabilities: { transcode: true } });
    // Said, not silent: keep-ahead plans around a book it can't keep.
    await expect(useDownloads.getState().download('c1', 2, ac3())).resolves.toBe('transcoded');
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')]).toBeUndefined();
    expect(mockGetQueryData).toHaveBeenCalledWith(['server', 'c1']);
  });

  it('downloads as before without a transcoder, or off web', () => {
    Platform.OS = 'web';
    mockGetQueryData.mockReturnValue({ capabilities: { transcode: false } });
    useDownloads.getState().download('c1', 2, ac3());
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')]).toBeDefined();

    useDownloads.setState({ entries: {} });
    Platform.OS = 'ios';
    mockGetQueryData.mockReturnValue({ capabilities: { transcode: true } });
    useDownloads.getState().download('c1', 2, ac3());
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')]).toBeDefined();
  });

  // A list-shape book (`/books`, `/fs`, shelves, tiles) carries no `direct_playable`: on
  // web it is decided on its full item and chapters, else the book menu downloaded raw
  // files this browser could not play.
  describe('a list-shape book on web', () => {
    const listShape = () => makeBook({ title: 'From the list' });
    const lookup = (full: Book) =>
      mockFetchQuery.mockImplementation(async (o) =>
        o.queryKey[0] === 'item'
          ? full
          : { chapters: [], files: [], direct_playable: full.direct_playable },
      );
    beforeEach(() => {
      Platform.OS = 'web';
      mockGetQueryData.mockReturnValue({ capabilities: { transcode: true } });
      mockResolveClient.mockReturnValue({} as ApiClient);
    });
    afterEach(() => {
      mockFetchQuery.mockReset();
      mockResolveClient.mockReset().mockReturnValue(null);
      useDownloads.setState({ entries: {} });
    });

    it('is refused as transcoded when its full item says the browser cannot play it', async () => {
      lookup(ac3());
      await expect(useDownloads.getState().download('c1', 2, listShape())).resolves.toBe(
        'transcoded',
      );
      expect(useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')]).toBeUndefined();
      expect(mockFetchQuery).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ['item', 'c1', 2, 'A/Book'] }),
      );
    });

    it('downloads its full item when the browser plays it directly', async () => {
      lookup(makeBook({ direct_playable: true, codec: 'mp3', title: 'Full item' }));
      await expect(useDownloads.getState().download('c1', 2, listShape())).resolves.toBe('queued');
      const entry = useDownloads.getState().entries[downloadKey('c1', 2, 'A/Book')];
      expect(entry?.manifest.book.title).toBe('Full item');
      expect(entry?.manifest.chapters).toEqual(expect.objectContaining({ direct_playable: true }));
    });

    it('never looks it up off web', async () => {
      Platform.OS = 'ios';
      await expect(useDownloads.getState().download('c1', 2, listShape())).resolves.toBe('queued');
      expect(mockFetchQuery).not.toHaveBeenCalled();
    });
  });
});

describe('a cancel or a failure (observed via the download error path)', () => {
  // download() → runQueue → runOne; a rejection from engine.downloadFile is a cancel (drop
  // the entry and its files quietly) only when the listener cancelled, which aborts the
  // download's own signal. Anything else is a failure (status:'error', keeping the files
  // that finished), whatever its message says. runOne resolves the entry's client via
  // resolveClient(entry.connectionId) - so it must return a usable api first.
  function fakeApi(): ApiClient {
    return {
      coverUrl: (lib: number, path: string) => `cover:${lib}:${path}`,
      proxyHeadersFor: () => undefined,
      streamUrl: (lib: number, path: string) => `stream:${lib}:${path}`,
      ebookRequest: (lib: number, path: string) => ({ url: `ebook:${lib}:${path}`, headers: {} }),
    } as unknown as ApiClient;
  }

  async function settle() {
    // Let the async runQueue/runOne microtasks drain.
    await new Promise((r) => setTimeout(r, 0));
  }

  // How Android reports a dropped connection (a Wi-Fi switch, a closed socket):
  // expo-file-system's UnableToDownloadException, not an AbortError. Read as a cancel, it
  // deleted the whole book.
  const DROPPED = 'Unable to download a file: Software caused connection abort';
  const key = downloadKey('c1', 2, 'A/Book');

  beforeEach(() => {
    mockResolveClient.mockReturnValue(fakeApi());
  });

  it('treats a rejection after the listener cancelled as a cancel → drops the entry and its files', async () => {
    const abort = new Error('cancelled by user');
    abort.name = 'AbortError';
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === 'cover.jpg') return `local:${name}`;
      useDownloads.getState().cancel('c1', 2, 'A/Book');
      throw abort;
    });

    useDownloads.getState().download('c1', 2, makeBook());
    await settle();

    expect(useDownloads.getState().entries[key]).toBeUndefined();
    // Deleted by the cancel, and again by the download once the transfer stopped.
    expect(mockEngine.removeBook).toHaveBeenCalledTimes(2);
    expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'A/Book');
  });

  it('a cancel then Download again at once: the new download completes and stays (fe#174)', async () => {
    const abort = new Error('cancelled by user');
    abort.name = 'AbortError';
    let first = true;
    // The old transfer stops only after the listener has cancelled and asked again.
    let stopOld!: () => void;
    const oldStopped = new Promise<void>((r) => (stopOld = r));
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string, _u, onProgress?: (w: number, t: number) => void) => {
        if (name === 'cover.jpg') return `local:${name}`;
        if (first) {
          first = false;
          await oldStopped;
          // A last progress tick from the old transfer, after the new entry exists.
          onProgress?.(50, 100);
          throw abort;
        }
        return `local:${name}`;
      },
    );

    useDownloads.getState().download('c1', 2, makeBook());
    await settle();
    expect(useDownloads.getState().entries[key]?.status).toBe('downloading');

    useDownloads.getState().cancel('c1', 2, 'A/Book');
    useDownloads.getState().download('c1', 2, makeBook());
    expect(useDownloads.getState().entries[key]?.status).toBe('queued');
    stopOld();
    await settle();
    await settle();

    const e = useDownloads.getState().entries[key];
    expect(e?.status).toBe('downloaded');
    expect(e?.manifest.files).toHaveLength(1);
    // The old run cleared its files before the new one began writing.
    const removedAt = mockEngine.removeBook.mock.invocationCallOrder.at(-1) ?? 0;
    const lastWrite = mockEngine.downloadFile.mock.invocationCallOrder.at(-1) ?? 0;
    expect(removedAt).toBeLessThan(lastWrite);
    expect((await readPersisted())[key]?.status).toBe('downloaded');
  });

  it("keeps Android's dropped connection as a failure, with the files that finished", async () => {
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === '1.mp3') throw new Error(DROPPED);
      return `local:${name}`;
    });

    useDownloads.getState().download('c1', 2, threeFileBook());
    await settle();

    const e = useDownloads.getState().entries[key];
    expect(e?.status).toBe('error');
    expect(e?.failure).toEqual({ kind: 'network', kept: 1 / 3 });
    expect(e?.manifest.files.map((f) => f.localUri)).toEqual(['local:0.mp3']);
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
  });

  it('downloads the book without its ebook when the ebook drops that way', async () => {
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === 'book.epub') throw new Error(DROPPED);
      return `local:${name}`;
    });

    const book = makeBook({ ebook: { path: 'A/Book/Book.epub', size: 1000 } });
    useDownloads.getState().download('c1', 2, book);
    await settle();

    const e = useDownloads.getState().entries[key];
    expect(e?.status).toBe('downloaded');
    expect(e?.manifest.ebookUri).toBeUndefined();
    expect(mockEngine.removeBook).not.toHaveBeenCalled();
  });

  it('marks any other failure as status:error and keeps the entry', async () => {
    mockEngine.downloadFile.mockRejectedValue(new Error('network exploded'));

    useDownloads.getState().download('c1', 2, makeBook());
    await settle();

    const e = useDownloads.getState().entries[key];
    expect(e?.status).toBe('error');
    expect(e?.error).toBe('network exploded');
  });
});

describe('onConnectionRemoved purge', () => {
  it('removes only the removed connection’s entries and removeBook-s them with its cid', async () => {
    const c1key = downloadKey('c1', 2, 'A/Book');
    const c2key = downloadKey('c2', 2, 'A/Book');
    useDownloads.setState({
      entries: {
        [c1key]: downloadedEntry({ connectionId: 'c1' }),
        [c2key]: downloadedEntry({ connectionId: 'c2' }),
      },
      hydrated: true,
    });

    await removalCleanup('c1');

    expect(useDownloads.getState().entries[c1key]).toBeUndefined();
    expect(useDownloads.getState().entries[c2key]).toBeDefined();
    expect(mockEngine.removeBook).toHaveBeenCalledWith('c1', 2, 'A/Book');
    expect(mockEngine.removeBook).not.toHaveBeenCalledWith('c2', 2, 'A/Book');
  });
});

describe('failures, retry and the session decline mark', () => {
  const api = {
    coverUrl: (lib: number, path: string) => `cover:${lib}:${path}`,
    proxyHeadersFor: () => undefined,
    streamUrl: (lib: number, path: string) => `stream:${lib}:${path}`,
  } as unknown as ApiClient;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  // A three-file book of 100 bytes per file.
  const book = makeBook({
    files: [0, 1, 2].map((i) => ({
      rel_path: `A/Book/0${i}.mp3`,
      seq: i,
      duration: 60,
      format: 'mp3',
      size: 100,
    })),
  });
  const key = downloadKey('c1', 2, 'A/Book');
  /** The book's chapters response listing `f`, a minute each. */
  const chaptersOf = (f: BookFile[]): ChaptersResponse => ({
    library_id: 2,
    path: 'A/Book',
    duration: 60 * f.length,
    is_folder: true,
    chapters: [],
    files: f,
  });

  beforeEach(() => {
    mockResolveClient.mockReturnValue(api);
    // A retry reads the book afresh first; unless a test answers, that read fails and the
    // retry goes on the book it was given.
    mockFetchQuery.mockReset().mockRejectedValue(new Error('offline'));
    mockFetchFailFast.mockClear();
  });

  it('keeps the files that finished, classifies the cause, and a retry skips them', async () => {
    // Cover, file 0 and file 1 land; file 2 fails with a dropped connection.
    mockEngine.downloadFile.mockImplementation(
      async (_c: string, _l: number, _p: string, name: string, url: string, onProgress) => {
        if (url === 'stream:2:A/Book/02.mp3') throw new TypeError('Failed to fetch');
        onProgress?.(100, 100);
        return `local:${name}`;
      },
    );
    useDownloads.getState().download('c1', 2, book);
    await settle();

    const failed = useDownloads.getState().entries[key];
    expect(failed?.status).toBe('error');
    expect(failed?.failure).toEqual({ kind: 'network', kept: 2 / 3 });
    expect(failed?.manifest.files.map((f) => f.localUri)).toEqual(['local:0.mp3', 'local:1.mp3']);
    // The finished files stay on the device for the retry.
    expect(mockEngine.removeBook).not.toHaveBeenCalled();

    mockEngine.downloadFile.mockClear();
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => `local:${name}`);
    useDownloads.getState().download('c1', 2, book);
    await settle();

    const done = useDownloads.getState().entries[key];
    expect(done?.status).toBe('downloaded');
    expect(done?.failure).toBeUndefined();
    expect(done?.manifest.files.map((f) => f.relPath)).toEqual([
      'A/Book/00.mp3',
      'A/Book/01.mp3',
      'A/Book/02.mp3',
    ]);
    // Only the cover and the missing file were fetched again.
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '2.mp3']);
  });

  it('a retry skips a kept file listed after a gone one, where it was saved (fe#158)', async () => {
    // File 01 went from the device: the launch listed 00 and 02 only.
    const entry = downloadedEntry({
      status: 'error',
      failure: { kind: 'missing', kept: 2 / 3 },
    });
    entry.manifest.book = book;
    entry.manifest.files = [
      { relPath: 'A/Book/00.mp3', localUri: 'file:///dl/0.mp3' },
      { relPath: 'A/Book/02.mp3', localUri: 'file:///dl/2.mp3' },
    ];
    useDownloads.setState({ entries: { [key]: entry } });
    mockEngine.fileExists.mockResolvedValue(true);
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///dl/${name}`,
    );

    useDownloads.getState().download('c1', 2, book);
    await settle();

    const done = useDownloads.getState().entries[key];
    expect(done?.status).toBe('downloaded');
    expect(done?.manifest.files.map((f) => f.localUri)).toEqual([
      'file:///dl/0.mp3',
      'file:///dl/1.mp3',
      'file:///dl/2.mp3',
    ]);
    // Only the cover and the gone file were fetched.
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '1.mp3']);
  });

  /** A `missing` failure whose file 00 went: the launch listed 01 and 02 only. */
  const firstGone = () => {
    const entry = downloadedEntry({ status: 'error', failure: { kind: 'missing', kept: 2 / 3 } });
    entry.manifest.book = book;
    entry.manifest.files = [
      { relPath: 'A/Book/01.mp3', localUri: 'file:///dl/1.mp3' },
      { relPath: 'A/Book/02.mp3', localUri: 'file:///dl/2.mp3' },
    ];
    return entry;
  };

  it('a retry lists the kept files saved further on while it fetches a gone one', async () => {
    useDownloads.setState({ entries: { [key]: firstGone() } });
    let release: (present: boolean) => void = () => {};
    mockEngine.fileExists.mockImplementation((uri: string) =>
      uri.endsWith('/1.mp3') ? new Promise<boolean>((r) => (release = r)) : Promise.resolve(true),
    );
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///dl/${name}`,
    );

    useDownloads.getState().download('c1', 2, book);
    await settle();
    // File 00 landed; 01 and 02 are still listed for an app closed now.
    expect(useDownloads.getState().entries[key]?.manifest.files.map((f) => f.localUri)).toEqual([
      'file:///dl/0.mp3',
      'file:///dl/1.mp3',
      'file:///dl/2.mp3',
    ]);
    release(true);
    await settle();
    expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '0.mp3']);
  });

  it('a retry that fails on the gone file keeps the kept files listed', async () => {
    useDownloads.setState({ entries: { [key]: firstGone() } });
    mockEngine.fileExists.mockResolvedValue(true);
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === '0.mp3') throw new TypeError('Failed to fetch');
      return `file:///dl/${name}`;
    });

    useDownloads.getState().download('c1', 2, book);
    await settle();

    // Files 01 and 02 are still on the device, and still the next retry's to skip.
    const failed = useDownloads.getState().entries[key];
    expect(failed).toMatchObject({ status: 'error', failure: { kind: 'network', kept: 2 / 3 } });
    expect(failed?.manifest.files.map((f) => f.localUri)).toEqual([
      'file:///dl/1.mp3',
      'file:///dl/2.mp3',
    ]);

    mockEngine.downloadFile.mockClear();
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///dl/${name}`,
    );
    useDownloads.getState().download('c1', 2, book);
    await settle();
    expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '0.mp3']);
  });

  it("a retry reads the book's files afresh, not the cached list naming a removed file", async () => {
    // The first attempt kept 00 and 01; 02 failed. The server since removed 02 and added a
    // prelude, but the caller's chapters (the query cache's) still list 02.
    const entry = downloadedEntry({ status: 'error', failure: { kind: 'missing', kept: 2 / 3 } });
    entry.manifest.book = book;
    entry.manifest.files = [0, 1].map((i) => ({
      relPath: `A/Book/0${i}.mp3`,
      localUri: `file:///dl/${i}.mp3`,
    }));
    useDownloads.setState({ entries: { [key]: entry } });
    const files = book.files ?? [];
    const stale = chaptersOf(files);
    const fresh = chaptersOf([
      { rel_path: 'A/Book/prelude.mp3', seq: 0, duration: 60, format: 'mp3', size: 100 },
      ...files.slice(0, 2).map((f) => ({ ...f, seq: f.seq + 1 })),
    ]);
    mockFetchQuery.mockImplementation(async ({ queryKey }) =>
      queryKey[0] === 'item' ? book : fresh,
    );
    mockEngine.fileExists.mockResolvedValue(true);
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///dl/${name}`,
    );

    await useDownloads.getState().download('c1', 2, book, stale);
    await settle();

    // Read from the server, never the cache's copy, by the read that fails at once offline
    // (one held for the network would leave the Retry waiting unseen).
    expect(mockFetchFailFast).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['chapters', 'c1', 2, 'A/Book'], staleTime: 0 }),
    );
    const done = useDownloads.getState().entries[key];
    expect(done?.status).toBe('downloaded');
    expect(done?.manifest.chapters).toBe(fresh);
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[4])).toEqual([
      'cover:2:A/Book',
      'stream:2:A/Book/prelude.mp3',
    ]);
  });

  it('a first download takes the chapters it was given, unread', async () => {
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///dl/${name}`,
    );
    const given = chaptersOf(book.files ?? []);
    await useDownloads.getState().download('c1', 2, book, given);
    await settle();
    expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
    expect(mockFetchQuery).not.toHaveBeenCalled();
  });

  it('a retry takes a kept file by its path when the order changed (fe#158)', async () => {
    // The book's order changed since: 01, 02, then 00. The kept files are taken where they
    // now are, under the names they were saved by; the gone 00 is fetched under a name no
    // kept file holds (its index, 2, is 02's).
    const reordered = makeBook({
      files: book.files?.map((f) => ({ ...f, seq: (f.seq + 2) % 3 })),
    });
    useDownloads.setState({ entries: { [key]: firstGone() } });
    mockEngine.fileExists.mockResolvedValue(true);
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///dl/${name}`,
    );

    useDownloads.getState().download('c1', 2, reordered);
    await settle();

    const done = useDownloads.getState().entries[key];
    expect(done?.status).toBe('downloaded');
    expect(done?.manifest.files.map((f) => [f.relPath, f.localUri])).toEqual([
      ['A/Book/01.mp3', 'file:///dl/1.mp3'],
      ['A/Book/02.mp3', 'file:///dl/2.mp3'],
      ['A/Book/00.mp3', 'file:///dl/3.mp3'],
    ]);
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '3.mp3']);
  });

  it('a retry fetches only the file the server added in front of the kept ones', async () => {
    // A failed attempt kept all three files; the server's list since gained a file first.
    const entry = downloadedEntry({ status: 'error', failure: { kind: 'network', kept: 1 } });
    entry.manifest.book = book;
    entry.manifest.files = [0, 1, 2].map((i) => ({
      relPath: `A/Book/0${i}.mp3`,
      localUri: `file:///dl/${i}.mp3`,
    }));
    useDownloads.setState({ entries: { [key]: entry } });
    const grown = makeBook({
      files: [
        { rel_path: 'A/Book/intro.mp3', seq: 0, duration: 60, format: 'mp3', size: 100 },
        ...(book.files ?? []).map((f) => ({ ...f, seq: f.seq + 1 })),
      ],
    });
    mockEngine.fileExists.mockResolvedValue(true);
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///dl/${name}`,
    );

    useDownloads.getState().download('c1', 2, grown);
    await settle();

    const done = useDownloads.getState().entries[key];
    expect(done?.status).toBe('downloaded');
    // The new first file never writes over 00's `0.mp3`: it takes the first free number.
    expect(done?.manifest.files.map((f) => [f.relPath, f.localUri])).toEqual([
      ['A/Book/intro.mp3', 'file:///dl/4.mp3'],
      ['A/Book/00.mp3', 'file:///dl/0.mp3'],
      ['A/Book/01.mp3', 'file:///dl/1.mp3'],
      ['A/Book/02.mp3', 'file:///dl/2.mp3'],
    ]);
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg', '4.mp3']);
  });

  it('a retry deletes a kept file the book no longer lists, and no listed one (fe#354)', async () => {
    // A failed attempt kept all three files; the server's list since lost 01.
    const entry = downloadedEntry({ status: 'error', failure: { kind: 'network', kept: 1 } });
    entry.manifest.book = book;
    entry.manifest.files = [0, 1, 2].map((i) => ({
      relPath: `A/Book/0${i}.mp3`,
      localUri: `file:///dl/${i}.mp3`,
    }));
    useDownloads.setState({ entries: { [key]: entry } });
    const shrunk = makeBook({
      files: (book.files ?? [])
        .filter((f) => f.rel_path !== 'A/Book/01.mp3')
        .map((f, i) => ({ ...f, seq: i })),
    });
    mockEngine.fileExists.mockResolvedValue(true);
    mockEngine.downloadFile.mockImplementation(
      async (_c, _l, _p, name: string) => `file:///dl/${name}`,
    );

    useDownloads.getState().download('c1', 2, shrunk);
    await settle();

    const done = useDownloads.getState().entries[key];
    expect(done?.status).toBe('downloaded');
    expect(done?.manifest.files.map((f) => [f.relPath, f.localUri])).toEqual([
      ['A/Book/00.mp3', 'file:///dl/0.mp3'],
      ['A/Book/02.mp3', 'file:///dl/2.mp3'],
    ]);
    // 01's file goes with it; the kept ones stay where they are.
    expect(mockEngine.removeFile.mock.calls.map((c) => c[3])).toEqual(['1.mp3']);
    expect(mockEngine.downloadFile.mock.calls.map((c) => c[3])).toEqual(['cover.jpg']);
  });

  it('a retry that fails on a new file keeps the kept files of the paths it never reached', async () => {
    const entry = downloadedEntry({ status: 'error', failure: { kind: 'network', kept: 1 } });
    entry.manifest.book = book;
    entry.manifest.files = [0, 1, 2].map((i) => ({
      relPath: `A/Book/0${i}.mp3`,
      localUri: `file:///dl/${i}.mp3`,
    }));
    useDownloads.setState({ entries: { [key]: entry } });
    const grown = makeBook({
      files: [
        { rel_path: 'A/Book/intro.mp3', seq: 0, duration: 60, format: 'mp3', size: 100 },
        ...(book.files ?? []).map((f) => ({ ...f, seq: f.seq + 1 })),
      ],
    });
    mockEngine.fileExists.mockResolvedValue(true);
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name === '4.mp3') throw new TypeError('Failed to fetch');
      return `file:///dl/${name}`;
    });

    useDownloads.getState().download('c1', 2, grown);
    await settle();

    const failed = useDownloads.getState().entries[key];
    expect(failed).toMatchObject({ status: 'error', failure: { kind: 'network', kept: 3 / 4 } });
    expect(failed?.manifest.files.map((f) => f.localUri)).toEqual([
      'file:///dl/0.mp3',
      'file:///dl/1.mp3',
      'file:///dl/2.mp3',
    ]);
  });

  it('lists each finished file as it lands, so an app closed mid-way keeps them', async () => {
    const watch = jest.spyOn(AppState, 'addEventListener');
    let release: (uri: string) => void = () => {};
    mockEngine.downloadFile.mockImplementation(
      async (_c: string, _l: number, _p: string, name: string) =>
        name === '1.mp3' ? new Promise<string>((r) => (release = r)) : `local:${name}`,
    );
    useDownloads.getState().download('c1', 2, book);
    await settle();

    // File 0 is in; file 1 is still on its way. The listing is saved within a couple of
    // seconds, and at once when the app leaves the foreground.
    const onChange = watch.mock.calls.find(([type]) => type === 'change')?.[1];
    onChange?.('background');
    await settle();
    const persisted = (await readPersisted())[key];
    expect(persisted?.status).toBe('downloading');
    expect(persisted?.manifest.files.map((f) => f.localUri)).toEqual(['local:0.mp3']);

    release('local:1.mp3');
    await settle();
    expect(useDownloads.getState().entries[key]?.status).toBe('downloaded');
  });

  it('records an HTTP failure with its status and nothing kept', async () => {
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => {
      if (name !== 'cover.jpg') throw new Error('Download failed (503)');
      return `local:${name}`;
    });
    useDownloads.getState().download('c1', 2, book);
    await settle();
    expect(useDownloads.getState().entries[key]?.failure).toEqual({
      kind: 'server',
      status: 503,
      kept: 0,
    });
  });

  // fe#732: X on a planned book changes nothing in the registry, which the planner watches.
  it('tells of a cancel or a remove of a book it does not hold, already declined', async () => {
    const seen: boolean[] = [];
    const off = onDeclined(() => seen.push(isDeclined('c1', 2, 'A/Planned')));
    useDownloads.getState().cancel('c1', 2, 'A/Planned');
    expect(seen).toEqual([true]);
    await useDownloads.getState().remove('c1', 2, 'A/Planned');
    expect(seen).toEqual([true, true]);
    off();
    useDownloads.getState().cancel('c1', 2, 'A/Planned');
    expect(seen).toHaveLength(2);
  });

  it('remembers a cancel or remove for the session, and a listener download lifts it', async () => {
    mockEngine.downloadFile.mockImplementation(async (_c, _l, _p, name: string) => `local:${name}`);
    expect(isDeclined('c1', 2, 'A/Book')).toBe(false);
    useDownloads.getState().cancel('c1', 2, 'A/Book');
    expect(isDeclined('c1', 2, 'A/Book')).toBe(true);

    // An automatic download neither downloads it nor lifts the mark: keep-ahead...
    useDownloads.getState().download('c1', 2, book, undefined, 'keep-ahead');
    await settle();
    expect(isDeclined('c1', 2, 'A/Book')).toBe(true);
    expect(useDownloads.getState().entries[key]).toBeUndefined();

    // ...nor the automatic download of the book being started.
    useDownloads.getState().download('c1', 2, book, undefined, 'auto');
    await settle();
    expect(isDeclined('c1', 2, 'A/Book')).toBe(true);
    expect(useDownloads.getState().entries[key]).toBeUndefined();

    // The listener asking lifts it.
    useDownloads.getState().download('c1', 2, book);
    expect(isDeclined('c1', 2, 'A/Book')).toBe(false);
    expect(useDownloads.getState().entries[key]?.origin).toBe('listener');
    await settle();

    // Removed again: an automatic download stays away once more.
    await useDownloads.getState().remove('c1', 2, 'A/Book');
    useDownloads.getState().download('c1', 2, book, undefined, 'auto');
    await settle();
    expect(useDownloads.getState().entries[key]).toBeUndefined();
  });
});

// Before the reserve tests: they leave a download that never finishes holding the
// module's one-at-a-time queue.
describe('the offline companion (community metadata kept with a download)', () => {
  const api = {
    coverUrl: (lib: number, path: string) => `cover:${lib}:${path}`,
    proxyHeadersFor: () => undefined,
    streamUrl: (lib: number, path: string) => `stream:${lib}:${path}`,
  } as unknown as ApiClient;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const payload = (savedAt = Date.parse('2026-05-01T10:00:00Z')) => ({
    v: 1,
    savedAt,
    previous: true,
    meta: { matched: false },
    works: [],
    server: { info: { capabilities: { metadata: true } }, savedAt },
  });
  // metaTried is module-level: give each test its own book so one test's attempt never
  // stands in for another's.
  let n = 0;
  const nextPath = () => `M/Book${++n}`;

  beforeEach(() => {
    mockResolveClient.mockReturnValue(api);
    mockEngine.downloadFile.mockImplementation(
      async (_c: string, _l: number, _p: string, name: string) => `local:${name}`,
    );
  });

  async function downloadOne(path: string) {
    useDownloads.getState().download('c1', 2, makeBook({ rel_path: path, files: undefined }));
    await settle();
    await settle();
  }

  it('keeps it once the book is downloaded: saved beside the files, marked, seeded', async () => {
    const path = nextPath();
    const p = payload();
    mockCapture.mockResolvedValue(p);
    const watch = jest.spyOn(AppState, 'addEventListener');
    await downloadOne(path);
    const key = downloadKey('c1', 2, path);
    const entry = useDownloads.getState().entries[key];
    expect(entry?.status).toBe('downloaded');
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockWriteMeta).toHaveBeenCalledWith(expect.objectContaining({ path }), p);
    expect(entry?.manifest.meta).toEqual({ savedAt: '2026-05-01T10:00:00.000Z' });
    // The marker reaches storage within a couple of seconds, at once when the app leaves
    // the foreground (the payload itself is not in the registry).
    watch.mock.calls.findLast(([type]) => type === 'change')?.[1]('background');
    await settle();
    const saved = (await readPersisted())[key];
    expect(saved?.manifest.meta).toEqual({ savedAt: '2026-05-01T10:00:00.000Z' });
    expect(JSON.stringify(saved)).not.toContain('"works"');
    expect(mockSeedMeta).toHaveBeenCalledWith('c1', 2, path, p);
    // The server's answer is kept as it arrives, for every connection (`watchServerAnswers`),
    // not by the download.
    expect(mockSaveSnapshot).not.toHaveBeenCalled();
  });

  it('a book with nothing to keep downloads exactly as before, unmarked', async () => {
    const path = nextPath();
    await downloadOne(path);
    const entry = useDownloads.getState().entries[downloadKey('c1', 2, path)];
    expect(entry?.status).toBe('downloaded');
    expect(entry?.manifest.meta).toBeUndefined();
    expect(mockWriteMeta).not.toHaveBeenCalled();
  });

  it('a capture that fails never fails the download', async () => {
    const path = nextPath();
    mockCapture.mockRejectedValue(new Error('meta down'));
    await downloadOne(path);
    expect(useDownloads.getState().entries[downloadKey('c1', 2, path)]?.status).toBe('downloaded');
  });

  // fe#158: a finished Bridge job has the kept copy read again, past this launch's try.
  it('keeps it again when a Bridge job for the book finished, and nothing for another book', async () => {
    const path = nextPath();
    mockCapture.mockResolvedValue(payload());
    await downloadOne(path);
    expect(mockCapture).toHaveBeenCalledTimes(1);
    const fresh = payload(Date.parse('2026-06-01T10:00:00Z'));
    mockCapture.mockResolvedValue(fresh);
    await refreshKeptMeta('c1', 2, path, 7);
    expect(mockCapture).toHaveBeenCalledTimes(2);
    expect(mockWriteMeta).toHaveBeenLastCalledWith(expect.objectContaining({ path }), fresh);
    expect(useDownloads.getState().entries[downloadKey('c1', 2, path)]?.manifest.meta).toEqual({
      savedAt: '2026-06-01T10:00:00.000Z',
      job: 7,
    });
    await refreshKeptMeta('c1', 2, 'Not/Downloaded', 7);
    expect(mockCapture).toHaveBeenCalledTimes(2);
  });

  // A forced keep beside one still reading could land first, the older answer written last.
  it('waits for a keep under way, so the newer answer is the one written last', async () => {
    const path = nextPath();
    const old = payload();
    const fresh = payload(Date.parse('2026-06-01T10:00:00Z'));
    let landOld: (v: unknown) => void = () => {};
    mockCapture.mockImplementationOnce(() => new Promise((r) => (landOld = r)));
    await downloadOne(path); // the download's own keep, its read still out
    mockCapture.mockResolvedValue(fresh);
    const refreshed = refreshKeptMeta('c1', 2, path, 7);
    await settle();
    expect(mockCapture).toHaveBeenCalledTimes(1); // not read beside it
    landOld(old);
    await refreshed;
    expect(mockWriteMeta.mock.calls.map(([, p]) => p)).toEqual([old, fresh]);
    expect(useDownloads.getState().entries[downloadKey('c1', 2, path)]?.manifest.meta).toEqual({
      savedAt: '2026-06-01T10:00:00.000Z',
      job: 7,
    });
  });

  // The job is read done at every launch (the jobs' cache starts empty): the copy kept
  // again for it once is not read, written and saved again each time.
  it('keeps it again once per finished job, a later job once more', async () => {
    const path = nextPath();
    mockCapture.mockResolvedValue(payload());
    await downloadOne(path);
    await refreshKeptMeta('c1', 2, path, 7);
    expect(mockCapture).toHaveBeenCalledTimes(2);
    await refreshKeptMeta('c1', 2, path, 7); // the next launch's read of the same job
    expect(mockCapture).toHaveBeenCalledTimes(2);
    expect(mockWriteMeta).toHaveBeenCalledTimes(2);
    await refreshKeptMeta('c1', 2, path, 8);
    expect(mockCapture).toHaveBeenCalledTimes(3);
    expect(useDownloads.getState().entries[downloadKey('c1', 2, path)]?.manifest.meta?.job).toBe(8);
  });

  // Not kept (the server could not be read): the job is not marked, so it is tried again.
  it('does not mark a job whose keep failed', async () => {
    const path = nextPath();
    mockCapture.mockResolvedValue(payload());
    await downloadOne(path);
    mockCapture.mockResolvedValueOnce(null);
    await refreshKeptMeta('c1', 2, path, 7);
    expect(useDownloads.getState().entries[downloadKey('c1', 2, path)]?.manifest.meta?.job).toBe(
      undefined,
    );
    await refreshKeptMeta('c1', 2, path, 7);
    expect(mockCapture).toHaveBeenCalledTimes(3);
    expect(useDownloads.getState().entries[downloadKey('c1', 2, path)]?.manifest.meta?.job).toBe(7);
  });

  // fe#290: a book downloaded before its server named its work (a console match without
  // ids) kept nothing; the next `/item` answer naming it gives the download the id and keeps
  // the copy, with no request of its own.
  it('takes the work an /item answer names and keeps the copy then, once', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    await downloadOne(path); // its own keep found nothing to match by
    expect(mockCapture).toHaveBeenCalledTimes(1);
    const answer = (book: Book) => emitAnswer(['item', 'c1', 2, path], book);
    const watch = jest.spyOn(AppState, 'addEventListener');
    const stop = startItemRefresh();
    try {
      // An older server names no work, and an episode never keeps: nothing changes.
      answer(makeBook({ rel_path: path }));
      answer(makeBook({ rel_path: path, work_id: 'w1', episode: { show_path: 'Show' } as never }));
      await settle();
      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(useDownloads.getState().entries[key]?.manifest.book.work_id).toBeUndefined();

      const p = payload();
      mockCapture.mockResolvedValue(p);
      const { queryClient } = jest.requireMock('@/api/provider');
      queryClient.invalidateQueries.mockClear();
      answer(makeBook({ rel_path: path, work_id: 'w1' }));
      await settle();
      await settle();
      expect(mockCapture).toHaveBeenCalledTimes(2);
      expect(mockWriteMeta).toHaveBeenLastCalledWith(expect.objectContaining({ path }), p);
      // A `/meta` answer read before the book named the work is read again, not kept as it
      // is; one naming the work is kept.
      expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(1);
      const [filters] = queryClient.invalidateQueries.mock.calls[0];
      expect(filters).toMatchObject({ queryKey: ['bookMeta', 'c1', 2, path], refetchType: 'none' });
      const stale = (data: unknown) => filters.predicate({ state: { data } });
      expect(stale({ matched: false })).toBe(true);
      expect(stale({ matched: true, work: { id: 'w0' } })).toBe(true);
      expect(stale({ matched: true, work: { id: 'w1' } })).toBe(false);
      const { manifest } = useDownloads.getState().entries[key]!;
      expect(manifest.book.work_id).toBe('w1');
      expect(manifest.meta).toEqual({ savedAt: '2026-05-01T10:00:00.000Z' });
      // The id reaches storage, so a later launch's fill-in keeps it too (`canMatch`).
      watch.mock.calls.findLast(([type]) => type === 'change')?.[1]('background');
      await settle();
      expect((await readPersisted())[key]?.manifest.book.work_id).toBe('w1');

      // The same work again asks nothing more; another work keeps the copy again.
      answer(makeBook({ rel_path: path, work_id: 'w1' }));
      await settle();
      expect(mockCapture).toHaveBeenCalledTimes(2);
      answer(makeBook({ rel_path: path, work_id: 'w2' }));
      await settle();
      await settle();
      expect(mockCapture).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  // A copy kept by the book's ASIN that names the work stays: a download made before its
  // server sent work ids at all (server#241) takes the id and reads its own file, no more.
  it('takes the work without keeping again when the copy names it already', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    const kept = { ...payload(), meta: { matched: true, work: { id: 'w1' } } };
    mockCapture.mockResolvedValue(kept);
    await downloadOne(path);
    expect(useDownloads.getState().entries[key]?.manifest.meta).toBeDefined();
    mockReadMeta.mockResolvedValue(kept);
    const { queryClient } = jest.requireMock('@/api/provider');
    queryClient.invalidateQueries.mockClear();
    const stop = startItemRefresh();
    try {
      emitAnswer(['item', 'c1', 2, path], makeBook({ rel_path: path, work_id: 'w1' }));
      await settle();
      expect(useDownloads.getState().entries[key]?.manifest.book.work_id).toBe('w1');
      expect(mockReadMeta).toHaveBeenCalledTimes(1);
      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  // A book with an ASIN the community did not know kept an unmatched copy; an admin's
  // console match then names its work, and the copy is kept again, not a week later.
  it('keeps the copy again when the one kept by an ASIN was unmatched', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    const unmatched = payload();
    mockCapture.mockResolvedValue(unmatched);
    useDownloads
      .getState()
      .download('c1', 2, makeBook({ rel_path: path, files: undefined, asin: 'B0' }));
    await settle();
    await settle();
    expect(useDownloads.getState().entries[key]?.manifest.meta).toBeDefined();
    mockReadMeta.mockResolvedValue(unmatched);
    const matched = { ...payload(), meta: { matched: true, work: { id: 'w1' } } };
    mockCapture.mockResolvedValue(matched);
    const stop = startItemRefresh();
    try {
      emitAnswer(['item', 'c1', 2, path], makeBook({ rel_path: path, asin: 'B0', work_id: 'w1' }));
      // Its copy is from before the work, said in the same save as the id: a keep cut short
      // is the next launch's to read again.
      expect(useDownloads.getState().entries[key]?.manifest.meta?.rematched).toBe(true);
      await settle();
      await settle();
      expect(mockCapture).toHaveBeenCalledTimes(2);
      expect(mockWriteMeta).toHaveBeenLastCalledWith(expect.objectContaining({ path }), matched);
      // The copy kept for the work says so no more.
      expect(useDownloads.getState().entries[key]?.manifest.meta).toEqual({
        savedAt: '2026-05-01T10:00:00.000Z',
      });
    } finally {
      stop();
    }
  });

  // A keep reads `/meta` again when the answer the cache holds is from before the book's
  // work: a console match made within the hour, a book removed and downloaded again.
  it('keeps no cached /meta answer from before the work the book names', async () => {
    const { queryClient } = jest.requireMock('@/api/provider');
    queryClient.invalidateQueries.mockClear();
    await downloadOne(nextPath());
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled(); // no work, nothing to mark
    const path = nextPath();
    useDownloads
      .getState()
      .download('c1', 2, makeBook({ rel_path: path, files: undefined, work_id: 'w1' }));
    await settle();
    await settle();
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(1);
    const [filters] = queryClient.invalidateQueries.mock.calls[0];
    expect(filters).toMatchObject({ queryKey: ['bookMeta', 'c1', 2, path], refetchType: 'none' });
    expect(filters.predicate({ state: { data: { matched: false } } })).toBe(true);
    expect(filters.predicate({ state: { data: { matched: true, work: { id: 'w1' } } } })).toBe(
      false,
    );
    // Marked before the read.
    expect(queryClient.invalidateQueries.mock.invocationCallOrder[0]).toBeLessThan(
      mockCapture.mock.invocationCallOrder[1],
    );
  });

  // The download's own book can be a list row, or older than a tag the file gained: on a
  // launch with no network it is all `canMatch` reads, so it takes every field the answer
  // names. Only a work asks for a keep.
  it('takes the ASIN, ISBN and generated flag an /item answer names, with no keep', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    await downloadOne(path);
    expect(mockCapture).toHaveBeenCalledTimes(1);
    const watch = jest.spyOn(AppState, 'addEventListener');
    const stop = startItemRefresh();
    try {
      emitAnswer(
        ['item', 'c1', 2, path],
        makeBook({ rel_path: path, asin: 'B0', isbn: '978', generated: true }),
      );
      await settle();
      expect(useDownloads.getState().entries[key]?.manifest.book).toMatchObject({
        asin: 'B0',
        isbn: '978',
        generated: true,
      });
      expect(mockCapture).toHaveBeenCalledTimes(1);
      watch.mock.calls.findLast(([type]) => type === 'change')?.[1]('background');
      await settle();
      expect((await readPersisted())[key]?.manifest.book).toMatchObject({
        asin: 'B0',
        isbn: '978',
      });
      // An answer naming fewer drops nothing.
      emitAnswer(['item', 'c1', 2, path], makeBook({ rel_path: path }));
      await settle();
      expect(useDownloads.getState().entries[key]?.manifest.book.asin).toBe('B0');
    } finally {
      stop();
    }
  });

  // An answer that lands while the files do finds no downloaded book to give its fields
  // to: the finished download takes them from the cache, and its own keep is for that work.
  it('a download that finishes takes what the cached /item answer names', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    mockGetQueryData.mockImplementation((k) => {
      const [kind, , , p] = k as unknown[];
      return kind === 'item' && p === path
        ? makeBook({ rel_path: path, asin: 'B0', work_id: 'w1' })
        : undefined;
    });
    const { queryClient } = jest.requireMock('@/api/provider');
    queryClient.invalidateQueries.mockClear();
    await downloadOne(path);
    const entry = useDownloads.getState().entries[key];
    expect(entry?.status).toBe('downloaded');
    expect(entry?.manifest.book).toMatchObject({ asin: 'B0', work_id: 'w1' });
    expect((await readPersisted())[key]?.manifest.book.work_id).toBe('w1');
    // A `/meta` answer read before the book named the work is not kept as it is.
    expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(1);
    expect(queryClient.invalidateQueries.mock.calls[0][0]).toMatchObject({
      queryKey: ['bookMeta', 'c1', 2, path],
      refetchType: 'none',
    });
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture.mock.calls[0][0].manifest.book.work_id).toBe('w1');
  });

  // Many answers at once (the cached ones, as the refresh starts) are no burst of `/meta`
  // requests: the keeps they ask for run one book at a time.
  it('keeps for the works several answers name one book at a time', async () => {
    const paths = [nextPath(), nextPath(), nextPath()];
    for (const path of paths) await downloadOne(path);
    mockCapture.mockClear();
    const ends: (() => void)[] = [];
    let running = 0;
    let most = 0;
    mockCapture.mockImplementation(async () => {
      most = Math.max(most, ++running);
      await new Promise<void>((r) => ends.push(r));
      running--;
      return null;
    });
    const stop = startItemRefresh();
    try {
      for (const path of paths) {
        emitAnswer(['item', 'c1', 2, path], makeBook({ rel_path: path, work_id: 'w1' }));
      }
      for (let i = 0; i < paths.length; i++) {
        await settle();
        expect(mockCapture).toHaveBeenCalledTimes(i + 1);
        ends[i]();
      }
      await settle();
      expect(most).toBe(1);
      for (const path of paths) {
        const book = useDownloads.getState().entries[downloadKey('c1', 2, path)]?.manifest.book;
        expect(book?.work_id).toBe('w1');
      }
    } finally {
      stop();
    }
  });

  // The answers the cache holds when the refresh starts count too: the web starts it after
  // the first paint, when a screen's `/item` can have landed already.
  it('takes the work a cached /item answer names when the refresh starts', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    await downloadOne(path);
    expect(mockCapture).toHaveBeenCalledTimes(1);
    mockGetQueryData.mockImplementation((k) => {
      const [kind, , , p] = k as unknown[];
      return kind === 'item' && p === path
        ? makeBook({ rel_path: path, work_id: 'w1' })
        : undefined;
    });
    mockCapture.mockResolvedValue(payload());
    const stop = startItemRefresh();
    try {
      await settle();
      await settle();
      expect(useDownloads.getState().entries[key]?.manifest.book.work_id).toBe('w1');
      expect(mockCapture).toHaveBeenCalledTimes(2);
      expect(useDownloads.getState().entries[key]?.manifest.meta).toBeDefined();
    } finally {
      stop();
    }
  });

  it('a removed book stops keeping its cache entries for good', async () => {
    const path = nextPath();
    mockCapture.mockResolvedValue(payload());
    await downloadOne(path);
    expect(mockRelease).not.toHaveBeenCalled();
    await useDownloads.getState().remove('c1', 2, path);
    expect(mockRelease).toHaveBeenCalledWith('c1', 2, path);
  });

  it('a book removed while its metadata was read keeps nothing', async () => {
    const path = nextPath();
    let release: (v: unknown) => void = () => {};
    mockCapture.mockImplementation(() => new Promise((r) => (release = r)));
    await downloadOne(path);
    await useDownloads.getState().remove('c1', 2, path);
    release(payload());
    await settle();
    expect(mockWriteMeta).not.toHaveBeenCalled();
    expect(useDownloads.getState().entries[downloadKey('c1', 2, path)]).toBeUndefined();
  });

  it('a book removed while its metadata was being written deletes the file', async () => {
    const path = nextPath();
    mockCapture.mockResolvedValue(payload());
    let release: (v: boolean) => void = () => {};
    mockWriteMeta.mockImplementation(() => new Promise((r) => (release = r)));
    await downloadOne(path);
    await useDownloads.getState().remove('c1', 2, path);
    release(true);
    await settle();
    expect(mockRemoveMeta).toHaveBeenCalledWith(expect.objectContaining({ path }));
  });

  it("on launch, seeds what each book kept; the connections' /server answers are the launch's", async () => {
    const path = nextPath();
    await seed({
      [downloadKey('c1', 2, path)]: downloadedEntry({
        path,
        manifest: { ...downloadedEntry().manifest, meta: { savedAt: '2026-05-01T10:00:00Z' } },
      }),
    });
    const p = { ...payload(Date.now() - 60_000), server: undefined };
    mockReadMeta.mockResolvedValue(p);
    await useDownloads.getState().hydrate();
    await settle();
    await settle();
    expect(mockSeedMeta).toHaveBeenCalledWith('c1', 2, path, p);
    // Seeded for every connection before any screen (`restoreServerSnapshots`), not here.
    expect(mockSeedServer).not.toHaveBeenCalled();
    expect(mockSaveSnapshot).not.toHaveBeenCalled();
  });

  it('carries over the /server answer a file kept from before it had its own key', async () => {
    const path = nextPath();
    const older = payload(Date.now() - 60_000); // this week's: not read again
    await seed({
      [downloadKey('c1', 2, path)]: downloadedEntry({
        path,
        manifest: { ...downloadedEntry().manifest, meta: { savedAt: '2026-05-01T10:00:00Z' } },
      }),
    });
    mockReadMeta.mockResolvedValue(older);
    await useDownloads.getState().hydrate();
    await settle();
    await settle();
    expect(mockSeedMeta).toHaveBeenCalledWith('c1', 2, path, older);
    expect(mockSeedServer).toHaveBeenCalledWith('c1', older.server);
    // ... and keeps it under the connection's own key from now on. Neither replaces an
    // answer read later (server-snapshots.test.ts): one kept since stays.
    expect(mockSaveSnapshot).toHaveBeenCalledWith('c1', older.server);
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it('fills in a download made before it was kept, once per launch', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    await seed({ [key]: downloadedEntry({ path }) });
    mockCapture.mockResolvedValue(payload());
    await useDownloads.getState().hydrate();
    await settle();
    expect(mockReadMeta).not.toHaveBeenCalled(); // no marker, no file to read
    expect(mockHasMetadata).toHaveBeenCalledWith('c1');
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(useDownloads.getState().entries[key]?.manifest.meta).toBeDefined();

    // A second hydrate in the same launch (or a failure) asks no more.
    mockCapture.mockClear();
    await seed({ [key]: downloadedEntry({ path }) });
    await useDownloads.getState().hydrate();
    await settle();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it('reads a copy older than a week again, keeping it when that fails', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    await seed({
      [key]: downloadedEntry({
        path,
        manifest: { ...downloadedEntry().manifest, meta: { savedAt: '2026-05-01T10:00:00Z' } },
      }),
    });
    const stale = payload(Date.now() - 8 * 24 * 60 * 60_000);
    mockReadMeta.mockResolvedValue(stale);
    await useDownloads.getState().hydrate();
    await settle();
    expect(mockSeedMeta).toHaveBeenCalledWith('c1', 2, path, stale);
    expect(mockCapture).toHaveBeenCalledTimes(1);
    // The capture found nothing: the kept copy and its marker stay.
    expect(mockWriteMeta).not.toHaveBeenCalled();
    expect(useDownloads.getState().entries[key]?.manifest.meta).toBeDefined();
  });

  // The id an `/item` answer named was saved, its keep cut short (the app closed, a request
  // that failed): no later answer names a new work, so the launch reads the copy again.
  describe('a copy from before the work its book names, at launch', () => {
    const launch = async (path: string, rematched: boolean, meta: unknown) => {
      const base = downloadedEntry().manifest;
      await seed({
        [downloadKey('c1', 2, path)]: downloadedEntry({
          path,
          manifest: {
            ...base,
            book: { ...base.book, work_id: 'w1' },
            meta: { savedAt: '2026-05-01T10:00:00Z', ...(rematched && { rematched: true }) },
          },
        }),
      });
      mockReadMeta.mockResolvedValue({ ...payload(Date.now() - 60_000), meta });
      const { queryClient } = jest.requireMock('@/api/provider');
      queryClient.invalidateQueries.mockClear();
      await useDownloads.getState().hydrate();
      await settle();
      await settle();
      return queryClient.invalidateQueries as jest.Mock;
    };

    it('is read again when the keep for that work did not land, and seeded stale', async () => {
      const path = nextPath();
      const matched = { ...payload(), meta: { matched: true, work: { id: 'w1' } } };
      mockCapture.mockResolvedValue(matched);
      const invalidate = await launch(path, true, { matched: false });
      // A keep under way for the work reads `/meta`, not the copy just seeded.
      expect(invalidate).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ['bookMeta', 'c1', 2, path], refetchType: 'none' }),
      );
      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(mockWriteMeta).toHaveBeenCalledWith(expect.objectContaining({ path }), matched);
      const kept = useDownloads.getState().entries[downloadKey('c1', 2, path)]?.manifest.meta;
      expect(kept).toEqual({ savedAt: '2026-05-01T10:00:00.000Z' });
    });

    it('is left alone once a keep landed, whatever it answered', async () => {
      // Kept since for a work the community answers otherwise: seeded stale, not asked for
      // at every launch.
      const invalidate = await launch(nextPath(), false, { matched: false });
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(mockCapture).not.toHaveBeenCalled();
    });

    it('is no such copy when it names the work', async () => {
      const invalidate = await launch(nextPath(), true, { matched: true, work: { id: 'w1' } });
      expect(invalidate).not.toHaveBeenCalled();
      expect(mockCapture).not.toHaveBeenCalled();
    });
  });

  it('leaves a copy from this week alone', async () => {
    const path = nextPath();
    await seed({
      [downloadKey('c1', 2, path)]: downloadedEntry({
        path,
        manifest: { ...downloadedEntry().manifest, meta: { savedAt: '2026-05-01T10:00:00Z' } },
      }),
    });
    mockReadMeta.mockResolvedValue(payload(Date.now() - 60_000));
    await useDownloads.getState().hydrate();
    await settle();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  // The marker's job outlives the weekly keep and a relaunch: the same job, read done at
  // this launch too, keeps nothing again.
  it('carries the kept job over the weekly keep and a relaunch', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    await seed({
      [key]: downloadedEntry({
        path,
        manifest: {
          ...downloadedEntry().manifest,
          meta: { savedAt: '2026-05-01T10:00:00Z', job: 7 },
        },
      }),
    });
    mockReadMeta.mockResolvedValue(payload(Date.now() - 8 * 24 * 60 * 60_000));
    mockCapture.mockResolvedValue(payload(Date.parse('2026-06-01T10:00:00Z')));
    await useDownloads.getState().hydrate();
    await settle();
    expect(useDownloads.getState().entries[key]?.manifest.meta).toEqual({
      savedAt: '2026-06-01T10:00:00.000Z',
      job: 7,
    });
    await refreshKeptMeta('c1', 2, path, 7);
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });

  // A jobs read can land before the launch has read the registry (a deep link to the book).
  it('waits for the registry before it looks for the download a job is for', async () => {
    const path = nextPath();
    const key = downloadKey('c1', 2, path);
    await seed({
      [key]: downloadedEntry({
        path,
        manifest: { ...downloadedEntry().manifest, meta: { savedAt: '2026-05-01T10:00:00Z' } },
      }),
    });
    mockReadMeta.mockResolvedValue(payload(Date.now() - 60_000));
    mockCapture.mockResolvedValue(payload(Date.parse('2026-06-01T10:00:00Z')));
    const hydrated = useDownloads.getState().hydrate();
    await refreshKeptMeta('c1', 2, path, 7);
    await hydrated;
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(useDownloads.getState().entries[key]?.manifest.meta?.job).toBe(7);
  });

  it('fills in a download whose saved file is missing or unreadable', async () => {
    const path = nextPath();
    await seed({
      [downloadKey('c1', 2, path)]: downloadedEntry({
        path,
        manifest: { ...downloadedEntry().manifest, meta: { savedAt: '2026-05-01T10:00:00Z' } },
      }),
    });
    mockReadMeta.mockResolvedValue(null);
    await useDownloads.getState().hydrate();
    await settle();
    expect(mockSeedMeta).not.toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });

  it("asks nothing of a server without metadata, nor for a book that can't match", async () => {
    const a = nextPath();
    const b = nextPath();
    await seed({
      [downloadKey('c1', 2, a)]: downloadedEntry({ path: a }),
      [downloadKey('c2', 2, b)]: downloadedEntry({ connectionId: 'c2', path: b }),
    });
    mockHasMetadata.mockImplementation(async (cid: string) => cid !== 'c1');
    mockCanMatch.mockImplementation((e: DownloadEntry) => e.connectionId !== 'c2');
    await useDownloads.getState().hydrate();
    await settle();
    expect(mockHasMetadata).not.toHaveBeenCalledWith('c2');
    expect(mockCapture).not.toHaveBeenCalled();
  });
});

describe('whose download goes first', () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  afterEach(() => {
    useSettings.setState({ keepAhead: 0, keepEpisodes: 0 });
    mockFetchQuery.mockReset().mockRejectedValue(new Error('not mocked'));
  });

  it("the listener's own, then the next books, then the latest episodes", async () => {
    useSettings.setState({ keepAhead: 2, keepEpisodes: 1, autoDownloadNext: 'wifi' });
    mockFetchQuery.mockResolvedValue({ episode: { downloaded: true } });
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: () => 'stream',
    } as unknown as ApiClient);
    const ran: string[] = [];
    let letGo!: () => void;
    const first = new Promise<void>((r) => (letGo = r));
    mockEngine.downloadFile.mockImplementation(
      async (_c: string, _l: number, path: string, name: string) => {
        if (name === 'cover.jpg') return 'local:cover';
        ran.push(path);
        if (path === 'T/First') await first;
        return `local:${path}`;
      },
    );
    const ask = (path: string, origin?: DownloadOrigin) =>
      useDownloads
        .getState()
        .download('c1', 2, makeBook({ rel_path: path, size: 1 }), undefined, origin);
    await ask('T/First');
    await settle();
    await ask('T/Episode 1', 'episodes');
    await ask('T/Episode 2', 'episodes');
    await ask('T/Next', 'keep-ahead');
    await ask('T/Mine');
    await ask('T/Started', 'auto');
    // A kept episode the listener asks for is theirs, and goes with their own.
    await ask('T/Episode 2');
    // A next book they start while it waits goes as the book they started, the latest first.
    await ask('T/Next 2', 'keep-ahead');
    await new Promise((r) => setTimeout(r, 2));
    await expect(ask('T/Next 2', 'auto')).resolves.toBe('exists');
    // The Downloads page lists them in the order they go (fe#719).
    const { active } = splitDownloads(
      Object.values(useDownloads.getState().entries).filter((e) => e.path.startsWith('T/')),
    );
    const listed = active.filter((e) => e.status !== 'error').map((e) => e.path);
    letGo();
    for (let i = 0; i < 25; i++) await settle();
    expect(ran).toEqual([
      'T/First',
      'T/Next 2',
      'T/Started',
      'T/Episode 2',
      'T/Mine',
      'T/Next',
      'T/Episode 1',
    ]);
    expect(listed).toEqual(ran);
  });
});

// fe#718: the network rule and the setting are asked as a next book is planned, and again as
// its turn comes.
describe('a next book whose turn comes on another network, or with the setting Off', () => {
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const path = (n: string) => `N/${n}`;
  const at = (n: string) => useDownloads.getState().entries[downloadKey('c1', 2, path(n))];
  const twoFiles = (n: string) =>
    makeBook({
      rel_path: path(n),
      size: 2,
      files: [1, 2].map((seq) => ({
        rel_path: `${path(n)}/${seq}.mp3`,
        seq,
        duration: 1,
        format: 'mp3',
        size: 1,
      })),
    });
  const ask = (n: string, origin?: DownloadOrigin) =>
    useDownloads.getState().download('c1', 2, twoFiles(n), undefined, origin);
  /** The books whose place the server was asked for. */
  const placesAsked = () => mockFetchServerProgress.mock.calls.map((call: unknown[]) => call[3]);
  /** The audio files fetched, in order. */
  let streamed: string[];
  /** Ends the first book's transfer, which the others wait behind. */
  let letGo: () => void;
  /** `first` downloading on Wi-Fi, then `next` queued behind it by `origin`. */
  const queueBehind = async (first: string, next: string, origin?: DownloadOrigin) => {
    const landed = new Promise<void>((r) => (letGo = r));
    mockEngine.downloadFile.mockImplementation(async (...a: unknown[]) => {
      const url = String(a[4]);
      if (url === 'cover') return 'local:cover';
      streamed.push(url);
      if (url.startsWith(path(first))) await landed;
      return `live:c1:2:${String(a[2])}:${String(a[3])}`;
    });
    await ask(first);
    await settle();
    await expect(ask(next, origin)).resolves.toBe('queued');
  };
  beforeEach(() => {
    streamed = [];
    mockFetchServerProgress.mockClear();
    useSettings.setState({ autoDownloadNext: 'wifi', keepAhead: 2 });
    mockCanAutoDownload.mockReset().mockResolvedValue(true);
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: (_lib: number, file: string) => file,
    } as unknown as ApiClient);
  });
  afterEach(() => {
    useSettings.setState({ keepAhead: 0 });
    mockCanAutoDownload.mockReset().mockResolvedValue(true);
  });

  it('downloads on Wi-Fi still', async () => {
    await queueBehind('First 1', 'Ahead 1', 'keep-ahead');
    letGo();
    await settle();
    expect(mockCanAutoDownload).toHaveBeenLastCalledWith('wifi');
    expect(at('Ahead 1')).toMatchObject({ status: 'downloaded', origin: 'keep-ahead' });
  });

  it('is dropped unmarked on mobile data, and downloads once planned again on Wi-Fi', async () => {
    await queueBehind('First 2', 'Ahead 2', 'keep-ahead');
    mockCanAutoDownload.mockResolvedValue(false);
    letGo();
    await settle();
    // The one the listener asked for went on.
    expect(at('First 2')?.status).toBe('downloaded');
    expect(at('Ahead 2')).toBeUndefined();
    expect(streamed.filter((url) => url.startsWith(path('Ahead 2')))).toEqual([]);
    expect(placesAsked()).toEqual([path('First 2')]);
    expect(isDeclined('c1', 2, path('Ahead 2'))).toBe(false);
    // Wi-Fi again: its planner asks for it again.
    mockCanAutoDownload.mockResolvedValue(true);
    await expect(ask('Ahead 2', 'keep-ahead')).resolves.toBe('queued');
    await settle();
    expect(at('Ahead 2')?.status).toBe('downloaded');
  });

  it('is dropped unmarked once the setting is Off, not at a lower number', async () => {
    await queueBehind('First 5', 'Ahead 5', 'keep-ahead');
    useSettings.setState({ keepAhead: 1 });
    letGo();
    await settle();
    expect(at('Ahead 5')?.status).toBe('downloaded');
    await queueBehind('First 6', 'Ahead 6', 'keep-ahead');
    useSettings.setState({ keepAhead: 0 });
    letGo();
    await settle();
    expect(at('First 6')?.status).toBe('downloaded');
    expect(at('Ahead 6')).toBeUndefined();
    expect(streamed.filter((url) => url.startsWith(path('Ahead 6')))).toEqual([]);
    expect(isDeclined('c1', 2, path('Ahead 6'))).toBe(false);
  });

  it.each<[string, DownloadOrigin | undefined]>([
    ['started', 'auto'],
    ['asked for', undefined],
  ])('is never turned away once the listener %s it', async (what, origin) => {
    const next = `Ahead ${what}`;
    await queueBehind(`First ${what}`, next, 'keep-ahead');
    await expect(ask(next, origin)).resolves.toBe('exists');
    mockCanAutoDownload.mockResolvedValue(false);
    useSettings.setState({ keepAhead: 0 });
    letGo();
    await settle();
    expect(at(next)).toMatchObject({ status: 'downloaded', origin: origin ?? 'listener' });
  });

  it('leaves one the listener asked for while the network was being asked', async () => {
    let answer!: (allowed: boolean) => void;
    mockCanAutoDownload.mockImplementation(() => new Promise((r) => (answer = r)));
    await ask('Ahead 3', 'keep-ahead');
    await settle();
    await expect(ask('Ahead 3')).resolves.toBe('exists');
    answer(false);
    await settle();
    expect(at('Ahead 3')).toMatchObject({ status: 'downloaded', origin: 'listener' });
  });

  it("keeps the files a failed one finished for the listener's Retry, on any network", async () => {
    mockEngine.downloadFile.mockImplementation(async (...a: unknown[]) => {
      if (a[4] === `${path('Ahead 4')}/2.mp3`) throw new Error('Download failed (503)');
      return `live:c1:2:${String(a[2])}:${String(a[3])}`;
    });
    await ask('Ahead 4', 'keep-ahead');
    // A failure, not a turn: mobile data now doesn't drop it with its file.
    mockCanAutoDownload.mockResolvedValue(false);
    await settle();
    expect(at('Ahead 4')).toMatchObject({ status: 'error', failure: { status: 503, kept: 0.5 } });
    streamed = [];
    await queueBehind('First 4', 'Ahead 4');
    letGo();
    await settle();
    expect(at('Ahead 4')).toMatchObject({ status: 'downloaded', origin: 'listener' });
    expect(streamed.filter((url) => url.startsWith(path('Ahead 4')))).toEqual([
      `${path('Ahead 4')}/2.mp3`,
    ]);
  });
});

describe('download() keeps the reserve free for automatic downloads', () => {
  const GB = 1024 ** 3;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  // Never lands: the entry stays queued/downloading, so it counts as pending.
  beforeEach(() => {
    mockResolveClient.mockReturnValue({
      coverUrl: () => 'cover',
      proxyHeadersFor: () => undefined,
      streamUrl: () => 'stream',
    } as unknown as ApiClient);
    mockEngine.downloadFile.mockImplementation(() => new Promise(() => {}));
    // 64 GB disk: the reserve is 6.4 GB.
    mockEngine.storageEstimate.mockResolvedValue({
      scope: 'device',
      capacity: 64 * GB,
      free: 8 * GB,
    });
  });
  afterEach(() => mockEngine.storageEstimate.mockResolvedValue(null));

  it('skips an automatic download that would leave less than the reserve free', async () => {
    const big = makeBook({ rel_path: 'R/Big', size: 2 * GB });
    useDownloads.getState().download('c1', 2, big, undefined, 'auto');
    useDownloads.getState().download('c1', 2, big, undefined, 'keep-ahead');
    await settle();
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'R/Big')]).toBeUndefined();
    // The listener's own download is never held back.
    useDownloads.getState().download('c1', 2, big);
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'R/Big')]?.origin).toBe('listener');
  });

  it('counts queued downloads and estimates a book of unknown size', async () => {
    // 4 GB of room after the reserve; a queued 3.5 GB download leaves 0.5 GB.
    mockEngine.storageEstimate.mockResolvedValue({
      scope: 'device',
      capacity: 64 * GB,
      free: 10.4 * GB,
    });
    useDownloads.getState().download('c1', 2, makeBook({ rel_path: 'R/Queued', size: 3.5 * GB }));
    // size 0, ten hours: about 576 MB at 128 kbps, more than the 0.5 GB left.
    useDownloads
      .getState()
      .download('c1', 2, makeBook({ rel_path: 'R/Unknown', duration: 36_000 }), undefined, 'auto');
    await settle();
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'R/Unknown')]).toBeUndefined();
    // A small one still fits.
    useDownloads
      .getState()
      .download(
        'c1',
        2,
        makeBook({ rel_path: 'R/Small', size: 100 * 1024 ** 2 }),
        undefined,
        'auto',
      );
    await settle();
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'R/Small')]?.origin).toBe('auto');
  });

  it('says why it turned an automatic download away', async () => {
    const big = makeBook({ rel_path: 'R/Big2', size: 2 * GB });
    await expect(
      useDownloads.getState().download('c1', 2, big, undefined, 'keep-ahead'),
    ).resolves.toBe('no-space');
  });

  it.each(['keep-ahead', 'episodes'] as const)(
    'lets the book you start past a waiting %s download, which steps aside',
    async (origin) => {
      // 4 GB of room after the reserve. Keep-ahead queued a 3 GB next book first.
      mockEngine.storageEstimate.mockResolvedValue({
        scope: 'device',
        capacity: 64 * GB,
        free: 10.4 * GB,
      });
      const ahead = makeBook({ rel_path: 'K/Next', size: 3 * GB });
      await expect(
        useDownloads.getState().download('c1', 2, ahead, undefined, origin),
      ).resolves.toBe('queued');
      // The book the listener starts (2 GB) only fits without it.
      const started = makeBook({ rel_path: 'K/Started', size: 2 * GB });
      await expect(
        useDownloads.getState().download('c1', 2, started, undefined, 'auto'),
      ).resolves.toBe('queued');
      const entries = useDownloads.getState().entries;
      expect(entries[downloadKey('c1', 2, 'K/Started')]?.origin).toBe('auto');
      expect(entries[downloadKey('c1', 2, 'K/Next')]).toBeUndefined();
      // Not declined: keep-ahead may plan it again around the book you started.
      expect(isDeclined('c1', 2, 'K/Next')).toBe(false);
    },
  );

  it('lets a next book past waiting episodes, and never the other way round', async () => {
    // 4 GB of room after the reserve.
    mockEngine.storageEstimate.mockResolvedValue({
      scope: 'device',
      capacity: 64 * GB,
      free: 10.4 * GB,
    });
    const ask = (path: string, size: number, origin: DownloadOrigin) =>
      useDownloads
        .getState()
        .download('c1', 2, makeBook({ rel_path: path, size: size * GB }), undefined, origin);
    const held = (path: string) => useDownloads.getState().entries[downloadKey('c1', 2, path)];
    await expect(ask('W/Episode', 3, 'episodes')).resolves.toBe('queued');
    await expect(ask('W/Next', 2, 'keep-ahead')).resolves.toBe('queued');
    expect(held('W/Episode')).toBeUndefined();
    await expect(ask('W/Episode', 3, 'episodes')).resolves.toBe('no-space');
    expect(held('W/Next')?.origin).toBe('keep-ahead');
  });

  it("does not push a listener's own download aside", async () => {
    mockEngine.storageEstimate.mockResolvedValue({
      scope: 'device',
      capacity: 64 * GB,
      free: 10.4 * GB,
    });
    useDownloads.getState().download('c1', 2, makeBook({ rel_path: 'L/Mine', size: 3 * GB }));
    const started = makeBook({ rel_path: 'L/Started', size: 2 * GB });
    await expect(
      useDownloads.getState().download('c1', 2, started, undefined, 'auto'),
    ).resolves.toBe('no-space');
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'L/Mine')]).toBeDefined();
  });

  it('starts one when the room is not knowable', async () => {
    mockEngine.storageEstimate.mockRejectedValue(new Error('no estimate'));
    const book = makeBook({ rel_path: 'R/Any', size: 50 * GB });
    useDownloads.getState().download('c1', 2, book, undefined, 'keep-ahead');
    await settle();
    expect(useDownloads.getState().entries[downloadKey('c1', 2, 'R/Any')]?.origin).toBe(
      'keep-ahead',
    );
  });
});
