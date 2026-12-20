import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react-native';
import { Linking, Platform } from 'react-native';

import SignInRoute from '@/app/connect/sign-in';
import { effectiveUrl, useAddressRoute } from '@/api/address-route';
import type { User } from '@/api/types';
import { endConnectFlow, kidsConnectAllowed } from '@/components/profiles/connect-intent';
import { remember } from '@/lib/known-servers';
import { forgetProxySets } from '@/lib/proxy-headers-store';
import { resetProfilesForTests, useProfiles } from '@/stores/profiles';
import { switchLanguage } from '@/i18n';
import { useSession } from '@/stores/session';
import { mountWithPortal } from '@/testing/render-overlay';
import { seedProfile } from '@/testing/seed-profile';

import { ConnectStart } from './connect-start';
import { renderConnect as render } from './connect-testing';
import { dropConnectHandoffs, holdScanReconnect, openScanner, takeScanFor } from './invite-handoff';
import { dropOidcIntent, resumeOidcIntent, takeOidcResumed } from './oidc-intent';
import { OIDC_DONE_MS } from './oidc-sign-in';

const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockDismissTo = jest.fn();
const mockBack = jest.fn();
const mockSetParams = jest.fn();
// `useNavigation().setParams`, the queued one the screen strips `?oidc=1` with as it mounts.
const mockNavSetParams = jest.fn();
let mockCanGoBack = true;
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => {
  const router = {
    push: (h: unknown) => mockPush(h),
    replace: (h: unknown) => mockReplace(h),
    dismissTo: (h: unknown) => mockDismissTo(h),
    back: () => mockBack(),
    canGoBack: () => mockCanGoBack,
    setParams: (p: unknown) => mockSetParams(p),
  };
  const navigation = { setParams: (p: unknown) => mockNavSetParams(p) };
  return { router, useNavigation: () => navigation, useLocalSearchParams: () => mockParams };
});

let mockLayout = 'phone';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));
jest.mock('@/lib/device', () => ({ getDeviceName: () => 'Test device' }));
const mockToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({
  ...jest.requireActual('@/components/ui/toast'),
  toast: (o: unknown) => mockToast(o),
}));
// The player the server serves at /web: its own origin, else (native, Metro dev) none.
let mockServed: string | null = null;
jest.mock('@/lib/base-url', () => {
  const actual = jest.requireActual('@/lib/base-url');
  return {
    ...actual,
    productionWebOrigin: () => mockServed,
    webOrigin: () => mockServed ?? actual.webOrigin(),
  };
});

// Each bare client the flow builds, by base URL.
const mockApi = {
  serverInfo: jest.fn(),
  exchange: jest.fn(),
  redeemCode: jest.fn(),
  demoSession: jest.fn(),
  me: jest.fn(),
  oidcFinish: jest.fn(),
  logout: jest.fn(),
};
const mockBases: string[] = [];
// The proxy headers (fe#167) each bare client was built with.
const mockProxies: unknown[] = [];
jest.mock('@/api/client', () => {
  const actual = jest.requireActual('@/api/client');
  return {
    ...actual,
    ApiClient: function ApiClient(base: string, ...rest: unknown[]) {
      mockBases.push(base);
      mockProxies.push(rest[4] ?? null);
      // Sends a set whenever it is given one (connect-client.test.ts holds the origin rule).
      return Object.assign(Object.create(mockApi), {
        proxyHeadersFor: () => (rest[4] ? {} : undefined),
      });
    },
  };
});

const { ApiError, TimeoutError } = jest.requireActual('@/api/client');

const user: User = {
  id: 1,
  username: 'chris',
  role: 'user',
  disabled: false,
  has_password: true,
  has_recovery: false,
};
const HOME = 'http://192.168.1.20:8080';
const AWAY = 'https://books.example.com';
const info = (extra: object = {}) => ({
  name: 'Hearthside',
  server_id: 'srv-1',
  version: '1.17.0',
  api: 'v1',
  capabilities: {},
  auth: { methods: [] },
  ...extra,
});

const os = Platform.OS;
beforeEach(async () => {
  await AsyncStorage.clear();
  jest.clearAllMocks();
  // A held invite no step took would turn the next test's paste of it into a no-op.
  dropConnectHandoffs();
  mockBases.length = 0;
  mockProxies.length = 0;
  mockParams = {};
  mockLayout = 'phone';
  mockCanGoBack = true;
  mockServed = null;
  Platform.OS = 'ios';
  useAddressRoute.setState({ picks: {} });
  useSession.setState({
    status: 'unauthenticated',
    connections: [],
    defaultConnectionId: null,
    pendingServerUrl: null,
    pendingProxyHeaders: null,
    proxySets: {},
    user: null,
  });
  await forgetProxySets();
});
afterAll(() => {
  Platform.OS = os;
});

const conn = () => useSession.getState().connections[0];

