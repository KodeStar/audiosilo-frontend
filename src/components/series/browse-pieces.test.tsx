import { fireEvent, render, screen } from '@testing-library/react-native';

import { portraitLookup, type PortraitLookup } from '@/api/portrait-lookup';
import type { Book, PeopleList, PersonProfile } from '@/api/types';
import { settleFlashList } from '@/testing/flash-list';
import { seriesBook } from '@/testing/series-fixtures';

import type { ProgressLookup } from './series-model';

const mockPush = jest.fn();
const mockSetParams = jest.fn();
// A tile's actions menu (book actions, the player) has its own tests.
jest.mock('@/components/library/tile-actions', () => ({ TileActions: () => null }));
jest.mock('expo-router', () => ({
  router: { push: (h: unknown) => mockPush(h), setParams: (p: unknown) => mockSetParams(p) },
}));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/components/player/mini-player', () => ({ useMiniPlayerInset: () => 0 }));
jest.mock('@/downloads/store', () => ({
  useIsDownloaded: () => false,
  useDownloadedCoverUri: () => null,
  useDownloads: (select: (s: object) => unknown) => select({ supported: true }),
}));
let mockDeviceOnline = true;
jest.mock('@/lib/device-online', () => ({
  ...jest.requireActual('@/lib/device-online'),
  useDeviceOnline: () => mockDeviceOnline,
}));
let mockLayout = 'desktop';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));
jest.mock('@/api/provider', () => ({
  useCid: () => 'home',
  useOptionalApi: () => ({
    coverUrl: () => 'https://s/c',
    portraitUrl: () => 'https://s/p',
    authHeaders: () => ({}),
  }),
}));
jest.mock('@/stores/session', () => ({
  useSession: (sel: (s: unknown) => unknown) =>
    sel({ connections: [{ id: 'home', name: 'Home Library' }] }),
  useConnectionName: (id: string) => (id === 'home' ? 'Home Library' : ''),
  // Read when the covers' reachability check loads.
  onConnectionRemoved: () => () => {},
}));
let mockCaps: Record<string, boolean | undefined> = {};
// The people with a portrait, by role and name, per connection (`usePersonPortraits`).
let mockPortraits: Record<string, PortraitLookup> = {};
// What the catalogue says of a person, by role and name (`usePersonProfile`).
let mockProfiles: Record<string, Partial<PersonProfile> | null> = {};
let mockProgressOf: ProgressLookup = () => undefined;
let mockSeries: {
  isPending: boolean;
  isPaused?: boolean;
  error?: unknown;
  data?: unknown;
  refetch: jest.Mock;
};
let mockBooks: {
  books: Book[];
  isLoading: boolean;
  isIdle: boolean;
  offline?: boolean;
  /** Every page is in (`useAllLibraryBooks`). */
  complete?: boolean;
  error: unknown;
  retry: jest.Mock;
};
jest.mock('@/api/hooks', () => ({
  usePersonPortraits: (cid: string) => mockPortraits[cid],
  usePersonProfile: (role: string, name: string, cid: string) =>
    mockProfiles[`${cid}:${role}:${name}`],
  useSavedProgress: () => undefined,
  useServerInfo: () => ({ data: { capabilities: {} } }),
  useCapability: (flag: string) => mockCaps[flag],
  useLibraryBooks: () => ({ data: undefined }),
  useSeriesList: () => ({ isPaused: false, error: null, ...mockSeries }),
  useAllLibraryBooks: () => mockBooks,
  useProgressLookup: () => ({ progressOf: mockProgressOf }),
}));

/* eslint-disable import/first */
import { ICON_DATA } from '@/components/ui/icon-data';
import { colors } from '@/theme/tokens';
import { themeColors } from '@/theme/high-contrast';
import * as textScale from '@/lib/text-scale';
import { useSettings } from '@/stores/settings';
import { ScopedThemeColors, ThemeColorsProvider } from '@/theme/use-theme-colors';
import { GhostCover } from '@/components/library/ghost-cover';
import { SeriesMode } from '@/components/library/modes/series-mode';

import { cardItems } from './card-grid';
import { PeopleMode } from './people-mode';
import { PersonPage } from './person-page';
import { Spine } from './spine';
/* eslint-enable import/first */

