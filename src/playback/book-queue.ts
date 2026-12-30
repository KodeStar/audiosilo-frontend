import { Platform } from 'react-native';

import type { FilePlace } from '@/lib/paths';
import type { ApiClient } from '@/api/client';
import type { Book, BookFile, Chapter, ChaptersResponse } from '@/api/types';

import { wallClockSeconds } from './rate';
import type { PlaybackChapter, PlaybackTrack } from './types';

export type BookQueue = {
  tracks: PlaybackTrack[];
  /** Whole-book-timeline start (seconds) of each track. */
  offsets: number[];
  /** Total book duration (seconds). */
  total: number;
  /** Present when the queue lacks the book's last file. Its server length is 0 if unknown. */
  partial?: { bookDuration: number };
  /** The audio's own length (seconds): the files' durations summed, from the server's file
   * list. Unlike `total` it never takes a chapter end past the audio, so it is what a Sync v2
   * event sends as its `duration` (the server refuses a span whose length is more than 10 s
   * off the indexed book's, `duration_mismatch`). 0 when unknown: the files' lengths were
   * estimated from the chapters, or one is missing. */
  audio: number;
  chapters: Chapter[];
  /** Per-chapter clips for the native engine's lock-screen chapter controls; `[]`
   * when the book has 0/1 chapters (the engine then plays one item per file). */
  chapterClips: PlaybackChapter[];
  /** True when `chapters` are evenly-spaced markers synthesized for a long,
   * chapterless single file (so prev/next-chapter and the seek bar work). These are
   * deliberately NOT fed to `buildChapterClips`, so `chapterClips` stays `[]` and
   * native playback is unchanged; a native-parity follow-up must opt in explicitly. */
  syntheticChapters: boolean;
};

/** A track's id: its file's library-relative path, keyed by its library (path is the
 * identity, so the id names the same file in every order the book's files can take). */
export const trackIdOf = (libraryId: number, relPath: string): string => `${libraryId}:${relPath}`;

/** The index of the track with this id in `queue`, else -1: a place kept by its file
 * (`trackIdOf`) read through the order the book's files are in now. Shared by the adoption of
 * the playback service's book (`adoptLoaded`) and the car's kept bookmarks. */
export function trackIndexById(queue: Pick<BookQueue, 'tracks'>, id: string | undefined): number {
  return queue.tracks.findIndex((t) => t.id === id);
}

/** Whether `queue` lacks the book's last file, `endsBefore` (`DownloadManifest.endsBefore`, set for
 * a download without it): its end is then a pause, never the book's (D3, fe#185). */
export const endsBeforeBook = (
  queue: Pick<BookQueue, 'tracks'>,
  libraryId: number,
  endsBefore: string | undefined,
): boolean => !!endsBefore && trackIndexById(queue, trackIdOf(libraryId, endsBefore)) < 0;

/** Whether whole-book `position` is in what `queue` plays: false past the downloaded part of a
 * `partial` queue, which can only land it at that part's end, and past the start of its first file
 * of unknown length, from where whole-book seconds no longer tell the file. */
export function holdsPlace(
  queue: { partial?: BookQueue['partial']; tracks: readonly { duration?: number }[] },
  position: number,
): boolean {
  if (!queue.partial) return true;
  let end = 0;
  for (const { duration } of queue.tracks) {
    if (!duration) break;
    end += duration;
  }
  return position <= end;
}

/** Default chapter length (seconds) used to synthesize markers for a long,
 * chapterless single-file book. Overridable per call (a user setting). */
export const DEFAULT_VIRTUAL_CHAPTER_INTERVAL = 30 * 60;

/** Treat within 5 s of the end as finished (also where the credits' Play now finishes the
 * playing book rather than leaving it unfinished, and where a scrub never lands,
 * `scrubGuard`). */
export const FINISHED_TOLERANCE = 5;

/** Whether a place is within `FINISHED_TOLERANCE` of the whole book's end, by whole-book seconds
 * alone (a place with a queue to read goes through `queueEndsBook`). Never at the end of a queue
 * that ends before its book (`partial`, D3). */
export function placeEndsBook(position: number, duration: number, partial: boolean): boolean {
  return !partial && duration > 0 && position >= duration - FINISHED_TOLERANCE;
}

/** Is a place in `queue` the book's end? Only where the end can be told from its file
 * (`bookEndReachable`); else the book finishes by the engine's own end. The watches'
 * `Timeline.atEnd`; shared cases: timeline-ties.json `resume`. */
export function queueEndsBook(
  queue: Pick<BookQueue, 'tracks' | 'total' | 'partial'>,
  at: FilePlaceAt,
): boolean {
  return (
    placeEndsBook(at.position, queue.total, !!queue.partial) &&
    bookEndReachable(queue, at.trackIndex)
  );
}

/** The book's length for a percent heard: the queue's, but a partial queue's is the book's on
 * its server when known (0 there is unknown, so the queue's). */
