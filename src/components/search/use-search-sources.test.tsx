import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import { ApiError } from '@/api/client';
import type { BookMeta, Capabilities, Progress } from '@/api/types';
import { notifyQueriesSynchronously } from '@/testing/query-notify';

// Two servers: `a` advertises the Phase 1 flags, `b` is an older server with none. The
// stub clients record what each was asked, so the gates are checked by what was sent.
function makeClient(id: string, caps: Partial<Capabilities>, progress: Partial<Progress>[]) {
  return {
    serverInfo: jest.fn(async () => ({ server_id: id, capabilities: caps })),
    libraries: jest.fn(async () => [{ id: 1, name: 'Books' }]),
    authors: jest.fn(async () => ({
      people: [{ name: 'Jim Butcher', books: 7, duration: 1 }],
      unknown: 0,
    })),
    narrators: jest.fn(async () => ({ people: [], unknown: 0 })),
    seriesList: jest.fn(async () => [
      { name: 'The Dresden Files', author: 'Jim Butcher', books: 4, duration: 1, positions: [] },
    ]),
    allProgress: jest.fn(async () => progress),
    bookMeta: jest.fn(async (_lib: number, path: string): Promise<BookMeta> => ({
      matched: true,
      web_url: '',
      work: {
        id: path,
        title: `Work ${path}`,
        authors: [],
        language: 'en',
        characters: [
          { id: 'early', name: 'Early Bird', reveal: { chapter: 1 } },
          { id: 'mid', name: 'Middle Child', reveal: { chapter: 3 } },
          { id: 'late', name: 'Late Comer', reveal: { chapter: 4 } },
        ],
      },
    })),
    chapters: jest.fn(async (_lib: number, _path: string) => ({
      chapters: [0, 100, 200, 300].map((start, index) => ({
        index,
        title: '',
        file_index: 0,
        file_path: 'b.m4b',
        start,
        end: start + 100,
        book_offset: start,
      })),
      files: [{ rel_path: 'b.m4b', duration: 400 }],
    })),
  };
}

const row = (
  path: string,
  position: number,
  finished: boolean,
  updated_at: string,
): Partial<Progress> => ({ library_id: 1, path, position, duration: 400, finished, updated_at });

const mockA = makeClient('a', { browse_people: true, metadata: true, series_memberships: true }, [
  row('in-progress', 250, false, '2026-10-03T00:00:00Z'),
  row('finished', 400, true, '2026-10-02T00:00:00Z'),
  row('unstarted', 0, false, '2026-10-01T00:00:00Z'),
]);
const mockB = makeClient('b', {}, [row('on-b', 100, false, '2026-10-04T00:00:00Z')]);
jest.mock('@/api/provider', () => ({
  queryClient: new (jest.requireActual('@tanstack/react-query').QueryClient)(),
  useApis: () => [
    { connection: { id: 'a', name: 'Home Library' }, client: mockA },
    { connection: { id: 'b', name: "Maya's Shelf" }, client: mockB },
  ],
  useApiRegistry: () => ({
    clients: new Map([
      ['a', mockA],
      ['b', mockB],
    ]),
  }),
}));
jest.mock('@/api/reachability', () => ({
  noteFailure: jest.fn(),
  useReachability: (sel: (s: object) => unknown) => sel({ online: {} }),
}));
jest.mock('@/playback/progress-sync', () => ({
  bookPlace: jest.fn(async () => null),
  saveProgress: jest.fn(async () => {}),
  getDeviceId: jest.fn(async () => 'dev-1'),
}));
jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  return {
    usePlayer: create(() => ({ nowPlaying: null })),
    selectBookKey: () => null,
    selectBookPosition: () => 0,
  };
});

/* eslint-disable import/first */
import { matchCharacters } from './search-model';
import { useCharacterSources, usePeopleSources } from './use-search-sources';
/* eslint-enable import/first */

