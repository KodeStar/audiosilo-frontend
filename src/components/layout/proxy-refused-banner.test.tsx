import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Platform } from 'react-native';

import { noteProxyAnswer, resetProxyRefusalsForTests } from '@/api/proxy-refusal';
import type { User } from '@/api/types';
import { resetProfilesForTests } from '@/stores/profiles';
import { useSession } from '@/stores/session';

import { onAccountPage, ProxyRefusedBanner } from './proxy-refused-banner';

const mockPush = jest.fn();
jest.mock('@/lib/open', () => ({ pushInShell: (h: unknown) => mockPush(h) }));
const mockRouterPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (to: unknown) => mockRouterPush(to) } }));
let mockLayout: 'phone' | 'tablet' = 'tablet';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));
// Each icon by its name, so a test can tell whether the chevron is drawn.
jest.mock('@/components/ui/icon', () => {
  const { createElement } = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  return { Icon: ({ name }: { name: string }) => createElement(View, { testID: `icon-${name}` }) };
});

const user: User = {
  id: 1,
  username: 'chris',
  role: 'user',
  disabled: false,
  has_password: true,
  has_recovery: false,
};
const kid: User = { ...user, id: 12, username: 'evie', member_kind: 'kid' };
const AWAY = 'https://books.example.com';

async function signIn(who: User) {
  await useSession.getState().setSession({
    serverUrl: AWAY,
    serverId: 'srv-1',
    token: `tok-${who.id}`,
    user: who,
    name: 'Hearthside',
  });
}

beforeEach(async () => {
  mockLayout = 'tablet';
  resetProfilesForTests();
  resetProxyRefusalsForTests();
  mockPush.mockClear();
  mockRouterPush.mockClear();
  await AsyncStorage.clear();
  useSession.setState({
    status: 'unauthenticated',
    connections: [],
    defaultConnectionId: null,
    proxySets: {},
    signInProxySets: {},
  });
});

it('shows nothing while no proxy turns a connection away', async () => {
  await signIn(user);
  await render(<ProxyRefusedBanner />);
  expect(screen.queryByTestId('proxy-refused-banner')).toBeNull();
});

