// Wear's own: the downloads index, Continue listening's rows and one book's download run
// (W4 decision 8: prepare, poll at retry_after with 15 s at least for 30 minutes, the free-space
// rule, Range + If-Range resume, idempotent re-runs). No Swift twin: the Apple Watch hands the
// bytes to a background session.
package app.audiosilo.wear.core

import java.io.ByteArrayInputStream
import java.io.File
import kotlin.concurrent.thread
import java.io.IOException
import java.time.Instant
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private val REF = BookRef(3, "Author/Book")
private val T0: Instant = instantAt(1_800_000_000.0)

private fun bookFile(path: String, seq: Int, duration: Double) = BookFile(path, seq, duration, "mp3", 1000)

private val BOOK =
  Book(
    libraryId = 3,
    relPath = "Author/Book",
    title = "The Book",
    author = "Ann",
    duration = 120.0,
    files = listOf(bookFile("Author/Book/01.mp3", 1, 60.0), bookFile("Author/Book/02.mp3", 2, 60.0)),
  )

private fun ready(path: String, bytes: Long) = RenditionFile(path = path, state = "ready", bytes = bytes)

private fun pending(path: String, retry: Double? = null) = RenditionFile(path = path, state = "pending", retryAfterSeconds = retry)

private class FakeServer(val content: Map<String, ByteArray>) : BookServer {
  val answers = ArrayDeque<() -> RenditionsAnswer>()
  var chaptersError: APIError? = null
  val downloads = ArrayList<Triple<String, Long, String?>>()
  var etag: String? = "\"v1\""
  /** Cut each download after this many bytes (IOException), once. */
  var cutAfter: Int? = null
  var downloadError: Exception? = null
  /** What was asked, in order, for every call but the downloads. */
  val calls = ArrayList<String>()
  /** Called as each of those is answered (a removal landing meanwhile). */
  var answering: (String) -> Unit = {}

  private fun asked(call: String) {
    calls += call
    answering(call)
  }

  override suspend fun item(ref: BookRef): Book {
    asked("item")
    return BOOK
  }

  override suspend fun chapters(ref: BookRef): ChaptersResponse {
    asked("chapters")
    chaptersError?.let { throw it }
    return ChaptersResponse(duration = 120.0, files = BOOK.files, chapters = emptyList())
  }

  override suspend fun progress(ref: BookRef): ProgressRow? {
    asked("progress")
    return null
  }

  private fun next(): RenditionsAnswer =
    (answers.removeFirstOrNull() ?: { RenditionsAnswer("watch", content.map { (p, b) -> ready(p, b.size.toLong()) }) })()

  override suspend fun prepareRenditions(ref: BookRef): RenditionsAnswer {
    asked("prepare")
    return next()
  }

  override suspend fun renditionStatus(ref: BookRef): RenditionsAnswer {
    asked("status")
    return next()
  }

  override suspend fun download(libraryId: Long, file: String, from: Long, ifRange: String?): Fetched {
    downloadError?.let {
      downloadError = null
      throw it
    }
    downloads += Triple(file, from, ifRange)
    val all = content.getValue(file)
    val resume = from > 0 && ifRange == etag
    // As the server answers a Range that starts at or past the file's end.
    if (resume && from >= all.size) throw APIError(416)
    val bytes = if (resume) all.copyOfRange(from.toInt(), all.size) else all
    val cut = cutAfter
    val body =
      if (cut != null) {
        cutAfter = null
        object : java.io.InputStream() {
          var i = 0

          override fun read(): Int {
            if (i >= cut) throw IOException("cut")
            return if (i < bytes.size) bytes[i++].toInt() and 0xff else -1
          }

          override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (i >= cut) throw IOException("cut")
            if (i >= bytes.size) return -1
            val n = minOf(len, bytes.size - i, cut - i)
            System.arraycopy(bytes, i, b, off, n)
            i += n
            return n
          }
        }
      } else {
        ByteArrayInputStream(bytes)
      }
    return Fetched(if (resume) 206 else 200, etag, body)
  }
}

private class DirStorage(val root: File, var free: Long? = 10_000_000_000) : BookStorage {
  private val items = HashMap<BookRef, ItemCache>()

  override fun folder(record: DownloadRecord) = File(root, record.folder)

  override fun saveItem(ref: BookRef, cache: ItemCache) {
    items[ref] = cache
  }

  override fun loadItem(ref: BookRef) = items[ref]

  override fun freeBytes() = free
}

class BookDownloadTest {
  private val dir = tempDir()
  private val sleeps = ArrayList<Double>()
  private var now = T0

  @After
  fun tearDown() {
    dir.deleteRecursively()
  }

