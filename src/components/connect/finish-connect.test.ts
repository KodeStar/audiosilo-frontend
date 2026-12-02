import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

import { effectiveUrl, useAddressRoute } from '@/api/address-route';
import { repick } from '@/api/address-runner';
import { connectionProxyFor, resolveClient } from '@/api/connection-clients';
import type { AuthSession, User } from '@/api/types';
import { downloadedEntryOf, useDownloads } from '@/downloads/store';
import { contentKeyOf } from '@/lib/content-key';
import { list as listKnownServers } from '@/lib/known-servers';
import { checkPin, setPin } from '@/lib/profile-pin';
import { chooseAddress } from '@/lib/server-address';
import { forgetProxySets, readProxySets } from '@/lib/proxy-headers-store';
import { CONNECTIONS_KEY, PROFILES_KEY } from '@/lib/storage-keys';
import { readMirror, writeMirror } from '@/playback/progress-sync';
import { useLibrarySelection } from '@/stores/library-selection';
import { useSession } from '@/stores/session';
import { seriesBook } from '@/testing/series-fixtures';

import { reconnectAddress } from './connect-model';
import { finishConnect } from './finish-connect';

// A change of person unloads the previous person's book (the player store, reduced).
jest.mock('@/playback/store', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('@/testing/player-store-mock').createPlayerStoreMock(),
);

// Whether the proxy turns the address's kept set away (`keptSetRefused`'s probe).
let mockKeptRefused = false;
const mockProbe = jest.fn();
jest.mock('@/api/connect-client', () => ({
  ...jest.requireActual('@/api/connect-client'),
  keptSetRefused: async (set: unknown) => {
    mockProbe(set);
    return mockKeptRefused;
  },
}));

const mockReplace = jest.fn();
const mockDismissTo = jest.fn();
jest.mock('expo-router', () => ({
  router: {
    replace: (h: unknown) => mockReplace(h),
    dismissTo: (h: unknown) => mockDismissTo(h),
  },
}));

const user: User = {
  id: 1,
  username: 'chris',
  role: 'user',
  disabled: false,
  has_password: true,
  has_recovery: false,
};
const session = (id: string, extra: Partial<AuthSession> = {}): AuthSession => ({
  token: `tok-${id}`,
  server_id: id,
  user,
  ...extra,
});

const HOME = 'http://192.168.1.20:8080';
const AWAY = 'https://books.example.com';

beforeEach(async () => {
  await AsyncStorage.clear();
  useDownloads.setState({ entries: {} });
  useLibrarySelection.setState({ selection: null });
  useAddressRoute.setState({ picks: {} });
  mockReplace.mockClear();
  mockDismissTo.mockClear();
  useSession.setState({
    status: 'unauthenticated',
    connections: [],
    defaultConnectionId: null,
    pendingServerUrl: null,
    user: null,
  });
});

// The connection a sign-in to `serverId` made (user 1: `<server_id>.1`).
const conn = (serverId: string) =>
  useSession.getState().connections.find((c) => c.id === `${serverId}.1`);

it('ends the first sign-in on "Your library is ready." for the new connection', async () => {
  await finishConnect({
    serverUrl: AWAY,
    session: session('srv-1'),
    linkAddresses: { home: HOME, away: AWAY },
    name: 'Hearthside',
  });
  expect(mockReplace).toHaveBeenCalledWith({
    pathname: '/connect/ready',
    params: { connection: 'srv-1.1' },
  });
  expect(mockDismissTo).not.toHaveBeenCalled();
  expect(conn('srv-1')).toMatchObject({
    serverUrl: AWAY,
    name: 'Hearthside',
    addresses: { home: HOME, away: AWAY },
  });
});

it('goes straight back to the app for an added server', async () => {
  await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
  mockReplace.mockClear();
  await finishConnect({ serverUrl: 'https://other.example.com', session: session('srv-2') });
  expect(mockReplace).not.toHaveBeenCalled();
  expect(mockDismissTo).toHaveBeenCalledWith('/');
});

it('ends on the book a link named, for the first connection and an added one', async () => {
  const book = { libraryId: 2, path: 'Author/Book' };
  const at = (connection: string) => ({
    pathname: '/book/[libraryId]',
    params: { libraryId: '2', connection, path: 'Author/Book' },
  });
  await finishConnect({ serverUrl: AWAY, session: session('srv-1'), book });
  expect(mockDismissTo).toHaveBeenCalledWith(at('srv-1.1'));
  await finishConnect({ serverUrl: 'https://other.example.com', session: session('srv-2'), book });
  expect(mockDismissTo).toHaveBeenLastCalledWith(at('srv-2.1'));
  expect(mockReplace).not.toHaveBeenCalled();
});

it('makes the address that answered the first pick, never the stored serverUrl', async () => {
  // A pairing link's https base could not connect; its plain-http home answered.
  const base = 'https://192.168.1.205:8080';
  const home = 'http://192.168.1.205:8080';
  const id = await finishConnect({
    serverUrl: base,
    session: session('srv-1'),
    linkAddresses: { home },
    answeredAt: home,
  });
  expect(conn('srv-1')).toMatchObject({ serverUrl: base, addresses: { home } });
  expect(useAddressRoute.getState().picks[id]).toBe(home);
  expect(effectiveUrl(conn('srv-1')!)).toBe(home);
});

it('sets the pick before the session lands, so nothing asks serverUrl first', async () => {
  const base = 'https://192.168.1.205:8080';
  const home = 'http://192.168.1.205:8080';
  const seen: (string | undefined)[] = [];
  const stop = useSession.subscribe((s, prev) => {
    if (s.connections !== prev.connections) seen.push(useAddressRoute.getState().picks['srv-1.1']);
  });
  try {
    await finishConnect({
      serverUrl: base,
      session: session('srv-1'),
      linkAddresses: { home },
      answeredAt: home,
    });
  } finally {
    stop();
  }
  expect(seen).toEqual([home]);
});

it('sets no pick without an address that answered', async () => {
  const id = await finishConnect({
    serverUrl: AWAY,
    session: session('srv-1'),
    linkAddresses: { home: HOME, away: AWAY },
  });
  expect(useAddressRoute.getState().picks[id]).toBeUndefined();
});

it('names the connection after its host when the flow does not know the name', async () => {
  await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
  expect(conn('srv-1')?.name).toBe('books.example.com');
});

