import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { Platform, StyleSheet } from 'react-native';

import type { Book } from '@/api/types';

import type { KidsStories } from './use-kids';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  router: { push: (h: unknown) => mockPush(h), canGoBack: () => false },
  useFocusEffect: () => {},
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
const mockStart = jest.fn(async (..._a: unknown[]) => true);
jest.mock('@/components/player/start-book', () => ({
  startBookInPlace: (...a: unknown[]) => mockStart(...a),
}));
jest.mock('@/components/ui/toast', () => ({ toast: jest.fn() }));
jest.mock('@/components/library/book-cover', () => ({ BookCover: () => null }));
// The player has its own suite; here only whether the screen shows it.
jest.mock('./kids-player', () => ({
  KidsPlayer: () => {
    const { Text } = jest.requireActual('react-native');
    return <Text>kids player</Text>;
  },
}));
const mockToggle = jest.fn(async () => {});
let mockLoadedKey: string | null = null;
let mockLive = false;
jest.mock('@/playback/store', () => {
  const { create } = jest.requireActual('zustand');
  return {
    usePlayer: create(() => ({ nowPlaying: null, toggle: () => mockToggle() })),
    selectBookKey: () => mockLoadedKey,
    selectIsPlaying: () => false,
    selectIsTransportLive: () => mockLive,
  };
});
let mockStories: KidsStories = { status: 'loading' };
const mockRetry = jest.fn();
jest.mock('./use-kids', () => ({
  useKidsProfile: () => ({
    id: 'p',
    name: 'Leo',
    connectionIds: ['c'],
    kids: { bedtime: '19:30' },
  }),
  useKidsStories: () => ({
    stories: mockStories,
    connectionId: 'c',
    serverName: 'Hearthside',
    retry: mockRetry,
    loadMore: jest.fn(),
  }),
}));
let mockLayout: 'phone' | 'tablet' | 'desktop' = 'phone';
jest.mock('@/lib/layout', () => ({
  ...jest.requireActual('@/lib/layout'),
  useLayout: () => mockLayout,
}));

/* eslint-disable import/first */
import { noteProxyAnswer, resetProxyRefusalsForTests } from '@/api/proxy-refusal';
import { type Connection, useSession } from '@/stores/session';
import { DISPLAY_MAX_FONT_SCALE } from '@/components/ui/text';
import { toast } from '@/components/ui/toast';
import { contentKey } from '@/lib/content-key';
import { formatTimeOfDay } from '@/lib/format';
import { playedAfter, startPressed } from '@/playback/latest-press';
import { useSleepTimer } from '@/playback/sleep-timer';
import { usePlayer } from '@/playback/store';

import { HOLD_MS } from './grown-ups-button';
import { KidsScreen } from './kids-screen';
/* eslint-enable import/first */

const book = (path: string, title = path): Book =>
  ({ id: 0, library_id: 3, rel_path: path, title, author: '' }) as Book;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date(2026, 9, 10, 15, 0));
  jest.clearAllMocks();
  mockStories = { status: 'loading' };
  mockLayout = 'phone';
  mockLoadedKey = null;
  mockLive = false;
});
afterEach(() => {
  jest.useRealTimers();
  usePlayer.setState({ nowPlaying: null });
});

it('greets the child and says when bedtime is', async () => {
  await render(<KidsScreen />);
  expect(screen.getByText('Hi Leo')).toBeTruthy();
  // A page title: the display role, so it stops growing at 2x like every other (fe#305).
  expect(screen.getByRole('header', { name: 'Hi Leo' }).props.maxFontSizeMultiplier).toBe(
    DISPLAY_MAX_FONT_SCALE,
  );
  const moon = screen.getByTestId('kids-moon-card');
  // In the reader's clock convention (`formatTimeOfDay`).
  expect(within(moon).getByText(`Bedtime is at ${formatTimeOfDay('19:30')}`)).toBeTruthy();
  expect(within(moon).getByText(/After bedtime, a story stops by itself/)).toBeTruthy();
});

