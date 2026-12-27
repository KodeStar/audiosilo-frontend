import type { Book, ChaptersResponse } from '@/api/types';

export type DownloadStatus = 'queued' | 'downloading' | 'downloaded' | 'error';

/** A downloaded audio file: the book-relative path mapped to its local file:// uri.
 * `bytes` is what the file came to (the size the book lists when the engine reported none;
 * absent on entries saved before it was recorded). */
export type DownloadedFile = { relPath: string; localUri: string; bytes?: number };

/** Why a download stopped (`classifyDownloadError`), so the UI can say what went wrong
 * in the reader's language instead of echoing an engine message.
 * - `network`: the server stopped answering mid-transfer (or never answered);
 * - `server`: it answered with an HTTP error (`status`);
 * - `storage`: this device or browser ran out of room;
 * - `unservable`: saved, but the web service worker can't play it offline yet;
 * - `removed`: the server's connection was removed while it waited;
 * - `interrupted`: the app closed (or was killed) before it finished;
 * - `missing`: it had finished, but some of its files are gone from the device (a launch
 *   found them missing, `reviveEntry`); the rest are kept and Retry fetches the gone ones;
 * - `serverFetch`: a podcast episode its server could not fetch (or can't now), `code` says
 *   why (the server's safe code, `fetchReasonKey`); Retry asks the server to fetch it again;
 * - `unknown`: anything else. */
export type DownloadFailure = {
  kind:
    | 'network'
    | 'server'
    | 'storage'
    | 'unservable'
    | 'removed'
    | 'interrupted'
    | 'missing'
    | 'serverFetch'
    /** An episode's wait its server ended by refusing the listener: signed out (a 401) or
     * no access (`accessRefusal`). Nothing of it was downloaded. */
    | 'signedOut'
    | 'noAccess'
    | 'unknown';
  status?: number;
  /** With `serverFetch`: the server's code for why (absent when it said none). */
  code?: string;
  /** An episode whose fetch had failed on its server, ended (`signedOut`, `noAccess`, or
   * `interrupted` by a launch with no client) before the listener's Retry of it got through
   * (`DownloadEntry.serverFetch.refetch`): the next Retry asks the server to fetch it again
   * (POST, past its cool-down), as Retry on the `serverFetch` failure would have (fe#280). */
  refetch?: true;
  /** The share of the book (0..1) whose files finished before it stopped: they stay on
   * the device (across a restart, while every one of them is still there), and a retry
   * skips them. */
  kept?: number;
};

/** Who asked for a download: the listener (a button), the automatic download of the
 * book they start (`auto`, under the automatic-download rule), "Keep the next books
 * ready" or "Keep the latest episodes" (`episodes`, fe#279: the only downloads that rule
 * may prune; one the listener asks for too becomes theirs). Only a listener's download
 * lifts a cancel/remove mark from earlier in the session (`isDeclined`); the Downloads page
 * marks keep-ahead's ("Kept ahead") and the kept episodes ("Kept automatically"), and shows
 * `auto` like the listener's own (it is the book they chose to play). */
export type DownloadOrigin = 'listener' | 'auto' | 'keep-ahead' | 'episodes';

/** Whether a download is on its way (waiting its turn or its server, or transferring). */
export const inProgress = (e: DownloadEntry | undefined): e is DownloadEntry =>
  e?.status === 'queued' || e?.status === 'downloading';

/** Whether a download is one the app planned ahead of any listening (the next books, the
 * latest episodes) rather than one somebody asked for or started: it makes way for the book
 * being started, and one cut short is dropped and planned again, never left to retry. */
export function isPlannedAhead(origin: DownloadOrigin | undefined): boolean {
  return origin === 'keep-ahead' || origin === 'episodes';
}

const TURN: Record<DownloadOrigin, number> = { auto: 0, listener: 1, 'keep-ahead': 2, episodes: 3 };

/** Whose waiting download goes first, lowest first: the book being started, what the
 * listener asked for, the next books, then the latest episodes. */
export const turnOf = (origin: DownloadOrigin | undefined): number => TURN[origin ?? 'listener'];

/** Whether a download (`held`) makes way for one that `asking` wants when there is not room
 * for both: one planned ahead that still waits its turn, for whatever goes before it. Not
 * another tab's (`elsewhere`): this one cannot take its download off its queue. */
