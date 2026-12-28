import { focusManager, onlineManager, QueryClient } from '@tanstack/react-query';

import type { Book, PodcastEpisode, Progress } from '@/api/types';
import type { DownloadEntry, DownloadOrigin } from '@/downloads/types';
import { episodeBook, podcastEpisode, podcastShow } from '@/testing/podcast-fixtures';

// The controller's collaborators, faked: two servers whose clients answer from `servers`
// below, the person listening, the player, and a downloads store that records what was
// queued and pruned.
jest.mock('@/api/provider', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { QueryClient: QC } = require('@tanstack/react-query');
  // No clean-up timers of the cache's own: the tests count the controller's.
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } }),
  };
});
jest.mock('@/api/connection-clients', () => ({ resolveClient: jest.fn() }));
// The device's network, as expo-network reports it (`onNetworkChange` is the real one).
type Net = { type: string; isConnected: boolean; isInternetReachable: boolean };
const WIFI: Net = { type: 'WIFI', isConnected: true, isInternetReachable: true };
const CELLULAR: Net = { ...WIFI, type: 'CELLULAR' };
let mockNet = WIFI;
const mockNetworkListeners = new Set<(s: Net) => void>();
jest.mock('expo-network', () => ({
  ...jest.requireActual('expo-network'),
  getNetworkStateAsync: async () => mockNet,
  addNetworkStateListener: (fn: (s: Net) => void) => {
    mockNetworkListeners.add(fn);
    return { remove: () => mockNetworkListeners.delete(fn) };
  },
}));
/** The device reports `net`, whether or not it changed. */
const reportNetwork = (net: Net) => {
  mockNet = net;
  mockNetworkListeners.forEach((fn) => fn(net));
};
jest.mock('@/lib/network', () => ({
  ...jest.requireActual('@/lib/network'),
  canAutoDownload: jest.fn(async () => true),
}));
const mockAppListeners = new Set<(away: boolean) => void>();
jest.mock('@/lib/app-activity', () => ({
  ...jest.requireActual('@/lib/app-activity'),
  onAppStateEdge: (_reading: unknown, fn: (away: boolean) => void) => {
    mockAppListeners.add(fn);
    return () => mockAppListeners.delete(fn);
  },
}));
let mockLoaded: { connectionId: string; libraryId: number; path: string } | null = null;
jest.mock('@/playback/store', () => ({
  usePlayer: { getState: () => ({}) },
  selectBookKey: () =>
    mockLoaded && `${mockLoaded.connectionId}:${mockLoaded.libraryId}:${mockLoaded.path}`,
}));
let mockPeople = { hydrated: true, kids: false, ids: ['c1', 'c2'] };
const mockPeopleListeners = new Set<() => void>();
jest.mock('@/stores/profiles', () => ({
  activeProfile: () => (mockPeople.kids ? { kids: { bedtime: '19:30' } } : {}),
  profileConnectionIds: () => mockPeople.ids,
  useProfiles: {
    getState: () => ({ hydrated: mockPeople.hydrated }),
    subscribe: (fn: () => void) => {
      mockPeopleListeners.add(fn);
      return () => mockPeopleListeners.delete(fn);
    },
  },
}));
jest.mock('@/stores/session', () => ({
  useSession: { getState: () => ({ connections: [] }), subscribe: () => () => {} },
  onConnectionRemoved: () => () => {},
}));
let mockMirror: Record<string, unknown> = {};
let mockPending: string[] = [];
jest.mock('@/playback/progress-sync', () => ({
  readLocalPlaces: async () => ({ mirror: mockMirror, pending: new Set(mockPending) }),
  resumeLookupOf: (
    server: { finished: boolean; position: number } | null,
    local: { mirror: Record<string, { finished: boolean; position: number }> },
    cid: string,
    lib: number,
    path: string,
  ) => {
    const progress = local.mirror[`${cid}:${lib}:${path}`] ?? server;
    return progress ? { kind: 'progress', progress } : { kind: 'empty' };
  },
}));
jest.mock('@/downloads/engine', () => ({
  engine: { storageEstimate: jest.fn(async () => null) },
}));
const mockDeclined = new Set<string>();
jest.mock('@/downloads/store', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { create: make } = require('zustand');
  return {
    isDeclined: (_c: string, _l: number, path: string) => mockDeclined.has(path),
    useDownloads: make(() => ({ entries: {}, elsewhere: {}, supported: true, hydrated: true })),
  };
});