export const bookLengthOf = (queue: Pick<BookQueue, 'total' | 'partial'>): number =>
  queue.partial?.bookDuration || queue.total;

/** A queue's files' lengths as the server measured them (`PlaybackTrack.duration`). */
type FileLengths = { tracks: readonly { duration?: number }[] };

/** File `trackIndex`'s server length, 0 when unknown. */
const serverLength = (queue: FileLengths, trackIndex: number) =>
  queue.tracks[trackIndex]?.duration ?? 0;

/** File `i`'s length on the whole-book timeline (the last runs to `total`), 0 when the server
 * lists none: a chapter end inside an unsized last file raises the total, and is still no
 * length of that file. */
const timelineLength = (
  queue: FileLengths & { offsets: readonly number[]; total: number },
  i: number,
): number =>
  serverLength(queue, i) > 0 ? (queue.offsets[i + 1] ?? queue.total) - queue.offsets[i] : 0;

/** A file's length as the player reads it: the engine's, unless the server measured the file
 * and the engine's is unknown or more than `FINISHED_TOLERANCE` shorter, then the server's. An
 * engine can measure a file far short: Android's Media3 took a VBR MP3 with no seek header for a
 * fifth of its length, from its first frame, and the server's length is the one the whole-book
 * timeline (`offsets`), the chapters and the finish are built on. */
export function fileDurationOf(queue: FileLengths, trackIndex: number, engine: number): number {
  const server = serverLength(queue, trackIndex);
  if (!(server > 0)) return engine;
  return engine > server - FINISHED_TOLERANCE ? engine : server;
}

/** Is `position` in file `trackIndex` short of that file's end, as the server measured it, by
 * more than `FINISHED_TOLERANCE`? False when the server has no length for the file. */
export function shortOfFileEnd(queue: FileLengths, trackIndex: number, position: number): boolean {
  const length = serverLength(queue, trackIndex);
  return length > 0 && Number.isFinite(position) && position < length - FINISHED_TOLERANCE;
}

/** Did the engine's end of the media come before the book's: on a file before the last, or
 * short of the last file's end (`shortOfFileEnd`)? An engine put past the end of a last file it
 * measured short ends there at once, and that end must not finish the book (the store's
 * `engineFault`; an end after playing on is the book's all the same). */
export function endsShortOfBook(queue: FileLengths, trackIndex: number, position: number): boolean {
  const last = queue.tracks.length - 1;
  return trackIndex < last || shortOfFileEnd(queue, last, position);
}

/** One distinct audio file of a book, in play order. */
export type FileSpec = { path: string; duration: number; size: number };

/**
 * The distinct audio files that make up a book, in play order - the single
 * source of truth for both playback (`buildBookQueue`) and offline downloads, so
 * a download writes the files in play order (a later start can play the same files
 * in another; the chapters say which: `adoptStartedChapters` in the downloads store).
 * Prefers an explicit file list; falls back to the files referenced by the chapters;
 * finally the book path itself. This must never resolve to a folder path.
 */
export function bookFileSpecs(book: Book, chapterData?: ChaptersResponse): FileSpec[] {
  const files = bookFileList(book, chapterData);
  if (files.length > 0) return filesInOrder(files);
  const rawChapters = chapterData?.chapters ?? book.chapters ?? [];
  if (rawChapters.length > 0) {
    return distinctFilesFromChapters(rawChapters).map((s) => ({ ...s, size: 0 }));
  }
  return [{ path: book.rel_path, duration: book.duration, size: book.size }];
}

/** A server's file list in play order. */
export function filesInOrder(files: readonly BookFile[]): FileSpec[] {
  return [...files]
    .sort((a, b) => a.seq - b.seq)
    .map((f) => ({ path: f.rel_path, duration: f.duration, size: f.size }));
}

/** The server's file list for a book (the chapters response's, else the book's), `[]` when
 * neither has one: `bookFileSpecs` then estimates the files from the chapters. */
function bookFileList(book: Book, chapterData?: ChaptersResponse) {
  return chapterData?.files?.length ? chapterData.files : (book.files ?? []);
}

/**
 * Whole-book start offset (seconds) of a chapter: the summed duration of the
 * files that precede it plus its in-file `start`. Located by `file_path` (with a
 * `file_index` fallback) so a non-sequential `file_index` can't misplace a
 * chapter. The screens' chapter starts (`chapterStartsOf`); the playback queue reads the
 * same sum from its offsets (`buildBookQueue`), so both agree on the timeline (the
 * server's `book_offset` is unreliable for some on-demand-indexed books - it comes back
 * 0 for every chapter).
 */
export function chapterBookOffset(
  files: { path: string; duration: number }[],
  ch: { file_index: number; file_path: string; start: number },
): number {
  const upto = fileIndexOf(files, ch);
  let acc = 0;
  for (let i = 0; i < upto && i < files.length; i++) {
    acc += files[i].duration > 0 ? files[i].duration : 0;
  }
  return acc + ch.start;
}

