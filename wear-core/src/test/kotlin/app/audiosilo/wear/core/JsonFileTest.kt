// JsonFile's write path: whole, atomic, and synced to the disk for the files that hold listening
// (the outbox, the open span, the places), so a battery death never leaves one empty.
package app.audiosilo.wear.core

import java.io.File
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeFalse
import org.junit.Before
import org.junit.Test

class JsonFileTest {
  private lateinit var dir: File
  private val synced = ArrayList<String>()

  @Before
  fun setUp() {
    dir = tempDir()
    JsonFile.onSynced = { synchronized(synced) { synced += it.name } }
  }

  @After
  fun tearDown() {
    JsonFile.onSynced = null
    dir.deleteRecursively()
  }

  private fun leftovers(): List<String> = dir.listFiles()!!.map { it.name }.filter { it.endsWith(".tmp") }

  @Test
  fun aDurableWriteLandsWholeLeavesNoTempAndIsSynced() {
    val file = JsonFile(File(dir, "doc.json"), ListSerializer(String.serializer()), durable = true)
    assertTrue(file.write(listOf("one", "two")))
    assertTrue(file.write(listOf("three")))
    assertEquals(listOf("three"), file.read())
    assertEquals(emptyList<String>(), leftovers())
    assertEquals(listOf("doc.json", "doc.json"), synced)
  }

  @Test
  fun aPlainWriteLandsTheSameWithoutASync() {
    val file = JsonFile(File(dir, "cache.json"), ListSerializer(String.serializer()))
    assertTrue(file.write(listOf("one")))
    assertEquals(listOf("one"), file.read())
    assertEquals(emptyList<String>(), leftovers())
    assertEquals(emptyList<String>(), synced)
  }

  @Test
  fun aWriteIntoAFolderThatCannotBeMadeLeavesNothingBehind() {
    // A file where its folder should be: nothing lands, nothing is synced, the old file stays.
    val blocker = File(dir, "blocker").apply { writeText("x") }
    val file = JsonFile(File(blocker, "doc.json"), ListSerializer(String.serializer()), durable = true)
    assertFalse(file.write(listOf("one")))
    assertEquals("x", blocker.readText())
    assertEquals(emptyList<String>(), synced)
  }

  @Test
  fun aFailedMoveRemovesItsTempAndKeepsTheOldFile() {
    // A folder where the file should be: the move fails after the bytes are written.
    File(dir, "doc.json").mkdirs()
    File(dir, "doc.json/inside").writeText("x")
    val file = JsonFile(File(dir, "doc.json"), ListSerializer(String.serializer()), durable = true)
    assertFalse(file.write(listOf("one")))
    assertEquals(emptyList<String>(), leftovers())
    assertTrue(File(dir, "doc.json/inside").isFile)
  }

  @Test
  fun theOutboxSyncsItsEventsButNotItsStatus() {
    val outbox = Outbox(dir, AckStore(File(dir, "acks.json")), DEVICE_ID)
    outbox.append(listOf(listen("e1")))
    assertTrue("outbox.json" in synced)
    assertFalse("sync-state.json" in synced)
    assertEquals(listOf("e1"), Outbox(dir, AckStore(null), DEVICE_ID).events.map { it.id })
    outbox.apply(SyncResponse(results = listOf(SyncResult("e1", "applied"))), outbox.events, null, null, tookStay = false)
    assertTrue(File(dir, "sync-state.json").isFile)
    assertFalse("sync-state.json" in synced)
    outbox.append(listOf(listen("e2")))
    synced.clear()
    outbox.discardAll()
    assertFalse(File(dir, "sync-state.json").exists())
    assertEquals(listOf("outbox.json"), synced)
    assertEquals(emptyList<String>(), leftovers())
  }

  @Test
  fun theOpenSpanIsSynced() {
    val store = fileSpanStore(dir)
    val end = SpanEnd(10.0, "A/Folder/1.mp3", 10.0)
    val span =
      OpenSpan(2, "A/Folder", end, end, 100.0, 1.0, iso("2026-10-25T07:00:00.000Z"),
        iso("2026-10-25T07:00:05.000Z"), ListeningStart.RESUME, null, "span-1")
    store.save(span)
    assertEquals(listOf("open-span.json"), synced)
    assertEquals(span, store.load())
    synced.clear()
    val move = RecoveredMove(BookRef(2, "A/Folder"), ListeningStart.MOVED_BACK)
    store.saveMove(move)
    assertEquals(listOf("open-span-move.json"), synced)
    assertEquals(move, store.loadMove())
  }

  @Test
  fun thePlacesAreSyncedAndTheAcksAreNot() {
    val ref = BookRef(2, "A/Folder")
    PlaceStore(File(dir, "places.json")).set(ref, LocalPlace(42.0, at = iso("2026-10-25T07:00:00.000Z")))
    AckStore(File(dir, "acks.json")).ack(ref, 7)
    assertEquals(listOf("places.json"), synced)
    assertEquals(42.0, PlaceStore(File(dir, "places.json")).place(ref)!!.position, 0.0)
  }

  @Test
  fun acksPlacesAndSyncFailuresRecoverTheirDiskStateBeforeSavingNewChanges() {
    val old = BookRef(1, "Old")
    val added = BookRef(1, "New")
    val removed = BookRef(1, "Removed")
    val at = iso("2026-10-25T07:00:00Z")
    val ackFile = File(dir, "acks.json")
    AckStore(ackFile).apply { ack(old, 8); ignoreOffer(old, "first") }
    val placeFile = File(dir, "places.json")
    val place = LocalPlace(30.0, at = at)
    PlaceStore(placeFile).apply { set(old, place); set(removed, place) }
    fun reject(outbox: Outbox, id: String) {
      val event = listen(id)
      outbox.append(listOf(event))
      outbox.apply(SyncResponse(results = listOf(SyncResult(id, "rejected", reason = "invalid"))),
        listOf(event), null, null, false)
    }
    reject(Outbox(dir, AckStore(null), DEVICE_ID, clock = { at }), "first")
    val unblock = listOf(ackFile, placeFile, File(dir, "sync-state.json")).map(::blockRead)
    val acks = AckStore(ackFile)
    val places = PlaceStore(placeFile)
    val outbox = Outbox(dir, acks, DEVICE_ID, clock = { at })
    assertFalse(acks.loaded)
    assertFalse(places.loaded)
    assertFalse(outbox.syncStateLoaded)
    acks.ack(old, 2)
    acks.ignoreOffer(old, "second")
    places.recoverCuts(mapOf(old.key to place.copy(position = 1.0, at = at.minusSeconds(5))))
    places.remove(removed)
    places.set(added, place.copy(position = 12.0))
    reject(outbox, "second")
    unblock.forEach { it() }
    assertTrue(acks.loaded && places.loaded && outbox.syncStateLoaded)
    assertEquals(8, acks.ackVersion(old))
    assertEquals(listOf("first", "second"), AckStore(ackFile).ignored(old))
    assertEquals(place, places.place(old))
    assertNull(PlaceStore(placeFile).place(removed))
    assertEquals(12.0, PlaceStore(placeFile).place(added)!!.position, 0.0)
    assertEquals(listOf("first", "second"), outbox.state.failed.map { it.event.id })
    assertEquals(outbox.state, Outbox(dir, acks, DEVICE_ID).state)
  }

