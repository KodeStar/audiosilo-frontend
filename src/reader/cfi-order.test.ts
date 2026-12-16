import { cfiPoint, compareCfi, pointWithin } from './cfi-order';

// The order of two CFIs without the book (v2.8.0 B3b): the spine step, then the steps inside
// the spine item, then the character offset; a range is its start; assertions and side bias
// are read past.

describe('cfiPoint', () => {
  it('reads the spine step, the path inside and the offset', () => {
    expect(cfiPoint('epubcfi(/6/42!/4/2/26/1:650)')).toEqual({
      spine: [6, 42],
      path: [4, 2, 26, 1],
      offset: 650,
    });
  });

  it('reads the start of a spine item (KOReader at a chapter start) with no offset', () => {
    expect(cfiPoint('epubcfi(/6/42!/4/2)')).toEqual({ spine: [6, 42], path: [4, 2] });
    expect(cfiPoint('epubcfi(/6/42!)')).toEqual({ spine: [6, 42], path: [] });
  });

  it('collapses a range to its parent and start', () => {
    expect(cfiPoint('epubcfi(/6/4[ch01]!/4/2,/1:0,/1:118)')).toEqual({
      spine: [6, 4],
      path: [4, 2, 1],
      offset: 0,
    });
    expect(cfiPoint('epubcfi(/6/6!/4/2[pgepubid00003]/2,/3:0,/3:10)')).toEqual({
      spine: [6, 6],
      path: [4, 2, 2, 3],
      offset: 0,
    });
  });

  it('reads past id assertions, escapes inside them and a side bias', () => {
    expect(cfiPoint('epubcfi(/6/6[x]!/4[b]/2[pgepubid00003]/22/1:561[Do^]bats;s=a])')).toEqual({
      spine: [6, 6],
      path: [4, 2, 22, 1],
      offset: 561,
    });
    // A comma or a bang inside an assertion is no range and no indirection.
    expect(cfiPoint('epubcfi(/6/6[a,b!c]!/4/2[d^,e]/1:3)')).toEqual({
      spine: [6, 6],
      path: [4, 2, 1],
      offset: 3,
    });
  });

  it('is null for anything that is no place the reader writes', () => {
    for (const bad of [
      '',
      'garbage',
      '/6/42!/4/2',
      'epubcfi(/6/42!/4/2',
      'epubcfi(/6/42/4/2)',
      'epubcfi(/6/42!/4!/2)',
      'epubcfi(/6/42!/4/2/26/1:5:6)',
      'epubcfi(/6/42!/4/2[unterminated)',
      'epubcfi(/6/42!/4/x)',
      'epubcfi(/6/42!/4/2,/1:0)',
      'epubcfi(!/4/2)',
      'epubcfi(/6/42!/4/2/1~3.5)',
    ]) {
      expect(cfiPoint(bad)).toBeNull();
    }
  });
});

describe('compareCfi', () => {
  const sign = (a: string, b: string) => Math.sign(compareCfi(cfiPoint(a)!, cfiPoint(b)!));

  it('orders by the spine step first, by number', () => {
    expect(sign('epubcfi(/6/8!/4/2/2/1:0)', 'epubcfi(/6/42!/4/2)')).toBe(-1);
    expect(sign('epubcfi(/6/42!/4/2)', 'epubcfi(/6/8!/4/99/1:9999)')).toBe(1);
  });

  it('then by the path inside, by number, an element before its content', () => {
    expect(sign('epubcfi(/6/42!/4/2/9/1:0)', 'epubcfi(/6/42!/4/2/26/1:0)')).toBe(-1);
    expect(sign('epubcfi(/6/42!/4/2)', 'epubcfi(/6/42!/4/2/26/1:0)')).toBe(-1);
    expect(sign('epubcfi(/6/42!)', 'epubcfi(/6/42!/4/2)')).toBe(-1);
  });

  it('then by the character offset, by number', () => {
    expect(sign('epubcfi(/6/42!/4/2/26/1:98)', 'epubcfi(/6/42!/4/2/26/1:650)')).toBe(-1);
    expect(sign('epubcfi(/6/42!/4/2/26/1:650)', 'epubcfi(/6/42!/4/2/26/1:650)')).toBe(0);
  });

  it('reads a text step with no offset as its first character', () => {
    expect(cfiPoint('epubcfi(/6/42!/4/2/26/3)')?.offset).toBe(0);
    expect(sign('epubcfi(/6/42!/4/2/26/3)', 'epubcfi(/6/42!/4/2/26/3:0)')).toBe(0);
    expect(sign('epubcfi(/6/42!/4/2/26/3)', 'epubcfi(/6/42!/4/2/26/2/1:5)')).toBe(1);
  });

  it('reads a range as its start and ignores assertions', () => {
    // KOReader's place (B1) against a map's range sentence in the same paragraph.
    expect(
      sign('epubcfi(/6/42[c21]!/4/2[d]/26,/1:600,/1:700)', 'epubcfi(/6/42!/4/2/26/1:650)'),
    ).toBe(-1);
    expect(sign('epubcfi(/6/42!/4/2/26,/1:650,/1:700)', 'epubcfi(/6/42!/4/2/26/1:650)')).toBe(0);
    expect(sign('epubcfi(/6/42!/4/2/26,/1:651,/1:700)', 'epubcfi(/6/42!/4/2/26/1:650)')).toBe(1);
  });
});

describe('pointWithin', () => {
  it('is true for content inside an element point, false otherwise', () => {
    const at = (c: string) => cfiPoint(c)!;
    expect(pointWithin(at('epubcfi(/6/42!/4/2)'), at('epubcfi(/6/42!/4/2/2/1:0)'))).toBe(true);
    expect(pointWithin(at('epubcfi(/6/42!/4/2)'), at('epubcfi(/6/42!/4/2)'))).toBe(false);
    expect(pointWithin(at('epubcfi(/6/42!/4/2)'), at('epubcfi(/6/44!/4/2/2/1:0)'))).toBe(false);
    expect(pointWithin(at('epubcfi(/6/42!/4/4)'), at('epubcfi(/6/42!/4/2/2/1:0)'))).toBe(false);
    expect(pointWithin(at('epubcfi(/6/42!/4/2/1:0)'), at('epubcfi(/6/42!/4/2/1:5)'))).toBe(false);
  });
});
