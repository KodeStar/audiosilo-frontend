import { focusManager, onlineManager, QueryObserver, skipToken } from '@tanstack/react-query';

import { ApiError, TimeoutError, type ApiClient } from '@/api/client';
import type { BookMeta, Bookmark, Capabilities, Progress, ServerInfo } from '@/api/types';

// The fetch helper is deliberately framework-free, so the two collaborators it can reach
// (the reachability layer and the durable progress mirror) are mocked and asserted on.
const mockNoteFailure = jest.fn();
jest.mock('@/api/reachability', () => ({
  noteFailure: (...args: unknown[]) => mockNoteFailure(...args),
}));

// The place Resume would play (`bookPlace`): the server's answer as is unless a test says.
const mockBookPlace = jest.fn(
  async (server?: unknown, ..._rest: unknown[]): Promise<Progress | null> =>
    (server as Progress | null | undefined) ?? null,
);
const mockWriteMirror = jest.fn(async (..._args: unknown[]) => {});
jest.mock('@/playback/progress-sync', () => ({
  bookPlace: (...args: unknown[]) => mockBookPlace(...args),
  writeMirror: (...args: unknown[]) => mockWriteMirror(...args),
  progressToSave: (connectionId: string, libraryId: number, path: string, p: Progress) => ({
    connectionId,
    libraryId,
    path,
    position: p.position,
  }),
  saveProgress: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
  readServerPlace: jest.requireActual('@/playback/progress-sync').readServerPlace,
  knownSkew: async () => 0,
}));

// The provider is React-Query/session-bound; hooks.ts only needs it at hook call time,
// and this suite exercises the pure helpers. Its query client is a real one with the
// app's retry default (a capability read must not wait on a retry), whose invalidations
// are only recorded.
jest.mock('@/api/provider', () => {
  const { QueryClient } = jest.requireActual('@tanstack/react-query');
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
  queryClient.invalidateQueries = jest.fn();
  return {
    queryClient,
    useApi: jest.fn(),
    useApis: jest.fn(),
    useCid: jest.fn(),
    useOptionalApi: jest.fn(),
  };
});

const mockResolveClient = jest.fn((_cid: string): unknown => null);
jest.mock('@/api/connection-clients', () => ({
  resolveClient: (cid: string) => mockResolveClient(cid),
}));

/* eslint-disable import/first */
import {
  addBookmark,
  addNote,
  anyCapability,
  bookMetaQuery,
  chaptersQuery,
  fetchBookProgress,
  fetchCapabilities,
  fetchLibraries,
  flattenPages,
  historyQuery,
  bookKeyParts,
  isAllProgressKey,
  isQueueKey,
  isSearchKey,
  librariesQuery,
  listedBook,
  META_GENERATED_ONLY_STALE_MS,
  META_STALE_MS,
  metaWorkQuery,
  qk,
  readingPlaceQuery,
  serverInfoQuery,
  showServerBookmark,
} from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { setKeptOfflineCheck } from '@/downloads/kept-offline';
import { useLibraryNames } from '@/stores/library-names';
/* eslint-enable import/first */

