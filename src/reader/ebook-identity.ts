import { toHex } from '@/lib/random';
import { sha256 } from '@/lib/sha256';

/** The EPUB selected for this reader session, independent of its download record. */
export type OpenedEbook = {
  source: 'download' | 'server';
  size: number;
  sha256: string;
};

/** Hash the bytes handed to the web reader: by the browser, off the main thread, where it
 * may (`crypto.subtle`: a secure context), else in JS (a server on plain HTTP). */
export async function ebookSha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await globalThis.crypto?.subtle?.digest('SHA-256', bytes).catch(() => null);
  return toHex(digest ? new Uint8Array(digest) : sha256(new Uint8Array(bytes)));
}
