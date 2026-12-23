import type { Book, ChaptersResponse } from '@/api/types';
import { proxySetFor, type ProxySets } from '@/lib/proxy-headers';
import { isLoopbackHost, urlHost } from '@/lib/url-host';
import { isBrowserUndecodable, transcodeUrlAt } from '@/playback/transcode';
import type { BookRef, PlaybackTrack } from '@/playback/types';

import type { CastItem, CastMediaStatus } from './types';

/**
 * The pure rules of casting (no React, no native module, no network): what a Cast
 * receiver can play, which address it can reach, how a book's tracks become its queue,
 * and how the receiver's status maps back onto the store's per-track place.
 */

/**
 * ffprobe codec names the Default Media Receiver can't decode. It plays MP3, AAC in MP4,
 * Ogg Vorbis and Opus, FLAC and WAV (developers.google.com/cast/docs/media), not ALAC, WMA
 * or the AC-3 family. A book in one of these casts through the server's transcoder
 * (`?transcode=1`) when it has one.
 */
const CAST_UNPLAYABLE_CODECS: ReadonlySet<string> = new Set([
  'alac',
  'ac3',
  'eac3',
  'dts',
  'truehd',
  'wmav1',
  'wmav2',
  'wmapro',
  'wmalossless',
  'amr_nb',
  'amr_wb',
]);

/** Does this book need the server's transcoder to play on a Cast receiver? The server's own
 * `direct_playable: false` (a browser can't decode it, and the receiver is a browser), or a
 * codec the receiver is known not to play. The chapters response is preferred, as in
 * `isBrowserUndecodable`. */
export function castNeedsTranscode(
  book: Pick<Book, 'codec' | 'direct_playable'>,
  chapters?: Pick<ChaptersResponse, 'codec' | 'direct_playable'>,
): boolean {
  if (isBrowserUndecodable(book as Book, chapters as ChaptersResponse | undefined)) return true;
  const codec = (chapters?.codec || book.codec || '').trim().toLowerCase();
  return CAST_UNPLAYABLE_CODECS.has(codec);
}

/** Why a book can't go to a Cast receiver, or null when it can. */
export type CastBlockReason =
  /** The server has no `cast` capability (an older server). */
  | 'unsupported'
  /** The address the app uses is this device itself (`localhost`), which the receiver,
   * another device on the network, can't reach. */
  | 'local-address'
  /** The book's codec needs the server's transcoder, and the server has none. */
  | 'codec'
  /** The book's server connection is gone (a downloaded book whose sign-in failed). */
  | 'no-connection'
  /** A podcast episode (Bridge Phase 2d-1: a cast token never covers one; a v2.4.0 server
   * says so with `not_a_book`). The Cast button is hidden for one, so this is a start of an
   * episode while a book is cast. */
  | 'episode'
  /** The address in use is guarded by an auth proxy the app passes with custom headers
   * (fe#167): a Cast receiver fetches the stream itself and can send none of them. */
  | 'proxy';

/**
 * Whether `baseUrl`'s origin has proxy headers kept for it (fe#167, `proxySetFor`): a server
 * behind an auth proxy there, which a Cast receiver can't pass. Whatever the platform: the
 * web, which sends no headers cross-origin, can't hand the receiver a way past it either.
 */
export function behindProxy(sets: ProxySets | null | undefined, baseUrl: string | null): boolean {
  return !!baseUrl && !!proxySetFor(sets, baseUrl)?.headers.length;
}

/**
 * Can a Cast receiver (another device on the network) fetch from this address? Not one
 * that means "this device" (`isLoopbackHost`). A relative or unparseable address can't be
 * handed over either.
 */
export function isReachableByReceiver(baseUrl: string): boolean {
  const host = urlHost(baseUrl);
  return host !== null && !isLoopbackHost(host);
}

/**
 * Whether casting this book is blocked, given what is known: the server's flags (`cast`,
 * `transcode`; undefined = unknown, which blocks nothing here), the address the app reaches
 * the server at, and the book (when known). The one rule the Cast button and the cast
 * engine share.
 */