describe('a pairing link', () => {
  it("exchanges the token, keeps the link's home address and the answer's away, names the server", async () => {
    mockParams = { token: 'tok', server: AWAY, home: HOME, away: AWAY };
    mockApi.exchange.mockResolvedValue({
      token: 'session',
      server_id: 'srv-1',
      user,
      addresses: { away: AWAY },
    });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockApi.exchange).toHaveBeenCalledWith('tok', 'Test device', expect.any(String));
    expect(conn()).toMatchObject({
      id: 'srv-1.1',
      serverId: 'srv-1',
      serverUrl: AWAY,
      name: 'Hearthside',
      addresses: { home: HOME, away: AWAY },
    });
    // The device's first connection: on to "Your library is ready."
    expect(mockReplace).toHaveBeenCalledWith({
      pathname: '/connect/ready',
      params: { connection: 'srv-1.1' },
    });
  });

  describe('for a server that was reset, already signed in to here', () => {
    // Paired at home, now under a new server_id: the code names the away address.
    const old = {
      id: 'srv-old.1',
      serverId: 'srv-old',
      name: 'Hearthside',
      serverUrl: HOME,
      addresses: { home: HOME, away: AWAY },
      token: 'dead',
      user,
    };
    beforeEach(() => {
      useSession.setState({ status: 'authenticated', connections: [old] as never });
      seedProfile({ connectionIds: [old.id] });
      mockApi.exchange.mockResolvedValue({ token: 'session', server_id: 'srv-2', user });
      mockApi.serverInfo.mockResolvedValue(info({ server_id: 'srv-2' }));
    });
    afterEach(async () => {
      await act(async () => resetProfilesForTests());
    });
    const paired = () => useSession.getState().connections.find((c) => c.id === 'srv-2.1');

    it('is a new connection at its own address from a link, or the first step', async () => {
      mockParams = { token: 'linked', server: AWAY };
      await render(<ConnectStart />);
      await waitFor(() => expect(paired()).toBeTruthy());
      expect(paired()?.serverUrl).toBe(AWAY);
    });

    it("re-pairs the connection a reconnect's scanner held the code for", async () => {
      // The scan belongs to this reconnect and the account signed in at the HTTPS away URL.
      holdScanReconnect('scanned', 'srv-old.1');
      mockParams = { token: 'scanned', server: AWAY };
      await render(<ConnectStart />);
      await waitFor(() => expect(paired()).toBeTruthy());
      expect(paired()?.serverUrl).toBe(AWAY);
      expect(useSession.getState().connections.some((c) => c.id === old.id)).toBe(false);
    });

    it("keeps no reconnect for the scanned token at an address that isn't the connection's", async () => {
      // The token alone is not enough: the code's server must still be one of its addresses.
      holdScanReconnect('scanned', 'srv-old.1');
      mockParams = { token: 'scanned', server: 'https://other.example.com' };
      await render(<ConnectStart />);
      await waitFor(() => expect(paired()).toBeTruthy());
      expect(paired()?.serverUrl).toBe('https://other.example.com');
      expect(useSession.getState().connections.some((c) => c.id === 'srv-old.1')).toBe(true);
    });

    it("keeps no reconnect for another code (held by the scanned code's token)", async () => {
      holdScanReconnect('scanned', 'srv-old.1');
      mockParams = { token: 'linked', server: AWAY };
      await render(<ConnectStart />);
      await waitFor(() => expect(paired()).toBeTruthy());
      expect(paired()?.serverUrl).toBe(AWAY);
    });
  });

  it("pairs at the link's plain-http home when its https base can't connect and home is its server", async () => {
    // A server on its default self-signed certificate: the device can't trust it, so the
    // link's https base fails to connect, and the server answers plain http at home.
    const base = 'https://192.168.1.205:8080';
    const home = 'http://192.168.1.205:8080';
    mockParams = { token: 'tok', server: base, home, sid: 'srv-1' };
    mockApi.serverInfo
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValue(info());
    mockApi.exchange.mockResolvedValueOnce({ token: 'session', server_id: 'srv-1', user });
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    // The base read, home asked who it is, the exchange only at home.
    expect(mockBases).toEqual([base, home, home]);
    // Stored with the https base, never the plain-http address; home is the first pick.
    expect(conn()).toMatchObject({ serverUrl: base, name: 'Hearthside', addresses: { home } });
    expect(useAddressRoute.getState().picks[conn().id]).toBe(home);
    expect(effectiveUrl(conn())).toBe(home);
  });

  it("does not pair at home without the server's id in the link", async () => {
    const base = 'https://192.168.1.205:8080';
    const home = 'http://192.168.1.205:8080';
    mockParams = { token: 'tok', server: base, home };
    mockApi.exchange.mockRejectedValue(new TypeError('Network request failed'));
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    expect(await screen.findByText(/^Couldn't reach the server/)).toBeTruthy();
    expect(mockBases).toEqual([base]);
    expect(useSession.getState().connections).toHaveLength(0);
  });

  it('a link without addresses pairs exactly as before (no addresses stored)', async () => {
    mockParams = { token: 'tok', server: AWAY };
    mockApi.exchange.mockResolvedValue({ token: 's', server_id: 'srv-1', user });
    mockApi.serverInfo.mockRejectedValue(new Error('offline'));
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(conn().addresses).toBeUndefined();
    expect(conn().name).toBe('books.example.com');
  });

  it('says why a failed exchange failed and leaves the address to retry', async () => {
    mockParams = { token: 'tok', server: AWAY };
    mockApi.exchange.mockRejectedValue(new ApiError(410, 'token expired'));
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    // In the app's words, never the server's English.
    expect(
      await screen.findByText(/This pairing link has expired or was already used/),
    ).toBeTruthy();
    expect(screen.queryByText(/token expired/)).toBeNull();
    expect(screen.getByLabelText('Server address').props.value).toBe(AWAY);
    expect(useSession.getState().connections).toHaveLength(0);
    // CONNECT-14: the dead token leaves the address, so a reload doesn't try it again.
    expect(mockSetParams).toHaveBeenCalledWith({ token: undefined });
  });

  it("says too many tries when the server's limiter refuses the exchange", async () => {
    mockParams = { token: 'tok', server: AWAY };
    mockApi.exchange.mockRejectedValue(new ApiError(429, 'too many attempts, try again later'));
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    expect(
      await screen.findByText('Too many tries. Wait a few minutes and try again.'),
    ).toBeTruthy();
    expect(screen.queryByText(/too many attempts/)).toBeNull();
    // CONNECT-14: a busy server is no dead link: the token stays for a reload.
    expect(mockSetParams).not.toHaveBeenCalled();
  });

  it("drops a pairing link's wait from the words once it is over", async () => {
    jest.useFakeTimers();
    try {
      mockParams = { token: 'tok', server: AWAY };
      mockApi.exchange.mockRejectedValue(new ApiError(429, 'slow down', undefined, 30));
      mockApi.serverInfo.mockResolvedValue(info());
      await render(<ConnectStart />);
      const waiting = 'Too many tries from this network. Try again in 30 seconds.';
      expect(await screen.findByText(waiting)).toBeTruthy();
      expect(screen.getByTestId('pairing-try-again')).toBeTruthy();
      await act(async () => jest.advanceTimersByTime(30_000));
      expect(screen.queryByText(waiting)).toBeNull();
      expect(
        screen.getByText('Too many tries from this network. You can try again now.'),
      ).toBeTruthy();
      expect(screen.getByTestId('pairing-try-again')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['the server failing itself', new ApiError(503, 'busy')],
    ['no answer', new TypeError('Network request failed')],
  ])('keeps the token after %s and tries the link again on request', async (_why, e) => {
    mockParams = { token: 'tok', server: AWAY };
    mockApi.exchange.mockRejectedValueOnce(e);
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    const again = await screen.findByTestId('pairing-try-again');
    expect(mockSetParams).not.toHaveBeenCalled();
    mockApi.exchange.mockRejectedValueOnce(new ApiError(401, 'invalid or expired pairing token'));
    await fireEvent.press(again);
    await waitFor(() => expect(mockApi.exchange).toHaveBeenCalledTimes(2));
    expect(mockApi.exchange).toHaveBeenLastCalledWith(
      'tok',
      expect.any(String),
      expect.any(String),
    );
    // That answer was a refusal: now the token goes, and there is nothing to try again.
    await waitFor(() => expect(mockSetParams).toHaveBeenCalledWith({ token: undefined }));
    expect(screen.queryByTestId('pairing-try-again')).toBeNull();
  });

  // fe#159: the link's error and its Try again are about the link, not the next address.
  it("puts the link's error and Try again away once another address is tried", async () => {
    mockParams = { token: 'tok', server: AWAY };
    mockApi.exchange.mockRejectedValueOnce(new ApiError(503, 'busy'));
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await screen.findByTestId('pairing-try-again');
    await fireEvent.changeText(screen.getByLabelText('Server address'), HOME);
    await fireEvent.press(screen.getByText('Continue'));
    await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
    expect(screen.queryByTestId('pairing-try-again')).toBeNull();
    expect(screen.queryByText(/busy/i)).toBeNull();
  });

  it('a native link with no server address asks for one', async () => {
    mockParams = { token: 'tok' };
    await render(<ConnectStart />);
    expect(await screen.findByText(/missing its server address/)).toBeTruthy();
    expect(mockApi.exchange).not.toHaveBeenCalled();
  });
});

describe('the address field', () => {
  it('says what it found, and Sign in goes to the sign-in step', async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'books.example.com');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText('Found Hearthside')).toBeTruthy();
    expect(screen.getByText('AudioSilo 1.17.0')).toBeTruthy();
    // Scrolled into view when it appears (the keyboard is usually up): see ConnectReveal.
    expect(within(screen.getByTestId('probe-reveal')).getByText('Found Hearthside')).toBeTruthy();
    expect(useSession.getState().pendingServerUrl).toBe(AWAY);
    await fireEvent.press(screen.getByLabelText('Sign in to Hearthside'));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/connect/sign-in',
      params: { serverName: 'Hearthside' },
    });
  });

  it('gives the home-network hint for a home address it cannot reach', async () => {
    mockApi.serverInfo.mockRejectedValue(new TypeError('Network request failed'));
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), '192.168.1.20:8080');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText("Couldn't reach 192.168.1.20:8080")).toBeTruthy();
    expect(screen.getByText(/home-network address/)).toBeTruthy();
  });

  it('tries plain http once when an address typed without a scheme cannot connect over https', async () => {
    // The device pass: "mac-studio-3.local:18571" became https://..., and a plain-http home
    // server read as "Couldn't reach ... home-network address".
    mockApi.serverInfo
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValueOnce(info());
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'mac-studio-3.local:18571');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText('Found Hearthside')).toBeTruthy();
    expect(mockBases).toEqual([
      'https://mac-studio-3.local:18571',
      'http://mac-studio-3.local:18571',
    ]);
    expect(
      screen.getByText(
        'This server uses an unencrypted connection: http://mac-studio-3.local:18571',
      ),
    ).toBeTruthy();
    expect(useSession.getState().pendingServerUrl).toBe('http://mac-studio-3.local:18571');
    expect(screen.getByLabelText('Server address').props.value).toBe(
      'http://mac-studio-3.local:18571',
    );
  });

  it('tries plain http for a bare IP and port, as a self-signed server answers at home', async () => {
    mockApi.serverInfo
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValueOnce(info());
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), '192.168.1.205:8080');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText('Found Hearthside')).toBeTruthy();
    expect(mockBases).toEqual(['https://192.168.1.205:8080', 'http://192.168.1.205:8080']);
    expect(useSession.getState().pendingServerUrl).toBe('http://192.168.1.205:8080');
  });

  it('names a self-signed certificate as a likely cause only when https could not connect', async () => {
    mockApi.serverInfo.mockRejectedValue(new TypeError('Network request failed'));
    await render(<ConnectStart />);
    await fireEvent.changeText(
      screen.getByLabelText('Server address'),
      'https://books.example.com',
    );
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText("Couldn't reach books.example.com")).toBeTruthy();
    expect(screen.getByTestId('probe-self-signed')).toHaveTextContent(
      /own \(self-signed\) certificate/,
    );

    await fireEvent.changeText(screen.getByLabelText('Server address'), 'http://192.168.1.20:8080');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText("Couldn't reach 192.168.1.20:8080")).toBeTruthy();
    expect(screen.queryByTestId('probe-self-signed')).toBeNull();

    // Typed without a scheme: plain http was tried too, so the hint has nothing to add.
    await fireEvent.changeText(screen.getByLabelText('Server address'), '192.168.1.21:8080');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText("Couldn't reach 192.168.1.21:8080")).toBeTruthy();
    expect(screen.queryByTestId('probe-self-signed')).toBeNull();
  });

  it('names no certificate after a timeout, or on the web', async () => {
    mockApi.serverInfo.mockRejectedValue(new TimeoutError(15000));
    await render(<ConnectStart />);
    await fireEvent.changeText(
      screen.getByLabelText('Server address'),
      'https://books.example.com',
    );
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText("Couldn't reach books.example.com")).toBeTruthy();
    expect(screen.queryByTestId('probe-self-signed')).toBeNull();

    Platform.OS = 'web';
    mockApi.serverInfo.mockRejectedValue(new TypeError('Failed to fetch'));
    await fireEvent.changeText(
      screen.getByLabelText('Server address'),
      'https://books.example.org',
    );
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText("Couldn't reach books.example.org")).toBeTruthy();
    expect(screen.queryByTestId('probe-self-signed')).toBeNull();
  });

  it('says nothing about encryption for an https server', async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'books.example.com');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText('Found Hearthside')).toBeTruthy();
    expect(screen.queryByTestId('probe-unencrypted')).toBeNull();
  });

  it('reports the https address when plain http does not answer either', async () => {
    mockApi.serverInfo.mockRejectedValue(new TypeError('Network request failed'));
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'mac-studio-3.local:18571');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText("Couldn't reach mac-studio-3.local:18571")).toBeTruthy();
    expect(mockBases).toHaveLength(2);
    expect(useSession.getState().pendingServerUrl).toBeNull();
  });

  it('does not try http when a scheme was typed, or when the server answered with an error', async () => {
    mockApi.serverInfo.mockRejectedValue(new TypeError('Network request failed'));
    await render(<ConnectStart />);
    await fireEvent.changeText(
      screen.getByLabelText('Server address'),
      'https://mac-studio-3.local:18571',
    );
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText("Couldn't reach mac-studio-3.local:18571")).toBeTruthy();
    expect(mockBases).toEqual(['https://mac-studio-3.local:18571']);

    mockBases.length = 0;
    mockApi.serverInfo.mockRejectedValue(new ApiError(500, 'boom'));
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'books.example.com');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText('The server answered with an error')).toBeTruthy();
    expect(mockBases).toEqual(['https://books.example.com']);
  });

  // fe#295: an auth proxy's own 401 says what to do, not "Unauthorized".
  it("says the proxy turned the device away when the answer is an auth proxy's own 401", async () => {
    mockApi.serverInfo.mockRejectedValue(
      new ApiError(401, 'Unauthorized', undefined, undefined, true),
    );
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), AWAY);
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText(/sign-in proxy turned this device away/)).toBeTruthy();
    expect(screen.queryByText('Unauthorized')).toBeNull();
  });

  it('asks for an address when there is none', async () => {
    await render(<ConnectStart />);
    await fireEvent.press(screen.getByText('Continue'));
    expect(screen.getByText('Enter your server address')).toBeTruthy();
    expect(mockApi.serverInfo).not.toHaveBeenCalled();
  });

  it('offers the demo when the server runs one, carrying its addresses', async () => {
    mockApi.serverInfo.mockResolvedValue(info({ demo: { enabled: true } }));
    mockApi.demoSession.mockResolvedValue({
      token: 'demo',
      server_id: 'srv-demo',
      user,
      addresses: { away: AWAY },
      pairing: {},
    });
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), AWAY);
    await fireEvent.press(screen.getByText('Continue'));
    await fireEvent.press(await screen.findByText('Try the demo'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(conn()).toMatchObject({
      id: 'srv-demo.1',
      name: 'Hearthside',
      addresses: { away: AWAY },
    });
  });
});

describe('remembered servers', () => {
  it('a reconnect row goes straight on to sign-in', async () => {
    await remember({ serverId: 'srv-1', serverUrl: AWAY, name: 'Hearthside' });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await fireEvent.press(await screen.findByLabelText('Reconnect to Hearthside'));
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith({
        pathname: '/connect/sign-in',
        params: { serverName: 'Hearthside' },
      }),
    );
  });

  it('signs in through the home address when the server answers there as itself', async () => {
    await remember({
      serverId: 'srv-1',
      serverUrl: AWAY,
      name: 'Hearthside',
      addresses: { home: HOME, away: AWAY },
    });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await fireEvent.press(await screen.findByLabelText('Reconnect to Hearthside'));
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(mockBases[0]).toBe(HOME);
    expect(useSession.getState().pendingServerUrl).toBe(HOME);
  });

  it('goes away from home when another box answers at the home address', async () => {
    await remember({
      serverId: 'srv-1',
      serverUrl: AWAY,
      name: 'Hearthside',
      addresses: { home: HOME, away: AWAY },
    });
    mockApi.serverInfo
      .mockResolvedValueOnce(info({ server_id: 'someone-else' }))
      .mockResolvedValue(info());
    await render(<ConnectStart />);
    await fireEvent.press(await screen.findByLabelText('Reconnect to Hearthside'));
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(useSession.getState().pendingServerUrl).toBe(AWAY);
  });

  // fe#295: a set stays through every sign-out; forgetting its server removes it, unless
  // someone signed in still reaches that address.
  it("forgetting a server forgets the proxy headers kept for its address, never a signed-in one's", async () => {
    const set = (origin: string) => ({ origin, headers: [{ name: 'X-Proxy', value: 's' }] });
    const OTHER = 'https://other.example.net';
    await remember({ serverId: 'srv-1', serverUrl: AWAY, name: 'Hearthside' });
    await remember({ serverId: 'srv-2', serverUrl: OTHER, name: 'Elsewhere' });
    await useSession.getState().setProxySet(AWAY, set(AWAY));
    await useSession.getState().setProxySet(OTHER, set(OTHER));
    useSession.setState({
      connections: [
        { id: 'srv-3.1', serverId: 'srv-3', serverUrl: OTHER, name: 'Third', token: 't', user: {} },
      ] as never,
    });
    await render(<ConnectStart />);
    await fireEvent.press(await screen.findByLabelText('Forget Hearthside'));
    await waitFor(() => expect(useSession.getState().proxySets).toEqual({ [OTHER]: set(OTHER) }));
    await fireEvent.press(screen.getByLabelText('Forget Elsewhere'));
    await waitFor(() => expect(screen.queryByLabelText('Forget Elsewhere')).toBeNull());
    expect(useSession.getState().proxySets).toEqual({ [OTHER]: set(OTHER) });
  });

  it('"Add someone" offers the same servers as a sign-in, not a reconnect', async () => {
    await remember({ serverId: 'srv-1', serverUrl: AWAY, name: 'Hearthside' });
    mockApi.serverInfo.mockResolvedValue(info());
    mockParams = { add: '1', profile: 'new' };
    await render(<ConnectStart />);
    // Off the served player another person may sign in on a server of their own.
    expect(screen.getByText(/on your server or theirs/)).toBeTruthy();
    await fireEvent.press(await screen.findByLabelText('Sign in to Hearthside'));
    expect(screen.getByText('Servers on this device')).toBeTruthy();
    expect(screen.queryByText('Reconnect')).toBeNull();
    expect(screen.queryByLabelText('Reconnect to Hearthside')).toBeNull();
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith({
        pathname: '/connect/sign-in',
        params: { serverName: 'Hearthside' },
      }),
    );
  });

  it('hides a server this device is signed in to', async () => {
    await remember({ serverId: 'srv-1', serverUrl: AWAY, name: 'Hearthside' });
    await useSession
      .getState()
      .setSession({ serverUrl: AWAY, serverId: 'srv-1', token: 't', user, name: 'Hearthside' });
    await render(<ConnectStart />);
    await act(async () => {});
    expect(screen.queryByLabelText('Reconnect to Hearthside')).toBeNull();
  });
});

