/**
 * The AsyncStorage keys of the documents that more than their owning store reads: the
 * launch steps that run before any store hydrates (`resetStaleStorage`, the connection
 * identity migration) read and rewrite them too, and must not import the stores (they
 * hydrate after, and pull in most of the app). One leaf module, importing nothing, so a
 * name can never drift between a store and the code that migrates it. The strings are
 * persisted: never change one.
 */

/** The session's connections (`src/stores/session.ts`). */
export const CONNECTIONS_KEY = 'audiosilo.connections';
/** The default connection's id. The string is the legacy `activeConnection` name, kept
 * stable so an existing install's persisted default survives the active -> default rename. */
export const DEFAULT_CONNECTION_KEY = 'audiosilo.activeConnection';
/** The downloads registry, keyed by `contentKey`; each entry has a `connectionId`. */
export const DOWNLOADS_KEY = 'audiosilo.downloads';
/** The progress mirror, keyed by `contentKey`; each value has a `connectionId`. */
export const PROGRESS_MIRROR_KEY = 'audiosilo.progressMirror';
/** The offline save queue: an array of saves, each with a `connectionId`. */
export const PROGRESS_QUEUE_KEY = 'audiosilo.progressQueue';
/** The ebook reading-place mirror (`src/reader/reading-progress.ts`), keyed by
 * `contentKey`; each value has a `connectionId`. */
export const READING_MIRROR_KEY = 'audiosilo.readingMirror';
/** The offline queue of ebook reading-place saves, each with a `connectionId`. */
export const READING_QUEUE_KEY = 'audiosilo.readingQueue';
/** The listening outbox (Sync v2, `src/playback/listening-outbox.ts`): an array of closed
 * listening events waiting to be sent, each with a `connectionId`. */
export const LISTENING_OUTBOX_KEY = 'audiosilo.listeningOutbox';
/** The listening spans being played (one per web tab playing, each with its `connectionId`
 * and `owner`; a bare span before W2), or null: rewritten every 5 s while one plays, so a
 * span a kill left open is closed at the next launch. */
export const LISTENING_OPEN_SPAN_KEY = 'audiosilo.listeningOpenSpan';
/** Per connection id: when its outbox last synced, the events it couldn't sync and its
 * server's clock skew (`clockSkewMs`). */
export const LISTENING_SYNC_KEY = 'audiosilo.listeningSync';
/** The bookmarks made while their server couldn't take them (`src/playback/annotation-outbox.ts`):
 * an array, oldest first, each with a `connectionId`. */
export const ANNOTATION_OUTBOX_KEY = 'audiosilo.annotationOutbox';
/** Each connection's last `/server` answer, keyed by connection id: kept on every answer
 * and seeded at launch (`src/api/server-snapshots.ts`), so a launch that can't reach a
 * server still knows what it serves. */
export const OFFLINE_SERVERS_KEY = 'audiosilo.offlineServers';
/** Web: the last answers the first screens paint from (`src/api/startup-cache.ts`), each
 * keyed by its query key (which carries the connection id). Disposable: a reset wipes it. */
export const STARTUP_CACHE_KEY = 'audiosilo.startupCache';
/** The car bookmarks to try again: an array, each with a `connectionId`. */
export const CAR_BOOKMARKS_KEY = 'audiosilo.carBookmarks';
/** Native keeps the car snapshot it was last handed; this says one was. */
export const CAR_SNAPSHOT_WRITTEN_KEY = 'audiosilo.carSnapshotWritten';
/** The book a playback resumption is offered (`src/car/car-controller.ts`), kept across
 * launches: a book ref with its `connectionId` (read through the aliases) and a kids flag. */
export const CAR_RESUMABLE_KEY = 'audiosilo.carResumable';
/** Android: the Cast session to join again after a relaunch or a Wi-Fi drop
 * (`src/cast/cast-rejoin.ts`): the device, the connection whose book it played, when. */
export const CAST_REJOIN_KEY = 'audiosilo.castRejoin';
/** This install's random mark on the media it casts (`customData.sender`), so a rejoin takes
 * back only what this device sent (`src/cast/cast-rejoin.ts`). */
export const CAST_SENDER_KEY = 'audiosilo.castSender';
/** `{ selection: { connectionId, libraryId } }`. */
export const LIBRARY_SELECTION_KEY = 'audiosilo.librarySelection';
/** `{ lifetime, books }`, books keyed by `contentKey`. */
export const TIME_SAVED_KEY = 'audiosilo.timeSaved';
/** The drift-offs, keyed by `contentKey`. */
export const DRIFT_STORAGE_KEY = 'audiosilo.driftOffs';
/** What the phone sent its watch (`src/watch/watch-ledger.ts`): by watch, then by account. */
export const WATCH_LEDGER_KEY = 'audiosilo.watchLedger';
/** The `librivox.fetch` jobs the root's watcher follows
 * (`src/components/librivox/fetch-watcher.tsx`): an array, each with its connection id
 * (`cid`), job id, when it was first watched and, while its Bridge is away, since when. */
export const LIBRIVOX_WATCHES_KEY = 'audiosilo.librivoxWatches';
/** `{ [legacyId]: newId }`, recorded by the identity migration (never wiped by a reset). */
export const CONNECTION_ALIASES_KEY = 'audiosilo.connectionAliases';
/** The profiles document (`src/stores/profiles.ts`; the identity migration writes the first). */
export const PROFILES_KEY = 'audiosilo.profiles';

/** A plain object (not null, not an array): the first check of every stored document's
 * parser. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