/* eslint-disable import/first */
import { resolveClient } from '@/api/connection-clients';
import { qk } from '@/api/hooks';
import { queryClient } from '@/api/provider';
import { noteSuccess, useReachability } from '@/api/reachability';
import { engine } from '@/downloads/engine';
import {
  runLatestEpisodes,
  startLatestEpisodes,
  useLatestEpisodes,
} from '@/downloads/latest-episodes-controller';
import { carryOutPlan, SETTLE_MS } from '@/downloads/plan-runner';
import { useDownloads } from '@/downloads/store';
import { canAutoDownload } from '@/lib/network';
import { useSettings } from '@/stores/settings';
/* eslint-enable import/first */

const GB = 1024 ** 3;

const ep = (n: number, over: Partial<PodcastEpisode> = {}) =>
  podcastEpisode({
    path: `Show/${n}.mp3`,
    title: `Episode ${n}`,
    published: `2026-12-0${n}T00:00:00Z`,
    size: 1024 ** 2,
    ...over,
  });

const item = (path: string) =>
  episodeBook(
    { library_id: 7, rel_path: path, title: path, size: 1024 ** 2 },
    { show_path: 'Show', published: null, downloaded: true },
  );

type Server = {
  podcasts: boolean;
  shows: string[];
  episodes: PodcastEpisode[];
  progress: Partial<Progress>[];
  down?: boolean;
};
let servers: Record<string, Server>;

function clientOf(cid: string) {
  const answer =
    <T>(make: (s: Server) => T) =>
    async () => {
      if (servers[cid].down) throw new TypeError('Failed to fetch');
      return make(servers[cid]);
    };
  return {
    libraries: jest.fn(
      answer((s) => [{ id: 7, name: 'Pods', kind: s.podcasts ? 'podcasts' : 'books' }]),
    ),
    myPodcasts: jest.fn(
      answer((s) => ({
        shows: s.shows.map((path) => podcastShow({ library_id: 7, path })),
        requests: [],
      })),
    ),
    podcastEpisodes: jest.fn(answer((s) => ({ episodes: s.episodes, next_cursor: null }))),
    allProgress: jest.fn(answer((s) => s.progress)),
    item: jest.fn(async (_lib: number, path: string) => item(path)),
    chapters: jest.fn(async (_lib: number, path: string) => ({ path, chapters: [], files: [] })),
  };
}
let clients: Record<string, ReturnType<typeof clientOf>>;
const requests = () =>
  Object.values(clients)
    .flatMap((c) => Object.values(c))
    .reduce((n, fn) => n + fn.mock.calls.length, 0);

const entry = (cid: string, path: string, over: Partial<DownloadEntry> = {}) => ({
  [`${cid}:7:${path}`]: {
    connectionId: cid,
    libraryId: 7,
    path,
    status: 'downloaded',
    origin: 'episodes',
    bytes: 1,
    totalBytes: 1,
    manifest: { book: item(path) },
    ...over,
  } as unknown as DownloadEntry,
});
const setEntries = (...list: Record<string, DownloadEntry>[]) =>
  useDownloads.setState({ entries: Object.assign({}, ...list) });

const download = jest.fn();
const prune = jest.fn();
const queued = () => download.mock.calls.map((c) => `${c[0]}:${c[2].rel_path}:${c[4]}`);
const pruned = () => prune.mock.calls.map((c) => `${c[0]}:${c[2]}`);

