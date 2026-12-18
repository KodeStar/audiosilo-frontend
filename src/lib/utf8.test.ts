import { truncateUtf8, utf8Length } from './utf8';

describe('utf8Length', () => {
  it('counts UTF-8 bytes, stopping past the limit', () => {
    expect(utf8Length('aé日\u{1F3A7}')).toBe(1 + 2 + 3 + 4);
    expect(utf8Length('日日日', 4)).toBeGreaterThan(4);
    expect(utf8Length('xxxxxx', 4)).toBeGreaterThan(4);
  });
});

describe('truncateUtf8', () => {
  it('cuts at a character boundary within the bound', () => {
    expect(truncateUtf8('abc', 3)).toBe('abc');
    expect(truncateUtf8('日日日', 7)).toBe('日日');
    expect(truncateUtf8(`ab\u{1F3A7}`, 5)).toBe('ab');
    expect(truncateUtf8(`ab\u{1F3A7}c`, 6)).toBe(`ab\u{1F3A7}`);
  });
});
