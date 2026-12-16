import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import type { ApiKey, Capabilities, MyDevice, ServerAddresses, User } from '@/api/types';
import { mocksChanged } from '@/testing/mock-hooks';
import { mountWithPortal } from '@/testing/render-overlay';

// Each server's /server answer, by connection id (undefined: not known yet).
let mockCaps: Record<string, Partial<Capabilities> | undefined>;
let mockDevices: Record<string, MyDevice[]>;
let mockAddresses: Record<string, ServerAddresses | undefined>;
// Each server's version (`/server`): a password change ends the pairing codes since 2.6.0.
let mockVersion = '2.6.0';
// A /server read with no answer kept: held for the network (an offline cold launch),
// failed, or being asked again (pending, its error cleared, as React Query does it).
let mockServerRead: 'held' | 'failed' | 'asking' | null = null;
let mockDeviceOnline = true;
let mockKeys: ApiKey[] = [];
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  useDeviceOnline: () => mockDeviceOnline,
}));
const mockServerError = new Error('Network request failed');
const mockRevoke = jest.fn();
jest.mock('@/api/hooks', () => {
  const { CapabilityError } = jest.requireActual('@/api/hooks');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mockedHook } = require('@/testing/mock-hooks');
  return {
    CapabilityError,
    useServerInfo: mockedHook((cid: string) => {
      const read = mockCaps[cid] ? null : mockServerRead;
      return {
        data: mockCaps[cid] ? { version: mockVersion, capabilities: mockCaps[cid] } : undefined,
        isPaused: read === 'held',
        error: read === 'failed' ? mockServerError : null,
        // Asked again after it failed: the count stays, the error is cleared.
        errorUpdateCount: read === 'failed' || read === 'asking' ? 1 : 0,
      };
    }),
    // The real hook never asks a server without the flag: its query stays pending.
    // While /server is held, it takes that read's state (`useCapabilityQuery`).
    useMyDevices: mockedHook((cid: string) => {
      if (mockCaps[cid]?.my_devices)
        return { data: mockDevices[cid], isPending: false, isError: false, isSuccess: true };
      const read = mockCaps[cid] ? null : mockServerRead;
      return {
        data: undefined,
        isPending: read !== 'failed',
        isPaused: read === 'held',
        error: read === 'failed' ? mockServerError : null,
        isError: read === 'failed',
        isSuccess: false,
      };
    }),
    useRevokeMyDevice: () => ({ mutateAsync: mockRevoke, isPending: false }),
    useReadMyDevicesAgain: () => async () => undefined,
    // Gated like the real hook: nothing without the flag.
    useServerAddresses: mockedHook((cid: string) => ({
      data: mockCaps[cid]?.addresses ? mockAddresses[cid] : undefined,
    })),
    useApiKeys: mockedHook((enabled: boolean, cid: string) => ({
      data: enabled && mockCaps[cid]?.api_keys ? mockKeys : undefined,
      isPending: !mockCaps[cid]?.api_keys,
      isPaused: mockServerRead === 'held',
      error: mockServerRead === 'failed' ? mockServerError : null,
    })),
    useCreateApiKey: () => ({ mutateAsync: jest.fn(), isPending: false }),
    useRevokeApiKey: () => ({ mutate: jest.fn() }),
    useCapability: mockedHook(
      (flag: keyof Capabilities, cid: string) => mockCaps[cid]?.[flag] as boolean | undefined,
    ),
    // The E-readers card (kosync): its own suite drives the real hooks.
    useReaderTokens: mockedHook((enabled: boolean, cid: string) => ({
      data:
        enabled && mockCaps[cid]?.kosync
          ? { username: 'chris', kosync_path: '/kosync', opds_path: '/opds', readers: [] }
          : undefined,
      isPending: !mockCaps[cid]?.kosync,
      isPaused: false,
      error: null,
    })),
    useCreateReaderToken: () => ({ mutateAsync: jest.fn(), isPending: false }),
    useRevokeReaderToken: () => ({ mutate: jest.fn(), isPending: false }),
  };
});

