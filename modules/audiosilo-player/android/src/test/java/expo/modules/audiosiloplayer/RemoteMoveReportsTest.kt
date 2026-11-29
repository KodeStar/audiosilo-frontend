package expo.modules.audiosiloplayer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteMoveReportsTest {
  private val book = BookRef("server.1", 7, "Book")
  private val next = RemoteMove(1, 0.0, book, 1.0)
  private val previous = RemoteMove(0, 25.0, book, 1.0)
  private val reported = mutableListOf<RemoteMove>()
  private var timer: Runnable? = null
  /** The reports in order, the samples sent after a timed-out wait as "sample". */
  private val events = mutableListOf<Any>()
  private val moves = RemoteMoveReports(
    { reported.add(it); events.add(it) },
    { r, _ -> timer = r },
    { timer = null },
    { events.add("sample") },
  )

  @Test fun aChapterMoveNearTheFileBoundaryIsReportedBeforeSamplesResume() {
    moves.add(next)
    assertTrue(moves.pending)
    moves.landed(1, 0.0, book, 0.5) // an earlier load
    moves.landed(1, 0.0, null, 1.0) // another queue
    moves.landed(0, 99.9, book, 1.0) // the last tick in the file it left
    moves.landed(1, 50.0, book, 1.0) // a different seek in this file
    assertTrue(moves.pending)
    assertTrue(reported.isEmpty())
    moves.landed(1, 0.01, book, 1.0)
    assertEquals(listOf(next), reported)
    assertFalse(moves.pending)
    assertNull(timer)
  }

  @Test fun rapidNextAndPreviousAreBothReportedEvenIfTheControllerCoalescesThem() {
    moves.add(next)
    moves.add(previous)
    moves.landed(0, 25.0, book, 1.0)
    assertEquals(listOf(next, previous), reported)
    assertFalse(moves.pending)
  }

  @Test fun theSecondLandingWaitsForItsOwnDiscontinuityOrItsOwnDeadline() {
    moves.add(next)
    moves.add(previous)
    moves.landed(1, 0.0, book, 1.0)
    assertEquals(listOf(next), reported)
    assertTrue(moves.pending)
    timer!!.run()
    moves.landed(0, 25.0, book, 1.0)
    assertEquals(listOf(next, previous), reported)
    assertFalse(moves.pending)
  }

  // Next, then Previous just before Next's wait runs out, the controller coalescing both into
  // one discontinuity: Previous is still held then, and no sample from before it goes out.
  @Test fun aMoveAddedLateInTheWaitIsNotFlushedWithTheFirst() {
    moves.add(next)
    moves.add(previous)
    timer!!.run() // Next's wait ran out
    assertEquals(listOf<Any>(next), events)
    assertTrue(moves.pending)
    assertTrue(timer != null)
    moves.landed(0, 25.0, book, 1.0)
    assertEquals(listOf<Any>(next, previous), events)
    assertFalse(moves.pending)
    assertNull(timer)
  }

  @Test fun aMoveNoDiscontinuityConfirmsIsReportedThenTheHeldSamplesAreSent() {
    moves.add(next)
    val deadline = timer!!
    moves.landed(1, 9.0, book, 1.0) // not this move's place: the samples stay held
    assertTrue(events.isEmpty())
    deadline.run()
    // The file change and the paused place were held back while the move waited: sent now,
    // after the move, as no discontinuity may follow.
    assertEquals(listOf<Any>(next, "sample"), events)
    assertFalse(moves.pending)
  }

  @Test fun aConfirmedMoveLeavesItsSamplesToTheDiscontinuity() {
    moves.add(next)
    moves.landed(1, 0.0, book, 1.0)
    assertNull(moves.supersede()) // a JS move superseding nothing: the controller's file is JS's
    assertEquals(listOf<Any>(next), events)
  }

  // A JS seek within the wait of a move into another file: JS asked in the file it was told
  // of, which the service has already left. The held move never reaches JS.
  @Test fun aJsMoveDropsTheHeldMovesAndIsReadInTheFileJsWasToldOf() {
    moves.published(0)
    moves.add(next)
    assertEquals(0, moves.supersede())
    assertFalse(moves.pending)
    assertNull(timer)
    assertTrue(events.isEmpty())
    moves.published(0)
    assertNull(moves.supersede())
  }

  @Test fun replacingTheQueueDiscardsUnreportedMoves() {
    moves.add(next)
    val deadline = timer!!
    moves.clear()
    deadline.run()
    assertTrue(events.isEmpty())
    assertFalse(moves.pending)
  }
}
