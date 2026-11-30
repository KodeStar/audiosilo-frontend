import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import { AppState, Platform } from 'react-native';
import GoogleCast, { CastState } from 'react-native-google-cast';

import type { CastButtonModel } from './cast-button-model';

jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
let mockModel: CastButtonModel = { show: true, blocked: null, status: 'off', deviceName: null };
jest.mock('./use-cast-button', () => ({ useCastButton: () => mockModel }));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ toast: (o: unknown) => mockToast(o) }));
const mockRequest = jest.fn(async () => {});
const mockReady = jest.fn(async () => true);
jest.mock('./cast-state', () => {
  const { create } = jest.requireActual('zustand');
  return {
    useCast: create(() => ({ supported: true, status: 'off', deviceName: null })),
    requestCastSession: () => mockRequest(),
    ensureCastReady: () => mockReady(),
  };
});

/* eslint-disable import/first */
import { CastButton as NativeCastButton } from './cast-button.native';
import { useCast } from './cast-state';
import { CastButton as WebCastButton } from './cast-button.web';
/* eslint-enable import/first */

beforeEach(async () => {
  await cleanup();
  jest.clearAllMocks();
  mockModel = { show: true, blocked: null, status: 'off', deviceName: null };
  useCast.setState({ supported: true });
});

describe('the web Cast button', () => {
  it('loads the sender when it first shows, and opens the Cast chooser on press', async () => {
    await render(<WebCastButton testID="cast" />);
    expect(mockReady).toHaveBeenCalledTimes(1);
    const button = screen.getByLabelText('Cast');
    await fireEvent.press(button);
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  it('says where it is casting', async () => {
    mockModel = { ...mockModel, status: 'connected', deviceName: 'Living room' };
    await render(<WebCastButton />);
    expect(screen.getByLabelText('Casting to Living room')).toBeTruthy();
  });

  it('explains instead of casting a book it cannot, and loads no sender for it', async () => {
    mockModel = { ...mockModel, blocked: 'local-address' };
    await render(<WebCastButton />);
    expect(mockReady).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByLabelText('Cast, not available for this book'));
    expect(mockRequest).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "This book can't be cast" }),
    );
  });

  it('renders nothing (and loads nothing) where it is not shown', async () => {
    mockModel = { ...mockModel, show: false };
    await render(<WebCastButton testID="cast" />);
    expect(screen.queryByTestId('cast')).toBeNull();
    expect(mockReady).not.toHaveBeenCalled();
    await act(() => useCast.setState({ supported: false }));
    mockModel = { ...mockModel, show: true };
    await render(<WebCastButton testID="cast" />);
    expect(screen.queryByTestId('cast')).toBeNull();
  });
});