it('says the sleep timer comes on, inside the bedtime window', async () => {
  jest.setSystemTime(new Date(2026, 9, 10, 20, 15));
  await render(<KidsScreen />);
  // It is bedtime now: not "Bedtime is at 7:30 PM" in the middle of the night.
  expect(screen.getByText("It's bedtime")).toBeTruthy();
  expect(screen.queryByText(/Bedtime is at/)).toBeNull();
  expect(screen.getByText('Sleep timer comes on when a story starts')).toBeTruthy();
});

it('says the sleep timer is on, with its minutes left, while it runs', async () => {
  jest.setSystemTime(new Date(2026, 9, 11, 2, 5));
  useSleepTimer.setState({
    phase: 'running',
    endsAt: Date.now() + 12 * 60_000 + 10_000,
    remaining: 12 * 60 + 10,
  });
  try {
    await render(<KidsScreen />);
    expect(screen.getByText("It's bedtime")).toBeTruthy();
    expect(screen.getByText('Sleep timer on, 13 minutes left')).toBeTruthy();
  } finally {
    await act(async () => useSleepTimer.setState({ phase: 'idle', endsAt: null, remaining: null }));
  }
});

it('starts a story in place when its tile is tapped, never opening the full player', async () => {
  mockStories = {
    status: 'ready',
    books: [book('kids/b', 'B'), book('kids/a', 'A')],
    offline: false,
    more: 'none',
  };
  await render(<KidsScreen />);
  const tiles = screen.getAllByRole('button', { name: /^Play / });
  expect(tiles.map((t) => t.props.accessibilityLabel)).toEqual(['Play B', 'Play A']);
  await fireEvent.press(screen.getByRole('button', { name: 'Play A' }));
  expect(mockStart).toHaveBeenCalledWith({ connectionId: 'c', libraryId: 3, path: 'kids/a' });
  // Kids mode is its own player: on a phone too, nothing pushes /player.
  expect(mockPush).not.toHaveBeenCalled();
});

it('plays the loaded story on rather than starting it again', async () => {
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'none' };
  mockLoadedKey = contentKey('c', 3, 'kids/a');
  await render(<KidsScreen />);
  await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Play A' })));
  expect(mockToggle).toHaveBeenCalledTimes(1);
  expect(mockStart).not.toHaveBeenCalled();

  // Already playing: a tap leaves it playing.
  mockLive = true;
  await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Play A' })));
  expect(mockToggle).toHaveBeenCalledTimes(1);
});

it('says so when a story will not start', async () => {
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'none' };
  mockStart.mockRejectedValueOnce(new Error('gone'));
  await render(<KidsScreen />);
  await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Play A' })));
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "That story won't start right now" }),
  );
});

it('shows the big player only while a story is loaded', async () => {
  await render(<KidsScreen />);
  expect(screen.queryByText('kids player')).toBeNull();
  await act(async () => usePlayer.setState({ nowPlaying: { title: 'x' } as never }));
  expect(screen.getByText('kids player')).toBeTruthy();
});

it('has loading, empty, error and offline states', async () => {
  const view = await render(<KidsScreen />);
  expect(screen.getByTestId('kids-loading')).toBeTruthy();

  mockStories = { status: 'empty', serverName: 'Hearthside' };
  await view.rerender(<KidsScreen />);
  expect(screen.getByText('No stories here yet')).toBeTruthy();
  expect(screen.getByText('Ask a grown-up to add some on Hearthside.')).toBeTruthy();

  mockStories = { status: 'error', serverName: 'Hearthside', offline: true };
  await view.rerender(<KidsScreen />);
  expect(
    screen.getByText("Hearthside can't be reached and there are no stories saved on this device."),
  ).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(mockRetry).toHaveBeenCalled();

  mockStories = { status: 'ready', books: [book('saved')], offline: true, more: 'none' };
  await view.rerender(<KidsScreen />);
  expect(screen.getByTestId('kids-offline-note')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Play saved' })).toBeTruthy();
});

it('goes to "Who\'s listening?" after a grown-up holds for 2 seconds', async () => {
  await render(<KidsScreen />);
  await fireEvent(screen.getByTestId('kids-grown-ups'), 'pressIn');
  await act(async () => void jest.advanceTimersByTime(HOLD_MS));
  expect(mockPush).toHaveBeenCalledWith('/profiles');
});

it('offers no way into search, settings or downloads', async () => {
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'none' };
  await render(<KidsScreen />);
  const labels = screen.getAllByRole('button').map((b) => b.props.accessibilityLabel);
  expect(labels).toEqual(['Grown-ups', 'Play A']);
});

