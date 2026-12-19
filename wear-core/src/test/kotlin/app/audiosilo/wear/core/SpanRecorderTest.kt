// Ported from watch-core/Tests/WatchCoreTests/SpanRecorderTests.swift (itself
// store-listening.test.ts, the span lifecycle, and the event-building cases of
// listening-outbox.test.ts, plus the base_version rules).
package app.audiosilo.wear.core

import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

private val folder = BookRef(2, "A/Folder")
private val book = PlayingBook(folder, 100.0)

private fun at(pos: Double, file: String? = "A/Folder/1.mp3", filePos: Double? = null) =
  SpanEnd(pos, file, if (file == null) null else (filePos ?: pos))

class SpanRecorderTest {
  private lateinit var clock: TestClock
  private lateinit var store: MemorySpanStore
  private lateinit var acks: AckStore
  private val emitted = ArrayList<ListeningEvent>()
  private val kept = ArrayList<LocalPlace>()
  private var ids = 0

  @Before
  fun setUp() {
    clock = TestClock()
    store = MemorySpanStore()
    acks = AckStore(null)
    emitted.clear()
    kept.clear()
    ids = 0
  }

  private fun recorder() =
    SpanRecorder(
      store,
      acks,
      clock = { clock.now },
      newId = {
        ids += 1
        "e$ids"
      },
      emit = { emitted += it },
      keepPlace = { _, p -> kept += p },
    )

  private val listens: List<SpanEvent>
    get() = emitted.filterIsInstance<SpanEvent>()

  private val finishes: List<FinishEvent>
    get() = emitted.filterIsInstance<FinishEvent>()

  // The stored span goes only once its event is kept: a kill between the two sends the span twice
  // under its one id (`duplicate`), the other way round it would be lost.
  @Test
  fun theStoredSpanStaysUntilItsEventIsKept() {
    val storedAtEmit = ArrayList<OpenSpan?>()
    val r = SpanRecorder(store, acks, { clock.now }, { "e" }, { storedAtEmit += store.stored })
    r.open(book, at(5.0), 1.0)
    clock.advance(10.0)
    r.close(at(15.0))
    assertNotNull(storedAtEmit[0])
    assertNull(store.stored)

    storedAtEmit.clear()
    store.stored =
      OpenSpan(2, "A/Folder", at(5.0), at(15.0), 100.0, 1.0, clock.now, clock.now.addingSeconds(10.0),
        ListeningStart.RESUME, 0, "left")
    val next = SpanRecorder(store, acks, { clock.now }, { "e" }, { storedAtEmit += store.stored })
    next.recover()
    assertNotNull(storedAtEmit[0])
    assertNull(store.stored)
  }

  @Test
  fun aPlayToAPauseIsOneSpanWithBothFilePlaces() {
    acks.ack(folder, 41)
    val r = recorder()
    r.open(book, at(5.0, "A/Folder/2.mp3", 5.0), 1.0)
    clock.advance(55.0)
    r.close(at(60.0, "A/Folder/10.mp3", 10.0))
    assertEquals(1, listens.size)
    val e = listens[0]
    assertEquals(listOf(5.0, 60.0), listOf(e.fromPos, e.toPos))
    assertEquals("A/Folder/2.mp3", e.fromFile)
    assertEquals("A/Folder/10.mp3", e.toFile)
    assertEquals(10.0, e.toFilePos)
    assertEquals(100.0, e.duration)
    assertEquals(ListeningStart.RESUME, e.start)
    assertEquals(41, e.baseVersion)
    assertEquals("2026-10-25T07:00:00.000Z", e.startedAt)
    assertEquals("2026-10-25T07:00:55.000Z", e.endedAt)
    assertNull("the close clears the stored span", store.stored)
  }