export function makesWay(
  held: Pick<DownloadEntry, 'origin' | 'status'>,
  asking: DownloadOrigin,
  elsewhere: boolean,
): boolean {
  return (
    held.status === 'queued' &&
    !elsewhere &&
    isPlannedAhead(held.origin) &&
    turnOf(asking) < turnOf(held.origin)
  );
}

/** What `download` did with a request: `queued` it, or why not - `exists` (already
 * queued, downloading or on the device), `unsupported` (no offline storage here),
 * `transcoded` (web: this browser plays the book through the server's transcoder, so its
 * raw files would not play offline), `declined` (an automatic download of a book the
 * listener cancelled or removed this session, or of a latest episode its server does not
 * hold) or `no-space` (an automatic download that would eat into the reserve). */
export type DownloadOutcome =
  'queued' | 'exists' | 'unsupported' | 'transcoded' | 'declined' | 'no-space';

/**
 * Offline source of truth for a downloaded book - everything the playback layer
 * needs to build the queue and render the player with no network: the book +
 * chapters metadata, the local audio files, and a local cover. `files` is in the order
 * the download wrote them, each saved under its index there (`fileName` in store.ts; a
 * saved file keeps its own name across launches, `storedName`, and across a retry that
 * finds it at another place in the server's list, `retryPlan`), so it never moves; the
 * chapters give the play order (`bookFileSpecs`), which a later start in the server's
 * new order can change (`adoptStartedChapters`).
 */
export type DownloadManifest = {
  book: Book;
  chapters: ChaptersResponse | null;
  files: DownloadedFile[];
  coverUri: string | null;
  /** The book's ebook (`book.epub` beside the audio, Bridge Phase 3b-2), so the reader
   * opens it offline. Absent when the book has none, when it could not be fetched (it is
   * optional, like the cover) and on downloads made before it existed. */
  ebookUri?: string;
  /** The `generated_at` of the book's read-along map, kept beside `book.epub`
   * (`readalong.json`, Bridge Phase 3c, read by name) so the companion's Text tab follows
   * the narration offline: a book whose server answers another one (made again) fetches it
   * again (`startItemRefresh`), and `book` names it. Only with `ebookUri`; absent when
   * the book has none (or a stale one), when it could not be fetched (optional, like the
   * ebook) and on downloads made before it existed. */
  readalongGeneratedAt?: string;
  /** The size in bytes of that map on the device (counted in the entry's `bytes` and
   * `totalBytes`). Absent with no map, and on downloads made before it existed. */
  readalongBytes?: number;
  /** The `generated_at` of a map the download refused (made from another ebook than the one
   * `book.epub` is, fe#193): the same map is not fetched again on every launch
   * (`readalongChange`), a map made again is. Cleared once a map is kept; absent while none
   * was refused. */
  readalongRefused?: string;
  /** The sha256 of the ebook `book.epub` is, as the first map the download kept named it
   * (fe#193): a map made later from another ebook (the server's was replaced) is refused,
   * never kept beside this one, and the server's copy of it never reaches the reader of
   * this download. Kept when the map is dropped (the EPUB stays the same); absent while no
   * map was ever kept. */
  ebookSha256?: string;
  /** The book's last file (its rel path), when the download lacks it: the download ends
   * before the book does (D3, fe#185), so offline its end is a pause, never a finish. A
   * missing earlier file (an intro) is not this: the download still holds the book's end.
   * Set by each server chapters answer for the book (`startChapterRefresh`) and by an
   * adoption whose engine played the book's order (`noteDownloadEnd`); absent when the
   * download holds the book's end, and on downloads made before it existed. */
  endsBefore?: string;
  /** With `endsBefore`: the book's length on its server (seconds, the chapters answer's
   * `duration`), as the answer that said where the book ends gave it. A queue over the
   * download reports it as the book's length (a Sync v2 event's `duration`, a save's), never
   * the shorter downloaded part's, which the server refuses (`duration_mismatch`, more than
   * 10 s off the indexed book's). Absent when not known (an adoption's order only, a
   * download from before it existed: the next server answer fills it in). */
  bookDuration?: number;
  savedAt: string;
  /** A podcast episode's show title, as the app knew it when the download started (the
   * Downloads page's second line); absent for a book, and when the show list was not at
   * hand (the page falls back to the show's folder). */
  showTitle?: string;
  /** Set once the book's community metadata was kept for offline use (`offline-meta.ts`).
   * Only this marker lives here: the payload (an envelope with its characters and recaps
   * can run to hundreds of KB) sits in its own file beside the audio, so the registry,
   * saved every couple of seconds while a download runs, stays small. Absent on
   * downloads made before it existed (they are filled in once, in the background). `job`:
   * the finished Bridge job the copy was last kept again for (`refreshKeptMeta`), so a
   * later launch that meets the same job does not keep it once more. `rematched`: `book`
   * named a new work after the copy was kept (`adoptMatch`); gone with the next copy kept,
   * and until then a launch reads a copy not naming that work again (the keep asked for at
   * the time did not land). */
  meta?: { savedAt: string; job?: number; rematched?: true };
};

