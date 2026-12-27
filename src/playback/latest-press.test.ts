import {
  noPress,
  overtaken,
  pausedAfter,
  pausedByItself,
  pausePressed,
  pauseReported,
  playedAfter,
  playedOnByItself,
  playPressed,
  playReported,
  rememberStart,
  startPressed,
  takeStart,
} from './latest-press';

/** What a start pressed at `press` does now. */
const ends = (press: number) =>
  playedAfter(press) ? 'gives way' : pausedAfter(press) ? 'loads paused' : 'plays';

describe('the last press wins (fe#716)', () => {
  it('a start plays while nothing is pressed after it', () => {
    playPressed();
    pausePressed();
    expect(ends(startPressed())).toBe('plays');
  });

  it('a play ends every start before it, none after it', () => {
    const first = startPressed();
    const second = startPressed();
    playPressed();
    const third = startPressed();
    expect([first, second, third].map(ends)).toEqual(['gives way', 'gives way', 'plays']);
  });

  it('a pause holds a start paused, and a play after it still ends the start', () => {
    const start = startPressed();
    pausePressed();
    expect(ends(start)).toBe('loads paused');
    playPressed();
    expect(ends(start)).toBe('gives way');
    // The start stays over whatever comes next.
    pausePressed();
    expect(ends(start)).toBe('gives way');
  });

  it('a play that is no press only ends the pause', () => {
    const start = startPressed();
    pausePressed();
    playedOnByItself();
    expect(ends(start)).toBe('plays');
  });

  it('a start ends the ones before it, and a start that is no press ends none', () => {
    const first = startPressed();
    const own = noPress();
    expect([overtaken(first), overtaken(own)]).toEqual([false, false]);
    const second = startPressed();
    expect([first, own, second].map(overtaken)).toEqual([true, true, false]);
  });

  describe('an engine that only reports', () => {
    it('a play of a book paused before the start is a press', () => {
      pauseReported();
      const start = startPressed();
      playReported();
      expect(ends(start)).toBe('gives way');
    });

    it('a pause and a play after the start can be a call: no press', () => {
      const start = startPressed();
      pauseReported();
      expect(ends(start)).toBe('loads paused');
      playReported();
      expect(ends(start)).toBe('plays');
    });

    it('a play after a pause pressed in the app is a press', () => {
      const start = startPressed();
      pausePressed();
      playReported();
      expect(ends(start)).toBe('gives way');
    });
  });

  it('a pause the player makes itself, and the play that goes on from it, are no presses', () => {
    const before = startPressed();
    pausedByItself();
    expect(ends(before)).toBe('plays');
    const after = startPressed();
    playReported();
    expect(ends(after)).toBe('plays');
    // Only that one play: the next is the listener's, and so is one after their own pause.
    pauseReported();
    const start = startPressed();
    playReported();
    expect(ends(start)).toBe('gives way');
    pausedByItself();
    pausePressed();
    const again = startPressed();
    playReported();
    expect(ends(again)).toBe('gives way');
  });

  describe('a start through the player route', () => {
    it('is dated at the press, not once the route is on screen', () => {
      rememberStart('c:1:Q');
      playPressed();
      expect(ends(takeStart('c:1:Q')!)).toBe('gives way');
      // Taken once: the route opened again is a new press.
      expect(takeStart('c:1:Q')).toBeUndefined();
    });

    it('knows no press for a book nothing pressed (a link), and drops the other one', () => {
      rememberStart('c:1:Q');
      expect(takeStart('c:1:Other')).toBeUndefined();
      expect(takeStart('c:1:Q')).toBeUndefined();
    });
  });
});