const layoutEvent = { nativeEvent: { layout: { width: 1200, height: 800 } } };

beforeEach(() => {
  mockProgressOf = () => undefined;
  mockPush.mockClear();
  mockSetParams.mockClear();
  mockCaps = { browse_people: true };
  mockPortraits = {};
  mockProfiles = {};
  mockLayout = 'desktop';
  useSettings.setState({ portraitStyle: 'painted' });
});

describe('Spine', () => {
  it('is a button named by its full title, which picks it', async () => {
    const onPress = jest.fn();
    const title = 'The Remarkably Long and Occasionally Tedious Account of a Lighthouse Keeper';
    await render(
      <Spine
        title={title}
        position="1"
        width={26}
        height={180}
        scale={1}
        variant="book"
        onPress={onPress}
        accessibilityLabel={`Book 1, ${title}`}
      />,
    );
    await fireEvent.press(screen.getByRole('button', { name: `Book 1, ${title}` }));
    expect(onPress).toHaveBeenCalled();
  });

  it('draws the finished check with the foreground for a dark success fill', async () => {
    await render(
      <ScopedThemeColors theme="dark">
        <Spine title="Dune" width={30} height={180} scale={1} variant="book" finished />
      </ScopedThemeColors>,
    );
    const checks = screen.root?.queryAll((node) => node.props.d === ICON_DATA.check.path);
    expect(checks?.map((node) => node.props.fill.payload)).toEqual([
      parseInt(`ff${colors.dark.successForeground.slice(1)}`, 16),
    ]);
  });

  // fe#305: the check keeps its foreground in high contrast too.
  it('draws the finished check in the dark high-contrast foreground', async () => {
    await render(
      <ThemeColorsProvider highContrast>
        <ScopedThemeColors theme="dark">
          <Spine title="Dune" width={30} height={180} scale={1} variant="book" finished />
        </ScopedThemeColors>
      </ThemeColorsProvider>,
    );
    const checks = screen.root?.queryAll((node) => node.props.d === ICON_DATA.check.path);
    expect(checks?.map((node) => node.props.fill.payload)).toEqual([
      parseInt(`ff${themeColors('dark', true).successForeground.slice(1)}`, 16),
    ]);
  });

  it('is decoration without a press (the mini shelves)', async () => {
    await render(<Spine title="Dune" width={30} height={180} scale={1} variant="ghost" />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('GhostCover as a thumbnail', () => {
  it('drops the note below 100 wide but keeps it in the name', async () => {
    await render(<GhostCover title="Cibola Burn" position="4" width={72} />);
    expect(
      screen.getByRole('image', { name: 'Book 4, Cibola Burn, Not in your library' }),
    ).toBeTruthy();
    expect(screen.queryByText('Not in your library')).toBeNull();
  });
});

describe('cardItems', () => {
  it('adds A-Z heads only for a long list', () => {
    const names = ['Ann', 'Bob', 'Cy'];
    expect(cardItems(names, (n) => n).map((r) => r.kind)).toEqual(['item', 'item', 'item']);
    const many = Array.from({ length: 70 }, (_, i) => (i < 35 ? `A${i}` : `B${i}`));
    const items = cardItems(many, (n) => n);
    expect(items[0]).toEqual({ kind: 'head', letter: 'A' });
    expect(items.filter((r) => r.kind === 'head')).toHaveLength(2);
  });
});

/** Render a FlashList screen and let its first-load frame land inside act. */
async function show(ui: React.ReactElement) {
  const r = await render(ui);
  await settleFlashList();
  return r;
}

const OFFLINE_LIST =
  "This list shows once its server answers. Books you've downloaded are in Downloads.";
const OFFLINE_PAGE =
  "This page shows once its server answers. Books you've downloaded are in Downloads.";
beforeEach(() => {
  mockDeviceOnline = true;
});

describe('PeopleMode', () => {
  const list = (data?: PeopleList, isPending = false, state: { isPaused?: boolean } = {}) => ({
    data,
    isPending,
    isPaused: false,
    // Settled with nothing: the list failed.
    error: !data && !isPending ? new TypeError('Network request failed') : null,
    refetch: jest.fn(),
    ...state,
  });

  it('shows placeholders while the list loads', async () => {
    await show(
      <PeopleMode kind="author" connectionId="home" libraryId={1} list={list(undefined, true)} />,
    );
    expect(screen.getByTestId('people-mode-loading')).toBeTruthy();
  });

  it('lists people, opens one, and counts the unnamed books', async () => {
    await show(
      <PeopleMode
        kind="narrator"
        connectionId="home"
        libraryId={1}
        list={list({ people: [{ name: 'Kate Reading', books: 2, duration: 7200 }], unknown: 3 })}
      />,
    );
    await fireEvent(screen.getByTestId('card-grid'), 'layout', layoutEvent);
    await settleFlashList();
    await fireEvent.press(screen.getByRole('button', { name: 'Kate Reading, 2 books · 2h' }));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/narrator',
      params: { connection: 'home', library: '1', name: 'Kate Reading' },
    });
    expect(screen.getByText('3 books have no narrator listed.')).toBeTruthy();
  });

  it('says when there is nobody, and goes back to the books', async () => {
    await show(
      <PeopleMode
        kind="author"
        connectionId="home"
        libraryId={1}
        list={list({ people: [], unknown: 0 })}
      />,
    );
    expect(screen.getByText('No authors here yet')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Browse books' }));
    expect(mockSetParams).toHaveBeenCalledWith({ mode: undefined });
  });

  it('offers Retry when the list fails', async () => {
    const failed = list(undefined, false);
    await show(<PeopleMode kind="author" connectionId="home" libraryId={1} list={failed} />);
    expect(screen.queryByText("You're offline")).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(failed.refetch).toHaveBeenCalled();
  });

  // The list is held for the network (it stays pending): the placeholders never ended.
  it('says offline, not placeholders, while the list waits for the network', async () => {
    await show(
      <PeopleMode
        kind="author"
        connectionId="home"
        libraryId={1}
        list={list(undefined, true, { isPaused: true })}
      />,
    );
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.getByText(OFFLINE_LIST)).toBeTruthy();
    expect(screen.queryByTestId('people-mode-loading')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('says offline, with no Retry, when the list failed with no network on the device', async () => {
    mockDeviceOnline = false;
    await show(
      <PeopleMode kind="narrator" connectionId="home" libraryId={1} list={list(undefined)} />,
    );
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('keeps showing the people it holds while it is offline', async () => {
    mockDeviceOnline = false;
    await show(
      <PeopleMode
        kind="narrator"
        connectionId="home"
        libraryId={1}
        list={list(
          { people: [{ name: 'Kate Reading', books: 2, duration: 7200 }], unknown: 0 },
          false,
          {
            isPaused: true,
          },
        )}
      />,
    );
    await fireEvent(screen.getByTestId('card-grid'), 'layout', layoutEvent);
    await settleFlashList();
    expect(screen.getByRole('button', { name: 'Kate Reading, 2 books · 2h' })).toBeTruthy();
    expect(screen.queryByText("You're offline")).toBeNull();
  });
});

describe('SeriesMode', () => {
  it('lists the series, opening one', async () => {
    mockBooks = { books: [], isLoading: true, isIdle: false, error: null, retry: jest.fn() };
    mockSeries = {
      isPending: false,
      data: [
        {
          name: 'Codex Alera',
          author: 'Jim Butcher',
          books: 3,
          duration: 15_300,
          positions: [1, 2, 4],
        },
      ],
      refetch: jest.fn(),
    };
    await show(<SeriesMode connectionId="home" libraryId={1} />);
    await fireEvent(screen.getByTestId('card-grid'), 'layout', layoutEvent);
    await settleFlashList();
    await fireEvent.press(
      screen.getByRole('button', { name: 'Codex Alera, Jim Butcher · 4h 15m, 3 of 4' }),
    );
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/series',
      params: { connection: 'home', library: '1', name: 'Codex Alera' },
    });
  });

  it('counts works once its shelf is in, as the series page does (fe#313)', async () => {
    // Four works, the first held in two recordings (server#241): /series counts five
    // recordings, the card four books, each finished.
    let id = 0;
    const book = (title: string, index: number): Book =>
      seriesBook(title, index, { id: ++id, work_id: `w${index}` });
    const books = [
      book('Leviathan Wakes', 1),
      book('Leviathan Wakes (full cast)', 1),
      book("Caliban's War", 2),
      book("Abaddon's Gate", 3),
      book('Cibola Burn', 4),
    ];
    mockBooks = {
      books,
      complete: true,
      isLoading: false,
      isIdle: false,
      error: null,
      retry: jest.fn(),
    };
    mockProgressOf = () => ({
      position: 36_000,
      duration: 36_000,
      finished: true,
      updated_at: '2026-10-01T00:00:00Z',
    });
    mockSeries = {
      isPending: false,
      data: [
        {
          name: 'The Expanse',
          author: 'James S. A. Corey',
          books: 5,
          duration: 180_000,
          positions: [1, 1, 2, 3, 4],
        },
      ],
      refetch: jest.fn(),
    };
    await show(<SeriesMode connectionId="home" libraryId={1} />);
    await fireEvent(screen.getByTestId('card-grid'), 'layout', layoutEvent);
    await settleFlashList();
    expect(
      screen.getByRole('button', {
        name: /^The Expanse, James S\. A\. Corey · .+, 4 books · 4 finished$/,
      }),
    ).toBeTruthy();
    // A shelf still missing pages counts nothing short: the list's own figures until then.
    mockBooks = { ...mockBooks, books: books.slice(0, 2), complete: false };
    await show(<SeriesMode connectionId="home" libraryId={1} />);
    await fireEvent(screen.getByTestId('card-grid'), 'layout', layoutEvent);
    await settleFlashList();
    expect(
      screen.getByRole('button', { name: /^The Expanse, James S\. A\. Corey · .+, 5 books$/ }),
    ).toBeTruthy();
  });

  it('says no "of M", shelf in or not, while a title fills the gap (server#733)', async () => {
    // Books 1, 2 and 4 by number, the one between them by its title alone.
    const books = [
      seriesBook('Leviathan Wakes', 1),
      seriesBook("Caliban's War", 2),
      seriesBook("Abaddon's Gate (The Expanse, Book 3)", 0),
      seriesBook('Cibola Burn', 4),
    ];
    mockSeries = {
      isPending: false,
      data: [
        {
          name: 'The Expanse',
          author: 'James S. A. Corey',
          books: 4,
          duration: 144_000,
          positions: [1, 2, 4],
        },
      ],
      refetch: jest.fn(),
    };
    for (const shelf of [
      { books: [], isLoading: true },
      { books: books.slice(0, 2), complete: false, isLoading: false },
      { books, complete: true, isLoading: false },
    ]) {
      mockBooks = { isIdle: false, error: null, retry: jest.fn(), ...shelf };
      const view = await show(<SeriesMode connectionId="home" libraryId={1} />);
      await fireEvent(screen.getByTestId('card-grid'), 'layout', layoutEvent);
      await settleFlashList();
      expect(
        screen.getByRole('button', { name: /^The Expanse, James S\. A\. Corey · .+, 4 books$/ }),
      ).toBeTruthy();
      await view.unmount();
    }
  });

  it('has an empty state', async () => {
    mockSeries = { isPending: false, data: [], refetch: jest.fn() };
    await show(<SeriesMode connectionId="home" libraryId={1} />);
    expect(screen.getByText('No series here yet')).toBeTruthy();
  });

  it('shows placeholders while the list loads, and Retry when it fails', async () => {
    mockSeries = { isPending: true, refetch: jest.fn() };
    const loading = await show(<SeriesMode connectionId="home" libraryId={1} />);
    expect(screen.getByTestId('series-mode-loading')).toBeTruthy();
    await loading.unmount();
    mockSeries = { isPending: false, error: new TypeError('down'), refetch: jest.fn() };
    await show(<SeriesMode connectionId="home" libraryId={1} />);
    expect(screen.queryByText("You're offline")).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(mockSeries.refetch).toHaveBeenCalled();
  });

  // The list is held for the network (it stays pending): the placeholders never ended.
  it('says offline, not placeholders, while the list waits for the network', async () => {
    mockSeries = { isPending: true, isPaused: true, refetch: jest.fn() };
    await show(<SeriesMode connectionId="home" libraryId={1} />);
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.getByText(OFFLINE_LIST)).toBeTruthy();
    expect(screen.queryByTestId('series-mode-loading')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('says offline, with no Retry, when the list failed with no network on the device', async () => {
    mockDeviceOnline = false;
    mockSeries = { isPending: false, error: new TypeError('down'), refetch: jest.fn() };
    await show(<SeriesMode connectionId="home" libraryId={1} />);
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('keeps showing the series it holds while it is offline', async () => {
    mockDeviceOnline = false;
    mockSeries = { isPending: false, isPaused: true, data: [], refetch: jest.fn() };
    await show(<SeriesMode connectionId="home" libraryId={1} />);
    expect(screen.getByText('No series here yet')).toBeTruthy();
    expect(screen.queryByText("You're offline")).toBeNull();
  });
});

describe('PersonPage', () => {
  it("shows the person's portrait from the page's server, with no credit", async () => {
    mockBooks = {
      books: [seriesBook('Storm Front', 1, { author: 'Jim Butcher' })],
      isLoading: false,
      isIdle: false,
      error: null,
      retry: jest.fn(),
    };
    await show(<PersonPage kind="author" libraryId={1} name="Jim Butcher" />);
    await fireEvent(screen.getByTestId('cover-grid'), 'layout', layoutEvent);
    expect(screen.getByRole('header', { name: 'Jim Butcher' })).toBeTruthy();
    expect(screen.queryByTestId('portrait-image', { includeHiddenElements: true })).toBeNull();
    mockPortraits = {
      home: portraitLookup([
        {
          name: 'Jim Butcher',
          role: 'author',
          person_id: 'jim-butcher',
          portraits: { flat: 'f1' },
        },
      ]),
    };
    await show(<PersonPage kind="author" libraryId={1} name="Jim Butcher" />);
    await fireEvent(screen.getByTestId('cover-grid'), 'layout', layoutEvent);
    expect(screen.queryByText(/fanart/i)).toBeNull();
    expect(screen.getByTestId('portrait-image', { includeHiddenElements: true })).toBeTruthy();
  });

  describe('the description (person_descriptions)', () => {
    const ABOUT = 'An American fantasy writer.\n\nHe lives in Missouri.';
    const page = async (kind: 'author' | 'narrator' = 'author') => {
      mockBooks = {
        books: [seriesBook('Storm Front', 1, { author: 'Jim Butcher', narrator: 'Jim Butcher' })],
        isLoading: false,
        isIdle: false,
        error: null,
        retry: jest.fn(),
      };
      const r = await show(<PersonPage kind={kind} libraryId={1} name="Jim Butcher" />);
      await fireEvent(screen.getByTestId('cover-grid'), 'layout', layoutEvent);
      await settleFlashList();
      return r;
    };
    /** Whether the description shares the name's column (else it runs below the portrait). */
    const besidePortrait = () =>
      screen.getByTestId('person-description').parent ===
      screen.getByRole('header', { name: 'Jim Butcher' }).parent;

    it('shows it whole and selectable under the name', async () => {
      mockProfiles = { 'home:author:Jim Butcher': { description: ABOUT } };
      await page();
      const text = screen.getByText(ABOUT);
      expect(text.props.selectable).toBe(true);
      expect(text.props.numberOfLines).toBeUndefined();
      expect(besidePortrait()).toBe(true);
    });

    it("shows a narrator's own, never the author's of the same name", async () => {
      mockProfiles = { 'home:author:Jim Butcher': { description: ABOUT } };
      const none = await page('narrator');
      expect(screen.queryByTestId('person-description')).toBeNull();
      await none.unmount();
      mockProfiles['home:narrator:Jim Butcher'] = { description: 'Reads his own books.' };
      await page('narrator');
      expect(screen.getByText('Reads his own books.')).toBeTruthy();
    });

    it('runs below the portrait on a phone and under large text', async () => {
      mockProfiles = { 'home:author:Jim Butcher': { description: ABOUT } };
      mockLayout = 'phone';
      const phone = await page();
      expect(besidePortrait()).toBe(false);
      await phone.unmount();
      mockLayout = 'tablet';
      const large = jest.spyOn(textScale, 'useLargeText').mockReturnValue(true);
      await page();
      expect(besidePortrait()).toBe(false);
      large.mockRestore();
    });

    it('still shows it to a listener who picked Initials', async () => {
      useSettings.setState({ portraitStyle: 'initials' });
      mockProfiles = { 'home:author:Jim Butcher': { description: ABOUT } };
      await page();
      expect(screen.getByText(ABOUT)).toBeTruthy();
    });

    it.each([
      ['nothing on the person', null],
      ['only portraits', { portraits: { flat: 'f1' } }],
    ])('leaves the page as it is with no answer when there is %s', async (_label, profile) => {
      // The gradient ids are counted up by every mount.
      const drawn = () => JSON.stringify(screen.toJSON()).replace(/\bpt-\w+/g, 'pt');
      const { unmount } = await page();
      expect(screen.queryByTestId('person-description')).toBeNull();
      const before = drawn();
      await unmount();
      mockProfiles = { 'home:author:Jim Butcher': profile };
      await page();
      expect(drawn()).toBe(before);
    });
  });

  it("says a server without the narrator filter can't list a narrator's books", async () => {
    mockCaps = { browse_people: false };
    mockBooks = { books: [], isLoading: false, isIdle: true, error: null, retry: jest.fn() };
    await show(<PersonPage kind="narrator" libraryId={1} name="Kate Reading" />);
    expect(screen.getByText("This server can't list books by narrator yet")).toBeTruthy();
  });

  it('groups the books by series, opening the series page', async () => {
    const book = (title: string, series = '', index = 0): Book => ({
      id: 1,
      library_id: 1,
      rel_path: `JB/${title}`,
      is_folder: true,
      title,
      author: 'Jim Butcher',
      series,
      series_index: index,
      narrator: 'James Marsters',
      duration: 3600,
      format: 'm4b',
      size: 1,
    });
    mockBooks = {
      books: [book('Storm Front', 'The Dresden Files', 1), book('Standalone')],
      isLoading: false,
      isIdle: false,
      error: null,
      retry: jest.fn(),
    };
    await show(<PersonPage kind="author" libraryId={1} name="Jim Butcher" />);
    await fireEvent(screen.getByTestId('cover-grid'), 'layout', layoutEvent);
    expect(screen.getByRole('header', { name: 'Jim Butcher' })).toBeTruthy();
    await fireEvent.press(screen.getByRole('link', { name: 'Open the series The Dresden Files' }));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/series',
      params: { connection: 'home', library: '1', name: 'The Dresden Files' },
    });
    expect(screen.getByText('Other books')).toBeTruthy();
    // Read by: narrator chips need browse_people (true here).
    expect(screen.getByRole('link', { name: 'James Marsters' })).toBeTruthy();
  });

  it("sorts and numbers a series' shelf by the place a title states (server#679)", async () => {
    const book = (title: string, index: number) =>
      seriesBook(title, index, { id: title.length, rel_path: title });
    mockBooks = {
      books: [book('The Expanse, Book 3', 0), book('Leviathan Wakes', 1)],
      isLoading: false,
      isIdle: false,
      error: null,
      retry: jest.fn(),
    };
    await show(<PersonPage kind="author" libraryId={1} name="James S. A. Corey" />);
    await fireEvent(screen.getByTestId('cover-grid'), 'layout', layoutEvent);
    expect(screen.getAllByText(/^Book \d/).map((n) => n.props.children)).toEqual([
      'Book 1',
      'Book 3',
    ]);
  });

  // The first page is held for the network, which counts as loading: the skeleton never
  // ended.
  it('says offline, not a skeleton, while the books wait for the network', async () => {
    mockCaps = { browse_people: true };
    mockBooks = {
      books: [],
      isLoading: true,
      isIdle: false,
      offline: true,
      error: null,
      retry: jest.fn(),
    };
    await show(<PersonPage kind="author" libraryId={1} name="Jim Butcher" />);
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.getByText(OFFLINE_PAGE)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('says offline with no Retry when they failed with no network, and Retry with one', async () => {
    mockCaps = { browse_people: true };
    mockBooks = {
      books: [],
      isLoading: false,
      isIdle: false,
      error: new TypeError('Network request failed'),
      retry: jest.fn(),
    };
    mockDeviceOnline = false;
    const offline = await show(<PersonPage kind="author" libraryId={1} name="Jim Butcher" />);
    expect(screen.getByText("You're offline")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await offline.unmount();

    mockDeviceOnline = true;
    await show(<PersonPage kind="author" libraryId={1} name="Jim Butcher" />);
    expect(screen.queryByText("You're offline")).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(mockBooks.retry).toHaveBeenCalled();
  });
});