function makeProgress(): Progress {
  return {
    library_id: 2,
    path: 'A/Book.m4b',
    position: 42,
    duration: 100,
    finished: false,
    playback_speed: 1,
    version: 0,
    device_id: 'dev',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

/** An `ApiClient` stub whose only used method is `getProgress`. */
function clientThat(impl: () => Promise<Progress | null>): ApiClient {
  return { getProgress: jest.fn(impl) } as unknown as ApiClient;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('fetchBookProgress', () => {
  it('returns the server value on success', async () => {
    const p = makeProgress();
    const api = clientThat(async () => p);

    await expect(
      fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
    ).resolves.toBe(p);
    expect(mockBookPlace).toHaveBeenCalledWith(p, 'c1', 2, 'A/Book.m4b');
    expect(mockNoteFailure).not.toHaveBeenCalled();
  });

  // fe#211: the page shows where Resume plays from, this device's newer place over another
  // device's older row.
  it("returns the place Resume would play, this device's newer one included", async () => {
    const p = makeProgress();
    const mine = { ...p, position: 80, device_id: 'me', updated_at: '2026-02-01T00:00:00Z' };
    mockBookPlace.mockResolvedValueOnce(mine);
    await expect(
      fetchBookProgress(
        clientThat(async () => p),
        'c1',
        2,
        'A/Book.m4b',
        new AbortController().signal,
      ),
    ).resolves.toBe(mine);
  });

  it("keeps the server's answer when this device's places can't be read", async () => {
    const p = makeProgress();
    mockBookPlace.mockRejectedValueOnce(new Error('storage'));
    await expect(
      fetchBookProgress(
        clientThat(async () => p),
        'c1',
        2,
        'A/Book.m4b',
        new AbortController().signal,
      ),
    ).resolves.toBe(p);
  });

  // The reconnect invariant: a 401 has already flagged the connection via the client's
  // onAuthError, so resolving it as a query SUCCESS would let provider.tsx's
  // QueryCache.onSuccess clear the banner the same request just raised.
  it('rethrows a 401 ApiError instead of falling back to the mirror', async () => {
    const err = new ApiError(401, 'unauthorized');
    const api = clientThat(async () => {
      throw err;
    });

    await expect(
      fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
    ).rejects.toBe(err);
    expect(mockBookPlace).not.toHaveBeenCalled();
    expect(mockNoteFailure).not.toHaveBeenCalled();
  });

  it('rethrows a 403 ApiError (a real answer, not an unreachable server)', async () => {
    const err = new ApiError(403, 'forbidden');
    const api = clientThat(async () => {
      throw err;
    });

    await expect(
      fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
    ).rejects.toBe(err);
    expect(mockBookPlace).not.toHaveBeenCalled();
  });

  it("falls back to this device's places and notes reachability on a network failure", async () => {
    const mirrored = makeProgress();
    mockBookPlace.mockResolvedValueOnce(mirrored);
    const err = new Error('Network request failed');
    const api = clientThat(async () => {
      throw err;
    });

    await expect(
      fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
    ).resolves.toBe(mirrored);
    expect(mockBookPlace).toHaveBeenCalledWith(undefined, 'c1', 2, 'A/Book.m4b');
    expect(mockNoteFailure).toHaveBeenCalledWith('c1', err);
  });

  // fe#610: the start gate's 503 and a gateway's answer for the server down are no answer
  // from the API: this device's place stands, and the server is checked.
  it.each([
    ['the start gate', new ApiError(503, 'the server is starting', 'server_starting')],
    ["a proxy's 502", new ApiError(502, 'Bad Gateway')],
    ["Cloudflare's 522", new ApiError(522, 'Connection timed out')],
  ])("falls back to this device's places on %s", async (_kind, err) => {
    const mirrored = makeProgress();
    mockBookPlace.mockResolvedValueOnce(mirrored);
    const api = clientThat(async () => {
      throw err;
    });

    await expect(
      fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
    ).resolves.toBe(mirrored);
    expect(mockNoteFailure).toHaveBeenCalledWith('c1', err);
  });

  it("rethrows the server's own 502 (an upstream it asks is down): it answered", async () => {
    const err = new ApiError(
      502,
      'metadata service unavailable',
      undefined,
      undefined,
      false,
      true,
    );
    const api = clientThat(async () => {
      throw err;
    });

    await expect(
      fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
    ).rejects.toBe(err);
    expect(mockBookPlace).not.toHaveBeenCalled();
  });

  it('falls back to the mirror on a TimeoutError too', async () => {
    const err = new TimeoutError(1000);
    const api = clientThat(async () => {
      throw err;
    });

    await expect(
      fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
    ).resolves.toBeNull();
    expect(mockNoteFailure).toHaveBeenCalledWith('c1', err);
  });

  // v2.5.1 PLAYER-01: offline, a downloaded book opens where its server had it.
  describe('a downloaded book', () => {
    afterEach(() => setKeptOfflineCheck(() => false));

    it("keeps the server's answer in the mirror", async () => {
      setKeptOfflineCheck((cid, lib, path) => cid === 'c1' && lib === 2 && path === 'A/Book.m4b');
      const p = makeProgress();
      const api = clientThat(async () => p);

      await expect(
        fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
      ).resolves.toBe(p);
      expect(mockWriteMirror).toHaveBeenCalledWith({
        connectionId: 'c1',
        libraryId: 2,
        path: 'A/Book.m4b',
        position: 42,
      });
    });

    it('keeps nothing when the server has no record', async () => {
      setKeptOfflineCheck(() => true);
      const api = clientThat(async () => null);

      await expect(
        fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal),
      ).resolves.toBeNull();
      expect(mockWriteMirror).not.toHaveBeenCalled();
    });

    it("still answers when the mirror can't be written", async () => {
      setKeptOfflineCheck(() => true);
      mockWriteMirror.mockRejectedValueOnce(new Error('quota'));
      const p = makeProgress();

      await expect(
        fetchBookProgress(
          clientThat(async () => p),
          'c1',
          2,
          'A/Book.m4b',
          new AbortController().signal,
        ),
      ).resolves.toBe(p);
    });
  });

  it("does not mirror a book that isn't downloaded", async () => {
    const api = clientThat(async () => makeProgress());

    await fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', new AbortController().signal);
    expect(mockWriteMirror).not.toHaveBeenCalled();
  });

  it('rethrows on an aborted signal without touching the mirror', async () => {
    const controller = new AbortController();
    const err = new Error('Aborted');
    const api = clientThat(async () => {
      controller.abort();
      throw err;
    });

    await expect(fetchBookProgress(api, 'c1', 2, 'A/Book.m4b', controller.signal)).rejects.toBe(
      err,
    );
    expect(mockBookPlace).not.toHaveBeenCalled();
    expect(mockNoteFailure).not.toHaveBeenCalled();
  });
});

// v2.5.1 PLAYER-02: offline, Home's rows (known only by path) read folder names.
describe('listedBook', () => {
  afterEach(() => queryClient.clear());
  const listed = (over: Record<string, unknown> = {}) => ({
    library_id: 1,
    rel_path: 'Corey/03 - Abaddons Gate',
    title: "Abaddon's Gate",
    author: 'James S. A. Corey',
    ...over,
  });

  it("finds a book in one of the connection's cached lists, an infinite one too", () => {
    queryClient.setQueryData(['books', 'c1', 1, 'page'], {
      pages: [{ items: [listed({ rel_path: 'Other' }), listed()] }],
      pageParams: [0],
    });
    expect(listedBook('c1', 1, 'Corey/03 - Abaddons Gate')?.title).toBe("Abaddon's Gate");
  });

  it("never takes another connection's, another library's, or an untitled one", () => {
    queryClient.setQueryData(['recent', 'c2'], [listed()]);
    queryClient.setQueryData(['recent', 'c1'], [listed({ library_id: 2 }), listed({ title: '' })]);
    expect(listedBook('c1', 1, 'Corey/03 - Abaddons Gate')).toBeUndefined();
    expect(listedBook('c1', 1, '')).toBeUndefined();
  });
});

describe('qk.bookMeta', () => {
  // Each /meta request variant answers differently (`previous` added, or cut at the
  // caller's saved progress), so none may be served another's cached envelope.
  it('keys each request variant apart, under the plain key', () => {
    const plain = qk.bookMeta('c1', 2, 'A/Book');
    expect(plain).toEqual(['bookMeta', 'c1', 2, 'A/Book']);
    // No option set is the plain request (exactly `?path=`).
    expect(qk.bookMeta('c1', 2, 'A/Book', {})).toEqual(plain);
    expect(qk.bookMeta('c1', 2, 'A/Book', { includePrevious: false })).toEqual(plain);
    const variants = [
      qk.bookMeta('c1', 2, 'A/Book', { includePrevious: true }),
      qk.bookMeta('c1', 2, 'A/Book', { hideSpoilers: true }),
      qk.bookMeta('c1', 2, 'A/Book', { includePrevious: true, hideSpoilers: true }),
    ];
    expect(new Set(variants.map((k) => JSON.stringify(k))).size).toBe(3);
    // The plain key prefixes every variant, so invalidating it reaches them all.
    for (const k of variants) expect(k.slice(0, 4)).toEqual(plain);
  });
});

describe('anyCapability', () => {
  it('is true once any server has the flag, false once all are known without it', () => {
    expect(anyCapability({ a: { queue: true } as never, b: undefined }, 'queue')).toBe(true);
    expect(anyCapability({ a: {} as never, b: undefined }, 'queue')).toBeUndefined();
    expect(anyCapability({ a: {} as never, b: {} as never }, 'queue')).toBe(false);
    expect(anyCapability({}, 'queue')).toBeUndefined();
    expect(anyCapability({ a: undefined, b: undefined }, 'queue', ['a', 'b'])).toBe(false);
    expect(anyCapability({ a: undefined, b: undefined }, 'queue', ['a'])).toBeUndefined();
    expect(anyCapability({ a: { queue: true } as never, b: undefined }, 'queue', ['b'])).toBe(true);
  });
});

describe('key predicates', () => {
  it('match their own key families', () => {
    expect(isQueueKey(qk.queue('c'))).toBe(true);
    expect(isQueueKey(qk.collections('c'))).toBe(false);
    expect(isAllProgressKey(qk.allProgress('c'))).toBe(true);
    expect(isAllProgressKey(qk.progress('c', 2, 'A/Book'))).toBe(false);
    expect(bookKeyParts(qk.chapters('c', 2, 'A/Book'), 'chapters')).toEqual({
      cid: 'c',
      libraryId: 2,
      path: 'A/Book',
    });
    expect(bookKeyParts(qk.item('c', 2, 'A/Book'), 'chapters')).toBeNull();
    expect(isSearchKey(qk.search('c', 'dune'), 'dune')).toBe(true);
    expect(isSearchKey(qk.search('c', 'dun'), 'dune')).toBe(false);
    expect(qk.allProgress('c').slice(0, 2)).toEqual([...qk.allProgressAll()]);
    expect(qk.recent('c', 48).slice(0, 2)).toEqual([...qk.recentAll()]);
  });
});

describe('addBookmark', () => {
  it("adds on the connection's own server and refreshes that book's bookmarks", async () => {
    const add = jest.fn(async () => ({ id: 7 }));
    mockResolveClient.mockReturnValue({ addBookmark: add });
    await expect(addBookmark('srv', 2, 'A/Book', 61, 'Fell asleep')).resolves.toEqual({ id: 7 });
    expect(mockResolveClient).toHaveBeenCalledWith('srv');
    expect(add).toHaveBeenCalledWith(2, 'A/Book', 61, 'Fell asleep');
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: qk.bookmarks('srv', 2, 'A/Book'),
    });
  });

  it('refreshes the across-books bookmarks too', async () => {
    mockResolveClient.mockReturnValue({ addBookmark: async () => ({ id: 7 }) });
    await addBookmark('srv', 2, 'A/Book', 61);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: qk.myBookmarks('srv'),
    });
  });

  // A waiting row the outbox settles as sent before the list is read again gives way to
  // the server's bookmark with no gap.
  it("puts the new bookmark in the book's cached list at once, once", async () => {
    const key = qk.bookmarks('srv', 2, 'A/Book');
    const old = { id: 3, position: 10 } as Bookmark;
    queryClient.setQueryData(key, [old]);
    mockResolveClient.mockReturnValue({ addBookmark: async () => ({ id: 7, position: 61 }) });
    try {
      await addBookmark('srv', 2, 'A/Book', 61);
      await addBookmark('srv', 2, 'A/Book', 61);
      expect(queryClient.getQueryData(key)).toEqual([old, { id: 7, position: 61 }]);
      // A book whose list was never read is left to its first read.
      await addBookmark('srv', 2, 'Other', 61);
      expect(queryClient.getQueryData(qk.bookmarks('srv', 2, 'Other'))).toBeUndefined();
    } finally {
      queryClient.clear();
    }
  });

  it('shows a bookmark the outbox found on the server in the cached list, once', () => {
    const key = qk.bookmarks('srv', 2, 'A/Book');
    const old = { id: 3, position: 10 } as Bookmark;
    const found = { id: 7, position: 61, note: 'n' } as Bookmark;
    queryClient.setQueryData(key, [old]);
    try {
      showServerBookmark('srv', 2, 'A/Book', found);
      showServerBookmark('srv', 2, 'A/Book', found);
      expect(queryClient.getQueryData(key)).toEqual([old, found]);
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: key });
      // At its place by position, as the server lists them, not last.
      const earlier = { id: 5, position: 4 } as Bookmark;
      showServerBookmark('srv', 2, 'A/Book', earlier);
      expect(queryClient.getQueryData(key)).toEqual([earlier, old, found]);
    } finally {
      queryClient.clear();
    }
  });

  describe('a label', () => {
    const caps = (annotations?: boolean) =>
      queryClient.setQueryData(qk.server('srv'), {
        capabilities: annotations === undefined ? {} : { annotations },
      } as ServerInfo);
    afterEach(() => queryClient.clear());

    it('is sent to a server with annotations', async () => {
      const add = jest.fn(async () => ({ id: 7 }));
      mockResolveClient.mockReturnValue({ addBookmark: add });
      caps(true);
      await addBookmark('srv', 2, 'A/Book', 61, 'Fell asleep', 'fell_asleep');
      expect(add).toHaveBeenCalledWith(2, 'A/Book', 61, 'Fell asleep', 'fell_asleep');
    });

    it('is dropped (the bookmark still made) without annotations, or before /server is known', async () => {
      const add = jest.fn(async () => ({ id: 7 }));
      mockResolveClient.mockReturnValue({ addBookmark: add });
      caps(false);
      await addBookmark('srv', 2, 'A/Book', 61, 'Fell asleep', 'fell_asleep');
      caps();
      await addBookmark('srv', 2, 'A/Book', 62, '', 'quote');
      queryClient.clear();
      await addBookmark('srv', 2, 'A/Book', 63, '', 'quote');
      expect(add.mock.calls).toEqual([
        [2, 'A/Book', 61, 'Fell asleep'],
        [2, 'A/Book', 62, ''],
        [2, 'A/Book', 63, ''],
      ]);
    });
  });

  describe('a client_id', () => {
    const caps = (flags?: object) =>
      queryClient.setQueryData(qk.server('srv'), { capabilities: flags ?? {} } as ServerInfo);
    afterEach(() => queryClient.clear());

    it('is sent, with the label, to a server with bookmark_client_id', async () => {
      const add = jest.fn(async () => ({ id: 7 }));
      mockResolveClient.mockReturnValue({ addBookmark: add });
      caps({ annotations: true, bookmark_client_id: true });
      await addBookmark('srv', 2, 'A/Book', 61, 'Fell asleep', 'fell_asleep', 'k1');
      await addBookmark('srv', 2, 'A/Book', 62, '', undefined, 'k2');
      expect(add.mock.calls).toEqual([
        [2, 'A/Book', 61, 'Fell asleep', 'fell_asleep', 'k1'],
        [2, 'A/Book', 62, '', undefined, 'k2'],
      ]);
    });

    it('is dropped without bookmark_client_id, or before /server is known', async () => {
      const add = jest.fn(async () => ({ id: 7 }));
      mockResolveClient.mockReturnValue({ addBookmark: add });
      caps({ annotations: true });
      await addBookmark('srv', 2, 'A/Book', 61, '', 'quote', 'k1');
      queryClient.clear();
      await addBookmark('srv', 2, 'A/Book', 62, '', undefined, 'k2');
      expect(add.mock.calls).toEqual([
        [2, 'A/Book', 61, '', 'quote'],
        [2, 'A/Book', 62, ''],
      ]);
    });
  });

  it('rejects without touching the cache when the connection is gone or the add fails', async () => {
    mockResolveClient.mockReturnValue(null);
    await expect(addBookmark('gone', 2, 'A/Book', 61)).rejects.toThrow('connection gone');
    mockResolveClient.mockReturnValue({ addBookmark: async () => Promise.reject(new Error('x')) });
    await expect(addBookmark('srv', 2, 'A/Book', 61)).rejects.toThrow('x');
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });
});

