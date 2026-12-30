import type { TFunction } from 'i18next';

import type { SourcedProgress } from '@/api/hooks';
import type { Book, Progress } from '@/api/types';
import { progressAt, splitProgress } from '@/components/home/home-model';
import { visibleDownloads } from '@/downloads/downloads-view';
import type { DownloadEntry, DownloadManifest } from '@/downloads/types';
import { resolveConnectionId } from '@/lib/connection-id';
import { contentKeyOf } from '@/lib/content-key';
import type { FilePlace } from '@/lib/paths';
import { bookTitle } from '@/lib/paths';
import { progressFractionRemaining } from '@/lib/progress-view';
import { buildBookQueue, endsBeforeBook, locateBookPlace } from '@/playback/book-queue';
import { localFromManifest, resumeStart } from '@/playback/book-source';
import type { ResumeLookup } from '@/playback/progress-sync';
import { bookSpeed, formatTimeLeft, timeLeft } from '@/playback/time-left';
import { bookRefOf, type BookRef, toNativeTrack } from '@/playback/types';

import type {
  NativeChapter,
  NativeTrack,
} from '../../modules/audiosilo-player/src/AudiosiloPlayer.types';

/**
 * The car snapshot: what CarPlay and Android Auto list, built
 * by JS because native has no strings, no session and no server of its own. Pure and
 * framework-free; `car-controller.ts` gathers the inputs (the progress lists, the queue, the
 * downloads registry, the selected library, the artwork files, the resume lookups) and hands
 * the JSON to native.
 */

export type CarTabId = 'continue' | 'upnext' | 'downloads' | 'library';

/** Every string the car shows beyond the tab titles (each tab carries its own `title`).
 * Native has none of its own. */
export type CarLabels = {
  continue: string;
  chapters: string;
  bookmark: string;
  bookmarkSaved: string;
  /** An empty tab. */
  empty: string;
  /** No server signed in. */
  signedOut: string;
  /** A play request that failed or timed out. */
  unavailable: string;
  /** Android: the message a car shows when the engine fails mid-play (a non-fatal error
   * beside a paused player, which keeps its play button), in place of Media3's own English
   * text (fe#157). The player's own error line. */
  playbackError: string;
};

/** How a downloaded book starts on Android with no JS running: file URLs only, no headers,
 * so no session token ever leaves expo-secure-store for the car. */
export type CarPlaySpec = {
  book: BookRef;
  tracks: NativeTrack[];
  /** `buildChapterClips` output (`[]`: one item per file). */
  chapters: NativeChapter[];
  startIndex: number;
  positionInTrack: number;
  rate: number;
  /** Android: when the place it starts at was saved, by this device's clock (ms since the
   * epoch): a paused book's when JS first wrote it, else its resume lookup's (`placeSavedAt`).
   * Absent when unknown (no place, an unreadable stamp). The engine's live place on the same
   * book wins over the spec's only when it is newer, a spec with none counting as older
   * (`CarPlaySpec.at`). */
  placeSavedAt?: number;
  /** The download lacks the book's last file (`endsBeforeBook`): a play pressed at the end of
   * these tracks never starts the last one over, JS plays on from there (fe#748). Absent: they
   * end where the book does. */
  endsEarly?: true;
};

export type CarItem = {
  /** `carItemId(book)`: Android's media id. */
  id: string;
  /** The book itself, so native compares its fields instead of decoding `id` (CarPlay). */
  book: BookRef;
  title: string;
  /** The author, then the time left at the book's own speed once started. */
  subtitle: string;
  /** 0..1, null when not started. */
  progress: number | null;
  finished: boolean;
  downloaded: boolean;
  /** A `file://` cover the app wrote: under the car artwork folder, or a downloaded book's own
   * cover file. Null when there is none (yet). */
  artwork: string | null;
  /** Only for a downloaded book. */
  play?: CarPlaySpec;
};

export type CarTab = { id: CarTabId; title: string; items: CarItem[] };

export type CarSnapshot = {
  version: 1;
  generatedAt: string;
  labels: CarLabels;
  signedIn: boolean;
  tabs: CarTab[];
  /** Android: the id of the item a playback resumption starts (a headset's or Bluetooth's
   * play with nothing loaded, `CarSnapshot.resumable`), null when there is none. Absent on
   * iOS (CarPlay has no resumption). */
  resume?: string | null;
};

/** The most items each tab carries (Android Auto doesn't page; CarPlay trims further to its
 * own `maximumItemCount`). */