beforeEach(() => {
  (queryClient as QueryClient).clear();
  servers = {
    c1: { podcasts: true, shows: ['Show'], episodes: [ep(3), ep(2), ep(1)], progress: [] },
    c2: { podcasts: false, shows: [], episodes: [], progress: [] },
  };
  clients = { c1: clientOf('c1'), c2: clientOf('c2') };
  (resolveClient as jest.Mock).mockImplementation((cid: string) => clients[cid] ?? null);
  (canAutoDownload as jest.Mock).mockReset().mockResolvedValue(true);
  (engine.storageEstimate as jest.Mock).mockResolvedValue({
    scope: 'device',
    capacity: 128 * GB,
    free: 60 * GB,
  });
  // As the store does: an entry on its way, or one gone.
  download.mockReset().mockImplementation(async (cid: string, _lib: number, book: Book, _c, o) => {
    useDownloads.setState({
      entries: {
        ...useDownloads.getState().entries,
        ...entry(cid, book.rel_path, { status: 'queued', origin: o }),
      },
    });
    return 'queued';
  });
  prune.mockReset().mockImplementation(async (cid: string, _lib: number, path: string) => {
    const next = { ...useDownloads.getState().entries };
    delete next[`${cid}:7:${path}`];
    useDownloads.setState({ entries: next });
    return true;
  });
  useDownloads.setState({ entries: {}, supported: true, hydrated: true, download, prune });
  mockNet = WIFI;
  mockLoaded = null;
  mockMirror = {};
  mockPending = [];
  mockDeclined.clear();
  mockPeople = { hydrated: true, kids: false, ids: ['c1', 'c2'] };
  useSettings.setState({ keepEpisodes: 1, autoDownloadNext: 'wifi' });
});