/** Index of the file a chapter plays from, within `specs`. Resolves by `file_path`
 * first (a non-sequential `file_index` can't misplace it), falling back to a valid
 * `file_index`; -1 when neither maps. */
function fileIndexOf(
  specs: readonly { path: string }[],
  ch: Pick<Chapter, 'file_index' | 'file_path'>,
): number {
  const byPath = specs.findIndex((s) => s.path === ch.file_path);
  if (byPath >= 0) return byPath;
  return ch.file_index >= 0 && ch.file_index < specs.length ? ch.file_index : -1;
}

/**
 * Per-chapter clips for the native engine to turn into clipped media items, so the
 * Android lock screen gets a chapter-relative scrubber and prev/next-chapter buttons.
 * Each chapter maps to `(fileIndex, [startInFile, endInFile])`; the LAST chapter in a
 * file clips "to end" (`endInFile = 0`) so an inaccurate final `end` can't cut off the
 * file's tail. Returns `[]` when there are 0 or 1 chapters (the engine then plays one
 * item per file - today's behavior), or if any chapter can't be mapped to a file (so a
 * partial/broken clip queue never strands playback - fall back to file mode).
 */
export function buildChapterClips(specs: FileSpec[], chapters: Chapter[]): PlaybackChapter[] {
  if (chapters.length <= 1) return [];
  // The native playlist plays in file order even when tied markers arrive out of order.
  // A stable sort keeps the chapter sequence within each file.
  const ordered = chapters
    .map((ch) => ({ ch, fileIndex: fileIndexOf(specs, ch) }))
    .sort((a, b) => a.fileIndex - b.fileIndex);
  const clips: PlaybackChapter[] = [];
  const coveredFiles = new Set<number>();
  for (let i = 0; i < ordered.length; i++) {
    const { ch, fileIndex } = ordered[i];
    if (fileIndex < 0) return []; // unmappable chapter → safe fallback to file mode
    const lastInFile = ordered[i + 1]?.fileIndex !== fileIndex;
    // A non-final in-file chapter with a non-positive span has unusable clip bounds:
    // endInFile <= 0 is read by the native layer as "to end of file", so this clip
    // would swallow the rest of the file and the following clips would replay it. Bad
    // metadata like this → bail to safe file mode rather than a broken clip queue.
    if (!lastInFile && ch.end <= ch.start) return [];
    clips.push({
      fileIndex,
      startInFile: Math.max(0, ch.start),
      endInFile: lastInFile ? 0 : Math.max(0, ch.end),
      title: ch.title,
    });
    coveredFiles.add(fileIndex);
  }
  // Every file must be covered by at least one chapter. An uncovered file's positions
  // would fall through the native fileToItem fallback into a different file's clip, so
  // a specs/chapters mismatch → safe file mode.
  if (coveredFiles.size !== specs.length) return [];
  return clips;
}

/**
 * Evenly-spaced virtual chapters for a long, chapterless single-file book, so
 * prev/next-chapter and the chapter-relative seek bar have somewhere to go. Returns
 * `ceil(total / interval)` chapters over the one file; the last ends exactly at
 * `total` (the `ceil` + `min` avoids a zero-length trailing chapter on an exact
 * multiple). Returns `[]` below `interval * 1.5` (splitting adds no value) - callers
 * also gate, but self-guarding keeps this directly testable. `title: ''` renders as
 * "Chapter N" via the existing i18n fallback. These are never passed to
 * `buildChapterClips`, so they don't change native playback (see `BookQueue`).
 */
export function synthesizeChapters(
  filePath: string,
  total: number,
  interval: number = DEFAULT_VIRTUAL_CHAPTER_INTERVAL,
): Chapter[] {
  if (interval <= 0 || total <= interval * 1.5) return [];
  const count = Math.ceil(total / interval);
  const chapters: Chapter[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * interval;
    chapters.push({
      index: i,
      title: '',
      file_index: 0,
      file_path: filePath,
      start,
      end: Math.min(start + interval, total),
      book_offset: start,
    });
  }
  return chapters;
}

/**
 * Build the playable queue for a book. Each distinct audio file becomes one
 * track; chapters are markers laid over the whole-book timeline. A single
 * chaptered m4b yields one track with several chapters; a folder of mp3 parts
 * yields one track per file - both render identically downstream. When `local`
 * is supplied (the book is downloaded), each file's track points at its local
 * `file://` uri instead of the server stream.
 *
 * A long single file with no real chapters gets evenly-spaced synthetic chapters
 * (`virtualChapterInterval`, default 30 min) so chapter navigation works; those
 * synthetic chapters are kept out of `chapterClips` so native playback is unchanged.
 *
 * `api` may be null: a fully-downloaded book plays entirely from `local` files, so it can
 * be built with no server client (its connection may be gone, e.g. a token that failed to
 * hydrate). Every server-derived value - stream URLs, auth headers, the remote cover - is
 * only reached for a track WITHOUT a local file, which a downloaded book never has.
 *
 * `transcode` (web only, decided by the caller - see `playback/transcode.ts`) streams
 * every non-local file through the server's transcoder: the url carries `transcode=1`
 * and the track is flagged `transcoded` so the web engine seeks by re-requesting. A
 * local file is never transcoded.
 */
