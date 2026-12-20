import { webcrypto } from 'node:crypto';

import { ebookSha256 } from './ebook-identity';

const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const bytes = (...values: number[]) => new Uint8Array(values).buffer;

describe('ebookSha256', () => {
  const was = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const setCrypto = (value: unknown) =>
    Object.defineProperty(globalThis, 'crypto', { value, configurable: true });
  afterEach(() => {
    if (was) Object.defineProperty(globalThis, 'crypto', was);
    else delete (globalThis as { crypto?: unknown }).crypto;
  });

  it('identifies the actual EPUB bytes by their SHA-256, including equal-size editions', async () => {
    // Plain HTTP: no `crypto.subtle`.
    setCrypto({});
    expect(await ebookSha256(bytes(97, 98, 99))).toBe(ABC);
    expect(await ebookSha256(bytes(97, 98, 100))).not.toBe(ABC);
  });

  it("hashes with the browser's own digest where it has one", async () => {
    const digest = jest.fn((name: string, data: ArrayBuffer) =>
      webcrypto.subtle.digest(name, new Uint8Array(data)),
    );
    setCrypto({ subtle: { digest } });
    expect(await ebookSha256(bytes(97, 98, 99))).toBe(ABC);
    expect(digest).toHaveBeenCalledWith('SHA-256', expect.anything());
  });

  it('hashes in JS when the browser’s digest fails', async () => {
    setCrypto({ subtle: { digest: () => Promise.reject(new Error('too large')) } });
    expect(await ebookSha256(bytes(97, 98, 99))).toBe(ABC);
  });
});