it('upgrades the saved URL on reconnect and keeps the downloaded book, place and selected library', async () => {
  const id = await finishConnect({
    serverUrl: HOME,
    session: session('srv-1'),
    linkAddresses: { home: HOME, away: AWAY },
  });
  const book = seriesBook('Leviathan Wakes', 1);
  const ref = { connectionId: id, libraryId: book.library_id, path: book.rel_path };
  const files = [{ relPath: `${book.rel_path}/1.m4b`, localUri: 'file:///downloads/1.m4b' }];
  useDownloads.setState({
    entries: {
      [contentKeyOf(ref)]: {
        ...ref,
        title: book.title,
        status: 'downloaded',
        progress: 1,
        bytes: 1,
        totalBytes: 1,
        manifest: { book, chapters: null, files, coverUri: null, savedAt: '2026-01-01T00:00:00Z' },
      },
    },
  });
  await writeMirror({
    ...ref,
    position: 372,
    duration: book.duration,
    finished: false,
    playback_speed: 1.5,
    device_id: 'phone',
    updated_at: '2026-01-02T00:00:00Z',
  });
  useLibrarySelection.getState().select({ connectionId: id, libraryId: ref.libraryId });
  useSession.getState().markNeedsReconnect(id, 'auth');
  const repaired = await finishConnect({
    serverUrl: AWAY,
    session: session('srv-1', { token: 'fresh', addresses: { away: AWAY } }),
    reconnectId: id,
  });
  expect(repaired).toBe(id);
  await useSession.getState().hydrate();
  expect(useSession.getState().connections).toHaveLength(1);
  expect(conn('srv-1')).toMatchObject({
    id,
    serverUrl: AWAY,
    token: 'fresh',
    addresses: { home: HOME, away: AWAY },
  });
  expect(downloadedEntryOf({ ...ref, connectionId: repaired })?.manifest.files).toEqual(files);
  expect(await readMirror(repaired, ref.libraryId, ref.path)).toMatchObject({ position: 372 });
  expect(useLibrarySelection.getState().selection).toEqual({
    connectionId: repaired,
    libraryId: ref.libraryId,
  });
});

describe('an HTTPS upgrade keeps the way in at home', () => {
  const upgrade = async (serverUrl: string, home?: string) => {
    const id = await finishConnect({
      serverUrl,
      session: session('srv-1', home ? { addresses: { home } } : {}),
    });
    await finishConnect({
      serverUrl: AWAY,
      session: session('srv-1', { token: 'fresh', addresses: { away: AWAY } }),
      reconnectId: id,
    });
    return conn('srv-1')!;
  };

  it('keeps the HTTP URL as the home address when the connection had none', async () => {
    const c = await upgrade(HOME);
    expect(c).toMatchObject({ serverUrl: AWAY, addresses: { home: HOME, away: AWAY } });
    // Home only once it answers as this server, else the HTTPS address.
    expect(chooseAddress(c, 'srv-1')).toBe(HOME);
    expect(chooseAddress(c, 'another-box')).toBe(AWAY);
    expect(chooseAddress(c, null)).toBe(AWAY);
  });

  it('leaves a home address the connection already has alone', async () => {
    const c = await upgrade(HOME, 'http://nas.local:8080');
    expect(c).toMatchObject({
      serverUrl: AWAY,
      addresses: { home: 'http://nas.local:8080', away: AWAY },
    });
  });

  it('never makes a public HTTP URL the home address', async () => {
    const c = await upgrade('http://books.example.com');
    expect(c).toMatchObject({ serverUrl: AWAY, addresses: { away: AWAY } });
    expect(c.addresses?.home).toBeUndefined();
  });
});

it.each([HOME, 'http://other-address.example.com'])(
  'keeps the saved HTTPS URL after signing in at %s',
  async (serverUrl) => {
    const id = await finishConnect({
      serverUrl: AWAY,
      session: session('srv-1', { addresses: { home: HOME } }),
    });
    expect(
      await finishConnect({
        serverUrl,
        session: session('srv-1', { token: 'renewed' }),
        reconnectId: id,
      }),
    ).toBe(id);
    expect(conn('srv-1')).toMatchObject({ serverUrl: AWAY, token: 'renewed' });
  },
);

it('starts requests at the HTTPS home named by the sign-in while retaining the paired URL', async () => {
  const paired = 'http://paired.example.com';
  const id = await finishConnect({ serverUrl: paired, session: session('srv-1') });
  const home = 'https://nas.local:8443';
  let firstUrl: string | undefined;
  const stop = useSession.subscribe((s) => {
    if (s.connections[0]?.token === 'renewed') firstUrl ??= resolveClient(id)?.baseUrl;
  });
  try {
    await finishConnect({
      serverUrl: home,
      session: session('srv-1', { token: 'renewed', addresses: { home } }),
    });
    expect(conn('srv-1')?.serverUrl).toBe(paired);
    expect(firstUrl).toBe(home);
  } finally {
    stop();
  }
});

it('rechecks an old HTTP pick before letting it carry a renewed token after an HTTPS upgrade', async () => {
  const id = await finishConnect({ serverUrl: HOME, session: session('srv-1') });
  useAddressRoute.setState({ picks: { [id]: HOME } });
  await finishConnect({ serverUrl: AWAY, session: session('srv-1', { token: 'renewed' }) });
  expect(conn('srv-1')?.addresses?.home).toBe(HOME);
  expect(resolveClient(id)?.baseUrl).toBe(AWAY);
});

it('keeps the saved HTTP URL when a pairing link signs in through its HTTP fallback', async () => {
  const base = 'https://192.168.1.20:8080';
  const id = await finishConnect({ serverUrl: HOME, session: session('srv-1') });
  await finishConnect({
    serverUrl: base,
    answeredAt: HOME,
    linkAddresses: { home: HOME },
    session: session('srv-1', { token: 'fresh' }),
    reconnectId: id,
  });
  expect(conn('srv-1')).toMatchObject({ id, serverUrl: HOME, token: 'fresh' });
});

it('keeps the HTTPS upgrade when two sign-ins finish together on a phone', async () => {
  await finishConnect({ serverUrl: HOME, session: session('srv-1') });
  const { setSession } = useSession.getState();
  const account = { serverId: 'srv-1', user };
  await Promise.all([
    setSession({ ...account, serverUrl: AWAY, token: 'https-sign-in' }),
    setSession({ ...account, serverUrl: HOME, token: 'late-http-sign-in' }),
  ]);
  await useSession.getState().hydrate();
  expect(conn('srv-1')).toMatchObject({ serverUrl: AWAY, token: 'late-http-sign-in' });
});

it('keeps the HTTP way in at home when an HTTP sign-in stores first on a phone', async () => {
  const { setSession } = useSession.getState();
  const account = { serverId: 'srv-1', user };
  // The HTTPS sign-in was planned with no connection on the device (`repairPlan` saw none).
  await Promise.all([
    setSession({ ...account, serverUrl: HOME, token: 'http-sign-in' }),
    setSession({ ...account, serverUrl: AWAY, token: 'https-sign-in', addresses: { away: AWAY } }),
  ]);
  await useSession.getState().hydrate();
  expect(conn('srv-1')).toMatchObject({
    serverUrl: AWAY,
    token: 'https-sign-in',
    addresses: { home: HOME, away: AWAY },
  });
});

it("upgrades no other person's connection when they sign in over HTTPS from its reconnect", async () => {
  const chris = await finishConnect({
    serverUrl: HOME,
    session: session('srv-1'),
    linkAddresses: { home: HOME, away: AWAY },
  });
  const sam = { ...user, id: 2, username: 'sam' };
  const samId = await finishConnect({
    serverUrl: AWAY,
    session: session('srv-1', { user: sam, token: 'tok-sam' }),
    reconnectId: chris,
  });
  expect(samId).toBe('srv-1.2');
  expect(conn('srv-1')).toMatchObject({ id: chris, serverUrl: HOME, token: 'tok-srv-1' });
});

