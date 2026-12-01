// Where the Wear app keeps everything (the twin of targets/watch/Storage/Files.swift). Under
// filesDir, which Android never backs up here (data_extraction_rules.xml excludes every domain):
//
//   account.json        the signed-in account (no token: TokenStore)
//   server.json         the server's last /server answer (the gate, offline)
//   acks.json           acknowledged versions + answered offers (AckStore)
//   outbox.json         events waiting (Outbox)
//   sync-state.json     last sync, couldn't-sync list, clock skew (Outbox)
//   outbox-unread-*.json an outbox that could not be read, kept aside (Outbox)
//   open-span.json      the span being played (SpanRecorder)
//   open-span-move.json the move a kill cut short, until a span takes it (SpanRecorder)
//   places.json         this watch's own place per book (PlaceStore)
//   continue.json       Continue listening's last rows (ContinueListening)
//   downloads.json      the books on this watch (DownloadIndex)
//   downloads-unread-*.json a corrupt index kept aside until the account leaves. While one is
//                       there every book folder is kept (DownloadIndex)
//   held-books.json     books from the phone not taken yet, or given up on (HeldBooks)
//   items/              each book's item + chapters, kept for offline playback
//   books/<folder>/     each book's rendition files (BookDownload)
//
// And under noBackupFilesDir (decision 11): session.bin (the token, sealed by the Keystore key)
// and device-id (this watch's device_id, a UUID made once). sent-places.json holds the
// account's latest heard cuts and markers for removed or finished books, even if filesDir is full.
// pending-revokes/ holds sealed logout requests until the issuing server confirms them, and an
// exchanged session's record until the watch has kept it or not (PendingRevokes).
// A file the waiting screen's Start over moved aside is `<name>.unreadable-<epoch ms>` beside
// where it was (StorageWait), never removed.
package app.audiosilo.wear.storage

import android.content.Context
import app.audiosilo.wear.core.Book
import app.audiosilo.wear.core.JsonLoad
import app.audiosilo.wear.core.BookRef
import app.audiosilo.wear.core.BookStorage
import app.audiosilo.wear.core.DownloadRecord
import app.audiosilo.wear.core.ItemCache
import app.audiosilo.wear.core.JsonFile
import app.audiosilo.wear.core.Outbox
import app.audiosilo.wear.core.TitleRefresh
import java.io.File

class Files(val root: File, val noBackup: File) : BookStorage {
  constructor(context: Context) : this(context.filesDir, context.noBackupFilesDir)

  val account: File get() = File(root, "account.json")
  val server: File get() = File(root, "server.json")
  val acks: File get() = File(root, "acks.json")
  val openSpan: File get() = File(root, "open-span.json")
  val openSpanMove: File get() = File(root, "open-span-move.json")
  val places: File get() = File(root, "places.json")
  val syncState: File get() = File(root, Outbox.SYNC_STATE_FILE)
  val continueRows: File get() = File(root, "continue.json")
  val downloadsIndex: File get() = File(root, "downloads.json")
  val heldBooks: File get() = File(root, "held-books.json")
  val items: File get() = File(root, "items")
  val books: File get() = File(root, "books")

  /** The sealed session token. */
  val session: File get() = File(noBackup, "session.bin")
  val deviceIdFile: File get() = File(noBackup, "device-id")
  val sentPlaces: File get() = File(noBackup, "sent-places.json")
  val pendingRevokes: File get() = File(noBackup, "pending-revokes")

  /**
   * The files whose read the launch waits for (`AppModel.restoreSession`, `StorageWait`): the
   * session and account, and the listening a launch recovers from (fe#540: the open span, the
   * move a kill cut short and the sent places too), which an unread file would lose if read as
   * empty and written over.
   */
  val storageGate: List<File> get() = listOf(session, account, places, acks, syncState, sentPlaces) + spanFiles

  /** The open span's two files (`FileSpanStore`): read only at launch, so the launch waits on them. */
  val spanFiles: List<File> get() = listOf(openSpan, openSpanMove)

  /** A book's item cache file. */
  fun item(ref: BookRef): File = File(items, safeName(ref.key) + ".json")

  override fun folder(record: DownloadRecord): File = File(books, record.folder)

  /**
   * A retag changes the displayed names. The audio already downloaded keeps its chapters and place.
   * A damaged item (one that reads but does not decode) is replaced by the fresh read, as a missing
   * one is: kept, it would stop a downloaded book from playing (`AppModel.play` needs the item).
   * `stillWanted` is asked under the lock `clearItems` takes, so a read an account left meanwhile
   * never writes its item back after the sign-out removed them.
   */
  @Synchronized
  fun refreshTitle(ref: BookRef, fresh: Book, stillWanted: () -> Boolean = { true }) {
    if (!stillWanted()) return
    val file = JsonFile(item(ref), ItemCache.serializer())
    when (val kept = file.load()) {
      JsonLoad.Missing, JsonLoad.Corrupt -> saveItem(ref, ItemCache(fresh))
      is JsonLoad.Value -> {
        val cache = kept.value
        TitleRefresh.of(cache.book.title, cache.book.author, fresh)?.let {
          file.write(cache.copy(book = cache.book.copy(title = it.title, author = it.author)))
        }
      }
      else -> Unit
    }
  }

  /** Remove every book's item (the account was left), under `refreshTitle`'s lock. */
  @Synchronized
  fun clearItems() {
    items.deleteRecursively()
  }

  @Synchronized
  override fun saveItem(ref: BookRef, cache: ItemCache) {
    items.mkdirs()
    JsonFile(item(ref), ItemCache.serializer()).write(cache)
  }

  override fun loadItem(ref: BookRef): ItemCache? = JsonFile(item(ref), ItemCache.serializer()).read()

  /**
   * Free space for the books, null when unknown. `usableSpace` answers 0 both for a full disk and
   * for a path it cannot read; a readable volume has a size, and a full one must read as 0 (the
   * book then says "Not enough space", not "Waiting for a connection").
   */
  override fun freeBytes(): Long? {
    val free = root.usableSpace
    return if (free > 0 || root.totalSpace > 0) free else null
  }

  companion object {
    /** A file name for any string: its letters and digits (the last 60), plus an FNV-1a hash. */
    fun safeName(s: String): String {
      var h = -0x340d631b7bdddcdbL // 14695981039346656037, FNV-1a's offset basis
      for (b in s.toByteArray(Charsets.UTF_8)) {
        h = (h xor (b.toLong() and 0xff)) * 0x100000001b3L
      }
      val readable = s.map { if (it.isLetterOrDigit()) it else '_' }.joinToString("")
      return readable.takeLast(60) + "-" + java.lang.Long.toUnsignedString(h, 16)
    }
  }
}