  @Test
  fun aStopNoticedLateEndsTheSpanWhenTheAudioStopped() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    val stopped = clock.now.addingSeconds(20.0)
    clock.advance(3600.0) // the app was suspended; the system had paused the player
    r.close(at(25.0), stoppedAt = stopped)
    assertEquals("2026-10-25T07:00:20.000Z", listens[0].endedAt)
    // Never after now, never before the start.
    r.open(book, at(25.0), 1.0)
    r.close(at(26.0), stoppedAt = clock.now.addingSeconds(-7200.0))
    assertEquals(listens[1].startedAt, listens[1].endedAt)
    r.open(book, at(26.0), 1.0)
    clock.advance(10.0)
    r.close(at(36.0), stoppedAt = clock.now.addingSeconds(60.0))
    assertEquals(clock.now, ISOTime.parse(listens[2].endedAt))
  }

  @Test
  fun theTickCutsWhileReachableAndTheNextContinues() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    clock.advance(15.0)
    r.tick(book, at(20.0), playing = true, reachable = true, speed = 1.0)
    clock.advance(10.0)
    r.close(at(30.0))
    assertEquals(
      listOf(listOf("RESUME", "5.0", "20.0"), listOf("CONTINUE", "20.0", "30.0")),
      listens.map { listOf(it.start.name, "${it.fromPos}", "${it.toPos}") },
    )
  }

  @Test
  fun offlineTheTickKeepsTheSpanUntilAnHour() {
    val r = recorder()
    r.open(book, at(1.0), 1.0)
    for (i in 0 until 8 * 60 + 2) {
      clock.advance(15.0)
      r.tick(book, at((2 + i).toDouble()), playing = true, reachable = false, speed = 1.0)
    }
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.CONTINUE), listens.map { it.start })
    for (e in listens) {
      val s = ISOTime.parse(e.endedAt)!!.secondsSince(ISOTime.parse(e.startedAt)!!)
      assertTrue("$s", s >= 3600 && s < 3660)
    }
    assertNotNull("one still open", r.span)
  }

  /** 2.mp3 has no known length, so 2.mp3 and 3.mp3 both start at 60 and 2.mp3 plays on past it. */
  private val tiedBook: PlayingBook
    get() {
      val t = Timeline.of(makeBook(relPath = folder.path, files = listOf(
        file("A/Folder/1.mp3", 0, 60.0), file("A/Folder/2.mp3", 1, 0.0), file("A/Folder/3.mp3", 2, 60.0))))
      return PlayingBook(folder, t.audio, t)
    }

  // The 10a fixture's run-on (fe#463): 2.mp3 plays on to 160 whole-book seconds, then 3.mp3 starts at
  // 60. As a `continue` the server refuses the span in 3.mp3 (`resume_behind`) and every one after.
  @Test
  fun playRunOnPastAFileOfUnknownLengthOpensTheNextFileAsAJump() {
    val b = tiedBook
    val r = recorder()
    r.open(b, at(150.0, "A/Folder/2.mp3", 90.0), 1.0)
    clock.advance(5.0)
    r.keep(at(155.0, "A/Folder/2.mp3", 95.0))
    clock.advance(3.0)
    assertFalse(r.playsOn(b, at(158.0, "A/Folder/2.mp3", 98.0)))
    clock.advance(0.5)
    assertTrue(r.playsOn(b, at(60.3, "A/Folder/3.mp3", 0.3)))
    clock.advance(15.0)
    r.tick(b, at(75.3, "A/Folder/3.mp3", 15.3), playing = true, reachable = true, speed = 1.0)
    clock.advance(2.0)
    r.close(at(77.3, "A/Folder/3.mp3", 17.3))
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.JUMP, ListeningStart.CONTINUE), listens.map { it.start })
    // The span ends at 2.mp3's last tick, not its last keep: what was heard there counts.
    assertEquals("A/Folder/2.mp3", listens[0].toFile)
    assertEquals(98.0, listens[0].toFilePos!!, 0.0)
    assertEquals("A/Folder/3.mp3", listens[1].fromFile)
    assertEquals(60.3, listens[1].fromPos, 0.0)
  }

  // Missed by the ticks (a cut first): the span ends at its last keep, the next still a `jump`.
  @Test
  fun aCutPastAFileOfUnknownLengthOpensTheNextFileAsAJump() {
    val b = tiedBook
    val r = recorder()
    r.open(b, at(150.0, "A/Folder/2.mp3", 90.0), 1.0)
    clock.advance(5.0)
    r.keep(at(155.0, "A/Folder/2.mp3", 95.0))
    clock.advance(10.0)
    r.tick(b, at(65.0, "A/Folder/3.mp3", 5.0), playing = true, reachable = true, speed = 1.0)
    clock.advance(15.0)
    r.tick(b, at(80.0, "A/Folder/3.mp3", 20.0), playing = true, reachable = true, speed = 1.0)
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.JUMP), listens.map { it.start })
    assertEquals(listOf("A/Folder/2.mp3", "A/Folder/3.mp3"), listens.map { it.toFile })
  }

  // Not a run-on: lengths all known (no timeline), within one file, back into an earlier file, a book
  // loaded again (it plays from its resume).
  @Test
  fun onlyPlayGoneOnPastAFileOfUnknownLengthIsAJump() {
    val b = tiedBook
    val r = recorder()
    r.open(PlayingBook(folder, 100.0), at(150.0, "A/Folder/2.mp3", 90.0), 1.0)
    clock.advance(5.0)
    assertFalse(r.playsOn(PlayingBook(folder, 100.0), at(62.0, "A/Folder/3.mp3", 2.0)))
    assertFalse(r.playsOn(b, at(155.0, "A/Folder/2.mp3", 95.0)))
    r.close(at(155.0, "A/Folder/2.mp3", 95.0))
    r.prepareStart(ListeningStart.RESUME)
    r.open(b, at(62.0, "A/Folder/3.mp3", 2.0), 1.0)
    clock.advance(5.0)
    assertFalse(r.playsOn(b, at(155.0, "A/Folder/2.mp3", 95.0)))
    r.close(null)
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.RESUME), listens.map { it.start })
  }

  // A stall closed the span in 2.mp3 and the audio moved on into 3.mp3 (the engine opens it then).
  @Test
  fun playOpeningPastAFileOfUnknownLengthAfterAStopIsAJump() {
    val b = tiedBook
    val r = recorder()
    r.open(b, at(150.0, "A/Folder/2.mp3", 90.0), 1.0)
    clock.advance(8.0)
    r.close(at(158.0, "A/Folder/2.mp3", 98.0))
    clock.advance(6.0)
    r.open(b, at(61.0, "A/Folder/3.mp3", 1.0), 1.0)
    clock.advance(5.0)
    r.close(null)
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.JUMP), listens.map { it.start })
  }

  @Test
  fun aMoveGoesBackByThePlayOrderItIsGiven() {
    val r = recorder()
    r.open(book, at(30.0), 1.0)
    clock.advance(5.0)
    // Whole-book seconds say ahead; play order (a file of unknown length between) says behind,
    // also when the place left is the open span's.
    r.move(book, to = at(70.0, "A/Folder/2.mp3", 0.0), from = null, playing = true, speed = 1.0, behind = { _, _ ->
      Double.POSITIVE_INFINITY
    })
    clock.advance(2.0)
    r.close(at(72.0, "A/Folder/2.mp3", 2.0))
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.MOVED_BACK), listens.map { it.start })
  }

  @Test
  fun aSeekWhilePlayingEndsTheSpanWhereItWas() {
    val r = recorder()
    r.open(book, at(30.0), 1.0)
    clock.advance(5.0)
    r.move(book, to = at(70.0), from = at(35.0), playing = true, speed = 1.0)
    clock.advance(5.0)
    r.move(book, to = at(10.0), from = at(75.0), playing = true, speed = 1.0)
    clock.advance(2.0)
    r.close(at(12.0))
    assertEquals(
      listOf(ListeningStart.RESUME, ListeningStart.JUMP, ListeningStart.MOVED_BACK),
      listens.map { it.start },
    )
    assertEquals(listOf(30.0, 70.0, 10.0), listens.map { it.fromPos })
    assertEquals(listOf(35.0, 75.0, 12.0), listens.map { it.toPos })
  }

  @Test
  fun aSeekWhilePausedSendsTheMoveAsASpanOfItsOwn() {
    acks.ack(folder, 41)
    val r = recorder()
    r.open(book, at(30.0), 1.0)
    clock.advance(1.0)
    r.close(at(30.0))
    emitted.clear()
    r.move(book, to = at(80.0, "A/Folder/10.mp3", 30.0), from = null, playing = false, speed = 1.0)
    assertEquals(1, listens.size)
    assertEquals(80.0, listens[0].fromPos, 0.0)
    assertEquals(80.0, listens[0].toPos, 0.0)
    assertEquals("A/Folder/10.mp3", listens[0].toFile)
    assertEquals(30.0, listens[0].toFilePos)
    assertEquals(ListeningStart.JUMP, listens[0].start)
    assertEquals(41, listens[0].baseVersion)
    // The next play begins with the same reason.
    r.open(book, at(80.0), 1.0)
    assertEquals(ListeningStart.JUMP, r.span?.start)
  }

  @Test
  fun anExplicitZeroIsARestartAndAPlaceAJump() {
    val r = recorder()
    r.prepareStart(ListeningStart.RESTART)
    r.open(book, at(0.0), 1.0)
    clock.advance(4.0)
    r.close(at(4.0))
    r.prepareStart(ListeningStart.JUMP)
    r.open(book, at(40.0), 1.0)
    clock.advance(5.0)
    r.close(at(45.0))
    assertEquals(listOf(ListeningStart.RESTART, ListeningStart.JUMP), listens.map { it.start })
  }

  @Test
  fun aFinishedBookStartedAgainSendsUnfinishThenARestartSpan() {
    acks.ack(folder, 41)
    val r = recorder()
    r.prepareStart(ListeningStart.RESTART, unfinish = true)
    r.open(book, at(0.5), 1.0)
    clock.advance(6.0)
    r.close(at(6.0))
    assertEquals(2, emitted.size)
    val un = emitted[0] as FinishEvent
    assertEquals("unfinish", un.kind)
    assertEquals(41, un.baseVersion)
    assertEquals(listOf(ListeningStart.RESTART), listens.map { it.start })
    // Paused and played again: the unfinish went once.
    r.open(book, at(6.0), 1.0)
    clock.advance(5.0)
    r.close(at(11.0))
    assertEquals(listOf("unfinish"), finishes.map { it.kind })
  }

  @Test
  fun anUnfinishOwedByABookThatNeverPlayedIsNotCarriedToTheNext() {
    val other = PlayingBook(BookRef(2, "B/Other"), 100.0)
    val r = recorder()
    // A finished book loaded to start again, never played (the speaker declined), then another book
    // loaded and played.
    r.prepareStart(ListeningStart.RESTART, unfinish = true)
    r.prepareStart(ListeningStart.RESUME)
    r.open(other, at(30.0, "B/Other/1.mp3"), 1.0)
    clock.advance(6.0)
    r.close(at(36.0, "B/Other/1.mp3"))
    assertEquals(0, finishes.size)
    assertEquals(listOf(ListeningStart.RESUME), listens.map { it.start })
  }

  @Test
  fun theNaturalEndClosesTheSpanThenSendsFinishOnce() {
    val r = recorder()
    r.open(book, at(45.0), 1.0)
    clock.advance(5.0)
    r.finish(book, at(50.0))
    r.finish(book, null) // "mark finished" from the end screen
    assertEquals(1, listens.size)
    assertEquals(listOf("finish"), finishes.map { it.kind })
    // Playing it again clears the mark.
    r.open(book, at(0.0), 1.0)
    r.finish(book, at(0.0))
    assertEquals(2, finishes.size)
  }

  @Test
  fun afterStayTheNextSpanBeginsAsAJump() {
    val r = recorder()
    r.standBy(book, null, playing = false, speed = 1.0, stay = false)
    r.open(book, at(5.0), 1.0)
    clock.advance(4.0)
    r.close(at(9.0))
    assertEquals(listOf(ListeningStart.JUMP), listens.map { it.start })
  }

  @Test
  fun stayWhilePlayingIsAJumpSentAtOnce() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    clock.advance(4.0)
    r.standBy(book, at(9.0), playing = true, speed = 1.0, stay = false)
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.JUMP), listens.map { it.start })
    assertEquals(ListeningStart.JUMP, r.span?.start)
  }

  // Stay wins (row 9c-2): on a `listening_stay` server a Stay made while playing goes at once as a
  // `stay` span that moved nowhere, on the version answered (waiting for the next cut let the other
  // device's answers offer this place from before it); the play goes on from there as a `jump`, so
  // nothing is heard twice.
  @Test
  fun aPlayingStayIsSentAtOnceAndThePlayGoesOnAsAJump() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    clock.advance(4.0)
    acks.ack(folder, 7)
    r.standBy(book, at(9.0), playing = true, speed = 1.0, stay = true)
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.STAY), listens.map { it.start })
    assertEquals(9.0, listens[0].toPos, 0.0)
    assertEquals(9.0, listens[1].fromPos, 0.0)
    assertEquals(9.0, listens[1].toPos, 0.0)
    assertEquals(listens[1].startedAt, listens[1].endedAt)
    assertEquals(7, listens[1].baseVersion)
    assertEquals(ListeningStart.JUMP, r.span?.start)
    assertEquals(at(9.0), r.span?.from)
    assertEquals(r.span, store.stored)
    clock.advance(15.0)
    r.cut(book, at(24.0), playing = true, speed = 1.0)
    assertEquals(
      listOf(ListeningStart.RESUME, ListeningStart.STAY, ListeningStart.JUMP),
      listens.map { it.start },
    )
    assertEquals(9.0, listens[2].fromPos, 0.0)
    assertEquals(ListeningStart.CONTINUE, r.span?.start)
  }

  // Paused, the Stay goes at once as a span that moved nowhere, on the version answered.
  @Test
  fun aPausedStayIsSentAtOnceAsABareStaySpan() {
    acks.ack(folder, 7)
    val r = recorder()
    r.standBy(book, at(30.0), playing = false, speed = 1.0, stay = true)
    assertEquals(1, listens.size)
    assertEquals(ListeningStart.STAY, listens[0].start)
    assertEquals(30.0, listens[0].fromPos, 0.0)
    assertEquals(30.0, listens[0].toPos, 0.0)
    assertEquals(listens[0].startedAt, listens[0].endedAt)
    assertEquals(7, listens[0].baseVersion)
    assertNull(r.span)
    // A bare move: the next play carries it, as a jump (the Stay went; a second `stay` at a later
    // play would beat what another device chose since).
    assertEquals(ListeningStart.JUMP, r.nextStart)
    clock.advance(60.0)
    r.open(book, at(30.0), 1.0)
    assertEquals(ListeningStart.JUMP, r.span?.start)
  }

  @Test
  fun aPausedStayWithNoPlaceGivesTheNextPlayAJump() {
    val r = recorder()
    r.standBy(book, null, playing = false, speed = 1.0, stay = true)
    assertTrue(listens.isEmpty())
    assertEquals(ListeningStart.JUMP, r.nextStart)
  }

  @Test
  fun aPausedStayOnAServerWithoutItIsAJumpSentAtOnce() {
    val r = recorder()
    r.standBy(book, at(30.0), playing = false, speed = 1.0, stay = false)
    assertEquals(listOf(ListeningStart.JUMP), listens.map { it.start })
    assertEquals(ListeningStart.JUMP, r.nextStart)
  }

  @Test
  fun aPlayingStayPausedAtOnceGivesTheNextPlayAJump() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    clock.advance(4.0)
    r.standBy(book, at(9.0), playing = true, speed = 1.0, stay = true)
    r.close(at(9.0))
    assertEquals(
      listOf(ListeningStart.RESUME, ListeningStart.STAY, ListeningStart.JUMP),
      listens.map { it.start },
    )
    assertEquals(ListeningStart.JUMP, r.nextStart)
  }

  @Test
  fun aKillRightBehindAStayGivesTheBooksNextSpanAJump() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    clock.advance(4.0)
    r.standBy(book, at(9.0), playing = true, speed = 1.0, stay = true)
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.STAY), listens.map { it.start })
    // A kill: a new launch, the same store (the span the Stay opened, nothing heard).
    emitted.clear()
    clock.advance(3600.0)
    val next = recorder()
    next.recover()
    assertEquals(listOf(ListeningStart.JUMP), listens.map { it.start })
    next.prepareStart(ListeningStart.RESUME)
    next.open(book, at(9.0), 1.0)
    assertEquals(ListeningStart.JUMP, next.span?.start)
  }

  // Playing with no span open but a place (a call or an alert holds the audio): the Stay goes at
  // once all the same, and the span that opens is a jump.
  @Test
  fun aPlayingStayWithNoSpanOpenIsSentAtOnce() {
    val r = recorder()
    r.standBy(book, at(9.0), playing = true, speed = 1.0, stay = true)
    assertEquals(listOf(ListeningStart.STAY), listens.map { it.start })
    assertNull(r.span)
    r.tick(book, at(9.0), playing = true, reachable = true, speed = 1.0)
    assertEquals(ListeningStart.JUMP, r.span?.start)
  }

  // Playing with no place to send: the Stay waits for the span that opens, a cut with none open
  // (a rate change, the background) leaving it waiting.
  @Test
  fun aStayWithNoPlaceWaitsForTheSpanThatOpens() {
    val r = recorder()
    r.standBy(book, null, playing = true, speed = 1.0, stay = true)
    r.cut(book, null, playing = true, speed = 1.0)
    assertTrue(listens.isEmpty())
    assertEquals(ListeningStart.STAY, r.nextStart)
    r.tick(book, at(9.0), playing = true, reachable = true, speed = 1.0)
    assertEquals(ListeningStart.STAY, r.span?.start)
  }

  // With a span open and no place, the cut takes the Stay.
  @Test
  fun aStayWithNoPlaceCutsTheOpenSpanIntoAStay() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    clock.advance(4.0)
    r.standBy(book, null, playing = true, speed = 1.0, stay = true)
    assertEquals(listOf(ListeningStart.RESUME), listens.map { it.start })
    assertEquals(ListeningStart.STAY, r.span?.start)
  }

  // Only while that play goes on: one that ends first leaves the next a jump (a `stay` at a play
  // that may come much later would beat what another device chose since).
  @Test
  fun aStayStillWaitingWhenThePlayEndsGivesTheNextPlayAJump() {
    val r = recorder()
    r.standBy(book, null, playing = true, speed = 1.0, stay = true)
    r.close(at(9.0))
    assertTrue(listens.isEmpty())
    assertEquals(ListeningStart.JUMP, r.nextStart)
    clock.advance(3600.0)
    r.open(book, at(9.0), 1.0)
    assertEquals(ListeningStart.JUMP, r.span?.start)
  }

  @Test
  fun aRateChangeCutsTheSpanAndTheNextRunsAtTheNewSpeed() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    clock.advance(10.0)
    r.cut(book, at(15.0), playing = true, speed = 1.5)
    clock.advance(10.0)
    r.close(at(30.0))
    assertNull(listens[0].playbackSpeed)
    assertEquals(1.5, listens[1].playbackSpeed)
  }

  @Test
  fun emptySpansAreDroppedUnlessADeliberateMove() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    r.close(at(5.0))
    assertTrue(emitted.isEmpty())
    r.prepareStart(ListeningStart.JUMP)
    r.open(book, at(5.0), 1.0)
    r.close(at(5.0))
    assertEquals(listOf(ListeningStart.JUMP), listens.map { it.start })
  }

  // A stop right behind a move: its still event can come back `older` when sent apart from the span
  // before it, so the next span carries the move, as after a move made while paused.
  @Test
  fun aMoveNothingWasHeardAfterGivesTheNextSpanItsReason() {
    val r = recorder()
    r.open(book, at(80.0), 1.0)
    clock.advance(10.0)
    r.move(book, to = at(10.0), from = at(90.0), playing = true, speed = 1.0)
    r.close(at(10.0), stoppedAt = clock.now)
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.MOVED_BACK), listens.map { it.start })
    assertEquals(ListeningStart.MOVED_BACK, r.nextStart)
    clock.advance(30.0)
    r.open(book, at(10.0), 1.0)
    assertEquals(ListeningStart.MOVED_BACK, r.span?.start)
    assertEquals("taken once", ListeningStart.RESUME, r.nextStart)
  }

  @Test
  fun aMoveHeardForASecondSaysItAllItself() {
    val r = recorder()
    r.prepareStart(ListeningStart.JUMP)
    r.open(book, at(80.0), 1.0)
    clock.advance(1.0)
    r.close(at(81.0))
    r.open(book, at(81.0), 1.0)
    assertEquals(ListeningStart.RESUME, r.span?.start)
  }

  @Test
  fun anEmptySpanThatWasNoMoveLeavesTheNextSpanAlone() {
    val r = recorder()
    r.open(book, at(5.0), 1.0)
    r.close(at(5.0))
    assertTrue(emitted.isEmpty())
    assertEquals(ListeningStart.RESUME, r.nextStart)
  }

  @Test
  fun aCutRightBehindAMoveKeepsTheMovesReason() {
    val r = recorder()
    r.prepareStart(ListeningStart.MOVED_BACK)
    r.open(book, at(10.0), 1.0)
    r.cut(book, at(10.0), playing = true, speed = 1.5)
    assertEquals(ListeningStart.MOVED_BACK, r.span?.start)
    clock.advance(15.0)
    r.cut(book, at(25.0), playing = true, speed = 1.5)
    assertEquals(ListeningStart.CONTINUE, r.span?.start)
  }

  @Test
  fun stayRightBehindAMoveIsStillAJump() {
    val r = recorder()
    r.prepareStart(ListeningStart.MOVED_BACK)
    r.open(book, at(10.0), 1.0)
    r.standBy(book, at(10.0), playing = true, speed = 1.0, stay = false)
    assertEquals(ListeningStart.JUMP, r.span?.start)
  }

  @Test
  fun anotherBooksMoveIsNotCarriedToTheBookOpening() {
    val r = recorder()
    r.prepareStart(ListeningStart.JUMP)
    r.open(book, at(10.0), 1.0)
    val other = PlayingBook(BookRef(2, "A/Other"), 50.0)
    r.open(other, at(1.0, "A/Other/1.mp3"), 1.0)
    assertEquals("A/Other", r.span?.path)
    assertEquals(ListeningStart.RESUME, r.span?.start)
    assertEquals(ListeningStart.RESUME, r.nextStart)
  }

  // Previous at the book's start, every press: not a move.
  @Test
  fun aMoveToWhereThePlaceIsMovesNowhere() {
    assertTrue(Spans.movesNowhere(at(0.0), at(0.0)))
    assertTrue("a seek lands a hair off", Spans.movesNowhere(at(180.004), at(180.0)))
    assertFalse(Spans.movesNowhere(at(0.5), at(0.0)))
    assertFalse(Spans.movesNowhere(null, at(0.0)))
    assertFalse(Spans.movesNowhere(at(0.0), null))
    assertFalse(Spans.movesNowhere(at(Double.NaN), at(0.0)))
    assertFalse("another file", Spans.movesNowhere(at(0.0), at(0.0, "A/Folder/2.mp3")))
    assertTrue("a file on one end only", Spans.movesNowhere(at(0.0, null), at(0.0)))
  }

  // The open span is kept every 5 s.
  @Test
  fun theKeepStoresTheSpanUpToWhereTheEngineIs() {
    val r = recorder()
    r.open(book, at(1.0), 1.0)
    clock.advance(5.0)
    r.keep(at(6.0))
    assertEquals(6.0, store.stored?.to?.pos)
    assertEquals("the id is fixed at open", "e1", store.stored?.id)
  }

  // fe#535 (the Apple Watch's AVQueuePlayer skips a failed file before its failure is told; Wear
  // keeps the rule): a cut landing in between must not count the failed file's rest as heard, and
  // the stop at the failed file's last tick must not send a span that runs backwards.
  @Test
  fun aFailedFileSkippedInsideACutIsNotHeardAndNoSpanRunsBackwards() {
    val r = recorder()
    r.open(book, at(100.0, "a"), 1.0)
    clock.advance(10.0)
    r.keep(at(110.0, "a"))
    clock.advance(0.4)
    r.tick(book, at(300.0, "b", 0.0), playing = true, reachable = true, speed = 1.0)
    assertEquals(listOf(100.0), listens.map { it.fromPos })
    assertEquals("the failed file's rest is not heard", listOf(110.0), listens.map { it.toPos })
    assertEquals("the next span begins where the player is", at(300.0, "b", 0.0), r.span?.from)
    clock.advance(0.4)
    r.close(at(110.0, "a"), clock.now.addingSeconds(-1.0))
    assertEquals("nothing heard after the skip", 1, listens.size)
    assertTrue(listens.all { it.toPos >= it.fromPos })
    assertEquals("the place is the player's own", 110.0, kept.last().position, 0.0)
  }

  @Test
  fun aKeepPastWhatTheClockAllowsCutsAndHearsOnFromThere() {
    val r = recorder()
    r.open(book, at(10.0, "a"), 1.0)
    clock.advance(5.0)
    r.keep(at(15.0, "a"))
    clock.advance(5.0)
    assertTrue("a keep that cut reads as a cut", r.playingTick(book, at(200.0, "b", 0.0), 1.0, true, false, false))
    assertEquals(listOf(listOf(10.0, 15.0)), listens.map { listOf(it.fromPos, it.toPos) })
    assertEquals(200.0, r.span?.from?.pos)
    clock.advance(5.0)
    assertFalse(r.playingTick(book, at(205.0, "b", 5.0), 1.0, true, false, false))
    clock.advance(5.0)
    r.close(at(210.0, "b", 10.0))
    assertEquals(listOf(listOf(10.0, 15.0), listOf(200.0, 210.0)), listens.map { listOf(it.fromPos, it.toPos) })
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.CONTINUE), listens.map { it.start })
  }

  @Test
  fun aCutBehindTheSpansStartKeepsWhatWasHeardAndOpensWhereThePlayerIs() {
    // Files of unknown length share a start: the next file reads behind the span's start. What the
    // span heard still counts, and the next span is never left at a place the player left.
    val r = recorder()
    r.open(book, at(100.0, "a"), 1.0)
    clock.advance(5.0)
    r.keep(at(105.0, "a"))
    clock.advance(5.0)
    r.keep(at(2.0, "b", 2.0))
    clock.advance(5.0)
    r.tick(book, at(7.0, "b", 7.0), playing = true, reachable = true, speed = 1.0)
    assertEquals(listOf(listOf(100.0, 105.0)), listens.map { listOf(it.fromPos, it.toPos) })
    assertEquals("the next span begins where the player is", at(7.0, "b", 7.0), r.span?.from)
    clock.advance(5.0)
    r.close(at(12.0, "b", 12.0))
    assertEquals(listOf(listOf(100.0, 105.0), listOf(7.0, 12.0)), listens.map { listOf(it.fromPos, it.toPos) })
  }

  @Serializable
  private data class EndVector(
    val name: String,
    val from: SpanEnd,
    val last: SpanEnd,
    val elapsed: Double,
    val speed: Double,
    val at: SpanEnd? = null,
    val passesOver: Boolean,
    val end: SpanEnd,
  )

  @Test
  fun theSharedSpanEndCases() {
    val json = requireNotNull(javaClass.getResource("/span-ends.json")).readText()
    val now = clock.now
    // `Wire.json`: the fixture's keys are snake_case, as the Swift side's `Wire.decoder` reads them.
    for (v in Wire.json.decodeFromString<List<EndVector>>(json)) {
      val span = OpenSpan(2, "A/Folder", v.from, v.last, 1000.0, v.speed, now.addingSeconds(-60.0),
        now.addingSeconds(-v.elapsed), ListeningStart.RESUME, 0, "v")
      v.at?.let { assertEquals(v.name, v.passesOver, Spans.passesOver(span, it, now)) }
      assertEquals(v.name, v.end, Spans.end(span, v.at, now))
    }
  }

  @Test
  fun theKeepNeverMovesTheSpanBack() {
    val r = recorder()
    r.open(book, at(1.0), 1.0)
    clock.advance(5.0)
    r.keep(at(6.0))
    clock.advance(5.0)
    r.keep(at(2.0))
    assertEquals(6.0, store.stored?.to?.pos)
  }

  @Test
  fun aSpanAKillLeftIsClosedAtTheNextLaunchOnce() {
    val r = recorder()
    r.open(book, at(1.0), 1.0)
    clock.advance(5.0)
    r.keep(at(6.0))
    // A kill: a new launch, the same store.
    emitted.clear()
    val next = recorder()
    next.recover()
    next.recover()
    assertEquals(1, listens.size)
    assertEquals("e1", listens[0].id)
    assertEquals(6.0, listens[0].toPos, 0.0)
    assertNull(store.stored)
  }

  // #216: a kill within `OPEN_SPAN_KEEP` of a move leaves the span the move opened. Its event can
  // lose to the span before it, so the book's next span (a resume) carries the move.
  @Test
  fun aKillRightBehindAMoveGivesTheBooksNextSpanTheMove() {
    val r = recorder()
    r.open(book, at(80.0), 1.0)
    clock.advance(10.0)
    r.move(book, to = at(10.0), from = at(90.0), playing = true, speed = 1.0)
    // A kill: a new launch, the same store.
    emitted.clear()
    clock.advance(60.0)
    val next = recorder()
    next.recover()
    assertEquals(listOf(ListeningStart.MOVED_BACK), listens.map { it.start })
    next.prepareStart(ListeningStart.RESUME)
    next.open(book, at(10.0), 1.0)
    assertEquals(ListeningStart.MOVED_BACK, next.span?.start)
    assertEquals(ListeningStart.RESUME, next.nextStart)
    clock.advance(20.0)
    next.close(at(30.0))
    next.open(book, at(30.0), 1.0)
    assertEquals("taken once", ListeningStart.RESUME, next.span?.start)
  }

  @Test
  fun aKilledMoveGivesWayToAReasonAskedFor() {
    val r = recorder()
    r.open(book, at(80.0), 1.0)
    r.move(book, to = at(10.0), from = at(80.0), playing = true, speed = 1.0)
    val next = recorder()
    next.prepareStart(ListeningStart.JUMP)
    next.open(book, at(40.0), 1.0)
    assertEquals(ListeningStart.JUMP, next.span?.start)
  }

  // `Resume.plan` took another device's newer row: the span begins there, not where the move went.
  @Test
  fun aKilledMoveIsNotCarriedToAPlaceTakenFromTheServer() {
    val r = recorder()
    r.open(book, at(80.0), 1.0)
    r.move(book, to = at(10.0), from = at(80.0), playing = true, speed = 1.0)
    val next = recorder()
    next.prepareStart(ListeningStart.RESUME)
    next.loadsFromRow(book.ref)
    next.open(book, at(60.0), 1.0)
    assertEquals(ListeningStart.RESUME, next.span?.start)
  }

  @Test
  fun anotherBooksRowLeavesAKilledMoveToItsOwnBook() {
    val r = recorder()
    r.open(book, at(80.0), 1.0)
    r.move(book, to = at(10.0), from = at(80.0), playing = true, speed = 1.0)
    val next = recorder()
    // Loaded from its row, never played.
    next.prepareStart(ListeningStart.RESUME)
    next.loadsFromRow(BookRef(2, "A/Other"))
    next.prepareStart(ListeningStart.RESUME)
    next.open(book, at(10.0), 1.0)
    assertEquals(ListeningStart.MOVED_BACK, next.span?.start)
  }

  @Test
  fun aKilledMoveIsNotCarriedToAnotherBookNorPastIt() {
    val r = recorder()
    r.open(book, at(80.0), 1.0)
    r.move(book, to = at(10.0), from = at(80.0), playing = true, speed = 1.0)
    val next = recorder()
    val other = PlayingBook(BookRef(2, "A/Other"), 50.0)
    next.open(other, at(1.0, "A/Other/1.mp3"), 1.0)
    assertEquals(ListeningStart.RESUME, next.span?.start)
    clock.advance(20.0)
    next.close(at(21.0, "A/Other/1.mp3"))
    next.prepareStart(ListeningStart.RESUME)
    next.open(book, at(10.0), 1.0)
    assertEquals(ListeningStart.RESUME, next.span?.start)
  }

  @Test
  fun aSpanAKillLeftAfterItWasHeardGivesTheNextSpanNothing() {
    val r = recorder()
    r.prepareStart(ListeningStart.MOVED_BACK)
    r.open(book, at(10.0), 1.0)
    clock.advance(5.0)
    r.keep(at(15.0))
    val next = recorder()
    next.prepareStart(ListeningStart.RESUME)
    next.open(book, at(15.0), 1.0)
    assertEquals(ListeningStart.RESUME, next.span?.start)
  }

  // fe#321: a launch that recovered the move but ended before the book played (a background wake)
  // leaves it to the next launch: it is kept in the store, not in memory alone.
  @Test
  fun aKilledMoveOutlivesALaunchThatNeverPlays() {
    val r = recorder()
    r.open(book, at(80.0), 1.0)
    clock.advance(10.0)
    r.move(book, to = at(10.0), from = at(90.0), playing = true, speed = 1.0)
    // A kill, then a background wake that recovers the span and ends without playing.
    val wake = recorder()
    wake.recover()
    assertNull(store.stored)
    assertEquals(RecoveredMove(BookRef(2, "A/Folder"), ListeningStart.MOVED_BACK), store.move)
    // The launch after that.
    val next = recorder()
    next.recover()
    next.prepareStart(ListeningStart.RESUME)
    next.open(book, at(10.0), 1.0)
    assertEquals(ListeningStart.MOVED_BACK, next.span?.start)
    assertNull("taken once, off the store too", store.move)
    // And not again at the launch after.
    next.close(at(10.0))
    val later = recorder()
    later.prepareStart(ListeningStart.RESUME)
    later.open(book, at(10.0), 1.0)
    assertEquals(ListeningStart.RESUME, later.span?.start)
  }

  @Test
  fun aKeptMoveGoesWithARowTakenOrTheAccount() {
    store.move = RecoveredMove(BookRef(2, "A/Folder"), ListeningStart.JUMP)
    val r = recorder()
    r.loadsFromRow(book.ref)
    assertNull("the place came from the server's row", store.move)

    store.move = RecoveredMove(BookRef(2, "A/Folder"), ListeningStart.JUMP)
    val s = recorder()
    s.recover()
    s.forgetAccount()
    assertNull("the account left", store.move)
    s.prepareStart(ListeningStart.RESUME)
    s.open(book, at(10.0), 1.0)
    assertEquals(ListeningStart.RESUME, s.span?.start)
  }

  @Test
  fun aSignedOutLaunchDropsALeftoverSpanWithoutRecoveringItIntoTheNextAccount() {
    val old = recorder()
    old.open(book, at(15.0), 1.0)
    clock.advance(5.0)
    old.keep(at(20.0))
    val next = recorder()
    next.forgetAccount()
    next.recover()
    assertNull(store.stored)
    assertTrue(emitted.isEmpty())
  }

  @Test
  fun aSpanHeardAfterTheMoveReplacesAKeptMove() {
    // A kept move whose launch then played and was killed after listening: that span says nothing
    // of a move, so the kept one (stale) does not reach the next play.
    store.move = RecoveredMove(BookRef(2, "A/Folder"), ListeningStart.JUMP)
    store.stored =
      OpenSpan(2, "A/Folder", at(5.0), at(15.0), 100.0, 1.0, clock.now, clock.now.addingSeconds(10.0),
        ListeningStart.RESUME, 0, "left")
    val r = recorder()
    r.recover()
    assertNull(store.move)
    r.prepareStart(ListeningStart.RESUME)
    r.open(book, at(15.0), 1.0)
    assertEquals(ListeningStart.RESUME, r.span?.start)
  }

  // Wear: a row for another book leaves the kept move to its own book.
  @Test
  fun anotherBooksRowLeavesAKeptMove() {
    store.move = RecoveredMove(BookRef(2, "A/Folder"), ListeningStart.JUMP)
    recorder().loadsFromRow(BookRef(2, "A/Other"))
    assertEquals(RecoveredMove(BookRef(2, "A/Folder"), ListeningStart.JUMP), store.move)
  }

  // fe#285: buffering, the keep ends the span when the audio last moved, never later than now.
  @Test
  fun theKeepEndsTheSpanWhenTheAudioLastMoved() {
    val r = recorder()
    r.open(book, at(1.0), 1.0)
    clock.advance(5.0)
    val heard = clock.now
    r.keep(at(6.0), heardAt = heard)
    clock.advance(5.0)
    r.keep(at(6.0), heardAt = heard)
    assertEquals(heard, store.stored?.endedAt)
    assertEquals("held there, nothing new to write: the open and one keep", 2, store.saves.size)
    r.keep(at(6.0), heardAt = clock.now.addingSeconds(3.0))
    assertEquals("never after now", clock.now, store.stored?.endedAt)
    r.keep(at(6.0))
    assertEquals(clock.now, store.stored?.endedAt)
  }

  // fe#285: a span a cut opened while buffering starts after the audio last moved. Paused (or held,
  // or failed) at that moment, its place is stamped then, not at the span's start as its event is:
  // a place stamped later than it was heard reads as newer than another device's.
  @Test
  fun aSpanClosedWithNoneAfterItKeepsThePlaceWhenTheAudioStopped() {
    val r = recorder()
    r.open(book, at(0.0), 1.0)
    clock.advance(10.0)
    val heard = clock.now
    r.keep(at(10.0), heardAt = heard)
    clock.advance(4.0)
    assertTrue(r.tick(book, at(10.0), playing = true, reachable = true, speed = 1.0, heardAt = heard))
    val cutAt = clock.now
    clock.advance(1.0)
    r.close(at(10.0), stoppedAt = heard)
    assertEquals(10.0, kept.last().position, 0.0)
    assertEquals(heard, kept.last().at)
    assertTrue(heard < cutAt)
    // Stopped now (the listener's pause): stamped now.
    r.open(book, at(10.0), 1.0)
    clock.advance(3.0)
    r.close(at(13.0))
    assertEquals(clock.now, kept.last().at)
  }

  // fe#460: keeps and cuts timed by the wall clock, as the engine's tick does (the loop here stands
  // in for it). An hour back while the book plays on must not stop them until the clock catches up
  // (a kill lost all of it).
  @Test
  fun aBookPlayingOnIsKeptAndCutWhateverTheClockDoes() {
    for (step in listOf(0.0, -3600.0, 3600.0)) {
      setUp()
      val r = recorder()
      r.open(book, at(0.0), 1.0)
      var lastKeep = clock.now
      var lastCut = clock.now
      for (tick in 1..120) {
        clock.advance(0.5)
        if (tick == 45) clock.advance(step)
        val now = clock.now
        val pos = tick * 0.5
        val keepDue = Spans.due(lastKeep, now, Spans.OPEN_SPAN_KEEP)
        val cutDue = Spans.due(lastCut, now, Spans.CUT_INTERVAL)
        if (keepDue) lastKeep = now
        if (cutDue) lastCut = now
        if (keepDue || cutDue) r.playingTick(book, at(pos), 1.0, keepDue, cutDue, reachable = true, heardAt = now)
        assertTrue("clock $step: kept at $pos", pos - store.stored!!.to.pos < Spans.OPEN_SPAN_KEEP)
        assertTrue("clock $step: cut at $pos", pos - (listens.lastOrNull()?.toPos ?: 0.0) < Spans.CUT_INTERVAL)
      }
      // At most one cut early, at the step, then every 15 s again.
      val cuts = if (step == 0.0) listOf(15.0, 30.0, 45.0, 60.0) else listOf(15.0, 22.5, 37.5, 52.5)
      assertEquals("clock $step", cuts, listens.map { it.toPos })
      // ISO times compare as text: the server refuses a span that ends before it starts.
      assertTrue("clock $step: no span runs backwards", listens.all { it.endedAt >= it.startedAt })
    }
  }

  @Test
  fun anIntervalIsDueOnceItPassedOrTheClockWentBack() {
    val since = clock.now
    fun due(after: Double) = Spans.due(since, since.addingSeconds(after), 5.0)
    assertEquals(listOf(false, false, true), listOf(0.0, 4.5, 5.0).map(::due))
    assertTrue("an hour forward", due(3600.0))
    assertTrue("an hour back", due(-3600.0))
  }

  // The clock went back while the audio stood still: still a stall, so no span every 15 s with
  // nothing heard.
  @Test
  fun aSpanStalledAsTheClockWentBackIsNeverCut() {
    val r = recorder()
    r.open(book, at(0.0), 1.0)
    clock.advance(10.0)
    val heard = clock.now
    r.keep(at(10.0), heardAt = heard)
    clock.advance(-3600.0)
    assertTrue(r.tick(book, at(10.0), playing = true, reachable = true, speed = 1.0, heardAt = heard))
    assertNull(r.span)
    assertEquals(listOf(0.0 to 10.0), listens.map { it.fromPos to it.toPos })
  }

  // fe#285: a stalled span (the audio still for `Spans.STALL` at the 15 s tick) is never cut: it
  // closes where and when the audio last moved, no span opens while it stays still, and one opens
  // where it stands once it moves again.
  @Test
  fun aStalledSpanClosesWhereTheAudioLastMovedAndNoneFollowsUntilItMoves() {
    val r = recorder()
    r.open(book, at(0.0), 1.0)
    clock.advance(10.0)
    val heard = clock.now
    r.keep(at(10.0), heardAt = heard)
    clock.advance(4.0)
    // Still for 4 s: an ordinary cut.
    assertTrue(r.tick(book, at(10.0), playing = true, reachable = true, speed = 1.0, heardAt = heard))
    assertNotNull(r.span)
    clock.advance(1.0)
    assertTrue(r.tick(book, at(10.0), playing = true, reachable = true, speed = 1.0, heardAt = heard))
    assertNull(r.span)
    assertNull(store.stored)
    // The span the cut opened heard nothing: closed then, it says nothing (no 15 s claimed).
    assertEquals(listOf(0.0 to 10.0), listens.map { it.fromPos to it.toPos })
    // Still stalled, offline too: nothing opens, nothing is sent.
    for (reachable in listOf(true, false)) {
      clock.advance(15.0)
      assertFalse(r.tick(book, at(10.0), playing = true, reachable = reachable, speed = 1.0, heardAt = heard))
      assertNull(r.span)
    }
    assertEquals(1, listens.size)
    // It moves again: a span opens where it stands.
    clock.advance(1.0)
    r.tick(book, at(11.0), playing = true, reachable = true, speed = 1.0, heardAt = clock.now)
    assertEquals(11.0, r.span!!.from.pos, 0.0)
    assertEquals(clock.now, r.span!!.startedAt)
  }

  // fe#285: a span that opens where the closed one ended (a cut, a playing Stay) starts at a place
  // heard, and a playing move's at its target, a place too; a play's at the loaded place.
  @Test
  fun aCutOrAPlayingStayOpensFromAPlaceHeard() {
    val r = recorder()
    r.open(book, at(1.0), 1.0)
    assertFalse(store.stored!!.fromHeard)
    clock.advance(15.0)
    r.tick(book, at(16.0), playing = true, reachable = true, speed = 1.0)
    assertTrue(store.stored!!.fromHeard)
    clock.advance(1.0)
    r.move(book, to = at(40.0), from = at(17.0), playing = true, speed = 1.0)
    assertTrue(store.stored!!.fromHeard)
    clock.advance(5.0)
    r.standBy(book, at(45.0), playing = true, speed = 1.0, stay = true)
    assertTrue(store.stored!!.fromHeard)
    clock.advance(5.0)
    r.standBy(book, null, playing = true, speed = 1.0, stay = true)
    assertTrue(store.stored!!.fromHeard)
  }

  @Test
  fun theFirstOpenRecoversFirst() {
    store.stored =
      OpenSpan(2, "A/Folder", at(1.0), at(20.0), 100.0, 1.0, clock.now.addingSeconds(-60.0),
        clock.now.addingSeconds(-40.0), ListeningStart.RESUME, 3, "left")
    val r = recorder()
    r.open(book, at(20.0), 1.0)
    assertEquals(listOf("left"), listens.map { it.id })
  }

  // base_version on every span: the acknowledged version at close, never below the one it opened
  // on, 0 on a cold start.
  @Test
  fun baseVersionIsZeroOnAColdStart() {
    val r = recorder()
    r.open(book, at(1.0), 1.0)
    clock.advance(5.0)
    r.close(at(6.0))
    assertEquals(0, listens[0].baseVersion)
  }

  @Test
  fun baseVersionIsTheAckAtCloseNeverLower() {
    acks.ack(folder, 41)
    val r = recorder()
    r.open(book, at(1.0), 1.0)
    acks.ack(folder, 44) // an answer acknowledged while it played
    clock.advance(5.0)
    r.close(at(6.0))
    assertEquals(44, listens[0].baseVersion)
    acks.ack(folder, 40) // never lowers
    assertEquals(44, acks.ackVersion(folder))
  }

  // An offer's Jump (fe#285): the span it ends was heard on the version this watch knew, so it goes
  // on that one; only the move's own span (playing) or event (paused) goes on the offered row's. On
  // the row's, the place left behind would replace the other device's newer one on the server, and
  // a kill before the move's own writes sends it alone.
  @Test
  fun aJumpsClosingSpanGoesOnTheVersionBeforeTheOffer() {
    acks.ack(folder, 41)
    val offered = row(lib = folder.libraryId, path = folder.path, version = 44, device = "other")
    val answer = { acks.answerOffer(folder, offered, "other|t", save = false) }
    val r = recorder()
    r.open(book, at(10.0), 1.0)
    clock.advance(20.0)
    r.move(book, to = at(80.0), from = at(30.0), reason = ListeningStart.JUMP, playing = true, speed = 1.0, acknowledge = answer)
    assertEquals("the span the jump ends", listOf(41), listens.map { it.baseVersion })
    clock.advance(5.0)
    r.close(at(85.0))
    assertEquals(listOf(41, 44), listens.map { it.baseVersion })
    assertEquals(listOf(ListeningStart.RESUME, ListeningStart.JUMP), listens.map { it.start })

    // Paused: the move's event alone, on the row's version.
    acks.clear()
    acks.ack(folder, 50)
    emitted.clear()
    val later = row(lib = folder.libraryId, path = folder.path, version = 52, device = "other")
    r.move(book, to = at(20.0), from = at(85.0), reason = ListeningStart.JUMP, playing = false, speed = 1.0) {
      acks.answerOffer(folder, later, "other|u", save = false)
    }
    assertEquals(listOf(52), listens.map { it.baseVersion })
  }

  // The open span survives a kill as JSON (Files' open-span.json).
  @Test
  fun anOpenSpanRoundTripsThroughItsFile() {
    val dir = tempDir()
    try {
      val file = JsonFile(java.io.File(dir, "open-span.json"), OpenSpan.serializer())
      val span =
        OpenSpan(2, "A/Folder", at(1.0), at(20.0), 100.0, 1.25, iso("2026-10-25T07:00:00.123Z"),
          iso("2026-10-25T07:00:19.456Z"), ListeningStart.JUMP, 3, "left")
      file.write(span)
      assertEquals(span, file.read())
    } finally {
      dir.deleteRecursively()
    }
  }
}