describe('adding a server', () => {
  const signIn = () =>
    useSession
      .getState()
      .setSession({ serverUrl: AWAY, serverId: 'srv-1', token: 't', user, name: 'Hearthside' });

  it('has no Cancel on the first run', async () => {
    await render(<ConnectStart />);
    expect(screen.queryByTestId('connect-cancel')).toBeNull();
  });

  it('cancels back to where the listener came from', async () => {
    await signIn();
    mockParams = { add: '1' };
    await render(<ConnectStart />);
    await fireEvent.press(screen.getByLabelText('Cancel adding a server'));
    expect(mockBack).toHaveBeenCalled();
    expect(mockDismissTo).not.toHaveBeenCalled();
  });

  it('cancels to the app when there is nothing to go back to (a cold link)', async () => {
    await signIn();
    mockCanGoBack = false;
    mockParams = { add: '1' };
    await render(<ConnectStart />);
    await fireEvent.press(screen.getByLabelText('Cancel adding a server'));
    expect(mockDismissTo).toHaveBeenCalledWith('/');
    expect(mockBack).not.toHaveBeenCalled();
  });
});

describe('the app leads with the QR (fe#264)', () => {
  it('puts Scan a QR code first, says where the QR is, and the address under it', async () => {
    await render(<ConnectStart />);
    expect(screen.getByText(/admin console under People > your name > Pair a device/)).toBeTruthy();
    expect(screen.getByText(/on your invite page/)).toBeTruthy();
    // The scan action is above the address field: first in the screen's order.
    const scanButton = screen.getByTestId('connect-scan');
    expect(screen.getByText('Or enter the server address')).toBeTruthy();
    const tree = JSON.stringify(screen.toJSON());
    expect(tree.indexOf('"connect-scan"')).toBeGreaterThan(-1);
    expect(tree.indexOf('"connect-scan"')).toBeLessThan(
      tree.indexOf('Or enter the server address'),
    );
    // One scan action, not a second one under the field.
    expect(screen.getAllByText('Scan a QR code')).toHaveLength(1);
    // The app needs no "get the app" links.
    expect(screen.queryByTestId('connect-get-app')).toBeNull();
    await fireEvent.press(scanButton);
    expect(mockPush).toHaveBeenCalledWith('/connect/scan');
  });

  it('opens the scanner for no reconnect, dropping one an earlier scanner never took', async () => {
    openScanner('srv-old.1');
    await render(<ConnectStart />);
    await fireEvent.press(screen.getByTestId('connect-scan'));
    expect(takeScanFor()).toBeUndefined();
  });

  it('still connects from the address typed under it', async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'books.example.com');
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText('Found Hearthside')).toBeTruthy();
  });

  it('keeps the web as it was: the address first, no scanner, its own lead', async () => {
    Platform.OS = 'web';
    await render(<ConnectStart />);
    expect(screen.queryByTestId('connect-scan')).toBeNull();
    expect(screen.getByText('Server address')).toBeTruthy();
    expect(screen.queryByText('Or enter the server address')).toBeNull();
    // With where a pairing link is found, as the app's lead says where its QR is (fe#299).
    expect(
      screen.getByText(
        'Enter the address your admin gave you, or paste the pairing link they sent. ' +
          "If you run the server, yours is in the admin console under People > your name > Pair a device. If you were invited, it's on your invite page.",
      ),
    ).toBeTruthy();
  });
});

