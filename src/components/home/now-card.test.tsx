import { act, fireEvent, render, screen } from '@testing-library/react-native';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  router: { push: (h: unknown) => mockPush(h) },
  // No full player on top (`usePlayerOnTop`, which `usePlayBook` reads).
  useSegments: () => [],
}));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/downloads/store', () => ({ useDownloadedCoverUri: () => null }));
// Why it can't: the device's network, and the book's server by name.
let mockDeviceOnline = true;
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  useDeviceOnline: () => mockDeviceOnline,
}));
jest.mock('@/stores/session', () => ({
  ...jest.requireActual('@/stores/session'),
  useConnectionName: () => 'Hearthside',
}));
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => 'desktop',
}));
// The chapters are those of a download that ends before its book does.
let mockPart = false;
jest.mock('@/downloads/kept-offline', () => ({
  ...jest.requireActual('@/downloads/kept-offline'),
  isPartChapters: () => mockPart,
}));
// The loaded book (none unless a test says) and its live place.
let mockNowPlaying: object | null = null;
let mockLive = 0;
let mockTrack = 0;
let mockState = 'paused';
jest.mock('@/playback/store', () => ({
  usePlayer: (sel: (s: object) => unknown) =>
    sel({
      nowPlaying: mockNowPlaying,
      rate: 1,
      snapshot: { state: mockState, trackIndex: mockTrack },
    }),
  selectBookPosition: () => mockLive,
  selectIsTransportLive: (s: { snapshot: { state: string } }) =>
    ['playing', 'loading'].includes(s.snapshot.state),
}));
jest.mock('@/api/provider', () => ({
  useOptionalApi: () => ({
    coverUrl: (_lib: number, path: string, o?: { version?: string }) =>
      `https://s/cover?path=${path}${o?.version ? `&v=${o.version}` : ''}`,
    authHeaders: () => ({}),
  }),
  useApis: () => [],
  useApiRegistry: () => ({ clients: new Map(), connections: [] }),
  ConnectionScope: ({ children }: { children: unknown }) => children,
}));

// The cover's image URL (the real Cover still renders).
let mockCoverUri: string | undefined;
jest.mock('@/components/ui/cover', () => {
  const actual = jest.requireActual('@/components/ui/cover');
  return {
    ...actual,
    Cover: (p: { source?: string | { uri?: string } | null }) => {
      mockCoverUri = typeof p.source === 'string' ? p.source : (p.source?.uri ?? undefined);
      return actual.Cover(p);
    },
  };
});

// The second chapter's title (the one the listener is in).
let mockSecondTitle = 'Holden';
let mockCaps: Record<string, boolean | undefined> = {};
let mockDays: { date: string; listened: number }[] | null = null;
let mockEpisode = false;
let mockPodcastLibrary = false;
let mockChapterCount = 3;
let mockChaptersLoading = false;
let mockFiles: { rel_path: string; duration: number; seq: number }[] = [];
const mockChar = (name: string, chapter: number) => ({
  id: name,
  name,
  role: 'supporting',
  reveal: { chapter },
});
jest.mock('@/api/hooks', () => ({
  useSavedProgress: () => undefined,
  useServerInfo: () => ({ data: { capabilities: {} } }),
  useCapability: (flag: string) => mockCaps[flag],
  useIsPodcastLibrary: () => mockPodcastLibrary,
  useKnownBook: () => ({
    title: "Caliban's War",
    author: 'James S. A. Corey',
    series: 'The Expanse',
    series_index: 2,
    asin: 'B008XKUPQ8',
    ...(mockEpisode ? { episode: { show_path: 'Daily News' } } : {}),
  }),
  useBook: () => ({
    data: {
      title: "Caliban's War",
      author: 'James S. A. Corey',
      series: 'The Expanse',
      series_index: 2,
      asin: 'B008XKUPQ8',
      ...(mockEpisode ? { episode: { show_path: 'Daily News' } } : {}),
    },
  }),
  useChapters: () => ({
    isLoading: mockChaptersLoading,
    data: mockChaptersLoading
      ? undefined
      : {
          duration: 3000,
          files: mockFiles,
          chapters: [
            {
              title: 'Prologue',
              book_offset: 0,
              file_index: 0,
              file_path: 'a',
              start: 0,
              end: 1000,
            },
            {
              title: mockSecondTitle,
              book_offset: 1000,
              file_index: 0,
              file_path: 'a',
              start: 1000,
              end: 2000,
            },
            {
              title: 'Bobbie',
              book_offset: 2000,
              file_index: 0,
              file_path: 'a',
              start: 2000,
              end: 3000,
            },
          ].slice(0, mockChapterCount),
        },
  }),
  useBookmarks: () => ({ data: [{ position: 500 }] }),
  useBookMeta: (_lib: number, _path: string, enabled: boolean) => ({
    data: enabled
      ? {
          matched: true,
          web_url: 'u',
          work: {
            id: 'w',
            characters: [mockChar('Holden', 1), mockChar('Avasarala', 2), mockChar('Late', 3)],
            recaps: [{ id: 'r' }],
          },
        }
      : undefined,
  }),
  useMyStats: () => ({
    data: mockDays ? { days: mockDays } : undefined,
  }),
}));

