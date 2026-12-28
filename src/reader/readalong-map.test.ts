import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { locate } from '@/playback/book-queue';

import {
  cfiAt,
  checkReadalongSpan,
  hasSpans,
  mapOnAudio,
  MAX_READALONG_CFI_BYTES,
  parseReadalongMap,
  readerMapOf,
  START_SLACK_S,
  timeAtCfi,
} from './readalong-map';
import type { BookAudio } from './book-audio';

// The player's check of a read-along map (Bridge Phase 3c): the server checks only its head,
// so every span is checked here, field by field.

const head = {
  format: 'audiosilo-readalong/v1',
  ebook: { file: 'Book.epub', sha256: 'f'.repeat(64) },
  audio: { duration: 84702.74, files: [{ path: 'Book.m4b', duration: 84702.737 }] },
  granularity: 'sentence',
  generator: { name: 'audiosilo-bridge', version: '0.5.0', aligner: 'whisper-words/1' },
  generated_at: '2026-11-02T10:11:12Z',
  coverage: { text: 0.996, audio: 0.987 },
};
const span = (start: number, end: number, cfi = 'epubcfi(/6/4[ch01]!/4/2,/1:0,/1:118)') => ({
  cfi,
  start,
  end,
});

describe('checkReadalongSpan', () => {
  it('takes a CFI of at most 1024 bytes and finite times with 0 <= start <= end', () => {
    expect(checkReadalongSpan(span(31.2, 37.85))).toEqual(span(31.2, 37.85));
    expect(checkReadalongSpan({ ...span(0, 0), extra: 1 })).toEqual(span(0, 0));
    const longest = `epubcfi(${'a'.repeat(MAX_READALONG_CFI_BYTES - 9)})`;
    expect(checkReadalongSpan(span(1, 2, longest))).not.toBeNull();
    // Counted in UTF-8 bytes: a two-byte character tips it over.
    const over = `epubcfi(${'a'.repeat(MAX_READALONG_CFI_BYTES - 10)}é)`;
    expect(checkReadalongSpan(span(1, 2, over))).toBeNull();
  });

  it.each([
    ['not an object', 'epubcfi(/6/4)'],
    ['a start after its end', span(2, 1)],
    ['a negative start', span(-0.1, 1)],
    ['a NaN time', span(Number.NaN, 1)],
    ['an infinite end', span(0, Infinity)],
    ['a string time', { cfi: 'epubcfi(/6/4)', start: '1', end: 2 }],
    ['no epubcfi(', span(1, 2, '/6/4!/4/2')],
    ['an unclosed CFI', span(1, 2, 'epubcfi(/6/4')],
    ['no CFI', { start: 1, end: 2 }],
  ])('refuses %s', (_, v) => {
    expect(checkReadalongSpan(v)).toBeNull();
  });
});

describe('parseReadalongMap', () => {
  it('keeps the head and the good spans, drops the bad ones and the gaps, and counts them', () => {
    const map = parseReadalongMap({
      ...head,
      sections: [
        {
          href: 'Text/ch01.xhtml',
          spans: [span(1, 2), span(5, 3), 'junk'],
          gaps: [{ cfi: 'epubcfi(/6/4!/4/40)', chars: 212 }],
        },
        { href: 42, spans: [span(7, 8)] },
        { href: 'Text/ch02.xhtml' },
        { href: 'Text/ch03.xhtml', spans: [] },
      ],
      audio_gaps: [{ start: 0, end: 21.4 }],
    });
    expect(map).toEqual({
      ...head,
      generator: { name: 'audiosilo-bridge', version: '0.5.0' },
      sections: [
        { href: 'Text/ch01.xhtml', spans: [span(1, 2)] },
        { href: 'Text/ch03.xhtml', spans: [] },
      ],
      dropped: 3,
    });
    expect(hasSpans(map!)).toBe(true);
    expect(readerMapOf(map!)).toEqual({
      sections: [
        { href: 'Text/ch01.xhtml', spans: [span(1, 2)] },
        { href: 'Text/ch03.xhtml', spans: [] },
      ],
    });
  });

  it('is no map without the exact format or a sections array', () => {
    expect(parseReadalongMap(null)).toBeNull();
    expect(parseReadalongMap('{}')).toBeNull();
    expect(
      parseReadalongMap({ ...head, format: 'audiosilo-readalong/v2', sections: [] }),
    ).toBeNull();
    expect(parseReadalongMap({ ...head, sections: {} })).toBeNull();
  });

  it('reads a head with missing or odd fields as empty, never failing the map', () => {
    const map = parseReadalongMap({
      format: 'audiosilo-readalong/v1',
      coverage: { text: 7, audio: 'x' },
      audio: { duration: -1, files: [{ path: 'a', duration: 1 }, { path: 2 }] },
      sections: [],
    });
    expect(map).toMatchObject({
      ebook: { file: '', sha256: '' },
      audio: { duration: 0, files: [{ path: 'a', duration: 1 }] },
      coverage: { text: 1, audio: 0 },
      generated_at: '',
      dropped: 0,
    });
    expect(hasSpans(map!)).toBe(false);
  });
});