export function castBlockReason(input: {
  canCast: boolean | undefined;
  canTranscode: boolean | undefined;
  baseUrl: string | null;
  book?: Pick<Book, 'codec' | 'direct_playable'> | null;
  chapters?: Pick<ChaptersResponse, 'codec' | 'direct_playable'> | null;
  /** A podcast episode, which never casts (the button hides on the same value). */
  episode?: boolean;
  /** The address in use takes the connection's proxy headers (`behindProxy`). */
  proxied?: boolean;
}): CastBlockReason | null {
  if (input.baseUrl === null) return 'no-connection';
  if (input.episode) return 'episode';
  if (input.canCast === false) return 'unsupported';
  if (!isReachableByReceiver(input.baseUrl)) return 'local-address';
  if (input.proxied) return 'proxy';
  if (
    input.book &&
    input.canTranscode === false &&
    castNeedsTranscode(input.book, input.chapters ?? undefined)
  ) {
    return 'codec';
  }
  return null;
}

/** MIME type for a book file by its extension. The Default Media Receiver needs it to pick
 * a decoder (`audio/mp4` for every MP4 family file: m4a, m4b, mp4, aac in MP4). A transcoded
 * stream is always MP3. */
export function castContentType(path: string, transcoded = false): string {
  if (transcoded) return 'audio/mpeg';
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '';
  switch (ext) {
    case 'mp3':
      return 'audio/mpeg';
    case 'm4a':
    case 'm4b':
    case 'mp4':
    case 'aac':
      return 'audio/mp4';
    case 'ogg':
    case 'oga':
    case 'opus':
      return 'audio/ogg';
    case 'flac':
      return 'audio/flac';
    case 'wav':
      return 'audio/wav';
    case 'webm':
      return 'audio/webm';
    default:
      return 'audio/mpeg';
  }
}

/** The book file a track plays: `buildBookQueue` names every track `${libraryId}:${path}`
 * (the library id is a number, so the first `:` ends it; a path may contain more). */
export function trackFilePath(track: Pick<PlaybackTrack, 'id'>): string {
  const i = track.id.indexOf(':');
  return i < 0 ? track.id : track.id.slice(i + 1);
}

/** What `buildCastItems` needs to know about where the receiver fetches from: the URL
 * builders of a client that carries the CAST token (never the session token). */
export type CastUrls = {
  streamUrl(
    libraryId: number,
    path: string,
    download?: boolean,
    opts?: { transcode?: boolean },
  ): string;
  coverUrl(libraryId: number, path: string): string;
};

/**
 * The receiver's queue for a book: one item per track, in the store's track order (so a
 * queue index IS a track index), each a stream URL built with the cast token, its MIME
 * type, its known duration and the book's display metadata, plus the book's cover (also
 * with the cast token: a local `file://` cover would be unreachable) unless `withCover` is
 * false (the server has none: the receiver would ask for it again every second, fe#597).
 * `transcode` streams every file through the server's transcoder.
 */
export function buildCastItems(
  tracks: PlaybackTrack[],
  book: BookRef,
  urls: CastUrls,
  transcode: boolean,
  withCover = true,
): CastItem[] {
  const cover = withCover ? urls.coverUrl(book.libraryId, book.path) : undefined;
  return tracks.map((t, index) => {
    const path = trackFilePath(t);
    return {
      index,
      url: urls.streamUrl(book.libraryId, path, false, transcode ? { transcode: true } : undefined),
      contentType: castContentType(path, transcode),
      duration: t.duration && t.duration > 0 ? t.duration : undefined,
      title: t.title,
      artist: t.artist || undefined,
      album: t.album || undefined,
      cover,
      transcoded: transcode,
    };
  });
}

/** A transcoded start this close (s) to its file's end never plays there: the Default Media
 * Receiver keeps a stream that short BUFFERING for good (fe#594). Wider than the phone's own
 * `TRANSCODE_TAIL_S` (`transcode.ts`), which only keeps a stream from being empty. */