export function buildBookQueue(
  api: ApiClient | null,
  libraryId: number,
  book: Book,
  chapterData?: ChaptersResponse,
  local?: { files: Map<string, string>; artwork?: string },
  virtualChapterInterval: number = DEFAULT_VIRTUAL_CHAPTER_INTERVAL,
  transcode = false,
  receiverFiles?: string[],
): BookQueue {
  // Native engines authenticate via headers; web embeds the token in the URL. No client
  // (offline downloaded book) => no headers needed, since every track is a local file.
  const headers = api && Platform.OS !== 'web' ? api.authHeaders() : undefined;
  const artwork = local?.artwork ?? api?.coverUrl(libraryId, book.rel_path);

  const rawChapters = chapterData?.chapters ?? book.chapters ?? [];
  const original = bookFileSpecs(book, chapterData);
  let specs = original;
  // A receiver can report just its cached items. Rebuild the timeline only when every
  // file is known. Sparse reports still identify the current track by its own path.
  if (
    receiverFiles?.length === original.length &&
    receiverFiles.some((p, i) => p !== original[i].path)
  ) {
    const byPath = new Map(original.map((spec) => [spec.path, spec]));
    const ordered = receiverFiles.map((path) => byPath.get(path));
    if (
      ordered.every((spec): spec is FileSpec => !!spec) &&
      new Set(ordered).size === original.length
    ) {
      specs = ordered;
    }
  }

  const tracks: PlaybackTrack[] = specs.map((s) => {
    const localUri = local?.files.get(s.path);
    const transcoded = transcode && !localUri && !!api;
    return {
      id: trackIdOf(libraryId, s.path),
      // A downloaded book has a local uri for every file; the `api?.streamUrl` fallback is
      // only for streaming (api present). The final `?? ''` is unreachable for a book the
      // caller vetted as playable (downloaded => all-local, or streaming => api present).
      url: localUri ?? (api ? streamUrlOf(api, libraryId, s.path, transcoded) : ''),
      headers: localUri ? undefined : headers,
      title: book.title,
      album: book.series || book.title,
      artist: book.author || book.narrator || '',
      artwork,
      duration: s.duration > 0 ? s.duration : undefined,
      // Only present when set, so a direct stream's track is exactly what it always was.
      ...(transcoded ? { transcoded: true } : {}),
      ...(localUri ? { local: true } : {}),
    };
  });

  const offsets = fileStartsOf(specs);
  const acc = (offsets.at(-1) ?? 0) + knownLength(specs.at(-1));

  // Recompute each chapter's whole-book offset from our own file durations +
  // the in-file start (its file by `fileIndexOf`). The server's book_offset is
  // unreliable for some on-demand indexed books (comes back 0 for every
  // chapter), which otherwise makes chapter detection resolve to the last one.
  const chapters: Chapter[] = rawChapters.map((ch) => {
    const file =
      specs === original
        ? fileIndexOf(specs, ch)
        : specs.indexOf(original[fileIndexOf(original, ch)]);
    return {
      ...ch,
      file_index: file,
      file_path: specs[file]?.path ?? ch.file_path,
      book_offset: toBookPosition(offsets, file, ch.start),
    };
  });

  if (specs !== original) {
    chapters.sort((a, b) => a.file_index - b.file_index || a.start - b.start);
    chapters.forEach((ch, index) => {
      ch.index = index;
    });
  }

  // total: prefer the book duration, else the summed file durations, else the
  // furthest chapter end on the book timeline (handles duration === 0 metadata).
  const furthestEnd = chapters.reduce((max, ch) => Math.max(max, chapterEndPosition(ch)), 0);
  const total = Math.max(book.duration > 0 ? book.duration : 0, acc, furthestEnd);
  const estimated = bookFileList(book, chapterData).length === 0 && rawChapters.length > 0;
  const audio = !estimated && specs.every((s) => s.duration > 0) ? acc : 0;

  // Clips come from the REAL chapters (empty/singleton here → `[]`); computing them
  // before synthesizing is what keeps native playback unchanged for these books.
  const chapterClips = buildChapterClips(specs, chapters);

  // A long single file with no usable chapters (0, or a lone whole-book chapter) has
  // one segment boundary at 0 → nowhere to skip forward, and "back" restarts. Overlay
  // evenly-spaced virtual chapters so navigation works. `synthesizeChapters` owns the
  // "long enough to bother" threshold, so `syntheticChapters` is derived from whether it
  // actually produced any - one source of truth (no threshold to keep in sync), and the
  // flag can never claim markers that don't exist (e.g. a 0/negative interval). Multi-
  // file books already have per-file offsets as boundaries, so they're left alone.
  const synthetic =
    specs.length === 1 && chapters.length <= 1
      ? synthesizeChapters(specs[0].path, total, virtualChapterInterval)
      : [];
  const finalChapters = synthetic.length > 0 ? synthetic : chapters;

  return {
    tracks,
    offsets,
    total,
    audio,
    chapters: finalChapters,
    chapterClips,
    syntheticChapters: synthetic.length > 0,
  };
}

