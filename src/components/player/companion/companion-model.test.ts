import type { BookMetaCharacter, BookMetaRecap, Chapter } from '@/api/types';

import {
  activeCompanionTab,
  chapterRows,
  companionTabs,
  isNaturalCrossing,
  newlyMet,
  NATURAL_STEP_S,
  REVEAL_WATCH_START,
  type RevealSample,
  type RevealWatch,
  revealOnCrossing,
  storySoFar,
  textTab,
  watchReveal,
  whoOrder,
} from './companion-model';

const char = (id: string, chapter: number): BookMetaCharacter => ({
  id,
  name: id,
  reveal: { chapter },
});
const cast = [char('Holden', 0), char('Prax', 1), char('Bobbie', 2), char('Avasarala', 5)];
const at = (chapter: number, finished = false) => ({ chapter, finished });
const sample = (position: number, chapter: number, playing = true) => ({
  position,
  chapter,
  playing,
});

describe('companionTabs', () => {
  it('offers Who is who and Story so far only on a metadata server', () => {
    expect(companionTabs(true)).toEqual([
      'who',
      'story',
      'chapters',
      'bookmarks',
      'notes',
      'history',
    ]);
    expect(companionTabs(false)).toEqual(['chapters', 'bookmarks', 'notes', 'history']);
  });

  it('puts Text after Story so far, only where the book has it', () => {
    expect(companionTabs(true, true)).toEqual([
      'who',
      'story',
      'text',
      'chapters',
      'bookmarks',
      'notes',
      'history',
    ]);
    expect(companionTabs(false, true)).toEqual([
      'text',
      'chapters',
      'bookmarks',
      'notes',
      'history',
    ]);
    expect(companionTabs(true, false)).not.toContain('text');
  });

  it('falls back to the first tab when the one asked for is not there', () => {
    expect(activeCompanionTab(companionTabs(false), 'who')).toBe('chapters');
    expect(activeCompanionTab(companionTabs(true), 'notes')).toBe('notes');
    expect(activeCompanionTab(companionTabs(true), null)).toBe('who');
    // Text opens only when asked for: with no community tabs, Chapters still leads.
    expect(activeCompanionTab(companionTabs(false, true), null)).toBe('chapters');
    expect(activeCompanionTab(companionTabs(false, true), 'who')).toBe('chapters');
    expect(activeCompanionTab(companionTabs(false, true), 'text')).toBe('text');
  });

  it('opens on the first tab with something to show, never on Text', () => {
    const tabs = companionTabs(true, true);
    expect(activeCompanionTab(tabs, null, ['who'])).toBe('story');
    expect(activeCompanionTab(tabs, null, ['who', 'story'])).toBe('chapters');
    // The listener's own pick wins, empty or not.
    expect(activeCompanionTab(tabs, 'who', ['who', 'story'])).toBe('who');
  });
});

describe('whoOrder', () => {
  it('puts the latest first appearance first and keeps ties in server order', () => {
    const order = whoOrder([char('a', 1), char('b', 3), char('c', 1), char('d', 2)]);
    expect(order.map((c) => c.id)).toEqual(['b', 'd', 'a', 'c']);
  });
});

describe('newlyMet', () => {
  it('never announces a reveal past the last chapter: no place reaches it', () => {
    const late: BookMetaCharacter[] = [{ id: 'late', name: 'Late', reveal: { chapter: 7 } }];
    expect(newlyMet(late, 5, 6)).toEqual([]);
  });

  it('is who the later place reveals that the earlier did not', () => {
    expect(newlyMet(cast, 1, 2).map((c) => c.id)).toEqual(['Bobbie']);
    expect(newlyMet(cast, 2, 5).map((c) => c.id)).toEqual(['Avasarala']);
  });

  it('counts chapter 0 and 1 as met from the start (the book page rule)', () => {
    expect(newlyMet(cast, 0, 1)).toEqual([]);
  });
});

describe('isNaturalCrossing', () => {
  it('is the book playing on into the next chapter', () => {
    expect(isNaturalCrossing(sample(359, 1), sample(360.5, 2))).toBe(true);
  });

  it('is not a seek, a skip, a jump back or a stall', () => {
    // A skip forward over the boundary.
    expect(isNaturalCrossing(sample(350, 1), sample(350 + NATURAL_STEP_S + 1, 2))).toBe(false);
    // Backwards.
    expect(isNaturalCrossing(sample(400, 2), sample(399, 1))).toBe(false);
    // Paused or loading on either side (a resume lands while loading).
    expect(isNaturalCrossing(sample(359, 1, false), sample(360.5, 2))).toBe(false);
    expect(isNaturalCrossing(sample(359, 1), sample(360.5, 2, false))).toBe(false);
    // Same chapter.
    expect(isNaturalCrossing(sample(100, 1), sample(101, 1))).toBe(false);
  });
});