/** Each request `run` sends, with its Authorization header; every server answers as
 * `serverId()`. */
async function recordRequests(
  serverId: () => string,
  run: () => Promise<void>,
): Promise<[string, string | null][]> {
  const requests: [string, string | null][] = [];
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    requests.push([String(url), new Headers(init?.headers).get('Authorization')]);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ server_id: serverId() }),
    } as Response;
  });
  try {
    await run();
  } finally {
    fetch.mockRestore();
  }
  return requests;
}

describe.each(['new person', 'remembered server', 'reset server'] as const)('%s', (path) => {
  async function signIn(https: string, answeredAt?: string) {
    const remembered = path === 'remembered server';
    const original = await finishConnect({
      serverUrl: HOME,
      session: session('old', {
        addresses: remembered ? { home: HOME, away: https } : { away: https },
      }),
    });
    let base = https;
    if (remembered) {
      await useSession.getState().removeConnection(original);
      const [entry] = await listKnownServers();
      base = await reconnectAddress(entry, async () => null, false);
      expect(base).toBe(https);
    }
    return finishConnect({
      serverUrl: base,
      answeredAt,
      linkAddresses: answeredAt ? { home: answeredAt } : undefined,
      reconnectId: path === 'reset server' ? original : undefined,
      session: session(path === 'reset server' ? 'rebuilt' : 'old', {
        user: path === 'new person' ? { ...user, id: 2, username: 'sam' } : user,
        token: 'renewed',
      }),
    });
  }

  it('uses HTTPS until the retained HTTP home answers as the signed-in server without a token', async () => {
    const id = await signIn(AWAY);
    const c = useSession.getState().connections.find((item) => item.id === id)!;
    expect(c).toMatchObject({ serverUrl: AWAY, addresses: { home: HOME, away: AWAY } });
    let homeId = 'another-box';
    const requests = await recordRequests(
      () => homeId,
      async () => {
        await resolveClient(id)!.me();
        await repick(id);
        await resolveClient(id)!.me();
        homeId = c.serverId!;
        await repick(id);
        await resolveClient(id)!.me();
      },
    );
    expect(requests).toEqual([
      [AWAY + '/api/v1/me', 'Bearer renewed'],
      [HOME + '/api/v1/server', null],
      [AWAY + '/api/v1/me', 'Bearer renewed'],
      [HOME + '/api/v1/server', null],
      [HOME + '/api/v1/me', 'Bearer renewed'],
    ]);
  });

  it('keeps the saved HTTP URL when only the pairing fallback answered', async () => {
    const id = await signIn('https://192.168.1.20:8080', HOME);
    const c = useSession.getState().connections.find((item) => item.id === id);
    expect(c).toMatchObject({ serverUrl: HOME, token: 'renewed' });
  });
});

it('a pairing fallback at a home-only address cannot retire the server behind the HTTPS base', async () => {
  const https = 'https://192.168.1.20:8080';
  const id = await finishConnect({
    serverUrl: 'http://original.example.com',
    session: session('old', { addresses: { home: HOME, away: https } }),
  });
  await finishConnect({
    serverUrl: https,
    answeredAt: HOME,
    linkAddresses: { home: HOME },
    session: session('other'),
    reconnectId: id,
  });
  expect(
    useSession.getState().connections.map((c) => [c.id, c.serverUrl, c.needsReconnect]),
  ).toEqual([
    [id, 'http://original.example.com', undefined],
    ['other.1', https, undefined],
  ]);
});

it('keeps the HTTP connection when another server answers the HTTPS sign-in', async () => {
  const id = await finishConnect({ serverUrl: HOME, session: session('mine') });
  const other = await finishConnect({
    serverUrl: AWAY,
    session: session('other'),
    reconnectId: id,
  });
  expect(useSession.getState().connections.map((c) => [c.id, c.serverUrl, c.token])).toEqual([
    [id, HOME, 'tok-mine'],
    [other, AWAY, 'tok-other'],
  ]);
  expect(other).toBe('other.1');
});

it('a reset server reached through its away address retires the dead identity', async () => {
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  const { resetProfilesForTests, useProfiles } = require('@/stores/profiles');
  resetProfilesForTests();
  await useProfiles.getState().hydrate();
  await finishConnect({
    serverUrl: HOME,
    session: session('old'),
    linkAddresses: { home: HOME, away: AWAY },
  });
  useSession.getState().markNeedsReconnect('old.1', 'server-reset');
  await finishConnect({
    serverUrl: AWAY,
    session: session('new', { addresses: { away: AWAY } }),
    reconnectId: 'old.1',
  });
  const ids = useSession.getState().connections.map((c) => c.id);
  expect(ids).toEqual(['new.1']);
  expect((await listKnownServers()).map((k) => k.serverId)).toEqual(['new']);
  expect(conn('new')).toMatchObject({
    serverUrl: AWAY,
    addresses: { home: HOME, away: AWAY },
  });
});

it("retires the signer's stale identity at the paired URL another person re-paired the reset server at", async () => {
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  const { resetProfilesForTests, useProfiles, profileOf } = require('@/stores/profiles');
  resetProfilesForTests();
  await useProfiles.getState().hydrate();
  const paired = 'http://books.example.com';
  const sam = { ...user, id: 2, username: 'sam' };
  await finishConnect({
    serverUrl: paired,
    session: session('old'),
    linkAddresses: { away: AWAY },
  });
  await finishConnect({
    serverUrl: paired,
    session: session('old', { user: sam, token: 'tok-sam' }),
  });
  const samProfile = profileOf('old.2')?.id;
  // The server was reset: Chris signs in again at the paired URL first.
  await finishConnect({
    serverUrl: paired,
    session: session('new', { addresses: { away: AWAY } }),
    reconnectId: 'old.1',
  });
  // Sam's reconnect then signs in over HTTPS through the away address.
  await finishConnect({
    serverUrl: AWAY,
    session: session('new', { user: sam, token: 'tok-sam-new', addresses: { away: AWAY } }),
    reconnectId: 'old.2',
  });
  expect(useSession.getState().connections.map((c) => [c.id, c.serverUrl])).toEqual([
    ['new.1', paired],
    ['new.2', AWAY],
  ]);
  expect(profileOf('new.2')?.id).toBe(samProfile);
});