describe('runLatestEpisodes', () => {
  it('downloads the newest of each followed show, as its own', async () => {
    useSettings.setState({ keepEpisodes: 3 });
    servers.c1.episodes = [ep(4, { downloaded: false }), ep(3), ep(2), ep(1)];
    await runLatestEpisodes();
    expect(queued()).toEqual([
      'c1:Show/3.mp3:episodes',
      'c1:Show/2.mp3:episodes',
      'c1:Show/1.mp3:episodes',
    ]);
    expect(useLatestEpisodes.getState().status).toBe('working');
    // A server with no podcast library is asked for nothing of theirs.
    expect(clients.c2.myPodcasts).not.toHaveBeenCalled();
  });

  it('asks nothing while it is off, while automatic downloads are, or in kids mode', async () => {
    useSettings.setState({ keepEpisodes: 0 });
    await runLatestEpisodes();
    expect(useLatestEpisodes.getState().status).toBe('off');
    useSettings.setState({ keepEpisodes: 3, autoDownloadNext: 'never' });
    await runLatestEpisodes();
    expect(useLatestEpisodes.getState().status).toBe('never');
    useSettings.setState({ autoDownloadNext: 'wifi' });
    mockPeople.kids = true;
    await runLatestEpisodes();
    mockPeople = { hydrated: false, kids: false, ids: ['c1'] };
    await runLatestEpisodes();
    mockPeople.hydrated = true;
    useDownloads.setState({ supported: false });
    await runLatestEpisodes();
    useDownloads.setState({ supported: true, hydrated: false });
    await runLatestEpisodes();
    expect(requests()).toBe(0);
  });

  // fe#721: no episodes is said only of lists that were read.
  it('says nothing is there to keep only once it has read what is', async () => {
    const said = async () => {
      (queryClient as QueryClient).clear();
      await runLatestEpisodes();
      return useLatestEpisodes.getState().status;
    };
    servers.c1.episodes = [];
    expect(await said()).toBe('idle');
    clients.c1.podcastEpisodes.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await said()).toBe('unknown');
    servers.c1.down = true;
    expect(await said()).toBe('unknown');
    servers.c1.down = false;
    mockPeople = { ...mockPeople, hydrated: false };
    expect(await said()).toBe('unknown');
    mockPeople = { ...mockPeople, hydrated: true };
    useDownloads.setState({ hydrated: false });
    expect(await said()).toBe('unknown');
  });

  it('waits for Wi-Fi with what it has kept', async () => {
    (canAutoDownload as jest.Mock).mockResolvedValue(false);
    setEntries(entry('c1', 'Show/2.mp3'));
    await runLatestEpisodes();
    expect(useLatestEpisodes.getState().status).toBe('waiting');
    expect(queued()).toEqual([]);
    expect(pruned()).toEqual([]);
  });

  it('removes the older one once the new one is on the device', async () => {
    setEntries(entry('c1', 'Show/2.mp3'), entry('c1', 'Show/3.mp3'));
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c1:Show/2.mp3']);
    expect(useLatestEpisodes.getState().status).toBe('ready');
  });

  it('keeps one in progress here before its server hears of it, or loaded', async () => {
    setEntries(
      entry('c1', 'Show/1.mp3'),
      entry('c1', 'Show/2.mp3'),
      entry('c1', 'Show/3.mp3'),
      entry('c1', 'Show/0.mp3'),
    );
    mockMirror = { 'c1:7:Show/1.mp3': { finished: false, position: 60 } };
    mockLoaded = { connectionId: 'c1', libraryId: 7, path: 'Show/2.mp3' };
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c1:Show/0.mp3']);
  });

  it('keeps one another tab has just started, its place not saved yet', async () => {
    setEntries(entry('c1', 'Show/3.mp3'), entry('c1', 'Show/2.mp3'), entry('c1', 'Show/1.mp3'));
    mockPending = ['c1:7:Show/2.mp3'];
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c1:Show/1.mp3']);
  });

  // A start waits for its server's answer: what was listened to meanwhile stays, and so does
  // everything of a server that can't say any more.
  it('decides what goes on where the listener is after the starts', async () => {
    const held = [entry('c1', 'Show/2.mp3'), entry('c1', 'Show/1.mp3'), entry('c1', 'Show/0.mp3')];
    const heardWhileItWaits = (meanwhile: () => void) => {
      const now = jest.spyOn(Date, 'now');
      const start = Date.now();
      setEntries(...held);
      clients.c1.item.mockImplementationOnce(async (_lib, path) => {
        now.mockReturnValue(start + 3 * 3600_000);
        meanwhile();
        return item(path);
      });
      return runLatestEpisodes().finally(() => now.mockRestore());
    };
    await heardWhileItWaits(() => {
      mockMirror = { 'c1:7:Show/1.mp3': { finished: false, position: 60 } };
      servers.c1.progress = [{ library_id: 7, path: 'Show/0.mp3', finished: false, position: 9 }];
    });
    expect(queued()).toEqual(['c1:Show/3.mp3:episodes']);
    expect(pruned()).toEqual([]);

    (queryClient as QueryClient).clear();
    mockMirror = {};
    servers.c1.progress = [];
    await heardWhileItWaits(() => {
      servers.c1.down = true;
    });
    expect(pruned()).toEqual([]);
  });

  // Removing one takes a while: what changed meanwhile counts for the next.
  it('asks again before each one it removes', async () => {
    const held = () =>
      setEntries(
        entry('c1', 'Show/3.mp3'),
        entry('c1', 'Show/2.mp3'),
        entry('c1', 'Show/1.mp3'),
        entry('c1', 'Show/0.mp3'),
      );
    held();
    prune.mockImplementationOnce(async () => {
      mockLoaded = { connectionId: 'c1', libraryId: 7, path: 'Show/1.mp3' };
    });
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c1:Show/2.mp3', 'c1:Show/0.mp3']);

    prune.mockClear();
    mockLoaded = null;
    held();
    prune.mockImplementationOnce(async () => useSettings.setState({ keepEpisodes: 5 }));
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c1:Show/2.mp3']);
  });

  it('pulls nothing older in once a finished one is gone, from its server too', async () => {
    servers.c1.progress = [{ library_id: 7, path: 'Show/3.mp3', finished: true, position: 1800 }];
    servers.c1.episodes = [ep(3, { downloaded: false, size: 0 }), ep(2), ep(1)];
    setEntries(entry('c1', 'Show/3.mp3'));
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c1:Show/3.mp3']);
    await runLatestEpisodes();
    expect(queued()).toEqual([]);
  });

  it('removes a finished one, and those of a show no longer followed', async () => {
    servers.c1.progress = [{ library_id: 7, path: 'Show/3.mp3', finished: true, position: 1800 }];
    setEntries(entry('c1', 'Show/3.mp3'));
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c1:Show/3.mp3']);
    expect(queued()).toEqual([]);

    prune.mockClear();
    servers.c1.shows = [];
    servers.c1.progress = [];
    (queryClient as QueryClient).clear();
    setEntries(entry('c1', 'Show/3.mp3'));
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c1:Show/3.mp3']);
  });

  it('keeps two servers with the same show apart', async () => {
    servers.c2 = { podcasts: true, shows: ['Show'], episodes: [ep(2)], progress: [] };
    setEntries(
      entry('c1', 'Show/3.mp3'),
      entry('c1', 'Show/2.mp3'),
      entry('c2', 'Show/2.mp3'),
      entry('c2', 'Show/1.mp3'),
    );
    await runLatestEpisodes();
    expect(pruned().sort()).toEqual(['c1:Show/2.mp3', 'c2:Show/1.mp3']);
  });

  it('leaves alone a server it cannot reach, and another person’s downloads', async () => {
    servers.c2 = { podcasts: true, shows: [], episodes: [], progress: [], down: true };
    setEntries(entry('c1', 'Show/3.mp3'), entry('c2', 'Show/1.mp3'), entry('c9', 'Show/1.mp3'));
    await runLatestEpisodes();
    expect(pruned()).toEqual([]);
    // The same server, reached: it follows nothing any more.
    servers.c2.down = false;
    await runLatestEpisodes();
    expect(pruned()).toEqual(['c2:Show/1.mp3']);
  });

  it('starts and removes nothing once the setting changed while it read', async () => {
    setEntries(entry('c1', 'Show/1.mp3'), entry('c1', 'Show/3.mp3'));
    clients.c1.podcastEpisodes.mockImplementationOnce(async () => {
      useSettings.setState({ keepEpisodes: 5 });
      return { episodes: [ep(3)], next_cursor: null };
    });
    await runLatestEpisodes();
    expect(queued()).toEqual([]);
    expect(pruned()).toEqual([]);
  });

  // The app coming back in front marks every answer stale: a glance at the phone must not
  // read every show again, but a list the show's page read since may know more.
  it('reads a list again only once it is old, or a newer one of the show says more', async () => {
    const qc = queryClient as QueryClient;
    const start = Date.now();
    const now = jest.spyOn(Date, 'now');
    /** How often the list was read by a plan made `minutes` after the start. */
    const readsAt = async (minutes: number) => {
      now.mockReturnValue(start + minutes * 60_000);
      await runLatestEpisodes();
      return clients.c1.podcastEpisodes.mock.calls.length;
    };
    const home = (...episodes: PodcastEpisode[]) =>
      qc.setQueryData(qk.latestEpisodes('c1', 7, 'Show', 5), { episodes, next_cursor: null });
    try {
      expect(await readsAt(0)).toBe(1);
      await qc.invalidateQueries();
      expect(await readsAt(1)).toBe(1);
      home(ep(4), ep(3));
      expect(await readsAt(2)).toBe(2);
      // Home's list read again, with nothing new in it.
      now.mockReturnValue(start + 3 * 60_000);
      home(ep(4), ep(3));
      expect(await readsAt(3)).toBe(2);
      expect(await readsAt(2 + 5)).toBe(3);
    } finally {
      now.mockRestore();
    }
  });
});

