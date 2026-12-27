import { AppState, type AppStateStatus, Platform } from 'react-native';

import type { NowPlaying } from '@/playback/store';
import { type Connection, useSession } from '@/stores/session';

// The player store is reduced to what the runner reads (the real one brings the engine).
jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  return {
    usePlayer: create(() => ({
      nowPlaying: null,
      snapshot: { state: 'idle', position: 0, trackIndex: 0 },
      rate: 1,
      loadingBook: null,
    })),
    selectBookPosition: (s: { nowPlaying: unknown; snapshot: { position: number } }) =>
      s.nowPlaying ? s.snapshot.position : 0,
  };
});
let mockUnderWay = false;
jest.mock('@/components/player/start-book', () => ({
  startBookInPlace: jest.fn(async () => true),
  startUnderWay: () => mockUnderWay,
}));
type MockNetwork = { type?: string; isConnected?: boolean };
let mockNetworkListener: ((state: MockNetwork) => void) | null = null;
let mockNetwork: MockNetwork = { type: 'WIFI', isConnected: true };
/** The device's own IP address (an Error: the read fails). */
let mockIp: string | Error = '192.168.1.50';
jest.mock('expo-network', () => ({
  getNetworkStateAsync: async () => mockNetwork,
  getIpAddressAsync: async () => {
    if (mockIp instanceof Error) throw mockIp;
    return mockIp;
  },
  addNetworkStateListener: (listener: (state: MockNetwork) => void) => {
    mockNetworkListener = listener;
    return {
      remove: () => {
        mockNetworkListener = null;
      },
    };
  },
}));
// The reads the runner makes through the query cache go straight to the client here, so
// every request is a real ApiClient request on the fake fetch below.
jest.mock('@/api/hooks', () => ({
  addressesQuery: (cid: string, client: { addresses: () => Promise<unknown> }) => ({
    queryKey: ['addresses', cid],
    queryFn: () => client.addresses(),
  }),
  fetchFailFast: (o: { queryFn: () => Promise<unknown> }) => o.queryFn(),
  fetchCapabilities: async (_cid: string, client: { serverInfo: () => Promise<any> }) =>
    (await client.serverInfo()).capabilities,
}));

/* eslint-disable import/first */
import { NETWORK_CHECK_MAX_MS, networkChecked, useAddressRoute } from '@/api/address-route';
import {
  followPlayingBook,
  HOME_RECHECK_MS,
  leaveHome,
  NETWORK_SETTLE_MS,
  refreshAddresses,
  repick,
  startAddressRouting,
} from '@/api/address-runner';
import { resolveClient } from '@/api/connection-clients';
import { checkReachability, noteSuccess, onReconnect, useReachability } from '@/api/reachability';
import { probeServerId } from '@/api/server-id-probe';
import { SERVER_STARTING } from '@/api/types';
import { startBookInPlace } from '@/components/player/start-book';
import { noPress, playPressed } from '@/playback/latest-press';
import { PROBE_STARTING } from '@/lib/server-address';
import { usePlayer } from '@/playback/store';
/* eslint-enable import/first */

const HOME = 'http://192.168.1.20:8080';
const AWAY = 'https://books.example.com';

type Server = {
  id: string;
  addresses?: boolean;
  answer?: { home?: string; away?: string };
  /** At its start gate: every request is answered 503 `server_starting`. */
  starting?: boolean;
  /** Every request is answered with this status and a page (a 429, a proxy's 502). */
  refusal?: number;
};
/** Which server answers at each address (absent = unreachable). */
let servers: Record<string, Server> = {};
let fetchMock: jest.Mock;

function installFetch() {
  fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const base = Object.keys(servers).find((b) => url.startsWith(`${b}/api/v1/`));
    if (!base) throw new TypeError('Network request failed');
    const server = servers[base];
    if (server.refusal) {
      return {
        ok: false,
        status: server.refusal,
        statusText: 'Refused',
        text: async () => '<html>refused</html>',
      } as Response;
    }
    if (server.starting) {
      const gate = { status: 'starting', error: 'the server is starting', code: SERVER_STARTING };
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => JSON.stringify(gate),
      } as Response;
    }
    const path = url.slice(`${base}/api/v1`.length);
    const body =
      path === '/server'
        ? {
            name: 'S',
            server_id: server.id,
            version: '1',
            api: 'v1',
            capabilities: { addresses: !!server.addresses },
            auth: { methods: [] },
          }
        : path === '/addresses'
          ? (server.answer ?? {})
          : { id: 1 };
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify(body),
    } as Response;
  });
  globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
}

/** Every request made to `base`: its path and Authorization header. */
function requestsTo(base: string) {
  return fetchMock.mock.calls
    .filter(([u]) => String(u).startsWith(base))
    .map(([u, init]) => ({
      path: String(u).slice(base.length),
      auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
    }));
}

