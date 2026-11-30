import type { ApiClient } from '@/api/client';
import { mapLimit } from '@/lib/map-limit';
import { toHex } from '@/lib/random';
import { sha256, utf8 } from '@/lib/sha256';
import { bookFileSpecs } from '@/playback/book-queue';

import { WATCH_RENDITION_BYTES_PER_SECOND } from './watch-model';

/** How many parts of a book the phone checks at once. */
const CHECKS_AT_ONCE = 4;

type AudioCheck = (url: string, headers: Record<string, string>) => Promise<boolean>;

/** The digest binds the choice to the paths and sizes checked on the phone. Even a book with
 * hundreds of parts takes one small watch message. RenditionPlan reads the same play order. */
export async function originalQuality(
  api: Pick<ApiClient, 'item' | 'streamUrl' | 'proxyHeadersFor'>,
  libraryId: number,
  path: string,
  isAAC?: AudioCheck,
  signal?: AbortSignal,
) {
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
      if (!aac || signal?.aborted) return;
      const url = api.streamUrl(libraryId, file.path, true);
      if (!(await isAAC(url, api.proxyHeadersFor(url) ?? {}))) aac = false;
    });
    if (!aac || signal?.aborted) return null;
  }
  return {
    bytes,
    renditionBytes: duration * WATCH_RENDITION_BYTES_PER_SECOND,
    digest: toHex(sha256(utf8(manifest))),
  };
}