const mockLogout = jest.fn(async () => {});
const mockMe = jest.fn();
const mockPair = jest.fn();
const mockSetPassword = jest.fn(async () => {});
jest.mock('@/api/provider', () => ({
  useOptionalApi: () => ({
    logout: mockLogout,
    me: mockMe,
    pair: mockPair,
    setPassword: mockSetPassword,
  }),
}));
jest.mock('@/components/ui/toast', () => ({ toast: jest.fn() }));

type Conn = {
  id: string;
  name: string;
  serverUrl: string;
  user: User;
  addresses?: ServerAddresses;
};
let mockSession: {
  connections: Conn[];
  defaultConnectionId: string | null;
  setConnectionUser: jest.Mock;
  removeConnection: jest.Mock;
  proxySets: Record<string, unknown>;
};
jest.mock('@/stores/session', () => ({
  useSession: (selector: (s: unknown) => unknown) => selector(mockSession),
  onConnectionRemoved: () => () => {},
}));

jest.mock('@/playback/store', () => ({ teardownBeforeTokenRevoke: jest.fn(async () => {}) }));
jest.mock('@/downloads/store', () => ({
  useDownloads: (selector: (s: unknown) => unknown) => selector({ entries: {} }),
  downloadedCountFor: () => 0,
}));

/* eslint-disable import/first */
import { Platform } from 'react-native';

import { setAddressPick, useAddressRoute } from '@/api/address-route';
import { teardownBeforeTokenRevoke } from '@/playback/store';
import { resetProfilesForTests, useProfiles } from '@/stores/profiles';

import { AccountSection } from './account-section';
import { IdentityCard } from './identity-card';
/* eslint-enable import/first */

const user = (over: Partial<User> = {}): User => ({
  id: 1,
  username: 'chris',
  role: 'admin',
  disabled: false,
  has_password: true,
  has_recovery: false,
  ...over,
});

const session = (id: number, current = false): MyDevice => ({
  id,
  kind: 'session',
  name: current ? 'This phone' : `Device ${id}`,
  client: null,
  created_at: '2026-10-01T10:00:00Z',
  last_seen: null,
  last_ip: '',
  current,
});

const FULL: Partial<Capabilities> = { my_devices: true, api_keys: true, kosync: true };

const os = Platform.OS;
afterAll(() => {
  Platform.OS = os;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockVersion = '2.6.0';
  mockServerRead = null;
  mockDeviceOnline = true;
  mockKeys = [];
  Platform.OS = 'ios';
  useAddressRoute.setState({ picks: {} });
  mockAddresses = {};
  mockCaps = { c1: FULL, c2: { my_devices: false, api_keys: false } };
  mockDevices = {
    c1: [
      session(1, true),
      session(2),
      { ...session(3), kind: 'api', name: 'Dashboard' } satisfies MyDevice,
    ],
  };
  mockSession = {
    connections: [
      { id: 'c1', name: 'Hearthside', serverUrl: 'https://books.example', user: user() },
      {
        id: 'c2',
        name: "Maya's",
        serverUrl: 'http://maya.local:8080',
        user: user({ username: 'chris2', role: 'user' }),
      },
    ],
    defaultConnectionId: 'c1',
    setConnectionUser: jest.fn(async () => {}),
    removeConnection: jest.fn(async () => {}),
    proxySets: {},
  };
});

