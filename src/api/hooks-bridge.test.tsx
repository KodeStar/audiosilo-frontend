import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import type { BookMeta, ServerInfo } from '@/api/types';
import { notifyQueriesSynchronously } from '@/testing/query-notify';

// The Bridge hooks (Phase 1a): a book's jobs are asked only of a server with `bridge` and
// only when the screen's gate lets them (`enabled`); the first sight of a finished job
// has the book's /meta and item read again, once (how the generated tabs appear); a write
// without the flag sends nothing.
const READING_ROW = {
  library_id: 1,
  path: 'Author/Book',
  cfi: 'epubcfi(/6/42!/4/2/26/1:650)',
  progression: 0.62,
  version: 3,
  device_id: 'reader:41',
  device_name: 'Kobo Clara',
  updated_at: '2026-12-16T10:00:00Z',
  source: 'koreader' as const,
};

function makeClient() {
  return {
    serverInfo: jest.fn<Promise<ServerInfo>, []>(),
    bridgeJobs: jest.fn(),
    queueBridgeJob: jest.fn(),
    bookMeta: jest.fn<Promise<BookMeta>, []>(),
    readalong: jest.fn(async () => ({
      format: 'audiosilo-readalong/v1',
      sections: [],
      dropped: 0,
    })),
    readingProgress: jest.fn(async () => READING_ROW),
    readalongEstimate: jest.fn(async () => ({
      kind: 'readalong.align',
      asr_hours: 1,
      figures: true,
      writable: true,
    })),
  };
}
const mockClients: Record<string, ReturnType<typeof makeClient>> = {};
jest.mock('@/api/provider', () => ({
  useApi: (id?: string) => mockClients[id ?? 'c1'],
  useApis: () => [],
  useCid: (id?: string) => id ?? 'c1',
  useOptionalApi: (id?: string) => mockClients[id ?? 'c1'] ?? null,
}));
jest.mock('@/api/reachability', () => ({ noteFailure: jest.fn() }));
jest.mock('@/playback/progress-sync', () => ({
  bookPlace: jest.fn(async () => null),
  saveProgress: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
}));

/* eslint-disable import/first */
import {
  CapabilityError,
  qk,
  useBookMeta,
  useBridgeJobs,
  useQueueBridgeJob,
  useReadalong,
  useReadalongEstimate,
  useServerInfo,
  useServerReadingProgress,
} from '@/api/hooks';
import { setKeptMetaRefresh } from '@/downloads/kept-offline';
import { bridgeJob, bridgeServer } from '@/testing/bridge-fixtures';
/* eslint-enable import/first */

notifyQueriesSynchronously();

const queryClients: QueryClient[] = [];

async function mount<T>(server: ServerInfo, useHooks: () => T) {
  mockClients.c1 = makeClient();
  mockClients.c1.serverInfo.mockResolvedValue(server);
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { gcTime: Infinity },
    },
  });
  queryClients.push(qc);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { ...(await renderHook(useHooks, { wrapper })), qc };
}

afterEach(() => {
  for (const qc of queryClients.splice(0)) qc.clear();
  jest.clearAllMocks();
});

const META_KEY = qk.bookMeta('c1', 1, 'Author/Book');
const useJobsOf = (opts: { enabled?: boolean } = {}) =>
  useBridgeJobs(1, 'Author/Book', { enabled: opts.enabled ?? true, active: false });