describe('addNote', () => {
  it("pins the note on the connection's own server and refreshes both its lists", async () => {
    const add = jest.fn(async () => ({ id: 9 }));
    mockResolveClient.mockReturnValue({ addNote: add });
    await expect(addNote('srv', 2, 'A/Book', 'Theory', 61)).resolves.toEqual({ id: 9 });
    expect(add).toHaveBeenCalledWith(2, 'A/Book', 'Theory', 61);
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: qk.notes('srv', 2, 'A/Book'),
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: qk.myNotes('srv') });
  });

  it('rejects without touching the cache when the connection is gone', async () => {
    mockResolveClient.mockReturnValue(null);
    await expect(addNote('gone', 2, 'A/Book', 'x', 0)).rejects.toThrow('connection gone');
    expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
  });
});

describe('across-books lists', () => {
  it("keeps the across-books history under the connection's history prefix", () => {
    // store.ts invalidates qk.historyAll after recording a span: it must reach this list.
    expect(qk.myHistory('c').slice(0, 2)).toEqual([...qk.historyAll('c')]);
  });

  it('flattens the pages so far, in order', () => {
    expect(flattenPages(undefined)).toEqual([]);
    expect(
      flattenPages({
        pages: [{ items: [1, 2], next_cursor: 'p2' }, { items: [3] }],
        pageParams: [undefined, 'p2'],
      }),
    ).toEqual([1, 2, 3]);
  });
});