describe('AccountSection: at home and away', () => {
  it('distinguishes same-name server options and keeps their connection ids for switching', async () => {
    mockSession.connections[1].name = 'Hearthside';
    await mountWithPortal(<AccountSection />);
    expect(screen.getByRole('radio', { name: 'Hearthside (books.example)' })).toBeTruthy();
    await fireEvent.press(screen.getByRole('radio', { name: 'Hearthside (maya.local:8080)' }));
    expect(screen.getByText('chris2')).toBeTruthy();
    expect(mockSession.connections.map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  const HOME = 'http://192.168.1.20:8080';
  const AWAY = 'https://books.example';
  const withAddresses = (addresses?: ServerAddresses) => {
    mockCaps.c1 = { ...FULL, addresses: true };
    mockSession.connections[0].serverUrl = AWAY;
    mockSession.connections[0].addresses = addresses;
  };

  it('shows both addresses and the one this device uses now (native)', async () => {
    withAddresses({ home: HOME, away: AWAY });
    setAddressPick('c1', HOME);
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByText('At home and away')).toBeTruthy();
    expect(screen.getByLabelText(`Home address: ${HOME}, In use`)).toBeTruthy();
    expect(screen.getByLabelText(`Away address: ${AWAY}`)).toBeTruthy();
    expect(
      screen.getByText('Using your home address. The app switches between them by itself.'),
    ).toBeTruthy();
  });

  it('adds what the server says now to what the device kept', async () => {
    withAddresses({ home: HOME });
    // Read through the away address: the answer can't know home.
    mockAddresses.c1 = { away: AWAY };
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByLabelText(`Home address: ${HOME}`)).toBeTruthy();
    expect(screen.getByLabelText(`Away address: ${AWAY}, In use`)).toBeTruthy();
    expect(screen.getByText(/^Using your away address/)).toBeTruthy();
  });

  it('shows the addresses without an "in use" line on the web (it never switches)', async () => {
    Platform.OS = 'web';
    withAddresses({ home: HOME, away: AWAY });
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByTestId('addresses-card')).toBeTruthy();
    expect(screen.getByLabelText(`Away address: ${AWAY}`)).toBeTruthy();
    expect(screen.queryByTestId('address-in-use')).toBeNull();
    expect(screen.queryByText('In use')).toBeNull();
  });

  it('shows the kept addresses offline when the last server answer advertises them', async () => {
    mockDeviceOnline = false;
    mockSession.connections[0].addresses = { home: HOME, away: AWAY };
    mockCaps.c1 = { addresses: true };
    mockServerRead = 'held';
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByTestId('addresses-card')).toBeTruthy();
    expect(screen.getByLabelText(`Home address: ${HOME}`)).toBeTruthy();
  });

  it.each(['held', 'failed'] as const)(
    'hides saved addresses offline while /server is %s with no known flag',
    async (read) => {
      mockDeviceOnline = false;
      mockSession.connections[0].addresses = { home: HOME, away: AWAY };
      mockCaps.c1 = undefined;
      mockServerRead = read;
      await mountWithPortal(<AccountSection connectionId="c1" />);
      expect(screen.queryByTestId('addresses-card')).toBeNull();
    },
  );

  it('shows the saved addresses when the device has a network but the server cannot be reached', async () => {
    mockSession.connections[0].addresses = { home: HOME, away: AWAY };
    mockCaps.c1 = undefined;
    mockServerRead = 'failed';
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByTestId('addresses-card')).toBeTruthy();
  });

  it('is hidden without the capability, or with nothing known', async () => {
    mockSession.connections[0].addresses = { home: HOME, away: AWAY };
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.queryByTestId('addresses-card')).toBeNull();
    withAddresses(undefined);
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.queryByTestId('addresses-card')).toBeNull();
  });
});