const mkConn = (over: Partial<Connection> = {}): Connection =>
  ({
    id: 'srv-a',
    serverUrl: AWAY,
    name: 'Hearthside',
    token: 'secret',
    user: { id: 1, username: 'a', role: 'user', disabled: false },
    addresses: { home: HOME, away: AWAY },
    ...over,
  }) as Connection;

const setConnections = (connections: Connection[], status = 'authenticated') =>
  useSession.setState({ connections, status } as never);

const pickOf = (cid = 'srv-a') => useAddressRoute.getState().picks[cid];
/** The address the connection's requests go to now. */
const inUse = () => resolveClient('srv-a')!.baseUrl;

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(() => r()));
};

let appHandler: ((s: AppStateStatus) => void) | null = null;
let stop: (() => void) | null = null;

beforeEach(() => {
  servers = {};
  mockNetwork = { type: 'WIFI', isConnected: true };
  mockIp = '192.168.1.50';
  installFetch();
  jest.clearAllMocks();
  useAddressRoute.setState({ picks: {} });
  useReachability.setState({ online: {} });
  setConnections([]);
  usePlayer.setState({
    nowPlaying: null,
    snapshot: { state: 'idle', position: 0, trackIndex: 0 } as never,
    rate: 1,
    loadingBook: null,
  });
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
    appHandler = handler as (s: AppStateStatus) => void;
    return { remove: () => (appHandler = null) } as never;
  });
  // The runner's stop clears its module state (`proven` among it), so no test inherits a
  // proof from one that called `repick` without the runner.
  startAddressRouting()();
});

afterEach(() => {
  stop?.();
  stop = null;
  jest.restoreAllMocks();
});

describe('picking the address', () => {
  it('uses home when it answers with this server_id, the token only after that', async () => {
    servers = { [HOME]: { id: 'srv-a' }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn()]);
    await repick('srv-a');
    expect(pickOf()).toBe(HOME);
    // The probe carried no token; requests after the match go home WITH it.
    expect(requestsTo(HOME)).toEqual([{ path: '/api/v1/server', auth: undefined }]);
    await resolveClient('srv-a')!.me();
    expect(requestsTo(HOME).at(-1)).toEqual({ path: '/api/v1/me', auth: 'Bearer secret' });
  });

  it('never sends the token to a home address that answered as another server', async () => {
    // Someone else's box at the same private IP, on another network.
    servers = { [HOME]: { id: 'not-yours' }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn({ serverUrl: HOME })]); // even when paired at that address
    await repick('srv-a');
    expect(pickOf()).toBe(AWAY);
    await resolveClient('srv-a')!.me();
    await resolveClient('srv-a')!.libraries();
    expect(requestsTo(HOME)).toEqual([{ path: '/api/v1/server', auth: undefined }]);
    expect(requestsTo(AWAY).every((r) => r.auth === 'Bearer secret')).toBe(true);
  });

  it('checks an HTTP away address before sending it the token and forgets that check on a move', async () => {
    const httpAway = 'http://books.example.com';
    servers = { [HOME]: { id: 'wrong' }, [httpAway]: { id: 'wrong' }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn({ addresses: { home: HOME, away: httpAway } })]);
    await repick('srv-a');
    await resolveClient('srv-a')!.me();
    expect(requestsTo(AWAY).at(-1)).toEqual({ path: '/api/v1/me', auth: 'Bearer secret' });
    expect(requestsTo(httpAway)).toEqual([{ path: '/api/v1/server', auth: undefined }]);

    servers[httpAway].id = 'srv-a';
    await repick('srv-a');
    await resolveClient('srv-a')!.me();
    expect(requestsTo(httpAway).slice(1)).toEqual([
      { path: '/api/v1/server', auth: undefined },
      { path: '/api/v1/me', auth: 'Bearer secret' },
    ]);
    leaveHome();
    await resolveClient('srv-a')!.me();
    expect(requestsTo(AWAY)).toHaveLength(2);
    expect(requestsTo(httpAway)).toHaveLength(3);
  });

  it('keeps HTTPS if the same HTTP address is both the retained home and the advertised away', async () => {
    servers = { [HOME]: { id: 'wrong' }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn({ addresses: { home: HOME, away: HOME } })]);
    await repick('srv-a');
    await resolveClient('srv-a')!.me();
    expect(requestsTo(HOME)).toEqual([{ path: '/api/v1/server', auth: undefined }]);
    expect(requestsTo(AWAY)).toEqual([{ path: '/api/v1/me', auth: 'Bearer secret' }]);
  });

  it('falls back to away, else the paired URL, when home does not answer', async () => {
    servers = { [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn({ serverUrl: HOME })]);
    await repick('srv-a');
    expect(pickOf()).toBe(AWAY);
    setConnections([mkConn({ serverUrl: 'https://paired', addresses: { home: HOME } })]);
    await repick('srv-a');
    expect(pickOf()).toBeUndefined(); // the paired URL: no pick
    expect(resolveClient('srv-a')!.baseUrl).toBe('https://paired');
  });

  it('asks nothing for a connection without a home address', async () => {
    setConnections([mkConn({ addresses: { away: AWAY } })]);
    await repick('srv-a');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pickOf()).toBeUndefined();
  });

  it('lets the newest re-pick win over an older, slower probe', async () => {
    const answers: ((id: string | null) => void)[] = [];
    stop = startAddressRouting({
      probe: () => new Promise<string | null>((r) => answers.push(r)),
    });
    setConnections([mkConn()]);
    await flush();
    const older = repick('srv-a');
    const newer = repick('srv-a');
    answers.at(-1)!(null); // the newest: home is gone
    await newer;
    answers.forEach((answer) => answer('srv-a')); // the older ones answer late
    await older;
    await flush();
    expect(inUse()).toBe(AWAY);
  });

  it('the default probe asks /server without a token and reads its server_id', async () => {
    servers = { [HOME]: { id: 'srv-a' } };
    await expect(probeServerId(HOME)).resolves.toBe('srv-a');
    await expect(probeServerId('http://10.0.0.9')).resolves.toBeNull();
    expect(requestsTo(HOME)).toEqual([{ path: '/api/v1/server', auth: undefined }]);
    servers[HOME].starting = true;
    await expect(probeServerId(HOME)).resolves.toBe(PROBE_STARTING);
  });
});