describe('watchReveal', () => {
  /** Feed samples in order; the crossings seen, as [from, to] chapters. */
  const run = (samples: (RevealSample | null)[]) => {
    let w: RevealWatch = REVEAL_WATCH_START;
    const crossings: [number, number][] = [];
    for (const s of samples) {
      const r = watchReveal(w, s);
      w = r.watch;
      if (r.crossing) crossings.push([r.crossing.from.chapter, r.crossing.to.chapter]);
    }
    return { crossings, watch: w };
  };

  it('takes the first playing sample as where the book is, never a crossing', () => {
    expect(run([sample(360.5, 2)]).crossings).toEqual([]);
  });

  it('crosses past a pause or a buffer between two playing samples', () => {
    const r = run([sample(359, 1), sample(359.5, 1, false), sample(360.5, 2)]);
    expect(r.crossings).toEqual([[1, 2]]);
  });

  it('drops one write a whole file off as a glitch, either way round', () => {
    expect(run([sample(359, 1), sample(719, 3), sample(360.4, 2)]).crossings).toEqual([[1, 2]]);
    expect(run([sample(359, 1), sample(0.4, 1), sample(360.4, 2)]).crossings).toEqual([[1, 2]]);
  });

  it('takes a jump the book plays on from as a seek, never a crossing', () => {
    const r = run([sample(100, 1), sample(1000, 4), sample(1001, 4)]);
    expect(r.crossings).toEqual([]);
    expect(r.watch.reached).toBe(4);
  });

  it('starts over after a sample it cannot place (another book, a load in flight)', () => {
    const r = run([sample(359, 1), null, sample(360.5, 2)]);
    expect(r.crossings).toEqual([]);
    expect(r.watch.reached).toBe(2);
  });
});

describe('revealOnCrossing', () => {
  it('announces the characters of the chapter the book plays into', () => {
    const met = revealOnCrossing(cast, sample(719, 4), sample(720.4, 5), 4, false);
    expect(met.map((c) => c.id)).toEqual(['Avasarala']);
  });

  it('says nothing on a seek that skips several chapters', () => {
    expect(revealOnCrossing(cast, sample(100, 1), sample(2000, 5), 1, false)).toEqual([]);
  });

  it('never announces someone already met earlier in the session', () => {
    // The listener reached chapter 5, went back to 4 and plays into 5 again.
    expect(revealOnCrossing(cast, sample(719, 4), sample(720.4, 5), 5, false)).toEqual([]);
  });

  it('says nothing in a finished book', () => {
    expect(revealOnCrossing(cast, sample(719, 4), sample(720.4, 5), 4, true)).toEqual([]);
  });
});

describe('storySoFar', () => {
  const recaps: BookMetaRecap[] = [
    { through: { chapter: 13 }, scope: 'book', text: 'c' },
    { through: { chapter: 0 }, scope: 'series', text: 'a' },
    { through: { chapter: 6 }, scope: 'book', text: 'b' },
  ];

  it('stops at the last recap the listener is past, in order, and counts the rest', () => {
    const s = storySoFar(recaps, at(11));
    expect(s.parts.map((r) => r.text)).toEqual(['a', 'b']);
    expect(s.upTo).toBe(6);
    expect(s.hidden.map((r) => r.text)).toEqual(['c']);
  });

  it('has no chapter to name with only the before-the-book recap', () => {
    const s = storySoFar(recaps, at(2));
    expect(s.parts.map((r) => r.text)).toEqual(['a']);
    expect(s.upTo).toBeNull();
  });

  it('shows everything once the book is finished', () => {
    expect(storySoFar(recaps, at(0, true)).hidden).toEqual([]);
  });
});

describe('chapterRows', () => {
  // Chapters starting at 0, 600, 1200 and 3600, each running to the next; the last 1200 s.
  const chapter = (index: number, book_offset: number, length: number): Chapter => ({
    index,
    title: `Chapter ${index + 1}`,
    file_index: 0,
    file_path: 'b.m4b',
    start: book_offset,
    end: book_offset + length,
    book_offset,
  });
  const chapters = [0, 600, 1200, 3600].map((offset, i, all) =>
    chapter(i, offset, (all[i + 1] ?? 4800) - offset),
  );

  it('ticks the chapters behind, times the current one and the ones ahead at speed', () => {
    const rows = chapterRows(chapters, 900, 1, 1.5);
    expect(rows[0]).toEqual({ state: 'past' });
    expect(rows[1]).toEqual({ state: 'current', left: 200 }); // 300 s at 1.5x
    expect(rows[2]).toEqual({ state: 'ahead', until: 200 });
    expect(rows[3]).toEqual({ state: 'ahead', until: 1800 }); // 2700 s at 1.5x
  });

  it('times the last chapter to its end', () => {
    expect(chapterRows(chapters, 4200, 3, 1)[3]).toEqual({ state: 'current', left: 600 });
  });

  it("times the current chapter to its own end, as the sleep sheet does, not the next one's start", () => {
    // A 5-minute chapter followed by a gap before the next starts.
    const gap = [chapter(0, 0, 300), chapter(1, 600, 300)];
    expect(chapterRows(gap, 100, 0, 1)[0]).toEqual({ state: 'current', left: 200 });
  });
});

describe('textTab', () => {
  it('shows for a listener only once a map with a sentence is in', () => {
    expect(textTab({ map: true, mayMake: false })).toBe(true);
    // On its way (no tab that vanishes a moment later), none, or a stale one: no tab.
    expect(textTab({ map: false, mayMake: false })).toBe(false);
  });

  it('stays for everyone when the map failed to load, saying so', () => {
    expect(textTab({ map: false, failed: true, mayMake: false })).toBe(true);
  });

  it('shows for an admin who may make one without a map, offering Make', () => {
    expect(textTab({ map: false, mayMake: true })).toBe(true);
    expect(textTab({ map: true, mayMake: true })).toBe(true);
  });

  it("hides an admin's tab while the map waits for the connection, nothing to say (fe#192)", () => {
    expect(textTab({ map: false, offline: true, mayMake: true })).toBe(false);
    expect(textTab({ map: true, offline: true, mayMake: true })).toBe(true);
    expect(textTab({ map: false, failed: true, offline: true, mayMake: true })).toBe(true);
  });
});
