package expo.modules.audiosiloplayer

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EndAskTest {
  private var now = 5_000L
  private val ask = EndAsk { now }

  @Test fun aPlayThatRanToTheEndStandsForAWhile() {
    assertFalse("none asked", ask.stands(playWhenReady = true))
    ask.ask()
    now += EndAsk.WINDOW_MS
    assertTrue(ask.stands(playWhenReady = true))
    now += 1
    assertFalse("the app opened long after stays paused", ask.stands(playWhenReady = true))
  }

  @Test fun aPauseEndsItAndAnotherPressAsksAgain() {
    ask.ask()
    assertFalse(ask.stands(playWhenReady = false))
    now += EndAsk.WINDOW_MS * 2
    ask.ask()
    assertTrue(ask.stands(playWhenReady = true))
  }
}