describe('mapOnAudio (fe#725)', () => {
  type Lengths = [name: string, duration: number][];
  /** `1.mp3`, `2.mp3` and on, of these lengths. */
  const files = (...durations: number[]): Lengths => durations.map((d, i) => [`${i + 1}.mp3`, d]);
  const hundred = (duration: number) => files(...Array<number>(100).fill(duration));
  /** A map of `lengths` with one sentence 5 s into each file, or the given ones. */
  const mapOf = (lengths: Lengths, spans?: ReturnType<typeof span>[]) => {
    let from = 0;
    const made = lengths.map(([, duration]) => {
      const s = span(from + 5, from + 7);
      from += duration;
      return s;
    });
    return {
      audio: { duration: from, files: lengths.map(([path, duration]) => ({ path, duration })) },
      sections: [{ href: 'a.xhtml', spans: spans ?? made }],
    };
  };
  const audioOf = (lengths: Lengths): BookAudio => {
    let from = 0;
    const laid = lengths.map(([path, duration]) => {
      const file = { path, start: from, duration };
      from += duration;
      return file;
    });
    return { files: laid, key: JSON.stringify(laid) };
  };
  const times = (map: { sections: { spans: { start: number; end: number }[] }[] }) =>
    map.sections.flatMap((s) => s.spans.map(({ start, end }) => [start, end]));

  it('moves each sentence with its file: 100 files, each 0.044 s shorter', () => {
    const placed = times(mapOnAudio(mapOf(hundred(600)), audioOf(hundred(599.956))));
    placed.forEach(([start, end], i) => {
      expect(start).toBeCloseTo(i * 599.956 + 5, 2);
      expect(end - start).toBeCloseTo(2, 2);
    });
    // 4.4 s of drift by the last file.
    expect(placed[99][0]).toBeCloseTo(99 * 600 + 5 - 4.356, 2);
  });

  it('moves what follows a longer file later', () => {
    const placed = mapOnAudio(mapOf(files(10, 10, 10)), audioOf(files(10, 11.5, 10)));
    expect(times(placed)).toEqual([
      [5, 7],
      [15, 17],
      [26.5, 28.5],
    ]);
  });

  it('goes by path, not by place, for files in another order', () => {
    const one: Lengths[number] = ['1.mp3', 10];
    const two: Lengths[number] = ['CD/2.mp3', 20];
    const three: Lengths[number] = ['3.mp3', 30.004];
    // The first sentence of 3.mp3 is rounded to just short of the file's start.
    const map = mapOf([one, two, three], [span(1, 2), span(12, 13), span(29.99, 33)]);
    expect(times(mapOnAudio(map, audioOf([three, one, two])))).toEqual([
      [31.004, 32.004],
      [42.004, 43.004],
      [0, 3],
    ]);
  });

  it('never lets a sentence leave its file', () => {
    const map = mapOf(files(10, 10), [span(9.6, 9.9), span(12, 25)]);
    expect(times(mapOnAudio(map, audioOf(files(9.5, 10))))).toEqual([
      [9.5, 9.5],
      [11.5, 19.5],
    ]);
  });

  // A book cut mid-sentence: it stays lit, and turns the page, on into the file played next.
  it('ends a sentence read on into the next file there, unless another plays in between', () => {
    const map = mapOf(files(10, 10, 10), [span(8, 14)]);
    const [one, two, three] = files(9.5, 10, 10);
    expect(times(mapOnAudio(map, audioOf([one, two, three])))).toEqual([[8, 13.5]]);
    expect(times(mapOnAudio(map, audioOf([one, three, two])))).toEqual([[8, 9.5]]);
    expect(times(mapOnAudio(map, audioOf([two, three, one])))).toEqual([[28, 29.5]]);
  });

  // Rounded down, it was played from the end of the file before, and named by its chapter.
  it("puts a file's first sentence in that file, whatever its start's decimals", () => {
    const lengths = hundred(599.955918);
    const audio = audioOf(lengths);
    const first = lengths.map((_, i) => span(i * 600, i * 600 + 2));
    const placed = times(mapOnAudio(mapOf(hundred(600), first), audio));
    const starts = audio.files.map((f) => f.start);
    expect(placed.map(([start]) => locate(starts, start).index)).toEqual(lengths.map((_, i) => i));
  });

  // A map's times are rounded to 0.01 s: on the very files it was made with, about half of the
  // first sentences come out a few milliseconds before their file (fe#732).
  it("puts a file's first sentence in that file when no file moved, and leaves the rest", () => {
    const lengths = files(100.004, 100.004, 100.004);
    const spans = [span(99, 100), span(100, 102), span(102, 103), span(200.01, 201)];
    const map = mapOf(lengths, spans);
    const placed = mapOnAudio(map, audioOf(lengths));
    expect(times(placed)).toEqual([
      [99, 100],
      [100.004, 102],
      [102, 103],
      [200.01, 201],
    ]);
    expect(placed.sections[0].spans[0]).toBe(spans[0]);
    expect(mapOnAudio(map, audioOf(lengths))).toBe(placed);
    const alone = mapOf(lengths, [spans[0], spans[2]]);
    expect(mapOnAudio(alone, audioOf(lengths))).toBe(alone);
  });

  it('places every sentence whatever order the map lists them in', () => {
    const map = mapOf(files(10, 10, 10), [span(25, 26), span(5, 6), span(15, 16)]);
    expect(times(mapOnAudio(map, audioOf(files(9, 9, 9))))).toEqual([
      [23, 24],
      [5, 6],
      [14, 15],
    ]);
  });

  it('moves by the start of a file whose own length is unknown', () => {
    expect(times(mapOnAudio(mapOf(files(10, 10)), audioOf(files(9, 0))))).toEqual([
      [5, 7],
      [14, 16],
    ]);
  });

  it.each<[string, Lengths, BookAudio | null]>([
    ['has no file lengths', [], audioOf(files(9, 9))],
    ['is of a book whose files are not known', files(10, 10), null],
    ['names fewer files than the book', [['2.mp3', 10]], audioOf(files(9, 9))],
    ['names another file', [...files(10), ['x.mp3', 10]], audioOf(files(9, 9))],
    ['names a file twice', [...files(10), ...files(10)], audioOf(files(9, 9))],
    ['has a file of no length', files(0, 10), audioOf(files(9, 9))],
    ['has the lengths of the book', hundred(600), audioOf(hundred(600.0002))],
  ])('leaves a map alone that %s', (_what, lengths, audio) => {
    const map = mapOf(lengths, [span(12, 13)]);
    expect(mapOnAudio(map, audio)).toBe(map);
  });

  it('answers the same object for the same audio, and places it again on other lengths', () => {
    const map = mapOf(files(10, 10));
    const placed = mapOnAudio(map, audioOf(files(9, 9)));
    expect(mapOnAudio(map, audioOf(files(9, 9)))).toBe(placed);
    expect(times(mapOnAudio(map, audioOf(files(8, 9))))[1]).toEqual([13, 15]);
    expect(mapOnAudio(map, audioOf(files(10, 10)))).toBe(map);
  });
});

