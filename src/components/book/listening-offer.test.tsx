import { act, renderHook, waitFor } from '@testing-library/react-native';

jest.mock('@/playback/store', () =>
  // `require` because a jest.mock factory is hoisted above every import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/player-store-mock').createPlayerStoreMock(),
);
// The network watch the query client starts on import (its first read's timer) is no part of
// this hook: left running, it holds the test worker open.
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  watchDeviceOnline: () => () => undefined,
}));
const mockDeviceId = jest.fn<Promise<string>, []>();
const mockReadMirror = jest.fn<Promise<object | null>, unknown[]>();
jest.mock('@/playback/progress-sync', () => ({
  ...jest.requireActual('@/playback/progress-sync'),
  getDeviceId: () => mockDeviceId(),
  readMirror: (...args: unknown[]) => mockReadMirror(...args),
}));

/* eslint-disable import/first */
import { useReachability } from '@/api/reachability';
import type { Progress } from '@/api/types';
import { useDownloads } from '@/downloads/store';
import { contentKeyOf } from '@/lib/content-key';
import { download } from '@/testing/partial-download';
import { type MockNowPlaying, mockQueue, playerStoreMock } from '@/testing/player-store-mock';

import { useListeningOffer } from './listening-offer';
/* eslint-enable import/first */

// Track W's offer on the book page (Sync v2): undefined while this device's id and mirror are
// still being read for a row that may hold one, so the reading offer (v2.8.0 B3b) waits for
// it; null once known to be none, a failed read included.

const TARGET = { connectionId: 'c1', libraryId: 1, path: 'Author/Book' };
const row = (p: Partial<Progress> = {}): Progress => ({
  library_id: 1,
  path: 'Author/Book',
  position: 2100,
  duration: 3000,
  finished: false,
  playback_speed: 1,
  version: 4,
  device_id: 'watch',
  device_name: 'Watch',
  updated_at: '2026-12-16T10:00:00Z',
  ...p,
});

beforeEach(() => {
  mockDeviceId.mockReset();
  mockReadMirror.mockReset();
  mockReadMirror.mockResolvedValue(null);
});

describe('useListeningOffer', () => {
  it("is undefined while this device's id is read, then another device's place", async () => {
    let resolve!: (id: string) => void;
    mockDeviceId.mockReturnValue(new Promise<string>((r) => (resolve = r)));
    const { result } = await renderHook(() => useListeningOffer(TARGET, row(), 600));
    expect(result.current).toBeUndefined();
    await act(async () => resolve('phone'));
    expect(result.current).toEqual({
      position: 2100,
      deviceName: 'Watch',
      key: 'watch|2026-12-16T10:00:00Z',
    });
  });

  it("is null for this device's own place once read", async () => {
    mockDeviceId.mockResolvedValue('phone');
    const { result } = await renderHook(() =>
      useListeningOffer(TARGET, row({ device_id: 'phone' }), 600),
    );
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('is null, not undefined, when the read fails', async () => {
    mockDeviceId.mockRejectedValue(new Error('storage'));
    const { result } = await renderHook(() => useListeningOffer(TARGET, row(), 600));
    await waitFor(() => expect(result.current).toBeNull());
  });

  // fe#644: the book loaded and paused here. The mirror holds this device's own record (its
  // place, the version it acknowledged); `here` is the engine's place. A newer row of another
  // device is offered; one this device already acknowledged (older, or the same) is not.
  describe('for the book loaded and paused here', () => {
    const mine = {
      position: 600,
      device_id: 'phone',
      updated_at: '2026-12-16T09:59:00Z',
      ack_version: 3,
    };
    beforeEach(() => {
      mockDeviceId.mockResolvedValue('phone');
      mockReadMirror.mockResolvedValue(mine);
    });

    it("offers another device's newer row", async () => {
      const { result } = await renderHook(() => useListeningOffer(TARGET, row(), 600));
      await waitFor(() => expect(result.current).toMatchObject({ position: 2100 }));
    });

    // fe#750: Play from there would land at the download's end on the row's version, and the
    // server would move the other device's place back to it.
    it('offers only a place its partial download holds', async () => {
      playerStoreMock().usePlayer.setState({
        nowPlaying: {
          ...TARGET,
          queue: {
            ...mockQueue({ chapters: [], total: 1500 }),
            partial: { bookDuration: 3000 },
          } as MockNowPlaying['queue'],
        },
      });
      const { result, rerender } = await renderHook(
        ({ position }: { position: number }) => useListeningOffer(TARGET, row({ position }), 600),
        { initialProps: { position: 2100 } },
      );
      await waitFor(() => expect(result.current).toBeNull());
      await rerender({ position: 1200 });
      expect(result.current).toMatchObject({ position: 1200 });
      await act(async () => playerStoreMock().usePlayer.setState({ nowPlaying: null }));
      await rerender({ position: 2100 });
      expect(result.current).toMatchObject({ position: 2100 });
    });

    it("offers only a place its short download holds while the server's away", async () => {
      const short = download(2, { endsBefore: 'B/3.mp3', bookDuration: 760 });
      useDownloads.setState({ entries: { [contentKeyOf(TARGET)]: { ...short, ...TARGET } } });
      useReachability.setState({ online: { c1: false } });
      const { result, rerender } = await renderHook(
        ({ position }: { position: number }) => useListeningOffer(TARGET, row({ position }), 10),
        { initialProps: { position: 500 } },
      );
      await waitFor(() => expect(result.current).toBeNull());
      await rerender({ position: 150 });
      expect(result.current).toMatchObject({ position: 150 });
      await rerender({ position: 500 });
      expect(result.current).toBeNull();
      // Back, a press streams the rest.
      await act(async () => useReachability.setState({ online: {} }));
      expect(result.current).toMatchObject({ position: 500 });
      await act(async () => useDownloads.setState({ entries: {} }));
    });

    it('offers nothing for a row it acknowledged', async () => {
      const { result } = await renderHook(() =>
        useListeningOffer(TARGET, row({ version: 3 }), 600),
      );
      await waitFor(() => expect(result.current).toBeNull());
    });
  });

  it('is null at once for no row, or a row no device wrote, and reads nothing', async () => {
    const none = await renderHook(() => useListeningOffer(TARGET, null, 600));
    expect(none.result.current).toBeNull();
    const nobody = await renderHook(() => useListeningOffer(TARGET, row({ device_id: '' }), 600));
    expect(nobody.result.current).toBeNull();
    expect(mockDeviceId).not.toHaveBeenCalled();
  });
});