  private val content =
    mapOf("Author/Book/01.mp3" to ByteArray(3000) { it.toByte() }, "Author/Book/02.mp3" to ByteArray(2000) { (it * 7).toByte() })

  private fun index() = DownloadIndex(File(dir, "downloads.json")) { "folder-1" }

  private fun run(server: BookServer, index: DownloadIndex, storage: DirStorage = DirStorage(dir)) =
    BookDownload(server, index, storage, REF, clock = { now }, sleep = { sleeps += it; now = now.addingSeconds(it) })

  @Test
  fun preparesPollsAndDownloadsInPlayOrder() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.answers += { RenditionsAnswer("watch", listOf(pending("Author/Book/01.mp3", 40.0), pending("Author/Book/02.mp3"))) }
    server.answers += { RenditionsAnswer("watch", listOf(ready("Author/Book/01.mp3", 3000), pending("Author/Book/02.mp3", 3.0))) }
    assertEquals(BookDownload.Outcome.Done, run(server, idx).run())
    assertEquals("the server's 40 s, then never under 15 s", listOf(40.0, 15.0), sleeps)
    val r = idx.record(REF)!!
    assertEquals(WatchStateBook.State.READY, r.state)
    assertEquals("The Book", r.title)
    assertEquals("Ann", r.author)
    assertEquals(listOf("000.m4a", "001.m4a"), r.files.map { it.local })
    assertEquals(5000L, r.bytes)
    assertTrue(content.getValue("Author/Book/01.mp3").contentEquals(File(dir, "folder-1/000.m4a").readBytes()))
    assertTrue(content.getValue("Author/Book/02.mp3").contentEquals(File(dir, "folder-1/001.m4a").readBytes()))
    assertFalse("no part or etag left", File(dir, "folder-1").list()!!.any { it.endsWith(".part") || it.endsWith(".etag") })
  }

  // fe#320 parity: a 200 answer the watch can't decode fails the book with its own words; it is no
  // wait on the connection, so it does not retry for good.
  @Test
  fun anAnswerTheWatchCantReadFailsTheBook() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.answers += { throw kotlinx.serialization.SerializationException("Unexpected JSON token") }
    assertEquals(BookDownload.Outcome.Failed, run(server, idx).run())
    val r = idx.record(REF)!!
    assertEquals(WatchStateBook.State.FAILED, r.state)
    assertEquals(RenditionPlan.UNREADABLE, r.message)
    assertTrue(server.downloads.isEmpty())
  }

  @Test
  fun aCutFileResumesWithRangeAndIfRange() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.cutAfter = 1000
    assertEquals(BookDownload.Outcome.Retry, run(server, idx).run())
    assertEquals(BookDownload.WAITING_FOR_CONNECTION, idx.record(REF)!!.message)
    assertEquals(1000L, File(dir, "folder-1/000.m4a.part").length())
    // The worker runs again (a new process): it carries on from byte 1000.
    assertEquals(BookDownload.Outcome.Done, run(server, idx).run())
    assertEquals(Triple("Author/Book/01.mp3", 1000L, "\"v1\""), server.downloads[1])
    assertEquals("the item is read once", 1, server.calls.count { it == "item" })
    assertTrue(content.getValue("Author/Book/01.mp3").contentEquals(File(dir, "folder-1/000.m4a").readBytes()))
  }

  @Test
  fun aChangedFileStartsAgainFromZero() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.cutAfter = 1000
    run(server, idx).run()
    server.etag = "\"v2\""
    assertEquals(BookDownload.Outcome.Done, run(server, idx).run())
    assertEquals("asked to resume, answered whole", Triple("Author/Book/01.mp3", 1000L, "\"v1\""), server.downloads[1])
    assertTrue(content.getValue("Author/Book/01.mp3").contentEquals(File(dir, "folder-1/000.m4a").readBytes()))
  }

  @Test
  fun aPartAlreadyWholeStartsAgainInsteadOfFailing() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.cutAfter = 1000
    run(server, idx).run()
    // Killed after the last byte and before the rename: the part holds the whole file.
    File(dir, "folder-1/000.m4a.part").writeBytes(content.getValue("Author/Book/01.mp3"))
    assertEquals(BookDownload.Outcome.Done, run(server, idx).run())
    assertEquals("asked for what is past the end (416)", Triple("Author/Book/01.mp3", 3000L, "\"v1\""), server.downloads[1])
    assertEquals("then the whole file", Triple("Author/Book/01.mp3", 0L, null), server.downloads[2])
    assertTrue(content.getValue("Author/Book/01.mp3").contentEquals(File(dir, "folder-1/000.m4a").readBytes()))
    assertEquals(WatchStateBook.State.READY, idx.record(REF)!!.state)
  }

  @Test
  fun aWeakETagIsNeverSentAsIfRange() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.etag = "W/\"v1\""
    server.cutAfter = 1000
    run(server, idx).run()
    run(server, idx).run()
    assertEquals(Triple("Author/Book/01.mp3", 0L, null), server.downloads[1])
    assertFalse(BookDownload.isStrong("W/\"v1\""))
    assertTrue(BookDownload.isStrong("\"v1\""))
  }

  @Test
  fun aRerunSkipsWhatLanded() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    run(server, idx).run()
    idx.update(REF) { it.copy(state = WatchStateBook.State.DOWNLOADING) }
    val before = server.downloads.size
    assertEquals(BookDownload.Outcome.Done, run(server, idx).run())
    assertEquals(before, server.downloads.size)
  }

  @Test
  fun refusedWhenItWouldNotLeave200MBFree() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val storage = DirStorage(dir, free = RenditionPlan.HEADROOM_BYTES + 4999)
    assertEquals(BookDownload.Outcome.Failed, run(FakeServer(content), idx, storage).run())
    val r = idx.record(REF)!!
    assertEquals(WatchStateBook.State.FAILED, r.state)
    assertEquals(
      "Not enough space on this watch: it needs 5 KB and keeps 200 MB free; 200 MB is free.",
      r.message,
    )
    storage.free = RenditionPlan.HEADROOM_BYTES + 5000
    idx.enqueue(REF, "Book", null, T0)
    assertEquals(BookDownload.Outcome.Done, run(FakeServer(content), idx, storage).run())
  }

  @Test
  fun thirtyMinutesOfPreparingHandsOverToTheBackoff() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    repeat(200) { server.answers += { RenditionsAnswer("watch", listOf(pending("Author/Book/01.mp3", 60.0), pending("Author/Book/02.mp3"))) } }
    assertEquals(BookDownload.Outcome.Retry, run(server, idx).run())
    assertEquals(30, sleeps.size)
    assertEquals(BookDownload.WAITING_FOR_SERVER, idx.record(REF)!!.message)
    assertEquals(WatchStateBook.State.PREPARING, idx.record(REF)!!.state)
  }

  @Test
  fun aPendingRefusalWaitsThenCarriesOn() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.downloadError = APIError(503, "rendition_pending", null, 20.0)
    assertEquals(BookDownload.Outcome.Done, run(server, idx).run())
    assertEquals(listOf(20.0), sleeps)
  }

  @Test
  fun refusalsEndWithTheirMessage() = runTest {
    for ((error, message) in
      listOf(
        APIError(401) to "Signed out. Set up the watch again from your phone.",
        APIError(401, fromProxy = true) to UnauthorizedOrigin.REFUSED,
        APIError(404, "not_found") to "This book is no longer on the server.",
        APIError(422, "rendition_failed") to "A file of this book can't be made for the watch.",
        APIError(404, "rendition_unavailable") to "This server can't make books for the watch now.",
      )) {
      val idx = DownloadIndex(null) { "f" }
      idx.enqueue(REF, "Book", null, T0)
      val server = FakeServer(content)
      server.downloadError = error
      assertEquals(BookDownload.Outcome.Failed, run(server, idx).run())
      assertEquals(message, idx.record(REF)!!.message)
    }
  }

  @Test
  fun noChaptersIsKeptOnlyForItsOwnAnswer() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.chaptersError = APIError(404, "not_found")
    assertEquals(BookDownload.Outcome.Done, run(server, idx).run())
    val passing = DownloadIndex(null) { "g" }
    passing.enqueue(REF, "Book", null, T0)
    server.chaptersError = APIError(500)
    assertEquals("a passing failure is not kept as no chapters", BookDownload.Outcome.Retry, run(server, passing).run())
    assertTrue(passing.record(REF)!!.files.isEmpty())
  }

  @Test
  fun anAnswerWithoutTheBooksFilesFailsAndForgetsThem() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.answers += { RenditionsAnswer("watch", listOf(ready("Author/Book/other.mp3", 10))) }
    assertEquals(BookDownload.Outcome.Failed, run(server, idx).run())
    assertEquals(BookDownload.CHANGED_ON_SERVER, idx.record(REF)!!.message)
    assertTrue(idx.record(REF)!!.files.isEmpty())
  }

  @Test
  fun aRemovedRecordEndsTheRun() = runTest {
    val idx = index()
    assertEquals(BookDownload.Outcome.Gone, run(FakeServer(content), idx).run())
  }

  // fe#413: the book removed while its item, chapters or place is read: the run asks nothing more of
  // the server (no prepare for a book no longer here), keeps no item and ends as Gone.
  @Test
  fun aRemovalDuringTheItemReadsAsksNothingMore() = runTest {
    val reads = listOf("item", "chapters", "progress")
    for (during in reads) {
      val idx = DownloadIndex(null) { "g" }
      idx.enqueue(REF, "Book", null, T0)
      val server = FakeServer(content)
      server.answering = { if (it == during) idx.remove(REF) }
      val storage = DirStorage(dir)
      assertEquals(during, BookDownload.Outcome.Gone, run(server, idx, storage).run())
      assertEquals(during, reads.subList(0, reads.indexOf(during) + 1), server.calls)
      assertNull(during, storage.loadItem(REF))
      assertTrue(during, server.downloads.isEmpty())
    }
  }

  // fe#413: removed while the run waits on the server's prepare: it asks nothing more after the wait.
  @Test
  fun aRemovalWhileThePrepareIsWaitedOnAsksNothingMore() = runTest {
    val idx = DownloadIndex(null) { "g" }
    idx.enqueue(REF, "Book", null, T0)
    val server = FakeServer(content)
    server.answers += { RenditionsAnswer("watch", listOf(pending("Author/Book/01.mp3", 40.0), pending("Author/Book/02.mp3"))) }
    val outcome = BookDownload(server, idx, DirStorage(dir), REF, clock = { now }, sleep = { idx.remove(REF) }).run()
    assertEquals(BookDownload.Outcome.Gone, outcome)
    assertEquals(listOf("item", "chapters", "progress", "prepare"), server.calls)
    assertTrue(server.downloads.isEmpty())
  }

  // fe#285: the book removed (on the main thread) just as its run is about to make the folder: the
  // run never makes it again after the removal, so no folder is left that no record names.
  @Test
  fun aRemovalAsTheRunMakesTheFolderLeavesNoFolder() = runTest {
    val idx = index()
    idx.enqueue(REF, "Book", null, T0)
    var asked = 0
    val storage =
      object : BookStorage by DirStorage(dir) {
        override fun folder(record: DownloadRecord): File {
          val folder = File(dir, record.folder)
          // The first ask is the space check's; the second is the first file's, before its folder is made.
          if (++asked == 2) {
            // The listener's Remove on another thread, as AppModel.removeBook does it.
            val other = Thread { idx.remove(REF) { folder.deleteRecursively() } }
            other.start()
            other.join(500)
          }
          return folder
        }
      }
    val outcome = BookDownload(FakeServer(content), idx, storage, REF, clock = { now }, sleep = {}).run()
    assertEquals(BookDownload.Outcome.Gone, outcome)
    assertNull(idx.record(REF))
    assertFalse("no folder made again", File(dir, "folder-1").exists())
  }
}