describe('historyQuery', () => {
  it("keeps a limited read under the book's history key", () => {
    expect(historyQuery('srv', null, 2, 'A/Book').queryKey).toEqual(qk.history('srv', 2, 'A/Book'));
    expect(historyQuery('srv', null, 2, 'A/Book', 20).queryKey).toEqual([
      ...qk.history('srv', 2, 'A/Book'),
      20,
    ]);
  });
});

describe('read specs', () => {
  const client = {} as ApiClient;

  it('keeps a book’s chapters fresh for a long while: only a rescan changes them', () => {
    expect(chaptersQuery('c', client, 2, 'A/Book').staleTime).toBeGreaterThanOrEqual(10 * 60_000);
    expect(chaptersQuery('c', null, 2, 'A/Book').queryFn).toBe(skipToken);
  });

  it('reads community metadata on its key, long-lived but for the spoiler-cut variant', () => {
    const plain = bookMetaQuery('c', client, 2, 'A/Book');
    expect(plain.queryKey).toEqual(qk.bookMeta('c', 2, 'A/Book'));
    expect(plain.retry).toBe(false);
    const staleFor = (data: BookMeta | undefined) =>
      (plain.staleTime as (query: { state: { data: BookMeta | undefined } }) => number)({
        state: { data },
      });
    const work = { id: 'w', title: 'W', authors: [], language: 'en' };
    expect(staleFor({ matched: true, work, web_url: 'https://m/work?id=w' })).toBe(META_STALE_MS);
    expect(staleFor({ matched: false })).toBe(META_STALE_MS);
    expect(staleFor(undefined)).toBe(META_STALE_MS);
    // The server's answer for a book with generated content is the same whether the
    // community has no match or its lookup failed (then only briefly): kept briefly.
    expect(staleFor({ matched: false, work: { ...work, id: '', language: '' } })).toBe(
      META_GENERATED_ONLY_STALE_MS,
    );
    const hidden = bookMetaQuery('c', client, 2, 'A/Book', { hideSpoilers: true });
    expect(hidden.queryKey).toEqual(qk.bookMeta('c', 2, 'A/Book', { hideSpoilers: true }));
    expect(hidden.staleTime).toBeUndefined();
    expect(bookMetaQuery('c', null, 2, 'A/Book').queryFn).toBe(skipToken);
    expect(bookMetaQuery('c', client, 2, '').queryFn).toBe(skipToken);
  });

  it('reads one meta work on its key, never without a client or an id', () => {
    expect(metaWorkQuery('c', client, 'w1')).toMatchObject({
      queryKey: qk.metaWork('c', 'w1'),
      staleTime: META_STALE_MS,
      retry: false,
    });
    expect(metaWorkQuery('c', null, 'w1').queryFn).toBe(skipToken);
    expect(metaWorkQuery('c', client, '').queryFn).toBe(skipToken);
  });
});