describe('the web', () => {
  beforeEach(() => {
    Platform.OS = 'web';
  });

  it('pairs from a pasted link', async () => {
    mockApi.exchange.mockResolvedValue({ token: 's', server_id: 'srv-1', user });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    expect(screen.queryByText('Scan a QR code')).toBeNull();
    await fireEvent.press(screen.getByText('I have a pairing link'));
    await fireEvent.changeText(
      screen.getByLabelText('Pairing link'),
      `${AWAY}/web/connect?token=abc&home=${encodeURIComponent(HOME)}`,
    );
    await fireEvent.press(screen.getByText('Connect'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockBases).toContain(AWAY);
    expect(mockApi.exchange).toHaveBeenCalledWith('abc', 'Test device', expect.any(String));
    expect(conn().addresses).toEqual({ home: HOME });
  });

  it('a double press while the invite sign-in route loads opens one step and exchanges once', async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    mockApi.redeemCode.mockResolvedValue({ pairing_token: 'pt' });
    mockApi.exchange.mockResolvedValue({ token: 's', server_id: 'srv-1', user });
    const start = await render(<ConnectStart />);
    await fireEvent.press(screen.getByText('I have a pairing link'));
    await fireEvent.changeText(
      screen.getByLabelText('Pairing link'),
      `${AWAY}/connect#code=ABCD-EFGH-JKMN-PQRS`,
    );
    const connect = screen.getByText('Connect');
    await fireEvent.press(connect);
    await fireEvent.press(connect);
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/connect/sign-in'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(useSession.getState().pendingServerUrl).toBe(AWAY);
    // The code never goes in the route (it would stay in the browser's history).
    expect(JSON.stringify(mockPush.mock.calls)).not.toContain('ABCD');
    expect(mockApi.exchange).not.toHaveBeenCalled();
    await start.unmount();
    await render(<SignInRoute />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockApi.redeemCode.mock.calls).toEqual([['ABCD-EFGH-JKMN-PQRS']]);
    expect(mockApi.exchange).toHaveBeenCalledTimes(1);
  });

  it('says so when the pasted text is not a pairing link', async () => {
    await render(<ConnectStart />);
    await fireEvent.press(screen.getByText('I have a pairing link'));
    await fireEvent.changeText(screen.getByLabelText('Pairing link'), 'hello');
    await fireEvent.press(screen.getByText('Connect'));
    expect(screen.getByText(/isn't an AudioSilo pairing link/)).toBeTruthy();
    expect(mockApi.exchange).not.toHaveBeenCalled();
  });
});

describe('the player the server serves', () => {
  const ORIGIN = 'https://books.example.com';
  beforeEach(() => {
    Platform.OS = 'web';
    mockServed = ORIGIN;
  });

  it('asks its own server, shows what it found with Sign in, and asks for no address', async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    await remember({ serverId: 'srv-1', serverUrl: ORIGIN, name: 'Hearthside' });
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
    expect(mockBases).toEqual([ORIGIN]);
    expect(screen.queryByLabelText('Server address')).toBeNull();
    expect(screen.queryByText('Continue')).toBeNull();
    // The remembered server can only be this one, which the card already offers.
    expect(screen.queryByText(/Reconnect to/)).toBeNull();
    expect(screen.getByText(/Sign in with the code or password/)).toBeTruthy();
    // A pairing link for this server still pairs.
    expect(screen.getByText('I have a pairing link')).toBeTruthy();
    expect(useSession.getState().pendingServerUrl).toBe(ORIGIN);
    await fireEvent.press(screen.getByText('Sign in'));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/connect/sign-in',
      params: { serverName: 'Hearthside' },
    });
  });

  it("says where to get the app, with the server connect page's links (fe#299)", async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    try {
      await render(<ConnectStart />);
      await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
      const links = within(screen.getByTestId('connect-get-app'));
      expect(links.getByText('Get the AudioSilo app')).toBeTruthy();
      await fireEvent.press(links.getByText('App Store'));
      await fireEvent.press(links.getByText('Google Play'));
      await fireEvent.press(links.getByText('Android without Google Play? Download the APK'));
      expect(open.mock.calls.map(([url]) => url)).toEqual([
        'https://apps.apple.com/us/app/audiosilo/id6783431375',
        'https://play.google.com/store/apps/details?id=app.audiosilo',
        'https://github.com/KodeStar/audiosilo-frontend/releases/latest',
      ]);
    } finally {
      open.mockRestore();
    }
  });

  // fe#160: it can reach only its own server, so "Add someone" offers no server of theirs.
  it('words "Add someone" for this server alone', async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    mockParams = { add: '1', profile: 'new' };
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
    expect(screen.getByText(/their own account on this server\./)).toBeTruthy();
    expect(screen.queryByText(/or theirs/)).toBeNull();
  });

  it('offers the demo when the server runs one, without going on by itself', async () => {
    mockApi.serverInfo.mockResolvedValue(info({ demo: { enabled: true } }));
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByText('Try the demo')).toBeTruthy());
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('falls back to the address field, filled in with its origin, when its server does not answer', async () => {
    mockApi.serverInfo.mockRejectedValue(new TypeError('Failed to fetch'));
    await remember({ serverId: 'srv-2', serverUrl: HOME, name: 'Elsewhere' });
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByLabelText('Server address')).toBeTruthy());
    expect(screen.getByLabelText('Server address').props.value).toBe(ORIGIN);
    expect(screen.getByText("Couldn't reach books.example.com")).toBeTruthy();
    // It can reach no other server, so it offers none.
    expect(screen.queryByText(/Reconnect to/)).toBeNull();
  });

  // CONNECT-11: /api can be routed to a static site even on the server's own player.
  function documentPolicy(value: string | null) {
    return jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      headers: { get: () => value },
    } as unknown as Response);
  }

  it.each([
    ['a 404', new ApiError(404, 'Not Found')],
    ['a 403', new ApiError(403, 'Forbidden', undefined, undefined, true)],
    ['a JSON 403', new ApiError(403, 'Access denied', undefined, undefined, false, true)],
    ['a page that is not JSON', new ApiError(200, 'OK')],
    ['unrelated JSON', undefined],
  ])('offers another server when the player is hosted separately (%s)', async (_, error) => {
    if (error) mockApi.serverInfo.mockRejectedValue(error);
    else mockApi.serverInfo.mockResolvedValue({ status: 'ok' });
    const head = documentPolicy(null);
    try {
      await remember({ serverId: 'srv-2', serverUrl: HOME, name: 'Elsewhere' });
      await render(<ConnectStart />);
      await waitFor(() => expect(screen.getByLabelText('Server address')).toBeTruthy());
      expect(screen.getByLabelText('Server address').props.value).toBe('');
      expect(screen.queryByText(/answered with an error/)).toBeNull();
      expect(await screen.findByLabelText('Reconnect to Elsewhere')).toBeTruthy();
      expect(useSession.getState().pendingServerUrl).toBeNull();
      expect(head).toHaveBeenCalledWith(
        '/',
        expect.objectContaining({ method: 'HEAD', mode: 'same-origin', redirect: 'follow' }),
      );
    } finally {
      head.mockRestore();
    }
  });

  it.each([
    ['misrouted /api', new ApiError(404, 'Not Found'), /AudioSilo API at \/api\/v1\/server/],
    ['HTML at /api', new ApiError(200, 'OK'), /AudioSilo API at \/api\/v1\/server/],
    ['a sign-in proxy', new ApiError(403, 'Forbidden', undefined, undefined, true), /proxy/i],
  ])(
    'keeps the origin and the reason on the server-hosted player (%s)',
    async (_, error, reason) => {
      mockApi.serverInfo.mockRejectedValue(error);
      const head = documentPolicy("default-src 'self'; connect-src 'self'; base-uri 'none'");
      try {
        await render(<ConnectStart />);
        expect(await screen.findByText('The server answered with an error')).toBeTruthy();
        expect(within(screen.getByTestId('probe-notice')).getByText(reason)).toBeTruthy();
        expect(screen.getByLabelText('Server address').props.value).toBe(ORIGIN);
        expect(useSession.getState().pendingServerUrl).toBeNull();
      } finally {
        head.mockRestore();
      }
    },
  );

  it('shows the refusal for an origin the flow already knows even when the proxy strips CSP', async () => {
    useSession.setState({ pendingServerUrl: ORIGIN });
    mockApi.serverInfo.mockRejectedValue(
      new ApiError(403, 'Forbidden', undefined, undefined, true),
    );
    const head = documentPolicy(null);
    try {
      await render(<ConnectStart />);
      expect(await screen.findByText('The server answered with an error')).toBeTruthy();
      expect(screen.getByLabelText('Server address').props.value).toBe(ORIGIN);
      expect(head).not.toHaveBeenCalled();
    } finally {
      head.mockRestore();
    }
  });

  it("keeps a dead cross-site link's own server in the field", async () => {
    mockParams = { token: 'used', server: HOME };
    mockApi.exchange.mockRejectedValue(new ApiError(410, 'token expired'));
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    expect(
      await screen.findByText(/This pairing link has expired or was already used/),
    ).toBeTruthy();
    expect(screen.getByLabelText('Server address').props.value).toBe(HOME);
    expect(mockSetParams).toHaveBeenCalledWith({ token: undefined });
    expect(mockBases).not.toContain(ORIGIN);
  });

  it('still says what its own server answered when that is an error of its own', async () => {
    mockApi.serverInfo.mockRejectedValue(new ApiError(502, 'Bad Gateway'));
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByLabelText('Server address')).toBeTruthy());
    expect(screen.getByLabelText('Server address').props.value).toBe(ORIGIN);
    expect(screen.getByText(/Bad Gateway/)).toBeTruthy();
  });

  it("accepts another server's pasted link when the host probe failed", async () => {
    mockApi.serverInfo.mockRejectedValueOnce(new ApiError(502, 'Bad Gateway'));
    await render(<ConnectStart />);
    expect(await screen.findByText(/Bad Gateway/)).toBeTruthy();
    await fireEvent.press(screen.getByText('I have a pairing link'));
    await fireEvent.changeText(
      screen.getByLabelText('Pairing link'),
      `${HOME}/connect#code=ABCD-1234`,
    );
    await fireEvent.press(screen.getByText('Connect'));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/connect/sign-in'));
    expect(useSession.getState().pendingServerUrl).toBe(HOME);
    expect(screen.queryByText(/This link is for another server/)).toBeNull();
  });

  // fe#159: a Continue that finds its own server after its first ask failed is that
  // server's card, with no address field beside "Found".
  it('shows its card with no address field once a Continue finds its own server', async () => {
    mockApi.serverInfo.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByLabelText('Server address')).toBeTruthy());
    mockApi.serverInfo.mockResolvedValue(info());
    await fireEvent.press(screen.getByText('Continue'));
    await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
    expect(screen.queryByLabelText('Server address')).toBeNull();
  });

  it('offers Cancel while it finds its server, then the field, and records no late answer', async () => {
    let answer: (v: unknown) => void = () => {};
    mockApi.serverInfo.mockImplementationOnce(
      (signal?: AbortSignal) =>
        new Promise((resolve, reject) => {
          answer = resolve;
          signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    await render(<ConnectStart />);
    await fireEvent.press(screen.getByTestId('connect-finding-cancel'));
    expect(screen.getByLabelText('Server address').props.value).toBe(ORIGIN);
    answer(info());
    await act(async () => {});
    expect(screen.queryByText('Found Hearthside')).toBeNull();
    expect(screen.queryByText(/Couldn't reach/)).toBeNull();
    expect(useSession.getState().pendingServerUrl).toBeNull();
  });

  it('keeps a Continue busy when the ask it cancelled ends after it', async () => {
    let refuse: () => void = () => {};
    mockApi.serverInfo
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            refuse = () => reject(new DOMException('aborted', 'AbortError'));
          }),
      )
      .mockImplementationOnce(() => new Promise(() => {}));
    await render(<ConnectStart />);
    await fireEvent.press(screen.getByTestId('connect-finding-cancel'));
    await fireEvent.press(screen.getByText('Continue'));
    refuse();
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('records nothing once the screen is gone before its server answers', async () => {
    let answer: (v: unknown) => void = () => {};
    mockApi.serverInfo.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await render(<ConnectStart />);
    await screen.unmount();
    answer(info());
    await act(async () => {});
    expect(useSession.getState().pendingServerUrl).toBeNull();
  });

  describe('a pasted link for another server (CONNECT-03: this page reaches only its own)', () => {
    const paste = async (text: string) => {
      mockApi.serverInfo.mockResolvedValue(info());
      await render(<ConnectStart />);
      await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
      mockBases.length = 0;
      await fireEvent.press(screen.getByText('I have a pairing link'));
      await fireEvent.changeText(screen.getByLabelText('Pairing link'), text);
      await fireEvent.press(screen.getByText('Connect'));
    };

    it('says so and opens the link, asking nothing of that server', async () => {
      const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
      try {
        const link = `${HOME}/web/connect?token=abc`;
        await paste(link);
        expect(screen.getByText(/This link is for another server/)).toBeTruthy();
        expect(screen.queryByText(/Could not reach/)).toBeNull();
        expect(mockBases).toEqual([]);
        expect(mockApi.exchange).not.toHaveBeenCalled();
        await fireEvent.press(screen.getByText('Open the link'));
        expect(open).toHaveBeenCalledWith(link);
        // Editing the link takes the note away again.
        await fireEvent.changeText(screen.getByLabelText('Pairing link'), 'x');
        expect(screen.queryByText(/This link is for another server/)).toBeNull();
      } finally {
        open.mockRestore();
      }
    });

    // frontend#129: a browser can't open an app link, so there is no button for one.
    it('offers no "Open the link" for an audiosilo:// link', async () => {
      await paste(`audiosilo://connect?server=${encodeURIComponent(HOME)}&token=abc`);
      expect(screen.getByText(/opens only in the AudioSilo app/)).toBeTruthy();
      expect(screen.queryByText('Open the link')).toBeNull();
      expect(mockApi.exchange).not.toHaveBeenCalled();
    });

    it("does the same for another server's invite link", async () => {
      await paste(`${HOME}/connect#code=ABCD-1234`);
      expect(screen.getByText(/This link is for another server/)).toBeTruthy();
      expect(mockPush).not.toHaveBeenCalledWith('/connect/sign-in');
    });

    it("pairs a link for this page's own server as before", async () => {
      mockApi.exchange.mockResolvedValue({ token: 's', server_id: 'srv-1', user });
      await paste(`${ORIGIN}/web/connect?token=abc`);
      await waitFor(() =>
        expect(mockApi.exchange).toHaveBeenCalledWith('abc', 'Test device', expect.any(String)),
      );
      expect(screen.queryByText(/This link is for another server/)).toBeNull();
    });

    it('keeps the card it found, unasked again, when its own pasted link is dead', async () => {
      mockApi.exchange.mockRejectedValue(new ApiError(401, 'invalid or expired pairing token'));
      await paste(`${ORIGIN}/web/connect?token=abc`);
      expect(
        await screen.findByText(/This pairing link has expired or was already used/),
      ).toBeTruthy();
      expect(screen.getByText('Found Hearthside')).toBeTruthy();
      // Its first ask and the exchange's name read; no third ask for the card.
      expect(mockApi.serverInfo).toHaveBeenCalledTimes(2);
    });
  });

  // CONNECT-14: a used or expired link on the served player.
  it("shows its own server's card with Sign in after a dead link, and drops the token", async () => {
    mockParams = { token: 'used' };
    mockApi.exchange.mockRejectedValue(new ApiError(401, 'invalid or expired pairing token'));
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
    expect(screen.getByText(/This pairing link has expired or was already used/)).toBeTruthy();
    expect(screen.queryByLabelText('Server address')).toBeNull();
    expect(screen.getByText('Sign in')).toBeTruthy();
    expect(mockSetParams).toHaveBeenCalledWith({ token: undefined });
    expect(mockApi.exchange).toHaveBeenCalledTimes(1);
  });

  it('keeps the token and shows no card when its own server is busy', async () => {
    mockParams = { token: 'tok' };
    mockApi.exchange.mockRejectedValue(new ApiError(429, 'slow down'));
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    expect(await screen.findByTestId('pairing-try-again')).toBeTruthy();
    expect(screen.queryByText('Found Hearthside')).toBeNull();
    expect(mockSetParams).not.toHaveBeenCalled();
  });

  // frontend#129: a book link opened signed out comes back to the book after sign-in.
  it('carries the book a signed-out visit was opening on to the sign-in step', async () => {
    mockParams = { book: '2', path: 'Jane Austen/Emma' };
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
    await fireEvent.press(screen.getByText('Sign in'));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/connect/sign-in',
      params: { serverName: 'Hearthside', book: '2', path: 'Jane Austen/Emma' },
    });
  });

  it('exchanges a pairing link at its origin without asking who it is first', async () => {
    mockParams = { token: 'tok' };
    mockApi.exchange.mockResolvedValue({ token: 's', server_id: 'srv-1', user });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockApi.exchange).toHaveBeenCalledWith('tok', 'Test device', expect.any(String));
    expect(screen.queryByText('Found Hearthside')).toBeNull();
  });

  describe('a link that names a book (the console\'s "Listen in player")', () => {
    const BOOK = 'Brandon Sanderson/Mistborn & Co/01 #1?';
    const bookAt = (connection: string) => ({
      pathname: '/book/[libraryId]',
      params: { libraryId: '2', connection, path: BOOK },
    });
    /** The console's link, as route params. */
    const linkParams = (over: Record<string, string> = {}) => ({
      token: 'tok',
      sid: 'srv-1',
      uid: '1',
      book: '2',
      path: BOOK,
      ...over,
    });
    const signIn = (as: User = user) =>
      useSession.getState().setSession({
        serverUrl: ORIGIN,
        serverId: 'srv-1',
        token: 't',
        user: as,
        name: 'Hearthside',
      });

    beforeEach(() => {
      mockApi.exchange.mockResolvedValue({ token: 's', server_id: 'srv-1', user });
      mockApi.serverInfo.mockResolvedValue(info());
    });

    it('pairs and ends on the book, not "Your library is ready."', async () => {
      mockParams = linkParams();
      await render(<ConnectStart />);
      await waitFor(() => expect(mockDismissTo).toHaveBeenCalledWith(bookAt('srv-1.1')));
      expect(mockApi.exchange).toHaveBeenCalledWith('tok', 'Test device', expect.any(String));
      expect(mockReplace).not.toHaveBeenCalled();
      expect(conn()).toMatchObject({ id: 'srv-1.1', token: 's' });
    });

    it('opens the book without spending the token when already signed in as that user', async () => {
      await signIn();
      mockParams = linkParams();
      await render(<ConnectStart />);
      await waitFor(() => expect(mockDismissTo).toHaveBeenCalledWith(bookAt('srv-1.1')));
      expect(mockApi.exchange).not.toHaveBeenCalled();
      expect(useSession.getState().connections).toHaveLength(1);
      expect(conn().token).toBe('t');
    });

    it('does the same for the link pasted', async () => {
      await signIn();
      const q = new URLSearchParams(linkParams());
      await render(<ConnectStart />);
      await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
      await fireEvent.press(screen.getByText('I have a pairing link'));
      await fireEvent.changeText(
        screen.getByLabelText('Pairing link'),
        `${ORIGIN}/web/connect?${q.toString()}`,
      );
      await fireEvent.press(screen.getByText('Connect'));
      await waitFor(() => expect(mockDismissTo).toHaveBeenCalledWith(bookAt('srv-1.1')));
      expect(mockApi.exchange).not.toHaveBeenCalled();
      expect(conn().token).toBe('t');
    });

    it.each([
      ['someone else is signed in there', () => signIn({ ...user, id: 2, username: 'sam' })],
      [
        'the server refused its token',
        async () => {
          await signIn();
          useSession.getState().markNeedsReconnect('srv-1.1', 'auth');
        },
      ],
      [
        'the server refuses its stored token (a fresh tab never knows)',
        async () => {
          await signIn();
          mockApi.me.mockRejectedValueOnce(new ApiError(401, 'invalid or expired token'));
        },
      ],
    ])('pairs when %s', async (_, before) => {
      await before();
      mockParams = linkParams();
      await render(<ConnectStart />);
      await waitFor(() => expect(mockDismissTo).toHaveBeenCalledWith(bookAt('srv-1.1')));
      expect(mockApi.exchange).toHaveBeenCalledWith('tok', 'Test device', expect.any(String));
    });

    it('ignores a book it cannot name, and ends as any pairing link does', async () => {
      mockParams = linkParams({ book: '2x' });
      await render(<ConnectStart />);
      await waitFor(() =>
        expect(mockReplace).toHaveBeenCalledWith({
          pathname: '/connect/ready',
          params: { connection: 'srv-1.1' },
        }),
      );
      expect(mockDismissTo).not.toHaveBeenCalled();
    });
  });
});