describe('cfiAt', () => {
  const map = {
    sections: [
      { href: 'a.xhtml', spans: [{ cfi: 'epubcfi(/6/2!/4/2)', start: 5, end: 9 }] },
      {
        href: 'b.xhtml',
        spans: [
          { cfi: 'epubcfi(/6/4!/4/2)', start: 20, end: 25 },
          { cfi: 'epubcfi(/6/4!/4/4)', start: 12, end: 19 },
        ],
      },
    ],
  };
  it('names the latest sentence starting at or before the time, in time order', () => {
    expect(cfiAt(map, 13)).toBe('epubcfi(/6/4!/4/4)');
    expect(cfiAt(map, 20)).toBe('epubcfi(/6/4!/4/2)');
    expect(cfiAt(map, 9.5)).toBe('epubcfi(/6/2!/4/2)');
    // A player at a sentence's start can say a millisecond less.
    expect(cfiAt(map, 11.999)).toBe('epubcfi(/6/4!/4/4)');
  });
  it('starts a sentence as early as the reader document lights it', () => {
    const reader = readFileSync(join(__dirname, '../../reader/src/readalong.js'), 'utf8');
    expect(reader).toContain(`export const START_SLACK = ${START_SLACK_S};`);
  });
  it('names nothing before the first sentence', () => {
    expect(cfiAt(map, 1)).toBeUndefined();
  });
});

