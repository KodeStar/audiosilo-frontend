import { ApiClient, apiErrorKind } from '@/api/client';
import { resolveClient } from '@/api/connection-clients';
import { cachedPodcastLibrary, fetchCapabilities } from '@/api/hooks';
import type { Capabilities } from '@/api/types';
import { contentKey, isKeyOf } from '@/lib/content-key';
import { withTimeout } from '@/lib/with-timeout';
import { bookSourceOf } from '@/playback/book-source';
import type { BookRef, PlaybackTrack } from '@/playback/types';
import { useSession } from '@/stores/session';

import {
  behindProxy,
  buildCastItems,
  castBlockReason,
  castNeedsTranscode,
  type CastBlockReason,
} from './cast-media';
import { castTokens } from './cast-token';
import type { CastItem } from './types';

/** A book that can't be cast, and why (the session glue explains it and hands the book
 * back to this device). */
export class CastBlockedError extends Error {
  constructor(readonly reason: CastBlockReason) {
    super(`This book can't be cast (${reason})`);
    this.name = 'CastBlockedError';
  }
}

/** What a probe of a cover URL says: the server has the cover (true), has none (false, a 404),
 * or no word (null: no answer, or another status). */
export type CoverProbe = (url: string) => Promise<boolean | null>;

/** How long (ms) a cover probe may hold up a cast before it counts as no word. */
const COVER_PROBE_MS = 3_000;

/** One HEAD request for the cover the receiver would be sent. */
export const headCover: CoverProbe = async (url) => {
  try {
    const res = await withTimeout(fetch(url, { method: 'HEAD' }), COVER_PROBE_MS, 'cover probe');
    if (res.ok) return true;
    return res.status === 404 ? false : null;
  } catch {
    return null;
  }
};

export type CoverCache = {
  /** Whether a book's cover goes to the receiver: asked of the server once per book and
   * `cover_version` (concurrent asks share one probe), and sent unless it answered 404. No
   * word (a network failure, another status) sends it, as before, and is asked again next
   * time. */
  has(book: BookRef, version: string | undefined, url: string): Promise<boolean>;
  /** Forget a connection's answers (it was removed), or all of them. */
  clear(connectionId?: string): void;
};

/**
 * A book with no cover sent to the Default Media Receiver as one has it fetch the 404 about
 * once a second for as long as it plays (fe#597): the cover is asked once, and left out of the
 * queue when the server has none. `Book` carries no cover flag, so the server is asked.
 */
export function createCoverCache(probe: CoverProbe = headCover): CoverCache {
  const known = new Map<string, boolean>();
  const inFlight = new Map<string, Promise<boolean | null>>();
  /** Bumped by `clear`: an answer to a probe sent before it is used, never kept. */
  let epoch = 0;
  return {
    async has(book, version, url) {
      const key = `${contentKey(book.connectionId, book.libraryId, book.path)}\n${version ?? ''}`;
      const answer = known.get(key);
      if (answer !== undefined) return answer;
      const at = epoch;
      let asked = inFlight.get(key);
      if (!asked) {
        const request = probe(url).finally(() => {
          if (inFlight.get(key) === request) inFlight.delete(key);
        });
        inFlight.set(key, request);
        asked = request;
      }
      const said = await asked;
      if (said !== null && at === epoch) known.set(key, said);
      return said !== false;
    },
    clear(connectionId) {
      epoch++;
      for (const map of [known, inFlight]) {
        for (const key of [...map.keys()]) {
          if (connectionId === undefined || isKeyOf(key, connectionId)) map.delete(key);
        }
      }
    },
  };
}

/** The app's one cover cache (beside `castTokens`). */
export const castCovers = createCoverCache();

/** What the cast engine needs to load a book on the receiver. */
export type PreparedCast = { items: CastItem[] };

/** Turns a book's tracks into the receiver's queue (see `prepareCast`). Injected into the
 * cast engine so its tests need no server. `freshToken`: mint a new cast token instead of
 * the cached one (the receiver was refused with it). */
export type PrepareCast = (
  tracks: PlaybackTrack[],
  book: BookRef,
  opts?: { freshToken?: boolean },
) => Promise<PreparedCast>;

/**
 * The receiver's queue for a book, built from the same tracks the store loads: the book's
 * server (its connection's address in use now, `effectiveUrl`, home when picked) must have
 * `cast` and be reachable from another device, the book's codec must be one the receiver
 * plays or the server must transcode it, and the URLs carry a cast token for this book
 * (never the session token). A downloaded book casts from its server too: the receiver
 * can't read this device's files. A podcast episode never casts (`episode`: its item says
 * so, or its library is a podcast library, or the server refuses its token `not_a_book`).
 * Rejects with `CastBlockedError` when the book can't be cast, and with the server's error
 * when the token can't be minted.
 */
export const prepareCast: PrepareCast = async (tracks, book, opts) => {
  const client = resolveClient(book.connectionId);
  if (!client) throw new CastBlockedError('no-connection');
  let caps: Capabilities | undefined;
  try {
    caps = await fetchCapabilities(book.connectionId, client);
  } catch {
    caps = undefined;
  }
  // The book's codec: the downloaded copy's item, else the server's (through the cache).
  const source = await bookSourceOf(book).catch(() => null);
  const reason = castBlockReason({
    episode: !!source?.book.episode || cachedPodcastLibrary(book.connectionId, book.libraryId),
    // An unknown flag can't be trusted to mint a token: treat it as missing.
    canCast: caps?.cast === true,
    canTranscode: caps?.transcode,
    baseUrl: client.baseUrl,
    book: source?.book,
    chapters: source?.chapters,
    proxied: behindProxy(useSession.getState().proxySets, client.baseUrl),
  });
  if (reason) throw new CastBlockedError(reason);
  const transcode =
    !!source && caps?.transcode === true && castNeedsTranscode(source.book, source.chapters);
  const token = await castTokens
    .get(client, book.connectionId, book.libraryId, book.path, { fresh: opts?.freshToken })
    .catch((e: unknown) => {
      throw apiErrorKind(e) === 'not_a_book' ? new CastBlockedError('episode') : e;
    });
  // The existing URL builders, on the same address, with the cast token in place of the
  // session token.
  const castClient = new ApiClient(client.baseUrl, token);
  const withCover = await castCovers.has(
    book,
    source?.book.cover_version,
    castClient.coverUrl(book.libraryId, book.path),
  );
  return { items: buildCastItems(tracks, book, castClient, transcode, withCover) };
};