describe('in a browser', () => {
  const reload = jest.fn();
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location');

  beforeEach(() => {
    jest.replaceProperty(Platform, 'OS', 'web');
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { origin: AWAY, reload },
    });
    reload.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (location) Object.defineProperty(globalThis, 'location', location);
    else delete (globalThis as { location?: unknown }).location;
  });

  it('reloads from the banner and its edges, and keeps Sign in again as a separate 401 action', async () => {
    await signIn(user);
    noteProxyAnswer('srv-1.1', 401);
    await render(<ProxyRefusedBanner />);
    const banner = screen.getByRole('button', {
      name: 'The sign-in proxy for Hearthside turned this browser away: sign in to it in this browser, then reload',
    });
    expect(banner.props.accessibilityHint).toBe('Reloads this page');
    await fireEvent.press(banner);
    await fireEvent.press(screen.getByTestId('proxy-refused-strip'));
    expect(reload).toHaveBeenCalledTimes(2);
    await fireEvent.press(screen.getByLabelText('Sign in again to Hearthside'));
    await waitFor(() =>
      expect(mockRouterPush).toHaveBeenCalledWith({
        pathname: '/connect/sign-in',
        params: { serverName: 'Hearthside' },
      }),
    );
    expect(reload).toHaveBeenCalledTimes(2);
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('lets a kid reload with a grown-up even when the proxy headers belong to a full account', async () => {
    await signIn(user);
    await signIn(kid);
    noteProxyAnswer('srv-1.12', 403);
    await render(<ProxyRefusedBanner />);
    await fireEvent.press(
      screen.getByRole('button', {
        name: 'Ask a grown-up to sign in to the proxy for Hearthside in this browser, then reload.',
      }),
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign in again')).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('lets a demo account reload without offering Sign in again', async () => {
    await signIn({ ...user, is_demo: true });
    noteProxyAnswer('srv-1.1', 401);
    await render(<ProxyRefusedBanner />);
    await fireEvent.press(screen.getByRole('button', { name: /sign in to it in this browser/ }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Sign in again')).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
  });
});

it("says the proxy turned the device away and opens the connection's Account, until a request gets through", async () => {
  await signIn(user);
  noteProxyAnswer('srv-1.1', 401);
  await render(<ProxyRefusedBanner />);
  expect(
    screen.getByText(
      'The sign-in proxy for Hearthside turned this device away: update the proxy headers in Account',
    ),
  ).toBeTruthy();
  await fireEvent.press(screen.getByTestId('proxy-refused-banner'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/account',
    params: { connection: 'srv-1.1' },
  });
  // It is not a sign-out: the connection stays as it was.
  expect(useSession.getState().connections.map((c) => [c.id, c.needsReconnect])).toEqual([
    ['srv-1.1', undefined],
  ]);
  await act(async () => noteProxyAnswer('srv-1.1', false));
  expect(screen.queryByTestId('proxy-refused-banner')).toBeNull();
});

// WS-401-MARK: a server that marks its 401s has every unmarked one read as a refusal, so a
// real revoke behind a proxy that drops the mark lands here: Sign in again runs the app's
// normal sign-in for the connection, and the rest of the banner still opens Account.
it('offers a full account Sign in again, through the reconnect flow', async () => {
  await signIn(user);
  noteProxyAnswer('srv-1.1', 401);
  await render(<ProxyRefusedBanner />);
  await fireEvent.press(screen.getByLabelText('Sign in again to Hearthside'));
  await waitFor(() =>
    expect(mockRouterPush).toHaveBeenCalledWith({
      pathname: '/connect/sign-in',
      params: { serverName: 'Hearthside' },
    }),
  );
  expect(mockPush).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByTestId('proxy-refused-banner'));
  expect(mockPush).toHaveBeenCalledTimes(1);
});

// A proxy's own 403 is no revoke in disguise: no sign-in gets past it, so only the headers.
it("offers no Sign in again for a proxy's 403", async () => {
  await signIn(user);
  noteProxyAnswer('srv-1.1', 403);
  await render(<ProxyRefusedBanner />);
  expect(
    screen.getByText(
      'The sign-in proxy for Hearthside turned this device away: update the proxy headers in Account',
    ),
  ).toBeTruthy();
  expect(screen.queryByLabelText('Sign in again to Hearthside')).toBeNull();
  await fireEvent.press(screen.getByTestId('proxy-refused-banner'));
  expect(mockPush).toHaveBeenCalledTimes(1);
  // A 401 later in the same run may be the revoke: then it is offered.
  await act(async () => noteProxyAnswer('srv-1.1', 401));
  expect(screen.getByLabelText('Sign in again to Hearthside')).toBeTruthy();
});

// Beside Sign in again the whole strip still opens Account, its padding too: the strip's
// padding is the Account part's own, not the row's around it.
it('keeps the strip padding inside the Account part beside Sign in again', async () => {
  await signIn(user);
  noteProxyAnswer('srv-1.1', 401);
  await render(<ProxyRefusedBanner />);
  const account = screen.getByTestId('proxy-refused-banner');
  expect(account.props.className).toEqual(expect.stringContaining('px-3 py-2'));
  expect(account.parent?.props.className ?? '').not.toContain('px-3');
});

// Beside Sign in again no chevron is drawn (it would read as the button's), and the strip
// around the words and the button opens Account too: its edges, the room beside the button.
it('opens Account from the whole strip but the button, with no chevron beside Sign in again', async () => {
  await signIn(user);
  noteProxyAnswer('srv-1.1', 401);
  await render(<ProxyRefusedBanner />);
  expect(screen.queryByTestId('icon-chevron-right')).toBeNull();
  const strip = screen.getByTestId('proxy-refused-strip');
  // Only the words are the button a screen reader meets.
  expect(strip.props.accessible).toBe(false);
  await fireEvent.press(strip);
  expect(mockPush).toHaveBeenCalledTimes(1);
  // On a wide screen the button sits beside the words.
  expect(screen.getByTestId('proxy-refused-banner').props.className).not.toContain('basis-full');
});

// On a phone the button always wraps under the words, whatever the label's length.
it('puts Sign in again under the words on a phone', async () => {
  mockLayout = 'phone';
  await signIn(user);
  noteProxyAnswer('srv-1.1', 401);
  await render(<ProxyRefusedBanner />);
  expect(screen.getByTestId('proxy-refused-banner').props.className).toContain('basis-full');
  expect(screen.queryByTestId('icon-chevron-right')).toBeNull();
});

// Denied: with no Sign in again (a proxy's 403) the strip is the Account button, chevron and all.
it('draws the chevron when there is no Sign in again', async () => {
  mockLayout = 'phone';
  await signIn(user);
  noteProxyAnswer('srv-1.1', 403);
  await render(<ProxyRefusedBanner />);
  expect(screen.getByTestId('icon-chevron-right')).toBeTruthy();
  expect(screen.queryByTestId('proxy-refused-strip')).toBeNull();
});

// The banner stays up on the Account page while the headers are edited: a tap there must
// not stack the page again.
it("knows the connection's own Account page, which a tap does not push again", () => {
  const at = (name: string, params?: object) => ({
    routes: [{ name: '(app)', state: { routes: [{ name: 'index' }, { name, params }] } }],
  });
  expect(onAccountPage(at('account', { connection: 'srv-1.1' }), 'srv-1.1')).toBe(true);
  expect(onAccountPage(at('account', { connection: 'srv-2.1' }), 'srv-1.1')).toBe(false);
  expect(onAccountPage(at('account'), 'srv-1.1')).toBe(false);
  expect(onAccountPage(at('settings', { connection: 'srv-1.1' }), 'srv-1.1')).toBe(false);
  expect(onAccountPage(undefined, 'srv-1.1')).toBe(false);
});

it('leaves a connection that needs signing in again to the reconnect banner', async () => {
  await signIn(user);
  useSession.getState().markNeedsReconnect('srv-1.1', 'auth');
  noteProxyAnswer('srv-1.1', 401);
  await render(<ProxyRefusedBanner />);
  expect(screen.queryByTestId('proxy-refused-banner')).toBeNull();
});

it("asks a kid to get a grown-up when the set is a full account's here too", async () => {
  await signIn(user);
  await signIn(kid);
  await act(async () => {
    await useSession.getState().setProxySet(AWAY, {
      origin: AWAY,
      headers: [{ name: 'X-Proxy', value: 'kept' }],
    });
  });
  noteProxyAnswer('srv-1.12', 403);
  await render(<ProxyRefusedBanner />);
  expect(
    screen.getByText(
      'The sign-in proxy for Hearthside turned this device away: ask a grown-up to update the proxy headers',
    ),
  ).toBeTruthy();
  await fireEvent.press(screen.getByTestId('proxy-refused-banner'));
  expect(mockPush).not.toHaveBeenCalled();
  expect(screen.queryByText('Sign in again')).toBeNull();
});

// WS-401-MARK: a kid's 401 refusal may be the server's revoke of its token behind a proxy
// that drops the mark. A kid never signs itself in, so the banner says who can pair it again.
it('asks a grown-up to pair a kid again on a 401', async () => {
  await signIn(user);
  await signIn(kid);
  await act(async () => {
    await useSession.getState().setProxySet(AWAY, {
      origin: AWAY,
      headers: [{ name: 'X-Proxy', value: 'kept' }],
    });
  });
  noteProxyAnswer('srv-1.12', 401);
  await render(<ProxyRefusedBanner />);
  expect(
    screen.getByText(
      'The sign-in proxy for Hearthside turned this device away: ask a grown-up to update the proxy headers or to pair this device again',
    ),
  ).toBeTruthy();
  expect(screen.queryByText('Sign in again')).toBeNull();
});

it('tells a kid who manages its own set that a grown-up can pair it again', async () => {
  await signIn(kid);
  noteProxyAnswer('srv-1.12', 401);
  await render(<ProxyRefusedBanner />);
  expect(
    screen.getByText(
      'The sign-in proxy for Hearthside turned this device away: update the proxy headers in Account, or ask a grown-up to pair this device again',
    ),
  ).toBeTruthy();
  expect(screen.queryByText('Sign in again')).toBeNull();
  await fireEvent.press(screen.getByTestId('proxy-refused-banner'));
  expect(mockPush).toHaveBeenCalledTimes(1);
});

// A demo account with no set to edit (`canManageProxySet`): nothing to tap, and no grown-up to
// ask either, so it only says what happened.
it('only says what happened to a demo account, with no grown-up to ask', async () => {
  await signIn({ ...user, id: 7, username: 'demo', is_demo: true });
  noteProxyAnswer('srv-1.7', 401);
  await render(<ProxyRefusedBanner />);
  expect(screen.getByText('The sign-in proxy for Hearthside turned this device away')).toBeTruthy();
  expect(screen.queryByText(/grown-up/)).toBeNull();
  expect(screen.queryByText('Sign in again')).toBeNull();
  await fireEvent.press(screen.getByTestId('proxy-refused-banner'));
  expect(mockPush).not.toHaveBeenCalled();
});

// A kid's sign-in that got in on its own typed set where the kept one is stale (fe#295,
// `signInProxySets`): its requests get through, and a grown-up is asked to update the set.
it("asks a grown-up while a kid's sign-in is on its own set, until the address's set changes", async () => {
  const KEPT = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'kept' }] };
  const THEIRS = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'theirs' }] };
  await signIn(user);
  await signIn(kid);
  await act(async () => {
    await useSession.getState().setProxySet(AWAY, KEPT);
    useSession.setState({ signInProxySets: { 'srv-1.12': { set: THEIRS, over: KEPT } } });
  });
  await render(<ProxyRefusedBanner />);
  expect(screen.getByText('Ask a grown-up to update the proxy headers.')).toBeTruthy();
  await act(async () => {
    await useSession.getState().setProxySet(AWAY, {
      origin: AWAY,
      headers: [{ name: 'X-Proxy', value: 'fresh' }],
    });
  });
  expect(screen.queryByTestId('proxy-refused-banner')).toBeNull();
});