  // The vectors of watch-core's JSONFileTests (fe#219): each case told apart.
  @Test
  fun loadTellsMissingValueUnreadableAndCorruptApart() {
    val file = JsonFile(File(dir, "doc.json"), ListSerializer(String.serializer()))
    assertEquals(JsonLoad.Missing, file.load())
    assertTrue(file.write(listOf("one")))
    assertEquals(JsonLoad.Value(listOf("one")), file.load())
    file.file.setReadable(false)
    if (!file.file.canRead()) {
      // Where permissions hold (not as root).
      assertEquals(JsonLoad.Unreadable, file.load())
      assertNull(file.read())
    }
    file.file.setReadable(true)
    file.file.writeText("not json")
    assertEquals(JsonLoad.Corrupt, file.load())
    assertNull(file.read())
  }

  // A folder that can't be searched hides its file from File.exists: none of these may read it as gone.
  @Test
  fun aFileInAFolderThatCannotBeSearchedIsNeverTakenForGone() {
    val parent = File(dir, "private").apply { mkdir() }
    val file = JsonFile(File(parent, "doc.json"), ListSerializer(String.serializer()))
    assertTrue(file.write(listOf("one")))
    parent.setExecutable(false)
    try {
      assumeFalse(parent.canExecute())
      assertEquals(JsonLoad.Unreadable, file.load())
      assertFalse("not removed, so not stored", file.write(null))
      assertFalse("still in the way", file.setAside("doc-aside-"))
    } finally {
      parent.setExecutable(true)
    }
    assertEquals(JsonLoad.Value(listOf("one")), file.load())
  }

  @Test
  fun moveAsideKeepsTheFileBesideIt() {
    val file = JsonFile(File(dir, "downloads.json"), ListSerializer(String.serializer()))
    file.file.writeText("damaged")
    assertTrue(file.moveAside("downloads-unread-"))
    assertEquals(JsonLoad.Missing, file.load())
    val aside = dir.listFiles()!!.single { it.name.startsWith("downloads-unread-") && it.name.endsWith(".json") }
    assertEquals("damaged", aside.readText())
    assertFalse(file.moveAside("downloads-unread-"))
  }

  // An index that does not decode was read as no books, and the next save wrote over it.
  @Test
  fun aDownloadIndexThatDoesNotDecodeIsSetAsideNeverWrittenOver() {
    val main = File(dir, "downloads.json").apply { writeText("not this build's format") }
    val index = DownloadIndex(main) { "folder-1" }
    assertEquals(emptyList<DownloadRecord>(), index.records.value)
    index.enqueue(BookRef(1, "A/Book"), "Book", null, iso("2026-11-16T10:00:00Z"))
    val aside = dir.listFiles()!!.single { it.name.startsWith("downloads-unread-") }
    assertEquals("not this build's format", aside.readText())
    assertEquals(listOf("A/Book"), DownloadIndex(main).records.value.map { it.ref.path })
  }

  // An index that can't be read yet (`blockRead`). Once the real one is back, use
  // DownloadIndexJoinTests.swift's late-read vectors.
  private fun unreadIndex(main: File): DownloadIndex =
    DownloadIndex(main).also {
      assertFalse(it.loaded)
      assertFalse(it.saved)
      assertFalse(it.reload())
      assertTrue(main.isDirectory)
    }

  @Test
  fun retryReadsEveryKeptCopyEvenWhenNothingWasQueued() {
    val main = File(dir, "downloads.json")
    val ref = BookRef(1, "a")
    val original = DownloadIndex(main)
    original.enqueue(ref, "kept", null, instantAt(0.0))
    main.setReadable(false)
    try {
      assumeFalse(main.canRead())
      val index = DownloadIndex(main)
      assertFalse(index.reload())
      assertTrue("even if it could be renamed, the index stays in place", main.isFile)
      main.setReadable(true)
      assertTrue(index.reload())
      assertEquals(original.records.value, index.records.value)
      assertTrue(index.saved)
      assertFalse(hasDownloadsAside(dir))
      main.setReadable(false)
      val leaving = DownloadIndex(main)
      leaving.removeAll()
      assertTrue("sign-out can unlink an unreadable file", leaving.saved)
      assertTrue(DownloadIndex(main).records.value.isEmpty())
    } finally {
      main.setReadable(true)
    }
  }

  @Test
  fun anInaccessibleDirectoryCannotMakeAnIndexLookMissing() {
    val parent = File(dir, "private").apply { mkdir() }
    val main = File(parent, "downloads.json")
    val original = DownloadIndex(main)
    original.enqueue(BookRef(1, "a"), "kept", null, instantAt(0.0))
    parent.setExecutable(false)
    try {
      assumeFalse(parent.canExecute())
      val index = DownloadIndex(main)
      assertFalse(index.loaded)
      assertFalse(index.saved)
      parent.setExecutable(true)
      assertTrue(index.reload())
      assertEquals(original.records.value, index.records.value)
    } finally {
      parent.setExecutable(true)
    }
  }