export type DownloadEntry = {
  /** Which connection (one user on one server, `<server_id>.<user_id>`) this download
   * belongs to. Scopes the on-disk location and the registry key. */
  connectionId: string;
  libraryId: number;
  path: string;
  title: string;
  status: DownloadStatus;
  /** 0..1 aggregate across the book's files. */
  progress: number;
  /** Bytes written so far (approximate while in flight). */
  bytes: number;
  /** Total bytes when known, else 0: while in flight the sizes the book lists (each file's
   * replaced by what it came to as it lands), once finished the bytes the download holds. */
  totalBytes: number;
  error?: string;
  /** The classified reason for an `error` status (absent on older saved entries). */
  failure?: DownloadFailure;
  /** Absent means `listener`. */
  origin?: DownloadOrigin;
  /** Set while a podcast episode not on its server yet waits there before it downloads
   * (`episode-ready.ts`, status `queued`, off the one-at-a-time queue): how far the server's
   * fetch is (`percent` once it knows the size). Gone once it goes on the queue or fails;
   * a launch keeps a saved one and waits again (`reviveEntry`, the store's
   * `resumeEpisodeWaits`). `refetch`: the wait is the listener's Retry of a failed fetch and
   * its POST (which skips the server's cool-down) has not been answered yet; saved, so a
   * restart inside the cool-down asks the same and never fails on it again (fe#280). */
  serverFetch?: { percent: number | null; refetch?: true };
  manifest: DownloadManifest;
};

/** Room for downloads where it is knowable. Native: the device's disk (`free`, and the
 * `capacity` of the disk). Web: the origin's quota from `navigator.storage.estimate()`
 * (`capacity` = the quota, `free` = quota minus everything this site stores; other
 * apps' use is not knowable there). */
export type StorageEstimate = {
  scope: 'device' | 'browser';
  capacity: number;
  free: number;
};

export type DownloadProgressCb = (bytesWritten: number, totalBytes: number) => void;

/**
 * Platform-agnostic file storage for downloads. Implemented with
 * `expo-file-system` on native and the Cache API + service worker on web
 * (`engine.web.ts`, gated on a controlling SW via `supported`/`probe`). Metro
 * resolves the engine per platform like `src/playback/service.*`.
 */