class DownloadIndexTest {
  private val dir = tempDir()

  @After
  fun tearDown() {
    dir.deleteRecursively()
  }

  @Test
  fun publishesAndClearsTheWifiWaitWithoutAStageChange() {
    val idx = DownloadIndex(null) { "f" }
    idx.enqueue(REF, "Book", null, T0)
    val before = idx.news.value
    idx.update(REF) { it.copy(waitingForWifi = true) }
    assertTrue(idx.record(REF)!!.stateBook().waitingForWifi)
    assertEquals(before + 1, idx.news.value)
    idx.update(REF) { it.copy(slow = true) }
    assertFalse(idx.record(REF)!!.stateBook().waitingForWifi)
    assertEquals(before + 2, idx.news.value)
    idx.update(REF) { it.copy(slow = false, state = WatchStateBook.State.READY) }
    assertFalse(idx.record(REF)!!.stateBook().waitingForWifi)
  }

  @Test
  fun queuesOnceAndRetriesOnlyAFailedBook() {
    val idx = DownloadIndex(null) { "f" }
    assertTrue(idx.enqueue(REF, "Book", null, T0))
    assertFalse("already on its way", idx.enqueue(REF, "Book", null, T0))
    idx.update(REF) { it.copy(state = WatchStateBook.State.FAILED, message = "no") }
    assertTrue(idx.enqueue(REF, "Book", null, T0))
    assertEquals(WatchStateBook.State.QUEUED, idx.record(REF)!!.state)
    assertNull(idx.record(REF)!!.message)
  }