it('asks again under the grid when a further page of stories failed', async () => {
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'failed' };
  await render(<KidsScreen />);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(mockRetry).toHaveBeenCalled();

  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'loading' };
  await render(<KidsScreen />);
  expect(screen.getByTestId('kids-more-loading')).toBeTruthy();
});

it('lays the stories out in rows by the measured width, at most 1200 wide', async () => {
  mockLayout = 'desktop';
  mockStories = {
    status: 'ready',
    books: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((p) => book(`kids/${p}`, p)),
    offline: false,
    more: 'none',
  };
  await render(<KidsScreen />);
  await fireEvent(screen.getByTestId('kids-page'), 'layout', {
    nativeEvent: { layout: { width: 1600, height: 900 } },
  });
  // 1200 wide (1600 less the 36 gutters, capped): six 180 tiles with five 24 gaps.
  const widths = screen
    .getAllByRole('button', { name: /^Play / })
    .map((b) => StyleSheet.flatten(b.props.style)?.width);
  expect(new Set(widths)).toEqual(new Set([180]));
  expect(widths).toHaveLength(7);
});

it("asks a grown-up when the kid's sign-in ended, with no way into the connect flow (D1)", async () => {
  mockStories = {
    status: 'ready',
    books: [book('kids/a', 'A')],
    offline: false,
    more: 'none',
    signedOut: true,
  };
  await render(<KidsScreen />);
  const notice = screen.getByTestId('kids-signed-out');
  expect(within(notice).getByText('Ask a grown-up to sign Leo in again.')).toBeTruthy();
  // A line, not a button: the only buttons are the Grown-ups hold and the stories.
  const labels = screen.getAllByRole('button').map((b) => b.props.accessibilityLabel);
  expect(labels).toEqual(['Grown-ups', 'Play A']);
  await fireEvent.press(screen.getByText('Ask a grown-up to sign Leo in again.'));
  expect(mockPush).not.toHaveBeenCalled();
});

it('offers a browser reload in kids mode and tells the grown-up they can pair again on a 401', async () => {
  const os = jest.replaceProperty(Platform, 'OS', 'web');
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const reload = jest.fn();
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { reload } });
  try {
    noteProxyAnswer('c', 401);
    await render(<KidsScreen />);
    await fireEvent.press(
      screen.getByRole('button', {
        name: 'Ask a grown-up to sign in to the proxy for Hearthside in this browser, then reload. They can also pair this device again.',
      }),
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
  } finally {
    os.restore();
    if (location) Object.defineProperty(globalThis, 'location', location);
    else delete (globalThis as { location?: unknown }).location;
    resetProxyRefusalsForTests();
  }
});

// A proxy in front of the server turns the kid's requests away (fe#295): its headers are a
// grown-up's to update, said as a line, never a sign-out.
it("asks a grown-up to update the proxy headers while a proxy turns the kid's requests away", async () => {
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'none' };
  noteProxyAnswer('c', 403);
  try {
    await render(<KidsScreen />);
    const notice = screen.getByTestId('kids-proxy-refused');
    expect(within(notice).getByText('Ask a grown-up to update the proxy headers.')).toBeTruthy();
    expect(screen.queryByTestId('kids-signed-out')).toBeNull();
    // A 401 may be the kid's token revoked behind a proxy that drops the server's mark
    // (WS-401-MARK): pairing again is the other way out.
    await act(async () => noteProxyAnswer('c', 401));
    expect(
      within(screen.getByTestId('kids-proxy-refused')).getByText(
        'Ask a grown-up to update the proxy headers or to pair this device again.',
      ),
    ).toBeTruthy();
    await act(async () => noteProxyAnswer('c', false));
    expect(screen.queryByTestId('kids-proxy-refused')).toBeNull();
  } finally {
    resetProxyRefusalsForTests();
  }
});

