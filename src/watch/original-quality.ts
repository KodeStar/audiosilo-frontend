import type { ApiClient } from '@/api/client';
import { hexOfWords, sha256, utf8, wordsOf } from '@/lib/sha256';
import { bookFileSpecs } from '@/playback/book-queue';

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
  if (!Number.isSafeInteger(bytes)) return null;
  // The watch budgets 22 MB per audio hour for a rendition of unknown size (RenditionPlan).
  const duration =
    book.files?.length && files.every((f) => f.duration > 0) ? seconds : book.duration;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  if (files.length > 1) {
    if (!isAAC) return null;
    for (const file of files) {
      if (signal?.aborted) return null;
      const url = api.streamUrl(libraryId, file.path, true);
      if (!(await isAAC(url, api.proxyHeadersFor(url) ?? {}))) return null;
    }
  }
  return {
    bytes,
    renditionBytes: (duration * 22_000_000) / 3600,
    digest: hexOfWords(wordsOf(sha256(utf8(manifest)))),
  };
}