// The play path and the end of a book await this read and fall back when it fails, so it
// must settle: TanStack holds a fetch while the browser says it is offline, and a retry
// until a hidden tab is focused again.
describe('fetchCapabilities', () => {
  /** A `/server` answer with these flags. */
  const info = (capabilities: Partial<Capabilities>) => ({ capabilities }) as ServerInfo;
  /** A client whose `/server` read is `read`. */
  const serverAt = (read: () => Promise<ServerInfo>) => {
    const serverInfo = jest.fn(read);
    return { client: { serverInfo } as unknown as ApiClient, serverInfo };
  };
  /** `/server` flags read 10 minutes ago, past their 5 minutes of freshness. */
  const cacheStale = (capabilities: Partial<Capabilities>) =>
    queryClient.setQueryData(qk.server('c1'), info(capabilities), {
      updatedAt: Date.now() - 10 * 60_000,
    });
  /** Where a read stands once everything it can do by itself has run (a retry's back-off
   * included): its value, its error, or still `'pending'` (held, waiting on the browser). */
  async function settle<T>(read: Promise<T>) {
    const out: { now: { value: T } | { error: unknown } | 'pending' } = { now: 'pending' };
    read.then(
      (value) => (out.now = { value }),
      (error: unknown) => (out.now = { error }),
    );
    await jest.advanceTimersByTimeAsync(30_000);
    return out.now;
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    queryClient.clear();
    onlineManager.setOnline(true);
    focusManager.setFocused(undefined);
    jest.useRealTimers();
  });

  it('asks while the browser says it is offline, falling back to the known flags', async () => {
    onlineManager.setOnline(false);
    cacheStale({ queue: true });
    const { client, serverInfo } = serverAt(() => Promise.reject(new TypeError('offline')));
    expect(await settle(fetchCapabilities('c1', client))).toEqual({ value: { queue: true } });
    expect(serverInfo).toHaveBeenCalledTimes(1);
  });

  it('gives the fresh flags when the server answers while the browser says offline', async () => {
    onlineManager.setOnline(false);
    cacheStale({ queue: true });
    const { client } = serverAt(async () => info({ queue: true, transcode: true }));
    expect(await settle(fetchCapabilities('c1', client))).toEqual({
      value: { queue: true, transcode: true },
    });
  });

  it('rejects at once in a hidden tab with nothing cached (a retry waits for focus)', async () => {
    focusManager.setFocused(false);
    const err = new TypeError('offline');
    const { client, serverInfo } = serverAt(() => Promise.reject(err));
    expect(await settle(fetchCapabilities('c1', client))).toEqual({ error: err });
    expect(serverInfo).toHaveBeenCalledTimes(1);
  });

  it('does not wait with the read a mounted hook has on hold', async () => {
    onlineManager.setOnline(false);
    cacheStale({ queue: true });
    const { client } = serverAt(async () => info({ queue: true, transcode: true }));
    // A capability hook mounted offline over the stale entry: its refetch waits for the
    // browser to come back online, and joining it would wait too.
    const stop = new QueryObserver(queryClient, serverInfoQuery('c1', client)).subscribe(() => {});
    expect(queryClient.getQueryState(qk.server('c1'))?.fetchStatus).toBe('paused');
    expect(await settle(fetchCapabilities('c1', client))).toEqual({
      value: { queue: true, transcode: true },
    });
    stop();
  });
});