  // fe#219: a retry is a new ask, as on the Apple Watch, so a remove asked before it leaves it.
  @Test
  fun aRetryCountsAsQueuedWhenItWasAskedFor() {
    val idx = DownloadIndex(null) { "f" }
    idx.enqueue(REF, "Book", null, T0, sentAt = T0.addingSeconds(-60.0))
    idx.update(REF) { it.copy(state = WatchStateBook.State.FAILED) }
    val later = T0.addingSeconds(30.0)
    // Try again on the watch: its own clock, not the phone's first send.
    idx.enqueue(REF, "Book", null, later)
    assertEquals(later, idx.record(REF)!!.queuedAt)
    val remove = RemoveMessage("srv", 7, REF, sentAt = T0)
    assertFalse("a remove asked before the retry", PhoneMessages.removeApplies(remove, idx.record(REF)!!.queuedAt))
    // The phone's book sent again: its time.
    idx.update(REF) { it.copy(state = WatchStateBook.State.FAILED) }
    idx.enqueue(REF, "Book", null, T0.addingSeconds(90.0), sentAt = T0.addingSeconds(45.0))
    assertEquals(T0.addingSeconds(45.0), idx.record(REF)!!.queuedAt)
  }

  @Test
  fun aSendAgainAdvancesTheKeptCopyAndSurvivesARestart() {
    val file = File(dir, "downloads.json")
    val idx = DownloadIndex(file) { "f" }
    idx.enqueue(REF, "Book", null, T0.plusSeconds(200), sentAt = T0)
    idx.update(REF) { it.copy(state = WatchStateBook.State.READY) }
    val original = idx.record(REF)!!
    val later = T0.plusSeconds(10)
    val news = idx.news.value
    assertEquals(T0, original.stateBook().addedAt)
    assertTrue(idx.noteAsked(REF, later))
    assertTrue(idx.noteAsked(REF, later))
    assertTrue(idx.noteAsked(REF, T0))
    assertTrue(idx.noteAsked(REF, null))
    assertEquals(news + 1, idx.news.value)
    val copy = DownloadIndex(file).record(REF)!!
    assertEquals(original.copy(sentAt = later), copy)
    assertEquals(later, copy.stateBook().addedAt)
    assertFalse(PhoneMessages.removeApplies(RemoveMessage("srv", 7, REF, sentAt = T0.plusSeconds(600), askedAt = T0), copy.queuedAt))
  }

