// Ported from watch-core/Tests/WatchCoreTests/WatchScreenTests.swift (the screens' Core rules).
package app.audiosilo.wear.core

import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WatchScreenTest {
  @Test
  fun aWholeBookChapterHasJustTheBookHeadingAndNoChapterChoices() {
    val book = makeBook(duration = 90.0, chapters = listOf(ch(title = "T", end = 90.0)))
    val timeline = Timeline.of(book, null)
    val times = NowPlayingTimes.of(timeline.chapters, 15.0, timeline.total, book.title)
    assertNull(times.heading(book.title))
    assertFalse(timeline.hasChapterChoices)
    assertEquals(15.0, times.elapsed, 0.0)
    assertEquals(90.0, times.duration, 0.0)

    val parts = listOf(ch(title = "One", end = 40.0), ch(index = 1, title = "Two", start = 40.0, end = 90.0, bookOffset = 40.0))
    assertTrue(Timeline.of(makeBook(chapters = parts), null).hasChapterChoices)
    assertEquals("Two", NowPlayingTimes.of(parts, 45.0, 90.0, "T").heading("T"))
  }

  @Test
  fun continueExplainsEmptyFilteredLoadingAndFailedLists() {
    assertEquals(
      "Your books in progress are listed under On the way.",
      ContinueOrder.status(total = 2, visible = 0, loading = false, problem = ""),
    )
    assertNull(ContinueOrder.status(total = 2, visible = 1, loading = false, problem = ""))
    assertEquals("Loading", ContinueOrder.status(total = 0, visible = 0, loading = true, problem = ""))
    assertEquals("Nothing in progress", ContinueOrder.status(total = 0, visible = 0, loading = false, problem = ""))
    assertEquals("Offline", ContinueOrder.status(total = 2, visible = 0, loading = false, problem = "Offline"))
    // A refresh under way after a failed one: an empty list says Loading, rows keep the problem.
    assertEquals("Loading", ContinueOrder.status(total = 0, visible = 0, loading = true, problem = "Offline"))
    assertEquals("Offline", ContinueOrder.status(total = 2, visible = 2, loading = true, problem = "Offline"))
  }

  @Test
  fun clearingTheNoteDuringBackoffSkipsTheRead() = runTest {
    var problem = ContinueOrder.CANT_REACH
    var reads = 0
    val retry = launch { ContinueOrder.retry(needed = { problem == ContinueOrder.CANT_REACH }) { reads++ } }
    delay(5_000)
    problem = ""
    retry.join()
    assertEquals(0, reads)
  }

  @Test
  fun aFreshProofClearsOnlyTheConnectionProblem() {
    assertEquals("", ContinueOrder.problemAfterProof(ContinueOrder.CANT_REACH, rows = 2))
    // A list never read is not said to hold nothing: the note stays until it is read again.
    assertEquals(ContinueOrder.CANT_REACH, ContinueOrder.problemAfterProof(ContinueOrder.CANT_REACH, rows = 0))
    assertEquals(UnauthorizedOrigin.REFUSED, ContinueOrder.problemAfterProof(UnauthorizedOrigin.REFUSED, rows = 2))
    assertEquals("", ContinueOrder.problemAfterProof("", rows = 0))
  }
}