const CAST_TRANSCODE_TAIL_S = 2;
/** In the book's last file such a start goes this far (s) before the file's end instead: a
 * 5 s stream plays and ends. */
const LAST_FILE_TAIL_START_S = 5;

/**
 * Where a queue starts on the receiver for a start asked at `(index, position)`: there,
 * except a transcoded start within `CAST_TRANSCODE_TAIL_S` of its file's end, which starts the next
 * file at 0, or in the book's last file `LAST_FILE_TAIL_START_S` before its end. A direct
 * stream is the receiver's to seek, and is left as asked.
 */
export function castStartPlace(
  items: Pick<CastItem, 'transcoded' | 'duration'>[],
  index: number,
  position: number,
): { index: number; position: number } {
  const item = items[index];
  const duration = item?.duration;
  if (!item?.transcoded || !duration || position < duration - CAST_TRANSCODE_TAIL_S) {
    return { index, position };
  }
  if (index < items.length - 1) return { index: index + 1, position: 0 };
  return { index, position: Math.max(0, duration - LAST_FILE_TAIL_START_S) };
}

/**
 * A transcoded item can't be seeked by the receiver (the stream has no byte ranges), so a
 * start or a seek inside one asks for the stream from that point (`&t=`, `transcodeUrlAt`)
 * and the receiver's clock then counts from there. Returns the item to send and the
 * file position its time 0 stands for (0 for a direct stream, which the receiver seeks).
 */
export function itemStartingAt(
  item: CastItem,
  position: number,
): { item: CastItem; offset: number } {
  if (!item.transcoded || !(position > 0)) return { item, offset: 0 };
  const t = item.duration ? Math.min(position, Math.max(0, item.duration - 1)) : position;
  return {
    item: {
      ...item,
      url: transcodeUrlAt(item.url, t),
      duration: item.duration ? Math.max(0, item.duration - t) : undefined,
    },
    offset: t,
  };
}

/** The place of the receiver's item URL `contentId` among the URLs sent (a transcoded item's
 * `&t=` is ignored), or -1 when it is none of them (another queue's, or another token's). */
export function castUrlIndex(contentId: string, sentUrls: string[]): number {
  const want = transcodeUrlAt(contentId, 0);
  return sentUrls.findIndex((u) => transcodeUrlAt(u, 0) === want);
}

type ReceiverQueue = Pick<CastMediaStatus, 'queueContentIds' | 'queueItemIds'>;

/** The current item's place in a receiver queue's item ids (`queue`, the status's own by
 * default); -1 when the status names no item or the queue does not hold it. */
export function receiverSlot(status: CastMediaStatus, queue: ReceiverQueue = status): number {
  const item = status.currentItemId;
  return item == null ? -1 : (queue.queueItemIds?.indexOf(item) ?? -1);
}

/** The current item's URL, including statuses that name only its receiver-assigned id. */
export function receiverContentId(status: CastMediaStatus, adopted?: ReceiverQueue): string | null {
  if (status.contentId) return status.contentId;
  const slot = receiverSlot(status);
  const prior = adopted ? receiverSlot(status, adopted) : -1;
  const index = status.customIndex ?? -1;
  return (
    status.queueContentIds?.[slot >= 0 ? slot : index] ??
    adopted?.queueContentIds?.[prior >= 0 ? prior : index] ??
    null
  );
}