describe('useBridgeJobs', () => {
  it('asks nothing of a server without bridge, or while the screen does not let it', async () => {
    const old = bridgeServer({ bridge: undefined });
    const noFlag = { ...old, capabilities: { ...old.capabilities, bridge: false } };
    const a = await mount(noFlag, () => useJobsOf());
    await waitFor(() => expect(mockClients.c1.serverInfo).toHaveBeenCalled());
    expect(a.result.current.isPending).toBe(true);
    expect(mockClients.c1.bridgeJobs).not.toHaveBeenCalled();

    const b = await mount(bridgeServer(), () => useJobsOf({ enabled: false }));
    await waitFor(() => expect(mockClients.c1.serverInfo).toHaveBeenCalled());
    expect(b.result.current.isPending).toBe(true);
    expect(mockClients.c1.bridgeJobs).not.toHaveBeenCalled();
  });

  it("reads the book's /meta again when a job finished after it was fetched", async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    qc.setQueryData(
      META_KEY,
      { matched: false },
      { updatedAt: Date.parse('2026-10-15T10:00:00Z') },
    );
    mockClients.c1.bridgeJobs.mockResolvedValue([
      bridgeJob({ state: 'done', finished_at: '2026-10-15T10:05:00Z' }),
    ]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(META_KEY)?.isInvalidated).toBe(true);
  });

  // A device clock ahead of the server's makes an answer fetched just before the finish
  // look newer than it: the first sight of a finished job reads it again whatever the
  // clocks say.
  it('reads /meta again on the first sight of a finished job, whatever the clocks say', async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    qc.setQueryData(
      META_KEY,
      { matched: false },
      { updatedAt: Date.parse('2026-10-15T11:00:00Z') },
    );
    mockClients.c1.bridgeJobs.mockResolvedValue([
      bridgeJob({ state: 'done', finished_at: '2026-10-15T10:05:00Z' }),
    ]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(META_KEY)?.isInvalidated).toBe(true);
  });

  // The book page keys its item by the route's path, which can be a disc folder or a file
  // of the book (the server answers it with the book): that item's `generated` flag is
  // what asks /meta for a book with no ASIN or ISBN, so it is read again too.
  it("reads the book's item again under a part path, and no other book's", async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    const PART_KEY = qk.item('c1', 1, 'Author/Book/Disc 1');
    const OTHER_KEY = qk.item('c1', 1, 'Author/Other');
    qc.setQueryData(PART_KEY, { rel_path: 'Author/Book' });
    qc.setQueryData(OTHER_KEY, { rel_path: 'Author/Other' });
    mockClients.c1.bridgeJobs.mockResolvedValue([
      bridgeJob({ state: 'done', finished_at: '2026-10-15T10:05:00Z' }),
    ]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(PART_KEY)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(OTHER_KEY)?.isInvalidated).toBe(false);
  });

  // Bridge Phase 1d: a finished run on a chapterless book wrote the chapters it found in the
  // narration, so the book's chapters answer (under its path, or a part path the server
  // answered with the book) is read again, and no other book's.
  it("reads the book's chapters again under its path and a part path, and no other book's", async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    const OWN_KEY = qk.chapters('c1', 1, 'Author/Book');
    const PART_KEY = qk.chapters('c1', 1, 'Author/Book/Disc 1');
    const OTHER_KEY = qk.chapters('c1', 1, 'Author/Other');
    qc.setQueryData(OWN_KEY, { path: 'Author/Book', chapters: [] });
    qc.setQueryData(PART_KEY, { path: 'Author/Book', chapters: [] });
    qc.setQueryData(OTHER_KEY, { path: 'Author/Other', chapters: [] });
    mockClients.c1.bridgeJobs.mockResolvedValue([
      bridgeJob({ state: 'done', finished_at: '2026-10-15T10:05:00Z' }),
    ]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(OWN_KEY)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(PART_KEY)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(OTHER_KEY)?.isInvalidated).toBe(false);
  });

  // The console's chapter detection (Bridge Phase 1d) writes the book's chapters too.
  it("reads the book's chapters and item again once a chapters.detect job is done", async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    const CHAPTERS_KEY = qk.chapters('c1', 1, 'Author/Book');
    const ITEM_KEY = qk.item('c1', 1, 'Author/Book');
    qc.setQueryData(CHAPTERS_KEY, { path: 'Author/Book', chapters: [] });
    qc.setQueryData(ITEM_KEY, { rel_path: 'Author/Book' });
    mockClients.c1.bridgeJobs.mockResolvedValue([
      bridgeJob({ kind: 'chapters.detect', state: 'done', finished_at: '2026-10-15T10:05:00Z' }),
    ]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(CHAPTERS_KEY)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(ITEM_KEY)?.isInvalidated).toBe(true);
  });

  // Bridge Phase 1d: a generate run saves the chapters it found long before its end, so a
  // book still without chapters of its own has them read again mid-run, once per step.
  it("reads a chapterless book's chapters again mid-run, once per step past detection", async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    const OWN_KEY = qk.chapters('c1', 1, 'Author/Book');
    const empty = { path: 'Author/Book', chapters: [] };
    qc.setQueryData(OWN_KEY, empty);
    const running = (progress: { step?: string; stage?: string }) => [
      bridgeJob({ state: 'running', progress }),
    ];
    // Still detecting: nothing can have been saved yet.
    mockClients.c1.bridgeJobs.mockResolvedValue(
      running({ step: 'chapter_detecting', stage: 'chapter_detecting' }),
    );
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(OWN_KEY)?.isInvalidated).toBe(false);

    // Past it: read again.
    mockClients.c1.bridgeJobs.mockResolvedValue(
      running({ step: 'sanitizing', stage: 'sanitizing' }),
    );
    await result.current.refetch();
    await waitFor(() => expect(qc.getQueryState(OWN_KEY)?.isInvalidated).toBe(true));

    // The same step again: not again.
    qc.setQueryData(OWN_KEY, empty);
    await result.current.refetch();
    expect(qc.getQueryState(OWN_KEY)?.isInvalidated).toBe(false);

    // The early save's own step (a read just before it is followed by one after).
    mockClients.c1.bridgeJobs.mockResolvedValue(
      running({ step: 'rescanning', stage: 'sanitizing' }),
    );
    await result.current.refetch();
    await waitFor(() => expect(qc.getQueryState(OWN_KEY)?.isInvalidated).toBe(true));
  });

  it('leaves a book with chapters of its own, or found ones, alone mid-run', async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    const OWN_KEY = qk.chapters('c1', 1, 'Author/Book');
    const PART_KEY = qk.chapters('c1', 1, 'Author/Book/Disc 1');
    const chapter = { title: 'One', file_index: 0, file_path: 'a.m4b', start: 0, end: 60 };
    qc.setQueryData(OWN_KEY, {
      path: 'Author/Book',
      chapters: [
        { ...chapter, book_offset: 0 },
        { ...chapter, title: 'Two', book_offset: 60 },
      ],
    });
    qc.setQueryData(PART_KEY, { path: 'Author/Book', chapters: [], chapters_source: 'generated' });
    mockClients.c1.bridgeJobs.mockResolvedValue([
      bridgeJob({ state: 'running', progress: { step: 'qa_sweep', stage: 'qa_sweep' } }),
    ]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(OWN_KEY)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(PART_KEY)?.isInvalidated).toBe(false);
  });

  it('reads /meta again when it sees the job turn done, whatever the clocks say', async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    // The device clock runs ahead: the answer looks newer than the finish.
    qc.setQueryData(
      META_KEY,
      { matched: false },
      { updatedAt: Date.parse('2030-01-01T00:00:00Z') },
    );
    mockClients.c1.bridgeJobs.mockResolvedValueOnce([bridgeJob({ state: 'running' })]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(META_KEY)?.isInvalidated).toBe(false);
    mockClients.c1.bridgeJobs.mockResolvedValueOnce([
      bridgeJob({ state: 'done', finished_at: '2026-10-15T10:05:00Z' }),
    ]);
    await act(async () => {
      await result.current.refetch();
    });
    expect(qc.getQueryState(META_KEY)?.isInvalidated).toBe(true);
  });
});