  @Test
  fun removingTheLastRecordWhileTheFolderCannotBeSearchedIsNotSaved() {
    val parent = File(dir, "private").apply { mkdir() }
    val main = File(parent, "downloads.json")
    val ref = BookRef(1, "a")
    val index = DownloadIndex(main)
    index.enqueue(ref, "kept", null, instantAt(0.0))
    parent.setExecutable(false)
    try {
      assumeFalse(parent.canExecute())
      index.remove(ref)
      assertFalse("the old index is still there", index.saved)
    } finally {
      parent.setExecutable(true)
    }
    assertEquals(listOf(ref), DownloadIndex(main).records.value.map { it.ref })
  }

  @Test
  fun aFileThatNowDecodesIsReadBeforeRetryingAFailedMoveAside() {
    val main = File(dir, "downloads.json")
    val original = DownloadIndex(main)
    original.enqueue(BookRef(1, "a"), "kept", null, instantAt(0.0))
    val valid = main.readText()
    main.writeText("damaged")
    dir.setWritable(false)
    try {
      assumeFalse(dir.canWrite())
      val index = DownloadIndex(main)
      assertFalse(index.loaded)
      dir.setWritable(true)
      main.writeText(valid)
      assertTrue(index.reload())
      assertEquals(original.records.value, index.records.value)
      assertFalse(hasDownloadsAside(dir))
    } finally {
      dir.setWritable(true)
    }
  }

  @Test
  fun aLateReadJoinsBooksQueuedMeanwhileWithTheDiskCopyFirst() {
    val main = File(dir, "downloads.json")
    val now = instantAt(0.0)
    val a = BookRef(1, "a")
    val b = BookRef(1, "b")
    val c = BookRef(1, "c")
    val original = DownloadIndex(main)
    original.enqueue(a, "kept A", null, now)
    original.enqueue(b, "kept B", null, now)
    val unblock = blockRead(main)
    val index = unreadIndex(main)
    index.enqueue(b, "new B", null, now)
    index.enqueue(c, "new C", null, now)
    assertFalse(index.saved)
    unblock()
    index.update(c) { it.copy(title = "updated C") }
    assertEquals(listOf(a, b, c), index.records.value.map { it.ref })
    assertEquals(original.record(b), index.record(b))
    assertEquals("updated C", index.record(c)?.title)
    assertEquals(index.records.value, DownloadIndex(main).records.value)
    assertTrue(index.saved)
    assertFalse(hasDownloadsAside(dir))
  }

  @Test
  fun aLateReadAfterLeavingTheAccountDropsEveryOldRecord() {
    val main = File(dir, "downloads.json")
    val now = instantAt(0.0)
    val b = BookRef(1, "b")
    val original = DownloadIndex(main)
    original.enqueue(BookRef(1, "a"), "old A", null, now)
    original.enqueue(b, "old B", null, now)
    val unblock = blockRead(main)
    val index = unreadIndex(main)
    index.removeAll()
    assertFalse(index.saved)
    index.enqueue(b, "new B", null, now)
    val since = index.records.value
    unblock()
    assertTrue(index.reload())
    assertEquals(since, index.records.value)
    assertEquals(since, DownloadIndex(main).records.value)
  }

  // `watch-state` waits for the read (AppModel.publishState), so the read is news even when the
  // books and `saved` read as before it: an account left over an index that can't be removed.
  @Test
  fun aLateReadIsNewsEvenWithNothingChanged() {
    val main = File(dir, "downloads.json")
    DownloadIndex(main).enqueue(BookRef(1, "a"), "old A", null, instantAt(0.0))
    dir.setWritable(false)
    try {
      assumeFalse(dir.canWrite())
      val index = DownloadIndex(main)
      index.removeAll()
      assertFalse(index.loaded)
      val news = index.news.value
      assertTrue(index.reload())
      assertFalse("still in place", index.saved)
      assertTrue(index.records.value.isEmpty())
      assertEquals(news + 1, index.news.value)
    } finally {
      dir.setWritable(true)
    }
  }

  // One that can't be moved aside either is not loaded yet: nothing is written over it, the books
  // are in memory alone (`saved` false), and it is moved aside by the next read that can.
  @Test
  fun aDownloadIndexThatCantBeMovedAsideIsNeverWrittenOver() {
    val main = File(dir, "downloads.json").apply { writeText("not this build's format") }
    dir.setWritable(false)
    try {
      // Where permissions hold (not as root).
      assumeFalse(dir.canWrite())
      val index = DownloadIndex(main) { "folder-1" }
      index.enqueue(BookRef(1, "A/Book"), "Book", null, iso("2026-11-16T10:00:00Z"))
      assertFalse(index.saved)
      assertEquals("not this build's format", main.readText())
      dir.setWritable(true)
      index.update(BookRef(1, "A/Book")) { it.copy(title = "Book again") }
      assertTrue(index.saved)
      val aside = dir.listFiles()!!.single { it.name.startsWith("downloads-unread-") }
      assertEquals("not this build's format", aside.readText())
      assertEquals(listOf("Book again"), DownloadIndex(main).records.value.map { it.title })
    } finally {
      dir.setWritable(true)
    }
  }
}

/**
 * How often the playing engine syncs (PlayerEngine.tick, driven here through the same core calls):
 * once per plain 5 s tick (the open span; the place stays in memory), three times on the 15 s cut
 * (the outbox, then the next span over the closed one, then the place).
 */
class DurableRateTest {
  private lateinit var dir: File
  private lateinit var clock: TestClock
  private val synced = ArrayList<String>()
  private val ref = BookRef(2, "A/Folder")
  private val book = PlayingBook(ref, 3600.0)
  private var ids = 0

  @Before
  fun setUp() {
    dir = tempDir()
    clock = TestClock()
    ids = 0
    JsonFile.onSynced = { synchronized(synced) { synced += it.name } }
  }

  @After
  fun tearDown() {
    JsonFile.onSynced = null
    dir.deleteRecursively()
  }

  private fun at(pos: Double) = SpanEnd(pos, "A/Folder/1.mp3", pos)

  /** A kill: what the process was writing stops here. */
  private class Kill : RuntimeException("killed")