it("retires the signer's stale identity at the HTTPS URL they signed in at, past another person's paired URL", async () => {
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  const { resetProfilesForTests, useProfiles, profileOf } = require('@/stores/profiles');
  resetProfilesForTests();
  await useProfiles.getState().hydrate();
  const paired = 'http://books.example.com';
  const sam = { ...user, id: 2, username: 'sam' };
  await finishConnect({
    serverUrl: paired,
    session: session('old'),
    linkAddresses: { away: AWAY },
  });
  // Sam paired at the HTTPS address.
  await finishConnect({
    serverUrl: AWAY,
    session: session('old', { user: sam, token: 'tok-sam' }),
  });
  const samProfile = profileOf('old.2')?.id;
  // The server was reset: Chris signs in again at the paired URL first.
  await finishConnect({
    serverUrl: paired,
    session: session('new', { addresses: { away: AWAY } }),
    reconnectId: 'old.1',
  });
  // Sam's reconnect signs in at the HTTPS address their dead identity sits at.
  await finishConnect({
    serverUrl: AWAY,
    session: session('new', { user: sam, token: 'tok-sam-new', addresses: { away: AWAY } }),
    reconnectId: 'old.2',
  });
  expect(useSession.getState().connections.map((c) => [c.id, c.serverUrl])).toEqual([
    ['new.1', paired],
    ['new.2', AWAY],
  ]);
  expect(profileOf('new.2')?.id).toBe(samProfile);
});

it('puts back the pick a re-pair had when storing the HTTPS sign-in fails', async () => {
  const id = await finishConnect({ serverUrl: HOME, session: session('srv-1') });
  useAddressRoute.setState({ picks: { [id]: HOME } });
  (SecureStore.setItemAsync as jest.Mock).mockRejectedValueOnce(new Error('locked'));
  await expect(
    finishConnect({ serverUrl: AWAY, session: session('srv-1', { token: 'renewed' }) }),
  ).rejects.toThrow('locked');
  expect(useAddressRoute.getState().picks).toEqual({ [id]: HOME });
});

it('leaves a pick the runner made while the failed sign-in was storing', async () => {
  const id = await finishConnect({ serverUrl: HOME, session: session('srv-1') });
  useAddressRoute.setState({ picks: { [id]: HOME } });
  // The device moved network meanwhile: the runner dropped the pick.
  (SecureStore.setItemAsync as jest.Mock).mockImplementationOnce(async () => {
    useAddressRoute.setState({ picks: {} });
    throw new Error('locked');
  });
  await expect(
    finishConnect({ serverUrl: AWAY, session: session('srv-1', { token: 'renewed' }) }),
  ).rejects.toThrow('locked');
  expect(useAddressRoute.getState().picks).toEqual({});
});

it("another box at a connection's private address is a new server, not that one reset (fe#298)", async () => {
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  const { resetProfilesForTests, useProfiles } = require('@/stores/profiles');
  resetProfilesForTests();
  await useProfiles.getState().hydrate();
  await finishConnect({ serverUrl: HOME, session: session('mine') });
  // On a friend's network, signing in to their server at the same private address.
  await finishConnect({ serverUrl: HOME, session: session('friend') });
  expect(useSession.getState().connections.map((c) => [c.id, c.needsReconnect])).toEqual([
    ['mine.1', undefined],
    ['friend.1', undefined],
  ]);
  // The same at a public address is that server reset: the signer's own is retired.
  await finishConnect({ serverUrl: AWAY, session: session('old') });
  await finishConnect({ serverUrl: AWAY, session: session('new') });
  expect(useSession.getState().connections.map((c) => c.id)).toEqual([
    'mine.1',
    'friend.1',
    'new.1',
  ]);
});