/** A streamed file's url: through the transcoder when the track is `transcoded`. */
function streamUrlOf(api: ApiClient, libraryId: number, path: string, transcoded?: boolean) {
  return transcoded
    ? api.streamUrl(libraryId, path, false, { transcode: true })
    : api.streamUrl(libraryId, path);
}

/** The same files in the same order (a track's id is its file's path). */
export const sameTrackOrder = (a: PlaybackTrack[], b: PlaybackTrack[]) =>
  a.length === b.length && a.every((t, i) => t.id === b[i].id);

/** The address without its query (the media token rides in it). */
const addressOf = (url: string) => url.split('?')[0];

/**
 * A loaded queue's `tracks` with each one the server streams addressed through `api` as it
 * is now, as `buildBookQueue` would address it: the url (a transcoded one still transcoded)
 * and, on native, the headers carry a re-pair's new token, and so does the server's cover. A
 * downloaded file (`local`) and its cover stay. The ids and the order stay, so a place in
 * the queue reads the same. Null when nothing changes (no client, the same token), so a
 * caller swaps nothing in. When replacing a download, address its files and cover too.
 */
export function restreamTracks(
  tracks: PlaybackTrack[],
  api: ApiClient | null,
  libraryId: number,
  bookPath: string,
  removedDownload?: { transcode: boolean },
): PlaybackTrack[] | null {
  if (!api) return null;
  const headers = Platform.OS !== 'web' ? api.authHeaders() : undefined;
  const headersKey = JSON.stringify(headers ?? null);
  const cover = api.coverUrl(libraryId, bookPath);
  const coverAddress = addressOf(cover);
  const prefix = `${libraryId}:`;
  let changed = false;
  const next = tracks.map((t) => {
    if ((t.local && !removedDownload) || !t.id.startsWith(prefix)) return t;
    const transcoded = removedDownload ? removedDownload.transcode : t.transcoded;
    const url = streamUrlOf(api, libraryId, t.id.slice(prefix.length), transcoded);
    const artwork =
      removedDownload || (t.artwork !== undefined && addressOf(t.artwork) === coverAddress)
        ? cover
        : t.artwork;
    const sameHeaders = JSON.stringify(t.headers ?? null) === headersKey;
    if (!t.local && url === t.url && artwork === t.artwork && sameHeaders) return t;
    changed = true;
    return { ...t, url, headers, artwork, local: undefined, transcoded: transcoded || undefined };
  });
  return changed ? next : null;
}

/** `restreamTracks` into `queue` in place (every check of a start or a swap compares the
 * queue by identity); the new tracks, or null when nothing changed. */
export function restreamQueue(
  queue: BookQueue,
  api: ApiClient | null,
  libraryId: number,
  bookPath: string,
): PlaybackTrack[] | null {
  const tracks = restreamTracks(queue.tracks, api, libraryId, bookPath);
  if (tracks) queue.tracks = tracks;
  return tracks;
}

/** Distinct audio files referenced by a book's chapters, in play order, with a
 * per-file duration estimated from the largest chapter end within it. */
function distinctFilesFromChapters(chapters: Chapter[]): { path: string; duration: number }[] {
  const order: string[] = [];
  const durations = new Map<string, number>();
  for (const ch of chapters) {
    if (!order.includes(ch.file_path)) order.push(ch.file_path);
    durations.set(ch.file_path, Math.max(durations.get(ch.file_path) ?? 0, ch.end));
  }
  return order.map((path) => ({ path, duration: durations.get(path) ?? 0 }));
}

/** Index at the greatest start at or before a place. Equal starts keep the first in list
 * order unless `winsTie(item, over)` says a later one takes it (`tiedMarkerWins`). Chapter
 * offsets can repeat on either side of a later start when durations are unknown, so the
 * next row need not be the next boundary. */
export function indexAtOffset<T>(
  items: readonly T[],
  position: number,
  offsetOf: (item: T) => number,
  winsTie?: (item: T, over: T) => boolean,
): number {
  let index = -1;
  let start = -Infinity;
  for (let i = 0; i < items.length; i++) {
    const offset = offsetOf(items[i]);
    if (!(offset <= position)) continue;
    if (
      index < 0 ||
      offset > start ||
      (offset === start && winsTie !== undefined && winsTie(items[i], items[index]))
    ) {
      index = i;
      start = offset;
    }
  }
  return index;
}

/** The tie rule for markers at one start: the first in book file order (`file`, negative
 * when unknown: after every known file); within one file a marker with length over one of
 * none (a duplicated marker before the real chapter, which is the one playing); else list
 * order. A zero-length marker alone at its start is not a tie and stays the current one. */