describe('useBridgeJobs after a finish', () => {
  const PREVIOUS_KEY = qk.bookMeta('c1', 1, 'Author/Book', { includePrevious: true });
  const ITEM_KEY = qk.item('c1', 1, 'Author/Book');
  const finished = () => [bridgeJob({ state: 'done', finished_at: '2026-10-15T10:05:00Z' })];

  it("reads every /meta variant and the book's item again when it sees the job turn done", async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    const later = { updatedAt: Date.parse('2030-01-01T00:00:00Z') };
    qc.setQueryData(PREVIOUS_KEY, { matched: false }, later);
    qc.setQueryData(ITEM_KEY, { rel_path: 'Author/Book' }, later);
    mockClients.c1.bridgeJobs.mockResolvedValueOnce([bridgeJob({ state: 'running' })]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    mockClients.c1.bridgeJobs.mockResolvedValueOnce(finished());
    await act(async () => {
      await result.current.refetch();
    });
    expect(qc.getQueryState(PREVIOUS_KEY)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(ITEM_KEY)?.isInvalidated).toBe(true);
  });

  // The status goes with the answer that has the job done: the book's /meta must be in by
  // then, or the page would offer Generate again for a moment (nothing to show yet).
  it("lands the finished answer only once the book's /meta was read again", async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    mockClients.c1.bookMeta.mockResolvedValueOnce({ matched: false });
    mockClients.c1.bridgeJobs.mockResolvedValueOnce([bridgeJob({ state: 'running' })]);
    const { result } = await renderHook(
      () => ({ meta: useBookMeta(1, 'Author/Book', true), jobs: useJobsOf() }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(result.current.meta.isSuccess).toBe(true));
    await waitFor(() => expect(result.current.jobs.isSuccess).toBe(true));
    const generated: BookMeta = {
      matched: false,
      work: {
        id: '',
        title: 'Book',
        authors: [],
        language: '',
        recaps: [{ through: { chapter: 1 }, text: 'So far.' }],
        generated: { recaps: true },
      },
    };
    let answer: (meta: BookMeta) => void = () => {};
    mockClients.c1.bookMeta.mockImplementationOnce(
      () => new Promise<BookMeta>((resolve) => (answer = resolve)),
    );
    mockClients.c1.bridgeJobs.mockResolvedValueOnce(finished());
    let refetch: Promise<unknown> = Promise.resolve();
    await act(async () => {
      refetch = result.current.jobs.refetch();
    });
    expect(mockClients.c1.bookMeta).toHaveBeenCalledTimes(2);
    // /meta is still being read: the jobs keep their running answer meanwhile.
    expect(result.current.jobs.data?.[0]?.state).toBe('running');
    await act(async () => {
      answer(generated);
      await refetch;
    });
    expect(result.current.meta.data).toEqual(generated);
    expect(result.current.jobs.data?.[0]?.state).toBe('done');
  });

  // fe#158: a downloaded book's kept copy follows the job, not the next week's launch.
  it("has a downloaded book's kept metadata read again, once per finish", async () => {
    const refresh = jest.fn(async () => {});
    setKeptMetaRefresh(refresh);
    const { qc } = await mount(bridgeServer(), () => null);
    mockClients.c1.bridgeJobs.mockResolvedValue(finished());
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await act(async () => {
      await result.current.refetch();
    });
    expect(refresh.mock.calls).toEqual([['c1', 1, 'Author/Book', finished()[0].id]]);
    setKeptMetaRefresh(async () => {});
  });

  // Once per finish: every later read of the jobs still has the job done, and must not
  // read the book's answers again each time.
  it('reads them again once per finish, whatever the clocks say', async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    const early = { updatedAt: Date.parse('2026-10-15T10:00:00Z') };
    qc.setQueryData(META_KEY, { matched: false }, early);
    mockClients.c1.bridgeJobs.mockResolvedValue(finished());
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(META_KEY)?.isInvalidated).toBe(true);
    // The answer read again, still stamped before the finish by the slow clock.
    qc.setQueryData(META_KEY, { matched: false }, early);
    expect(qc.getQueryState(META_KEY)?.isInvalidated).toBe(false);
    await act(async () => {
      await result.current.refetch();
    });
    expect(qc.getQueryState(META_KEY)?.isInvalidated).toBe(false);
  });
});