  /**
   * One launch's stores over the files in `dir`. `sent`: with the resume records
   * (`sent-places.json`) the app keeps beside them.
   */
  private inner class Launch(sent: Boolean = false) {
    val outbox =
      Outbox(
        dir,
        AckStore(null),
        DEVICE_ID,
        sentPlacesFile = if (sent) File(dir, "no_backup/sent-places.json") else null,
        clock = { clock.now },
      )
    val places = PlaceStore(File(dir, "places.json"))

    /** Set: the process is killed right after the outbox keeps the next events. */
    var killAfterAppend = false

    /** Set: the process is killed as the recorder keeps a place, before it is written. */
    var killAtPlace = false
    val spans =
      SpanRecorder(
        fileSpanStore(dir),
        AckStore(null),
        clock = { clock.now },
        newId = {
          ids += 1
          "e$ids"
        },
        emit = {
          outbox.append(it)
          if (killAfterAppend) throw Kill()
        },
        keepPlace = { r, p ->
          if (killAtPlace) throw Kill()
          places.set(r, p)
        },
        mark = outbox::mark,
      )

    /**
     * What the engine's tick stores, as PlayerEngine.tick does it (`heardAt`: its `lastAdvance`):
     * the place stamped now, and only while the audio plays (`buffering`: no place at all).
     */
    fun tick(
      pos: Double,
      keepDue: Boolean,
      cutDue: Boolean,
      reachable: Boolean = true,
      heardAt: java.time.Instant? = null,
      buffering: Boolean = false,
    ) {
      val cut = spans.playingTick(book, at(pos), 1.0, keepDue, cutDue, reachable, heardAt)
      if (!buffering) places.set(ref, LocalPlace.of(at(pos), clock.now, 1.0), save = cut)
    }

    /** The launch's recovery, as AppModel runs it. */
    fun recover() = outbox.recoverListening("a", places, spans)
  }

  private fun syncedBy(block: () -> Unit): List<String> {
    synced.clear()
    block()
    return synced.toList()
  }

  @Test
  fun aPlainTickSyncsTheOpenSpanOnly() {
    val l = Launch()
    l.spans.open(book, at(0.0), 1.0)
    clock.advance(5.0)
    assertEquals(listOf("open-span.json"), syncedBy { l.tick(5.0, keepDue = true, cutDue = false) })
    assertEquals(5.0, fileSpanStore(dir).load()!!.to.pos, 0.0)
    // The place moved in memory, not on the disk.
    assertEquals(5.0, l.places.place(ref)!!.position, 0.0)
    assertNull(PlaceStore(File(dir, "places.json")).place(ref))
  }

  @Test
  fun aCutTickWritesTheOpenSpanOnceAfterTheOutbox() {
    val l = Launch()
    l.spans.open(book, at(0.0), 1.0)
    clock.advance(15.0)
    // No keep and no removal of the closed span: the next span replaces it, after the event is kept.
    assertEquals(
      listOf("outbox.json", "open-span.json", "places.json"),
      syncedBy { l.tick(15.0, keepDue = true, cutDue = true) },
    )
    assertEquals(listOf("e1"), l.outbox.events.map { it.id })
    val stored = fileSpanStore(dir).load()!!
    assertEquals("e2", stored.id)
    assertEquals(ListeningStart.CONTINUE, stored.start)
    assertEquals(15.0, PlaceStore(File(dir, "places.json")).place(ref)!!.position, 0.0)
  }

  @Test
  fun offlineTheCutTickIsAPlainKeep() {
    val l = Launch()
    l.spans.open(book, at(0.0), 1.0)
    clock.advance(15.0)
    assertEquals(
      listOf("open-span.json"),
      syncedBy { l.tick(15.0, keepDue = true, cutDue = true, reachable = false) },
    )
    assertEquals(emptyList<ListeningEvent>(), l.outbox.events)
  }

  // fe#459: the speed changed, playing or paused, stands through a kill right behind it, whatever
  // part of a millisecond the clock was at (`PlayerEngine.setRate`).
  @Test
  fun aSpeedChangeStandsThroughAKillRightBehindIt() {
    for (playing in listOf(true, false)) for (sent in listOf(true, false)) for (fraction in listOf(0.0, 0.0002, 0.0008)) {
      dir.listFiles()!!.forEach { it.deleteRecursively() }
      val first = Launch(sent)
      first.recover()
      first.spans.open(book, at(0.0), 1.0)
      clock.advance(5.0)
      first.tick(5.0, keepDue = true, cutDue = true)
      clock.advance(2.0 + fraction)
      val heardAt = clock.now
      if (playing) {
        first.spans.cut(book, at(7.0), true, 2.0, heardAt = heardAt)
      } else {
        first.spans.close(at(7.0), heardAt)
        first.places.set(ref, LocalPlace.of(at(7.0), heardAt, 1.0))
      }
      first.places.set(ref, first.places.place(ref)!!.copy(speed = 2.0))
      val next = Launch(sent)
      next.recover()
      val case = "playing $playing, sent $sent, +$fraction"
      assertEquals(case, 7.0, next.places.place(ref)!!.position, 0.0)
      assertEquals(case, 2.0, next.places.place(ref)!!.speed!!, 0.0)
    }
  }

