import { act, renderHook } from '@testing-library/react-native';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Platform } from 'react-native';

import {
  CHROME_HIDE_MS,
  CHROME_START,
  centreTapArrived,
  type ChromeHold,
  chromeTimerRuns,
  mayHide,
  nextChrome,
  PAGE_MARGIN,
  pageShift,
  resetCentreTapForTests,
  settleChrome,
  turnShows,
  useReaderChrome,
} from './reader-chrome';

const READING: ChromeHold = { autoHide: true, screenReader: false, reading: true, menuOpen: false };
const hidden = { hidden: true, epoch: 0 };

describe('pageShift', () => {
  it('clears the first line of the bar, moving no more than the page’s blank margin (fe#601)', () => {
    // Not measured yet, or within the margin: the first line is clear as it is.
    expect(pageShift(0)).toBe(0);
    expect(pageShift(30)).toBe(0);
    expect(pageShift(57)).toBe(25);
    // A bar at a very large text size.
    expect(pageShift(90)).toBe(PAGE_MARGIN);
  });

  it('goes by the margin the reader document lays its pages out with', () => {
    const reader = readFileSync(join(__dirname, '../../reader/src/reader.js'), 'utf8');
    expect(reader).toContain(`setAttribute('margin', '${PAGE_MARGIN}px')`);
  });
});

describe('mayHide', () => {
  it('hides only with auto-hide on, no screen reader, the book showing and no menu open', () => {
    expect(mayHide(READING)).toBe(true);
    expect(mayHide({ ...READING, autoHide: false })).toBe(false);
    expect(mayHide({ ...READING, screenReader: true })).toBe(false);
    expect(mayHide({ ...READING, reading: false })).toBe(false);
    expect(mayHide({ ...READING, menuOpen: true })).toBe(false);
  });
});

describe('nextChrome', () => {
  it('hides when the wait runs out, or at a page turn, whichever comes first', () => {
    expect(nextChrome(CHROME_START, 'timeout', true)).toEqual(hidden);
    expect(nextChrome(CHROME_START, 'pageTurn', true)).toEqual(hidden);
    // Hidden already: nothing changes (no new state to render).
    expect(nextChrome(hidden, 'pageTurn', true)).toBe(hidden);
  });

  it('never hides while something holds the bar', () => {
    expect(nextChrome(CHROME_START, 'timeout', false)).toBe(CHROME_START);
    expect(nextChrome(CHROME_START, 'pageTurn', false)).toBe(CHROME_START);
    expect(nextChrome(CHROME_START, 'centreTap', false)).toBe(CHROME_START);
  });

  it('shows on a centre tap with a fresh wait, and hides on the next', () => {
    const shown = nextChrome(hidden, 'centreTap', true);
    expect(shown).toEqual({ hidden: false, epoch: 1 });
    expect(nextChrome(shown, 'centreTap', true)).toEqual({ hidden: true, epoch: 1 });
  });

  it('starts the wait again at a touch on the bar', () => {
    expect(nextChrome(CHROME_START, 'touch', true)).toEqual({ hidden: false, epoch: 1 });
  });

  it('shows the bar with a fresh wait at a page turn that shows it (`turnShows`)', () => {
    expect(nextChrome(hidden, 'pageTurn', true, true)).toEqual({ hidden: false, epoch: 1 });
    expect(nextChrome(CHROME_START, 'pageTurn', true, true)).toEqual({ hidden: false, epoch: 1 });
    // Held: nothing to show or restart.
    expect(nextChrome(CHROME_START, 'pageTurn', false, true)).toBe(CHROME_START);
    // Only a page turn: the wait still hides it.
    expect(nextChrome(CHROME_START, 'timeout', true, true)).toEqual(hidden);
  });
});

describe('turnShows', () => {
  afterEach(() => centreTapArrived());

  it('in the apps, until the first centre tap arrives; never on the web', () => {
    resetCentreTapForTests();
    expect(turnShows()).toBe(true);
    centreTapArrived();
    expect(turnShows()).toBe(false);
    resetCentreTapForTests();
    const prevOS = Platform.OS;
    try {
      Platform.OS = 'web';
      expect(turnShows()).toBe(false);
    } finally {
      Platform.OS = prevOS;
    }
  });
});

