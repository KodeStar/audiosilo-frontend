import { render } from '@testing-library/react-native';

import i18n from '@/i18n';

// The portraits a card draws, with the props it hands them.
const mockPortrait = jest.fn((_props: { kind: string; thumbnail?: number }) => null);
jest.mock('@/components/series/portrait', () => ({
  Portrait: (props: { kind: string; thumbnail?: number }) => mockPortrait(props),
}));
jest.mock('@/components/library/book-cover', () => ({
  BookCover: () => null,
  coverSizeFor: () => 640,
  MAX_COVER_SIZE: 640,
}));

/* eslint-disable import/first */
import { StoryCard } from './story-card';
import { cardCopy } from './year-copy';
import { yearStats } from './year-fixture';
import { buildYearCards } from './year-model';
/* eslint-enable import/first */

const cards = buildYearCards({
  stats: yearStats(),
  current: false,
  currentStreak: null,
  goal: null,
});
const copyOf = (c: (typeof cards)[number]) =>
  cardCopy(c, { year: '2026', userName: 'alex', serverName: 'Hearthside' }, i18n.t);
const thumbnailOf = (kind: string) =>
  mockPortrait.mock.calls.map(([p]) => p).find((p) => p.kind === kind)?.thumbnail;

describe('StoryCard portraits', () => {
  // The share image is 1080 wide whatever the card's width on screen, so the narrator's
  // 140 design units are 420 px (the 640 image) and the author's 64 are 192 px (320).
  it.each([180, 360, 900])('asks for the share image size on a %ipt card', async (width) => {
    mockPortrait.mockClear();
    for (const kind of ['voice', 'people'] as const) {
      const card = cards.find((c) => c.kind === kind)!;
      await render(<StoryCard card={card} copy={copyOf(card)} width={width} connectionId="c1" />);
    }
    expect(thumbnailOf('narrator')).toBe(640);
    expect(thumbnailOf('author')).toBe(320);
  });
});
