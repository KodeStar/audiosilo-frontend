import type { ApiClient } from '@/api/client';
import type { Book, ReadalongMap } from '@/api/types';
import { utf8Length } from '@/lib/utf8';
import { type CheckedReadalongMap, hasSpans, parseReadalongMap } from '@/reader/readalong-map';

import { engine } from './engine';
import type { DownloadManifest } from './types';

// A downloaded book's read-along map (Bridge Phase 3c): `readalong.json` beside its
// `book.epub`, so the companion's Text tab follows the narration offline. The file is the
// server's map as the player checked it (`client.readalong`, the Authorization header
// only), written through `engine.writeText` once it is in hand and has a sentence to
// follow, and checked again each time it is read (`parseReadalongMap`). The registry marks
// it by its `generated_at` (`DownloadManifest.readalongGeneratedAt`), and keeps the sha256
// of the ebook it was made from (`ebookSha256`): a map made again from another ebook never
// joins the download's `book.epub` (fe#193).

/** The map's name in the book's folder (never an audio file's: those are numbered). */
export const READALONG_FILE = 'readalong.json';

type Ref = { connectionId: string; libraryId: number; path: string };

/** The map a download's folder holds, read and checked; null when there is none, it is
 * gone, or it is no `audiosilo-readalong/v1` map. */
export async function readReadalongFile(ref: Ref): Promise<CheckedReadalongMap | null> {
  if (!engine.readText) return null;
  const text = await engine.readText(ref.connectionId, ref.libraryId, ref.path, READALONG_FILE);
  if (!text) return null;
  try {
    return parseReadalongMap(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Drop the map from a download's folder (best effort). */
export async function removeReadalongFile(ref: Ref): Promise<void> {
  await engine
    .removeFile?.(ref.connectionId, ref.libraryId, ref.path, READALONG_FILE)
    .catch(() => {});
}

/** A map a download keeps (`fetchReadalongFile`): which one (its `generated_at`), the
 * sha256 of the ebook it was made from (undefined when the map names none), and its size on
 * the device in bytes. */
export type KeptReadalong = { generatedAt: string; ebookSha256?: string; bytes: number };

/** A map the download refused (`fetchReadalongFile`): made from another ebook than the one
 * its `book.epub` is. Its `generated_at` is remembered (`DownloadManifest.readalongRefused`),
 * so the same map is not fetched again on every launch; a map made again is. */
export type RefusedReadalong = { refused: string };

/**
 * Fetch the book's map and keep it in its download folder: what was kept once a map with a
 * sentence to follow is saved, `{refused}` for a map made from another ebook, else undefined
 * (the server has none to serve, refused it or could not be reached, sent no map with
 * sentences, or the folder is gone). Nothing is written until a checked map is in hand, so a
 * map the folder already keeps stays when the fetch fails or the map is refused. Optional,
 * like the EPUB: only a cancel (`signal` aborted) throws.
 *
 * `ebookSha256`: the ebook the download's `book.epub` is (fe#193). A map made from another
 * one (the server's ebook was replaced since the download took its copy) is refused: its
 * sentences would point into a book the device does not hold.
 */
export async function fetchReadalongFile(
  api: ApiClient,
  ref: Ref,
  opts: { signal?: AbortSignal; ebookSha256?: string } = {},
): Promise<KeptReadalong | RefusedReadalong | undefined> {
  const { connectionId, libraryId, path } = ref;
  const { signal, ebookSha256 } = opts;
  let map: CheckedReadalongMap;
  try {
    map = await api.readalong(libraryId, path, signal);
  } catch (e) {
    if (signal?.aborted) throw e;
    return undefined;
  }
  if (!map.generated_at || !hasSpans(map) || !engine.writeText) return undefined;
  if (!fitsEbook(map, ebookSha256)) return { refused: map.generated_at };
  const text = JSON.stringify(map);
  const saved = await engine.writeText(connectionId, libraryId, path, READALONG_FILE, text);
  return saved
    ? {
        generatedAt: map.generated_at,
        ebookSha256: map.ebook.sha256 || undefined,
        bytes: utf8Length(text),
      }
    : undefined;
}

/** The map a fetch kept, or undefined (none, or refused). */
export function keptOf(
  fetched: KeptReadalong | RefusedReadalong | undefined,
): KeptReadalong | undefined {
  return fetched && 'generatedAt' in fetched ? fetched : undefined;
}

/** Whether a map was made from the ebook `ebookSha256` names (undefined: not known, so any
 * map fits). A map that names no ebook never fits a known one. */
export function fitsEbook(map: Pick<ReadalongMap, 'ebook'>, ebookSha256: string | undefined) {
  return !ebookSha256 || map.ebook.sha256 === ebookSha256;
}

/**
 * Whether a new download fetches the book's map: its EPUB is on the device (a map without
 * it reads nothing), the server serves maps, and the book is not known to have only a
 * stale one (a list-shape book says nothing either way: asked, a 404 is none).
 */
export function wantsReadalong(
  serves: boolean | undefined,
  book: Pick<Book, 'readalong'>,
  ebookUri: string | undefined,
): boolean {
  return (
    !!ebookUri &&
    serves === true &&
    (book.readalong === undefined || book.readalong.state === 'ready')
  );
}

/**
 * What a server's answer for a downloaded book (its `/item`) asks of the map the download
 * keeps: `fetch` a map made again (another `generated_at`, or one the download has none of
 * yet, unless it is the one the download refused, `readalongRefused`), `drop` it when the
 * server has no ready map any more, else `keep`. A map the server calls stale (its ebook or
 * audio changed there) stays: the kept map was paired with the download's own EPUB when it
 * was kept (fetched with it, or checked against it, `fitsDownload`), and that EPUB never
 * changes under it (a new copy is a new download, with its own map). Nothing without the
 * book's EPUB on the device.
 */
export function readalongChange(
  book: Pick<Book, 'readalong'>,
  manifest: Pick<DownloadManifest, 'ebookUri' | 'readalongGeneratedAt' | 'readalongRefused'>,
): 'keep' | 'fetch' | 'drop' {
  if (!manifest.ebookUri) return 'keep';
  const ra = book.readalong;
  const wanted =
    ra?.state === 'ready' && typeof ra.generated_at === 'string' ? ra.generated_at : null;
  const have = manifest.readalongGeneratedAt ?? null;
  if (wanted === have) return 'keep';
  if (wanted !== null) return wanted === manifest.readalongRefused ? 'keep' : 'fetch';
  return ra?.state === 'stale' ? 'keep' : 'drop';
}

/**
 * Whether the server's ebook, or a map of it in hand (`server.map`), can be paired with a
 * download's own EPUB (fe#193), one rule for the download's refresh and the reader. With the
 * EPUB's sha256 known (`own.sha256`: the first kept map named it, or the reader identified
 * the file it opened): by the map's (`fitsEbook`), and any server ebook while no map is in
 * hand yet (the map is checked once fetched). Without it: while the server's ebook keeps the
 * size the download saved; a size not known on either side says nothing, so it fits.
 */
export function fitsDownload(
  own: { sha256?: string; size?: number },
  server: { size?: number; map?: Pick<ReadalongMap, 'ebook'> },
): boolean {
  if (own.sha256) return !server.map || fitsEbook(server.map, own.sha256);
  return own.size === undefined || server.size === undefined || own.size === server.size;
}