describe('when it re-picks', () => {
  it('at launch, once the session has loaded, then reads the addresses', async () => {
    servers = {
      [HOME]: { id: 'srv-a', addresses: true, answer: { home: HOME, away: AWAY } },
      [AWAY]: { id: 'srv-a', addresses: true },
    };
    setConnections([mkConn({ addresses: { home: HOME } })], 'loading');
    stop = startAddressRouting();
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    useSession.setState({ status: 'authenticated' } as never);
    await flush();
    expect(pickOf()).toBe(HOME);
    // The addresses were read through the picked (home) address and kept.
    expect(requestsTo(HOME).map((r) => r.path)).toContain('/api/v1/addresses');
    expect(useSession.getState().connections[0].addresses).toEqual({ home: HOME, away: AWAY });
  });

  it('at once when the connection is marked offline', async () => {
    servers = { [HOME]: { id: 'srv-a' }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn()]);
    stop = startAddressRouting();
    await flush();
    expect(pickOf()).toBe(HOME);
    delete servers[HOME]; // left home
    useReachability.setState({ online: { 'srv-a': false } });
    await flush();
    expect(inUse()).toBe(AWAY);
  });

  it('keeps home while the server starts, offline until it answers, then refetches', async () => {
    servers = {
      [HOME]: { id: 'srv-a', addresses: true, answer: { home: HOME, away: AWAY } },
      [AWAY]: { id: 'srv-a', addresses: true },
    };
    setConnections([mkConn()]);
    stop = startAddressRouting();
    await flush();
    expect(inUse()).toBe(HOME);
    const reconnected = jest.fn();
    const unsub = onReconnect(reconnected);
    // An upgrade's migration: home is at the start gate, and away does not loop back in.
    servers[HOME].starting = true;
    delete servers[AWAY];
    fetchMock.mockClear();
    await checkReachability('srv-a');
    await flush();
    expect(useReachability.getState().online['srv-a']).toBe(false);
    // The re-pick asked home, which was reached: the connection stays there.
    expect(requestsTo(HOME)).toContainEqual({ path: '/api/v1/server', auth: undefined });
    expect(inUse()).toBe(HOME);
    expect(reconnected).not.toHaveBeenCalled();

    servers[HOME].starting = false; // the gate opens
    await checkReachability('srv-a');
    await flush();
    unsub();
    expect(useReachability.getState().online['srv-a']).toBe(true);
    expect(reconnected).toHaveBeenCalledWith('srv-a', undefined);
    expect(requestsTo(HOME).map((r) => r.path)).toContain('/api/v1/addresses');
    expect(requestsTo(AWAY)).toEqual([]);
  });

  // fe#610 (CALL: as it is): an answer at home that names no server and is not the start gate
  // (the rate limit's 429, a proxy's 502 for a server that is down) is no answer, so the phone
  // goes to its away address, even from a home a probe proved.
  it.each([429, 502])('takes a %i at home as no answer and moves away', async (status) => {
    servers = { [HOME]: { id: 'srv-a' }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn()]);
    stop = startAddressRouting();
    await flush();
    expect(inUse()).toBe(HOME);
    servers[HOME] = { id: 'srv-a', refusal: status };
    await repick('srv-a');
    expect(inUse()).toBe(AWAY);
  });

  it('never keeps a paired home URL at the start gate before a probe proved it here', async () => {
    // Launch on another network: the paired URL is home, and the box there is starting.
    servers = { [HOME]: { id: 'srv-b', starting: true }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn({ serverUrl: HOME })]);
    await repick('srv-a');
    expect(pickOf()).toBe(AWAY);
    expect(requestsTo(HOME)).toEqual([{ path: '/api/v1/server', auth: undefined }]);
  });

  it('counts a paired home URL used as the fallback as proving nothing', async () => {
    // Paired at home with no away address: the fallback is home itself, unchecked.
    servers = { [HOME]: { id: 'srv-a', starting: true }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn({ serverUrl: HOME, addresses: { home: HOME } })]);
    await repick('srv-a');
    expect(inUse()).toBe(HOME);
    // An away address learnt later: the starting home was never proven, so it is left.
    setConnections([mkConn({ serverUrl: HOME })]);
    await repick('srv-a');
    expect(pickOf()).toBe(AWAY);
  });

  it('forgets a proof on any network event: a start gate there keeps nothing', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    try {
      servers = { [HOME]: { id: 'srv-a' }, [AWAY]: { id: 'srv-a' } };
      setConnections([mkConn()]);
      stop = startAddressRouting();
      await flush();
      expect(inUse()).toBe(HOME);
      // Another Wi-Fi that hands the device the same IP address: nothing shows the move,
      // and the box at the home IP there answers at a start gate.
      servers[HOME] = { id: 'srv-b', starting: true };
      mockNetworkListener!({ type: 'WIFI', isConnected: true });
      jest.advanceTimersByTime(NETWORK_SETTLE_MS);
      await flush();
      expect(inUse()).toBe(AWAY);
      // Back on home, proven again; the same after a return to the foreground.
      servers[HOME] = { id: 'srv-a' };
      await repick('srv-a');
      expect(inUse()).toBe(HOME);
      servers[HOME] = { id: 'srv-b', starting: true };
      appHandler!('background');
      appHandler!('active');
      await flush();
      expect(inUse()).toBe(AWAY);
    } finally {
      jest.useRealTimers();
    }
  });

  it('on a network change and when the app comes back to the foreground', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    try {
      servers = { [AWAY]: { id: 'srv-a' } };
      setConnections([mkConn()]);
      stop = startAddressRouting();
      await flush();
      expect(pickOf()).toBeUndefined();
      servers[HOME] = { id: 'srv-a' }; // arrived home
      mockNetworkListener!({ type: 'WIFI', isConnected: true });
      jest.advanceTimersByTime(NETWORK_SETTLE_MS);
      await flush();
      expect(pickOf()).toBe(HOME);
      delete servers[HOME];
      appHandler!('background');
      appHandler!('active');
      await flush();
      expect(pickOf()).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks home once for a burst of changes that keep the device where it is', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    try {
      const probe = jest.fn(async () => null);
      setConnections([mkConn()]);
      stop = startAddressRouting({ probe });
      await flush();
      expect(probe).toHaveBeenCalledTimes(1); // launch
      for (let i = 0; i < 4; i++) {
        mockNetworkListener!({ type: 'WIFI', isConnected: true });
        jest.advanceTimersByTime(NETWORK_SETTLE_MS / 2);
      }
      expect(probe).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(NETWORK_SETTLE_MS);
      await flush();
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('drops a home pick at once when the device moves to another network', async () => {
    servers = { [HOME]: { id: 'srv-a' }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn()]);
    stop = startAddressRouting();
    await flush();
    expect(inUse()).toBe(HOME);
    // The same network changing (Android reports capability changes): no switch.
    mockNetworkListener!({ type: 'WIFI', isConnected: true });
    expect(inUse()).toBe(HOME);
    await flush();
    expect(inUse()).toBe(HOME);
    // Another network: away BEFORE anything is sent, so a request made now can't take the
    // token to a box at the same IP there; home is checked again and wins when it answers.
    mockNetworkListener!({ type: 'CELLULAR', isConnected: true });
    expect(inUse()).toBe(AWAY);
    await flush();
    expect(inUse()).toBe(HOME); // (here the same server still answers)
    // Losing the connection counts as a move too.
    delete servers[HOME];
    mockNetworkListener!({ type: 'NONE', isConnected: false });
    expect(inUse()).toBe(AWAY);
    await flush();
    expect(inUse()).toBe(AWAY);
  });

  it('drops a device paired at home to its away address on a move, and back', async () => {
    servers = { [HOME]: { id: 'srv-a' }, [AWAY]: { id: 'srv-a' } };
    setConnections([mkConn({ serverUrl: HOME })]);
    stop = startAddressRouting();
    await flush();
    expect(inUse()).toBe(HOME);
    delete servers[HOME];
    mockNetworkListener!({ type: 'CELLULAR', isConnected: true });
    expect(inUse()).toBe(AWAY);
    await flush();
    expect(inUse()).toBe(AWAY);
    // Back home: the foreground reads the network (a move) and checks home again.
    servers[HOME] = { id: 'srv-a' };
    mockNetwork = { type: 'WIFI', isConnected: true };
    appHandler!('background');
    appHandler!('active');
    await flush();
    expect(inUse()).toBe(HOME);
  });

  describe('one Wi-Fi to another (the type stays the same)', () => {
    const fakeTimers = () =>
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    /** A home probe answering `homeId`, recording the address in use at each call. */
    let homeId: string | null;
    let inUseAtProbe: string[];
    const probe = jest.fn(async () => {
      inUseAtProbe.push(inUse());
      return homeId;
    });
    const startAtHome = async () => {
      homeId = 'srv-a';
      inUseAtProbe = [];
      servers = { [AWAY]: { id: 'srv-a' } };
      setConnections([mkConn()]);
      stop = startAddressRouting({ probe });
      await flush();
      expect(inUse()).toBe(HOME);
      probe.mockClear();
      fetchMock.mockClear(); // the launch's reads, through the home address it confirmed
      inUseAtProbe = [];
    };

    it('drops home at once on a new IP address, before any probe or settle', async () => {
      fakeTimers();
      try {
        await startAtHome();
        homeId = 'not-yours'; // another box at the same private IP on the new network
        mockIp = '10.0.0.7';
        mockNetworkListener!({ type: 'WIFI', isConnected: true });
        await flush(); // the IP read only: no timer has run
        expect(inUse()).toBe(AWAY);
        expect(inUseAtProbe).toEqual([AWAY]); // home was dropped before it was asked again
        jest.advanceTimersByTime(NETWORK_SETTLE_MS * 2);
        await flush();
        expect(probe).toHaveBeenCalledTimes(1); // the move's re-pick replaced the settle
        await resolveClient('srv-a')!.me();
        expect(requestsTo(HOME)).toEqual([]); // the token never went to the other box
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps home through a burst of events with the same IP address (no flapping)', async () => {
      fakeTimers();
      try {
        await startAtHome();
        const switches: unknown[] = [];
        const unsub = useAddressRoute.subscribe((s) => switches.push(s.picks));
        for (let i = 0; i < 4; i++) {
          mockNetworkListener!({ type: 'WIFI', isConnected: true });
          await flush();
          expect(inUse()).toBe(HOME);
          jest.advanceTimersByTime(NETWORK_SETTLE_MS / 2);
        }
        expect(probe).not.toHaveBeenCalled();
        jest.advanceTimersByTime(NETWORK_SETTLE_MS);
        await flush();
        expect(probe).toHaveBeenCalledTimes(1);
        expect(inUse()).toBe(HOME);
        expect(switches).toEqual([]); // the pick never changed, so nothing restarted
        unsub();
      } finally {
        jest.useRealTimers();
      }
    });

    it('an IP address that cannot be read is no move by itself', async () => {
      await startAtHome();
      for (const unknown of ['0.0.0.0', '', new Error('no permission')]) {
        mockIp = unknown;
        mockNetworkListener!({ type: 'WIFI', isConnected: true });
        await flush();
        expect(inUse()).toBe(HOME);
      }
      // The last address known is kept to compare with: the same one is no move...
      mockIp = '192.168.1.50';
      mockNetworkListener!({ type: 'WIFI', isConnected: true });
      await flush();
      expect(inUse()).toBe(HOME);
      // ...another one is.
      homeId = null;
      mockIp = '10.0.0.7';
      mockNetworkListener!({ type: 'WIFI', isConnected: true });
      await flush();
      expect(inUseAtProbe.at(-1)).toBe(AWAY);
      expect(inUse()).toBe(AWAY);
    });

    it('back in the foreground on another Wi-Fi: home is dropped before the first requests', async () => {
      await startAtHome();
      appHandler!('background');
      // Suspended: the device joins another Wi-Fi, no event reaches JS.
      homeId = 'not-yours';
      mockIp = '10.0.0.7';
      // What sends requests on the foreground event may run before the runner's own
      // handler: it waits for the check all the same.
      let usedAfterCheck: string | null = null;
      const checked = networkChecked().then(() => {
        usedAfterCheck = inUse();
      });
      await flush();
      expect(usedAfterCheck).toBeNull(); // due since the app left
      appHandler!('active');
      await checked;
      expect(usedAfterCheck).toBe(AWAY);
      await flush();
      expect(inUse()).toBe(AWAY);
      expect(inUseAtProbe).toEqual([AWAY]);
    });

    it('back in the foreground on the same network: home stays, and the wait ends', async () => {
      await startAtHome();
      appHandler!('background');
      const checked = networkChecked();
      appHandler!('active');
      await checked;
      expect(inUse()).toBe(HOME);
      await expect(networkChecked()).resolves.toBeUndefined(); // nothing due now
    });

    it('the wait never outlasts NETWORK_CHECK_MAX_MS, and ends with the runner', async () => {
      fakeTimers();
      try {
        await startAtHome();
        appHandler!('background');
        let done = false;
        void networkChecked().then(() => (done = true));
        jest.advanceTimersByTime(NETWORK_CHECK_MAX_MS);
        await flush();
        expect(done).toBe(true); // the app never came back: nothing waits for ever
        let ended = false;
        void networkChecked().then(() => (ended = true));
        stop!();
        stop = null;
        await flush();
        expect(ended).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('when a connection learns new addresses, and drops the pick of a removed one', async () => {
    servers = { [HOME]: { id: 'srv-a' } };
    setConnections([mkConn({ addresses: undefined })]);
    stop = startAddressRouting();
    await flush();
    expect(pickOf()).toBeUndefined();
    setConnections([mkConn()]);
    await flush();
    expect(pickOf()).toBe(HOME);
    setConnections([]);
    await flush();
    expect(useAddressRoute.getState().picks).toEqual({});
  });

  it('does nothing at all on web', async () => {
    const os = Platform.OS;
    Platform.OS = 'web';
    try {
      servers = { [HOME]: { id: 'srv-a' } };
      setConnections([mkConn()]);
      stop = startAddressRouting();
      await flush();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockNetworkListener).toBeNull();
    } finally {
      Platform.OS = os;
    }
  });
});

describe('coming home without a trigger', () => {
  // Walking in the door raises no network event the runner hears (Wi-Fi joins, the app
  // stays open): the iPhone needed a foreground, the Pixel once stayed away for 60 s.
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  /** A probe whose answers the test releases, counting the home probes. */
  function heldProbe() {
    const calls: { url: string; answer: (id: string | null) => void }[] = [];
    const probe = (url: string) =>
      new Promise<string | null>((resolve) => calls.push({ url, answer: resolve }));
    return { calls, probe };
  }

  it('asks home again every so often in the foreground while away, and switches', async () => {
    const { calls, probe } = heldProbe();
    setConnections([mkConn()]);
    stop = startAddressRouting({ probe });
    await flush();
    expect(calls).toHaveLength(1); // launch
    calls[0].answer(null); // not home yet
    await flush();
    expect(inUse()).toBe(AWAY);
    jest.advanceTimersByTime(HOME_RECHECK_MS - 1);
    expect(calls).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe(HOME);
    calls[1].answer('srv-a'); // home now
    await flush();
    expect(inUse()).toBe(HOME);
  });

  // fe#610 (CALL: as it is): at launch nothing has proved home yet, so a home at its start
  // gate is left for away; the next home check finds it ready and comes back.
  it('at launch, a home at its start gate is left for away until the next home check', async () => {
    const calls: { url: string; answer: (a: string | typeof PROBE_STARTING | null) => void }[] = [];
    const probe = (url: string) =>
      new Promise<string | typeof PROBE_STARTING | null>((resolve) =>
        calls.push({ url, answer: resolve }),
      );
    setConnections([mkConn()]);
    stop = startAddressRouting({ probe });
    await flush();
    expect(calls).toHaveLength(1);
    calls[0].answer(PROBE_STARTING);
    await flush();
    expect(inUse()).toBe(AWAY);
    jest.advanceTimersByTime(HOME_RECHECK_MS);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe(HOME);
    calls[1].answer('srv-a'); // the gate opened
    await flush();
    expect(inUse()).toBe(HOME);
  });

  it('on home while idle, notices home stop answering within one interval and goes away', async () => {
    // The Pixel pass: the home proxy stopped with the app idle on Me > Account, and 2 of
    // 3 tries never switched (nothing else was sent that could fail).
    const { calls, probe } = heldProbe();
    setConnections([mkConn()]);
    stop = startAddressRouting({ probe });
    await flush();
    calls[0].answer('srv-a');
    await flush();
    expect(inUse()).toBe(HOME);
    jest.advanceTimersByTime(HOME_RECHECK_MS);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe(HOME);
    calls[1].answer(null); // home is gone
    await flush();
    expect(inUse()).toBe(AWAY);
    // And back once home answers again.
    jest.advanceTimersByTime(HOME_RECHECK_MS);
    expect(calls).toHaveLength(3);
    calls[2].answer('srv-a');
    await flush();
    expect(inUse()).toBe(HOME);
  });

  it('on home while home keeps answering: one tokenless probe per interval, no change', async () => {
    const { calls, probe } = heldProbe();
    setConnections([mkConn()]);
    stop = startAddressRouting({ probe });
    await flush();
    calls[0].answer('srv-a');
    await flush();
    const changes: unknown[] = [];
    const unsub = useAddressRoute.subscribe((s) => changes.push(s.picks));
    for (let i = 1; i <= 3; i++) {
      jest.advanceTimersByTime(HOME_RECHECK_MS);
      expect(calls).toHaveLength(i + 1);
      calls[i].answer('srv-a');
      await flush();
      expect(inUse()).toBe(HOME);
    }
    unsub();
    expect(changes).toEqual([]); // no flapping: the pick never changed
  });

  it('on home, a home that answers as another server is left (another network)', async () => {
    const { calls, probe } = heldProbe();
    setConnections([mkConn()]);
    stop = startAddressRouting({ probe });
    await flush();
    calls[0].answer('srv-a');
    await flush();
    jest.advanceTimersByTime(HOME_RECHECK_MS);
    calls[1].answer('someone-else');
    await flush();
    expect(inUse()).toBe(AWAY);
  });

  it('on home, stops checking in the background', async () => {
    const { calls, probe } = heldProbe();
    setConnections([mkConn()]);
    stop = startAddressRouting({ probe });
    await flush();
    calls[0].answer('srv-a');
    await flush();
    appHandler!('background');
    jest.advanceTimersByTime(HOME_RECHECK_MS * 3);
    expect(calls).toHaveLength(1);
    expect(inUse()).toBe(HOME);
  });

  it('keeps one probe in flight per connection', async () => {
    const { calls, probe } = heldProbe();
    setConnections([mkConn()]);
    stop = startAddressRouting({ probe });
    await flush();
    calls[0].answer(null);
    await flush();
    jest.advanceTimersByTime(HOME_RECHECK_MS);
    expect(calls).toHaveLength(2);
    // That probe hangs (a home IP from another network times out): no second one.
    jest.advanceTimersByTime(HOME_RECHECK_MS * 2);
    expect(calls).toHaveLength(2);
    calls[1].answer(null);
    await flush();
    jest.advanceTimersByTime(HOME_RECHECK_MS);
    expect(calls).toHaveLength(3);
    calls[2].answer(null);
    await flush();
  });

  it('stops in the background and starts again in the foreground', async () => {
    const { calls, probe } = heldProbe();
    setConnections([mkConn()]);
    stop = startAddressRouting({ probe });
    await flush();
    calls[0].answer(null);
    await flush();
    appHandler!('background');
    jest.advanceTimersByTime(HOME_RECHECK_MS * 3);
    expect(calls).toHaveLength(1);
    appHandler!('active'); // the foreground re-pick
    await flush();
    expect(calls).toHaveLength(2);
    calls[1].answer(null);
    await flush();
    jest.advanceTimersByTime(HOME_RECHECK_MS);
    expect(calls).toHaveLength(3);
  });

  it('asks nothing for a connection without a home address, and stops with the runner', async () => {
    const { calls, probe } = heldProbe();
    setConnections([mkConn({ addresses: { away: AWAY } })]);
    stop = startAddressRouting({ probe });
    await flush();
    jest.advanceTimersByTime(HOME_RECHECK_MS * 2);
    expect(calls).toHaveLength(0);
    setConnections([mkConn()]);
    await flush();
    calls[0].answer(null);
    await flush();
    stop();
    stop = null;
    jest.advanceTimersByTime(HOME_RECHECK_MS * 2);
    expect(calls).toHaveLength(1);
  });
});

describe('refreshing the addresses', () => {
  it('never asks a server without the addresses flag', async () => {
    servers = { [AWAY]: { id: 'srv-a', addresses: false } };
    setConnections([mkConn({ addresses: undefined })]);
    await refreshAddresses('srv-a');
    expect(requestsTo(AWAY).map((r) => r.path)).toEqual(['/api/v1/server']);
  });

  it('keeps a known home address that an answer from outside cannot know', async () => {
    servers = { [AWAY]: { id: 'srv-a', addresses: true, answer: { away: AWAY } } };
    setConnections([mkConn({ addresses: { home: HOME } })]);
    await refreshAddresses('srv-a');
    expect(useSession.getState().connections[0].addresses).toEqual({ home: HOME, away: AWAY });
  });

  it('reads them again when the connection comes back', async () => {
    servers = {};
    setConnections([mkConn({ addresses: undefined })]);
    stop = startAddressRouting();
    await flush();
    servers = { [AWAY]: { id: 'srv-a', addresses: true, answer: { away: AWAY } } };
    useReachability.setState({ online: { 'srv-a': false } });
    noteSuccess('srv-a');
    await flush();
    expect(useSession.getState().connections[0].addresses).toEqual({ away: AWAY });
  });
});

describe('the playing book', () => {
  const track = (base: string, i: number) => ({
    url: `${base}/api/v1/libraries/1/stream?path=Book/${i}.mp3&token=secret`,
  });
  const playing = (base: string): NowPlaying =>
    ({
      connectionId: 'srv-a',
      libraryId: 1,
      path: 'Book',
      title: 'Book',
      author: '',
      cover: '',
      queue: { tracks: [track(base, 0), track(base, 1)] },
    }) as unknown as NowPlaying;
  const load = (np: NowPlaying, state = 'playing', position = 754) =>
    usePlayer.setState({
      nowPlaying: np,
      snapshot: { state, position, trackIndex: 0 } as never,
      rate: 1.4,
      loadingBook: null,
    });

  beforeEach(() => setConnections([mkConn()]));
  afterEach(() => useAddressRoute.setState({ picks: {} }));

  it('restarts a streamed book playing from the previous address, in place', async () => {
    load(playing(AWAY));
    useAddressRoute.setState({ picks: { 'srv-a': HOME } });
    followPlayingBook();
    expect(startBookInPlace).toHaveBeenCalledWith(
      { connectionId: 'srv-a', libraryId: 1, path: 'Book' },
      { position: 754, speed: 1.4 },
      // No press of the listener's: it ends no start of theirs (fe#716).
      { press: noPress() },
    );
  });

  it('leaves the playing book alone while a start of another one is on its way', () => {
    mockUnderWay = true;
    try {
      load(playing(AWAY));
      useAddressRoute.setState({ picks: { 'srv-a': HOME } });
      followPlayingBook();
      expect(startBookInPlace).not.toHaveBeenCalled();
    } finally {
      mockUnderWay = false;
    }
    // Moved at the next report, once that start came to nothing.
    load(playing(AWAY), 'playing', 755);
    expect(startBookInPlace).not.toHaveBeenCalled();
    followPlayingBook();
    expect(startBookInPlace).toHaveBeenCalledTimes(1);
  });

  // fe#716: the book played again (a chapter row, a pause and play) while its move was read.
  it('moves the book at a later report when a press ended the first move', async () => {
    jest.mocked(startBookInPlace).mockImplementationOnce(async () => {
      playPressed();
      return true;
    });
    load(playing(AWAY));
    useAddressRoute.setState({ picks: { 'srv-a': HOME } });
    followPlayingBook();
    await flush();
    followPlayingBook();
    expect(startBookInPlace).toHaveBeenCalledTimes(2);
    await flush();
    // Moved in vain, with no press since: not tried again.
    followPlayingBook();
    expect(startBookInPlace).toHaveBeenCalledTimes(2);
  });

  it('leaves a book on the address in use alone', () => {
    load(playing(HOME));
    useAddressRoute.setState({ picks: { 'srv-a': HOME } });
    followPlayingBook();
    expect(startBookInPlace).not.toHaveBeenCalled();
  });

  it('never starts a paused book, but restarts it at the next press on play', async () => {
    stop = startAddressRouting({ probe: async () => null });
    await flush();
    const np = playing(AWAY);
    load(np, 'paused');
    useAddressRoute.setState({ picks: { 'srv-a': HOME } });
    expect(startBookInPlace).not.toHaveBeenCalled();
    load(np, 'loading'); // the press: the engine is trying the old address
    expect(startBookInPlace).toHaveBeenCalledTimes(1);
  });

  it('leaves a downloaded book, a book still loading, or one with no place yet', () => {
    useAddressRoute.setState({ picks: { 'srv-a': HOME } });
    const local = {
      ...playing(AWAY),
      queue: { tracks: [{ url: 'file:///downloads/srv-a/1/book/0.mp3' }] },
    } as unknown as NowPlaying;
    load(local);
    followPlayingBook();
    load(playing(AWAY));
    usePlayer.setState({ loadingBook: 'srv-a:1:Book' });
    followPlayingBook();
    load(playing(AWAY), 'playing', 0);
    followPlayingBook();
    load(playing(AWAY), 'error');
    followPlayingBook();
    expect(startBookInPlace).not.toHaveBeenCalled();
  });

  it('does not retry a failed restart on every tick', async () => {
    jest.mocked(startBookInPlace).mockRejectedValueOnce(new Error('unreachable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const np = playing(AWAY);
    load(np);
    useAddressRoute.setState({ picks: { 'srv-a': HOME } });
    followPlayingBook();
    await flush();
    load(np, 'playing', 760);
    followPlayingBook();
    expect(startBookInPlace).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });
});