  @Test
  fun aSendAgainStaysHeldUntilItsTimeIsSaved() {
    val file = File(dir, "downloads.json")
    val idx = DownloadIndex(file)
    idx.enqueue(REF, "Book", null, T0)
    val heldFile = File(dir, "held.json")
    val held = HeldBooks(heldFile)
    val book = BookMessage("srv", 7, REF, "Book", askedAt = T0.plusSeconds(10))
    held.hold(book, T0.plusSeconds(50))
    val unblock = blockRead(file)
    held.settle(book.accountId, listOf(REF), T0) { idx.noteAsked(it.ref, it.orderedAt) }
    assertFalse(idx.saved)
    assertEquals(listOf(book), HeldBooks(heldFile).books.map { it.book })
    unblock()
    assertFalse(idx.enqueue(REF, "Book", null, T0))
    assertTrue(idx.saved)
    val again = DownloadIndex(file)
    HeldBooks(heldFile).settle(book.accountId, listOf(REF), T0) { again.noteAsked(it.ref, it.orderedAt) }
    assertTrue(HeldBooks(heldFile).books.isEmpty())
    assertEquals(book.askedAt, DownloadIndex(file).record(REF)!!.queuedAt)
  }

  @Test
  fun survivesAKillAndForgetsTheFileWhenEmpty() {
    val file = File(dir, "downloads.json")
    val idx = DownloadIndex(file) { "f" }
    idx.enqueue(REF, "Book", "Ann", T0, sentAt = T0.addingSeconds(-5.0))
    val again = DownloadIndex(file)
    assertEquals(idx.records.value, again.records.value)
    assertEquals(T0.addingSeconds(-5.0), again.record(REF)!!.queuedAt)
    again.removeAll()
    assertFalse(file.exists())
    assertTrue(again.saved)
  }

  @Test
  fun anUnsavedIndexSaysSo() {
    val blocker = File(dir, "blocker").apply { writeText("x") }
    val idx = DownloadIndex(File(blocker, "downloads.json"))
    idx.enqueue(REF, "Book", null, T0)
    assertFalse(idx.saved)
    assertEquals(1, idx.records.value.size)
  }

  @Test
  fun anUpdateOfAGoneRecordIsNothing() {
    val idx = DownloadIndex(null)
    assertNull(idx.update(REF) { it.copy(title = "x") })
    assertNull(idx.remove(REF))
  }