describe('settleChrome', () => {
  it('shows a hidden bar once something holds it (a screen reader, the setting off, a menu)', () => {
    expect(settleChrome(hidden, false)).toEqual({ hidden: false, epoch: 1 });
    expect(settleChrome(hidden, true)).toBe(hidden);
    expect(settleChrome(CHROME_START, false)).toBe(CHROME_START);
  });
});

describe('chromeTimerRuns', () => {
  it('runs while the bar shows and may hide', () => {
    expect(chromeTimerRuns(CHROME_START, true)).toBe(true);
    expect(chromeTimerRuns(CHROME_START, false)).toBe(false);
    expect(chromeTimerRuns(hidden, true)).toBe(false);
  });
});

describe('useReaderChrome', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    centreTapArrived();
  });
  afterEach(() => jest.useRealTimers());

  const mount = (hold: ChromeHold) =>
    renderHook((props: ChromeHold) => useReaderChrome(props), { initialProps: hold });

  it('hides after the wait, shows on a centre tap, and hides again after the wait', async () => {
    const { result } = await mount(READING);
    expect(result.current.shown).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS - 1);
    });
    expect(result.current.shown).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(result.current.shown).toBe(false);
    await act(async () => result.current.centreTapped());
    expect(result.current.shown).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS);
    });
    expect(result.current.shown).toBe(false);
  });

  it('hides at the first page turn, before the wait runs out', async () => {
    const { result } = await mount(READING);
    await act(async () => result.current.pageTurned());
    expect(result.current.shown).toBe(false);
  });

  it('in the app, shows the bar at a page turn until a centre tap has arrived', async () => {
    resetCentreTapForTests();
    const { result } = await mount(READING);
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS);
    });
    expect(result.current.shown).toBe(false);
    await act(async () => result.current.pageTurned());
    expect(result.current.shown).toBe(true);
    // Shown for the wait, then away again.
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS);
    });
    expect(result.current.shown).toBe(false);
    await act(async () => result.current.centreTapped());
    await act(async () => result.current.pageTurned());
    expect(result.current.shown).toBe(false);
  });

  it('starts the wait again at a touch on the bar', async () => {
    const { result } = await mount(READING);
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS - 100);
    });
    await act(async () => result.current.touched());
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS - 100);
    });
    expect(result.current.shown).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(result.current.shown).toBe(false);
  });

  it('waits while a menu is open, and starts the wait afresh once it closes', async () => {
    const { result, rerender } = await mount({ ...READING, menuOpen: true });
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS * 3);
    });
    await act(async () => result.current.pageTurned());
    expect(result.current.shown).toBe(true);
    await rerender(READING);
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS - 1);
    });
    expect(result.current.shown).toBe(true);
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(result.current.shown).toBe(false);
  });

  it('shows a hidden bar once a screen reader is turned on, and never hides it then', async () => {
    const { result, rerender } = await mount(READING);
    await act(async () => result.current.pageTurned());
    expect(result.current.shown).toBe(false);
    await rerender({ ...READING, screenReader: true });
    expect(result.current.shown).toBe(true);
    await act(async () => result.current.pageTurned());
    await act(async () => {
      jest.advanceTimersByTime(CHROME_HIDE_MS * 2);
    });
    expect(result.current.shown).toBe(true);
    // Turned off again: the wait starts from then, the bar not hidden at once.
    await rerender(READING);
    expect(result.current.shown).toBe(true);
  });

  it('never hides with auto-hide off, nor while no book shows', async () => {
    for (const hold of [
      { ...READING, autoHide: false },
      { ...READING, reading: false },
    ]) {
      const { result, unmount } = await mount(hold);
      await act(async () => result.current.pageTurned());
      await act(async () => result.current.centreTapped());
      await act(async () => {
        jest.advanceTimersByTime(CHROME_HIDE_MS * 2);
      });
      expect(result.current.shown).toBe(true);
      await unmount();
    }
  });
});