async function mount<T>(useHook: () => T) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { ...(await renderHook(useHook, { wrapper })), qc };
}

beforeEach(() => jest.clearAllMocks());

notifyQueriesSynchronously();

describe('usePeopleSources', () => {
  it('lists every library of the servers with browse_people, and never asks one without', async () => {
    const { result, qc } = await mount(() => usePeopleSources(true));
    await waitFor(() => expect(result.current.series).toHaveLength(1));
    expect(result.current.supported).toBe(true);
    expect(result.current.authors[0]).toEqual({
      source: { connectionId: 'a', connectionName: 'Home Library', libraryId: 1 },
      items: [{ name: 'Jim Butcher', books: 7, duration: 1 }],
    });
    for (const head of ['authors', 'narrators', 'seriesList']) {
      const entry = qc.getQueryCache().find({ queryKey: [head, 'a', 1], exact: false });
      expect(entry?.meta?.startup).toBe(true);
    }
    expect(mockB.authors).not.toHaveBeenCalled();
    expect(mockB.seriesList).not.toHaveBeenCalled();
    // A book counts in every series it is in where the server can say so.
    expect(mockA.seriesList).toHaveBeenCalledWith(1, { memberships: true }, expect.anything());
  });

  it('fetches nothing while disabled', async () => {
    const { result } = await mount(() => usePeopleSources(false));
    await waitFor(() => expect(result.current.supported).toBe(true));
    expect(mockA.authors).not.toHaveBeenCalled();
  });
});

describe('useCharacterSources', () => {
  it("gates each started book by the listener's place in it", async () => {
    const { result } = await mount(() => useCharacterSources(true));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    await waitFor(() => expect(result.current.books).toHaveLength(2));
    const [inProgress, finished] = result.current.books;
    // 250 s into four 100 s chapters: chapter 3.
    expect(inProgress).toMatchObject({
      path: 'in-progress',
      listening: { chapter: 3, finished: false },
    });
    expect(finished).toMatchObject({ path: 'finished', listening: { finished: true } });

    // Only the started books on the metadata server were asked; chapters only for the
    // unfinished one.
    expect(mockA.bookMeta.mock.calls.map((c) => c[1])).toEqual(['in-progress', 'finished']);
    expect(mockA.chapters.mock.calls.map((c) => c[1])).toEqual(['in-progress']);
    expect(mockB.bookMeta).not.toHaveBeenCalled();

    // End to end: "Late Comer" (chapter 4) is met only in the finished book.
    const late = matchCharacters([inProgress], 'comer');
    expect(late.hits).toEqual([]);
    expect(late.hidden).toBe(1);
    expect(matchCharacters([inProgress], 'middle').hits).toHaveLength(1);
  });

  it('asks nothing while disabled', async () => {
    const { result } = await mount(() => useCharacterSources(false));
    await waitFor(() => expect(result.current.supported).toBe(true));
    expect(mockA.allProgress).not.toHaveBeenCalled();
    expect(mockA.bookMeta).not.toHaveBeenCalled();
  });

  // Characters generated on the server for a book the community doesn't know come back
  // unmatched with a work (Bridge Phase 1a): found like the community's, with no credit.
  it('finds the characters generated for an unmatched book, crediting no one', async () => {
    const community = mockA.bookMeta.getMockImplementation();
    mockA.bookMeta.mockImplementation(async (_lib: number, path: string) => ({
      matched: false,
      work: {
        id: '',
        title: `Book ${path}`,
        authors: [],
        language: '',
        characters: [{ id: 'ada', name: 'Ada Quill', reveal: { chapter: 1 } }],
        generated: { characters: true },
      },
    }));
    try {
      const { result } = await mount(() => useCharacterSources(true));
      await waitFor(() => expect(result.current.books).toHaveLength(2));
      expect(result.current.books[0]).toMatchObject({
        path: 'in-progress',
        title: 'Book in-progress',
      });
      expect(result.current.books[0].attribution).toBeUndefined();
      expect(mockA.chapters.mock.calls.map((c) => c[1])).toEqual(['in-progress']);
      expect(matchCharacters(result.current.books, 'ada').hits).toEqual([
        expect.objectContaining({ name: 'Ada Quill', bookTitle: 'Book in-progress' }),
      ]);
    } finally {
      mockA.bookMeta.mockImplementation(community);
    }
  });
});