  // fe#285: a removal takes the record first, then the files under the same lock (a kill between
  // leaves a folder no record names), and the next launch drops such folders.
  @Test
  fun aRemovalTakesTheRecordThenItsFilesAndTheLaunchDropsOrphans() {
    val books = File(dir, "books").apply { mkdirs() }
    var n = 0
    val idx = DownloadIndex(File(dir, "downloads.json")) { "folder-${++n}" }
    idx.enqueue(REF, "Book", null, T0)
    idx.enqueue(BookRef(3, "Author/Other"), "Other", null, T0)
    File(books, "folder-1").mkdirs()
    File(books, "folder-2/000.m4a").apply { parentFile.mkdirs() }.writeText("x")
    File(books, "folder-left/000.m4a").apply { parentFile.mkdirs() }.writeText("x")
    File(books, "not-a-folder").writeText("x")
    var recordWhileRemoving: DownloadRecord? = idx.record(REF)
    idx.remove(REF) { r ->
      recordWhileRemoving = idx.record(REF)
      assertEquals("folder-1", r.folder)
    }
    assertNull("the record went first", recordWhileRemoving)
    // A kill there: folder-1 is still on the disk. The next launch drops it and folder-left.
    DownloadIndex(File(dir, "downloads.json")).dropOrphans(books)
    assertEquals(listOf("folder-2", "not-a-folder"), books.list()!!.sorted())
    // An index that can't be read (nor moved aside) says nothing of the books: none are dropped.
    val stuck = File(dir, "stuck").apply { mkdirs() }
    File(stuck, "downloads.json").writeText("{not json")
    stuck.setWritable(false)
    try {
      val unread = DownloadIndex(File(stuck, "downloads.json"))
      if (File(stuck, "downloads.json").exists()) {
        unread.dropOrphans(books)
        assertEquals(listOf("folder-2", "not-a-folder"), books.list()!!.sorted())
      }
    } finally {
      stuck.setWritable(true)
    }
  }

  // fe#459: gigabytes going hold nobody up. The index answers another thread while a folder is
  // deleted, and a book queued meanwhile keeps its own.
  @Test
  fun orphansAreDeletedOffTheIndexsLock() {
    val books = File(dir, "books").apply { mkdirs() }
    File(books, "folder-left").mkdirs()
    val idx = DownloadIndex(File(dir, "downloads.json")) { "folder-new" }
    idx.dropOrphans(books) { orphan ->
      val other = thread {
        idx.enqueue(REF, "Book", null, T0)
        File(books, "folder-new").mkdirs()
      }
      other.join(5_000)
      assertFalse("the index was held", other.isAlive)
      orphan.deleteRecursively()
    }
    assertEquals(listOf("folder-new"), books.list()!!.toList())
    assertEquals("folder-new", idx.record(REF)!!.folder)
  }

  // A full disk does not take the index a removal writes; the files' going makes room, so it is
  // written again then, and a kill after never brings the record back without its files.
  @Test
  fun aRemovalWritesTheIndexAgainOnceItsFilesMadeRoom() {
    val file = File(dir, "downloads.json")
    val idx = DownloadIndex(file)
    idx.enqueue(REF, "Book", null, T0)
    idx.enqueue(BookRef(3, "Author/Other"), "Other", null, T0)
    // A folder in the file's way fails the write, as a full disk would (for any user).
    file.delete()
    File(file, "x").apply { parentFile.mkdirs() }.writeText("")
    var savedWhileRemoving = true
    idx.remove(REF) {
      savedWhileRemoving = idx.saved
      file.deleteRecursively()
    }
    assertFalse("the first write failed", savedWhileRemoving)
    assertTrue(idx.saved)
    assertEquals(listOf(BookRef(3, "Author/Other")), DownloadIndex(file).records.value.map { it.ref })
  }

  // An index that does not decode is set aside and the watch starts with no books (fe#219), but
  // that launch does not know which books the folders hold: it drops none of them. Nor does a
  // later launch, whose new index reads cleanly but says nothing of the books the one set aside
  // named: while that file is there, every folder stays. Leaving the account removes both.
  @Test
  fun anIndexSetAsideAsUnreadableDropsNoFolder() {
    val books = File(dir, "books").apply { mkdirs() }
    File(books, "folder-1/000.m4a").apply { parentFile.mkdirs() }.writeText("x")
    File(books, "folder-2").mkdirs()
    val index = File(dir, "downloads.json").apply { writeText("{not json") }
    val unread = DownloadIndex(index)
    assertTrue(unread.records.value.isEmpty())
    assertFalse("set aside", index.exists())
    unread.dropOrphans(books)
    assertEquals(listOf("folder-1", "folder-2"), books.list()!!.sorted())
    // A book queued since (its record written) does not make that launch's index a clean read.
    unread.enqueue(REF, "Book", null, T0)
    unread.dropOrphans(books)
    assertEquals(listOf("folder-1", "folder-2"), books.list()!!.sorted())
    // The next launch reads the index written since, which names one book: the folders of the
    // books the old index named are no orphans of it.
    DownloadIndex(index).dropOrphans(books)
    assertEquals(listOf("folder-1", "folder-2"), books.list()!!.sorted())
    // Nor with no index at all (its last book removed).
    unread.remove(REF)
    assertFalse(index.exists())
    DownloadIndex(index).dropOrphans(books)
    assertEquals(listOf("folder-1", "folder-2"), books.list()!!.sorted())
    assertTrue("kept aside", hasDownloadsAside(dir))
  }

