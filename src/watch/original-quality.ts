import type { ApiClient } from '@/api/client';
import { mapLimit } from '@/lib/map-limit';
import { toHex } from '@/lib/random';
import { sha256, utf8 } from '@/lib/sha256';
import { bookFileSpecs } from '@/playback/book-queue';

import { WATCH_RENDITION_BYTES_PER_SECOND } from './watch-model';

/** How many parts of a book the phone checks at once. */
const CHECKS_AT_ONCE = 4;
/** How long one part's header read may take before the part counts as not AAC (the native
 * check gives up at 10 s, `OriginalAudio.TIMEOUT`; this is the backstop past the bridge). */
export const PART_CHECK_MS = 12_000;
/** How long the whole lookup (the item, then every part) may take before the original is not
 * offered and the watch copy goes. */
export const BOOK_CHECK_MS = 30_000;

type AudioCheck = (url: string, headers: Record<string, string>) => Promise<boolean>;
type Api = Pick<ApiClient, 'item' | 'streamUrl' | 'proxyHeadersFor'>;
export type OriginalOffer = { bytes: number; renditionBytes: number; digest: string };

/** `promise`'s value, else `fallback` once `ms` pass or `signal` aborts first. */
function settleBy<T>(promise: Promise<T>, ms: number, fallback: T, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      onAbort = () => resolve(fallback);
      if (signal.aborted) onAbort();
      signal.addEventListener('abort', onAbort);
      timer = setTimeout(onAbort, ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

/** The digest binds the choice to the paths and sizes checked on the phone. Even a book with
 * hundreds of parts takes one small watch message. RenditionPlan reads the same play order.
 * Null (the watch copy) when the book does not qualify, `signal` aborts, a part's check takes
 * longer than `PART_CHECK_MS` or the whole lookup longer than `BOOK_CHECK_MS`. */
export async function originalQuality(
  api: Api,
  libraryId: number,
  path: string,
  isAAC?: AudioCheck,
  signal?: AbortSignal,
): Promise<OriginalOffer | null> {
  const lookup = new AbortController();
  const stop = () => lookup.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop);
  try {
    // A failed item read rejects, as before; a check that runs out of time is no offer.
    return await settleBy(
      offer(api, libraryId, path, isAAC, lookup.signal),
      BOOK_CHECK_MS,
      null,
      lookup.signal,
    );
  } finally {
    signal?.removeEventListener('abort', stop);
    // Parts not yet checked are skipped.
    stop();
  }
}

async function offer(
  api: Api,
  libraryId: number,
  path: string,
  isAAC: AudioCheck | undefined,
  signal: AbortSignal,
): Promise<OriginalOffer | null> {
  const book = await api.item(libraryId, path, signal);
  if (book.codec?.toLowerCase() !== 'aac' || book.episode || book.rel_path !== path) return null;
  const files = bookFileSpecs(book);
  const single = !book.is_folder && files.length === 1 && files[0].path === path;
  if (!single && !book.files?.length) return null;
  let bytes = 0;
  let seconds = 0;
  let manifest = '';
  for (const file of files) {
    // A chaptered single file can have no files list. Its item carries the stored byte count.
    const size = single && file.size === 0 ? book.size : file.size;
    if (!/\.(m4b|m4a|mp4)$/i.test(file.path) || !Number.isSafeInteger(size) || size <= 0)
      return null;
    bytes += size;
    seconds += file.duration;
    manifest += `${file.path}\0${size}\0`;
  }
  const duration =
    book.files?.length && files.every((f) => f.duration > 0) ? seconds : book.duration;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  if (files.length > 1) {
    if (!isAAC) return null;
    // A few parts at a time: each check reads a file's header over the network. Once one part
    // is not AAC (or the lookup was dropped), the parts left are skipped without a check.
    let aac = true;
    await mapLimit(files, CHECKS_AT_ONCE, async (file) => {
      if (!aac || signal.aborted) return;
      const url = api.streamUrl(libraryId, file.path, true);
      const check = isAAC(url, api.proxyHeadersFor(url) ?? {}).catch(() => false);
      if (!(await settleBy(check, PART_CHECK_MS, false, signal))) aac = false;
    });
    if (!aac || signal.aborted) return null;
  }
  return {
    bytes,
    renditionBytes: duration * WATCH_RENDITION_BYTES_PER_SECOND,
    digest: toHex(sha256(utf8(manifest))),
  };
}