describe('proxy headers the sign-in came through (fe#167): one set per address (fe#295)', () => {
  const SET = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'proxy-secret' }] };
  const kept = () => useSession.getState().proxySets;
  beforeEach(async () => {
    await forgetProxySets();
    useSession.setState({ pendingProxyHeaders: null, proxySets: {}, signInProxySets: {} });
    mockKeptRefused = false;
    mockProbe.mockClear();
  });

  it("keeps the ones typed for the address signed in through as that address's, in secure-store only", async () => {
    useSession.setState({ pendingProxyHeaders: SET });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: SET });
    expect(kept()).toEqual({ [AWAY]: SET });
    expect(await readProxySets()).toEqual({ [AWAY]: SET });
    expect(await AsyncStorage.getItem(CONNECTIONS_KEY)).not.toContain('proxy-secret');
    expect(useSession.getState().pendingProxyHeaders).toBeNull();
  });

  it("keeps a set typed for the server's away address when the sign-in went through home", async () => {
    useSession.setState({ pendingProxyHeaders: SET });
    await finishConnect({
      serverUrl: HOME,
      session: session('srv-2'),
      linkAddresses: { home: HOME, away: AWAY },
    });
    expect(kept()).toEqual({ [AWAY]: SET });
  });

  it("keeps none typed for another server's address", async () => {
    useSession.setState({
      pendingProxyHeaders: { ...SET, origin: 'https://other.example.net' },
    });
    await finishConnect({ serverUrl: AWAY, session: session('srv-2') });
    expect(kept()).toEqual({});
    expect(await readProxySets()).toEqual({});
  });

  it('a sign-in on the kept set writes nothing; one with a new set typed replaces it for everyone', async () => {
    useSession.setState({ pendingProxyHeaders: SET });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: SET });
    const write = SecureStore.setItemAsync as jest.Mock;
    write.mockClear();
    // A second person signs in on the kept set: nothing to keep, nothing written.
    await finishConnect({
      serverUrl: AWAY,
      session: { ...session('srv-1'), user: { ...user, id: 2 } },
      carried: SET,
    });
    expect(write.mock.calls.some(([k]) => k === 'audiosilo.proxy-sets')).toBe(false);
    // A rotated token typed on the connect screen gets in: the address's set is the new one.
    const ROTATED = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'rotated' }] };
    useSession.setState({ pendingProxyHeaders: ROTATED });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: ROTATED });
    expect(kept()).toEqual({ [AWAY]: ROTATED });
  });

  it('a sign-in never removes a set: none carried and none typed leaves it as it is', async () => {
    useSession.setState({ pendingProxyHeaders: SET });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: SET });
    await finishConnect({ serverUrl: HOME, session: session('srv-1') });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    expect(kept()).toEqual({ [AWAY]: SET });
    expect(await readProxySets()).toEqual({ [AWAY]: SET });
  });

  // The sign-in went out with the address's kept set, which was removed (or changed) on the
  // Account page, in another tab, before the server answered: it is not written back.
  it.each([
    ['removed', null],
    ['changed', { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'newer' }] }],
  ])('never writes back a kept set %s while the sign-in was on its way', async (_, now) => {
    useSession.setState({ pendingProxyHeaders: SET });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: SET });
    await useSession.getState().setProxySet(AWAY, now);
    await finishConnect({
      serverUrl: AWAY,
      session: { ...session('srv-1'), user: { ...user, id: 2 } },
      carried: SET,
    });
    expect(kept()).toEqual(now ? { [AWAY]: now } : {});
    expect(await readProxySets()).toEqual(now ? { [AWAY]: now } : {});
  });

  // Typed for the away address but never sent there (the sign-in went through home): it
  // proved nothing, so the set that works for that address stays.
  it("never replaces an address's kept set with one typed for it that was never sent", async () => {
    useSession.setState({ pendingProxyHeaders: SET });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: SET });
    const UNSENT = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'unsent' }] };
    useSession.setState({ pendingProxyHeaders: UNSENT });
    await finishConnect({
      serverUrl: HOME,
      session: session('srv-1'),
      linkAddresses: { home: HOME, away: AWAY },
    });
    expect(kept()).toEqual({ [AWAY]: SET });
    expect(await readProxySets()).toEqual({ [AWAY]: SET });
  });

  // The set is shared by everyone here who reaches the address: a demo or a kid's account
  // never replaces one a full account signs in through (the Account card's rule,
  // `canManageProxySet`), even with the headers it got in with.
  describe("a demo or a kid's account", () => {
    const kid: User = { ...user, id: 12, username: 'evie', member_kind: 'kid' };
    const demo: User = { ...user, id: 13, username: 'demo', is_demo: true };
    const THEIRS = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'their-own' }] };

    it.each([
      ['kid', kid],
      ['demo', demo],
    ])("a %s's sign-in leaves the set a full account here uses as it is", async (_, who) => {
      useSession.setState({ pendingProxyHeaders: SET });
      await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: SET });
      useSession.setState({ pendingProxyHeaders: THEIRS });
      await finishConnect({
        serverUrl: AWAY,
        session: session('srv-1', { user: who }),
        carried: THEIRS,
      });
      expect(kept()).toEqual({ [AWAY]: SET });
      expect(await readProxySets()).toEqual({ [AWAY]: SET });
    });

    it("a kid's own device keeps the set it typed, and a new one replaces it", async () => {
      useSession.setState({ pendingProxyHeaders: THEIRS });
      await finishConnect({
        serverUrl: AWAY,
        session: session('srv-1', { user: kid }),
        carried: THEIRS,
      });
      expect(kept()).toEqual({ [AWAY]: THEIRS });
      // No full account here reaches the address: the set is the kid's to replace.
      useSession.setState({ pendingProxyHeaders: SET });
      await finishConnect({
        serverUrl: AWAY,
        session: session('srv-1', { user: kid, token: 'fresh' }),
        carried: SET,
      });
      expect(kept()).toEqual({ [AWAY]: SET });
      // Asked all the same: another tab's full account could still turn up in `setSession`.
      expect(mockProbe).toHaveBeenCalledWith(THEIRS);
    });

    it("keeps a kid's set where none is kept yet, though a full account here reaches it", async () => {
      await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
      useSession.setState({ pendingProxyHeaders: THEIRS });
      await finishConnect({
        serverUrl: AWAY,
        session: session('srv-1', { user: kid }),
        carried: THEIRS,
      });
      expect(kept()).toEqual({ [AWAY]: THEIRS });
    });

    // A full account here signs in through the kept set, so the kid's typed set can't replace
    // it. When the proxy turns that kept set away, the kid is not left on it: the set that got
    // the kid in is used for this sign-in alone, and a grown-up is asked to update the
    // address's set.
    describe("a kid's set that got in where the kept set is stale", () => {
      async function kidSignsInOverKept() {
        useSession.setState({ pendingProxyHeaders: SET });
        await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: SET });
        useSession.setState({ pendingProxyHeaders: THEIRS });
        await finishConnect({
          serverUrl: AWAY,
          session: session('srv-1', { user: kid }),
          carried: THEIRS,
        });
      }

      it('probes the kept set, and uses its own for this sign-in when the proxy refuses it', async () => {
        mockKeptRefused = true;
        await kidSignsInOverKept();
        expect(mockProbe).toHaveBeenCalledWith(SET);
        // The address's set stays the full account's, stored and in memory.
        expect(kept()).toEqual({ [AWAY]: SET });
        expect(await readProxySets()).toEqual({ [AWAY]: SET });
        // The kid's requests carry the set that got it in; the full account's the kept one.
        expect(connectionProxyFor('srv-1.12', AWAY)).toEqual(THEIRS);
        expect(resolveClient('srv-1.12')!.authHeaders()['X-Proxy']).toBe('their-own');
        expect(connectionProxyFor('srv-1.1', AWAY)).toEqual(SET);
        expect(useSession.getState().signInProxySets).toEqual({
          'srv-1.12': { set: THEIRS, over: SET },
        });
        // Never stored: the next launch has the address's set alone.
        expect(await AsyncStorage.getItem(CONNECTIONS_KEY)).not.toContain('their-own');
      });

      it("gives way once a grown-up updates the address's set", async () => {
        mockKeptRefused = true;
        await kidSignsInOverKept();
        const FRESH = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'fresh' }] };
        await useSession.getState().setProxySet(AWAY, FRESH);
        expect(connectionProxyFor('srv-1.12', AWAY)).toEqual(FRESH);
      });

      it('drops the typed set, as before, when the kept one still works', async () => {
        await kidSignsInOverKept();
        expect(mockProbe).toHaveBeenCalledWith(SET);
        expect(useSession.getState().signInProxySets).toEqual({});
        expect(connectionProxyFor('srv-1.12', AWAY)).toEqual(SET);
      });

      it('never probes for a full account, nor for a set that is the kept one', async () => {
        useSession.setState({ pendingProxyHeaders: SET });
        await finishConnect({ serverUrl: AWAY, session: session('srv-1'), carried: SET });
        useSession.setState({ pendingProxyHeaders: THEIRS });
        await finishConnect({
          serverUrl: AWAY,
          session: { ...session('srv-1'), user: { ...user, id: 2 } },
          carried: THEIRS,
        });
        useSession.setState({ pendingProxyHeaders: THEIRS });
        await finishConnect({
          serverUrl: AWAY,
          session: session('srv-1', { user: kid }),
          carried: THEIRS,
        });
        expect(mockProbe).not.toHaveBeenCalled();
      });

      it('goes with the sign-in: a sign-out holds the set no more', async () => {
        mockKeptRefused = true;
        await kidSignsInOverKept();
        await useSession.getState().removeConnection('srv-1.12');
        expect(useSession.getState().signInProxySets).toEqual({});
        expect(connectionProxyFor('srv-1.1', AWAY)).toEqual(SET);
      });

      it('a sign-in again without it goes back to the kept set', async () => {
        mockKeptRefused = true;
        await kidSignsInOverKept();
        await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: kid }) });
        expect(useSession.getState().signInProxySets).toEqual({});
        expect(connectionProxyFor('srv-1.12', AWAY)).toEqual(SET);
      });
    });

    // A reset server: the person's full account there is a dead identity this sign-in retires,
    // so no full account reaches the address once it is in.
    it("a full account's identity the sign-in retires does not hold the set back", async () => {
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const { resetProfilesForTests, useProfiles } = require('@/stores/profiles');
      resetProfilesForTests();
      await useProfiles.getState().hydrate();
      useSession.setState({ pendingProxyHeaders: SET });
      await finishConnect({ serverUrl: AWAY, session: session('old'), carried: SET });
      useSession.setState({ pendingProxyHeaders: THEIRS });
      await finishConnect({
        serverUrl: AWAY,
        session: session('new', { user: kid }),
        carried: THEIRS,
      });
      expect(useSession.getState().connections.map((c) => c.id)).toEqual(['new.12']);
      expect(kept()).toEqual({ [AWAY]: THEIRS });
    });
  });
});