class SpanEventTest {
  private fun span(change: (OpenSpan) -> OpenSpan = { it }): OpenSpan =
    change(
      OpenSpan(
        libraryId = 3,
        path = "Author/Book",
        from = SpanEnd(14400.0, "Author/Book/04.mp3", 812.4),
        to = SpanEnd(16800.0, "Author/Book/05.mp3", 1203.9),
        duration = 61200.0,
        speed = 1.2,
        startedAt = iso("2026-10-25T07:00:12.000Z"),
        endedAt = iso("2026-10-25T07:33:30.000Z"),
        start = ListeningStart.RESUME,
        baseVersion = 41,
        id = "e1",
      )
    )

  private fun json(e: ListeningEvent): Map<String, JsonElement> =
    Wire.json.parseToJsonElement(Wire.json.encodeToString(ListeningEvent.serializer(), e)).jsonObject

  /** A JSON value as the number or string it says (`14400` and `14400.0` are the same number). */
  private fun plain(v: JsonElement): Any? {
    val p = v as JsonPrimitive
    return if (p.isString) p.content else p.doubleOrNull
  }

  @Test
  fun sendsBothEndsTheFingerprintTheSpeedAndTheBase() {
    val expected =
      mapOf(
        "id" to "e1",
        "kind" to "listen",
        "library_id" to 3.0,
        "path" to "Author/Book",
        "from_pos" to 14400.0,
        "to_pos" to 16800.0,
        "from_file" to "Author/Book/04.mp3",
        "from_file_pos" to 812.4,
        "to_file" to "Author/Book/05.mp3",
        "to_file_pos" to 1203.9,
        "duration" to 61200.0,
        "playback_speed" to 1.2,
        "started_at" to "2026-10-25T07:00:12.000Z",
        "ended_at" to "2026-10-25T07:33:30.000Z",
        "start" to "resume",
        "base_version" to 41.0,
      )
    assertEquals(expected, json(Spans.event(span())).mapValues { plain(it.value) })
  }