describe('timeAtCfi', () => {
  // Out of time order on purpose: the order that counts is the CFIs'.
  const map = {
    sections: [
      {
        href: 'a.xhtml',
        spans: [{ cfi: 'epubcfi(/6/4[ch01]!/4/2,/1:0,/1:118)', start: 5, end: 9 }],
      },
      {
        href: 'b.xhtml',
        spans: [
          { cfi: 'epubcfi(/6/42[c21]!/4/2[d]/26,/1:600,/1:700)', start: 40, end: 44 },
          { cfi: 'epubcfi(/6/42!/4/2/2,/1:0,/1:30)', start: 30, end: 33 },
          { cfi: 'epubcfi(/6/42!/4/2/26,/1:701,/1:800)', start: 44, end: 50 },
        ],
      },
    ],
  };

  it("is the start of the last sentence at or before the place (B1's KOReader form)", () => {
    expect(timeAtCfi(map, 'epubcfi(/6/42!/4/2/26/1:650)')).toBe(40);
    expect(timeAtCfi(map, 'epubcfi(/6/42!/4/2/26/1:600)')).toBe(40);
    expect(timeAtCfi(map, 'epubcfi(/6/42!/4/2/26/1:599)')).toBe(30);
    expect(timeAtCfi(map, 'epubcfi(/6/42!/4/2/26/1:9000)')).toBe(44);
  });

  it("reads the reader's own range CFIs and id assertions", () => {
    expect(timeAtCfi(map, 'epubcfi(/6/4[ch01]!/4/2,/1:0,/1:118)')).toBe(5);
    expect(timeAtCfi(map, 'epubcfi(/6/42[c21]!/4/2[d]/26,/1:720,/1:740)')).toBe(44);
  });

  it('crosses spine items: a place past every sentence of its own is at an earlier one', () => {
    expect(timeAtCfi(map, 'epubcfi(/6/8!/4/2/9/1:0)')).toBe(5);
    expect(timeAtCfi(map, 'epubcfi(/6/60!/4/2)')).toBe(44);
  });

  it("puts a spine item's start at its first sentence, not the one before it", () => {
    expect(timeAtCfi(map, 'epubcfi(/6/42!/4/2)')).toBe(30);
    expect(timeAtCfi(map, 'epubcfi(/6/42!)')).toBe(30);
  });

  it('is undefined before the first sentence, for no place, and for no sentences', () => {
    expect(timeAtCfi(map, 'epubcfi(/6/2!/4/2/1:0)')).toBeUndefined();
    expect(timeAtCfi(map, 'epubcfi(/6/4!/4/1:0)')).toBeUndefined();
    expect(timeAtCfi(map, 'not a cfi')).toBeUndefined();
    expect(timeAtCfi({ sections: [] }, 'epubcfi(/6/42!/4/2/26/1:650)')).toBeUndefined();
  });

  it('skips a sentence whose CFI names no place', () => {
    const odd = {
      sections: [
        {
          href: 'a.xhtml',
          spans: [
            { cfi: 'epubcfi(/6/4!/4/2/1:0)', start: 1, end: 2 },
            { cfi: 'epubcfi(/6/4!/4/x)', start: 3, end: 4 },
          ],
        },
      ],
    };
    expect(timeAtCfi(odd, 'epubcfi(/6/4!/4/9)')).toBe(1);
  });

  it("places a foliate CFI in the Bridge's Alice map (reader/test/fixtures)", () => {
    const alice = parseReadalongMap(require('../../reader/test/fixtures/alice.readalong.json'))!;
    // Chapter 2, in the paragraph of the sentences at 661.12 and 672.74.
    expect(timeAtCfi(alice, 'epubcfi(/6/8!/4/2[pgepubid00004]/4/1:100)')).toBe(661.12);
    expect(timeAtCfi(alice, 'epubcfi(/6/8!/4/2/4/1:200)')).toBe(672.74);
    // Chapter 2's start: its title, not chapter 1's last sentence.
    expect(timeAtCfi(alice, 'epubcfi(/6/8!/4/2)')).toBe(656.48);
    // Every sentence's own CFI is at its own start (the map is in reading order).
    for (const section of alice.sections) {
      for (const span of section.spans) expect(timeAtCfi(alice, span.cfi)).toBe(span.start);
    }
  });
});
