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
  private val moves = RemoteMoveReports(reported::add, { r, _ -> timer = r }, { timer = null })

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

  @Test fun theSecondLandingWaitsForItsOwnDiscontinuityOrTheOriginalDeadline() {
    moves.add(next)
    val deadline = timer!!
    moves.add(previous)
    moves.landed(1, 0.0, book, 1.0)
    assertEquals(listOf(next), reported)
    assertTrue(moves.pending)
    deadline.run()
    moves.landed(0, 25.0, book, 1.0)
    assertEquals(listOf(next, previous), reported)
    assertFalse(moves.pending)
  }

  @Test fun replacingTheQueueDiscardsUnreportedMoves() {
    moves.add(next)
    val deadline = timer!!
    moves.clear()
    deadline.run()
    assertTrue(reported.isEmpty())
    assertFalse(moves.pending)
  }
}