// Two tabs of the web player share the downloads, not the lists each has read.
it('reads a list again when another tab keeps an episode it does not know', async () => {
  const reads = clients.c1.podcastEpisodes;
  setEntries(entry('c1', 'Show/3.mp3'));
  await runLatestEpisodes();
  servers.c1.episodes = [ep(4), ep(3), ep(2), ep(1)];
  const theirs = entry('c1', 'Show/4.mp3');
  theirs['c1:7:Show/4.mp3'].manifest.savedAt = new Date().toISOString();
  setEntries(theirs);
  (queryClient as QueryClient).setQueryData(
    qk.latestEpisodes('c1', 7, 'Show', 20),
    (d: unknown) => d,
    { updatedAt: Date.now() - 1000 },
  );
  await runLatestEpisodes();
  // Episode 4 stands, and the 3 that tab removed for it is not fetched again.
  expect(reads).toHaveBeenCalledTimes(2);
  expect(queued()).toEqual([]);
  expect(pruned()).toEqual([]);
});

// The clock was set back since: no list read now is newer, so it would never come to rest.
it('does not read a list again for an episode dated still to come', async () => {
  const reads = clients.c1.podcastEpisodes;
  const old = entry('c1', 'Show/0.mp3');
  old['c1:7:Show/0.mp3'].manifest.savedAt = new Date(Date.now() + 3600_000).toISOString();
  setEntries(entry('c1', 'Show/3.mp3'), old);
  mockLoaded = { connectionId: 'c1', libraryId: 7, path: 'Show/0.mp3' };
  await runLatestEpisodes();
  await runLatestEpisodes();
  expect(reads).toHaveBeenCalledTimes(1);
});

