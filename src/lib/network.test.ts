import { Platform } from 'react-native';
import * as Network from 'expo-network';

import { canAutoDownload, isOnLan, onNetworkChange, watchLanBack } from './network';

// The real module needs a native ExpoNetwork; stub it and drive each branch.
jest.mock('expo-network', () => ({
  __esModule: true,
  NetworkStateType: {
    NONE: 'NONE',
    UNKNOWN: 'UNKNOWN',
    CELLULAR: 'CELLULAR',
    WIFI: 'WIFI',
    ETHERNET: 'ETHERNET',
  },
  getNetworkStateAsync: jest.fn(),
}));

const mockGetState = Network.getNetworkStateAsync as jest.Mock;

describe('canAutoDownload', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Platform.OS = 'ios';
  });

  it("'never' is always false and never probes", async () => {
    await expect(canAutoDownload('never')).resolves.toBe(false);
    expect(mockGetState).not.toHaveBeenCalled();
  });

  it("'always' is always true and never probes", async () => {
    await expect(canAutoDownload('always')).resolves.toBe(true);
    expect(mockGetState).not.toHaveBeenCalled();
  });

  it("'wifi' allows Wi-Fi and Ethernet", async () => {
    mockGetState.mockResolvedValueOnce({ type: Network.NetworkStateType.WIFI });
    await expect(canAutoDownload('wifi')).resolves.toBe(true);
    mockGetState.mockResolvedValueOnce({ type: Network.NetworkStateType.ETHERNET });
    await expect(canAutoDownload('wifi')).resolves.toBe(true);
  });

  it("'wifi' denies cellular", async () => {
    mockGetState.mockResolvedValueOnce({ type: Network.NetworkStateType.CELLULAR });
    await expect(canAutoDownload('wifi')).resolves.toBe(false);
  });

  it("'wifi' denies when there is no connection", async () => {
    mockGetState.mockResolvedValueOnce({ type: Network.NetworkStateType.NONE });
    await expect(canAutoDownload('wifi')).resolves.toBe(false);
  });

  it("'wifi' allows an UNKNOWN or missing type (can't tell; assume unmetered)", async () => {
    mockGetState.mockResolvedValueOnce({ type: Network.NetworkStateType.UNKNOWN });
    await expect(canAutoDownload('wifi')).resolves.toBe(true);
    mockGetState.mockResolvedValueOnce({});
    await expect(canAutoDownload('wifi')).resolves.toBe(true);
  });

  it("'wifi' fails open when the probe throws", async () => {
    mockGetState.mockRejectedValueOnce(new Error('no native module'));
    await expect(canAutoDownload('wifi')).resolves.toBe(true);
  });

  it("'wifi' allows on web without probing", async () => {
    Platform.OS = 'web';
    await expect(canAutoDownload('wifi')).resolves.toBe(true);
    expect(mockGetState).not.toHaveBeenCalled();
  });
});

const wifi = { isConnected: true, type: Network.NetworkStateType.WIFI };
const cellular = { isConnected: true, type: Network.NetworkStateType.CELLULAR };
/** The device on `os` with network events: `report` sends one to the last listener. */
function watched(os: typeof Platform.OS) {
  Platform.OS = os;
  const remove = jest.fn();
  const add = jest.fn((_fn: (s: Network.NetworkState) => void) => ({ remove }));
  (Network as unknown as { addNetworkStateListener: unknown }).addNetworkStateListener = add;
  return { remove, report: (s: Network.NetworkState) => add.mock.calls.at(-1)?.[0](s) };
}

describe('onNetworkChange', () => {
  it('subscribes to the native network events and unsubscribes', () => {
    const { report, remove } = watched('ios');
    mockGetState.mockReturnValueOnce(new Promise(() => {}));
    const listener = jest.fn();
    const off = onNetworkChange(listener);
    // Before the first read answers, whether it changed can't be told: it may have.
    report(wifi);
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    expect(remove).toHaveBeenCalled();
  });

  // fe#721: Android reports the network again about every 3 s.
  it('says nothing of the same network reported again', async () => {
    const { report } = watched('android');
    mockGetState.mockResolvedValueOnce(wifi);
    const listener = jest.fn();
    onNetworkChange(listener);
    await Promise.resolve();
    await Promise.resolve();
    report({ ...wifi });
    report({ ...wifi });
    expect(listener).not.toHaveBeenCalled();
    const none = { isConnected: false, type: Network.NetworkStateType.NONE };
    for (const next of [none, cellular, wifi, { ...wifi, isInternetReachable: true }]) {
      listener.mockClear();
      report(next);
      report({ ...next });
      expect(listener).toHaveBeenCalledTimes(1);
    }
  });

  it('subscribes to nothing on the web', () => {
    Platform.OS = 'web';
    expect(() => onNetworkChange(jest.fn())()).not.toThrow();
  });
});

describe('watchLanBack', () => {
  it('calls back only when Wi-Fi or Ethernet comes back after it was gone', async () => {
    const { report: fire, remove } = watched('android');
    mockGetState.mockResolvedValueOnce(wifi);
    const back = jest.fn();
    const off = watchLanBack(back);
    await Promise.resolve();
    await Promise.resolve();
    fire(wifi);
    expect(back).not.toHaveBeenCalled();
    fire(cellular);
    fire({ isConnected: true, type: Network.NetworkStateType.ETHERNET });
    expect(back).toHaveBeenCalledTimes(1);
    off();
    expect(remove).toHaveBeenCalled();
  });

  it('watches nothing on the web', () => {
    Platform.OS = 'web';
    expect(() => watchLanBack(jest.fn())()).not.toThrow();
  });
});

describe('isOnLan', () => {
  it('is true on Wi-Fi or Ethernet only, and false when it cannot tell', async () => {
    Platform.OS = 'android';
    mockGetState.mockResolvedValueOnce({ isConnected: true, type: Network.NetworkStateType.WIFI });
    expect(await isOnLan()).toBe(true);
    mockGetState.mockResolvedValueOnce({
      isConnected: true,
      type: Network.NetworkStateType.CELLULAR,
    });
    expect(await isOnLan()).toBe(false);
    mockGetState.mockResolvedValueOnce({ isConnected: false, type: Network.NetworkStateType.WIFI });
    expect(await isOnLan()).toBe(false);
    mockGetState.mockRejectedValueOnce(new Error('no module'));
    expect(await isOnLan()).toBe(false);
    Platform.OS = 'web';
    expect(await isOnLan()).toBe(false);
  });
});
