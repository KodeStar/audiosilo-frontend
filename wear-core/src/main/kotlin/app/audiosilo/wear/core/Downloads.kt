// The books on this watch and what the watch keeps of each, the Kotlin side of
// targets/watch/Net/DownloadManager.swift's records (On this watch): the account, a book's item
// and chapters for offline playback, Continue listening's rows, and the downloads index. Pure, so
// the rules test on the JVM; wear's BookWorker and AppModel drive them.
package app.audiosilo.wear.core

import java.io.File
import java.nio.file.Files
import java.time.Instant
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer

/** The one account this watch is signed in to (decision 3). The token is never here. */
@Serializable
data class Account(
  val serverId: String,
  /** The phone's server label, including its address when saved server names collide. */
  val serverName: String,
  val userId: Long,
  val userName: String,
  /** The paired URL (the phone connection's). */
  val serverUrl: String,
  val addresses: ServerAddresses? = null,
  val signedInAt: StoredInstant,
) {
  /** `<server_id>.<user_id>`, the phone's connection id for the same account. */
  val accountId: String
    get() = accountIdOf(serverId, userId)
}

/** A book's item and chapters, kept for offline playback (items/). */
@Serializable
data class ItemCache(
  val book: Book,
  val chapters: ChaptersResponse? = null,
  /**
   * The server's place when the download started (the phone's keepServerPlace): what an offline
   * first play opens at when Continue listening does not list the book.
   */
  val serverPlace: ProgressRow? = null,
) {
  val timeline: Timeline
    get() = Timeline.of(book, chapters)
}

@Serializable
data class DownloadedFile(
  /** The original file's rel path (the rendition's `path`). */
  val path: String,
  /** Its file name in the book's folder. */
  val local: String,
  val bytes: Long? = null,
  val done: Boolean = false,
)

@Serializable
data class DownloadRecord(
  val ref: BookRef,
  val title: String,
  val author: String? = null,
  /** The book's folder under books/ (a fresh name per download, so a removed book leaves nothing behind). */
  val folder: String,
  val state: WatchStateBook.State,
  /** In play order (the timeline's), filled once the item is read. */
  val files: List<DownloadedFile> = emptyList(),
  /** Why it failed, or what it waits for. */
  val message: String? = null,
  val addedAt: StoredInstant,
  /** Stored as sentAt by earlier versions too. The phone's asked_at, or its legacy sent_at. */
  val sentAt: StoredInstant? = null,
  /** Q3: no unmetered Wi-Fi came within 30 s, so the row offers the phone's connection. */
  val waitingForWifi: Boolean = false,
  /** The listener chose the phone's connection (slow) for this book. */
  val slow: Boolean = false,
) {
  val key: String
    get() = ref.key

  val doneCount: Int
    get() = files.count { it.done }

  /** The bytes on the watch (each file's size, set when it lands). */
  val bytes: Long
    get() = files.mapNotNull { it.bytes }.sum()

  /** The time reported to the phone and checked against Remove, including after a Send again. */
  val queuedAt: Instant
    get() = sentAt ?: addedAt

  /**
   * What `watch-state` says of this book: its stage, and its size only once it is ready, so bytes
   * landing mid-download are no change for the phone (StatePublication).
   */
  fun stateBook(): WatchStateBook = WatchStateBook(ref, title, state, if (state == WatchStateBook.State.READY) bytes else null, queuedAt)
}

/** One row of Continue listening: a book started and not finished, with its title. */
@Serializable
data class ContinueRow(
  val ref: BookRef,
  val title: String,
  val author: String? = null,
  val position: Double,
  val duration: Double,
  val updatedAt: String,
  /** The row's version and the device that wrote it, so the kept place follows Resume.plan's rule. */
  val version: Int? = null,
  val deviceId: String? = null,
  /** The book's own speed, for the same offline first play. */
  val playbackSpeed: Double? = null,
) {
  val fraction: Double
    get() = if (duration > 0) minOf(1.0, position / duration) else 0.0

  /** The server's place as the last refresh read it (ContinueListening.keptPlace). */
  fun keptPlace(): ProgressRow =
    ProgressRow(
      libraryId = ref.libraryId,
      path = ref.path,
      position = position,
      duration = duration,
      finished = false,
      playbackSpeed = playbackSpeed,
      version = version ?: 0,
      deviceId = deviceId,
      updatedAt = updatedAt,
    )
}

object ContinueRows {
  /** How many books Continue listening lists, and so the most `/item` reads one refresh makes. */
  const val LIMIT = 10