  @Test
  fun aKillBetweenSavesResumesWhereTheOpenSpanWasKept() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(15.0)
    first.tick(15.0, keepDue = true, cutDue = true) // saved: 15
    clock.advance(5.0)
    first.tick(20.0, keepDue = true, cutDue = false)
    clock.advance(5.0)
    first.tick(25.0, keepDue = true, cutDue = false)
    val keptAt = clock.now
    // A kill: nothing more is written. The next launch reads the saved place (15) and the open span.
    clock.advance(30.0)
    val next = Launch()
    assertEquals(15.0, next.places.place(ref)!!.position, 0.0)
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(25.0, place.position, 0.0)
    assertEquals("A/Folder/1.mp3", place.file)
    assertEquals(25.0, place.filePos!!, 0.0)
    assertEquals("the time it was heard, not the launch's", keptAt, place.at)
    assertEquals(25.0, PlaceStore(File(dir, "places.json")).place(ref)!!.position, 0.0)
    assertEquals(listOf("e1", "e2"), next.outbox.events.map { it.id })
  }

  @Test
  fun aSpanThatNeverMovedLeavesThePlace() {
    val saved = LocalPlace(40.0, at = clock.now)
    val places = PlaceStore(File(dir, "places.json"))
    places.set(ref, saved)
    // Killed right after the play opened it: the loaded place, stamped with the play's time.
    places.recover(OpenSpan(2, "A/Folder", at(10.0), at(10.0), 3600.0, 1.0, clock.now.addingSeconds(5.0),
      clock.now.addingSeconds(5.0), ListeningStart.RESUME, 0, "a"))
    assertEquals(saved, places.place(ref))
    // Kept while it buffered from the start: still the loaded place, still not heard.
    places.recover(OpenSpan(2, "A/Folder", at(10.0), at(10.0), 3600.0, 1.0, clock.now.addingSeconds(5.0),
      clock.now.addingSeconds(15.0), ListeningStart.RESUME, 0, "b"))
    assertEquals(saved, places.place(ref))
    // The player settled a hair off the place it was given: no second of it heard.
    places.recover(OpenSpan(2, "A/Folder", at(10.0), at(10.3), 3600.0, 1.0, clock.now.addingSeconds(5.0),
      clock.now.addingSeconds(15.0), ListeningStart.RESUME, 0, "d"))
    assertEquals(saved, places.place(ref))
  }

  // fe#285: the place is saved only as a span opens, so the span a kill left is the newer by the
  // order of the writes; a wall clock set back since must not hide it.
  @Test
  fun aWallClockSetBackDoesNotHideTheNewerSpan() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(15.0)
    first.tick(15.0, keepDue = true, cutDue = true) // saved: 15, stamped now
    val openedAt = clock.now
    clock.advance(-3600.0)
    clock.advance(5.0)
    first.tick(20.0, keepDue = true, cutDue = false)
    // A kill.
    val next = Launch()
    assertEquals(15.0, next.places.place(ref)!!.position, 0.0)
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(20.0, place.position, 0.0)
    assertEquals("not before the span opened, on the later clock", openedAt, place.at)
  }

  // A play after a pause opened after the pause's event was queued, so a wall clock set back
  // between the two must not hide it either (its `from` is the loaded place, not a cut's).
  @Test
  fun aWallClockSetBackDoesNotHideAPlayAfterAPause() {
    val first = Launch()
    first.recover()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(12.0)
    first.spans.close(at(12.0))
    clock.advance(-3600.0)
    first.spans.open(book, at(12.0), 1.0)
    clock.advance(5.0)
    first.tick(17.0, keepDue = true, cutDue = false)
    val keptAt = clock.now
    // A kill.
    val next = Launch()
    assertEquals(12.0, next.places.place(ref)!!.position, 0.0)
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(17.0, place.position, 0.0)
    assertEquals(keptAt, place.at)
  }

  // fe#285: a kill between the cut's append and the next span's write leaves the closed span in
  // its file at its last keep; its own event, already in the outbox, says where it ended.
  @Test
  fun aKillBetweenTheCutsEventAndItsNextSpanResumesAtTheCut() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(5.0)
    first.tick(5.0, keepDue = true, cutDue = false)
    clock.advance(5.0)
    first.tick(10.0, keepDue = true, cutDue = false)
    clock.advance(5.0)
    val cutAt = clock.now
    first.killAfterAppend = true
    assertThrows(Kill::class.java) { first.tick(15.0, keepDue = true, cutDue = true) }
    assertEquals("the span file still holds the last keep", 10.0, fileSpanStore(dir).load()!!.to.pos, 0.0)
    clock.advance(30.0)
    val next = Launch()
    assertEquals(listOf("e1"), next.outbox.events.map { it.id })
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(15.0, place.position, 0.0)
    assertEquals(cutAt, place.at)
    assertEquals(15.0, PlaceStore(File(dir, "places.json")).place(ref)!!.position, 0.0)
    assertEquals("the event goes once", listOf("e1"), next.outbox.events.map { it.id })
    assertNull(fileSpanStore(dir).load())
  }

  // fe#285: a cut right behind a bare move opens the next span with the move's reason, not
  // `continue`; it opened where the closed span ended, so a kill before its place write takes it.
  @Test
  fun aKillAfterACutBehindABareMoveResumesAtTheCut() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(14.8)
    first.spans.move(book, to = at(100.0), from = at(14.8), playing = true, speed = 1.0)
    clock.advance(0.2)
    // The cut, with nothing heard since the move: the next span is a `jump`. Killed before the place.
    first.spans.playingTick(book, at(100.2), 1.0, keepDue = true, cutDue = true, reachable = true)
    val cutAt = clock.now
    val left = fileSpanStore(dir).load()!!
    assertEquals(ListeningStart.JUMP, left.start)
    assertTrue(left.fromHeard)
    clock.advance(30.0)
    val next = Launch()
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(100.2, place.position, 0.0)
    assertEquals(cutAt, place.at)
  }

  // fe#285: buffering, the audio stands still while the 5 s keeps go on: the span ends when the
  // audio last moved, so the place a kill recovers is stamped when it was heard, not later.
  @Test
  fun aKillWhileBufferingStampsThePlaceWhenItWasHeard() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(5.0)
    val heard = clock.now
    first.tick(5.0, keepDue = true, cutDue = false, heardAt = heard)
    // Buffering: no movement for 8 s, the keeps still run.
    clock.advance(5.0)
    first.tick(5.0, keepDue = true, cutDue = false, heardAt = heard, buffering = true)
    assertEquals(heard, fileSpanStore(dir).load()!!.endedAt)
    clock.advance(3.0)
    first.tick(5.0, keepDue = true, cutDue = false, heardAt = heard, buffering = true)
    clock.advance(30.0)
    val next = Launch()
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(5.0, place.position, 0.0)
    assertEquals(heard, place.at)
  }

  // fe#285: a cut while buffering (the audio still for `Spans.STALL`) is no cut: the span closes
  // where and when the audio last moved, its place kept then, and no span follows to stand still.
  @Test
  fun aCutWhileBufferingKeepsThePlaceWhenItWasHeard() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(10.0)
    val heard = clock.now
    first.tick(10.0, keepDue = true, cutDue = false, heardAt = heard)
    clock.advance(5.0)
    first.tick(10.0, keepDue = false, cutDue = true, heardAt = heard, buffering = true)
    assertNull(fileSpanStore(dir).load())
    assertEquals(heard, ISOTime.parse((first.outbox.events.single() as SpanEvent).endedAt))
    clock.advance(2.0)
    val next = Launch()
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(10.0, place.position, 0.0)
    assertEquals(heard, place.at)
  }

  // fe#285: the place goes into places.json before the span leaves its file, so a kill during the
  // launch's own recovery finds the span again.
  @Test
  fun theRecoveredPlaceIsSavedBeforeTheSpanLeavesItsFile() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(5.0)
    first.tick(5.0, keepDue = true, cutDue = false)
    val next = Launch()
    assertEquals(listOf("places.json", "outbox.json", "open-span.json"), syncedBy { next.recover() })
  }

  // The book's end keeps its last span and its `finish` in one append: a kill right after it finds
  // both in the outbox. The span's own event ends at the book's end, so the launch restores that
  // place (where the book starts again), not the place kept before the book began its last span.
  @Test
  fun aKillInsideTheBooksLastCloseKeepsItsFinish() {
    val first = Launch()
    first.spans.open(book, at(3580.0), 1.0)
    clock.advance(15.0)
    first.tick(3595.0, keepDue = true, cutDue = false)
    clock.advance(5.0)
    first.killAfterAppend = true
    assertThrows(Kill::class.java) { first.spans.finish(book, at(3600.0)) }
    assertEquals("the span file still holds the last keep", 3595.0, fileSpanStore(dir).load()!!.to.pos, 0.0)
    val next = Launch()
    next.recover()
    assertEquals(3600.0, next.places.place(ref)!!.position, 0.0)
    assertEquals(listOf("e1"), next.outbox.events.filterIsInstance<SpanEvent>().map { it.id })
    assertEquals(listOf("finish"), next.outbox.events.filterIsInstance<FinishEvent>().map { it.kind })
  }

  // An older span of the finished book left on disk (its removal never landed) is not its last:
  // its end stays forgotten behind the finish, and the book's end stands.
  @Test
  fun anOlderSpanLeftOnDiskDoesNotUndoTheBooksEnd() {
    val first = Launch()
    first.spans.open(book, at(3500.0), 1.0)
    clock.advance(10.0)
    first.tick(3510.0, keepDue = true, cutDue = false)
    val spanFile = File(dir, "open-span.json")
    val older = spanFile.readBytes()
    clock.advance(5.0)
    first.tick(3515.0, keepDue = true, cutDue = true)
    clock.advance(85.0)
    first.spans.finish(book, at(3600.0))
    assertEquals(3600.0, PlaceStore(File(dir, "places.json")).place(ref)!!.position, 0.0)
    spanFile.writeBytes(older)
    assertEquals("e1", fileSpanStore(dir).load()!!.id)
    val next = Launch()
    next.recover()
    assertEquals(3600.0, next.places.place(ref)!!.position, 0.0)
    assertEquals(listOf("e1", "e2"), next.outbox.events.filterIsInstance<SpanEvent>().map { it.id })
  }

  // fe#321: the move a kill cut short outlives a launch that never plays (a background one).
  @Test
  fun aKilledMoveOutlivesALaunchThatNeverPlays() {
    val first = Launch()
    first.spans.open(book, at(80.0), 1.0)
    clock.advance(10.0)
    first.spans.move(book, to = at(10.0), from = at(90.0), playing = true, speed = 1.0)
    // A kill; a background launch recovers the span and ends without a play.
    Launch().recover()
    assertNull(fileSpanStore(dir).load())
    assertEquals(RecoveredMove(BookRef(2, "A/Folder"), ListeningStart.MOVED_BACK), fileSpanStore(dir).loadMove())
    // The next launch plays the book from this watch's own place: its first span is the move's.
    val third = Launch()
    third.recover()
    third.spans.prepareStart(ListeningStart.RESUME)
    third.spans.open(book, at(10.0), 1.0)
    assertEquals(ListeningStart.MOVED_BACK, third.spans.span?.start)
    assertNull("taken once", fileSpanStore(dir).loadMove())
  }

  @Test
  fun aKillBetweenTheCutsSpanAndItsPlaceResumesAtTheCut() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(15.0)
    // The cut's outbox and next span are written; the kill comes before the place is.
    first.spans.playingTick(book, at(15.0), 1.0, keepDue = true, cutDue = true, reachable = true)
    val cutAt = clock.now
    clock.advance(30.0)
    val next = Launch()
    assertNull(next.places.place(ref))
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(15.0, place.position, 0.0)
    assertEquals(cutAt, place.at)
  }

  // fe#285: a pause keeps the place after the span's event and before the span leaves its file,
  // so no kill finds neither (the span was removed and the place not yet written).
  @Test
  fun aPauseKeepsThePlaceBetweenItsEventAndTheSpansRemoval() {
    val l = Launch()
    l.spans.open(book, at(0.0), 1.0)
    clock.advance(5.0)
    l.tick(5.0, keepDue = true, cutDue = false)
    clock.advance(7.0)
    assertEquals(listOf("outbox.json", "places.json", "open-span.json"), syncedBy { l.spans.close(at(12.0)) })
    val place = PlaceStore(File(dir, "places.json")).place(ref)!!
    assertEquals(12.0, place.position, 0.0)
    assertEquals(clock.now, place.at)
  }

  // fe#285: killed at the pause's place write, the span is still in its file and its event in the
  // outbox: the next launch resumes where the pause was, not at the last saved place.
  @Test
  fun aKillAtThePausesPlaceResumesWhereItPaused() {
    val first = Launch()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(15.0)
    first.tick(15.0, keepDue = true, cutDue = true) // saved: 15
    clock.advance(5.0)
    first.tick(20.0, keepDue = true, cutDue = false)
    clock.advance(3.0)
    val pausedAt = clock.now
    first.killAtPlace = true
    assertThrows(Kill::class.java) { first.spans.close(at(23.0)) }
    clock.advance(30.0)
    val next = Launch()
    assertEquals(15.0, next.places.place(ref)!!.position, 0.0)
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(23.0, place.position, 0.0)
    assertEquals(pausedAt, place.at)
  }

  // fe#285: a move while playing keeps its target after the next span replaces the closed one; a
  // kill before that place write recovers the target from the span (its `from` is a place).
  @Test
  fun aKillAtAPlayingMovesPlaceResumesAtItsTarget() {
    val first = Launch()
    first.spans.open(book, at(80.0), 1.0)
    clock.advance(10.0)
    val movedAt = clock.now
    first.killAtPlace = true
    assertThrows(Kill::class.java) {
      first.spans.move(book, to = at(10.0), from = at(90.0), playing = true, speed = 1.0)
    }
    assertEquals(10.0, fileSpanStore(dir).load()!!.from.pos, 0.0)
    val next = Launch()
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(10.0, place.position, 0.0)
    assertEquals(movedAt, place.at)
    // Written in that order otherwise: the event, the next span over the closed one, the place.
    val again = Launch()
    again.spans.open(book, at(10.0), 1.0)
    clock.advance(10.0)
    assertEquals(
      listOf("outbox.json", "open-span.json", "places.json"),
      syncedBy { again.spans.move(book, to = at(50.0), from = at(20.0), playing = true, speed = 1.0) },
    )
  }

  // fe#285: a move while paused keeps its target before its event goes into the outbox: a kill
  // between the two leaves the watch at the target, never behind a move the server is sent.
  @Test
  fun aPausedMoveKeepsItsPlaceBeforeItsEvent() {
    val l = Launch()
    assertEquals(
      listOf("places.json", "outbox.json"),
      syncedBy { l.spans.move(book, to = at(40.0), from = at(10.0), playing = false, speed = 1.0) },
    )
    assertEquals(40.0, PlaceStore(File(dir, "places.json")).place(ref)!!.position, 0.0)
  }

  /** The server took everything that waits: it leaves the outbox. */
  private fun answerAll(outbox: Outbox) {
    val sent = outbox.events
    outbox.apply(answer(SyncRequest(DEVICE_ID, events = sent)), sent, null, null, tookStay = false)
    assertTrue(outbox.events.isEmpty())
  }

  // fe#460: a book removed while its old listening waits, downloaded again and played. Its span
  // follows the removal's marker, so a kill before the first cut resumes where it was heard (the
  // marker refused it, and the place was gone with the download).
  @Test
  fun aBookDownloadedAgainKeepsItsPlaceThroughAKillBeforeItsFirstCut() {
    val first = Launch(sent = true)
    first.recover()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(15.0)
    first.tick(15.0, keepDue = true, cutDue = true)
    clock.advance(5.0)
    first.spans.close(at(20.0))
    // Removed (AppModel's forgetDownloadedPlace), its listening still waiting, then downloaded again.
    first.places.remove(ref)
    first.outbox.forgetPlace(ref)
    first.spans.open(book, at(100.0), 1.0)
    for (pos in listOf(105.0, 110.0)) {
      clock.advance(5.0)
      first.tick(pos, keepDue = true, cutDue = false)
    }
    // A kill, then another before any cut: the old listening still waits and stays forgotten.
    for (launch in 1..2) {
      val next = Launch(sent = true)
      next.recover()
      assertEquals("launch $launch", 110.0, next.places.place(ref)!!.position, 0.0)
    }
  }

  // fe#460: the stale span a full disk left in its file before the removal is not the new
  // download's: it opened before the marker, so the marker still refuses it.
  @Test
  fun aSpanFromBeforeTheRemovalStaysForgotten() {
    val first = Launch(sent = true)
    first.recover()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(5.0)
    first.tick(5.0, keepDue = true, cutDue = false)
    clock.advance(5.0)
    first.killAtPlace = true
    assertThrows(Kill::class.java) { first.spans.close(at(10.0)) }
    first.outbox.forgetPlace(ref)
    assertEquals(0.0, fileSpanStore(dir).load()!!.from.pos, 0.0)
    val next = Launch(sent = true)
    next.recover()
    assertNull(next.places.place(ref))
  }

  // fe#460: a finished server row taken at play forgets the old place (a marker) and the book
  // starts again; a kill before the restart's first cut resumes where the restart was heard.
  @Test
  fun aRestartAfterAFinishedRowKeepsItsPlaceThroughAKillBeforeItsFirstCut() {
    val first = Launch(sent = true)
    first.recover()
    first.spans.open(book, at(3000.0), 1.0)
    clock.advance(10.0)
    first.spans.close(at(3010.0))
    // AppModel.play's order: the marker, then the load at 0.
    first.outbox.forgetPlace(ref)
    first.spans.prepareStart(ListeningStart.RESTART, unfinish = true)
    first.spans.open(book, at(0.0), 1.0)
    for (pos in listOf(5.0, 10.0)) {
      clock.advance(5.0)
      first.tick(pos, keepDue = true, cutDue = false)
    }
    val next = Launch(sent = true)
    next.recover()
    assertEquals(10.0, next.places.place(ref)!!.position, 0.0)
  }

  // fe#460: the same restart killed before its first keep (it moved nowhere yet): its move still
  // follows the marker, as on the Apple Watch (OutboxTests' twin), so it starts again at 0.
  @Test
  fun aRestartKilledBeforeItsFirstKeepStillFollowsTheMarker() {
    val first = Launch(sent = true)
    first.recover()
    first.spans.open(book, at(3000.0), 1.0)
    clock.advance(10.0)
    first.spans.close(at(3010.0))
    first.outbox.forgetPlace(ref)
    first.spans.prepareStart(ListeningStart.RESTART, unfinish = true)
    first.spans.open(book, at(0.0), 1.0)
    val next = Launch(sent = true)
    next.recover()
    assertEquals(0.0, next.places.place(ref)!!.position, 0.0)
  }

  // fe#460: the cut left the queue (answered), then the wall clock went back: the next span
  // follows that cut's record, so a kill before the next cut resumes at its last keep.
  @Test
  fun aWallClockSetBackAfterAnAnsweredCutDoesNotHideTheNextSpan() {
    val first = Launch(sent = true)
    first.recover()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(15.0)
    first.tick(15.0, keepDue = true, cutDue = true)
    answerAll(first.outbox)
    val openedAt = clock.now
    clock.advance(-3600.0)
    for (pos in listOf(20.0, 25.0)) {
      clock.advance(5.0)
      first.tick(pos, keepDue = true, cutDue = false)
    }
    val next = Launch(sent = true)
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(25.0, place.position, 0.0)
    assertEquals("not before the span opened, on the later clock", openedAt, place.at)
  }

  /** Play on as the engine's tick does, every 5 s, its keep and cut by `Spans.due` and `Spans.cutDue`. */
  private inner class Playing(val l: Launch, var pos: Double) {
    var lastKeep = clock.now
    var lastCut = clock.now

    fun to(end: Double, reachable: Boolean = true) {
      while (pos < end) {
        pos += 5.0
        clock.advance(5.0)
        val keepDue = Spans.due(lastKeep, clock.now, Spans.OPEN_SPAN_KEEP)
        val cutDue = Spans.cutDue(lastCut, clock.now)
        if (keepDue) lastKeep = clock.now
        if (cutDue) lastCut = clock.now
        if (keepDue || cutDue) l.tick(pos, keepDue, cutDue, reachable, heardAt = clock.now)
      }
    }
  }

  // fe#460: the clock set back an hour just after an answered cut, the book playing on online: no cut,
  // and a kill resumes offline at the last keep, also over the row the watch kept of that cut (its
  // own, at the version it acknowledged, dated on the clock before the step).
  @Test
  fun aKillWhileTheClockReadsBehindResumesAtTheNewestKeep() {
    val first = Launch(sent = true)
    first.recover()
    first.spans.open(book, at(0.0), 1.0)
    val playing = Playing(first, 0.0)
    playing.to(15.0)
    val cut = first.outbox.events.single() as SpanEvent
    answerAll(first.outbox)
    clock.advance(-3600.0)
    playing.to(75.0)
    assertEquals("no cut", emptyList<ListeningEvent>(), first.outbox.events)
    val next = Launch(sent = true)
    next.recover()
    val place = next.places.place(ref)!!
    assertEquals(75.0, place.position, 0.0)
    assertEquals("one span, whole", listOf(15.0 to 75.0), next.outbox.events.map { (it as SpanEvent).fromPos to it.toPos })
    val row =
      ProgressRow(ref.libraryId, ref.path, 15.0, 3600.0, false, version = 6, deviceId = DEVICE_ID,
        updatedAt = cut.endedAt, lastSpan = LastSpan(cut.endedAt, 15.0))
    val timeline = Timeline.of(makeBook(duration = 3600.0))
    val plan = Resume.plan(place, row, DEVICE_ID, 6, timeline, waiting = next.outbox.events)
    assertEquals(75.0, plan.position, 0.0)
    assertFalse(plan.tookRow)
  }

  // fe#460: a jump, the clock set back within 15 s of it, a little heard online, then offline to a
  // pause: one event, ending at the last place. Cut at the step, the first part ended on the later
  // clock, and the server (which orders a batch by its ends) left the book there.
  @Test
  fun aJumpThenAClockSetBackIsOneEventEndingAtTheLastPlace() {
    val l = Launch(sent = true)
    l.recover()
    l.spans.open(book, at(0.0), 1.0)
    Playing(l, 0.0).to(10.0)
    l.spans.move(book, at(1000.0), at(10.0), playing = true, speed = 1.0)
    answerAll(l.outbox)
    val playing = Playing(l, 1000.0)
    playing.to(1010.0)
    clock.advance(-3600.0)
    playing.to(1020.0)
    playing.to(1080.0, reachable = false)
    l.spans.close(at(1080.0))
    val event = l.outbox.events.single() as SpanEvent
    assertEquals(ListeningStart.JUMP, event.start)
    assertEquals(1000.0 to 1080.0, event.fromPos to event.toPos)
    assertEquals(1080.0, l.places.place(ref)!!.position, 0.0)
  }

  // fe#460: a pause answered, the wall clock set back two hours, then half an hour played
  // offline (no cut): a kill resumes where play went on, not at the pause.
  @Test
  fun aWallClockSetBackAfterAnAnsweredPauseResumesWherePlayWentOn() {
    val first = Launch(sent = true)
    first.recover()
    first.spans.open(book, at(0.0), 1.0)
    clock.advance(12.0)
    first.spans.close(at(12.0))
    answerAll(first.outbox)
    clock.advance(-7200.0)
    first.spans.open(book, at(12.0), 1.0)
    clock.advance(1800.0)
    first.tick(1812.0, keepDue = true, cutDue = true, reachable = false)
    val next = Launch(sent = true)
    next.recover()
    assertEquals(1812.0, next.places.place(ref)!!.position, 0.0)
  }

  private fun answered(outbox: Outbox, id: String) {
    val sent = listOf(listen(id))
    outbox.apply(answer(SyncRequest(DEVICE_ID, events = sent)), sent, null, null, tookStay = false)
  }

  @Test
  fun anEmptyOutboxRemovesItsFileAndAMissingFileIsEmpty() {
    assertEquals(emptyList<ListeningEvent>(), Outbox(dir, AckStore(null), DEVICE_ID).events)
    val outbox = Outbox(dir, AckStore(null), DEVICE_ID)
    outbox.append(listOf(listen("e1"), listen("e2")))
    val file = File(dir, "outbox.json")
    assertTrue(file.isFile)
    // One answered: the rest is written. Both answered: the file goes, its removal synced.
    assertEquals(listOf("outbox.json"), syncedBy { answered(outbox, "e1") })
    assertTrue(file.isFile)
    assertEquals(listOf("outbox.json"), syncedBy { answered(outbox, "e2") })
    assertFalse(file.exists())
    assertEquals(emptyList<ListeningEvent>(), Outbox(dir, AckStore(null), DEVICE_ID).events)
    assertEquals(emptyList<String>(), dir.listFiles()!!.map { it.name }.filter { it.startsWith("outbox") })
  }

  @Test
  fun anEmptyFileSetAsideIsJoinedAndGone() {
    // A file set aside that reads as no events: joined (nothing to add), then removed, no `[]` written.
    val aside = File(dir, "outbox-unread-1.json").apply { writeText("[]") }
    assertEquals(emptyList<ListeningEvent>(), Outbox(dir, AckStore(null), DEVICE_ID).events)
    assertFalse(aside.exists())
    assertFalse(File(dir, "outbox.json").exists())
  }
}