// fe#610: the stories card under the proxy notice never says the server isn't answering.
it("says nothing of the server not answering while a proxy turns the kid's requests away", async () => {
  mockStories = { status: 'error', offline: false, serverName: 'Hearthside' };
  noteProxyAnswer('c', 403);
  try {
    await render(<KidsScreen />);
    expect(screen.getByTestId('kids-proxy-refused')).toBeTruthy();
    expect(screen.getByText("The stories can't load right now")).toBeTruthy();
    expect(screen.queryByText(/isn't answering/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  } finally {
    resetProxyRefusalsForTests();
  }
  // With no proxy notice, the same failure says so.
  await render(<KidsScreen />);
  expect(screen.getByText("Hearthside isn't answering. Nothing is lost.")).toBeTruthy();
});

// The kid got in on the headers typed for its sign-in, the address's kept set being one the
// proxy refuses (`signInProxySets`): the stories play, and a grown-up is asked to update it.
it("asks a grown-up to update the proxy headers while the kid is on its sign-in's own set", async () => {
  const AWAY = 'https://books.example.com';
  const KEPT = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'kept' }] };
  const OWN = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'own' }] };
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'none' };
  useSession.setState({
    connections: [{ id: 'c', serverUrl: AWAY, name: 'Hearthside', token: 't' } as Connection],
    proxySets: { [AWAY]: KEPT },
    signInProxySets: { c: { set: OWN, over: KEPT } },
  });
  try {
    await render(<KidsScreen />);
    expect(screen.getByTestId('kids-proxy-refused')).toBeTruthy();
    // A grown-up updated the address's set: the kid's requests carry it, nothing to ask.
    await act(async () => useSession.setState({ proxySets: { [AWAY]: OWN } }));
    expect(screen.queryByTestId('kids-proxy-refused')).toBeNull();
  } finally {
    useSession.setState({ connections: [], proxySets: {}, signInProxySets: {} });
  }
});

// fe#610: on its own set the kid gets through (the notice asks only for the address's set), so
// stories that failed say the server isn't answering, as with no notice.
it("says the server isn't answering under the own-set notice, which turns nothing away", async () => {
  const AWAY = 'https://books.example.com';
  const KEPT = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'kept' }] };
  const OWN = { origin: AWAY, headers: [{ name: 'X-Proxy', value: 'own' }] };
  mockStories = { status: 'error', offline: false, serverName: 'Hearthside' };
  useSession.setState({
    connections: [{ id: 'c', serverUrl: AWAY, name: 'Hearthside', token: 't' } as Connection],
    proxySets: { [AWAY]: KEPT },
    signInProxySets: { c: { set: OWN, over: KEPT } },
  });
  try {
    await render(<KidsScreen />);
    expect(screen.getByTestId('kids-proxy-refused')).toBeTruthy();
    expect(screen.getByText("Hearthside isn't answering. Nothing is lost.")).toBeTruthy();
  } finally {
    useSession.setState({ connections: [], proxySets: {}, signInProxySets: {} });
  }
});

// The kid's sign-in ended while a proxy notice was up: signing in again is the one thing to
// ask for, said once by the card.
it('asks nothing of the proxy headers once the kid needs signing in again', async () => {
  mockStories = { status: 'signed-out', serverName: 'Hearthside' };
  useSession.setState({
    connections: [
      {
        id: 'c',
        serverUrl: 'https://books.example.com',
        name: 'Hearthside',
        token: 't',
        needsReconnect: 'auth',
      } as Connection,
    ],
  });
  noteProxyAnswer('c', 401);
  try {
    await render(<KidsScreen />);
    expect(screen.getByText('Ask a grown-up to sign Leo in again.')).toBeTruthy();
    expect(screen.queryByTestId('kids-proxy-refused')).toBeNull();
  } finally {
    resetProxyRefusalsForTests();
    useSession.setState({ connections: [] });
  }
});

