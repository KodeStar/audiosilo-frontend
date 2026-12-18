import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import { notifyQueriesSynchronously } from '@/testing/query-notify';

// `useBookProgress`: with no network the read still runs, so it reaches this device's
// mirror (a downloaded book opened offline knows its place). Held for the online flag, as
// the app holds its queries with no network, it never ran.
const mockGetProgress = jest.fn();
jest.mock('@/api/provider', () => {
  const { QueryClient } = jest.requireActual('@tanstack/react-query');
  return {
    queryClient: new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    }),
    useCid: (cid?: string) => cid ?? 'c1',
    useOptionalApi: () => ({ getProgress: (...a: unknown[]) => mockGetProgress(...a) }),
  };
});
jest.mock('@/api/reachability', () => ({
  noteFailure: jest.fn(),
  useReachability: (sel: (s: { online: Record<string, boolean> }) => unknown) =>
    sel({ online: {} }),
}));
const mockMirrored = jest.fn();
jest.mock('@/playback/progress-sync', () => ({
  positionOn: jest.requireActual('@/playback/progress-sync').positionOn,
  bookPlace: (...a: unknown[]) => mockMirrored(...a),
  saveProgress: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
  readServerPlace: (
    api: { getProgress: (lib: number, path: string, signal?: AbortSignal) => unknown },
    _cid: string,
    lib: number,
    path: string,
    signal?: AbortSignal,
  ) => api.getProgress(lib, path, signal),
}));

/* eslint-disable import/first */
import { qk, useBookProgress } from '@/api/hooks';
import { queryClient } from '@/api/provider';
/* eslint-enable import/first */

notifyQueriesSynchronously();

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

beforeEach(() => {
  queryClient.clear();
  mockGetProgress.mockReset();
  mockMirrored.mockReset();
});
afterEach(() => onlineManager.setOnline(true));

it("offline, reads this device's place rather than waiting for the network", async () => {
  onlineManager.setOnline(false);
  mockGetProgress.mockRejectedValue(new TypeError('Network request failed'));
  mockMirrored.mockResolvedValue({ library_id: 1, path: 'A/Book', position: 120 });
  const { result } = await renderHook(() => useBookProgress(1, 'A/Book', true), { wrapper });
  await waitFor(() => expect(result.current.data).toMatchObject({ position: 120 }));
  expect(mockMirrored).toHaveBeenCalledWith(undefined, 'c1', 1, 'A/Book');
});

// fe#188: a place this device saved in a download's old file order reads, for every caller,
// where Resume plays it on the chapters the cache holds (the server's new order).
describe('the file place, on the cached chapters', () => {
  const place = {
    library_id: 1,
    path: 'B',
    position: 130, // 30 s into B/2 in the old order (B/1 first, 100 s)
    duration: 160,
    finished: false,
    file: { path: 'B/2.mp3', pos: 30 },
  };
  const serverOrder = {
    files: [
      { rel_path: 'B/2.mp3', seq: 0, duration: 60 },
      { rel_path: 'B/1.mp3', seq: 1, duration: 100 },
    ],
  };

  it('reads the place on the chapters the cache holds, and follows them', async () => {
    mockGetProgress.mockResolvedValue(null);
    mockMirrored.mockResolvedValue(place);
    queryClient.setQueryData(qk.chapters('c1', 1, 'B'), serverOrder);
    const { result } = await renderHook(() => useBookProgress(1, 'B', true), { wrapper });
    // B/2 is first now: 30 s into the book.
    await waitFor(() => expect(result.current.data?.position).toBe(30));
    // An answer in the old order again: the place reads there.
    queryClient.setQueryData(qk.chapters('c1', 1, 'B'), {
      files: [...serverOrder.files].reverse().map((f, seq) => ({ ...f, seq })),
    });
    await waitFor(() => expect(result.current.data?.position).toBe(130));
    // The cache keeps the record's own seconds.
    expect(
      queryClient.getQueryData<{ position: number }>(qk.progress('c1', 1, 'B'))?.position,
    ).toBe(130);
  });

  it("keeps the record's own seconds with no chapters cached, and never asks for them", async () => {
    mockGetProgress.mockResolvedValue(null);
    mockMirrored.mockResolvedValue(place);
    const { result } = await renderHook(() => useBookProgress(1, 'B', true), { wrapper });
    await waitFor(() => expect(result.current.data?.position).toBe(130));
    expect(queryClient.getQueryState(qk.chapters('c1', 1, 'B'))?.fetchStatus ?? 'idle').toBe(
      'idle',
    );
  });
});

// fe#644: the book this device holds loaded and paused. Its cached row was written by this
// device's own sync answer a moment ago, so it reads as fresh (the app's 30 s), while another
// device may have saved a newer place since: the book page asks `reread` to read it again.
describe('reread', () => {
  const own = {
    library_id: 1,
    path: 'C',
    position: 60,
    duration: 3000,
    finished: false,
    playback_speed: 1,
    version: 4,
    device_id: 'dev-1',
    updated_at: '2026-12-17T10:00:00Z',
  };
  const ipad = {
    ...own,
    position: 2000,
    version: 5,
    device_id: 'ipad',
    device_name: 'iPad',
    updated_at: '2026-12-17T10:00:04Z',
  };

  beforeEach(() => {
    // The app's default (`provider.tsx`), on this book's entry alone.
    queryClient.setQueryDefaults(qk.progress('c1', 1, 'C'), { staleTime: 30_000 });
    queryClient.setQueryData(qk.progress('c1', 1, 'C'), own);
    mockGetProgress.mockResolvedValue(ipad);
    mockMirrored.mockImplementation(async (server: unknown) => server);
  });
  // `queryClient.clear()` keeps a key's defaults: put the client's back for the tests after.
  afterEach(() => queryClient.setQueryDefaults(qk.progress('c1', 1, 'C'), {}));

  it("reads the server's newer row over a fresh cached one", async () => {
    const { result } = await renderHook(
      () => useBookProgress(1, 'C', true, undefined, { reread: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.data).toMatchObject({ device_id: 'ipad' }));
    expect(mockGetProgress).toHaveBeenCalledTimes(1);
  });

  it('keeps a fresh cached row without it, asking nothing', async () => {
    const { result } = await renderHook(() => useBookProgress(1, 'C', true), { wrapper });
    expect(result.current.data).toMatchObject({ device_id: 'dev-1' });
    await act(async () => {});
    expect(mockGetProgress).not.toHaveBeenCalled();
  });

  it('reads again once the book is in, when the page opened before it', async () => {
    const { result, rerender } = await renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useBookProgress(1, 'C', enabled, undefined, { reread: true }),
      { wrapper, initialProps: { enabled: false } },
    );
    expect(mockGetProgress).not.toHaveBeenCalled();
    await rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toMatchObject({ device_id: 'ipad' }));
  });
});