  /**
   * The rows for `/me/progress`'s answer: the books in progress, newest first, at most `LIMIT`,
   * each titled from its kept item, else one read now (`fetch`, kept by the caller), else its
   * file name. `stillWanted` false stops early (an account since signed out, or a newer refresh).
   */
  suspend fun build(
    all: List<ProgressRow>,
    cached: (BookRef) -> Book?,
    fetch: suspend (BookRef) -> Book?,
    stillWanted: () -> Boolean = { true },
  ): List<ContinueRow>? {
    val rows = ArrayList<ContinueRow>()
    for (p in ContinueOrder.inProgress(all, LIMIT)) {
      if (!stillWanted()) return null
      val book = cached(p.ref) ?: fetch(p.ref)
      rows +=
        ContinueRow(
          ref = p.ref,
          title = book?.title?.takeIf { it.isNotBlank() } ?: p.path.substringAfterLast('/'),
          author = book?.author,
          position = p.position,
          duration = if (p.duration > 0) p.duration else book?.duration ?: 0.0,
          updatedAt = p.updatedAt,
          version = p.version,
          deviceId = p.deviceId,
          playbackSpeed = p.playbackSpeed,
        )
    }
    return if (stillWanted()) rows else null
  }
}

/**
 * The books on this watch (downloads.json), one record per book of the signed-in account. Thread
 * safe: the UI, the phone's messages and each book's worker all change it. `records` is the list
 * the screens watch.
 */
class DownloadIndex(file: File?, private val newFolder: () -> String = { java.util.UUID.randomUUID().toString() }) {
  private val file = file?.let { JsonFile(it, ListSerializer(DownloadRecord.serializer())) }
  private val lock = Any()

  /** False while the index cannot be read, or a corrupt one cannot be moved aside. */
  var loaded = file == null
    get() = synchronized(lock) { field }
    private set

  /** The account left while its index still could not be deleted. */
  private var discardOnRead = false

  /**
   * This launch read the index cleanly (it read, or there was none), so the records are every book
   * on the disk (`dropOrphans`). Not after one that could not be read, moved aside or not: the
   * books it named are unknown, and their folders are kept.
   */
  private var readCleanly = file == null
  private val flow = MutableStateFlow(emptyList<DownloadRecord>())

  val records: StateFlow<List<DownloadRecord>> = flow.asStateFlow()

  /** False when the last write failed (a full disk): `records` would not survive a kill. */
  @Volatile
  var saved: Boolean = loaded
    private set

  /** What `watch-state` was last told of the books: each one's stage, and `saved`. */
  private var told: Pair<List<WatchStateBook>, Boolean> = flow.value.map { it.stateBook() } to saved

  private val newsFlow = MutableStateFlow(0)

  /**
   * Bumped once a change moves what `watch-state` is made of, after both parts are set: a stage
   * moving, a Send again advancing a book's request time, or `saved` flipping (fe#285), which settles the phone's held
   * books or keeps them with no stage moving (a full disk filling up while bytes land, or space
   * coming back), so the phone hears of it then, not when the book's run ends.
   */
  val news: StateFlow<Int> = newsFlow.asStateFlow()

  init {
    reload()
  }

  /** Retry a pending read. As in Swift's DownloadIndexJoin, disk wins ties with books queued meanwhile. */
  fun reload(): Boolean =
    synchronized(lock) {
      if (loaded) return true
      val index = checkNotNull(file)
      val kept = index.load()
      val disk =
        when (kept) {
          JsonLoad.Unreadable -> return false
          JsonLoad.Corrupt -> {
            if (!index.moveAside(ASIDE_PREFIX)) return false
            emptyList()
          }
          JsonLoad.Missing -> {
            // File.exists() also returns false when the parent directory cannot be searched yet.
            if (!Files.notExists(index.file.toPath())) return false
            emptyList()
          }
          is JsonLoad.Value -> kept.value
        }
      readCleanly = kept != JsonLoad.Corrupt
      val records = if (discardOnRead) flow.value else (disk + flow.value).distinctBy { it.ref }
      discardOnRead = false
      loaded = true
      publish(records, records == disk || index.write(records.ifEmpty { null }))
      true
    }

  fun record(ref: BookRef): DownloadRecord? = flow.value.firstOrNull { it.ref == ref }

  /**
   * Queue a book (the Download button, the phone's `book`). A failed one is tried again, as queued
   * now (fe#219, the Apple Watch's `enqueue` too): Try again is a new ask, so a `remove` asked before
   * it leaves it (`removeApplies`). One already here or on its way is left alone. True when there is
   * work to start.
   */
  fun enqueue(ref: BookRef, title: String, author: String?, now: Instant, sentAt: Instant? = null): Boolean =
    synchronized(lock) {
      reload()
      val r = record(ref)
      if (r != null) {
        if (r.state != WatchStateBook.State.FAILED) {
          // A held Send may still be waiting for its timestamp to reach disk.
          if (loaded && !saved) commit(flow.value)
          return false
        }
        commit(
          flow.value.map {
            if (it.ref == ref) it.copy(state = WatchStateBook.State.QUEUED, message = null, addedAt = now, sentAt = sentAt) else it
          },
        )
      } else {
        val rec =
          DownloadRecord(
            ref = ref,
            title = title,
            author = author,
            folder = newFolder(),
            state = WatchStateBook.State.QUEUED,
            addedAt = now,
            sentAt = sentAt,
          )
        commit(flow.value + rec)
      }
      true
    }

