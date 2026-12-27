package expo.modules.audiosiloplayer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Where headphones' and the lock screen's skips land across chapters and files (fe#247). */
class SkipPlaceTest {
  /** A skip in a queue of [lengths] (seconds, null = unknown), as (item, seconds). */
  private fun skip(item: Int, at: Double, by: Int, vararg lengths: Int?): Pair<Int, Double> {
    val to = SkipPlace.of(item, (at * 1000).toLong(), by * 1000L, lengths.size) { lengths[it]?.times(1000L) }
    return to.item to to.positionMs / 1000.0
  }

  @Test fun aSkipInsideAnItemStaysInIt() {
    assertEquals(1 to 85.0, skip(1, 100.0, -15, 60, 600, 60))
    assertEquals(1 to 130.0, skip(1, 100.0, 30, 60, 600, 60))
    assertEquals("exactly to the start", 1 to 0.0, skip(1, 15.0, -15, 60, 600))
  }

  @Test fun aSkipBackGoesOnIntoTheItemBefore() {
    assertEquals("3 s into chapter 7", 0 to 588.0, skip(1, 3.0, -15, 600, 600))
    assertEquals("from the very start", 0 to 585.0, skip(1, 0.0, -15, 600, 600))
    assertEquals("over short ones, and an empty one", 0 to 596.0, skip(4, 3.0, -15, 600, 5, 0, 3, 600))
  }

  @Test fun aSkipBackStopsAtTheBooksStart() {
    assertEquals(0 to 0.0, skip(0, 3.0, -15, 600, 600))
    assertEquals(0 to 0.0, skip(0, 0.0, -15, 600))
    assertEquals(0 to 0.0, skip(1, 2.0, -15, 5, 600))
  }

  @Test fun anUnknownLengthBeforeStopsAtTheStartThenLetsGoOfIt() {
    assertEquals(1 to 0.0, skip(1, 3.0, -15, null, 600))
    assertEquals("pressed again at the start", 0 to 0.0, skip(1, 0.0, -15, null, 600))
    assertEquals("a second in", 0 to 0.0, skip(1, 1.0, -15, null, 600))
    assertEquals("just past it", 1 to 0.0, skip(1, 1.1, -15, null, 600))
    assertEquals("past a short known one", 1 to 0.0, skip(2, 0.0, -15, null, 5, 600))
  }

  @Test fun aSkipForwardGoesOnIntoTheItemAfter() {
    assertEquals(1 to 20.0, skip(0, 590.0, 30, 600, 600, 600))
    assertEquals("the end is the next one's start", 1 to 0.0, skip(0, 570.0, 30, 600, 600, 600))
    assertEquals("over a short one", 2 to 15.0, skip(0, 590.0, 30, 600, 5, 600, 600))
    assertEquals("an unknown one is never skipped over", 1 to 20.0, skip(0, 590.0, 30, 600, null, 600))
    assertEquals("nor left", 0 to 620.0, skip(0, 590.0, 30, null, 600))
  }

  @Test fun onlyASkipFromTheLastItemReachesTheBooksEnd() {
    assertEquals("as ever", 1 to 60.0, skip(1, 50.0, 30, 600, 60))
    assertEquals("its length unknown: the player's to hold", 1 to 80.0, skip(1, 50.0, 30, 600, null))
    assertEquals(1 to 20.0, skip(0, 590.0, 30, 600, 60))
    assertEquals("a last chapter shorter than the rest of the skip", 1 to 0.0, skip(0, 590.0, 30, 600, 10))
    assertEquals("to its very end", 1 to 0.0, skip(0, 590.0, 30, 600, 20))
    assertEquals("of unknown length", 1 to 0.0, skip(0, 590.0, 30, 600, null))
  }

  @Test fun anItemsLengthIsItsClipsElseTheRestOfItsFile() {
    fun length(start: Double, end: Double, file: Double, clip: Boolean = true) =
      TimelineMap.Entry(0, start, end, file, clip).lengthMs
    assertEquals(90_000L, length(10.0, 100.0, 0.0))
    assertEquals("to the file's end", 50_000L, length(100.0, 0.0, 150.0))
    assertNull("of a file of unknown length", length(100.0, 0.0, 0.0))
    assertEquals("a whole file", 150_000L, length(0.0, 0.0, 150.0, clip = false))
    assertNull(length(0.0, 0.0, 0.0, clip = false))
    assertEquals("a marker past the file's end", 0L, length(200.0, 0.0, 150.0))
  }
}