describe('readingPlaceQuery', () => {
  afterEach(() => {
    queryClient.clear();
    onlineManager.setOnline(true);
  });

  it('looks while the browser says it is offline, and fails with nowhere to open', async () => {
    onlineManager.setOnline(false);
    const offline = new TypeError('offline');
    const readingProgress = jest.fn(() => Promise.reject(offline));
    const api = { readingProgress } as unknown as ApiClient;
    const observer = new QueryObserver(queryClient, readingPlaceQuery('c1', api, 1, 'A/Book'));
    const stop = observer.subscribe(() => {});
    await waitForQuery(() => observer.getCurrentResult().isError);
    expect(readingProgress).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().error).toBe(offline);
    stop();
  });
});

/** Polls (on real timers) until `done`, for a query settling through its async steps. */
async function waitForQuery(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(done()).toBe(true);
}

describe('librariesQuery', () => {
  it("reads a server's libraries under its libraries key, and nothing without a client", () => {
    const client = { libraries: jest.fn(async () => []) } as unknown as ApiClient;
    const q = librariesQuery('c', client);
    expect(q.queryKey).toEqual(qk.libraries('c'));
    expect(typeof q.queryFn).toBe('function');
    expect(librariesQuery('c', null).queryFn).toBe(skipToken);
  });

  it('keeps the names it reads for an offline book page (PLAYER-09)', async () => {
    const libraries = [{ id: 4, name: 'Books' }];
    const client = { libraries: jest.fn(async () => libraries) } as unknown as ApiClient;
    await expect(fetchLibraries('c', client)).resolves.toBe(libraries);
    await waitForQuery(() => useLibraryNames.getState().names.c?.['4'] === 'Books');
  });
});