export const CAR_TAB_LIMITS: Record<CarTabId, number> = {
  continue: 20,
  upnext: 20,
  downloads: 50,
  library: 50,
};

const TAB_ORDER: readonly CarTabId[] = ['continue', 'upnext', 'downloads', 'library'];

// --- Item ids -------------------------------------------------------------------------

const ID_PREFIX = 'book:';

/** A car item's id: `book:` and the URI-encoded connection id, library id and path joined by
 * `:` (encoding turns every `:` inside them into `%3A`, so the split is unambiguous). Path is
 * the identity, scoped by connection: never a database id. */
export function carItemId(ref: BookRef): string {
  return (
    ID_PREFIX +
    [ref.connectionId, String(ref.libraryId), ref.path].map(encodeURIComponent).join(':')
  );
}

/** The book a car item id names, or null for anything that isn't one. An id from a snapshot
 * written before the identity migration names the old connection id: it reads as the new one
 * (`resolveConnectionId`, once the launch steps loaded the aliases). */
export function parseCarItemId(id: string): BookRef | null {
  if (typeof id !== 'string' || !id.startsWith(ID_PREFIX)) return null;
  const parts = id.slice(ID_PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  let decoded: string[];
  try {
    decoded = parts.map(decodeURIComponent);
  } catch {
    return null; // a malformed escape
  }
  const [connectionId, lib, path] = decoded;
  const libraryId = Number(lib);
  if (!connectionId || !path || !/^\d+$/.test(lib) || !Number.isSafeInteger(libraryId)) {
    return null;
  }
  return { connectionId: resolveConnectionId(connectionId), libraryId, path };
}

// --- Labels ---------------------------------------------------------------------------

/** The car's strings in the app's language (namespace `car`). */
export function carLabels(t: TFunction): CarLabels {
  return {
    continue: t('car.continue'),
    chapters: t('car.chapters'),
    bookmark: t('car.bookmark'),
    bookmarkSaved: t('car.bookmarkSaved'),
    empty: t('car.empty'),
    signedOut: t('car.signedOut'),
    unavailable: t('car.unavailable'),
    playbackError: t('player.full.errorLine'),
  };
}

// --- The lists ------------------------------------------------------------------------

/** A book as a tab lists it: where it lives, and what the app knows of it (its item, else
 * null: the title then comes from its path; its saved progress row, else null). */
export type CarBook = { ref: BookRef; book: Book | null; progress: Progress | null };

/**
 * Continue listening, Home's rule (`isInProgress`, newest first, every signed-in server):
 * the loaded book first (Home's Now card, also before its first save reaches the list),
 * then the other books in progress, `CAR_TAB_LIMITS.continue` at most. Refs only; the
 * controller finds each book's item.
 */
export function continueRefs(
  rows: readonly SourcedProgress[],
  loaded: BookRef | null,
): { ref: BookRef; progress: Progress | null }[] {
  const { inProgress } = splitProgress(rows);
  const out: { ref: BookRef; progress: Progress | null }[] = [];
  const seen = new Set<string>();
  const push = (ref: BookRef, progress: Progress | null) => {
    const key = contentKeyOf(ref);
    if (seen.has(key) || out.length >= CAR_TAB_LIMITS.continue) return;
    seen.add(key);
    out.push({ ref, progress });
  };
  if (loaded) {
    const key = contentKeyOf(loaded);
    push(loaded, rows.find((r) => contentKeyOf(progressAt(r)) === key) ?? null);
  }
  for (const row of inProgress) push(progressAt(row), row);
  return out;
}

/** The downloaded books of `connectionIds` (the person listening's: the device keeps
 * every person's downloads, and the car must list only theirs, as every other tab does),
 * newest download first (the Downloads page's ready list), `CAR_TAB_LIMITS.downloads` at
 * most. */
export function downloadedEntries(
  entries: Record<string, DownloadEntry>,
  connectionIds: readonly string[],
): DownloadEntry[] {
  return visibleDownloads(entries, connectionIds).ready.slice(0, CAR_TAB_LIMITS.downloads);
}

// --- Items ----------------------------------------------------------------------------

/** The loaded book's live place (the player's position, timeline and speed). */
export type LivePlace = { ref: BookRef; position: number; total: number; rate: number };

/** What every item is built with. */
export type CarItemContext = {
  t: TFunction;
  /** The listener's default speed (a book with no saved speed plays at it). */
  defaultRate: number;
  /** The loaded book's live place, else null. */
  live: LivePlace | null;
  isDownloaded: (ref: BookRef) => boolean;
  artworkFor: (ref: BookRef) => string | null;
  /** The play spec of a downloaded book (undefined for any other). */
  playFor: (ref: BookRef) => CarPlaySpec | undefined;
};

type Place = { position: number; total: number; finished: boolean; speed: number };

/** Where the listener is in a book: the live place for the loaded one, else its saved row. */
function placeOf(b: CarBook, ctx: CarItemContext): Place | null {
  const total = (t: number) => (t > 0 ? t : (b.book?.duration ?? 0));
  if (ctx.live && contentKeyOf(ctx.live.ref) === contentKeyOf(b.ref)) {
    return {
      position: ctx.live.position,
      total: total(ctx.live.total),
      finished: false,
      speed: ctx.live.rate,
    };
  }
  const p = b.progress;
  if (!p) return null;
  return {
    position: p.position,
    total: total(p.duration),
    finished: p.finished,
    speed: bookSpeed(p.playback_speed, ctx.defaultRate),
  };
}

/** One list row. */
export function carItem(b: CarBook, ctx: CarItemContext): CarItem {
  const place = placeOf(b, ctx);
  const started = !!place && (place.finished || place.position > 0);
  const finished = !!place?.finished;
  const progress = !started
    ? null
    : finished
      ? 1
      : progressFractionRemaining(place.position, place.total).fraction;
  const author = b.book?.author || b.book?.narrator || '';
  const left =
    started && !finished
      ? formatTimeLeft(ctx.t, timeLeft(place.position, place.total, place.speed))
      : '';
  const subtitle = author && left ? ctx.t('car.subtitle', { author, left }) : author || left || '';
  const downloaded = ctx.isDownloaded(b.ref);
  const play = downloaded ? ctx.playFor(b.ref) : undefined;
  return {
    id: carItemId(b.ref),
    book: bookRefOf(b.ref),
    title: bookTitle(b.book?.title, b.ref.path),
    subtitle,
    progress,
    finished,
    downloaded,
    artwork: ctx.artworkFor(b.ref),
    ...(play ? { play } : {}),
  };
}

// --- Play specs -----------------------------------------------------------------------

export type PausedCarPlace = { position: number; rate: number; file?: FilePlace };

/**
 * How Android starts a downloaded book with no JS: its queue exactly as `playBook` builds it
 * for a downloaded book (`buildBookQueue` over the local files, the chapter clips), at the
 * place `playBook` would resume it from. `lookup` is `loadInitialProgress`'s answer (the
 * newest of the server row, the local mirror and the offline queue), read through
 * `resumeStart` (`book-source.ts`) as `playBook` reads it: an unfinished book resumes at its
 * saved place, a finished one starts again at 0, and its saved speed wins over the default.
 * Android only (iOS always lets JS start a book). Undefined when a file has no local copy.
 *
 * `paused` is where the listener paused this book, when it is the loaded one and paused now:
 * its place and speed win over the lookup, whose device save may not have landed yet when a
 * pause writes the snapshot (fe#251). `placeSavedAt` is when the place it starts at was saved
 * (`CarPlaySpec.placeSavedAt`).
 */
export function playSpec(
  ref: BookRef,
  manifest: DownloadManifest,
  lookup: ResumeLookup,
  defaultRate: number,
  virtualChapterInterval: number,
  paused?: PausedCarPlace,
  placeSavedAt?: number,
): CarPlaySpec | undefined {
  const queue = buildBookQueue(
    null,
    ref.libraryId,
    manifest.book,
    manifest.chapters ?? undefined,
    localFromManifest(manifest),
    virtualChapterInterval,
  );
  if (queue.tracks.length === 0 || queue.tracks.some((t) => !t.url)) return undefined;
  const saved = lookup.kind === 'progress' ? lookup.progress : null;
  const start = paused ? paused.position : saved ? resumeStart(saved) : 0;
  const file = paused
    ? paused.file
    : lookup.kind === 'progress' && !lookup.progress.finished
      ? lookup.file
      : undefined;
  const { index, positionInTrack } = locateBookPlace(queue, ref.libraryId, start, file);
  return {
    book: ref,
    tracks: queue.tracks.map(toNativeTrack),
    chapters: queue.chapterClips,
    startIndex: index,
    positionInTrack,
    rate: paused ? paused.rate : bookSpeed(saved?.playback_speed, defaultRate),
    ...(placeSavedAt === undefined ? {} : { placeSavedAt }),
    ...(endsBeforeBook(queue, ref.libraryId, manifest.endsBefore) ? { endsEarly: true } : {}),
  };
}

// --- The snapshot ---------------------------------------------------------------------

export type CarSnapshotInput = {
  generatedAt: string;
  labels: CarLabels;
  signedIn: boolean;
  /** Each tab's books in order; null leaves the tab out: `upnext` when the server whose
   * queue the app shows (`queueConnectionId`: the loaded book's, else the default, else the
   * first) has no `queue`, and every tab but the kids shelf's for a kids profile
   * (`kidsCarBooks`). */
  books: Record<CarTabId, CarBook[] | null>;
  /** A tab's title in place of its usual one (the kids shelf's Library tab is "Your
   * stories"). */
  titles?: Partial<Record<CarTabId, string>>;
  /** Android: the book a playback resumption starts, null for none (`CarSnapshot.resume`).
   * Never the newest Continue listening row: a book stopped or finished stays stopped at a
   * headset's play. */
  resume?: BookRef | null;
};

/** Each tab's title (namespace `car`). */
const TAB_TITLE = {
  continue: 'car.continue',
  upnext: 'car.upNext',
  downloads: 'car.downloads',
  library: 'car.library',
} as const satisfies Record<CarTabId, string>;

/** The snapshot: the four tabs in order (each one whose books are null left out: Up next
 * where there is no queue, a kids profile's other tabs), each deduplicated by book and
 * trimmed to its limit. Signed out, every tab is empty (native shows `labels.signedOut`). */
export function buildCarSnapshot(input: CarSnapshotInput, ctx: CarItemContext): CarSnapshot {
  const tabs: CarTab[] = [];
  for (const id of TAB_ORDER) {
    const books = input.books[id];
    if (books === null) continue;
    const seen = new Set<string>();
    const items: CarItem[] = [];
    if (input.signedIn) {
      for (const b of books) {
        const key = contentKeyOf(b.ref);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(carItem(b, ctx));
        if (items.length >= CAR_TAB_LIMITS[id]) break;
      }
    }
    tabs.push({ id, title: input.titles?.[id] ?? ctx.t(TAB_TITLE[id]), items });
  }
  return {
    version: 1,
    generatedAt: input.generatedAt,
    labels: input.labels,
    signedIn: input.signedIn,
    tabs,
    ...(input.resume === undefined
      ? {}
      : { resume: input.signedIn && input.resume ? carItemId(input.resume) : null }),
  };
}

// --- Kids mode ------------------------------------------------------------------------

/**
 * A kids profile's car (Phase 8b-1): the kids shelf only, as kids mode shows it
 * (`useKidsStories`: the owner's shared collections, else one library). Two tabs: Continue
 * listening, the shelf's stories in progress (the loaded one first, `continueRefs`; left
 * out when there are none), and the Library tab holding the shelf itself, in its order.
 * No Up next and no Downloads tab: everything else the account could reach stays off the
 * car, as it stays off kids mode's screen. `shelf` is the shelf's books on `connectionId`
 * (the kids profile's connection); `rows` that connection's progress rows. The Library tab
 * is trimmed to its limit here (each book once), not only when the snapshot is built: the
 * controller fetches a cover for every book a tab holds, and a shelf of shared collections
 * can hold a thousand stories. Continue listening still finds any story on the shelf.
 */
export function kidsCarBooks(
  connectionId: string,
  shelf: readonly Book[],
  rows: readonly SourcedProgress[],
  loaded: BookRef | null,
  progressOf: (ref: BookRef) => Progress | null,
): CarSnapshotInput['books'] {
  const onShelf = new Map<string, CarBook>();
  const library: CarBook[] = [];
  for (const book of shelf) {
    const ref = { connectionId, libraryId: book.library_id, path: book.rel_path };
    const key = contentKeyOf(ref);
    if (onShelf.has(key)) continue;
    const item: CarBook = { ref, book, progress: progressOf(ref) };
    onShelf.set(key, item);
    if (library.length < CAR_TAB_LIMITS.library) library.push(item);
  }
  // Only the shelf's (before `continueRefs` trims to its limit).
  const shelfRows = rows.filter((r) => onShelf.has(contentKeyOf(progressAt(r))));
  const live = loaded && onShelf.has(contentKeyOf(loaded)) ? loaded : null;
  const continuing = continueRefs(shelfRows, live).map(({ ref, progress }): CarBook => ({
    ...onShelf.get(contentKeyOf(ref))!,
    progress,
  }));
  return {
    continue: continuing.length > 0 ? continuing : null,
    upnext: null,
    downloads: null,
    library,
  };
}
