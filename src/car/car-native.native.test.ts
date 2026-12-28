import { Platform } from 'react-native';

import { setConnectionAliases } from '@/lib/connection-id';

import type { CarNative } from './car-native';

// The native module, faked: a binary with the car functions. Its events are captured by name.
type Handler = (event: Record<string, unknown>) => void;
const mockHandlers = new Map<string, Handler>();
const mockModule = {
  reset: jest.fn(async () => {}),
  setCarSnapshot: jest.fn(async () => {}),
  getLoadedBook: jest.fn(async (): Promise<unknown> => null),
  consumePendingBookmarks: jest.fn(async (): Promise<unknown[]> => []),
  addListener: jest.fn((name: string, fn: Handler) => {
    mockHandlers.set(name, fn);
    return { remove: jest.fn() };
  }),
};
jest.mock('../../modules/audiosilo-player', () => ({
  __esModule: true,
  get default() {
    return mockModule;
  },
}));

let carNative: CarNative;
beforeAll(() => {
  // Required here, not imported: the seam reads the module's functions as it loads.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  carNative = (require('./car-native.native') as { carNative: CarNative }).carNative;
});
beforeEach(() => setConnectionAliases({ srv: 'srv.3' }));
afterEach(() => setConnectionAliases({}));

describe('car-native (iOS and Android): old connection ids from the native side', () => {
  it("the service's loaded book (a play spec from an old snapshot) names the new connection", async () => {
    mockModule.getLoadedBook.mockResolvedValueOnce({
      connectionId: 'srv',
      libraryId: 2,
      path: 'D',
      trackIndex: 1,
      position: 3,
      playing: true,
      rate: 1,
    });
    expect(await carNative.getLoadedBook()).toEqual({
      connectionId: 'srv.3',
      libraryId: 2,
      path: 'D',
      trackIndex: 1,
      position: 3,
      playing: true,
      rate: 1,
    });
    mockModule.getLoadedBook.mockResolvedValueOnce(null);
    expect(await carNative.getLoadedBook()).toBeNull();
  });

  it('bookmarks queued while no JS ran name their new connection', async () => {
    mockModule.consumePendingBookmarks.mockResolvedValueOnce([
      { connectionId: 'srv', libraryId: 2, path: 'D', trackIndex: 1, position: 30 },
      { connectionId: 'other.1', libraryId: 2, path: 'E', trackIndex: 0, position: 5 },
    ]);
    expect(await carNative.consumePendingBookmarks()).toEqual([
      { connectionId: 'srv.3', libraryId: 2, path: 'D', trackIndex: 1, position: 30 },
      { connectionId: 'other.1', libraryId: 2, path: 'E', trackIndex: 0, position: 5 },
    ]);
  });

  it("a bookmark press names the engine's book on its new connection", () => {
    const pressed = jest.fn();
    carNative.onBookmark(pressed);
    mockHandlers.get('onRemoteBookmark')!({
      trackIndex: 0,
      position: 9,
      connectionId: 'srv',
      libraryId: 2,
      path: 'D',
    });
    expect(pressed).toHaveBeenCalledWith(
      0,
      9,
      { connectionId: 'srv.3', libraryId: 2, path: 'D' },
      undefined,
    );
  });

  it('a press names its file when the binary does (fe#185), and only a real path counts', async () => {
    const pressed = jest.fn();
    carNative.onBookmark(pressed);
    const press = { trackIndex: 1, position: 9, connectionId: 'srv', libraryId: 2, path: 'D' };
    mockHandlers.get('onRemoteBookmark')!({ ...press, relPath: 'D/2.mp3' });
    mockHandlers.get('onRemoteBookmark')!({ ...press, relPath: '' });
    expect(pressed.mock.calls.map((c) => c[3])).toEqual(['D/2.mp3', undefined]);

    mockModule.consumePendingBookmarks.mockResolvedValueOnce([
      {
        connectionId: 'srv',
        libraryId: 2,
        path: 'D',
        trackIndex: 1,
        position: 30,
        relPath: 'D/2.mp3',
      },
      { connectionId: 'srv', libraryId: 2, path: 'D', trackIndex: 0, position: 5, relPath: 7 },
    ]);
    expect(await carNative.consumePendingBookmarks()).toEqual([
      {
        connectionId: 'srv.3',
        libraryId: 2,
        path: 'D',
        trackIndex: 1,
        position: 30,
        relPath: 'D/2.mp3',
      },
      { connectionId: 'srv.3', libraryId: 2, path: 'D', trackIndex: 0, position: 5 },
    ]);
  });
});

it('finding 9: native ownership refusal resets playback and feature-detects older binaries', async () => {
  await carNative.stopPlayback?.();
  expect(mockModule.reset).toHaveBeenCalled();
  const reset = mockModule.reset;
  Object.assign(mockModule, { reset: undefined });
  try {
    await expect(carNative.stopPlayback?.()).resolves.toBeUndefined();
  } finally {
    mockModule.reset = reset;
  }
});

describe('car-native: a car play native gave up on', () => {
  const os = Platform.OS;
  afterEach(() => Object.defineProperty(Platform, 'OS', { value: os, configurable: true }));

  it('Android hands the cancelled item id on', () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const cancelled = jest.fn();
    carNative.onPlayCancel(cancelled);
    mockHandlers.get('onCarPlayCancel')!({ id: 'book:c1/2/A' });
    mockHandlers.get('onCarPlayCancel')!({ id: 'book:c1/2/B', replaced: true });
    mockHandlers.get('onCarPlayCancel')!({});
    // A binary before fe#350 never says whether another play replaced it: false.
    expect(cancelled.mock.calls).toEqual([
      ['book:c1/2/A', false],
      ['book:c1/2/B', true],
    ]);
  });

  it('iOS never listens: its module declares no such event', () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    mockHandlers.delete('onCarPlayCancel');
    carNative.onPlayCancel(jest.fn());
    expect(mockHandlers.has('onCarPlayCancel')).toBe(false);
  });
});

describe("car-native: the car's tap on the book the service holds, and a wait ended here (fe#723)", () => {
  const os = Platform.OS;
  afterEach(() => Object.defineProperty(Platform, 'OS', { value: os, configurable: true }));

  it('Android tells of the tap; iOS never listens', () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const played = jest.fn();
    carNative.onLoadedPlayed(played);
    mockHandlers.get('onCarPlayLoaded')!({ connectionId: 'c1', libraryId: 2, path: 'A' });
    expect(played).toHaveBeenCalledTimes(1);
    mockHandlers.delete('onCarPlayLoaded');
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    carNative.onLoadedPlayed(played);
    expect(mockHandlers.has('onCarPlayLoaded')).toBe(false);
  });

  it("ends the wait where the binary can, and does nothing where it can't", async () => {
    await expect(carNative.endPlayRequest('book:c1/2/A')).resolves.toBeUndefined();
    const endCarPlay = jest.fn(async () => {});
    Object.assign(mockModule, { endCarPlay });
    try {
      await carNative.endPlayRequest('book:c1/2/A');
      expect(endCarPlay).toHaveBeenCalledWith('book:c1/2/A');
    } finally {
      Object.assign(mockModule, { endCarPlay: undefined });
    }
  });
});