  // Leaving the account removes every book and the index set aside with them, so the next
  // account's launches drop orphans again.
  @Test
  fun leavingTheAccountRemovesTheIndexSetAside() {
    val books = File(dir, "books").apply { mkdirs() }
    File(books, "folder-1/000.m4a").apply { parentFile.mkdirs() }.writeText("x")
    val index = File(dir, "downloads.json").apply { writeText("{not json") }
    val unread = DownloadIndex(index)
    assertTrue(hasDownloadsAside(dir))
    var asideWhileRemoving = false
    unread.removeAll {
      asideWhileRemoving = hasDownloadsAside(dir)
      books.deleteRecursively()
    }
    assertTrue("the books go first: a kill between leaves the folders kept, not orphans", asideWhileRemoving)
    assertFalse(hasDownloadsAside(dir))
    // A kill inside a later removal leaves an orphan, and the launch drops it.
    File(books, "folder-left/000.m4a").apply { parentFile.mkdirs() }.writeText("x")
    DownloadIndex(index).dropOrphans(books)
    assertTrue(books.list()!!.isEmpty())
  }

  @Test
  fun aRecordQueuedWithoutTheSendTimeUsesItsOwn() {
    val idx = DownloadIndex(null)
    idx.enqueue(REF, "Book", null, T0)
    assertEquals(T0, idx.record(REF)!!.queuedAt)
  }
}

class ContinueRowsTest {
  /** The Apple Watch's vectors (watch-core WatchScreenTests.testARetaggedTitleReachesAKeptCopyOnlyWhenItChanged). */
  @Test
  fun aRetaggedTitleReachesAKeptCopyOnlyWhenItChanged() {
    fun of(title: String, author: String?) = TitleRefresh.of("T", "A", BOOK.copy(title = title, author = author))
    assertNull(of("T", "A"))
    assertEquals(TitleRefresh.Names("New", "A"), of("New", "A"))
    assertEquals(TitleRefresh.Names("T", "B"), of("T", "B"))
    assertEquals(TitleRefresh.Names("T", null), of("T", null))
    assertNull(of("  ", "A"))
    assertEquals(TitleRefresh.Names("T", "B"), of("  ", "B"))
    val record = DownloadRecord(REF, "T", "A", "f", WatchStateBook.State.READY, addedAt = T0)
    assertTrue(record.withTitle(BOOK.copy(title = "T", author = "A")) === record)
    assertEquals("New", record.withTitle(BOOK.copy(title = "New", author = "A")).title)
  }

  @Test
  fun aRowNeedsMetadataWhenNeverReadADayOnOrWhenTheClockMovesBack() {
    val row = ContinueRow(REF, "T", null, 0.0, 1.0, "then")
    assertTrue(row.needsMetadata(T0))
    val read = row.copy(metadataReadAt = T0)
    assertFalse(read.needsMetadata(T0.plusSeconds(3600)))
    assertTrue(read.needsMetadata(T0.plusSeconds(24 * 3600)))
    assertTrue(read.needsMetadata(T0.minusSeconds(1)))
  }

  private fun row(path: String, updated: String, position: Double = 10.0, finished: Boolean = false, duration: Double = 100.0) =
    ProgressRow(libraryId = 1, path = path, position = position, duration = duration, finished = finished, version = 4, updatedAt = updated)

  @Test
  fun asksForTitlesAndFallsBackToTheCacheThenTheFileName() = runTest {
    val fetched = ArrayList<BookRef>()
    val rows =
      ContinueRows.build(
        listOf(row("A/Cached", "2026-11-03T00:00:00Z"), row("A/Fetched", "2026-11-02T00:00:00Z"), row("A/Nothing", "2026-11-01T00:00:00Z")),
        cached = { if (it.path == "A/Cached") BOOK.copy(title = "Cached") else null },
        fetch = {
          fetched += it
          if (it.path == "A/Fetched") BOOK.copy(title = "Fetched", author = "Bo") else null
        },
      )!!
    assertEquals(listOf("Cached", "Fetched", "Nothing"), rows.map { it.title })
    assertEquals(listOf("A/Cached", "A/Fetched", "A/Nothing"), fetched.map { it.path })
    assertEquals("Bo", rows[1].author)
    assertEquals(0.1, rows[0].fraction, 1e-9)
  }

