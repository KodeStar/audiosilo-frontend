import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import { useSavedProgress } from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { useReachability } from '@/api/reachability';
import { qk } from '@/api/query-keys';
import type { ChaptersResponse } from '@/api/types';
import { notePartChapters } from '@/downloads/kept-offline';
import { percentHeard } from '@/lib/progress-view';
import { notifyQueriesSynchronously } from '@/testing/query-notify';

import { savedTimeline } from './progress-sync';
import { useOnSavedTimelines } from './use-saved-timelines';

notifyQueriesSynchronously();

const row = (path: string, position = 550, duration = 1000) => ({
  library_id: 1,
  path,
  position,
  duration,
  finished: false,
  playback_speed: 1,
  version: 3,
  device_id: 'tablet',
  updated_at: '2026-01-01T00:00:00Z',
  connectionId: 'c1',
  connectionName: 'Home',
});
const chapters = (duration: number, files: ChaptersResponse['files'] = []) =>
  ({
    library_id: 1,
    path: '',
    is_folder: false,
    duration,
    files,
    chapters: [],
  }) as ChaptersResponse;
const setChapters = (path: string, data: ChaptersResponse, cid = 'c1') =>
  act(async () => void queryClient.setQueryData(qk.chapters(cid, 1, path), data));

beforeEach(() => {
  useReachability.setState({ online: {} });
  queryClient.clear();
  queryClient.setQueryDefaults(['chapters'], { gcTime: Infinity });
});

const percents = (rows: readonly { position: number; duration: number; finished: boolean }[]) =>
  rows.map((r) => percentHeard(r.position, r.duration, r.finished));

describe('useOnSavedTimelines', () => {
  it("reads each place on its book's cached chapters, and follows them", async () => {
    await setChapters('A', chapters(1010));
    const rows = [row('A'), row('B')];
    const { result } = await renderHook(() => useOnSavedTimelines(rows));
    expect(percents(result.current)).toEqual([54, 55]);
    // The row nothing is known of is the list's own.
    expect(result.current[1]).toBe(rows[1]);
    const first = result.current[0];
    await setChapters('B', chapters(1020));
    expect(percents(result.current)).toEqual([54, 53]);
    expect(result.current[0]).toBe(first);
  });

  // A book gained a file after it was downloaded: at launch the cache holds the part's chapters.
  it("leaves a place alone on a download's part of its book, until the server answers", async () => {
    const part = chapters(800);
    notePartChapters(part);
    await setChapters('A', part);
    const rows = [row('A', 750)];
    const { result } = await renderHook(() => useOnSavedTimelines(rows));
    expect(percents(result.current)).toEqual([75]);
    // As the Now card counts it.
    expect(savedTimeline(rows[0], part, undefined, false).total).toBe(1000);
    await setChapters('A', chapters(1010));
    expect(percents(result.current)).toEqual([74]);
  });

  // fe#734: after a relaunch offline the lists said 55% beside the book page's and the player's 83%.
  it("counts it on the download's part while its server can't be reached", async () => {
    const part = chapters(660);
    notePartChapters(part);
    await setChapters('A', part);
    await setChapters('A', part, 'c2');
    const rows = [row('A'), { ...row('A'), connectionId: 'c2' }];
    const { result } = await renderHook(() => useOnSavedTimelines(rows));
    const online = (c1: boolean) =>
      act(async () => useReachability.setState({ online: { c1, c2: true } }));
    await online(false);
    expect(percents(result.current)).toEqual([83, 55]);
    expect(savedTimeline(rows[0], part, undefined, true).total).toBe(660);
    await online(true);
    expect(percents(result.current)).toEqual([55, 55]);
  });

  it("another server's chapters, and another query, change nothing", async () => {
    const rows = [row('A')];
    const { result } = await renderHook(() => useOnSavedTimelines(rows));
    const before = result.current;
    await setChapters('A', chapters(2000), 'c2');
    await act(async () => void queryClient.setQueryData(['book', 'c1', 1, 'A'], { duration: 9 }));
    expect(result.current).toBe(before);
  });

  it('keeps the percent when the chapters leave the cache', async () => {
    await setChapters('A', chapters(1010));
    const rows = [row('A')];
    const { result, rerender } = await renderHook(() => useOnSavedTimelines(rows));
    await act(async () => queryClient.removeQueries({ queryKey: ['chapters'] }));
    await setChapters('B', chapters(5));
    await rerender(undefined);
    expect(percents(result.current)).toEqual([54]);
  });

  it('keeps it when the list is read again, and tells no list of chapters read again unchanged', async () => {
    await setChapters('A', chapters(1010));
    let rows = [row('A')];
    let renders = 0;
    const { result, rerender } = await renderHook(() => {
      renders++;
      return useOnSavedTimelines(rows);
    });
    const before = renders;
    await setChapters('A', chapters(1010));
    expect(renders).toBe(before);
    await act(async () => queryClient.removeQueries({ queryKey: ['chapters'] }));
    rows = [row('A', 560)];
    await rerender(undefined);
    expect(percents(result.current)).toEqual([55]);
  });

  it('counts a place saved in its file on the files, and leaves a finished book alone', async () => {
    const files = [
      { rel_path: 'A/2.mp3', duration: 500, seq: 1 },
      { rel_path: 'A/1.mp3', duration: 500, seq: 2 },
    ] as ChaptersResponse['files'];
    await setChapters('A', chapters(1000, files));
    const rows = [
      { ...row('A', 100), file: { path: 'A/1.mp3', pos: 100 } },
      { ...row('A', 1000, 1000), finished: true },
    ];
    const { result } = await renderHook(() => useOnSavedTimelines(rows as never));
    expect(result.current[0].position).toBe(600);
    expect(result.current[1]).toBe(rows[1]);
  });
});

// A cover tile and an "other recordings" row read their own book's place, and said 55% beside
// the lists' 54% (fe#734).
describe('useSavedProgress', () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  it("reads a tile's place on its book's cached chapters, as the lists do", async () => {
    queryClient.setQueryDefaults(['progress'], { gcTime: Infinity });
    queryClient.setQueryData(qk.allProgress('c1'), [row('A'), row('B')]);
    const { result } = await renderHook(
      () => [useSavedProgress(1, 'A', 'c1'), useSavedProgress(1, 'B', 'c1')],
      { wrapper },
    );
    expect(percents(result.current as never)).toEqual([55, 55]);
    const [, other] = result.current;
    await setChapters('A', chapters(1010));
    expect(percents(result.current as never)).toEqual([54, 55]);
    expect(result.current[1]).toBe(other);
  });

  it('is nothing for a book with no saved place', async () => {
    queryClient.setQueryData(qk.allProgress('c1'), [row('A')]);
    const { result } = await renderHook(() => useSavedProgress(1, 'Other', 'c1'), { wrapper });
    expect(result.current).toBeUndefined();
  });
});
