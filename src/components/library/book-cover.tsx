import { useContext, useState } from 'react';
import { PixelRatio, Platform, View } from 'react-native';

import { useServerInfo } from '@/api/hooks';
import { useOptionalApi } from '@/api/provider';
import { isReachable } from '@/api/reachability';
import type { CoverSize } from '@/api/types';
import { Cover } from '@/components/ui/cover';
import { useDownloadedCoverUri } from '@/downloads/store';
import { isDeviceOnline } from '@/lib/device-online';
import { cn } from '@/lib/utils';

import { CoverFrame } from './cover-frame';
import { FirstScreenCovers } from './first-screen-covers';

/** The thumbnail sizes the server makes (`cover_sizes`), smallest first. */
const COVER_SIZES: readonly CoverSize[] = [160, 320, 640];
/** The largest thumbnail the server makes. */
export const MAX_COVER_SIZE: CoverSize = 640;

/**
 * The smallest thumbnail that covers a cover drawn `width` points wide on a screen of
 * `pixelRatio`, or undefined when even the largest is too small (then the full art is
 * the sharpest there is).
 */
export function coverSizeFor(width: number, pixelRatio: number): CoverSize | undefined {
  const px = Math.ceil(width * pixelRatio);
  return COVER_SIZES.find((s) => s >= px);
}

/**
 * The sources to try for a cover, best first: the downloaded copy on this device, then
 * the thumbnail (when the server makes them), then the full art. `thumbnails` is the
 * server's `cover_sizes` flag, `undefined` while its `/server` info is unknown: then no
 * remote source is offered yet, so a cover isn't fetched in full only to be replaced by
 * its thumbnail a moment later.
 */
export function coverCandidates(opts: {
  local?: string | null;
  thumbnails: boolean | undefined;
  url: (size?: CoverSize) => string | null;
  size?: CoverSize;
}): string[] {
  const out: string[] = [];
  if (opts.local) out.push(opts.local);
  if (opts.thumbnails === undefined) return out;
  const thumb = opts.thumbnails && opts.size ? opts.url(opts.size) : null;
  const full = opts.url();
  if (thumb) out.push(thumb);
  if (full) out.push(full);
  return out;
}

/**
 * What this session already knows has no cover (fe#616), shared by every `BookCover` so a
 * tile, a row and a hero of one book don't each ask again: the URIs that failed to load,
 * and the books whose full art failed (`connectionId|libraryId|path|coverVersion`), for
 * which no thumbnail is asked either. A new cover changes `cover_version`, so it is asked
 * again. Only a failure while the device and the server are online counts (a failure
 * offline says nothing about the cover). Cleared past `MEMO_LIMIT` keys.
 */
const failedUris = new Set<string>();
const coverless = new Set<string>();
const MEMO_LIMIT = 4000;

function remember(set: Set<string>, key: string) {
  if (set.size >= MEMO_LIMIT) set.clear();
  set.add(key);
}

/** Forget what the session learned about missing covers (tests). */
export function resetCoverMemo() {
  failedUris.clear();
  coverless.clear();
}

export type BookCoverProps = {
  /** The book's own server (a cover always comes from the book's connection). */
  connectionId: string;
  libraryId: number;
  path: string;
  /** `Book.cover_version` when known (a progress, favourite or household row carries
   * its book's too; absent on older servers). */
  coverVersion?: string;
  /** Drawn width in points; the cover is square. */
  width: number;
  /** Shown (with `author`) when there is no art. */
  title?: string;
  author?: string;
  /** `lg` for a hero cover's deeper shadow; `xs` (default) for tiles and rows. */
  shadow?: 'xs' | 'lg';
  /** Layout classes for the frame (margins, self-alignment). */
  className?: string;
  /** The thumbnail to ask for instead of the one that covers `width` on this screen (a
   * story card asks for its 1080-wide share image's). */
  thumbnail?: CoverSize;
  /** The server holds no cover this caller may read (a household row's
   * `outside_grant`): ask it for none, so only a downloaded copy or the title shows. */
  noArt?: boolean;
};

/**
 * A book's cover art (STYLEGUIDE section 8 "Cover"): square, radius 5, framed with the
 * cover shadow (`CoverFrame`). Sources, best first (`coverCandidates`): the downloaded
 * copy when the book is on this device; the smallest server thumbnail that covers
 * `width` x the pixel ratio (`coverSizeFor`, only when the server advertises
 * `cover_sizes`); the full art, which is also where a failed thumbnail falls back to (a
 * thumbnail 404 means the server can't make one). `cover_version` rides along as the
 * cache buster. With no art at all it shows the title and author. While the server's
 * flags are unknown it shows an empty frame rather than fetching the full art first.
 * With `noArt` it asks the server for nothing: the downloaded copy, else the title at once.
 * A source that failed is not asked again this session, by any cover (`failedUris`), and a
 * book whose full art failed is shown by its title at once (`coverless`).
 *
 * A cover URL carries the media token (`?token=`), so the web hands the browser the plain
 * URL: it caches it like any image, and a story card's share (html-to-image, which inlines
 * images with a same-origin `fetch()` under the CSP's `connect-src 'self'`) can read it.
 * With a header too, expo-image fetches it itself into a `blob:` URL that the CSP
 * refuses. iOS and Android send the token as a header as well.
 */
export function BookCover({
  connectionId,
  libraryId,
  path,
  coverVersion,
  width,
  title,
  author,
  shadow = 'xs',
  className,
  thumbnail,
  noArt,
}: BookCoverProps) {
  const api = useOptionalApi(connectionId);
  const info = useServerInfo(connectionId);
  const firstScreen = useContext(FirstScreenCovers);
  // Unknown while `/server` loads; an unreachable server counts as "no thumbnails".
  const thumbnails = info.data
    ? !!info.data.capabilities.cover_sizes
    : info.isError
      ? false
      : undefined;
  const local = useDownloadedCoverUri(connectionId, libraryId, path);
  const bookKey = `${connectionId}|${libraryId}|${path}|${coverVersion ?? ''}`;
  const remote = noArt || coverless.has(bookKey) ? null : api;
  const candidates = coverCandidates({
    local,
    thumbnails: remote ? thumbnails : false,
    url: (size) =>
      remote ? remote.coverUrl(libraryId, path, { size, version: coverVersion }) : null,
    size: thumbnail ?? coverSizeFor(width, PixelRatio.get()),
  });
  // URIs that failed to load. Keyed by URI, not reset: a recycled list cell moving to
  // another book gets new URIs, which none of these match.
  const [failed, setFailed] = useState<readonly string[]>([]);
  const uri = candidates.find((c) => !failed.includes(c) && !failedUris.has(c));
  const pending = !uri && thumbnails === undefined && !!remote;
  const plain = uri === local || Platform.OS === 'web';
  const source = uri ? (plain ? uri : { uri, headers: api?.authHeaders() }) : null;

  return (
    <CoverFrame size={shadow} className={cn('rounded-cover', className)}>
      <View style={{ width, height: width }}>
        <Cover
          source={source}
          label={pending ? undefined : title}
          sublabel={pending ? undefined : author}
          rounded="rounded-none"
          size={width}
          priority={firstScreen ? 'high' : undefined}
          onError={() => {
            if (!uri) return;
            if (uri !== local && isDeviceOnline() !== false && isReachable(connectionId)) {
              remember(failedUris, uri);
              // The full art is the last remote source: this book has no cover to show.
              if (uri === candidates[candidates.length - 1]) remember(coverless, bookKey);
            }
            setFailed((f) => (f.includes(uri) ? f : [...f, uri]));
          }}
        />
      </View>
    </CoverFrame>
  );
}