describe('a reconnect is decided by the server that answered (fe#298)', () => {
  const OTHER = 'https://elsewhere.example.net';
  beforeEach(async () => {
    /* eslint-disable-next-line @typescript-eslint/no-require-imports */
    const { resetProfilesForTests, useProfiles } = require('@/stores/profiles');
    resetProfilesForTests();
    await useProfiles.getState().hydrate();
  });

  it("re-pairs the banner's connection through any of its server's addresses", async () => {
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    useSession.getState().markNeedsReconnect('srv-1.1', 'auth');
    // Its server, now reached at an address it never knew (a new domain).
    await finishConnect({
      serverUrl: OTHER,
      session: session('srv-1', { token: 'fresh' }),
      reconnectId: 'srv-1.1',
    });
    expect(useSession.getState().connections.map((c) => [c.id, c.token])).toEqual([
      ['srv-1.1', 'fresh'],
    ]);
  });

  it("a sign-in to another server at an address that isn't the reconnect's retires nothing", async () => {
    await finishConnect({ serverUrl: AWAY, session: session('mine') });
    useSession.getState().markNeedsReconnect('mine.1', 'server-reset');
    // A single sign-on the reconnect started on another server's own player.
    await finishConnect({ serverUrl: OTHER, session: session('other'), reconnectId: 'mine.1' });
    expect(useSession.getState().connections.map((c) => [c.id, c.needsReconnect])).toEqual([
      ['mine.1', 'server-reset'],
      ['other.1', undefined],
    ]);
    // Not the reconnect's paired address: the one it signed in through.
    expect(conn('other')?.serverUrl).toBe(OTHER);
  });

  it("another server_id at the connection's own address, signed in to as the same person, takes its place", async () => {
    await finishConnect({ serverUrl: HOME, session: session('old') });
    useSession.getState().markNeedsReconnect('old.1', 'server-reset');
    await finishConnect({ serverUrl: HOME, session: session('new'), reconnectId: 'old.1' });
    expect(useSession.getState().connections.map((c) => c.id)).toEqual(['new.1']);
  });

  it('a reset reconnect signed in to as someone else retires nothing', async () => {
    await finishConnect({ serverUrl: HOME, session: session('old') });
    useSession.getState().markNeedsReconnect('old.1', 'server-reset');
    await finishConnect({
      serverUrl: HOME,
      session: session('new', { user: { ...user, id: 7, username: 'sam' } }),
      reconnectId: 'old.1',
    });
    expect(useSession.getState().connections.map((c) => [c.id, c.needsReconnect])).toEqual([
      ['old.1', 'server-reset'],
      ['new.7', undefined],
    ]);
  });
});

describe('the addresses a pairing taught (link merged with the answer, once)', () => {
  const addressesAfter = async (link?: object, answer?: object) => {
    await finishConnect({
      serverUrl: AWAY,
      session: session('srv-1', answer ? { addresses: answer } : {}),
      linkAddresses: link,
    });
    return conn('srv-1')?.addresses;
  };

  it('keeps the home address a link carried when the answer (read through away) has none', async () => {
    expect(await addressesAfter({ home: HOME, away: AWAY }, { away: AWAY })).toEqual({
      home: HOME,
      away: AWAY,
    });
  });

  it("takes the answer's away address over the link's", async () => {
    expect(await addressesAfter({ away: 'https://old.example.com' }, { away: AWAY })).toEqual({
      away: AWAY,
    });
  });

  it('keeps what the link said when the answer says nothing (an older server)', async () => {
    expect(await addressesAfter({ home: HOME }, undefined)).toEqual({ home: HOME });
  });

  it('stores none when neither said anything', async () => {
    expect(await addressesAfter(undefined, undefined)).toBeUndefined();
  });
});

describe('an HTTPS sign-in at a home the answer names', () => {
  const lan = 'http://192.168.1.5:8080';
  const nas = 'https://nas.local:8443';
  const signIn = (extra: Partial<AuthSession> = {}, answeredAt?: string) =>
    finishConnect({
      serverUrl: nas,
      answeredAt,
      session: session('srv-9', { token: 'nas', addresses: { home: nas }, ...extra }),
    });

  const lenders = [
    ['remembered server', undefined],
    ['new person', undefined],
    ['remembered server', { home: nas }],
    ['new person', { home: nas }],
  ] as const;

  it.each(lenders)(
    "never makes the %s's HTTP URL the new account's (its addresses: %j)",
    async (path, addresses) => {
      const first = await finishConnect({
        serverUrl: lan,
        session: session('srv-9', addresses ? { addresses } : {}),
      });
      if (path === 'remembered server') await useSession.getState().removeConnection(first);
      const id = await signIn(
        path === 'new person' ? { user: { ...user, id: 2, username: 'sam' } } : {},
      );
      const c = useSession.getState().connections.find((item) => item.id === id)!;
      expect(c).toMatchObject({ serverUrl: nas, token: 'nas', addresses: { home: nas } });
      const requests = await recordRequests(
        () => 'srv-9',
        async () => {
          await resolveClient(id)!.me();
          await repick(id);
          await resolveClient(id)!.me();
        },
      );
      // Nothing reaches the HTTP URL: the token stays on the HTTPS address.
      expect(requests).toEqual([
        [nas + '/api/v1/me', 'Bearer nas'],
        [nas + '/api/v1/server', null],
        [nas + '/api/v1/me', 'Bearer nas'],
      ]);
    },
  );

  it.each(['remembered server', 'new person'] as const)(
    "lends the %s's HTTP URL when a link's fallback signed in at that URL itself",
    async (path) => {
      const first = await finishConnect({
        serverUrl: lan,
        session: session('srv-9', { addresses: { home: nas } }),
      });
      if (path === 'remembered server') await useSession.getState().removeConnection(first);
      const id = await signIn(
        path === 'new person' ? { user: { ...user, id: 2, username: 'sam' } } : {},
        lan,
      );
      const c = useSession.getState().connections.find((item) => item.id === id)!;
      expect(c).toMatchObject({ serverUrl: lan, token: 'nas', addresses: { home: nas } });
      // The token goes first only where it was issued: the URL that answered.
      const requests = await recordRequests(
        () => 'srv-9',
        () =>
          resolveClient(id)!
            .me()
            .then(() => undefined),
      );
      expect(requests).toEqual([[lan + '/api/v1/me', 'Bearer nas']]);
    },
  );

  it("keeps the signer's own HTTP URL, as #577 does", async () => {
    const id = await finishConnect({ serverUrl: lan, session: session('srv-9') });
    expect(await signIn()).toBe(id);
    expect(useSession.getState().connections).toMatchObject([
      { id, serverUrl: lan, token: 'nas', addresses: { home: nas } },
    ]);
  });
});