  @Test
  fun leavesOutAHalfPairSpeedOneUnknownLengthAndBase() {
    val e =
      Spans.event(
        span {
          it.copy(
            from = SpanEnd(10.0),
            to = SpanEnd(20.0, "x.mp3"),
            speed = 1.0,
            duration = 0.0,
            baseVersion = null,
          )
        }
      )
    val json = json(e)
    for (key in listOf("from_file", "to_file", "playback_speed", "duration", "base_version")) {
      assertNull(key, json[key])
    }
  }

  @Test
  fun idsAreWhatTheServerTakes() {
    val id = UUID.randomUUID().toString().uppercase()
    assertTrue(Regex("^[A-Za-z0-9_-]{1,64}$").matches(id))
  }

  @Test
  fun aSpanThatMovedNowhereSaysNothingUnlessADeliberateMove() {
    val still: (OpenSpan) -> OpenSpan = { it.copy(endedAt = it.startedAt, to = it.from) }
    assertFalse(Spans.saysSomething(span(still)))
    assertFalse(Spans.saysSomething(span { still(it).copy(start = ListeningStart.CONTINUE) }))
    assertTrue(Spans.saysSomething(span { still(it).copy(start = ListeningStart.JUMP) }))
    assertTrue(Spans.saysSomething(span { still(it).copy(start = ListeningStart.RESTART) }))
    assertTrue(Spans.saysSomething(span { still(it).copy(start = ListeningStart.STAY) }))
    assertTrue(Spans.saysSomething(span()))
    assertTrue(Spans.isBareMove(span { still(it).copy(start = ListeningStart.STAY) }))
    assertFalse(Spans.isBareMove(span { it.copy(start = ListeningStart.STAY) }))
  }