/* eslint-disable import/first */
import { setFontScale } from '@/testing/font-scale';

import { NowCard } from './now-card';
/* eslint-enable import/first */

const at = { connectionId: 'a', libraryId: 1, path: 'Corey/Calibans War' };
const saved = {
  connectionId: 'a',
  connectionName: 'Home',
  library_id: 1,
  path: at.path,
  position: 1500,
  duration: 3000,
  finished: false,
  playback_speed: 1.5,
  version: 0,
  device_id: 'd',
  updated_at: '2026-10-05T10:00:00Z',
};

beforeEach(() => {
  mockCaps = {};
  mockDays = null;
  mockSecondTitle = 'Holden';
  mockEpisode = false;
  mockPodcastLibrary = false;
  mockChapterCount = 3;
  mockChaptersLoading = false;
  mockFiles = [];
  mockNowPlaying = null;
  mockLive = 0;
  mockTrack = 0;
  mockState = 'paused';
  mockPush.mockClear();
  mockDeviceOnline = true;
  mockPart = false;
});

describe('NowCard', () => {
  it("versions the cover URL by the progress row's cover_version", async () => {
    mockCoverUri = undefined;
    await render(<NowCard at={at} playable saved={{ ...saved, cover_version: 'nv1' }} />);
    expect(mockCoverUri).toMatch(/[?&]v=nv1$/);
    // A row from an older server (and a book without one) asks without a version.
    await render(<NowCard at={at} playable saved={saved} />);
    expect(mockCoverUri).not.toMatch(/[?&]v=/);
  });

  // v2.5.1 PLAYER-02: offline, Resume on a book that isn't downloaded went nowhere.
  it("says a book isn't downloaded, instead of a Resume that can't start, offline", async () => {
    mockDeviceOnline = false;
    await render(<NowCard at={at} playable={false} saved={saved} />);
    expect(screen.queryByRole('button', { name: /^Resume/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Not downloaded' })).toBeDisabled();
    expect(
      screen.getByText(/isn't on this device\. It plays once you're back online\./),
    ).toBeTruthy();
    // The rest of the card still says where the listener is.
    expect(screen.getByText("Caliban's War")).toBeTruthy();
  });

  it('names the server when the device is online and the server is what is away', async () => {
    await render(<NowCard at={at} playable={false} saved={saved} />);
    expect(screen.getByRole('button', { name: 'Not downloaded' })).toBeDisabled();
    expect(screen.getByText(/It plays once Hearthside is answering again\./)).toBeTruthy();
    expect(screen.queryByText(/back online/)).toBeNull();
  });

  it('offers no download for an episode that cannot start', async () => {
    mockEpisode = true;
    mockDeviceOnline = false;
    await render(<NowCard at={at} playable={false} saved={saved} />);
    expect(screen.queryByRole('button', { name: 'Not downloaded' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Resume/ })).toBeDisabled();
    expect(screen.getByText("This episode plays once you're back online.")).toBeTruthy();
  });

  it('shows where the listener is in the book and resumes that chapter', async () => {
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText("Caliban's War")).toBeTruthy();
    expect(screen.getByText('Continue listening · The Expanse, book 2')).toBeTruthy();
    expect(screen.getByText('Chapter 2 of 3')).toBeTruthy();
    expect(screen.getByText('Holden')).toBeTruthy();
    expect(screen.getByRole('image', { name: '50% through the book' })).toBeTruthy();
    // 1500 s left at 1.5x.
    expect(screen.getByText('16m')).toBeTruthy();
    expect(screen.getByText('left at 1.5×')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume chapter 2' })).toBeTruthy();
  });

  // fe#734: 55% before the book was loaded, 83% once it was.
  it("counts a book on its download's part only offline, as the player does", async () => {
    mockPart = true;
    const row = { ...saved, duration: 6000 };
    await render(<NowCard at={at} playable saved={row} />);
    expect(screen.getByText('25%')).toBeTruthy();
    mockDeviceOnline = false;
    await render(<NowCard at={at} playable saved={row} />);
    expect(screen.getByText('50%')).toBeTruthy();
  });

  // fe#716's follow-up: "55%" showed until the chapters said 54%.
  it('holds its figures until the chapters they count on are read, but not for long', async () => {
    jest.useFakeTimers();
    try {
      mockChaptersLoading = true;
      const other = { ...saved, duration: 2700 };
      const r = await render(<NowCard at={at} saved={other} playable />);
      const held = () =>
        r.getByTestId('now-card-figures', { includeHiddenElements: true }).props
          .accessibilityElementsHidden;
      expect(held()).toBe(true);
      mockChaptersLoading = false;
      await r.rerender(<NowCard at={at} saved={other} playable />);
      expect(held()).toBe(false);
      expect(r.getByText('50%')).toBeTruthy();
      // A server that takes its time: the save's own figures, rather than none.
      mockChaptersLoading = true;
      await r.rerender(<NowCard at={at} saved={other} playable />);
      expect(held()).toBe(true);
      await act(async () => jest.advanceTimersByTime(2000));
      expect(held()).toBe(false);
      expect(r.getByText('55%')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  // fe#267: beside the chip a one-word chapter name broke mid-word at Android's 2.0.
  it('stacks the chapter chip over its name under large text', async () => {
    await render(<NowCard at={at} playable saved={saved} />);
    expect(String(screen.getByTestId('now-card-chapter').props.className)).toContain('flex-row');
    try {
      await setFontScale(2);
      await render(<NowCard at={at} playable saved={saved} />);
      expect(String(screen.getByTestId('now-card-chapter').props.className)).not.toContain(
        'flex-row',
      );
      expect(String(screen.getByText('Holden').props.className)).not.toContain('flex-1');
    } finally {
      await setFontScale(1);
    }
  });

  // fe#211: this device's place saved in the download's file order reads where Resume
  // plays it on the server's chapters (the file place), not at its whole-book seconds.
  it('places a file place saved in another file order where Resume plays it', async () => {
    mockFiles = [
      { rel_path: 'b', duration: 1000, seq: 1 },
      { rel_path: 'a', duration: 2000, seq: 2 },
    ];
    await render(
      <NowCard
        at={at}
        playable
        saved={{ ...saved, position: 500, file: { path: 'a', pos: 1500 } }}
      />,
    );
    // File b (1000 s) first: 1000 + 1500 in file a, Holden's chapter (its file's 1000-2000).
    expect(screen.getByText('Chapter 2 of 3')).toBeTruthy();
    expect(screen.getByRole('image', { name: '83% through the book' })).toBeTruthy();
  });

  // fe#211: the loaded book reads the player's own timeline (a download's order kept after
  // a server reorder), as the player shows it.
  it("reads the loaded book on the player's timeline, not the server's chapters", async () => {
    mockNowPlaying = {
      connectionId: at.connectionId,
      libraryId: at.libraryId,
      path: at.path,
      queue: {
        total: 4000,
        syntheticChapters: false,
        offsets: [0],
        chapters: [
          { title: 'Bobbie', book_offset: 0 },
          { title: 'Prologue', book_offset: 2000 },
        ],
      },
    };
    mockLive = 2600;
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText('Chapter 2 of 2')).toBeTruthy();
    expect(screen.getByText('Prologue')).toBeTruthy();
    expect(screen.getByRole('image', { name: '65% through the book' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume chapter 2' })).toBeTruthy();
    // On its way to playing, a press calls it off (fe#729).
    mockState = 'loading';
    await screen.rerender(<NowCard at={at} playable saved={{ ...saved }} />);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
  });

  it('names the chapter in the playing file among chapters sharing a start', async () => {
    // Two files of unknown length: both chapters start at book second 0.
    const chapter = (title: string, file: number) => ({
      title,
      book_offset: 0,
      file_index: file,
      file_path: `f${file}`,
      start: 0,
      end: 1000,
    });
    mockNowPlaying = {
      connectionId: at.connectionId,
      libraryId: at.libraryId,
      path: at.path,
      queue: {
        total: 4000,
        syntheticChapters: false,
        offsets: [0, 0],
        tracks: [{ id: `${at.libraryId}:f0` }, { id: `${at.libraryId}:f1` }],
        chapters: [chapter('Bobbie', 0), chapter('Prologue', 1)],
      },
    };
    mockTrack = 1;
    mockLive = 600;
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText('Chapter 2 of 2')).toBeTruthy();
    expect(screen.getByText('Prologue')).toBeTruthy();
  });

  // Bridge 2d-1: an episode is no book.
  it('says "through the episode", and no "Chapter 1 of 1", for a podcast episode', async () => {
    mockEpisode = true;
    mockChapterCount = 1;
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText('through the episode')).toBeTruthy();
    expect(screen.queryByText('Chapter 1 of 1')).toBeNull();
    // An episode with chapters of its own still says where it is.
    mockChapterCount = 3;
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText('Chapter 2 of 3')).toBeTruthy();
    expect(screen.getByRole('image', { name: '50% through the episode' })).toBeTruthy();
  });

  it('resumes an episode without a chapter in its label, known by its library before its item (R-5)', async () => {
    // The item has not said it is an episode yet: its podcast library already has.
    mockPodcastLibrary = true;
    mockChapterCount = 1;
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Resume chapter/ })).toBeNull();
    expect(screen.getByText('through the episode')).toBeTruthy();
  });

  it('names the chapter like the players do: a file name prettified, an untitled one by number', async () => {
    mockSecondTitle = 'wonderland_ch_01_64kb';
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText('wonderland ch 01')).toBeTruthy();
    mockSecondTitle = '';
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText('Chapter 2')).toBeTruthy();
  });

  it("says the chapter's title, not a number it contradicts (a Prologue first)", async () => {
    // The 2nd chapter is titled "Chapter 1": "Ch. 2 of 3 · Chapter 1" and "Resume
    // chapter 2" disagreed with the player's "Chapter 1".
    mockSecondTitle = 'Chapter 1';
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByRole('button', { name: 'Resume Chapter 1' })).toBeTruthy();
    expect(screen.getByText('2 of 3')).toBeTruthy();
    expect(screen.queryByText('Chapter 2 of 3')).toBeNull();
    expect(screen.getByText('Chapter 1')).toBeTruthy();
  });

  it('stacks like the phone card when it is narrow on a desktop (the Up next drawer open)', async () => {
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText('Chapter 2 of 3')).toBeTruthy();
    await fireEvent(screen.getByTestId('now-card'), 'layout', {
      nativeEvent: { layout: { width: 420, height: 400 } },
    });
    expect(screen.getByText('Ch. 2 of 3')).toBeTruthy();
    expect(screen.queryByText('Chapter 2 of 3')).toBeNull();
  });

  it('estimates a finish date only from enough listening', async () => {
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.queryByText('finish at your pace')).toBeNull();
    mockDays = Array.from({ length: 5 }, (_, i) => ({ date: `2026-10-0${i + 1}`, listened: 3600 }));
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.getByText('finish at your pace')).toBeTruthy();
  });

  it('stacks companion actions at phone width and allows the full label to wrap', async () => {
    mockCaps = { metadata: true };
    await render(<NowCard at={at} playable saved={saved} />);
    await fireEvent(screen.getByTestId('now-card'), 'layout', {
      nativeEvent: { layout: { width: 358, height: 400 } },
    });
    const who = screen.getByRole('button', { name: "Who's who, 2 characters met so far" });
    const story = screen.getByRole('button', { name: 'Story so far' });
    expect(who.props.className).toContain('w-full');
    expect(story.props.className).toContain('w-full');
    expect(who.props.className).toContain('h-auto');
    expect(screen.getByText("Who's who").props.numberOfLines).toBeUndefined();
    await fireEvent.press(who);
    expect(mockPush).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ tab: 'characters' }) }),
    );
  });

  it('counts only the characters met so far, and only with community metadata', async () => {
    await render(<NowCard at={at} playable saved={saved} />);
    expect(screen.queryByText("Who's who")).toBeNull();
    expect(screen.queryByText('Story so far')).toBeNull();

    mockCaps = { metadata: true };
    await render(<NowCard at={at} playable saved={saved} />);
    const who = screen.getByRole('button', { name: "Who's who, 2 characters met so far" });
    await fireEvent.press(who);
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/book/[libraryId]',
      params: { libraryId: '1', connection: 'a', path: at.path, tab: 'characters' },
    });
    await fireEvent.press(screen.getByRole('button', { name: 'Story so far' }));
    expect(mockPush).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ tab: 'recaps' }) }),
    );
  });
});