it('reads an episode’s item again before taking it as gone', async () => {
  const absent = item('Show/3.mp3');
  absent.episode = { ...absent.episode!, downloaded: false };
  (queryClient as QueryClient).setQueryData(qk.item('c1', 7, 'Show/3.mp3'), absent);
  await runLatestEpisodes();
  expect(queued()).toEqual(['c1:Show/3.mp3:episodes']);
});

// The run holds the lock every tab plans under: a retry, or a read held for the network, would
// wait until this tab is seen.
it.each([true, false])(
  'ends in a hidden tab when an item cannot be read (online: %s)',
  async (online) => {
    const qc = queryClient as QueryClient;
    const options = qc.getDefaultOptions();
    qc.setDefaultOptions({ queries: { ...options.queries, retry: 1, retryDelay: 0 } });
    focusManager.setFocused(false);
    try {
      onlineManager.setOnline(online);
      clients.c1.item.mockRejectedValue(new TypeError('Failed to fetch'));
      const ended = runLatestEpisodes().then(() => 'ended');
      const waited = new Promise((r) => setTimeout(() => r('still waiting'), 200));
      expect(await Promise.race([ended, waited])).toBe('ended');
      expect(queued()).toEqual([]);
    } finally {
      focusManager.setFocused(undefined);
      onlineManager.setOnline(true);
      qc.setDefaultOptions(options);
    }
  },
);

