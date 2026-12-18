import { bytesToBase64 } from './base64';

describe('bytesToBase64', () => {
  it('encodes bytes, every value and past one chunk', () => {
    expect(bytesToBase64(new Uint8Array([]))).toBe('');
    expect(bytesToBase64(new Uint8Array([0xff, 0xd8, 0xff, 0x00]))).toBe('/9j/AA==');
    const big = new Uint8Array(70_000).map((_, i) => i % 256);
    expect(bytesToBase64(big)).toBe(Buffer.from(big).toString('base64'));
  });
});