describe('unreadable search capabilities', () => {
  it('carries one refused parent through to Search without retryable group errors', async () => {
    mockB.serverInfo.mockRejectedValueOnce(new ApiError(403, 'proxy', undefined, undefined, true));
    const { result } = await mount(() => ({
      people: usePeopleSources(true),
      characters: useCharacterSources(true),
    }));
    await waitFor(() =>
      expect(result.current.people.refusals).toEqual([{ connectionId: 'b', proxy: true }]),
    );
    await waitFor(() => expect(result.current.people.authors).toHaveLength(1));
    expect(result.current.people.isError).toBe(false);
    expect(result.current.characters.isError).toBe(false);
  });

  it.each([true, false])(
    'retries a failed library read (flags also failed: %s)',
    async (flagsFailed) => {
      if (flagsFailed) mockA.serverInfo.mockRejectedValueOnce(new Error('offline'));
      mockA.libraries.mockRejectedValueOnce(new Error('offline'));
      const { result } = await mount(() => usePeopleSources(true));
      await waitFor(() => expect(result.current.isError).toBe(true));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      await act(async () => result.current.retry());
      await waitFor(() => expect(result.current.authors).toHaveLength(1));
      expect(result.current.isError).toBe(false);
      expect(mockB.libraries).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    'retries failed listening progress (flags also failed: %s)',
    async (flagsFailed) => {
      if (flagsFailed) mockA.serverInfo.mockRejectedValueOnce(new Error('offline'));
      mockA.allProgress.mockRejectedValueOnce(new Error('offline'));
      const { result } = await mount(() => useCharacterSources(true));
      await waitFor(() => expect(result.current.isError).toBe(true));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      await act(async () => result.current.retry());
      await waitFor(() => expect(result.current.books).toHaveLength(2));
      expect(result.current.isError).toBe(false);
      expect(mockB.allProgress).toHaveBeenCalledTimes(1);
    },
  );

  it('settles all failed flags with an error and recovers on Retry', async () => {
    mockA.serverInfo.mockRejectedValueOnce(new Error('offline'));
    mockB.serverInfo.mockRejectedValueOnce(new Error('offline'));
    const { result } = await mount(() => ({
      people: usePeopleSources(true),
      characters: useCharacterSources(true),
    }));
    await waitFor(() => expect(result.current.people.supported).toBe(false));
    await waitFor(() => expect(result.current.characters.isLoading).toBe(false));
    expect(result.current.people.isLoading).toBe(false);
    expect(result.current.people.isError).toBe(true);
    expect(result.current.characters.supported).toBe(false);
    expect(result.current.characters.isError).toBe(true);
    expect(mockA.authors).not.toHaveBeenCalled();
    expect(mockA.bookMeta).not.toHaveBeenCalled();
    await act(async () => result.current.people.retry());
    await waitFor(() => expect(result.current.people.authors).toHaveLength(1));
    await waitFor(() => expect(result.current.characters.books).toHaveLength(2));
    expect(result.current.people.isError).toBe(false);
    expect(result.current.characters.isError).toBe(false);
  });

  it('preserves successful server results beside a failed flag read', async () => {
    mockB.serverInfo.mockRejectedValueOnce(new Error('offline'));
    const { result } = await mount(() => usePeopleSources(true));
    await waitFor(() => expect(result.current.authors).toHaveLength(1));
    expect(result.current.supported).toBe(true);
    expect(result.current.isError).toBe(true);
    expect(result.current.isLoading).toBe(false);
  });
});
