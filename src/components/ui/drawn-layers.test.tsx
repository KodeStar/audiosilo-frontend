import { render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Platform } from 'react-native';

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/theme/theme-provider', () => ({ useTheme: () => ({ scheme: 'light' }) }));
jest.mock('@/lib/open', () => ({ useOpen: () => ({}) }));
jest.mock('@/api/hooks', () => ({ useCapability: () => true }));
jest.mock('@/api/provider', () => ({
  useOptionalApi: () => ({ upcomingCoverUrl: () => 'https://a/cover', authHeaders: () => ({}) }),
}));
jest.mock('@/components/library/book-cover', () => ({
  BookCover: () => null,
  coverSizeFor: () => 320,
}));
jest.mock('expo-image', () => {
  const { View } = jest.requireActual('react-native');
  return { Image: (props: object) => <View {...props} /> };
});

jest.mock('@/components/library/cover-tile', () => ({ TileCaption: () => null }));

/* eslint-disable import/first */
import type { PodcastShow } from '@/api/types';
import { BookScale } from '@/components/home/book-scale';
import type { SmartShelf } from '@/components/home/home-model';
import { SmartShelves } from '@/components/home/smart-shelves';
import { GrownUpsButton } from '@/components/kids/grown-ups-button';
import { ShowTile } from '@/components/podcasts/show-tile';
import { MiniShelfSkeleton } from '@/components/series/mini-shelf';
import { Portrait } from '@/components/series/portrait';
import { UpcomingCover } from '@/components/upcoming/upcoming-cover';
import { ClockFace } from '@/components/you/stats/clock-face';
import { ListeningCalendar } from '@/components/you/stats/listening-calendar';
import { ListeningClock } from '@/components/you/stats/listening-clock';
import { clockSummary } from '@/components/you/stats/stats-model';
import { WeeklyBars } from '@/components/you/stats/weekly-bars';
import { StoryBackground } from '@/components/you/year/story-background';
import { sourcedUpcoming } from '@/testing/upcoming-fixtures';

import { ProgressRing } from './progress-ring';
/* eslint-enable import/first */

const HOURS = Array.from({ length: 24 }, (_, h) => h * 60);

const smart: SmartShelf = {
  id: 'progress',
  count: 1,
  covers: [{ connectionId: 'a', libraryId: 1, path: 'x', title: 'X' }],
};

const show = { library_id: 1, path: 's', title: 'Show', private: true } as unknown as PodcastShow;

const upcoming = sourcedUpcoming({
  id: 'p',
  kind: 'preorder',
  release_date: '2026-11-12',
  first_seen_at: '2026-10-29T04:00:00Z',
  work: { id: 'p', title: 'Six', authors: [], web_url: 'https://m/p', cover_url: 'https://c' },
  series: { id: 'boc', name: 'Beware', position: '6' },
  local: { library_id: 3, series: 'Beware' },
});

/** Everything drawn inside a button, a tile or a chart read as one image. */
const DRAWN: [name: string, el: () => ReactElement][] = [
  ['the kids Grown-ups button', () => <GrownUpsButton onExit={jest.fn()} />],
  ['a smart shelf', () => <SmartShelves shelves={[smart]} />],
  [
    'a private show',
    () => <ShowTile connectionId="a" show={show} width={100} onPress={jest.fn()} />,
  ],
  ['an upcoming cover', () => <UpcomingCover item={upcoming} width={100} />],
  ['a progress ring', () => <ProgressRing fraction={0.5} size={20} stroke={2} color="#000" />],
  ['a ringed portrait', () => <Portrait name="Ann" kind="user" size={24} ring />],
  ["a series card's shelf", () => <MiniShelfSkeleton positions={[1]} />],
  ["the year banner's ground", () => <StoryBackground theme="dusk" />],
  [
    "the Now card's scale",
    () => <BookScale segments={[{ state: 'past', weight: 1 }]} pins={[0.5]} percent={10} />,
  ],
  [
    'the clock face',
    () => (
      <ClockFace
        size={200}
        hours={HOURS}
        ring="#000"
        fill={() => ({ color: '#000', opacity: 1 })}
      />
    ),
  ],
];

/** The charts: their words are `<Text>`, which Android gives no `pointerEvents`. */
const CHARTS: [name: string, el: () => ReactElement][] = [
  ['the listening clock', () => <ListeningClock summary={clockSummary([HOURS])} size={200} />],
  ['the weekly bars', () => <WeeklyBars weeks={[3600, 7200]} width={300} />],
  [
    'the listening calendar',
    () => (
      <ListeningCalendar
        days={[{ date: '2026-10-11', listened: 3600 }]}
        today="2026-10-11"
        width={750}
      />
    ),
  ],
];

type Json = { type: string; props: { pointerEvents?: string }; children: (Json | string)[] | null };
/** The views in `node` (not its texts) that take no touches at all. */
function blocked(node: Json | Json[] | string | null): number {
  if (!node || typeof node === 'string') return 0;
  if (Array.isArray(node)) return node.reduce((n, c) => n + blocked(c), 0);
  const own = node.type !== 'Text' && node.props.pointerEvents === 'none' ? 1 : 0;
  return own + blocked((node.children ?? []) as Json[]);
}

const prevOS = Platform.OS;
afterEach(() => {
  Platform.OS = prevOS;
});

// fe#739: exploring by touch, TalkBack focuses nothing over a `none` view inside a control.
describe('what is drawn inside a control', () => {
  it.each([...DRAWN, ...CHARTS])('%s: `none`, but never on Android', async (_name, el) => {
    Platform.OS = 'ios';
    const ios = await render(el());
    expect(blocked(screen.toJSON() as Json)).toBeGreaterThan(0);
    await ios.unmount();
    Platform.OS = 'android';
    await render(el());
    expect(blocked(screen.toJSON() as Json)).toBe(0);
  });
});