it('asks for the address under the Metro dev server', async () => {
  Platform.OS = 'web';
  await render(<ConnectStart />);
  expect(screen.getByLabelText('Server address').props.value).toBe('');
  expect(mockApi.serverInfo).not.toHaveBeenCalled();
});

it('shows the cover cascade beside the steps on a desktop, not on a phone', async () => {
  await render(<ConnectStart />);
  expect(screen.queryByTestId('cover-cascade')).toBeNull();
  mockLayout = 'desktop';
  await render(<ConnectStart />);
  expect(screen.getByTestId('cover-cascade')).toBeTruthy();
  expect(screen.getByLabelText('Step 1 of 3')).toBeTruthy();
});

describe('proxy headers for a server behind an auth proxy (fe#167)', () => {
  async function enterHeader(name: string, value: string) {
    await fireEvent.press(screen.getByTestId('proxy-headers-toggle'));
    await fireEvent.changeText(screen.getByTestId('proxy-headers-editor-name'), name);
    await fireEvent.changeText(screen.getByTestId('proxy-headers-editor-value'), value);
  }

  it('holds no headers for a plain-http address, and says why', async () => {
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'http://192.168.1.5:8080');
    await enterHeader('CF-Access-Client-Secret', 'proxy-secret');
    expect(screen.getByText(/need the server's https:\/\/ address/)).toBeTruthy();
    expect(useSession.getState().pendingProxyHeaders).toBeNull();
  });

  it('asks the typed address with the headers entered for it, and the http fallback without', async () => {
    mockApi.serverInfo
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValueOnce(info());
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'books.example.com');
    await enterHeader('CF-Access-Client-Secret', 'proxy-secret');
    const set = {
      origin: AWAY,
      headers: [{ name: 'CF-Access-Client-Secret', value: 'proxy-secret' }],
    };
    // Bound as the flow moves on, never at each keystroke (fe#295).
    expect(useSession.getState().pendingProxyHeaders).toBeNull();
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText('Found Hearthside')).toBeTruthy();
    expect(mockBases).toEqual([AWAY, 'http://books.example.com']);
    expect(mockProxies).toEqual([set, null]);
    // The field now shows the http address; the headers stay bound to the https one.
    expect(screen.getByLabelText('Server address').props.value).toBe('http://books.example.com');
    expect(useSession.getState().pendingProxyHeaders).toEqual(set);
  });

  it("pairs a scanned code for the headers' address with them, and keeps them with the connection", async () => {
    const set = { origin: AWAY, headers: [{ name: 'X-Auth', value: 'proxy-secret' }] };
    useSession.setState({ pendingProxyHeaders: set });
    mockParams = { token: 'tok', server: AWAY };
    mockApi.exchange.mockResolvedValue({ token: 'session', server_id: 'srv-1', user });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockBases).toEqual([AWAY]);
    expect(mockProxies).toEqual([set]);
    // Kept as the address's set, not as the connection's (fe#295).
    expect(useSession.getState().proxySets).toEqual({ [AWAY]: set });
  });

  it('pairs a code for another server without them', async () => {
    const set = { origin: AWAY, headers: [{ name: 'X-Auth', value: 'proxy-secret' }] };
    useSession.setState({ pendingProxyHeaders: set });
    mockParams = { token: 'tok', server: 'https://other.example.com' };
    mockApi.exchange.mockResolvedValue({ token: 'session', server_id: 'srv-2', user });
    mockApi.serverInfo.mockResolvedValue(info({ server_id: 'srv-2' }));
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockBases).toEqual(['https://other.example.com']);
    expect(mockProxies).toEqual([null]);
    expect(useSession.getState().proxySets).toEqual({});
  });

  // fe#295: a set outlives every sign-out. With nobody signed in through its address the
  // Account page no longer shows it: here it is seen (never its values) and removed.
  it('shows the set kept for the typed address while nobody is signed in there, and removes it after asking', async () => {
    const kept = { origin: AWAY, headers: [{ name: 'X-Auth', value: 'proxy-secret' }] };
    await useSession.getState().setProxySet(AWAY, kept);
    await mountWithPortal(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), AWAY);
    await fireEvent.press(screen.getByTestId('proxy-headers-toggle'));
    expect(
      within(screen.getByTestId('proxy-headers-kept')).getByText(
        `1 proxy header is sent with requests to ${AWAY}.`,
      ),
    ).toBeTruthy();
    expect(screen.queryByText('proxy-secret')).toBeNull();
    await fireEvent.press(screen.getByTestId('proxy-headers-kept-remove'));
    expect(screen.getByText('Remove the proxy headers?')).toBeTruthy();
    await fireEvent.press(screen.getAllByText('Remove headers').at(-1)!);
    await waitFor(() => expect(useSession.getState().proxySets).toEqual({}));
    expect(screen.queryByTestId('proxy-headers-kept')).toBeNull();
  });

  it('leaves a set someone is signed in through to their Account page, and one typed over it unsaid', async () => {
    const kept = { origin: AWAY, headers: [{ name: 'X-Auth', value: 'proxy-secret' }] };
    await useSession.getState().setProxySet(AWAY, kept);
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), AWAY);
    await fireEvent.press(screen.getByTestId('proxy-headers-toggle'));
    expect(screen.getByTestId('proxy-headers-kept')).toBeTruthy();
    // Typed for this address: those go with the flow now, not the kept ones.
    await fireEvent.changeText(screen.getByTestId('proxy-headers-editor-name'), 'X-New');
    await fireEvent.changeText(screen.getByTestId('proxy-headers-editor-value'), 'v');
    expect(screen.queryByTestId('proxy-headers-kept')).toBeNull();
    await fireEvent.changeText(screen.getByTestId('proxy-headers-editor-value'), '');
    expect(screen.getByTestId('proxy-headers-kept')).toBeTruthy();
    await act(async () => {
      useSession.setState({
        connections: [
          { id: 'srv-9.1', serverId: 'srv-9', serverUrl: HOME, name: 'N', token: 't', user: {} },
        ].map((c) => ({ ...c, addresses: { away: AWAY } })) as never,
      });
    });
    expect(screen.queryByTestId('proxy-headers-kept')).toBeNull();
  });

  it('takes up the headers the flow holds when the scanner hands a code back (a new screen)', async () => {
    const set = { origin: AWAY, headers: [{ name: 'X-Auth', value: 'proxy-secret' }] };
    useSession.setState({ pendingProxyHeaders: set });
    await render(<ConnectStart />);
    expect(screen.getByTestId('proxy-headers-section')).toBeTruthy();
    expect(screen.getByTestId('proxy-headers-editor-value').props.value).toBe('');
    expect(screen.queryByText('proxy-secret')).toBeNull();
    expect(useSession.getState().pendingProxyHeaders).toEqual(set);
  });

  it('never shows a value, says what is wrong with a row, and keeps them when closed', async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), AWAY);
    await enterHeader('Authorization', 'proxy-secret');
    expect(screen.getByTestId('proxy-headers-editor-value').props.secureTextEntry).toBe(true);
    expect(screen.queryByText('proxy-secret')).toBeNull();
    expect(screen.getByText('The app sends Authorization itself.')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('proxy-headers-editor-name'), 'X-Auth');
    expect(screen.queryByTestId('proxy-headers-held')).toBeNull();
    // Closed, not dropped (fe#295): it says what is held, and the flow still sends it.
    await fireEvent.press(screen.getByTestId('proxy-headers-toggle'));
    expect(screen.getByTestId('proxy-headers-held')).toBeTruthy();
    expect(screen.queryByText('proxy-secret')).toBeNull();
    await fireEvent.press(screen.getByText('Continue'));
    expect(await screen.findByText('Found Hearthside')).toBeTruthy();
    expect(useSession.getState().pendingProxyHeaders?.headers).toEqual([
      { name: 'X-Auth', value: 'proxy-secret' },
    ]);
    expect(mockProxies).toEqual([useSession.getState().pendingProxyHeaders]);
  });

  it('a demo again with no set of its own keeps the set the demo session got in on', async () => {
    const set = { origin: AWAY, headers: [{ name: 'X-Auth', value: 'proxy-secret' }] };
    const { setSession } = useSession.getState();
    await setSession({ serverUrl: AWAY, serverId: 'srv-1', token: 't1', user, proxyHeaders: set });
    await setSession(
      { serverUrl: AWAY, serverId: 'srv-demo', token: 'old', user, proxyHeaders: null },
      { makeDefault: false },
    );
    mockApi.serverInfo.mockResolvedValue(info({ demo: { enabled: true } }));
    mockApi.demoSession.mockResolvedValue({ token: 'demo', server_id: 'srv-demo', user });
    await render(<ConnectStart />);
    await fireEvent.changeText(screen.getByLabelText('Server address'), AWAY);
    await fireEvent.press(screen.getByText('Continue'));
    await fireEvent.press(await screen.findByText('Try the demo'));
    const demo = () => useSession.getState().connections.find((c) => c.id === 'srv-demo.1');
    // Not the first connection: the flow leaves onboarding (no `replace`), with no error.
    await waitFor(() => expect(demo()?.token).toBe('demo'));
    expect(useSession.getState().proxySets).toEqual({ [AWAY]: set });
    expect(screen.queryByText(/Could not (start|reach) the demo/)).toBeNull();
  });

  it('follows the address: headers entered before it are for the address typed', async () => {
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await enterHeader('X-Auth', 'v');
    expect(screen.getByText(/Enter the server's https address first/)).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText('Server address'), 'other.example.com');
    expect(screen.queryByText(/Enter the server's https address first/)).toBeNull();
    expect(useSession.getState().pendingProxyHeaders).toBeNull();
    await fireEvent.press(screen.getByText('Continue'));
    expect(useSession.getState().pendingProxyHeaders?.origin).toBe('https://other.example.com');
  });

  // fe#295: a reconnect with headers typed but no address binds them to the server's paired
  // address, never to the home address its probe may pick.
  it("binds headers typed with no address to the reconnect's paired address", async () => {
    await remember({
      serverId: 'srv-1',
      serverUrl: AWAY,
      name: 'Hearthside',
      addresses: { home: HOME, away: AWAY },
    });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await enterHeader('X-Auth', 'v');
    await fireEvent.press(await screen.findByLabelText('Reconnect to Hearthside'));
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(useSession.getState().pendingProxyHeaders).toEqual({
      origin: AWAY,
      headers: [{ name: 'X-Auth', value: 'v' }],
    });
    // The home address answered: asked without them.
    expect(mockBases[0]).toBe(HOME);
    expect(mockProxies[0]).toBeNull();
  });
});

// Single sign-on (server#235): the server lands the browser on its player's
// `/web/connect?oidc=1` with the finished sign-in in a cookie, and the screen trades it for a
// session at once, as a pairing link's token is exchanged.
describe("a single sign-on's return (?oidc=1)", () => {
  const ORIGIN = 'https://books.example.com';
  beforeEach(() => {
    Platform.OS = 'web';
    mockServed = ORIGIN;
    mockParams = { oidc: '1' };
  });

  it('finishes it on its own server, names the server, and takes ?oidc=1 off the address', async () => {
    mockApi.oidcFinish.mockResolvedValue({
      token: 'session',
      server_id: 'srv-1',
      user,
      addresses: { away: ORIGIN },
    });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockNavSetParams).toHaveBeenCalledWith({ oidc: undefined, flow: undefined });
    // No failure backstop on the way to "Your library is ready.".
    expect(mockSetParams).not.toHaveBeenCalled();
    expect(mockApi.oidcFinish).toHaveBeenCalledTimes(1);
    // No pass waits on it: no tag for the server to hold the sign-in to.
    expect(mockApi.oidcFinish).toHaveBeenCalledWith('Test device', undefined, undefined);
    expect(mockApi.exchange).not.toHaveBeenCalled();
    expect(new Set(mockBases)).toEqual(new Set([ORIGIN]));
    expect(conn()).toMatchObject({
      id: 'srv-1.1',
      serverUrl: ORIGIN,
      name: 'Hearthside',
      token: 'session',
    });
    expect(mockReplace).toHaveBeenCalledWith({
      pathname: '/connect/ready',
      params: { connection: 'srv-1.1' },
    });
    // Kept: the screen was up to take it.
    expect(mockApi.logout).not.toHaveBeenCalled();
  });

  // server#406: the flow its return named, so the sign-in it takes is this tab's own; none
  // for anything that can be no key.
  it.each([
    ['aZ09-_aZ09-_aZ09', 'aZ09-_aZ09-_aZ09'],
    ['aZ09/aZ09.aZ09+a', undefined],
  ])('finishes a return naming flow %s with flow %s', async (flow, sent) => {
    mockParams = { oidc: '1', flow };
    mockApi.oidcFinish.mockResolvedValue({ token: 'session', server_id: 'srv-1', user });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockApi.oidcFinish).toHaveBeenCalledWith('Test device', undefined, sent);
    expect(mockNavSetParams).toHaveBeenCalledWith({ oidc: undefined, flow: undefined });
  });

  it('ends on the book the flow was opening before the trip (fe#310)', async () => {
    // What the connect layout put back from this tab's storage as the page loaded.
    resumeOidcIntent(
      { newPerson: false, grownUpFromKids: false, book: { libraryId: 2, path: 'Austen/Emma' } },
      jest.fn(),
    );
    mockApi.oidcFinish.mockResolvedValue({ token: 'session', server_id: 'srv-1', user });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() =>
      expect(mockDismissTo).toHaveBeenCalledWith({
        pathname: '/book/[libraryId]',
        params: { libraryId: '2', connection: 'srv-1.1', path: 'Austen/Emma' },
      }),
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  // A grown-up's "Add someone" from kids mode that left for the provider: the pass waits on
  // this finish (`oidc-intent.ts`), with kids mode held back by the connect layout meanwhile.
  describe("with a grown-up's pass through kids mode waiting on it", () => {
    const settled = jest.fn();
    // The tag the trip left with (audiosilo#202): only its own finish echoes it.
    const tag = 'ab'.repeat(32);
    beforeEach(() => {
      settled.mockClear();
      seedProfile({ kids: true });
      expect(resumeOidcIntent({ newPerson: true, grownUpFromKids: true, tag }, settled)).toBe(true);
    });
    afterEach(async () => {
      dropOidcIntent();
      endConnectFlow();
      // The screen is still up: it reads the profiles.
      await act(async () => resetProfilesForTests());
    });

    it("gives the pass back once the server answered with a session echoing the trip's tag", async () => {
      let passAtStore: boolean | null = null;
      const { setSession } = useSession.getState();
      useSession.setState({
        setSession: jest.fn(async () => {
          passAtStore = kidsConnectAllowed();
          throw new Error('stop here');
        }),
      });
      mockApi.oidcFinish.mockResolvedValue({
        token: 'session',
        server_id: 'srv-1',
        user,
        intent: tag,
      });
      mockApi.serverInfo.mockResolvedValue(info());
      mockApi.logout.mockResolvedValue(undefined);
      try {
        expect(kidsConnectAllowed()).toBe(false);
        await render(<ConnectStart />);
        await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
        // Back before the sign-in is stored.
        await waitFor(() => expect(passAtStore).toBe(true));
        expect(kidsConnectAllowed()).toBe(true);
        expect(mockToast).not.toHaveBeenCalled();
        // The finish named the tag the pass expects, for the server to refuse any other.
        expect(mockApi.oidcFinish).toHaveBeenCalledWith('Test device', tag, undefined);
      } finally {
        useSession.setState({ setSession });
      }
    });

    it('gives none when there is no sign-in to finish (the address typed after a trip abandoned at the provider), and shows nothing of the flow', async () => {
      mockApi.oidcFinish.mockRejectedValue(new ApiError(401, 'x', 'oidc_no_sign_in'));
      mockApi.serverInfo.mockResolvedValue(info());
      await render(<ConnectStart />);
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      // Denied: no pass, so kids mode takes the flow back (the layout); the reason goes over it.
      expect(kidsConnectAllowed()).toBe(false);
      expect(mockToast).toHaveBeenCalledWith({
        title: "There's no sign-in to finish in this browser. Sign in again.",
      });
      // Nothing of the flow for a child: no card, no Sign in, no address field.
      expect(screen.queryByText('Found Hearthside')).toBeNull();
      expect(screen.queryByText('Sign in')).toBeNull();
      expect(screen.queryByLabelText('Server address')).toBeNull();
      expect(mockSetParams).not.toHaveBeenCalled();
      expect(mockApi.serverInfo).toHaveBeenCalledTimes(1);
      expect(useSession.getState().connections).toEqual([]);
    });

    // audiosilo#202: the server's start URL typed in this tab while the provider is still
    // signed in finishes a sign-in, but never this trip's: the server refuses it for the tag
    // the finish names, and makes no session.
    it('gives none when the server refuses the sign-in as another trip (403 oidc_intent_mismatch), with nothing to sign out', async () => {
      mockApi.oidcFinish.mockRejectedValue(new ApiError(403, 'x', 'oidc_intent_mismatch'));
      mockApi.serverInfo.mockResolvedValue(info());
      await render(<ConnectStart />);
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      expect(mockApi.oidcFinish).toHaveBeenCalledWith('Test device', tag, undefined);
      // Denied: no pass, so kids mode takes the flow back (the layout); the reason goes over it.
      expect(kidsConnectAllowed()).toBe(false);
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mockToast).toHaveBeenCalledWith({
        title:
          "That sign-in wasn't the one started on this device, so it wasn't kept. Sign in again.",
      });
      // No session was made: nothing stored, nothing to sign out.
      expect(mockApi.logout).not.toHaveBeenCalled();
      expect(useSession.getState().connections).toEqual([]);
      expect(screen.queryByText('Found Hearthside')).toBeNull();
      expect(mockSetParams).not.toHaveBeenCalled();
    });

    // A server with single sign-on from before the tag takes no field it doesn't know in a
    // body: it refuses the finish that names one, and signing in again would end the same way.
    it('gives none when a server from before the tag refuses the request (400), and says the server needs updating', async () => {
      mockApi.oidcFinish.mockRejectedValue(new ApiError(400, 'invalid request'));
      mockApi.serverInfo.mockResolvedValue(info());
      await render(<ConnectStart />);
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      expect(mockApi.oidcFinish).toHaveBeenCalledWith('Test device', tag, undefined);
      expect(kidsConnectAllowed()).toBe(false);
      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mockToast).toHaveBeenCalledWith({
        title:
          "This server needs updating before single sign-on can add someone from kids mode, so the sign-in wasn't kept. Update the server, or sign in another way.",
      });
      // No session was made: nothing stored, nothing to sign out.
      expect(mockApi.logout).not.toHaveBeenCalled();
      expect(useSession.getState().connections).toEqual([]);
      expect(screen.queryByText('Found Hearthside')).toBeNull();
    });

    // The layout holds kids mode back for the return's own screen only. A first step that is
    // no return (the two disagreeing on the address) finishes nothing, so nothing would ever
    // answer the pass: it is refused as the screen opens, and kids mode takes the flow back.
    it('refuses the pass at once on a first step that is no return', async () => {
      mockParams = { oidc: '1', token: 'tok' };
      mockApi.exchange.mockRejectedValue(new ApiError(401, 'x'));
      mockApi.serverInfo.mockResolvedValue(info());
      await render(<ConnectStart />);
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      expect(kidsConnectAllowed()).toBe(false);
      expect(mockApi.oidcFinish).not.toHaveBeenCalled();
    });

    // A session without the echo all the same (no server of ours answers so): it can't be
    // told from the start URL typed in the tab, so none is kept.
    it.each([
      ['no tag (a server before the tag)', {}],
      ["another trip's tag", { intent: 'cd'.repeat(32) }],
    ])(
      'gives none for a session with %s from a server that ignored the tag sent, signs it out again, and says the server needs updating',
      async (_, echoed) => {
        mockApi.oidcFinish.mockResolvedValue({
          token: 'session',
          server_id: 'srv-1',
          user,
          ...echoed,
        });
        mockApi.serverInfo.mockResolvedValue(info());
        mockApi.logout.mockResolvedValue(undefined);
        await render(<ConnectStart />);
        await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
        expect(mockApi.oidcFinish).toHaveBeenCalledWith('Test device', tag, undefined);
        // Denied: no pass, the session not kept, and the reason over kids mode. Not "Sign in
        // again": it would end the same way.
        expect(kidsConnectAllowed()).toBe(false);
        await waitFor(() => expect(mockApi.logout).toHaveBeenCalledTimes(1));
        expect(mockToast).toHaveBeenCalledTimes(1);
        expect(mockToast).toHaveBeenCalledWith({
          title:
            "This server needs updating before single sign-on can add someone from kids mode, so the sign-in wasn't kept. Update the server, or sign in another way.",
        });
        expect(useSession.getState().connections).toEqual([]);
        expect(screen.queryByText('Found Hearthside')).toBeNull();
        expect(mockSetParams).not.toHaveBeenCalled();
      },
    );

    it('sends no tag for a pass that left with none (an older build of the player), and keeps no session', async () => {
      dropOidcIntent();
      settled.mockClear();
      expect(resumeOidcIntent({ newPerson: true, grownUpFromKids: true }, settled)).toBe(true);
      mockApi.oidcFinish.mockResolvedValue({ token: 'session', server_id: 'srv-1', user });
      mockApi.serverInfo.mockResolvedValue(info());
      mockApi.logout.mockResolvedValue(undefined);
      await render(<ConnectStart />);
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      expect(mockApi.oidcFinish).toHaveBeenCalledWith('Test device', undefined, undefined);
      expect(kidsConnectAllowed()).toBe(false);
      await waitFor(() => expect(mockApi.logout).toHaveBeenCalledTimes(1));
      expect(mockToast).toHaveBeenCalledWith({
        title:
          "That sign-in wasn't the one started on this device, so it wasn't kept. Sign in again.",
      });
      expect(useSession.getState().connections).toEqual([]);
    });
  });

  // A reconnect banner's sign-in through single sign-on, on a server reset at a home address
  // (fe#298): only the sign-in that names the dead connection retires it there, and the name
  // comes back from this tab's own intent, never from the address.
  describe('re-pairing a connection to a server reset at a home address', () => {
    const mine = { ...old('srv-old.1'), user };
    const theirs = { ...old('srv-old.2'), user: { ...user, id: 2, username: 'sam' } };
    function old(id: string) {
      return { id, serverId: 'srv-old', name: 'Hearthside', serverUrl: HOME, token: 'dead' };
    }
    const ids = () => useSession.getState().connections.map((c) => c.id);
    beforeEach(() => {
      mockServed = HOME;
      useSession.setState({ status: 'authenticated', connections: [mine, theirs] as never });
      useProfiles.setState({
        profiles: [
          { id: 'p', name: 'Chris', connectionIds: ['srv-old.1'] },
          { id: 'q', name: 'Sam', connectionIds: ['srv-old.2'] },
        ],
        activeProfileId: 'p',
        hydrated: true,
      });
      mockApi.oidcFinish.mockResolvedValue({ token: 'session', server_id: 'srv-2', user });
      mockApi.serverInfo.mockResolvedValue(info({ server_id: 'srv-2' }));
      mockApi.logout.mockResolvedValue(undefined);
    });
    afterEach(async () => {
      dropOidcIntent();
      await act(async () => resetProfilesForTests());
    });
    const resume = (server: string) =>
      resumeOidcIntent(
        {
          newPerson: false,
          grownUpFromKids: false,
          reconnect: { server, reconnectId: 'srv-old.1' },
        },
        jest.fn(),
      );

    it('replaces the dead connection it left with, and no one else', async () => {
      resume(HOME);
      await render(<ConnectStart />);
      await waitFor(() => expect(ids()).toContain('srv-2.1'));
      // No duplicate: the dead one is gone, the other person's stays.
      expect(ids().sort()).toEqual(['srv-2.1', 'srv-old.2']);
      expect(useSession.getState().connections.find((c) => c.id === 'srv-2.1')).toMatchObject({
        token: 'session',
        serverUrl: HOME,
      });
    });

    it("finishes at the home address without another address's proxy headers", async () => {
      const set = { origin: AWAY, headers: [{ name: 'X-Auth', value: 'sams-secret' }] };
      useSession.setState({ proxySets: { [AWAY]: set } });
      resume(HOME);
      await render(<ConnectStart />);
      await waitFor(() => expect(ids()).toContain('srv-2.1'));
      // The finish's client, the first one built: no set is kept for the home address.
      expect(mockProxies[0]).toBeNull();
      // The set stays its own address's (fe#295).
      expect(useSession.getState().proxySets).toEqual({ [AWAY]: set });
    });

    it.each([
      // fe#298: only this tab's own intent names it.
      ['a ?reconnect= in the address', () => (mockParams = { oidc: '1', reconnect: 'srv-old.1' })],
      [
        'a reconnect that signed in through another address',
        () => resume('http://192.168.1.21:8080'),
      ],
    ])('replaces nothing for %s', async (_, arrange) => {
      arrange();
      await render(<ConnectStart />);
      await waitFor(() => expect(ids()).toContain('srv-2.1'));
      expect(ids().sort()).toEqual(['srv-2.1', 'srv-old.1', 'srv-old.2']);
    });

    it('replaces nothing when the finish fails, and the reconnect is spent', async () => {
      resume(HOME);
      mockApi.oidcFinish.mockRejectedValue(new ApiError(401, 'x', 'oidc_no_sign_in'));
      await render(<ConnectStart />);
      await waitFor(() =>
        expect(
          screen.getByText("There's no sign-in to finish in this browser. Sign in again."),
        ).toBeTruthy(),
      );
      expect(ids()).toEqual(['srv-old.1', 'srv-old.2']);
      expect(takeOidcResumed(HOME).reconnectId).toBeUndefined();
    });
  });

  it('signs out, never keeps, a session that answers once the screen has gone (fe#310)', async () => {
    let answer!: (v: unknown) => void;
    mockApi.oidcFinish.mockReturnValue(new Promise((r) => (answer = r)));
    mockApi.logout.mockResolvedValue(undefined);
    const view = await render(<ConnectStart />);
    await view.unmount();
    await act(async () => answer({ token: 'session', server_id: 'srv-1', user }));
    await waitFor(() => expect(mockApi.logout).toHaveBeenCalledTimes(1));
    expect(useSession.getState().connections).toEqual([]);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('says "Connecting" while it finishes, never the address field', async () => {
    mockApi.oidcFinish.mockReturnValue(new Promise(() => {}));
    await render(<ConnectStart />);
    expect(screen.getByText('Connecting your device…')).toBeTruthy();
    expect(screen.queryByLabelText('Server address')).toBeNull();
    expect(screen.queryByText('Found Hearthside')).toBeNull();
  });

  // A page load: the screen's first effects run before its navigators listen, when a
  // router's `setParams` reaches nothing and the address kept `?oidc=1` for every reload.
  it("takes ?oidc=1 off through the screen's own navigation as it mounts", async () => {
    mockApi.oidcFinish.mockReturnValue(new Promise(() => {}));
    await render(<ConnectStart />);
    // Strictly: `toHaveBeenCalledWith` takes a param left out for one set to undefined, and
    // one left out stays on the address.
    expect(mockNavSetParams.mock.calls).toStrictEqual([[{ oidc: undefined, flow: undefined }]]);
    expect(mockNavSetParams.mock.invocationCallOrder[0]).toBeLessThan(
      mockApi.oidcFinish.mock.invocationCallOrder[0],
    );
    expect(mockSetParams).not.toHaveBeenCalled();
  });

  it('leaves the address alone when it fails after the screen has gone', async () => {
    let reject!: (e: unknown) => void;
    mockApi.oidcFinish.mockReturnValue(new Promise((_, r) => (reject = r)));
    const view = await render(<ConnectStart />);
    await view.unmount();
    await act(async () => reject(new ApiError(401, 'x', 'oidc_no_sign_in')));
    expect(mockNavSetParams).toHaveBeenCalledTimes(1);
    expect(mockSetParams).not.toHaveBeenCalled();
  });

  it.each([
    [
      'no sign-in to finish in this browser',
      new ApiError(401, 'x', 'oidc_no_sign_in'),
      "There's no sign-in to finish in this browser. Sign in again.",
    ],
    [
      'a sign-in that expired or was used',
      new ApiError(401, 'x', 'oidc_sign_in_expired'),
      'That sign-in expired or was already used. Sign in again.',
    ],
    [
      'a request the server refused',
      new ApiError(400, 'invalid request'),
      "Signing in didn't finish. Sign in again.",
    ],
  ])("says why on its own server's card for %s, once", async (_, error, words) => {
    mockApi.oidcFinish.mockRejectedValue(error);
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
    expect(screen.getByText(words)).toBeTruthy();
    // Its strip queued before the finish went out (a reload can't try it again), and again
    // through the router once it failed (strictly, as above: each names both params).
    expect(mockNavSetParams.mock.calls).toStrictEqual([[{ oidc: undefined, flow: undefined }]]);
    expect(mockSetParams.mock.calls).toStrictEqual([[{ oidc: undefined, flow: undefined }]]);
    expect(mockApi.oidcFinish).toHaveBeenCalledTimes(1);
    expect(useSession.getState().connections).toEqual([]);
    expect(mockReplace).not.toHaveBeenCalled();
    // A refused sign-in has no Try again (`oidcRetryWait`).
    expect(screen.queryByTestId('oidc-try-again')).toBeNull();
    // Sign in again from the card: the reason goes with it, so Back from the sign-in step
    // finds the card without it.
    await fireEvent.press(screen.getByText('Sign in'));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/connect/sign-in',
      params: { serverName: 'Hearthside' },
    });
    expect(screen.queryByText(words)).toBeNull();
  });

  it('drops the reason when a pasted invite link goes on to the sign-in step', async () => {
    const words = "There's no sign-in to finish in this browser. Sign in again.";
    mockApi.oidcFinish.mockRejectedValue(new ApiError(401, 'x', 'oidc_no_sign_in'));
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(screen.getByText('Found Hearthside')).toBeTruthy());
    expect(screen.getByText(words)).toBeTruthy();
    await fireEvent.press(screen.getByText('I have a pairing link'));
    await fireEvent.changeText(
      screen.getByLabelText('Pairing link'),
      `${ORIGIN}/connect#code=ABCD-EFGH-JKMN-PQRS`,
    );
    await fireEvent.press(screen.getByText('Connect'));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/connect/sign-in'));
    expect(screen.queryByText(words)).toBeNull();
  });

  // The server keeps the sign-in (its done cookie) on no answer, a 5xx and a 429 (server#406),
  // so the screen offers the same finish again, from memory: the address it came back on
  // never sends it again.
  describe('with Try again for a sign-in the server kept', () => {
    const FLOW = 'aZ09-_aZ09-_aZ09';
    beforeEach(() => {
      mockParams = { oidc: '1', flow: FLOW };
      mockApi.serverInfo.mockResolvedValue(info());
    });

    it.each([
      ['a 500', new ApiError(500, 'boom'), "The server couldn't finish signing you in. Try again."],
      [
        'no answer',
        new TypeError('Failed to fetch'),
        'Could not reach the server to finish signing in. Check your connection and try again.',
      ],
    ])('finishes on Try again after %s, naming the same flow', async (_, error, words) => {
      mockApi.oidcFinish
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce({ token: 'session', server_id: 'srv-1', user });
      await render(<ConnectStart />);
      await waitFor(() => expect(screen.getByText(words)).toBeTruthy());
      expect(screen.getByText('Found Hearthside')).toBeTruthy();
      expect(mockReplace).not.toHaveBeenCalled();
      await fireEvent.press(screen.getByTestId('oidc-try-again'));
      await waitFor(() =>
        expect(mockReplace).toHaveBeenCalledWith({
          pathname: '/connect/ready',
          params: { connection: 'srv-1.1' },
        }),
      );
      expect(mockApi.oidcFinish.mock.calls).toEqual([
        ['Test device', undefined, FLOW],
        ['Test device', undefined, FLOW],
      ]);
      expect(conn()).toMatchObject({ id: 'srv-1.1', token: 'session' });
      // The params left the address once each way, before the first finish: the retry put
      // nothing back.
      expect(mockNavSetParams.mock.calls).toStrictEqual([[{ oidc: undefined, flow: undefined }]]);
      expect(mockSetParams.mock.calls).toStrictEqual([[{ oidc: undefined, flow: undefined }]]);
    });

    it('offers no Try again once the server refuses the sign-in (401), only Sign in again', async () => {
      mockApi.oidcFinish
        .mockRejectedValueOnce(new ApiError(500, 'boom'))
        .mockRejectedValueOnce(new ApiError(401, 'x', 'oidc_sign_in_expired'));
      await render(<ConnectStart />);
      await waitFor(() => expect(screen.getByTestId('oidc-try-again')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('oidc-try-again'));
      await waitFor(() =>
        expect(
          screen.getByText('That sign-in expired or was already used. Sign in again.'),
        ).toBeTruthy(),
      );
      expect(screen.queryByTestId('oidc-try-again')).toBeNull();
      expect(screen.getByText('Sign in')).toBeTruthy();
      expect(mockApi.oidcFinish).toHaveBeenCalledTimes(2);
      expect(useSession.getState().connections).toEqual([]);
    });

    // The screen stays under the flow a password sign-in finishes on (back from "Your
    // library is ready."): the single sign-on must not be finished there too.
    it('drops Try again once the card leaves for a password sign-in', async () => {
      mockApi.oidcFinish.mockRejectedValueOnce(new ApiError(500, 'boom'));
      await render(<ConnectStart />);
      await waitFor(() => expect(screen.getByTestId('oidc-try-again')).toBeTruthy());
      await fireEvent.press(screen.getByText('Sign in'));
      expect(mockPush).toHaveBeenCalled();
      expect(screen.queryByTestId('oidc-try-again')).toBeNull();
      // Nor its reason, red over the card when Back comes to it (SSO-DONE verify).
      expect(
        screen.queryByText("The server couldn't finish signing you in. Try again."),
      ).toBeNull();
      expect(mockApi.oidcFinish).toHaveBeenCalledTimes(1);
    });

    it("waits out a 429's Retry-After before Try again sends it", async () => {
      jest.useFakeTimers();
      try {
        mockApi.oidcFinish
          .mockRejectedValueOnce(new ApiError(429, 'slow down', undefined, 30))
          .mockResolvedValueOnce({ token: 'session', server_id: 'srv-1', user });
        await render(<ConnectStart />);
        await waitFor(() => expect(screen.getByTestId('oidc-try-again')).toBeTruthy());
        expect(
          screen.getByText('Too many tries from this network. Try again in 30 seconds.'),
        ).toBeTruthy();
        // Not yet: pressed during the wait, it sends nothing.
        await fireEvent.press(screen.getByTestId('oidc-try-again'));
        expect(mockApi.oidcFinish).toHaveBeenCalledTimes(1);
        await act(async () => jest.advanceTimersByTime(30_000));
        // Try again works again, and the words no longer name a wait.
        expect(
          screen.queryByText('Too many tries from this network. Try again in 30 seconds.'),
        ).toBeNull();
        expect(
          screen.getByText('Too many tries from this network. You can try again now.'),
        ).toBeTruthy();
        await fireEvent.press(screen.getByTestId('oidc-try-again'));
        await waitFor(() => expect(mockReplace).toHaveBeenCalled());
        expect(mockApi.oidcFinish).toHaveBeenLastCalledWith('Test device', undefined, FLOW);
      } finally {
        jest.useRealTimers();
      }
    });

    // The wait counts from the failure: a language switch while it runs re-renders the screen
    // but never starts it over.
    it("keeps a 429's wait running across a language switch", async () => {
      jest.useFakeTimers();
      try {
        mockApi.oidcFinish
          .mockRejectedValueOnce(new ApiError(429, 'slow down', undefined, 30))
          .mockResolvedValueOnce({ token: 'session', server_id: 'srv-1', user });
        await render(<ConnectStart />);
        await waitFor(() => expect(screen.getByTestId('oidc-try-again')).toBeTruthy());
        await act(async () => jest.advanceTimersByTime(20_000));
        await act(async () => {
          await switchLanguage('de');
        });
        await act(async () => jest.advanceTimersByTime(10_000));
        await fireEvent.press(screen.getByTestId('oidc-try-again'));
        expect(mockApi.oidcFinish).toHaveBeenCalledTimes(2);
      } finally {
        await act(async () => {
          await switchLanguage('en');
        });
        jest.useRealTimers();
      }
    });

    // The server holds the sign-in for its done cookie's minute from the provider's return
    // (`OIDC_DONE_MS`): past it Try again could only fail, so it goes, and the reason is the
    // refusal's, leaving Sign in again.
    it("drops Try again once the done cookie's minute is over", async () => {
      jest.useFakeTimers();
      try {
        mockApi.oidcFinish.mockRejectedValueOnce(new ApiError(500, 'boom'));
        await render(<ConnectStart />);
        await waitFor(() => expect(screen.getByTestId('oidc-try-again')).toBeTruthy());
        await act(async () => jest.advanceTimersByTime(OIDC_DONE_MS - 1_000));
        expect(screen.getByTestId('oidc-try-again')).toBeTruthy();
        await act(async () => jest.advanceTimersByTime(1_000));
        expect(screen.queryByTestId('oidc-try-again')).toBeNull();
        expect(
          screen.getByText('That sign-in expired or was already used. Sign in again.'),
        ).toBeTruthy();
        expect(screen.getByText('Sign in')).toBeTruthy();
        expect(mockApi.oidcFinish).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    // A Try again pressed near the end of the minute whose answer comes after it: the server
    // holds the sign-in no more, so it reads as expired, not as a server to try again.
    it('says the sign-in expired when a Try again fails just after the minute', async () => {
      jest.useFakeTimers();
      try {
        mockApi.oidcFinish
          .mockRejectedValueOnce(new ApiError(500, 'boom'))
          .mockImplementationOnce(
            () =>
              new Promise((_, reject) =>
                setTimeout(() => reject(new TypeError('Failed to fetch')), 3_000),
              ),
          );
        await render(<ConnectStart />);
        await waitFor(() => expect(screen.getByTestId('oidc-try-again')).toBeTruthy());
        await act(async () => jest.advanceTimersByTime(OIDC_DONE_MS - 2_000));
        await fireEvent.press(screen.getByTestId('oidc-try-again'));
        await act(async () => jest.advanceTimersByTime(3_000));
        await waitFor(() =>
          expect(
            screen.getByText('That sign-in expired or was already used. Sign in again.'),
          ).toBeTruthy(),
        );
        expect(screen.queryByTestId('oidc-try-again')).toBeNull();
        expect(mockApi.oidcFinish).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it("drops a 429's Try again whose wait ends past the done cookie's minute", async () => {
      jest.useFakeTimers();
      try {
        // The first finish takes 40 s to answer: its 30 s wait would end 70 s after the return.
        mockApi.oidcFinish.mockImplementationOnce(
          () =>
            new Promise((_, reject) =>
              setTimeout(() => reject(new ApiError(429, 'slow down', undefined, 30)), 40_000),
            ),
        );
        await render(<ConnectStart />);
        await act(async () => jest.advanceTimersByTime(40_000));
        await waitFor(() =>
          expect(
            screen.getByText('Too many tries from this network. Try again in 30 seconds.'),
          ).toBeTruthy(),
        );
        expect(screen.queryByTestId('oidc-try-again')).toBeNull();
        expect(mockApi.oidcFinish).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps the flow key out of every store and log while it offers Try again', async () => {
      const SecureStore = jest.requireMock('expo-secure-store');
      const kept: unknown[] = [];
      const web = { setItem: jest.fn((...a: unknown[]) => kept.push(a)) };
      const had = { session: globalThis.sessionStorage, local: globalThis.localStorage };
      Object.assign(globalThis, { sessionStorage: web, localStorage: web });
      const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        jest.spyOn(console, m).mockImplementation(() => {}),
      );
      try {
        mockApi.oidcFinish
          .mockRejectedValueOnce(new ApiError(500, 'boom'))
          .mockRejectedValueOnce(new TypeError('Failed to fetch'));
        await render(<ConnectStart />);
        await waitFor(() => expect(screen.getByTestId('oidc-try-again')).toBeTruthy());
        await fireEvent.press(screen.getByTestId('oidc-try-again'));
        await waitFor(() => expect(mockApi.oidcFinish).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.getByTestId('oidc-try-again')).toBeTruthy());
        // Sent with each finish, and nowhere else.
        expect(mockApi.oidcFinish).toHaveBeenLastCalledWith('Test device', undefined, FLOW);
        const written = JSON.stringify([
          (AsyncStorage.setItem as jest.Mock).mock.calls,
          (AsyncStorage.setMany as jest.Mock).mock.calls,
          (SecureStore.setItemAsync as jest.Mock).mock.calls,
          kept,
          logs.map((l) => l.mock.calls),
        ]);
        expect(written).not.toContain(FLOW);
      } finally {
        Object.assign(globalThis, { sessionStorage: had.session, localStorage: had.local });
        logs.forEach((l) => l.mockRestore());
      }
    });
  });

  it('offers no Try again to a pass through kids mode it refused', async () => {
    seedProfile({ kids: true });
    const settled = jest.fn();
    resumeOidcIntent({ newPerson: true, grownUpFromKids: true, tag: 'ab'.repeat(32) }, settled);
    try {
      mockApi.oidcFinish.mockRejectedValue(new ApiError(500, 'boom'));
      mockApi.serverInfo.mockResolvedValue(info());
      await render(<ConnectStart />);
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      expect(mockToast).toHaveBeenCalledWith({ title: "Signing in didn't finish. Sign in again." });
      expect(screen.queryByTestId('oidc-try-again')).toBeNull();
      expect(kidsConnectAllowed()).toBe(false);
    } finally {
      dropOidcIntent();
      endConnectFlow();
      await act(async () => resetProfilesForTests());
    }
  });

  it("says a session this device couldn't keep is spent, and signs it out", async () => {
    mockApi.oidcFinish.mockResolvedValue({ token: 'session', server_id: 'srv-1', user });
    mockApi.serverInfo.mockResolvedValue(info());
    mockApi.logout.mockResolvedValue(undefined);
    const { setSession } = useSession.getState();
    useSession.setState({ setSession: jest.fn().mockRejectedValue(new Error('disk full')) });
    try {
      await render(<ConnectStart />);
      await waitFor(() =>
        expect(
          screen.getByText(
            "You signed in, but this device couldn't keep the sign-in. Sign in again.",
          ),
        ).toBeTruthy(),
      );
      // Nothing holds it: it would stay on the server as a device.
      expect(mockApi.logout).toHaveBeenCalledTimes(1);
    } finally {
      useSession.setState({ setSession });
    }
  });

  it.each([
    ['in the app', 'ios'],
    ['under the Metro dev server (not the server)', 'web'],
  ])('is not finished %s (no served origin)', async (_, os) => {
    Platform.OS = os as typeof Platform.OS;
    mockServed = null;
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    expect(mockApi.oidcFinish).not.toHaveBeenCalled();
    expect(mockNavSetParams).not.toHaveBeenCalled();
    expect(mockSetParams).not.toHaveBeenCalled();
  });

  it('leaves a pairing link to pair when both are in the address', async () => {
    mockParams = { oidc: '1', token: 'tok' };
    mockApi.exchange.mockResolvedValue({ token: 'session', server_id: 'srv-1', user });
    mockApi.serverInfo.mockResolvedValue(info());
    await render(<ConnectStart />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(mockApi.exchange).toHaveBeenCalledWith('tok', 'Test device', expect.any(String));
    expect(mockApi.oidcFinish).not.toHaveBeenCalled();
  });
});
