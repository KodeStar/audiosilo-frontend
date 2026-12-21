import { fireEvent, render, screen } from '@testing-library/react-native';
import { PixelRatio } from 'react-native';

import { ApiClient } from '@/api/client';
import { portraitLookup, type PortraitLookup } from '@/api/portrait-lookup';
import type { PersonPortrait } from '@/api/types';

// The server's people with a portrait, by role and name (`usePersonPortraits`), and the
// connection it was asked for.
let mockPeople: PortraitLookup | undefined;
const mockUsePeople = jest.fn((_cid?: string) => mockPeople);
jest.mock('@/api/hooks', () => ({
  usePersonPortraits: (cid?: string) => mockUsePeople(cid),
}));
const mockApi = new ApiClient('https://h', 'tok');
jest.mock('@/api/provider', () => ({
  useOptionalApi: () => mockApi,
  useCid: (id?: string) => id ?? 'c1',
}));
jest.mock('expo-image', () => {
  const { View } = jest.requireActual('react-native');
  return { Image: (props: object) => <View {...props} /> };
});

/* eslint-disable import/first */
import { useSettings } from '@/stores/settings';

import { useReachability } from '@/api/reachability';

import { portraitColors } from './people-model';
import { Portrait, resetPortraitMemo, RING_ROOM } from './portrait';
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
    role: 'author',
    person_id: 'jim-butcher',
    portraits: { flat: 'f1', engraved: 'e1' },
  };
  /** The lookup with `p` linked as both an author and a narrator. */
  const both = (p: PersonPortrait) => portraitLookup([p, { ...p, role: 'narrator' }]);
  const image = () => screen.queryByTestId('portrait-image', hidden);
  const style = () => new URL(image()!.props.source.uri).searchParams.get('style');

  beforeEach(() => {
    mockPeople = both(jim);
    useSettings.setState({ portraitStyle: 'painted' });
    jest.spyOn(PixelRatio, 'get').mockReturnValue(2);
    resetPortraitMemo();
    useReachability.setState({ online: {} });
  });

  it("draws the person's portrait from their server over the monogram, in its shape", async () => {
    await render(<Portrait name="Jim Butcher" kind="author" size={96} connectionId="c2" />);
    expect(mockUsePeople).toHaveBeenLastCalledWith('c2');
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
    mockPeople = both({ ...jim, portraits: { flat: 'f1' } });
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(style()).toBe('flat');
    mockPeople = both(jim);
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

  it('does not ask again for a portrait that failed, on a remount or in another place', async () => {
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    await fireEvent(image()!, 'error');
    expect(style()).toBe('flat');
    await render(<Portrait name="Jim Butcher" kind="narrator" size={40} />);
    expect(style()).toBe('flat');
  });

  it('asks again for one that failed while its server was down', async () => {
    useReachability.setState({ online: { c1: false } });
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    await fireEvent(image()!, 'error');
    expect(style()).toBe('flat');
    useReachability.setState({ online: {} });
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(style()).toBe('engraved');
  });

  it('asks nothing for initials only', async () => {
    mockUsePeople.mockClear();
    useSettings.setState({ portraitStyle: 'initials' });
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(image()).toBeNull();
    expect(screen.getByText('JB', hidden)).toBeTruthy();
    expect(mockUsePeople).not.toHaveBeenCalled();
  });

  it('asks nothing on a share retry (plain)', async () => {
    mockUsePeople.mockClear();
    await render(<Portrait name="Jim Butcher" kind="author" size={40} plain />);
    expect(image()).toBeNull();
    expect(mockUsePeople).not.toHaveBeenCalled();
  });

  it('asks for the size it is given instead of the screen one', async () => {
    await render(<Portrait name="Jim Butcher" kind="author" size={64} thumbnail={640} />);
    expect(new URL(image()!.props.source.uri).searchParams.get('size')).toBe('640');
  });

  it('draws the monogram for a person with no portrait, or before the list is known', async () => {
    await render(<Portrait name="Someone Else" kind="author" size={40} />);
    expect(image()).toBeNull();
    mockPeople = undefined;
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(image()).toBeNull();
  });

  it('picks the portrait of the role it draws when a name is linked in both', async () => {
    mockPeople = portraitLookup([
      { ...jim, person_id: 'jim-the-writer', portraits: { engraved: 'w1' } },
      { ...jim, role: 'narrator', person_id: 'jim-the-reader', portraits: { engraved: 'r1' } },
    ]);
    const person = () => new URL(image()!.props.source.uri).searchParams.get('person');
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(person()).toBe('jim-the-writer');
    await render(<Portrait name="Jim Butcher" kind="narrator" size={40} />);
    expect(person()).toBe('jim-the-reader');
  });

  it("draws an author's monogram for a name linked only as a narrator", async () => {
    mockPeople = portraitLookup([{ ...jim, role: 'narrator' }]);
    await render(<Portrait name="Jim Butcher" kind="author" size={40} />);
    expect(image()).toBeNull();
    expect(screen.getByText('JB', hidden)).toBeTruthy();
    await render(<Portrait name="Jim Butcher" kind="narrator" size={40} />);
    expect(image()).toBeTruthy();
  });

  it('never pictures a listener', async () => {
    mockPeople = both({ ...jim, name: 'sam' });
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