describe('useQueueBridgeJob', () => {
  it('sends nothing to a server without bridge', async () => {
    const old = bridgeServer({ bridge: undefined });
    const { result, qc } = await mount(
      { ...old, capabilities: { ...old.capabilities, bridge: false } },
      () => useQueueBridgeJob(),
    );
    await waitFor(() => expect(qc.getQueryData(qk.server('c1'))).toBeDefined());
    await act(async () => {
      await expect(
        result.current.mutateAsync({ kind: 'sidecars.generate', library_id: 1, path: 'x' }),
      ).rejects.toBeInstanceOf(CapabilityError);
    });
    expect(mockClients.c1.queueBridgeJob).not.toHaveBeenCalled();
  });

  it("puts the queued job at the head of its book's list", async () => {
    const { result, qc } = await mount(bridgeServer(), () => useQueueBridgeJob());
    const listKey = qk.bridgeJobs('c1', 1, 'Author/Book');
    const old = bridgeJob({ id: 1, state: 'failed' });
    qc.setQueryData(listKey, [old]);
    const queued = bridgeJob({ id: 2, state: 'queued' });
    mockClients.c1.queueBridgeJob.mockResolvedValue(queued);
    await waitFor(() => expect(qc.getQueryData(qk.server('c1'))).toBeDefined());
    await act(async () => {
      await result.current.mutateAsync({
        kind: 'sidecars.generate',
        library_id: 1,
        path: 'Author/Book',
      });
    });
    expect(qc.getQueryData(listKey)).toEqual([queued, old]);
  });
});