export interface DownloadEngine {
  readonly supported: boolean;
  /** Download `url` into the book's directory as `fileName`; returns the local uri.
   * `headers` go with the request only (the ebook's Authorization: its route takes no
   * `?token=`), never stored. `onProgress`'s last report is the whole file's bytes (the
   * store keeps it as the file's size). */
  downloadFile(
    connectionId: string,
    libraryId: number,
    path: string,
    fileName: string,
    url: string,
    onProgress?: DownloadProgressCb,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<string>;
  /** Copy a file already on this device (`fromUri`, the app reader's cached EPUB) into the
   * book's directory as `fileName`; returns the local uri. Native only: the web has no
   * reader cache to copy from. */
  copyFile?(
    connectionId: string,
    libraryId: number,
    path: string,
    fileName: string,
    fromUri: string,
  ): Promise<string>;
  /** A stored file's bytes, or null when it is not there (or can't be read). The web's
   * reader reads a downloaded book's ebook with it (the app's reads it in chunks itself).
   * Omitted on native. */
  readFile?(localUri: string): Promise<ArrayBuffer | null>;
  /** Whether a previously downloaded local file still exists on disk. `unreadable` is the
   * answer when the store itself can't be read (an error, not a miss): false by default. */
  fileExists(localUri: string, unreadable?: boolean): Promise<boolean>;
  /**
   * Whether a just-downloaded file can actually be *played back offline* right now -
   * stronger than `fileExists`. On web, having bytes in the cache isn't enough: the
   * service worker has to be controlling the page to serve them, so this exercises
   * the real offline path. Omitted where presence implies playability (native disk).
   */
  verify?(localUri: string): Promise<boolean>;
  /**
   * Whether offline playback works *at all* in this environment - a self-test that
   * needs no real download (web: round-trips a throwaway file through the service
   * worker). Lets the UI hide downloads up front rather than only failing after one.
   * Omitted where `supported` already implies it (native).
   */
  probe?(): Promise<boolean>;
  /**
   * The *current* uri for a stored file, recomputed from (connectionId, libraryId,
   * path, fileName). Native: the app's document-container path can change between
   * installs/launches (notably across dev rebuilds), so a `localUri` persisted at
   * download time goes stale even though the file is still on disk at the same
   * relative location; hydrate re-resolves through this so downloads survive a
   * container-path change instead of being dropped (and deleted). Web: the virtual
   * cache url is stable, but an entry adopted into a connection on hydrate is re-keyed
   * under a new prefix, so recomputing here lets it pick up its new url.
   */
  localUri?(connectionId: string, libraryId: number, path: string, fileName: string): string;
  /**
   * Save a small text file (`fileName`, never an audio file's name) with a downloaded
   * book's files, so it lives and dies with them: `removeBook` and `clearAll` delete it
   * too. Resolves false, writing nothing, when the book has no storage any more (its
   * download was removed meanwhile). Omitted where there is no offline storage.
   */
  writeText?(
    connectionId: string,
    libraryId: number,
    path: string,
    fileName: string,
    text: string,
  ): Promise<boolean>;
  /** A text file `writeText` saved, or null when it is not there (or can't be read). */
  readText?(
    connectionId: string,
    libraryId: number,
    path: string,
    fileName: string,
  ): Promise<string | null>;
  /** Delete one file `writeText` saved (best effort). */
  removeFile?(
    connectionId: string,
    libraryId: number,
    path: string,
    fileName: string,
  ): Promise<void>;
  /** Delete a book's directory and all its files. */
  removeBook(connectionId: string, libraryId: number, path: string): Promise<void>;
  /**
   * Delete EVERY downloaded file, across every connection. Used once by the
   * storage-version reset: the pre-scoping on-disk layout has no `<connectionId>`
   * segment, so `removeBook` can't locate those files - without a wholesale wipe they
   * would orphan on disk (and keep inflating `totalBytesUsed`) forever.
   */
  clearAll?(): Promise<void>;
  /**
   * Move every file of connection `fromId` to connection `toId` (the identity migration,
   * `src/lib/identity-migration.ts`: a legacy `<server_id>` becomes `<server_id>.<user_id>`).
   * Idempotent and resumable: nothing under `fromId` is done; a run cut short finishes,
   * keeping what already reached `toId`. Rejects when a file could not be moved (the files
   * that did stay at `toId`; moving back is the same call reversed). Omitted where there is
   * no offline storage, and on the web, which keeps a moved connection's files under its
   * legacy id instead (`legacyIdOf`: the Cache API can't rename, and a copy of every file
   * held the launch).
   */
  moveConnection?(fromId: string, toId: string): Promise<void>;
  /**
   * Rename a stored file in place to `toName` (same folder), never over an existing file.
   * Resolves whether it moved; false (or a throw) leaves the file where it was. Used on
   * iOS to give an old `<i>.mka` download its `<i>.mp3` name (`playableName` in store.ts).
   * Omitted on the web, which never renames.
   */
  renameFile?(localUri: string, toName: string): Promise<boolean>;
  /** Total bytes used by all downloads. */
  totalBytesUsed(): Promise<number>;
  /** How much room there is (see {@link StorageEstimate}), or null when the platform
   * can't say. */
  storageEstimate(): Promise<StorageEstimate | null>;
}
