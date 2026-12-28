import { act, fireEvent, screen, within } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { Platform } from 'react-native';

import type { Book } from '@/api/types';
import type { KeepAheadSlot, KeepAheadStatus } from '@/downloads/keep-ahead';
import type { DownloadEntry, DownloadStatus } from '@/downloads/types';
import { mountWithPortal } from '@/testing/render-overlay';

// --- the screen's collaborators -------------------------------------------------
jest.mock('@/components/player/mini-player', () => ({ useMiniPlayerInset: () => 0 }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
let mockLayout: 'phone' | 'tablet' | 'desktop' = 'desktop';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));
const mockPress = jest.fn();
jest.mock('@/components/shell/destinations', () => ({ useTabPress: () => ({ press: mockPress }) }));
jest.mock('@/components/shell/tab-root-nav', () => ({
  SubNavActions: ({ children }: { children: ReactNode }) => children,
}));
const mockOpenBook = jest.fn();
const mockOpenPlayer = jest.fn();
jest.mock('@/lib/open', () => ({
  useOpen: () => ({ openBook: mockOpenBook, openPlayer: mockOpenPlayer }),
}));
jest.mock('@/api/provider', () => ({
  useOptionalApi: () => ({ coverUrl: () => 'https://s/cover', authHeaders: () => ({}) }),
}));
let mockProgress: unknown[] = [];
let mockCaps: Record<string, boolean | undefined> = {};
jest.mock('@/api/hooks', () => ({
  useCapability: (flag: string) => mockCaps[flag],
  useSavedProgress: () => undefined,
  useServerInfo: () => ({ data: { capabilities: {} } }),
  useAllProgressAll: () => ({ progress: mockProgress, isLoading: false, error: null }),
}));
let mockSessionStatus = 'authenticated';
// The engine's measure of everything on the device (`totalBytesUsed`).
let mockMeasured = 0;
jest.mock('@/stores/session', () => {
  const connections = [
    { id: 'a', name: 'Home Library' },
    { id: 'b', name: "Maya's Shelf" },
  ];
  return {
    useSession: (sel: (s: { connections: typeof connections; status: string }) => unknown) =>
      sel({ connections, status: mockSessionStatus }),
    sessionHydrateFailed: () => false,
    // Read when the covers' reachability check loads.
    onConnectionRemoved: () => () => {},
  };
});
jest.mock('@/downloads/engine', () => ({
  engine: {
    supported: true,
    totalBytesUsed: async () => mockMeasured,
    storageEstimate: async () => ({
      scope: 'browser',
      capacity: 60 * 1024 ** 3,
      free: 50 * 1024 ** 3,
    }),
  },
}));
jest.mock('@/downloads/store', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { create: make } = require('zustand');
  const { entryBytes } = jest.requireActual<typeof import('@/downloads/downloads-view')>(
    '@/downloads/downloads-view',
  );
  const key = (c: string, l: number, p: string) => `${c}:${l}:${p}`;
  const useDownloads = make(() => ({
    entries: {},
    supported: true,
    hydrated: true,
    download: jest.fn(),
    cancel: jest.fn(),
    remove: jest.fn(async () => {}),
  }));
  return {
    downloadKey: key,
    useDownloads,
    useDownloadsOffered: () => true,
    useDownloadEntry: (c: string, l: number, p: string) =>
      useDownloads((s: { entries: Record<string, unknown> }) => s.entries[key(c, l, p)]),
    useDownloadBytes: (c: string, l: number, p: string) =>
      useDownloads((s: { entries: Record<string, DownloadEntry> }) => {
        const e = s.entries[key(c, l, p)];
        return e ? entryBytes(e) : 0;
      }),
    useDownloadElsewhere: (c: string, l: number, p: string) =>
      useDownloads((s: { elsewhere?: Record<string, true> }) => !!s.elsewhere?.[key(c, l, p)]),
    useDownloadedCoverUri: () => null,
  };
});
jest.mock('@/downloads/keep-ahead-controller', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { create: make } = require('zustand');
  return { useKeepAhead: make(() => ({ status: 'idle', slots: [] })) };
});