  // Stay wins (row 9c-2): the start's wire name, which a server without `listening_stay` refuses.
  @Test
  fun aStayGoesAsStay() {
    val json = json(Spans.event(span { it.copy(start = ListeningStart.STAY) }))
    assertEquals("stay", plain(json.getValue("start")))
  }

  @Test
  fun neverClaimsMoreThanTheMaximumWallClock() {
    // Timers that stood still: a span open three days.
    val e =
      Spans.event(
        span {
          it.copy(
            endedAt = it.startedAt.addingSeconds(3.0 * 24 * 3600),
            from = it.from.copy(pos = 0.0),
            to = it.to.copy(pos = 600.0),
            speed = 2.0,
          )
        }
      )
    val wall = ISOTime.parse(e.endedAt)!!.secondsSince(ISOTime.parse(e.startedAt)!!)
    assertEquals("the audio it covered at 2x", 300.0, wall, 0.001)
    val long =
      Spans.event(
        span {
          it.copy(
            endedAt = it.startedAt.addingSeconds(3.0 * 24 * 3600),
            from = it.from.copy(pos = 0.0),
            to = it.to.copy(pos = 200_000.0),
          )
        }
      )
    val w2 = ISOTime.parse(long.endedAt)!!.secondsSince(ISOTime.parse(long.startedAt)!!)
    assertEquals(Spans.MAX_EVENT_SPAN, w2, 0.001)
  }

  // listening-outbox.test.ts "a place that is not a number is never enqueued".
  @Test
  fun aNumberThatIsNotOneIsNotFinite() {
    assertFalse(Spans.event(span { it.copy(to = it.to.copy(pos = Double.NaN)) }).isFinite)
    val e = Spans.event(span()).copy(toFilePos = Double.POSITIVE_INFINITY)
    assertFalse(e.isFinite)
    assertTrue(Spans.event(span()).isFinite)
  }
}
