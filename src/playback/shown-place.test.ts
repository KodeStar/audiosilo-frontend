import { atShownPlace, placeUnread } from './shown-place';

const state = (trackIndex: number, position: number, unreadPlace?: object | null) => ({
  nowPlaying: { title: 'P', ...(unreadPlace === undefined ? {} : { unreadPlace }) } as never,
  snapshot: { state: 'error', trackIndex, position },
});

describe('atShownPlace', () => {
  it('shows the last known place while the snapshot is at 0', () => {
    const s = state(0, 0, { trackIndex: 2, position: 40 });
    expect(atShownPlace(s).snapshot).toEqual({ state: 'error', trackIndex: 2, position: 40 });
  });

  it('leaves every other state as it is', () => {
    const place = { trackIndex: 2, position: 40 };
    for (const s of [
      state(0, 0),
      // Moved since.
      state(0, 12, place),
      state(1, 0, place),
      { nowPlaying: null, snapshot: { trackIndex: 0, position: 0 } },
    ])
      expect(atShownPlace(s)).toBe(s);
  });
});

describe('placeUnread', () => {
  it('holds until the listener chose a place, a book with no place known included', () => {
    const place = { trackIndex: 2, position: 40 };
    expect([place, null].map((p) => placeUnread(state(0, 0, p)))).toEqual([true, true]);
    expect([state(0, 0), state(0, 12, place), state(1, 0, null)].map(placeUnread)).toEqual([
      false,
      false,
      false,
    ]);
    expect(placeUnread({ nowPlaying: null, snapshot: { trackIndex: 0, position: 0 } })).toBe(false);
  });
});