  @Test
  fun aRowKeepsTheLastSpanTheServerNamed() = runTest {
    val span = LastSpan("2026-11-03T00:00:00.000Z", 10.0)
    val rows = ContinueRows.build(listOf(row("A/Book", "2026-11-03T00:00:00Z").copy(lastSpan = span)), cached = { null }, fetch = { null })!!
    assertEquals(span, rows.single().keptPlace().lastSpan)
  }

  @Test
  fun metadataRefreshesOnRequestAfterADayOrWhenTheClockMovesBack() = runTest {
    val progress = row("A/Book", "2026-11-03T00:00:00Z")
    val old = ContinueRow(progress.ref, "Old", "Ann", 3.0, 100.0, progress.updatedAt, metadataReadAt = T0)
    var reads = 0
    suspend fun refresh(after: Long, force: Boolean = false, book: Book? = BOOK.copy(title = "New", author = null),
                        prior: ContinueRow = old): ContinueRow =
      ContinueRows.build(
        listOf(progress), cached = { null }, fetch = { reads++; book },
        previous = listOf(prior), now = T0.plusSeconds(after), refreshTitles = force,
      )!!.single()
    assertEquals("Old", refresh(86_399).title)
    assertEquals(0, reads)
    assertEquals("New", refresh(86_400).title)
    assertEquals("New", refresh(-1).title)
    assertNull(refresh(1, force = true).author)
    val failed = refresh(86_400, book = null)
    assertEquals(old.title, failed.title)
    assertEquals(old.metadataReadAt, failed.metadataReadAt)
    assertEquals(progress.position, failed.position, 0.0)
    assertEquals("Old", refresh(86_401, book = BOOK.copy(title = "  ")).title)
    assertEquals("New", refresh(1, prior = old.copy(metadataReadAt = null)).title)
  }

  @Test
  fun atMostTenReads() = runTest {
    var reads = 0
    val all = (0 until 15).map { row("A/$it", "2026-11-%02dT00:00:00Z".format(it + 1)) }
    val rows = ContinueRows.build(all, cached = { null }, fetch = { reads++; null })!!
    assertEquals(ContinueRows.LIMIT, rows.size)
    assertEquals(ContinueRows.LIMIT, reads)
  }

  @Test
  fun aRefreshNoLongerWantedGivesNothing() = runTest {
    var wanted = true
    val rows =
      ContinueRows.build(
        listOf(row("A/1", "2026-11-03T00:00:00Z"), row("A/2", "2026-11-02T00:00:00Z")),
        cached = { null },
        fetch = {
          wanted = false
          null
        },
        stillWanted = { wanted },
      )
    assertNull(rows)
  }

  @Test
  fun theKeptPlaceIsTheRowsServerPlace() {
    val r = ContinueRow(REF, "T", null, 42.0, 100.0, "2026-11-03T00:00:00Z", 7, "dev", 1.5)
    val p = r.keptPlace()
    assertEquals(42.0, p.position, 0.0)
    assertEquals(7, p.version)
    assertEquals("dev", p.deviceId)
    assertEquals(1.5, p.playbackSpeed)
    assertEquals(REF, p.ref)
    assertNull(p.lastSpan)
    // fe#421: the cut it names goes with it, as the Apple Watch keeps the whole row.
    val span = LastSpan("2026-11-03T00:00:00.000Z", 42.0)
    assertEquals(span, r.copy(lastSpan = span).keptPlace().lastSpan)
  }
}

class LabelsTest {
  @Test
  fun bytesInDecimalUnits() {
    assertEquals("0 bytes", Labels.bytes(0))
    assertEquals("1 byte", Labels.bytes(1))
    assertEquals("999 bytes", Labels.bytes(999))
    assertEquals("5 KB", Labels.bytes(5000))
    assertEquals("200 MB", Labels.bytes(200_000_000))
    assertEquals("3.4 MB", Labels.bytes(3_400_000))
    assertEquals("1.2 GB", Labels.bytes(1_234_000_000))
    assertEquals("2 GB", Labels.bytes(2_000_000_000))
  }

  @Test
  fun clockAndStates() {
    assertEquals("0:00", Labels.clock(-3.0))
    assertEquals("2:03", Labels.clock(123.4))
    assertEquals("1:02:03", Labels.clock(3723.0))
    assertEquals("0:00", Labels.clock(Double.NaN))
    assertEquals("Couldn't download", Labels.state(WatchStateBook.State.FAILED))
    assertEquals("1 listening update has", Labels.updates(1))
    assertEquals("3 listening updates have", Labels.updates(3))
  }
}