it('says the sign-in ended (not "isn\'t answering") and offers no Try again (D4)', async () => {
  mockStories = { status: 'signed-out', serverName: 'Hearthside' };
  await render(<KidsScreen />);
  expect(screen.getByText('Signed out of Hearthside')).toBeTruthy();
  expect(screen.getByText('Ask a grown-up to sign Leo in again.')).toBeTruthy();
  expect(screen.queryByText(/isn't answering/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  // Said once: the notice over the stories stands back for the card.
  expect(screen.queryByTestId('kids-signed-out')).toBeNull();
});

it('says what failed under the grid, and no bare Try again once signed out (D4)', async () => {
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'failed' };
  const view = await render(<KidsScreen />);
  expect(
    within(screen.getByTestId('kids-more-failed')).getByText("Some stories didn't load."),
  ).toBeTruthy();

  mockStories = { ...mockStories, signedOut: true };
  await view.rerender(<KidsScreen />);
  expect(screen.queryByTestId('kids-more-failed')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.getByTestId('kids-signed-out')).toBeTruthy();
});

it('asks a grown-up when a story will not start after the sign-in ended', async () => {
  mockStories = {
    status: 'ready',
    books: [book('kids/a', 'A')],
    offline: false,
    more: 'none',
    signedOut: true,
  };
  mockStart.mockRejectedValueOnce(new Error('401'));
  await render(<KidsScreen />);
  await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Play A' })));
  expect(toast).toHaveBeenCalledWith({
    title: "That story won't start right now",
    description: 'Ask a grown-up to sign Leo in again.',
  });
});

it('a tap again while its start is on its way asks for the same start, never a pause (D2)', async () => {
  // `startBookInPlace` joins a start already on its way (its own suite, start-book.test).
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'none' };
  let finish: (ok: boolean) => void = () => undefined;
  mockStart.mockImplementationOnce(() => new Promise<boolean>((r) => (finish = r)));
  await render(<KidsScreen />);
  await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Play A' })));
  // The player doesn't show it yet (its item, chapters and place are being looked up).
  await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Play A' })));
  const story = { connectionId: 'c', libraryId: 3, path: 'kids/a' };
  expect(mockStart.mock.calls).toEqual([[story], [story]]);
  expect(mockToggle).not.toHaveBeenCalled();
  await act(async () => finish(true));
});

// fe#716: the story that plays, tapped while another one is on its way, is the last tap.
it('a tap on the story that plays is told as the last press', async () => {
  mockLoadedKey = contentKey('c', 3, 'kids/a');
  mockLive = true;
  mockStories = { status: 'ready', books: [book('kids/a', 'A')], offline: false, more: 'none' };
  await render(<KidsScreen />);
  const other = startPressed();
  const names = screen.getAllByRole('button').map((b) => b.props.accessibilityLabel as string);
  const story = names.find((name) => / A$/.test(name))!;
  await act(async () => fireEvent.press(screen.getByRole('button', { name: story })));
  expect(mockToggle).not.toHaveBeenCalled();
  expect(mockStart).not.toHaveBeenCalled();
  expect(playedAfter(other)).toBe(true);
});

it("shows several shared collections under their own names (a household member's shelf)", async () => {
  const fox = book('kids/fox', 'Fox');
  mockStories = {
    status: 'ready',
    books: [book('kids/moon', 'Moon'), fox],
    sections: [
      { key: 'collection-5', title: 'Bedtime', books: [book('kids/moon', 'Moon'), fox] },
      { key: 'collection-4', title: "Evie's books", books: [fox] },
    ],
    offline: false,
    more: 'none',
  };
  await render(<KidsScreen />);
  const headings = screen.getAllByRole('header').map((h) => h.props.children);
  expect(headings).toEqual(expect.arrayContaining(['Bedtime', "Evie's books"]));
  // A story in two collections is in both.
  expect(screen.getAllByRole('button', { name: 'Play Fox' })).toHaveLength(2);
  expect(screen.getAllByRole('button', { name: 'Play Moon' })).toHaveLength(1);
});

it('asks for a grown-up when the shared collections hold no stories yet', async () => {
  mockStories = { status: 'empty', serverName: 'Hearthside', askGrownUp: true };
  await render(<KidsScreen />);
  expect(screen.getByText('Ask a grown-up to add stories.')).toBeTruthy();
  expect(screen.queryByText(/Hearthside/)).toBeNull();
});
