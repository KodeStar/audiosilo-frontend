import { fireEvent, render, screen } from '@testing-library/react-native';
import { PixelRatio } from 'react-native';

import { ApiClient } from '@/api/client';
import type { PersonPortrait } from '@/api/types';

// The server's people with a portrait, by name (`usePersonPortraits`), and what it was
// asked with: the connection and whether the read may run.
let mockPeople: Map<string, PersonPortrait> | undefined;
const mockUsePeople = jest.fn((_cid?: string, _ready?: boolean) => mockPeople);
jest.mock('@/api/hooks', () => ({
  usePersonPortraits: (cid?: string, ready?: boolean) => mockUsePeople(cid, ready),
}));
const mockApi = new ApiClient('https://h', 'tok');
jest.mock('@/api/provider', () => ({ useOptionalApi: () => mockApi }));
jest.mock('expo-image', () => {
  const { View } = jest.requireActual('react-native');
  return { Image: (props: object) => <View {...props} /> };
});

/* eslint-disable import/first */
import { useSettings } from '@/stores/settings';

import { portraitColors } from './people-model';
import { Portrait, RING_ROOM } from './portrait';
/* eslint-enable import/first */

// A portrait is hidden from screen readers, so every query includes hidden elements.
const hidden = { includeHiddenElements: true } as const;
/** The rendered tree minus React's per-instance gradient id. */
const drawn = () => JSON.stringify(screen.toJSON()).replace(/pt-[A-Za-z0-9_-]+/g, 'pt');

describe('Portrait', () => {
  it('draws the initials on two hues that always follow the name', async () => {
    const sam = portraitColors('sam', 'user');
    expect(sam.from).not.toBe(sam.to);

    await render(<Portrait name="sam" kind="user" size={38} />);
    expect(screen.getByText('S', hidden)).toBeTruthy();
    const first = drawn();
    await render(<Portrait name="sam" kind="user" size={38} />);
    expect(drawn()).toBe(first);

    await render(<Portrait name="Maya Hart" kind="user" size={38} />);
    expect(screen.getByText('MH', hidden)).toBeTruthy();
    expect(portraitColors('Maya Hart', 'user')).not.toEqual(sam);
  });

  it('rings who is listening in room of its own, so a ring never moves the layout', async () => {
    await render(<Portrait name="sam" kind="user" size={38} />);
    expect(screen.queryByTestId('portrait-ringed', hidden)).toBeNull();

    await render(<Portrait name="sam" kind="user" size={38} ring={false} />);
    expect(screen.queryByTestId('portrait-ring', hidden)).toBeNull();
    const room = screen.getByTestId('portrait-ringed', hidden).props.style;

    await render(<Portrait name="sam" kind="user" size={38} ring />);
    expect(screen.getByTestId('portrait-ring', hidden)).toBeTruthy();
    expect(screen.getByTestId('portrait-ringed', hidden).props.style).toEqual(room);
    expect(room).toEqual({ margin: RING_ROOM });
  });

  it('is hidden from screen readers (the name is always written beside it)', async () => {
    await render(<Portrait name="sam" kind="user" size={38} ring />);
    expect(screen.queryByText('S')).toBeNull();
    const ringed = screen.getByTestId('portrait-ringed', hidden);
    expect(ringed.props.accessibilityElementsHidden).toBe(true);
    expect(ringed.props.importantForAccessibility).toBe('no-hide-descendants');
    // The web reads `aria-hidden` (react-native-web drops the two native props).
    expect(ringed.props['aria-hidden']).toBe(true);
  });
});

describe('Portrait, illustrated (person_portraits)', () => {
  const jim: PersonPortrait = {
    name: 'Jim Butcher',
    person_id: 'jim-butcher',
    portraits: { flat: 'f1', engraved: 'e1' },
  };
  const image = () => screen.queryByTestId('portrait-image', hidden);
  const style = () => new URL(image()!.props.source.uri).searchParams.get('style');

  beforeEach(() => {
    mockPeople = new Map([[jim.name, jim]]);
    useSettings.setState({ portraitStyle: 'painted' });
    jest.spyOn(PixelRatio, 'get').mockReturnValue(2);
  });

  it("draws the person's portrait from their server over the monogram, in its shape", async () => {
    await render(<Portrait name="Jim Butcher" kind="author" size={96} connectionId="c2" />);
    expect(mockUsePeople).toHaveBeenLastCalledWith('c2', true);
    const src = image()!.props.source;
    expect(src.uri).toBe(
      'https://h/api/v1/meta/portrait?person=jim-butcher&style=engraved&size=320&v=e1&token=tok',
    );
    expect(src.headers).toEqual({ Authorization: 'Bearer tok' });
    expect(image()!.props.contentFit).toBe('cover');
    // The monogram stays underneath (it shows while the image loads).
    expect(screen.getByText('JB', hidden)).toBeTruthy();
  });

  it('clips a narrator to a rounded square and an author to a circle', async () => {
    const radius = () =>
      screen.getByTestId('portrait-image', hidden).parent!.props.style.borderRadius;
    await render(<Portrait name="Jim Butcher" kind="narrator" size={100} />);
    expect(radius()).toBeCloseTo(28);
    await render(<Portrait name="Jim Butcher" kind="author" size={100} />);
    expect(radius()).toBe(50);
  });

  it('falls back to engraved, then flat, when the chosen style is missing', async () => {
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(style()).toBe('engraved');
    mockPeople = new Map([[jim.name, { ...jim, portraits: { flat: 'f1' } }]]);
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(style()).toBe('flat');
    mockPeople = new Map([[jim.name, jim]]);
    useSettings.setState({ portraitStyle: 'flat' });
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(style()).toBe('flat');
  });

  it('moves to the next style when one fails to load, then to the monogram', async () => {
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(style()).toBe('engraved');
    await fireEvent(image()!, 'error');
    expect(style()).toBe('flat');
    await fireEvent(image()!, 'error');
    expect(image()).toBeNull();
    expect(screen.getByText('JB', hidden)).toBeTruthy();
  });

  it('asks nothing for initials only', async () => {
    useSettings.setState({ portraitStyle: 'initials' });
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(mockUsePeople).toHaveBeenLastCalledWith(undefined, false);
    expect(image()).toBeNull();
  });

  it('draws the monogram for a person with no portrait, or before the list is known', async () => {
    await render(<Portrait name="Someone Else" kind="author" size={40} />);
    expect(image()).toBeNull();
    mockPeople = undefined;
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(image()).toBeNull();
  });

  it('never pictures a listener', async () => {
    mockPeople = new Map([['sam', { ...jim, name: 'sam' }]]);
    mockUsePeople.mockClear();
    await render(<Portrait name="sam" kind="user" size={38} />);
    expect(image()).toBeNull();
    expect(mockUsePeople).not.toHaveBeenCalled();
  });

  it('keeps the portrait hidden from screen readers', async () => {
    await render(<Portrait name="Jim Butcher" kind="author" size={96} />);
    expect(screen.queryByTestId('portrait-image')).toBeNull();
    expect(image()).toBeTruthy();
    expect(image()!.parent!.props['aria-hidden']).toBe(true);
  });
});