  /** A Send for a copy already here. Settle the held book only once its time survives a restart. */
  fun noteAsked(ref: BookRef, at: Instant?): Boolean =
    synchronized(lock) {
      val r = record(ref) ?: return false
      if (r.state == WatchStateBook.State.FAILED) return false
      if (at != null && at > r.queuedAt) update(ref) { it.copy(sentAt = at) }
      saved
    }

  /** Change one record; nothing when it is gone (removed meanwhile). Returns the new record. */
  fun update(ref: BookRef, change: (DownloadRecord) -> DownloadRecord): DownloadRecord? =
    synchronized(lock) {
      reload()
      val r = record(ref) ?: return null
      val next = change(r)
      if (next != r) commit(flow.value.map { if (it.ref == ref) next else it })
      next
    }

  /**
   * Forget a book's record, then remove its files (`files`, the caller's) under the same lock, so a
   * book's run never makes its folder again after (`whileKept`, fe#285). Returns the record it was.
   * The record goes first: a kill between the two leaves a folder no record names, which the next
   * launch drops (`dropOrphans`), never a record whose files are gone. An index a full disk would
   * not take is written again once the files are gone (they made room), or that kill would bring
   * the record back without them.
   */
  fun remove(ref: BookRef, files: (DownloadRecord) -> Unit = {}): DownloadRecord? =
    synchronized(lock) {
      reload()
      val r = record(ref) ?: return null
      commit(flow.value.filter { it.ref != ref })
      files(r)
      if (!saved) commit(flow.value)
      r
    }

  /**
   * Forget every record (the account was left), then remove their files (`files`) under the lock,
   * and after them any index set aside as corrupt: the folders it kept from `dropOrphans` are
   * gone with the account, and a kill before leaves them kept, not half dropped.
   */
  fun removeAll(files: () -> Unit = {}) {
    synchronized(lock) {
      val cleared = file?.let { it.file.delete() || Files.notExists(it.file.toPath()) } ?: true
      discardOnRead = !cleared
      loaded = cleared
      readCleanly = cleared
      publish(emptyList(), cleared)
      files()
      file?.asides(ASIDE_PREFIX)?.forEach { it.delete() }
    }
  }

  /**
   * Run `block` under the index's lock while `record`'s book is still here in that same folder
   * (removed, or removed and queued again into a new one: null). A book's run makes its folder and
   * each file in it only this way, so a removal (`remove`, the same lock) never leaves one behind
   * (fe#285). Keep `block` short: the index waits on it.
   */
  fun <T> whileKept(record: DownloadRecord, block: () -> T): T? =
    synchronized(lock) {
      if (record(record.ref)?.folder != record.folder) return null
      block()
    }

  /**
   * Delete the book folders in `books` no record names (fe#285): a kill between a record's removal
   * and its folder's, or a run that made its folder again before `whileKept`. Only after an index
   * read cleanly at this launch (`readCleanly`): one that could not be read, set aside or still in
   * the way, says nothing of which books are here, so every folder stays. And not while an index
   * set aside at an earlier launch is still there: it is never joined back, so the index written
   * since reads cleanly without the books that one named, and their folders would all go as
   * orphans. Leaving the account removes it (`removeAll`), the only thing that does.
   */
  fun dropOrphans(books: File) {
    synchronized(lock) {
      if (!readCleanly || file?.asides(ASIDE_PREFIX)?.isNotEmpty() == true) return
      val named = flow.value.map { it.folder }.toSet()
      books.listFiles()?.filter { it.isDirectory && it.name !in named }?.forEach { it.deleteRecursively() }
    }
  }

  private fun commit(next: List<DownloadRecord>) {
    publish(next, loaded && (file?.write(next.ifEmpty { null }) ?: true))
  }

  private fun publish(next: List<DownloadRecord>, onDisk: Boolean) {
    // Saved before the flow moves: a `news` collector reads `saved`, and it can run inside the
    // assignment below (on the main thread) or while a worker's write is still on.
    saved = onDisk
    flow.value = next
    val now = next.map { it.stateBook() } to saved
    if (now != told) {
      told = now
      newsFlow.value += 1
    }
  }

  private companion object {
    /** An index that could not be read, kept beside it (wear's storage/Files.kt). */
    const val ASIDE_PREFIX = "downloads-unread-"
  }
}