describe('the native Cast button', () => {
  it("is the SDK's own button, labelled, in a 44 pt frame", async () => {
    await render(<NativeCastButton testID="cast" compact />);
    const sdk = screen.getByTestId('sdk-cast-button');
    expect(sdk.props.accessibilityLabel).toBe('Cast');
    expect(screen.getByTestId('cast').props.style).toMatchObject({ width: 44, height: 44 });
  });

  it('is our explaining button for a book it cannot cast', async () => {
    mockModel = { ...mockModel, blocked: 'codec' };
    await render(<NativeCastButton />);
    expect(screen.queryByTestId('sdk-cast-button')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Cast, not available for this book'));
    expect(mockToast).toHaveBeenCalled();
  });

  describe('with no Cast device found (the SDK hides its button)', () => {
    const os = Platform.OS;
    let changed: (state: CastState) => void = () => undefined;
    let running = true;
    let listed: { deviceId: string }[] = [];
    let devicesUpdated: (devices: { deviceId: string }[]) => void = () => undefined;
    beforeEach(() => {
      jest.spyOn(GoogleCast, 'getCastState').mockResolvedValue(CastState.NO_DEVICES_AVAILABLE);
      jest.spyOn(GoogleCast, 'onCastStateChanged').mockImplementation((l) => {
        changed = l;
        return { remove() {} };
      });
      const discovery = GoogleCast.getDiscoveryManager();
      jest.spyOn(discovery, 'isRunning').mockImplementation(async () => running);
      jest.spyOn(discovery, 'getDevices').mockImplementation(async () => listed as never);
      jest.spyOn(discovery, 'onDevicesUpdated').mockImplementation((l) => {
        devicesUpdated = l as typeof devicesUpdated;
        return { remove() {} } as never;
      });
    });
    afterEach(() => {
      Platform.OS = os;
      running = true;
      listed = [];
      jest.restoreAllMocks();
    });

    // FE-CAST-4: Play services had the receivers published before the app asked, so the SDK's
    // state never left `noDevicesAvailable` while the media router listed them.
    it('shows on Android while the media router lists Cast devices the state has not caught', async () => {
      Platform.OS = 'android';
      listed = [{ deviceId: 'tv' }, { deviceId: 'speaker' }];
      await render(<NativeCastButton testID="cast" />);
      await act(async () => {});
      expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
      // The devices go: so does the button.
      await act(async () => devicesUpdated([]));
      expect(screen.queryByTestId('cast')).toBeNull();
    });

    it('requests receiver discovery again after a locked Android start', async () => {
      Platform.OS = 'android';
      let unlocked = false;
      let change = (_state: string) => {};
      jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, handler) => {
        change = handler as typeof change;
        return { remove: jest.fn() };
      });
      const discover = jest
        .spyOn(GoogleCast.getDiscoveryManager(), 'startDiscovery')
        .mockImplementation(async () => {
          if (unlocked) listed = [{ deviceId: 'tv' }];
        });
      await render(<NativeCastButton testID="cast" />);
      await act(async () => change('background'));
      expect(screen.queryByTestId('cast')).toBeNull();
      unlocked = true;
      await act(async () => change('active'));
      expect(discover).toHaveBeenCalled();
      expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
    });

    it('comes back on Android when a device is listed later, by event or a read again', async () => {
      Platform.OS = 'android';
      jest.useFakeTimers();
      try {
        await render(<NativeCastButton testID="cast" />);
        await act(async () => {});
        expect(screen.queryByTestId('cast')).toBeNull();
        await act(async () => devicesUpdated([{ deviceId: 'tv' }]));
        expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
        await act(async () => devicesUpdated([]));
        expect(screen.queryByTestId('cast')).toBeNull();
        // A route the router had with no event for it: read again while the button hides.
        listed = [{ deviceId: 'tv' }];
        await act(() => jest.advanceTimersByTimeAsync(2_000));
        expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
      } finally {
        jest.useRealTimers();
      }
    });

    it('hides on Android when a listed device goes with no event, by a read again', async () => {
      Platform.OS = 'android';
      listed = [{ deviceId: 'tv' }];
      jest.useFakeTimers();
      try {
        await render(<NativeCastButton testID="cast" />);
        await act(async () => {});
        expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
        listed = [];
        await act(() => jest.advanceTimersByTimeAsync(2_000));
        expect(screen.queryByTestId('cast')).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it('drops an Android device read that answers after a newer event', async () => {
      Platform.OS = 'android';
      let answer: (list: { deviceId: string }[]) => void = () => undefined;
      jest
        .spyOn(GoogleCast.getDiscoveryManager(), 'getDevices')
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve as never)));
      await render(<NativeCastButton testID="cast" />);
      await act(async () => devicesUpdated([{ deviceId: 'tv' }]));
      expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
      // The read asked before the event (a getter that hung) says none: it is older news.
      await act(async () => answer([]));
      expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
    });

    it('leaves no empty slot, and comes back when a device is found', async () => {
      Platform.OS = 'android';
      await render(<NativeCastButton testID="cast" />);
      await act(async () => {});
      expect(screen.queryByTestId('cast')).toBeNull();
      await act(async () => changed(CastState.NOT_CONNECTED));
      expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
    });

    it('stops reading the Android devices after its window, and reads again on return', async () => {
      Platform.OS = 'android';
      let appChange: (state: string) => void = () => undefined;
      const removed = jest.fn();
      jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, l) => {
        appChange = l as typeof appChange;
        return { remove: () => removed('app') } as never;
      });
      jest.spyOn(GoogleCast, 'onCastStateChanged').mockImplementation(() => ({
        remove: () => removed('state'),
      }));
      jest
        .spyOn(GoogleCast.getDiscoveryManager(), 'onDevicesUpdated')
        .mockImplementation(() => ({ remove: () => removed('devices') }) as never);
      const getDevices = GoogleCast.getDiscoveryManager().getDevices as jest.Mock;
      jest.useFakeTimers();
      try {
        await render(<NativeCastButton testID="cast" />);
        await act(() => jest.advanceTimersByTimeAsync(60_000));
        const reads = getDevices.mock.calls.length;
        expect(reads).toBe(16); // at mount, then 15 more
        await act(() => jest.advanceTimersByTimeAsync(60_000));
        expect(getDevices).toHaveBeenCalledTimes(reads);
        expect(screen.queryByTestId('cast')).toBeNull();
        // Back in the foreground: a fresh window, one at a time however often it returns.
        await act(async () => appChange('background'));
        await act(async () => appChange('active'));
        await act(async () => appChange('background'));
        await act(async () => appChange('active'));
        await act(() => jest.advanceTimersByTimeAsync(60_000));
        expect(getDevices).toHaveBeenCalledTimes(reads + 2 + 15);
        // With the TV now listed.
        listed = [{ deviceId: 'tv' }];
        await act(async () => appChange('background'));
        await act(async () => appChange('active'));
        expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
        // Gone with the button: no read outlives it.
        const before = getDevices.mock.calls.length;
        await screen.unmount();
        await act(() => jest.advanceTimersByTimeAsync(60_000));
        expect(getDevices).toHaveBeenCalledTimes(before);
        expect(removed.mock.calls.map(([what]) => what).sort()).toEqual([
          'app',
          'devices',
          'state',
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('stays on iOS until discovery runs (its first tap starts it), then goes', async () => {
      Platform.OS = 'ios';
      running = false;
      jest.useFakeTimers();
      try {
        await render(<NativeCastButton testID="cast" />);
        await act(async () => {});
        expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
        const manager = GoogleCast.getDiscoveryManager();
        await act(() => jest.advanceTimersByTimeAsync(60_000));
        expect(manager.isRunning).toHaveBeenCalledTimes(1);
        // The SDK's first tap starts discovery with an empty list.
        running = true;
        await act(async () => devicesUpdated([]));
        expect(screen.queryByTestId('cast')).toBeNull();
        await act(async () => changed(CastState.NOT_CONNECTED));
        expect(screen.getByTestId('sdk-cast-button')).toBeTruthy();
      } finally {
        jest.useRealTimers();
      }
    });

    it('still explains a book it cannot cast', async () => {
      Platform.OS = 'android';
      mockModel = { ...mockModel, blocked: 'codec' };
      await render(<NativeCastButton />);
      await act(async () => {});
      expect(screen.getByLabelText('Cast, not available for this book')).toBeTruthy();
    });
  });

  it('is absent on a binary or device that cannot cast', async () => {
    useCast.setState({ supported: false });
    await render(<NativeCastButton testID="cast" />);
    expect(screen.queryByTestId('sdk-cast-button')).toBeNull();
  });
});