export function tiedMarkerWins(
  a: { file: number; length: number },
  b: { file: number; length: number },
): boolean {
  const fa = a.file < 0 ? Infinity : a.file;
  const fb = b.file < 0 ? Infinity : b.file;
  return fa < fb || (fa === fb && a.length > 0 && !(b.length > 0));
}

const chapterTieKey = (ch: Chapter) => ({ file: ch.file_index, length: ch.end - ch.start });
const chapterWinsTie = (a: Chapter, b: Chapter) =>
  tiedMarkerWins(chapterTieKey(a), chapterTieKey(b));

/**
 * Map a whole-book position to (trackIndex, positionInTrack).
 *
 * Tracks that share an offset (each one before the last of them has no known length: a
 * server with no prober, or a VBR MP3 with no header, reports 0) resolve to the FIRST of
 * them: its length is unknown, not zero, so the book's start is its first file, never the
 * last (fe#324). A caller that knows which file the place is in (the playing one, a
 * chapter's) names it as `prefer`: among the tracks sharing the offset it is that one.
 */
export function locate(
  offsets: readonly number[],
  bookPosition: number,
  prefer?: number,
): { index: number; positionInTrack: number } {
  let index = Math.max(
    0,
    indexAtOffset(offsets, bookPosition, (offset) => offset),
  );
  if (
    prefer !== undefined &&
    prefer > index &&
    prefer < offsets.length &&
    offsets[prefer] === offsets[index]
  )
    index = prefer;
  return { index, positionInTrack: Math.max(0, bookPosition - (offsets[index] ?? 0)) };
}

/** The audio file (its rel path) of the track at `index`, from its id (`trackIdOf`). */
export function fileOf(
  np: { libraryId: number; queue: Pick<BookQueue, 'tracks'> },
  index: number,
): string | undefined {
  const id = np.queue.tracks?.[index]?.id;
  const prefix = `${np.libraryId}:`;
  return id?.startsWith(prefix) ? id.slice(prefix.length) : undefined;
}

/** A saved place by its file (`file`: its rel path, `pos` seconds into it) in the order
 * `queue` plays now, never past the file's end; null when the queue has no such file. */
export function filePlaceIn(
  queue: Pick<BookQueue, 'tracks' | 'offsets' | 'total'>,
  libraryId: number,
  file: string,
  pos: number,
): { index: number; positionInTrack: number } | null {
  const index = trackIndexById(queue, trackIdOf(libraryId, file));
  if (index < 0) return null;
  const length = timelineLength(queue, index);
  // A chapter tap carries its raw in-file start, which bad metadata can put below 0.
  const at = Math.max(0, pos);
  return { index, positionInTrack: length > 0 ? Math.min(at, length) : at };
}

/** Prefer the named file in the actual queue. If it is absent, the whole-book seconds
 * resolve to the first of any tied tracks. */
export function locateBookPlace(
  queue: Pick<BookQueue, 'tracks' | 'offsets' | 'total'>,
  libraryId: number,
  position: number,
  file?: FilePlace,
) {
  return (
    (file && filePlaceIn(queue, libraryId, file.path, file.pos)) ?? locate(queue.offsets, position)
  );
}

/** Each file's whole-book start, in play order: the lengths before it summed (a file of
 * unknown length, 0, adds none, so the file after it shares its start). */
export function fileStartsOf(files: readonly { duration: number }[]): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const f of files) {
    starts.push(at);
    at += knownLength(f);
  }
  return starts;
}

/** A file's length on the whole-book timeline: 0 when unknown. */
const knownLength = (f: { duration: number } | undefined): number =>
  f && f.duration > 0 ? f.duration : 0;

/** Do files share a whole-book start (one of unknown length before the next)? Then
 * whole-book seconds do not order places in different files: a file of unknown length plays
 * on past the next one's start. */
export const hasTiedFiles = (offsets: readonly number[]): boolean =>
  offsets.some((o, i) => i > 0 && o === offsets[i - 1]);

/** Does every file from `a` up to (not including) `b`, or from `b` up to `a`, have a known
 * length? Then whole-book seconds order places in the two files. */
function lengthsKnownBetween(offsets: readonly number[], a: number, b: number): boolean {
  for (let i = Math.min(a, b); i < Math.max(a, b); i++) {
    if (!(offsets[i + 1] > offsets[i])) return false;
  }
  return true;
}

/** A place on the whole-book timeline with the file it is in (the resume floor's shape). */
export type FilePlaceAt = { position: number; trackIndex: number };

/**
 * How far `place` is behind `mark` in play order, seconds (negative: ahead of it). Whole-book
 * seconds within one file, or between files whose lengths are all known; across a file of
 * unknown length the seconds say nothing, so the file order alone does: a later file is
 * ahead (`-Infinity`), an earlier one behind (`Infinity`). The resume floor's measure. A file
 * index outside the queue has no place in its order: whole-book seconds, so a report naming
 * one is never ahead of the floor by its index alone.
 */