// Read-along (Bridge Phase 3c): the map is asked only of a server with `readalong`, only
// while the surface's gate lets it, once per map (its `generated_at`); a finished
// readalong.align job has the book's item read again, which names the map made.
describe('useReadalong', () => {
  const withReadalong = (on: boolean) => {
    const server = bridgeServer();
    return { ...server, capabilities: { ...server.capabilities, readalong: on } };
  };
  const MAP = { format: 'audiosilo-readalong/v1', sections: [], dropped: 0 };

  it('asks nothing of a server without readalong, or while the gate is shut', async () => {
    const a = await mount(withReadalong(false), () =>
      useReadalong(1, 'Author/Book', { enabled: true, generatedAt: 'g1' }),
    );
    await waitFor(() => expect(mockClients.c1.serverInfo).toHaveBeenCalled());
    expect(a.result.current.isPending).toBe(true);
    expect(mockClients.c1.readalong).not.toHaveBeenCalled();
    const b = await mount(withReadalong(true), () =>
      useReadalong(1, 'Author/Book', { enabled: false, generatedAt: 'g1' }),
    );
    await waitFor(() => expect(mockClients.c1.serverInfo).toHaveBeenCalled());
    expect(b.result.current.isPending).toBe(true);
    expect(mockClients.c1.readalong).not.toHaveBeenCalled();
  });

  it('fetches the map once per generated_at, under its own key', async () => {
    const { result, qc } = await mount(withReadalong(true), () =>
      useReadalong(1, 'Author/Book', { enabled: true, generatedAt: 'g1' }),
    );
    await waitFor(() => expect(result.current.data).toEqual(MAP));
    expect(mockClients.c1.readalong).toHaveBeenCalledWith(1, 'Author/Book', expect.anything());
    expect(qc.getQueryData(qk.readalong('c1', 1, 'Author/Book', 'g1'))).toEqual(MAP);
  });

  it('holds the map no longer than its caller asks (`subscribed`, `gcTime`)', async () => {
    let asking = true;
    const { result, qc, rerender } = await mount(withReadalong(true), () =>
      useReadalong(1, 'Author/Book', {
        enabled: asking,
        generatedAt: 'g1',
        subscribed: asking,
        gcTime: 1000,
      }),
    );
    await waitFor(() => expect(result.current.data).toEqual(MAP));
    const query = qc.getQueryCache().find({ queryKey: qk.readalong('c1', 1, 'Author/Book', 'g1') });
    expect(query?.getObserversCount()).toBe(1);
    expect(query?.gcTime).toBe(1000);
    asking = false;
    await rerender({});
    expect(query?.getObserversCount()).toBe(0);
  });

  it("reads the book's item again once a readalong.align job is done, never a map", async () => {
    const { qc } = await mount(bridgeServer(), () => null);
    const ITEM_KEY = qk.item('c1', 1, 'Author/Book');
    const MAP_KEY = qk.readalong('c1', 1, 'Author/Book', 'g1');
    const OTHER_KEY = qk.readalong('c1', 1, 'Author/Other', 'g1');
    qc.setQueryData(ITEM_KEY, { rel_path: 'Author/Book' });
    qc.setQueryData(MAP_KEY, MAP);
    qc.setQueryData(OTHER_KEY, MAP);
    mockClients.c1.bridgeJobs.mockResolvedValue([
      bridgeJob({ kind: 'readalong.align', state: 'done', finished_at: '2026-10-29T10:05:00Z' }),
    ]);
    const { result } = await renderHook(() => useJobsOf(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(qc.getQueryState(ITEM_KEY)?.isInvalidated).toBe(true);
    // A map is one `generated_at` (a later launch's done job made the one shown): its copy
    // is never fetched again.
    expect(qc.getQueryState(MAP_KEY)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(OTHER_KEY)?.isInvalidated).toBe(false);
  });
});

describe('useReadalongEstimate', () => {
  it('asks the read-along estimate of a server with bridge', async () => {
    const estimate = { kind: 'readalong.align', asr_hours: 1, figures: true, writable: true };
    const { result, qc } = await mount(bridgeServer(), () =>
      useReadalongEstimate(1, 'Author/Book'),
    );
    await waitFor(() => expect(result.current.data).toEqual(estimate));
    // Under the book's bridgeEstimate key: a refused queue reads it again too.
    expect(qk.readalongEstimate('c1', 1, 'Author/Book').slice(0, 4)).toEqual(
      qk.bridgeEstimate('c1', 1, 'Author/Book'),
    );
    expect(qc.getQueryData(qk.readalongEstimate('c1', 1, 'Author/Book'))).toEqual(estimate);
  });

  it("keeps the Text tab's answer across mounts, while the confirmation reads afresh", async () => {
    const useTab = () => useReadalongEstimate(1, 'Author/Book', undefined, { staleTime: 60_000 });
    const first = await mount(bridgeServer(), useTab);
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    await first.unmount();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={first.qc}>{children}</QueryClientProvider>
    );
    const again = await renderHook(useTab, { wrapper });
    expect(again.result.current.isSuccess).toBe(true);
    expect(mockClients.c1.readalongEstimate).toHaveBeenCalledTimes(1);
    const dialog = await renderHook(() => useReadalongEstimate(1, 'Author/Book'), { wrapper });
    await waitFor(() => expect(dialog.result.current.isFetching).toBe(false));
    expect(mockClients.c1.readalongEstimate).toHaveBeenCalledTimes(2);
    await again.unmount();
    await dialog.unmount();
  });

  it('asks nothing while not enabled (the Text tab of a book not made from the narration)', async () => {
    // The server's answer, read beside it, shows the capability is known.
    const { result } = await mount(bridgeServer(), () => ({
      estimate: useReadalongEstimate(1, 'Author/Book', undefined, { enabled: false }),
      server: useServerInfo('c1'),
    }));
    await waitFor(() => expect(result.current.server.isSuccess).toBe(true));
    expect(result.current.estimate.data).toBeUndefined();
    expect(mockClients.c1.readalongEstimate).not.toHaveBeenCalled();
  });
});

// "Listen from where you read" (v2.8.0 B3b): the book page reads the server's own reading row,
// only of a server with `ebooks` and only while its gate lets it, under its own key (never
// where the reader opens, `readingPlace`).
describe('useServerReadingProgress', () => {
  const withEbooks = (on: boolean) => {
    const server = bridgeServer();
    return { ...server, capabilities: { ...server.capabilities, ebooks: on } };
  };

  it('asks nothing of a server without ebooks, or while the gate is shut', async () => {
    await mount(withEbooks(false), () => useServerReadingProgress(1, 'Author/Book', 'c1', true));
    await waitFor(() => expect(mockClients.c1.serverInfo).toHaveBeenCalled());
    expect(mockClients.c1.readingProgress).not.toHaveBeenCalled();
    const b = await mount(withEbooks(true), () =>
      useServerReadingProgress(1, 'Author/Book', 'c1', false),
    );
    await waitFor(() => expect(mockClients.c1.serverInfo).toHaveBeenCalled());
    expect(b.result.current.isPending).toBe(true);
    expect(mockClients.c1.readingProgress).not.toHaveBeenCalled();
  });

  it("reads the server row under its own key, apart from the reader's place", async () => {
    const { result, qc } = await mount(withEbooks(true), () =>
      useServerReadingProgress(1, 'Author/Book', 'c1', true),
    );
    await waitFor(() => expect(result.current.data).toEqual(READING_ROW));
    expect(mockClients.c1.readingProgress).toHaveBeenCalledWith(
      1,
      'Author/Book',
      expect.anything(),
      // The answer's clock, which the row's time is read with.
      expect.any(Function),
    );
    expect(qc.getQueryData(qk.readingProgress('c1', 1, 'Author/Book'))).toEqual(READING_ROW);
    expect(qc.getQueryData(qk.readingPlace('c1', 1, 'Author/Book'))).toBeUndefined();
  });
});