// The status line must not go on saying "working" for an episode that will not come.
describe('an episode the store turns away', () => {
  const status = () => useLatestEpisodes.getState().status;

  it('settles on what is left when it was declined as it was about to start', async () => {
    useSettings.setState({ keepEpisodes: 3 });
    const queue = download.getMockImplementation()!;
    download.mockImplementation(async (...a: [string, number, Book]) =>
      a[2].rel_path === 'Show/3.mp3' ? 'declined' : queue(...a),
    );
    setEntries(entry('c1', 'Show/2.mp3'), entry('c1', 'Show/1.mp3'));
    await runLatestEpisodes();
    expect(status()).toBe('ready');
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('waits for Wi-Fi when the device left it meanwhile', async () => {
    (canAutoDownload as jest.Mock).mockResolvedValueOnce(true).mockResolvedValue(false);
    await runLatestEpisodes();
    expect(status()).toBe('waiting');
    expect(download).not.toHaveBeenCalled();
  });

  it('keeps the older one meanwhile, also when the Wi-Fi is back a moment later', async () => {
    setEntries(entry('c1', 'Show/2.mp3'));
    (canAutoDownload as jest.Mock)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    await runLatestEpisodes();
    expect(status()).toBe('waiting');
    expect(pruned()).toEqual([]);
  });
});

// The two planners share the runner. What the store turned away for room for one is not so for
// the other: waiting episodes make way for a book, never the other way round.
describe('no room for one planner', () => {
  const asked = async (origin: DownloadOrigin, path: string) => {
    download.mockClear();
    const { size, duration, title } = ep(1);
    await carryOutPlan({
      count: 1,
      network: 'allowed',
      window: [
        { connectionId: 'c1', libraryId: 7, path, title, size, duration, source: 'show' as const },
      ],
      origin,
      current: () => true,
      publish: () => undefined,
    });
    return queued();
  };

  it('is not no room for the other', async () => {
    download.mockResolvedValue('no-space');
    expect(await asked('episodes', 'Show/9.mp3')).toEqual(['c1:Show/9.mp3:episodes']);
    expect(await asked('episodes', 'Show/9.mp3')).toEqual([]);
    expect(await asked('keep-ahead', 'Show/9.mp3')).toEqual(['c1:Show/9.mp3:keep-ahead']);
  });

  it('does not keep the other’s mark past a change of the registry', async () => {
    download.mockResolvedValue('no-space');
    setEntries(entry('c1', 'Big.mp3'));
    expect(await asked('keep-ahead', 'Next.mp3')).toEqual(['c1:Next.mp3:keep-ahead']);
    // Room is freed while an episode is being asked for, and turned away.
    download.mockImplementation(async () => {
      setEntries();
      return 'no-space';
    });
    await asked('episodes', 'Show/9.mp3');
    expect(await asked('keep-ahead', 'Next.mp3')).toEqual(['c1:Next.mp3:keep-ahead']);
  });

  it('is asked nothing more of either once this browser cannot keep the file', async () => {
    download.mockResolvedValue('transcoded');
    expect(await asked('keep-ahead', 'Odd.mka')).toHaveLength(1);
    expect(await asked('episodes', 'Odd.mka')).toEqual([]);
  });
});

describe('startLatestEpisodes', () => {
  let stop: () => void = () => undefined;
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    stop();
    jest.useRealTimers();
  });
  const settle = async () => {
    // A change its own plan makes (a download queued, an answer landing) plans once more.
    for (let i = 0; i < 4; i++) await jest.advanceTimersByTimeAsync(SETTLE_MS);
  };

  it('costs nothing while off: no timer, no request, nothing watched but the setting', async () => {
    useSettings.setState({ keepEpisodes: 0 });
    stop = startLatestEpisodes();
    expect(jest.getTimerCount()).toBe(0);
    setEntries(entry('c1', 'Show/1.mp3'));
    expect(mockAppListeners.size + mockNetworkListeners.size + mockPeopleListeners.size).toBe(0);
    await settle();
    expect(requests()).toBe(0);
  });

  it.each([
    ['it is', { keepEpisodes: 0 }],
    ['automatic downloads are', { autoDownloadNext: 'never' }],
  ] as const)('starts when it is turned on, and rests once %s turned off', async (_what, off) => {
    useSettings.setState(off);
    stop = startLatestEpisodes();
    expect(jest.getTimerCount()).toBe(0);
    useSettings.setState({ keepEpisodes: 1, autoDownloadNext: 'wifi' });
    await settle();
    expect(queued()).toEqual(['c1:Show/3.mp3:episodes']);
    setEntries(entry('c1', 'Show/3.mp3'), entry('c1', 'Show/2.mp3'));
    useSettings.setState(off);
    expect(jest.getTimerCount()).toBe(0);
    expect(mockAppListeners.size + mockNetworkListeners.size + mockPeopleListeners.size).toBe(0);
    await settle();
    // Turning it off removes nothing.
    expect(pruned()).toEqual([]);
    expect(useLatestEpisodes.getState().status).toBe('off');
  });

  // fe#721: Android reports the network again about every 3 s, changed or not, and each report
  // put the plan off once more.
  it('makes its first plan on time while the device keeps reporting the same network', async () => {
    stop = startLatestEpisodes();
    for (let i = 0; i < 2; i++) {
      reportNetwork(WIFI);
      await jest.advanceTimersByTimeAsync(3000);
    }
    expect(queued()).toEqual(['c1:Show/3.mp3:episodes']);
  });

  // The list is a few minutes old: its item, read before the start, knows better.
  it('takes the next one for an episode its server let go of since the list', async () => {
    setEntries(entry('c1', 'Show/1.mp3'));
    clients.c1.item.mockImplementation(async (_lib, path) => {
      const there = item(path);
      return path === 'Show/3.mp3'
        ? { ...there, episode: { ...there.episode!, downloaded: false } }
        : there;
    });
    stop = startLatestEpisodes();
    await settle();
    expect(queued()).toEqual(['c1:Show/2.mp3:episodes']);
    // The older one stood in for it until then.
    expect(pruned()).toEqual([]);
    setEntries(entry('c1', 'Show/2.mp3'), entry('c1', 'Show/1.mp3'));
    await settle();
    expect(pruned()).toEqual(['c1:Show/1.mp3']);
    expect(useLatestEpisodes.getState().status).toBe('ready');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('comes to rest: with nothing changing it asks nothing more', async () => {
    stop = startLatestEpisodes();
    await settle();
    setEntries(entry('c1', 'Show/3.mp3'));
    await settle();
    const before = requests();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(requests()).toBe(before);
    expect(jest.getTimerCount()).toBe(0);
    // Another setting is not its business.
    useSettings.setState({ skipForward: 45 });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('plans again when something it reads changes, and with the app in front', async () => {
    stop = startLatestEpisodes();
    await settle();
    setEntries(entry('c1', 'Show/3.mp3'));
    await settle();
    const qc = queryClient as QueryClient;
    const planned = async (change: () => void) => {
      const estimate = engine.storageEstimate as jest.Mock;
      estimate.mockClear();
      change();
      await jest.advanceTimersByTimeAsync(SETTLE_MS);
      return estimate.mock.calls.length > 0;
    };
    expect(await planned(() => qc.setQueryData(qk.myPodcasts('c1'), (d: unknown) => d))).toBe(true);
    const list = qk.latestEpisodes('c1', 7, 'Show', 20);
    expect(await planned(() => qc.setQueryData(list, (d: unknown) => d))).toBe(true);
    // A follow or an unfollow with no screen up that reads the followed shows.
    expect(await planned(() => void qc.invalidateQueries({ queryKey: qk.myPodcasts('c1') }))).toBe(
      true,
    );
    await settle();
    // The progress list, read again as something plays, is no change; a finish is.
    const row = { library_id: 7, path: 'Show/3.mp3', position: 60 };
    const places = (finished: boolean) => () =>
      void qc.setQueryData(qk.allProgress('c1'), [{ ...row, finished }]);
    expect(await planned(places(false))).toBe(false);
    expect(await planned(places(true))).toBe(true);
    expect(await planned(() => reportNetwork(CELLULAR))).toBe(true);
    // Another Wi-Fi or a VPN reads as the same network: the server back says it.
    const back = (cid: string) => () => {
      useReachability.setState({ online: { [cid]: false } });
      noteSuccess(cid);
    };
    expect(await planned(back('c1'))).toBe(true);
    expect(await planned(back('c9'))).toBe(false);
    expect(await planned(() => mockAppListeners.forEach((fn) => fn(true)))).toBe(false);
    expect(await planned(() => mockAppListeners.forEach((fn) => fn(false)))).toBe(true);
    const listening = (ids: string[]) => () => {
      mockPeople = { ...mockPeople, ids };
      mockPeopleListeners.forEach((fn) => fn());
    };
    expect(await planned(listening(['c1', 'c2']))).toBe(false);
    expect(await planned(listening(['c1']))).toBe(true);
    expect(await planned(() => setEntries(entry('c1', 'Show/3.mp3')))).toBe(true);
  });
});