describe('AccountSection', () => {
  it('shows every block on a server that has them all', async () => {
    await mountWithPortal(<AccountSection connectionId="c1" />);
    // Sessions only: the API key is listed in its own section.
    expect(
      screen.getByText('@chris · Administrator on Hearthside · signed in on 2 devices'),
    ).toBeTruthy();
    expect(screen.getByText('Password')).toBeTruthy();
    expect(screen.getByText('Pair another device')).toBeTruthy();
    expect(screen.getByText('Signed-in devices')).toBeTruthy();
    expect(screen.getByText('Personal API keys')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create API key' })).toBeTruthy();
    expect(screen.getByTestId('ereaders-card')).toBeTruthy();
    expect(screen.getByText('Sign out of Hearthside')).toBeTruthy();
    expect(screen.getByText('AudioSilo v2.6.0')).toBeTruthy();
  });

  it('degrades quietly on an older server', async () => {
    await mountWithPortal(<AccountSection connectionId="c2" />);
    expect(screen.getByText("@chris2 · User on Maya's")).toBeTruthy();
    expect(screen.queryByText('Signed-in devices')).toBeNull();
    expect(screen.getByText("Not available on Maya's")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create API key' })).toBeNull();
    expect(screen.queryByTestId('ereaders-card')).toBeNull();
    // Pairing and signing out work everywhere.
    expect(screen.getByText('Pair another device')).toBeTruthy();
    expect(screen.getByText("Sign out of Maya's")).toBeTruthy();
  });

  it('shows neither the devices nor an API keys notice while the server is unknown', async () => {
    mockCaps.c1 = undefined;
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByText('@chris · Administrator on Hearthside')).toBeTruthy();
    expect(screen.queryByText('Signed-in devices')).toBeNull();
    expect(screen.queryByText('Personal API keys')).toBeNull();
  });

  it.each([
    ['Create API key', 'Create an API key'],
    ['Revoke Dashboard', 'Revoke Dashboard?'],
  ])('dismisses %s when /server loses its confirmed capability', async (button, title) => {
    mockKeys = [{ id: 1, label: 'Dashboard', created_at: '2026-11-01', last_seen: null }];
    await mountWithPortal(<AccountSection connectionId="c1" />);
    await fireEvent.press(screen.getByRole('button', { name: button }));
    expect(screen.getByText(title)).toBeTruthy();
    mockCaps.c1 = undefined;
    mockServerRead = 'held';
    await mocksChanged();
    expect(screen.queryByText(title)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create API key' })).toBeNull();
  });

  // fe#271: an offline cold launch with no /server answer kept hid the whole section.
  it('shows devices and API keys as offline while /server waits for the network', async () => {
    mockCaps.c1 = undefined;
    mockServerRead = 'held';
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByText('Signed-in devices')).toBeTruthy();
    expect(screen.getByText('Personal API keys')).toBeTruthy();
    expect(screen.getAllByText("You're offline")).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Create API key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  // fe#271: /server failed with a network and nothing kept: the section says so, with Retry.
  it('shows the devices section when /server failed', async () => {
    mockCaps.c1 = undefined;
    mockServerRead = 'failed';
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByText('Signed-in devices')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  // A retry makes the failed read pending again while it waits for its answer.
  it('keeps the devices section while a failed /server is asked again', async () => {
    mockCaps.c1 = undefined;
    mockServerRead = 'failed';
    // The page stays mounted (and keeps its state) while the read changes under it.
    await render(<AccountSection connectionId="c1" />);
    expect(screen.getByText('Signed-in devices')).toBeTruthy();
    mockServerRead = 'asking';
    await mocksChanged();
    expect(screen.getByText('Signed-in devices')).toBeTruthy();
    // It answers: the section follows the flag from then on.
    mockServerRead = null;
    mockCaps.c1 = { my_devices: false };
    await mocksChanged();
    expect(screen.queryByText('Signed-in devices')).toBeNull();
  });

  // The page can also open while another screen's retry is in flight.
  it('shows the devices section while a /server that failed before is asked again', async () => {
    mockCaps.c1 = undefined;
    mockServerRead = 'asking';
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByText('Signed-in devices')).toBeTruthy();
  });

  it('hides the password and API keys from a demo account', async () => {
    mockSession.connections[0].user = user({ is_demo: true, role: 'user' });
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByText('Demo')).toBeTruthy();
    expect(screen.queryByText('Password')).toBeNull();
    expect(screen.queryByText('Personal API keys')).toBeNull();
    expect(screen.queryByText(/Not available/)).toBeNull();
    expect(screen.queryByTestId('proxy-headers-card')).toBeNull();
    // The server refuses a demo account's e-reader tokens.
    expect(screen.queryByTestId('ereaders-card')).toBeNull();
  });

  it('shows a demo account the proxy headers kept for its address (fe#167)', async () => {
    mockSession.connections[0].user = user({ is_demo: true, role: 'user' });
    mockSession.proxySets = {
      'https://books.example': {
        origin: 'https://books.example',
        headers: [{ name: 'X-Proxy', value: 'proxy-secret' }],
      },
    };
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByTestId('proxy-headers-card')).toBeTruthy();
    expect(screen.queryByText('proxy-secret')).toBeNull();
  });

  // fe#295: the set is its address's, shared by everyone on the device: a demo or a kid's
  // account can't remove it for a full account that signs in through it.
  it.each([
    ['a demo', { is_demo: true }],
    ["a kid's", { member_kind: 'kid' as const, has_password: false }],
  ])(
    'hides the proxy headers from %s account while a full account here uses them',
    async (_, limited) => {
      mockSession.connections[0].user = user({ ...limited, role: 'user' });
      mockSession.connections[1].serverUrl = 'https://books.example';
      mockSession.proxySets = {
        'https://books.example': {
          origin: 'https://books.example',
          headers: [{ name: 'X-Proxy', value: 'proxy-secret' }],
        },
      };
      await mountWithPortal(<AccountSection connectionId="c1" />);
      expect(screen.queryByTestId('proxy-headers-card')).toBeNull();
    },
  );

  it("hides API keys and pairing from a kid's account, which can't have either", async () => {
    mockSession.connections[0].user = user({
      role: 'user',
      has_password: false,
      managed_by: { id: 2, username: 'adam' },
      member_kind: 'kid',
    });
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByText('Signed-in devices')).toBeTruthy();
    // The server refuses a kid's pairing code (403 kid_account): the password card says
    // who signs it in instead.
    expect(screen.queryByText('Pair another device')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show a pairing code' })).toBeNull();
    expect(
      screen.getByText("A kid's account has no password. adam signs it in on a new device."),
    ).toBeTruthy();
    expect(screen.queryByText('Personal API keys')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create API key' })).toBeNull();
    expect(screen.queryByText(/Not available/)).toBeNull();
    // A kid's own e-reader tokens reach only its books: it keeps the card.
    expect(screen.getByTestId('ereaders-card')).toBeTruthy();
  });

  it('offers a grown-up member pairing', async () => {
    mockSession.connections[0].user = user({
      role: 'user',
      managed_by: { id: 2, username: 'adam' },
      member_kind: 'grownup',
    });
    await mountWithPortal(<AccountSection connectionId="c1" />);
    expect(screen.getByRole('button', { name: 'Show a pairing code' })).toBeTruthy();
  });

  /** Shows a pairing code, then changes the password with the code on screen. */
  const changePasswordWithCodeUp = async () => {
    mockPair.mockResolvedValue({
      server_name: 'Home',
      base_url: 'https://home.example',
      pairing_token: 'tok',
      uri: 'audiosilo://connect?token=tok',
      web_url: 'https://home.example/web/connect?token=tok',
      qr_png_data_uri: 'data:image/png;base64,AA==',
      links: { web: 'https://home.example/web', admin: 'https://home.example/admin' },
    });
    mockMe.mockResolvedValue(user());
    await mountWithPortal(<AccountSection connectionId="c1" />);
    await fireEvent.press(screen.getByRole('button', { name: 'Show a pairing code' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Show a pairing code' })).toBeNull(),
    );

    await fireEvent.press(screen.getByRole('button', { name: 'Change password' }));
    await fireEvent.changeText(screen.getByLabelText('Current password'), 'oldpassword');
    await fireEvent.changeText(screen.getByLabelText('New password'), 'newpassword');
    await fireEvent.press(screen.getByRole('button', { name: 'Save' }));
  };

  it('puts away a pairing code on screen once the password is changed (it ended the code)', async () => {
    await changePasswordWithCodeUp();
    await waitFor(() => expect(mockSetPassword).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: 'Show a pairing code' })).toBeTruthy();
  });

  // server#285: a server before 2.6.0 ends no pairing code on a change, so it stays up.
  it('keeps a pairing code on screen after a change on a server before 2.6.0', async () => {
    mockVersion = '2.5.1';
    await changePasswordWithCodeUp();
    await waitFor(() => expect(mockMe).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Show a pairing code' })).toBeNull();
  });

  it('switches between signed-in servers when no server is given', async () => {
    await mountWithPortal(<AccountSection />);
    expect(screen.getByRole('radio', { name: 'Hearthside' })).toBeChecked();
    expect(screen.getByText('Sign out of Hearthside')).toBeTruthy();
    await fireEvent.press(screen.getByRole('radio', { name: "Maya's" }));
    expect(screen.getByText("Sign out of Maya's")).toBeTruthy();
    expect(screen.getByText('maya.local:8080')).toBeTruthy();
  });

  it('has no switcher for one server, or when the route names one', async () => {
    const view = await mountWithPortal(<AccountSection connectionId="c2" />);
    expect(screen.queryByRole('radio')).toBeNull();
    mockSession.connections = [mockSession.connections[0]];
    await view.rerender(<AccountSection />);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByText('Sign out of Hearthside')).toBeTruthy();
  });

  it('says so when no server is signed in', async () => {
    mockSession.connections = [];
    mockSession.defaultConnectionId = null;
    await mountWithPortal(<AccountSection />);
    expect(screen.getByText('Sign in to a server to see its account.')).toBeTruthy();
  });

  // This device signs out through useSignOut (teardown first: final position, queued
  // progress), never through the my-devices revoke.
  it('signs this device out through the guarded sign-out, never the device revoke', async () => {
    await mountWithPortal(<AccountSection connectionId="c1" />);
    await fireEvent.press(screen.getByRole('button', { name: 'Sign out of Hearthside' }));
    await waitFor(() => expect(mockSession.removeConnection).toHaveBeenCalledWith('c1'));
    expect(teardownBeforeTokenRevoke).toHaveBeenCalledWith('c1');
    expect(mockLogout).toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  // The last send of the connection's saves can wait up to 30 s for another tab's.
  it('shows the sign-out as working, and takes no second press, while the teardown runs', async () => {
    let finish!: () => void;
    (teardownBeforeTokenRevoke as jest.Mock).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await mountWithPortal(<AccountSection connectionId="c1" />);
    const button = () => screen.getByRole('button', { name: 'Sign out of Hearthside' });
    expect(button()).not.toBeBusy();
    await fireEvent.press(button());
    await waitFor(() => expect(button()).toBeBusy());
    expect(button()).toBeDisabled();
    expect(mockSession.removeConnection).not.toHaveBeenCalled();
    await act(async () => {
      finish();
    });
    await waitFor(() => expect(mockSession.removeConnection).toHaveBeenCalledWith('c1'));
    await waitFor(() => expect(button()).not.toBeBusy());
  });

  it("offers a password-less user the password editor before they're stranded", async () => {
    mockSession.connections[0].user = user({ role: 'user', has_password: false });
    await mountWithPortal(<AccountSection connectionId="c1" />);
    await fireEvent.press(screen.getByRole('button', { name: 'Sign out of Hearthside' }));
    expect(await screen.findByText('Sign out?')).toBeTruthy();
    expect(mockSession.removeConnection).not.toHaveBeenCalled();
    // The warning's own "Set a password" (the card has one too).
    const setButtons = screen.getAllByRole('button', { name: 'Set a password' });
    await fireEvent.press(setButtons[setButtons.length - 1]);
    expect(await screen.findByLabelText('New password')).toBeTruthy();
    expect(mockSession.removeConnection).not.toHaveBeenCalled();
  });
});

describe('AccountSection: signing a household member out', () => {
  const adam = { id: 1, username: 'adam' };
  const signOut = async () => {
    await mountWithPortal(<AccountSection connectionId="c1" />);
    await fireEvent.press(screen.getByRole('button', { name: 'Sign out of Hearthside' }));
    expect(await screen.findByText('Sign out?')).toBeTruthy();
  };

  it('says their owner can sign them in again, never "a new invite"', async () => {
    mockSession.connections[0].user = user({
      role: 'user',
      has_password: false,
      managed_by: adam,
      member_kind: 'grownup',
    });
    await signOut();
    expect(
      screen.getByText('Without a password, adam can sign you in again from their Household page.'),
    ).toBeTruthy();
    expect(screen.queryByText(/new invite/)).toBeNull();
    // A grown-up member can still set one.
    expect(screen.getAllByRole('button', { name: 'Set a password' })).toHaveLength(2);
  });

  it("offers a kid's account no password (it can't have one)", async () => {
    mockSession.connections[0].user = user({
      role: 'user',
      has_password: false,
      managed_by: adam,
      member_kind: 'kid',
    });
    await signOut();
    expect(
      screen.getByText(
        "A kid's account has no password. adam can sign it in again from their Household page.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Set a password' })).toBeNull();
  });

  it('names the owner as this device knows them when their own sign-in is here, not by username', async () => {
    mockSession.connections = [
      { id: 'srv.1', name: 'Hearthside', serverUrl: 'https://books.example', user: user() },
      {
        id: 'c1',
        name: 'Hearthside',
        serverUrl: 'https://books.example',
        user: user({
          id: 12,
          username: 'ellie',
          role: 'user',
          has_password: false,
          managed_by: adam,
          member_kind: 'kid',
        }),
      },
    ];
    // adam (user 1) is signed in to the same server here, as the profile "Dad".
    (mockSession.connections[0] as Conn & { serverId: string }).serverId = 'srv';
    (mockSession.connections[1] as Conn & { serverId: string }).serverId = 'srv';
    useProfiles.setState({
      profiles: [
        { id: 'p1', name: 'Dad', connectionIds: ['srv.1'] },
        { id: 'p2', name: 'Ellie', connectionIds: ['c1'] },
      ],
      activeProfileId: 'p2',
    });
    try {
      await signOut();
      expect(
        screen.getByText(
          "A kid's account has no password. Dad can sign it in again from their Household page.",
        ),
      ).toBeTruthy();
      expect(
        screen.getByText("A kid's account has no password. Dad signs it in on a new device."),
      ).toBeTruthy();
      expect(screen.queryByText(/adam/)).toBeNull();
    } finally {
      resetProfilesForTests();
    }
  });
});

describe('AccountSection: the account read again', () => {
  // The owner flipped the Kids switch after this account signed in here (8b-1): the stored
  // user still says grown-up until /me is read again.
  it('stores what /me says now as the page opens, once', async () => {
    const kid = user({ role: 'user', has_password: false, member_kind: 'kid' });
    mockMe.mockResolvedValue(kid);
    await mountWithPortal(<AccountSection connectionId="c1" />);
    await waitFor(() => expect(mockSession.setConnectionUser).toHaveBeenCalledWith('c1', kid));
    // Re-rendered meanwhile (a new client object each render here): asked once.
    await fireEvent.press(screen.getByRole('button', { name: 'Change password' }));
    expect(mockMe).toHaveBeenCalledTimes(1);
  });

  it('keeps the stored user when /me fails (offline)', async () => {
    mockMe.mockRejectedValue(new Error('offline'));
    await mountWithPortal(<AccountSection connectionId="c1" />);
    await waitFor(() => expect(mockMe).toHaveBeenCalled());
    expect(mockSession.setConnectionUser).not.toHaveBeenCalled();
    expect(screen.getByText('Password')).toBeTruthy();
  });
});

describe('IdentityCard', () => {
  it('gives the device count its own sentence-case line on a narrow card', async () => {
    await mountWithPortal(
      <IdentityCard user={user()} serverName="Hearthside" deviceCount={1} stacked />,
    );
    expect(screen.getByText('@chris · Administrator on Hearthside')).toBeTruthy();
    expect(screen.getByText('Signed in on 1 device')).toBeTruthy();
  });
});