export function placeBehind(
  offsets: readonly number[],
  place: FilePlaceAt,
  mark: FilePlaceAt,
): number {
  const inQueue = (i: number) => i >= 0 && i < offsets.length;
  if (
    place.trackIndex === mark.trackIndex ||
    !inQueue(place.trackIndex) ||
    !inQueue(mark.trackIndex) ||
    lengthsKnownBetween(offsets, place.trackIndex, mark.trackIndex)
  ) {
    return mark.position - place.position;
  }
  return place.trackIndex > mark.trackIndex ? -Infinity : Infinity;
}

/** This near a file's start (seconds) a skip back leaves it even when the length of the file
 * before is unknown: the native skip's rule (`TransportReports.atStart`, `SkipPlace.AT_START_MS`). */
const AT_FILE_START_S = 1;

/**
 * Where a skip of `delta` seconds from second `position` of file `trackIndex` lands, in play
 * order. Across files of known length it is the whole-book skip (held to the book's ends); a
 * file of unknown length is never skipped over: forward the place stays in it (it plays on
 * past the next file's start), and back it stops at the start of the file after it, or, from
 * that start, goes to its start, so no press is stuck there (fe#724).
 */
export function skipPlace(
  queue: FileLengths & { offsets: readonly number[]; total: number },
  trackIndex: number,
  position: number,
  delta: number,
): { index: number; positionInTrack: number } {
  const last = queue.offsets.length - 1;
  const lengthOf = (i: number) => timelineLength(queue, i);
  const from = Math.max(0, Math.min(trackIndex, last));
  let index = from;
  let at = position + delta;
  while (at < 0 && index > 0) {
    const before = lengthOf(index - 1);
    if (!(before > 0)) {
      const leaves = index === from && position <= AT_FILE_START_S;
      return { index: leaves ? index - 1 : index, positionInTrack: 0 };
    }
    index--;
    at += before;
  }
  if (at < 0) return { index, positionInTrack: 0 };
  while (index < last && lengthOf(index) > 0 && at >= lengthOf(index)) {
    at -= lengthOf(index);
    index++;
  }
  const length = lengthOf(index);
  return { index, positionInTrack: index === last && length > 0 ? Math.min(at, length) : at };
}

/**
 * Which chapter ends a stop can be told at by whole-book seconds from a place in file
 * `trackIndex` (the sleep timer's end of chapter), or undefined for every end: files share no
 * start (or the place is not known). Where files share a start, only the end of a chapter with
 * a length of its own, in the playing file or in a later file with every length up to it
 * known. Any other end falls somewhere inside a file of unknown length on the whole-book
 * timeline (or is no end: a chapter of no length there runs to its file's unknown end), and a
 * stop there would be mid-file.
 */
export function endsReachableFrom(
  offsets: readonly number[] | undefined,
  trackIndex: number | undefined,
): ((chapter: Pick<Chapter, 'file_index' | 'start' | 'end'>) => boolean) | undefined {
  if (!offsets || trackIndex === undefined || !hasTiedFiles(offsets)) return undefined;
  return (chapter) => {
    const file = chapter.file_index;
    return (
      chapter.end > chapter.start &&
      (file === trackIndex ||
        (file > trackIndex &&
          file < offsets.length &&
          lengthsKnownBetween(offsets, trackIndex, file)))
    );
  };
}

/** Can the end of the book be told by whole-book seconds from a place in file `trackIndex`? Only
 * when the server lists a length for every file from it to the last, whether or not files share
 * a start: with the last file's unknown, the book's total is that file's start (or a chapter end
 * inside it). False for a file the queue lacks (-1). */
export function bookEndReachable(queue: FileLengths, trackIndex: number): boolean {
  return (
    trackIndex >= 0 &&
    trackIndex < queue.tracks.length &&
    queue.tracks.every((_, i) => i < trackIndex || serverLength(queue, i) > 0)
  );
}

/** Map (trackIndex, positionInTrack) back to a whole-book position. */
export function toBookPosition(offsets: number[], index: number, positionInTrack: number): number {
  return (offsets[index] ?? 0) + positionInTrack;
}

/**
 * Whole-book position (seconds) at which a chapter ends: where it starts on the book
 * timeline plus its own span in its file. One definition, used by the queue's total, the
 * sleep sheet's countdown list and the sleep timer's "one more chapter" retarget - if
 * this formula ever changes, those must not be able to disagree about where a chapter
 * ends. `Math.max(0, ...)` because bad metadata can put `end` before `start`.
 */
export function chapterEndPosition(ch: Chapter): number {
  return ch.book_offset + Math.max(0, ch.end - ch.start);
}

/**
 * The chapter active at a given whole-book position (the first chapter before any).
 *
 * A known playing file disambiguates overlapping chapter timelines in different files.
 * Without it, tied chapters follow the book's file order and then their order in the file
 * (`tiedMarkerWins`: a marker of no length yields to the chapter starting with it).
 */
