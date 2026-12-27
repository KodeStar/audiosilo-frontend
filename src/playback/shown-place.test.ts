import { atShownPlace } from './shown-place';

const state = (trackIndex: number, position: number, unreadPlace?: object) => ({
  nowPlaying: { title: 'P', ...(unreadPlace ? { unreadPlace } : {}) } as never,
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