jest.mock('@/downloads/latest-episodes-controller', () => ({ useLatestEpisodes: () => 'idle' }));

/* eslint-disable import/first */
import { useKeepAhead } from '@/downloads/keep-ahead-controller';
import { useDownloads } from '@/downloads/store';
import { resetProfilesForTests, useProfiles } from '@/stores/profiles';
import { useSettings } from '@/stores/settings';

import { ThemeColorsProvider } from '@/theme/use-theme-colors';

import { StorageCard } from './storage-card';
import { DownloadsScreen } from './downloads-screen';
/* eslint-enable import/first */

const book = (title: string, p: Partial<Book> = {}): Book => ({
  id: 1,
  library_id: 1,
  rel_path: title,
  is_folder: true,
  title,
  author: 'Author',
  series: '',
  series_index: 0,
  narrator: '',
  duration: 3600,
  format: 'm4b',
  size: 1000,
  ...p,
});

function entry(
  title: string,
  status: DownloadStatus,
  p: Partial<DownloadEntry> = {},
): [string, DownloadEntry] {
  const connectionId = p.connectionId ?? 'a';
  return [
    `${connectionId}:1:${title}`,
    {
      connectionId,
      libraryId: 1,
      path: title,
      title,
      status,
      progress: 0,
      bytes: 0,
      totalBytes: 0,
      ...p,
      manifest: {
        book: book(title),
        chapters: null,
        files: [],
        coverUri: null,
        savedAt: '2026-10-01',
      },
    },
  ];
}

const store = () =>
  useDownloads.getState() as unknown as {
    download: jest.Mock;
    cancel: jest.Mock;
    remove: jest.Mock;
  };

function setEntries(...pairs: [string, DownloadEntry][]) {
  useDownloads.setState({ entries: Object.fromEntries(pairs) } as never);
}

beforeEach(() => {
  jest.clearAllMocks();
  resetProfilesForTests();
  mockSessionStatus = 'authenticated';
  mockMeasured = 0;
  mockLayout = 'desktop';
  mockProgress = [];
  mockCaps = {};
  Platform.OS = 'ios';
  useDownloads.setState({
    entries: {},
    elsewhere: {},
    saveFailing: false,
    supported: true,
    hydrated: true,
  } as never);
  useKeepAhead.setState({ status: 'idle' as KeepAheadStatus, slots: [] as KeepAheadSlot[] });
  useSettings.setState({
    keepAhead: 0,
    autoDownloadNext: 'wifi',
    autoDeleteFinished: true,
    autoDownloadEpisodes: false,
  });
});

async function mount() {
  const r = await mountWithPortal(<DownloadsScreen />);
  await act(async () => {}); // the storage reading resolves
  return r;
}

it('ends the used part of the storage track with an ink edge in high contrast', async () => {
  await mountWithPortal(
    <ThemeColorsProvider highContrast>
      <StorageCard
        scope="device"
        estimate={null}
        bar={{
          used: 250,
          scale: 1000,
          segments: [{ kind: 'other-apps', bytes: 250 }],
        }}
      />
    </ThemeColorsProvider>,
  );
  const track = screen.getByRole('image');
  expect(track.props.className).toContain('bg-track');
  expect(track.children[0]).toHaveStyle({ width: '25%' });
  expect(track.children[0]).toHaveProp(
    'className',
    expect.stringContaining('border-r border-r-primary'),
  );
});

it('draws no ink edge on the storage track at the normal contrast', async () => {
  await mountWithPortal(
    <StorageCard
      scope="device"
      estimate={null}
      bar={{ used: 250, scale: 1000, segments: [{ kind: 'other-apps', bytes: 250 }] }}
    />,
  );
  const track = screen.getByRole('image');
  expect(track.children[0]).toHaveProp(
    'className',
    expect.not.stringContaining('border-r-primary'),
  );
});