export function chapterAt(
  chapters: Chapter[],
  bookPosition: number,
  playing?: (filePath: string) => boolean,
): Chapter | null {
  if (playing) {
    const own = indexAtOffset(
      chapters,
      bookPosition,
      (ch) => (playing(ch.file_path) ? ch.book_offset : NaN),
      chapterWinsTie,
    );
    if (own >= 0) return chapters[own];
  }
  const index = indexAtOffset(chapters, bookPosition, (ch) => ch.book_offset, chapterWinsTie);
  return chapters[Math.max(0, index)] ?? null;
}

export type ChapterCountdown = {
  chapter: Chapter;
  /** Whole-book position (seconds) of this chapter's end. */
  endPosition: number;
  /** Wall-clock seconds from `bookPosition` until this chapter's end, i.e.
   * content-seconds remaining divided by the playback `rate`. */
  untilEnd: number;
};

/**
 * The current chapter and the ones after it, each annotated with the whole-book
 * position of its end and the time from `bookPosition` until that end - drives
 * the sleep timer's "end of chapter" picker. The first entry is always the
 * current chapter (the time left in it). Returns [] when there are no chapters.
 *
 * `untilEnd` is wall-clock time, so `rate` (the current playback speed) scales it:
 * at 2x, an hour of content is 30 minutes of real listening. This keeps the
 * countdowns - and the `maxSeconds` window - honest about how long until sleep.
 *
 * `limit` bounds how many options to show so the list spans a useful range of
 * upcoming chapters: keep chapters until one's countdown passes `maxSeconds`
 * (that chapter is the last kept, so the list always crosses the threshold rather
 * than stopping just short), but never fewer than `minCount`.
 *
 * `playing` names the file playing, as `chapterAt` takes it: among chapters sharing a
 * start, the current one is the player's, so "this chapter" is the one its heading names.
 */
export function chapterCountdowns(
  chapters: Chapter[],
  bookPosition: number,
  limit?: { minCount: number; maxSeconds: number },
  rate = 1,
  playing?: (filePath: string) => boolean,
): ChapterCountdown[] {
  if (chapters.length === 0) return [];
  const current = chapterAt(chapters, bookPosition, playing);
  const from = current ? chapters.indexOf(current) : 0;
  const list = chapters.slice(Math.max(0, from)).map((ch) => {
    const endPosition = chapterEndPosition(ch);
    return {
      chapter: ch,
      endPosition,
      untilEnd: wallClockSeconds(endPosition - bookPosition, rate),
    };
  });
  if (!limit) return list;
  // First chapter whose countdown passes the threshold, kept inclusively as the
  // last entry; if none pass, keep them all. Then never show fewer than minCount.
  const firstOver = list.findIndex((c) => c.untilEnd > limit.maxSeconds);
  const count = Math.max(limit.minCount, firstOver < 0 ? list.length : firstOver + 1);
  return list.slice(0, count);
}

/**
 * The NEAREST chapter end more than `minSeconds` of WALL CLOCK ahead of `bookPosition`
 * (so `rate` scales it, exactly as in `chapterCountdowns`), or null when no chapter
 * qualifies. Drives the sleep timer's end-of-chapter target: `minSeconds` is what makes a
 * shake during the last seconds of a chapter mean the NEXT chapter, because the chapter
 * about to end IS the boundary the timer was already stopping at.
 *
 * "Nearest qualifying end", not "first qualifying array element": it must not assume the
 * chapters are in ascending order of position, because nothing guarantees they are.
 * `buildBookQueue` recomputes every `book_offset` from its file (`fileIndexOf`), whose
 * `file_index` fallback degrades to 0 preceding files for an out-of-range index - so
 * stale or duplicated chapter metadata yields ends that are not monotonic. Reading the
 * array order as position order there would let this disagree with `chapterCountdowns`
 * (which locates the current chapter with `chapterAt` and slices from it), i.e. let the
 * boundary a shake retargets differ from the list the sheet shows - and, with a
 * whole-book-length entry early in the array, arm a timer hours long.
 *
 * The full scan that costs is still cheaper than `chapterCountdowns`, which allocates an
 * annotated entry per remaining chapter; this keeps one. It shares this file's
 * `chapterEndPosition` and `wallClockSeconds` with that list, so the two can only ever
 * agree about where a chapter ends and how far away that is.
 */
export function nextChapterEnd(
  chapters: Chapter[],
  bookPosition: number,
  rate: number,
  minSeconds: number,
  /** Only ends this says a stop can be told at (`endsReachableFrom` the playing file). */
  reachable?: (chapter: Chapter) => boolean,
): ChapterCountdown | null {
  let nearest: ChapterCountdown | null = null;
  for (const chapter of chapters) {
    if (reachable && !reachable(chapter)) continue;
    const endPosition = chapterEndPosition(chapter);
    const untilEnd = wallClockSeconds(endPosition - bookPosition, rate);
    if (untilEnd > minSeconds && (nearest === null || endPosition < nearest.endPosition)) {
      nearest = { chapter, endPosition, untilEnd };
    }
  }
  return nearest;
}