/** Library-relative file carried in an AudioSilo stream URL. */
export function castFilePath(url: string | null): string | null {
  const path = url?.match(/[?&]path=([^&#]+)/)?.[1];
  if (!path) return null;
  try {
    return decodeURIComponent(path.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/**
 * Which track the receiver is on, from its status: the current item's own `contentId` (its
 * URL, matched against what was sent: a transcoded item's `&t=` is ignored), else the
 * index we put in the item's `customData`, else the current item's place among the queue's
 * item ids (the receiver keeps the order it was given). Null when none of these says.
 */
export function castTrackIndex(
  status: CastMediaStatus,
  sentUrls: string[],
  adopted?: ReceiverQueue,
): number | null {
  if (adopted) {
    // The app rebuilt these URLs after relaunch. The receiver still has the old address,
    // token and order. Only an item with no identity needs its numeric index.
    const url = receiverContentId(status, adopted);
    if (url) {
      const file = castFilePath(url);
      const identity = file ? null : streamIdentity(url);
      const i = sentUrls.findIndex((sent) =>
        file ? castFilePath(sent) === file : streamIdentity(sent) === identity,
      );
      return i >= 0 ? i : null;
    }
  }
  if (status.contentId) {
    const i = castUrlIndex(status.contentId, sentUrls);
    if (i >= 0) return i;
  }
  if (
    typeof status.customIndex === 'number' &&
    status.customIndex >= 0 &&
    status.customIndex < sentUrls.length
  ) {
    return status.customIndex;
  }
  const slot = receiverSlot(status);
  return slot >= 0 && slot < sentUrls.length ? slot : null;
}

/**
 * What a stream URL plays, whatever address, cast token or start (`t=`) it was built with:
 * its route from `/libraries/` on (the whole path for any other URL) and its other query
 * parameters (`path`, `transcode`), in order. A receiver's `contentId` is compared with the
 * URLs sent through it: a session adopted after a relaunch, or a phone that moved from its
 * home address to its away one, built them with another token or base, and another app's
 * media on the same receiver matches none of them.
 */
export function streamIdentity(url: string): string {
  const q = url.indexOf('?');
  const path = (q < 0 ? url : url.slice(0, q)).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  const lib = path.indexOf('/libraries/');
  const params = (q < 0 ? '' : url.slice(q + 1))
    .split('&')
    .filter((p) => p !== '' && !p.startsWith('token=') && !p.startsWith('t='))
    .sort();
  return `${lib >= 0 ? path.slice(lib) : path}?${params.join('&')}`;
}

/** A place on the receiver as last seen: the track, the position in it, when, and whether it
 * was playing at what speed (to extrapolate where it should be now). */
export type SeenPlace = {
  trackIndex: number;
  position: number;
  at: number;
  playing: boolean;
  rate: number;
};

/** How far (seconds) the receiver may be from where it should be before it counts as moved. */
const JUMP_TOLERANCE_S = 5;

/**
 * Did the receiver move by itself (the TV remote, Google Home, the Cast notification, another
 * sender) between two sightings? Same track: further than `JUMP_TOLERANCE_S` from where
 * playing on at `rate` puts it. Next track: only a natural run-on when the new position is
 * no further in than the time that passed. Any other track change is a move. The caller
 * skips this while a move it asked for is landing.
 */
export function isUnaskedJump(
  prev: SeenPlace | null,
  next: { trackIndex: number; position: number; at: number },
): boolean {
  if (!prev) return false;
  const elapsed = Math.max(0, (next.at - prev.at) / 1000) * (prev.playing ? prev.rate : 0);
  if (next.trackIndex === prev.trackIndex) {
    return Math.abs(next.position - (prev.position + elapsed)) > JUMP_TOLERANCE_S;
  }
  if (next.trackIndex === prev.trackIndex + 1) return next.position > elapsed + JUMP_TOLERANCE_S;
  return true;
}

/** Where in its file a transcoded item's receiver clock starts (its URL's `&t=`,
 * `itemStartingAt`); 0 for a direct stream. A session resumed after a relaunch reads it
 * back from the receiver, since the app no longer knows what it sent. */
export function castStreamOffset(contentId: string | null | undefined): number {
  // Split by hand like `transcodeUrlAt`: React Native's `URL` has no working `searchParams`.
  const q = contentId?.indexOf('?') ?? -1;
  if (q < 0) return 0;
  const params = contentId!.slice(q + 1).split('&');
  if (!params.includes('transcode=1')) return 0;
  const t = Number(params.find((p) => p.startsWith('t='))?.slice(2));
  return Number.isFinite(t) && t > 0 ? t : 0;
}