it('another user on the server gets their own connection at the HTTPS address they signed in to', async () => {
  await finishConnect({
    serverUrl: HOME,
    session: session('srv-1'),
    linkAddresses: { home: HOME, away: AWAY },
  });
  const id = await finishConnect({
    serverUrl: AWAY,
    session: session('srv-1', { token: 'kit', user: { ...user, id: 7, username: 'kit' } }),
  });
  expect(id).toBe('srv-1.7');
  const conns = useSession.getState().connections;
  expect(conns.map((c) => [c.id, c.token])).toEqual([
    ['srv-1.1', 'tok-srv-1'],
    ['srv-1.7', 'kit'],
  ]);
  expect(conns[0].serverUrl).toBe(HOME);
  expect(conns[1]).toMatchObject({ serverUrl: AWAY, addresses: { home: HOME, away: AWAY } });
});

describe('placing the new connection in a profile (Phase 8)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const profiles = () => require('@/stores/profiles') as typeof import('@/stores/profiles');
  const intent = () =>
    require('@/components/profiles/connect-intent') as typeof import('@/components/profiles/connect-intent');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const sam: User = { ...user, id: 2, username: 'sam' };
  const people = () =>
    profiles()
      .useProfiles.getState()
      .profiles.map((p) => [p.name, p.connectionIds]);

  beforeEach(async () => {
    profiles().resetProfilesForTests();
    intent().setConnectForNewProfile(false);
    await profiles().useProfiles.getState().hydrate();
  });

  it('finding 7: a child signs in only as itself while a grown-up is on the device', async () => {
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: sam }) });
    const kid = profiles().activeProfile()!.id; // Sam, now a kids profile
    profiles().setProfileKids(kid, { bedtime: '20:00' });
    const before = useSession.getState().connections;
    // "Add someone" (the demo) and a new server are refused before anything is stored.
    intent().setConnectForNewProfile(true);
    await expect(
      finishConnect({ serverUrl: 'https://demo', session: session('demo') }),
    ).rejects.toThrow();
    intent().setConnectForNewProfile(false);
    await expect(
      finishConnect({ serverUrl: 'https://two', session: session('srv-2', { user: sam }) }),
    ).rejects.toThrow();
    expect(useSession.getState().connections).toBe(before);
    expect(profiles().activeProfile()?.id).toBe(kid);
    // Signing in again as itself (a dead token) still works, and stays in kids mode.
    await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: sam }) });
    expect(profiles().activeProfile()?.id).toBe(kid);
    expect(profiles().activeProfile()?.kids).toBeDefined();
  });

  it('a kids profile alone on the device may still add a grown-up (no way out otherwise)', async () => {
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    profiles().setProfileKids(profiles().activeProfile()!.id, { bedtime: '20:00' });
    intent().setConnectForNewProfile(true);
    await finishConnect({ serverUrl: 'https://two', session: session('srv-2', { user: sam }) });
    expect(profiles().activeProfile()?.name).toBe('sam');
  });

  it('a new server joins the active person', async () => {
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    await finishConnect({ serverUrl: 'https://two', session: session('srv-2') });
    expect(people()).toEqual([['chris', ['srv-1.1', 'srv-2.1']]]);
  });

  it('another user on a server the active person has: a new person, made active', async () => {
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: sam }) });
    expect(people()).toEqual([
      ['chris', ['srv-1.1']],
      ['sam', ['srv-1.2']],
    ]);
    expect(profiles().activeProfile()?.name).toBe('sam');
    expect(useSession.getState().defaultConnectionId).toBe('srv-1.2');
    expect(profiles().useProfiles.getState().askAtLaunch).toBe(true);
  });

  it('"Add someone" puts even a new server in a new person', async () => {
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    intent().setConnectForNewProfile(true);
    await finishConnect({ serverUrl: 'https://two', session: session('srv-2', { user: sam }) });
    expect(people()).toEqual([
      ['chris', ['srv-1.1']],
      ['sam', ['srv-2.2']],
    ]);
    expect(profiles().activeProfile()?.name).toBe('sam');
  });

  it('a re-pair keeps its person; "Add someone" as a person already here switches to them', async () => {
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: sam }) });
    // Sam is active; Chris signs in again (a re-pair): Chris keeps his profile, Sam stays.
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    expect(people()).toEqual([
      ['chris', ['srv-1.1']],
      ['sam', ['srv-1.2']],
    ]);
    expect(profiles().activeProfile()?.name).toBe('sam');
    intent().setConnectForNewProfile(true);
    await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
    expect(profiles().activeProfile()?.name).toBe('chris');
    expect(people()).toHaveLength(2);
  });

  describe('a server that was reset (another server_id at the same address)', () => {
    const kit: User = { ...user, id: 9, username: 'kit' };
    /** Sam's account on the rebuilt server: the same username, a new id. */
    const samAgain: User = { ...sam, id: 9 };
    /** Chris (PIN) and Sam on one server, Sam listening; then the server is rebuilt. */
    const household = async () => {
      await finishConnect({ serverUrl: AWAY, session: session('old') });
      await finishConnect({ serverUrl: AWAY, session: session('old', { user: sam }) });
      const chris = profiles().profileOf('old.1')!.id;
      await setPin(chris, '1357');
      profiles().setProfileHasPin(chris, true);
      useSession.getState().markNeedsReconnect('old.1', 'server-reset');
      useSession.getState().markNeedsReconnect('old.2', 'server-reset');
      return { chris, sam: profiles().profileOf('old.2')!.id };
    };

    it("re-pairing retires only the signer's dead identity, never another person", async () => {
      const ids = await household();
      const removed: string[] = [];
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const off = require('@/stores/session').onConnectionRemoved((id: string) => {
        removed.push(id);
      });
      try {
        // Sam's reconnect banner: the rebuilt server, Sam's new account there.
        await finishConnect({
          serverUrl: AWAY,
          session: session('new', { user: samAgain }),
          reconnectId: 'old.2',
        });
      } finally {
        off();
      }
      expect(removed).toEqual(['old.2']);
      // Sam's profile now holds the new connection; Chris is still on the device, PIN and
      // all, his connection kept (flagged for him to sign in again).
      expect(people()).toEqual([
        ['chris', ['old.1']],
        ['sam', ['new.9']],
      ]);
      expect(profiles().profileOf('new.9')?.id).toBe(ids.sam);
      expect(profiles().activeProfile()?.id).toBe(ids.sam);
      expect(await checkPin(ids.chris, '1357')).toBe(true);
      expect(profiles().profileOf('old.1')?.hasPin).toBe(true);
      const old = useSession.getState().connections.find((c) => c.id === 'old.1');
      expect(old?.needsReconnect).toBe('server-reset');
      expect(await SecureStore.getItemAsync('audiosilo.token.old.1')).toBe('tok-old');
    });

    it("a reconnect banner's sign-in as someone else at a public address retires nothing (fe#298)", async () => {
      await household();
      const removed: string[] = [];
      /* eslint-disable-next-line @typescript-eslint/no-require-imports */
      const off = require('@/stores/session').onConnectionRemoved((id: string) => {
        removed.push(id);
      });
      try {
        // Sam's banner, but Kit signs in to the rebuilt server: a connection of Kit's own.
        await finishConnect({
          serverUrl: AWAY,
          session: session('new', { user: kit }),
          reconnectId: 'old.2',
        });
      } finally {
        off();
      }
      expect(removed).toEqual([]);
      expect(useSession.getState().connections.map((c) => [c.id, c.needsReconnect])).toEqual([
        ['old.1', 'server-reset'],
        ['old.2', 'server-reset'],
        ['new.9', undefined],
      ]);
      expect(await SecureStore.getItemAsync('audiosilo.token.old.2')).not.toBeNull();
    });

    it('"Add someone" on a reset server retires nobody\'s identity', async () => {
      await household();
      intent().setConnectForNewProfile(true);
      await finishConnect({ serverUrl: AWAY, session: session('new', { user: kit }) });
      expect(people()).toEqual([
        ['chris', ['old.1']],
        ['sam', ['old.2']],
        ['kit', ['new.9']],
      ]);
    });

    it('a kids profile signs in again to its own reset server, and stays in kids mode', async () => {
      const ids = await household();
      profiles().setProfileKids(ids.sam, {
        library: { connectionId: 'old.2', libraryId: 3 },
        bedtime: '19:00',
      });
      await finishConnect({
        serverUrl: AWAY,
        session: session('new', { user: samAgain }),
        reconnectId: 'old.2',
      });
      const kid = profiles().activeProfile();
      expect(kid?.id).toBe(ids.sam);
      expect(kid?.connectionIds).toEqual(['new.9']);
      expect(kid?.kids).toEqual({
        library: { connectionId: 'new.9', libraryId: 3 },
        bedtime: '19:00',
      });
    });
  });

  describe("a kid's account (household members, Phase 8b-1)", () => {
    const evie: User = {
      ...user,
      id: 12,
      username: 'evie',
      has_password: false,
      managed_by: { id: 1, username: 'chris' },
      member_kind: 'kid',
    };

    it("starts in kids mode on the kid's own device, with no grown-up there, skipping the ready step", async () => {
      await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: evie }) });
      const kid = profiles().activeProfile();
      expect(kid?.connectionIds).toEqual(['srv-1.12']);
      expect(kid?.kids).toEqual({ bedtime: profiles().DEFAULT_BEDTIME });
      // Straight to kids mode (D9): never the grown-up "Your library is ready." step,
      // which kids mode doesn't allow, nor Home on the way.
      expect(mockReplace).not.toHaveBeenCalled();
      expect(mockDismissTo.mock.calls).toEqual([['/kids']]);
    });

    it('starts in kids mode when a grown-up signs the kid in on their device', async () => {
      await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
      intent().setConnectForNewProfile(true);
      await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: evie }) });
      expect(people()).toEqual([
        ['chris', ['srv-1.1']],
        ['evie', ['srv-1.12']],
      ]);
      expect(profiles().profileOf('srv-1.12')?.kids).toBeDefined();
      expect(profiles().profileOf('srv-1.1')?.kids).toBeUndefined();
    });

    it('a re-pair keeps what its person had (kids mode turned off stays off)', async () => {
      await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
      intent().setConnectForNewProfile(true);
      await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: evie }) });
      const kid = profiles().profileOf('srv-1.12')!.id;
      profiles().setProfileKids(kid, undefined);
      intent().setConnectForNewProfile(false);
      await finishConnect({
        serverUrl: AWAY,
        session: session('srv-1', { user: evie, token: 'fresh' }),
        reconnectId: 'srv-1.12',
      });
      expect(profiles().profileOf('srv-1.12')?.kids).toBeUndefined();
    });

    it("never puts a grown-up's profile in kids mode when a kid's sign-in joins it", async () => {
      await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
      // A kid's account on another server joins the person listening (their first there).
      await finishConnect({ serverUrl: 'https://two', session: session('srv-2', { user: evie }) });
      expect(people()).toEqual([['chris', ['srv-1.1', 'srv-2.12']]]);
      expect(profiles().activeProfile()?.kids).toBeUndefined();
    });

    it('an ordinary account (or an older server: no member_kind) never starts in kids mode', async () => {
      await finishConnect({ serverUrl: AWAY, session: session('srv-1') });
      const grown: User = { ...evie, id: 13, username: 'ellis', member_kind: 'grownup' };
      await finishConnect({ serverUrl: AWAY, session: session('srv-1', { user: grown }) });
      expect(profiles().activeProfile()?.name).toBe('ellis');
      expect(profiles().activeProfile()?.kids).toBeUndefined();
      expect(profiles().profileOf('srv-1.1')?.kids).toBeUndefined();
    });
  });

  it("a re-pair after the session's read failed stays with its own person, PIN and all", async () => {
    const bea: User = { ...user, id: 7, username: 'bea' };
    const a = { id: 'srvA.1', serverId: 'srvA', serverUrl: 'https://a', name: 'A', user };
    const b = { id: 'srvB.7', serverId: 'srvB', serverUrl: 'https://b', name: 'B', user: bea };
    await AsyncStorage.setItem(CONNECTIONS_KEY, JSON.stringify([a, b]));
    await SecureStore.setItemAsync('audiosilo.token.srvA.1', 'ta');
    await SecureStore.setItemAsync('audiosilo.token.srvB.7', 'tb');
    const household = [
      { id: 'pa', name: 'Alex', connectionIds: ['srvA.1'] },
      { id: 'pb', name: 'Bea', connectionIds: ['srvB.7'], hasPin: true },
    ];
    await AsyncStorage.setItem(
      PROFILES_KEY,
      JSON.stringify({ version: 1, profiles: household, activeProfileId: 'pa', askAtLaunch: true }),
    );
    await setPin('pb', '2468');
    profiles().resetProfilesForTests();
    useSession.setState({ status: 'loading', connections: [] });
    // One token read throws at launch: the session's read fails (the connect screen shows).
    const get = SecureStore.getItemAsync as jest.Mock;
    const read = get.getMockImplementation()!;
    let thrown = false;
    get.mockImplementation((k: string) => {
      if (k === 'audiosilo.token.srvA.1' && !thrown) {
        thrown = true;
        return Promise.reject(new Error('keystore busy'));
      }
      return read(k);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await Promise.all([
        useSession.getState().hydrate(),
        profiles().useProfiles.getState().hydrate(),
      ]);
      expect(thrown).toBe(true);
      // Bea signs in again from there: her connection stays hers, and so does her PIN.
      await finishConnect({ serverUrl: 'https://b', session: session('srvB', { user: bea }) });
      expect(profiles().useProfiles.getState().profiles).toEqual(household);
      expect(profiles().activeProfile()?.name).toBe('Alex');
      expect(await checkPin('pb', '2468')).toBe(true);
    } finally {
      get.mockImplementation(read);
      warn.mockRestore();
    }
  });
});