describe('DownloadsScreen', () => {
  it('shows the empty state with one way out', async () => {
    await mount();
    expect(screen.getByText('Nothing downloaded yet')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Browse the library' }));
    expect(mockPress).toHaveBeenCalledWith('(library)');
  });

  // The store moves a waiting next book to the front as it is started, its status the same.
  it('moves a waiting next book up as it is started, with the page open', async () => {
    const waiting = (title: string, origin: DownloadEntry['origin'], savedAt: string) => {
      const [key, e] = entry(title, 'queued', { origin });
      return [key, { ...e, manifest: { ...e.manifest, savedAt } }] as [string, DownloadEntry];
    };
    const next = waiting('Next', 'keep-ahead', '2026-10-01');
    const started = waiting('Started', 'auto', '2026-10-02');
    setEntries(next, started);
    await mount();
    const listed = () => screen.getAllByText(/^(Next|Started)$/).map((n) => n.props.children);
    expect(listed()).toEqual(['Started', 'Next']);
    await act(() => setEntries(waiting('Next', 'auto', '2026-10-03'), started));
    expect(listed()).toEqual(['Next', 'Started']);
  });

  it('lists a running, a waiting and a failed download, with honest failure copy', async () => {
    setEntries(
      entry('Running', 'downloading', { progress: 0.4, bytes: 400, totalBytes: 1000 }),
      entry('Queued', 'queued'),
      entry('Broken', 'error', {
        progress: 0.41,
        failure: { kind: 'network', kept: 1 / 3 },
      }),
    );
    await mount();
    expect(screen.getByText('In progress')).toBeTruthy();
    expect(screen.getByText('40% · 600 B to go')).toBeTruthy();
    expect(screen.getByText('Waiting to start')).toBeTruthy();
    expect(screen.getByText('Stopped at 41%')).toBeTruthy();
    expect(screen.getByText('Home Library stopped responding. Your 33% is kept.')).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: 'Retry downloading Broken' }));
    expect(store().download).toHaveBeenCalledWith(
      'a',
      1,
      expect.objectContaining({ title: 'Broken' }),
      undefined,
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel downloading Running' }));
    expect(store().cancel).toHaveBeenCalledWith('a', 1, 'Running');
  });

  // Web: a download another tab of this browser is running shows as that tab's, with the
  // progress that tab saves; Cancel still goes to the store, which asks that tab.
  it('says a running download is in another tab', async () => {
    setEntries(entry('Running', 'downloading', { progress: 0.4, bytes: 400, totalBytes: 1000 }));
    useDownloads.setState({ elsewhere: { 'a:1:Running': true } } as never);
    await mount();
    expect(screen.getByText(/ · In another tab$/)).toBeTruthy();
    expect(screen.getByText('40% · 600 B to go')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel downloading Running' }));
    expect(store().cancel).toHaveBeenCalledWith('a', 1, 'Running');
  });

  // Storage refused the registry's save: the change waits in memory and is tried again,
  // and the page says so (never dropped without a word).
  it('says when the downloads list could not be saved', async () => {
    await mount();
    expect(screen.queryByTestId('downloads-save-failing')).toBeNull();
    await act(async () => useDownloads.setState({ saveFailing: true } as never));
    expect(screen.getByText('Downloads list not saved')).toBeTruthy();
    expect(
      screen.getByText('Storage on this device refused the latest change. Trying again.'),
    ).toBeTruthy();
  });

  // PLAYER-05: the storage figure grows with a running download, not only once it lands.
  it('grows the storage figure while a download runs', async () => {
    const MB = 1024 ** 2;
    const running = (bytes: number) =>
      entry('Running', 'downloading', { progress: 0.2, bytes, totalBytes: 50 * MB });
    setEntries(running(10 * MB));
    await mount();
    expect(screen.getByText(/10 MB of about/)).toBeTruthy();
    await act(async () => setEntries(running(41 * MB)));
    expect(screen.getByText(/41 MB of about/)).toBeTruthy();
  });

  // The engine measures the whole device (covers, another person's books): above the
  // listed books, its figure still grows by what was written since it was read.
  it('grows a measure larger than the listed books while a download runs', async () => {
    const MB = 1024 ** 2;
    mockMeasured = 900 * MB;
    const running = (bytes: number) =>
      entry('Running', 'downloading', { progress: 0.2, bytes, totalBytes: 50 * MB });
    setEntries(running(10 * MB));
    await mount();
    expect(screen.getByText(/900 MB of about/)).toBeTruthy();
    await act(async () => setEntries(running(41 * MB)));
    expect(screen.getByText(/931 MB of about/)).toBeTruthy();
  });

  // A retry counts from 0 again and passes what its failed attempt kept, which never left
  // the device: the measure holds it, so only what is written past it adds to the figure.
  it('does not count a retried download twice', async () => {
    const MB = 1024 ** 2;
    mockMeasured = 900 * MB;
    const book = (status: DownloadStatus, bytes: number) =>
      entry('Retried', status, { bytes, totalBytes: 500 * MB });
    setEntries(book('error', 300 * MB));
    await mount();
    expect(screen.getByText(/900 MB of about/)).toBeTruthy();
    await act(async () => setEntries(book('downloading', 300 * MB)));
    expect(screen.getByText(/900 MB of about/)).toBeTruthy();
    await act(async () => setEntries(book('downloading', 340 * MB)));
    expect(screen.getByText(/940 MB of about/)).toBeTruthy();
  });

  it('offers no dead Retry for a book this browser now plays transcoded', async () => {
    Platform.OS = 'web';
    mockCaps = { transcode: true };
    const [key, failed] = entry('Dolby', 'error', { failure: { kind: 'network', kept: 0.5 } });
    failed.manifest.book = { ...failed.manifest.book, direct_playable: false, codec: 'ac3' };
    setEntries([key, failed]);
    await mount();
    // The downloads store refuses it (its raw files would not play offline here).
    expect(screen.queryByRole('button', { name: 'Retry downloading Dolby' })).toBeNull();
    expect(
      screen.getByText("This browser can't play this book offline. Remove it to free the space."),
    ).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel downloading Dolby' }));
    expect(store().cancel).toHaveBeenCalledWith('a', 1, 'Dolby');
  });

  it('says a retry starts over when nothing was kept', async () => {
    setEntries(entry('Broken', 'error', { failure: { kind: 'server', status: 503, kept: 0 } }));
    await mount();
    expect(
      screen.getByText("Home Library couldn't send the book (error 503). Retry starts it again."),
    ).toBeTruthy();
  });

  it('says when the app closed in the middle, and what is kept', async () => {
    setEntries(entry('Cut', 'error', { failure: { kind: 'interrupted', kept: 0.5 } }));
    await mount();
    expect(screen.getByText('The app closed before it finished. Your 50% is kept.')).toBeTruthy();
  });

  it('groups books ready offline by server and asks before removing one', async () => {
    mockProgress = [
      {
        connectionId: 'a',
        library_id: 1,
        path: 'Dune',
        position: 380,
        duration: 1000,
        finished: false,
      },
    ];
    setEntries(
      entry('Dune', 'downloaded', { totalBytes: 2048, origin: 'keep-ahead' }),
      entry('Emma', 'downloaded', { connectionId: 'b', totalBytes: 1024 }),
    );
    await mount();
    expect(screen.getByText('Ready offline')).toBeTruthy();
    expect(screen.getByText('2 books · play with no connection')).toBeTruthy();
    expect(screen.getByText('Home Library · 2 KB')).toBeTruthy();
    expect(screen.getByText("Maya's Shelf · 1 KB")).toBeTruthy();
    expect(screen.getByText('Author · 38% · Kept ahead')).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: 'Play Dune' }));
    expect(mockOpenPlayer).toHaveBeenCalledWith('a', 1, 'Dune');

    await fireEvent.press(screen.getByRole('button', { name: 'Remove Emma' }));
    expect(store().remove).not.toHaveBeenCalled();
    expect(screen.getByText('Remove this download?')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Remove' }));
    expect(store().remove).toHaveBeenCalledWith('b', 1, 'Emma');
  });

  // fe#166 (D3): episodes in a section of their own, each under its show.
  it('lists podcast episodes in their own section, under their show', async () => {
    const [key, ep] = entry('Monday', 'downloaded', { totalBytes: 2048 });
    ep.manifest.book = {
      ...ep.manifest.book,
      episode: { show_path: 'Pods/Daily News' } as Book['episode'],
    };
    const [key2, ep2] = entry('Tuesday', 'downloaded', { totalBytes: 1024 });
    ep2.manifest.book = {
      ...ep2.manifest.book,
      episode: { show_path: 'Pods/Daily News' } as Book['episode'],
    };
    ep2.manifest.showTitle = 'The Daily News';
    // The latest episodes' own download says so (fe#279): it goes when a newer one comes.
    ep2.origin = 'episodes';
    setEntries(entry('Dune', 'downloaded', { totalBytes: 4096 }), [key, ep], [key2, ep2]);
    await mount();
    expect(screen.getByText('1 book · plays with no connection')).toBeTruthy();
    const section = screen.getByTestId('downloads-episodes');
    expect(within(section).getByText('Podcast episodes')).toBeTruthy();
    expect(within(section).getByText('2 episodes · play with no connection')).toBeTruthy();
    // The show's title kept with it, else its folder's name; never the book list.
    expect(within(section).getByText('The Daily News · Kept automatically')).toBeTruthy();
    expect(within(section).getByText('Daily News')).toBeTruthy();
    expect(within(section).queryByText('Dune')).toBeNull();
    // Played, opened and removed like any download.
    await fireEvent.press(screen.getByRole('button', { name: 'Play Monday' }));
    expect(mockOpenPlayer).toHaveBeenCalledWith('a', 1, 'Monday');
    await fireEvent.press(screen.getByRole('button', { name: 'Remove Monday' }));
    expect(screen.getByText('Remove this download?')).toBeTruthy();
  });

  it('says an episode waiting for its server is being got there', async () => {
    setEntries(entry('Monday', 'queued', { serverFetch: { percent: 40 } }));
    await mount();
    expect(screen.getByText('Getting it on your server 40%')).toBeTruthy();
    expect(screen.queryByText('Waiting to start')).toBeNull();
  });

  it("says an episode's server couldn't get it, and why", async () => {
    setEntries(
      entry('Monday', 'error', { failure: { kind: 'serverFetch', code: 'too_large', kept: 0 } }),
    );
    await mount();
    expect(
      screen.getByText(
        "Home Library couldn't get this episode. This episode is too large for your server to keep.",
      ),
    ).toBeTruthy();
  });

  it("lists only the person listening's downloads (another person's stay theirs)", async () => {
    useProfiles.setState({
      hydrated: true,
      profiles: [
        { id: 'chris', name: 'Chris', connectionIds: ['a'] },
        { id: 'maya', name: 'Maya', connectionIds: ['b'] },
      ],
      activeProfileId: 'chris',
    });
    setEntries(
      entry('Dune', 'downloaded', { totalBytes: 2048 }),
      entry('Emma', 'downloaded', { connectionId: 'b', totalBytes: 1024 }),
      entry('Persuasion', 'downloading', { connectionId: 'b' }),
    );
    await mount();
    expect(screen.getByText('Dune')).toBeTruthy();
    expect(screen.queryByText('Emma')).toBeNull();
    expect(screen.queryByText('Persuasion')).toBeNull();
    expect(screen.queryByText("Maya's Shelf · 1 KB")).toBeNull();
  });

  it('finding 10: lists downloads no signed-in account holds, to remove only', async () => {
    useProfiles.setState({
      hydrated: true,
      profiles: [
        { id: 'chris', name: 'Chris', connectionIds: ['a'] },
        { id: 'maya', name: 'Maya', connectionIds: ['b'] },
      ],
      activeProfileId: 'chris',
    });
    setEntries(
      entry('Dune', 'downloaded', { totalBytes: 2048 }),
      // Maya's: hers, not an orphan, and not listed for Chris.
      entry('Emma', 'downloaded', { connectionId: 'b', totalBytes: 1024 }),
      // An account no longer in the session (its purge never ran).
      entry('Ivanhoe', 'downloaded', { connectionId: 'gone.4', totalBytes: 4096 }),
    );
    await mount();
    const orphans = screen.getByTestId('downloads-orphans');
    expect(within(orphans).getByText('Not signed in')).toBeTruthy();
    expect(within(orphans).getByText('Ivanhoe')).toBeTruthy();
    expect(within(orphans).queryByText('Emma')).toBeNull();
    expect(screen.queryByText('Emma')).toBeNull();
    // Nothing to open or play it with: it can only go.
    expect(screen.queryByRole('button', { name: 'Play Ivanhoe' })).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Remove Ivanhoe' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Remove' }));
    expect(store().remove).toHaveBeenCalledWith('gone.4', 1, 'Ivanhoe');
  });

  it('finding 10: lists no orphans while the session is still being read', async () => {
    mockSessionStatus = 'loading';
    setEntries(entry('Ivanhoe', 'downloaded', { connectionId: 'gone.4', totalBytes: 4096 }));
    await mount();
    expect(screen.queryByTestId('downloads-orphans')).toBeNull();
    expect(screen.queryByText('Ivanhoe')).toBeNull();
  });

  it('shows the books keep-ahead is holding back, and cancelling declines them', async () => {
    useKeepAhead.setState({
      status: 'waiting',
      slots: [
        {
          state: 'waiting',
          book: {
            connectionId: 'a',
            libraryId: 1,
            path: 'Next',
            title: 'Next',
            size: 0,
            duration: 0,
            source: 'series',
          },
        },
      ],
    });
    useSettings.setState({ keepAhead: 1 });
    await mount();
    expect(screen.getByText('Waiting for Wi-Fi')).toBeTruthy();
    expect(screen.getByText('Waiting for Wi-Fi.')).toBeTruthy(); // the rules card's status
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel downloading Next' }));
    expect(store().cancel).toHaveBeenCalledWith('a', 1, 'Next');
  });

  it('stacks the storage and rules cards when the page is too narrow for both', async () => {
    await mount();
    const cards = screen.getByTestId('downloads-cards');
    expect(String(cards.props.className)).toContain('flex-row');
    // A 1024 desktop with the Up next drawer open.
    await fireEvent(cards, 'layout', { nativeEvent: { layout: { width: 600, height: 400 } } });
    expect(String(screen.getByTestId('downloads-cards').props.className)).not.toContain('flex-row');
  });

  it('binds the rules to the settings store', async () => {
    await mount();
    await fireEvent.press(screen.getByRole('radio', { name: '2' }));
    expect(useSettings.getState().keepAhead).toBe(2);
    await fireEvent.press(screen.getByRole('radio', { name: 'Never' }));
    expect(useSettings.getState().autoDownloadNext).toBe('never');
    expect(screen.getByText('Turn on automatic downloads to use this.')).toBeTruthy();
    await fireEvent.press(
      screen.getByRole('switch', { name: 'Remove a download when you finish the book' }),
    );
    expect(useSettings.getState().autoDeleteFinished).toBe(false);
    // fe#166 (D4b): episodes on start, off until turned on.
    expect(useSettings.getState().autoDownloadEpisodes).toBe(false);
    await fireEvent.press(
      screen.getByRole('switch', { name: 'Download podcast episodes when you start them' }),
    );
    expect(useSettings.getState().autoDownloadEpisodes).toBe(true);
  });

  it('explains why downloads are off in a browser that cannot keep them', async () => {
    Platform.OS = 'web';
    useDownloads.setState({ supported: false } as never);
    await mount();
    expect(screen.getByText("Downloads aren't available here")).toBeTruthy();
  });

  it('shows cover-shaped placeholders until the registry loads', async () => {
    useDownloads.setState({ hydrated: false } as never);
    await mount();
    expect(screen.getAllByTestId('cover-skeleton')).toHaveLength(3);
    expect(screen.queryByText('Nothing downloaded yet')).toBeNull();
  });
});
