package expo.modules.audiosiloplayer

import android.view.KeyEvent
import expo.modules.audiosiloplayer.EndKeys.Act
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EndKeysTest {
  private val keys = EndKeys()

  private fun takes(
    keyCode: Int = KeyEvent.KEYCODE_MEDIA_PAUSE,
    firstDown: Boolean = true,
    atHeldEnd: Boolean = true,
    notificationController: Boolean = false,
  ) = keys.takesPause(keyCode, firstDown, atHeldEnd, notificationController)

  @Test fun onlyAPauseMedia3WouldLoseIsTaken() {
    assertTrue(takes())
    assertFalse("a repeat or the release", takes(firstDown = false))
    assertFalse("anywhere else in a book", takes(atHeldEnd = false))
    assertFalse("Media3 pauses the player itself", takes(notificationController = true))
    for (code in listOf(
      KeyEvent.KEYCODE_MEDIA_PLAY,
      KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
      KeyEvent.KEYCODE_HEADSETHOOK,
      KeyEvent.KEYCODE_MEDIA_STOP,
      KeyEvent.KEYCODE_MEDIA_NEXT,
    )) assertFalse("$code", takes(code))
  }

  @Test fun aPlayAsksAgainWhateverStands() {
    assertEquals(Act.ASK, keys.playAtEnd(jsHolds = false, asked = false))
    assertEquals(Act.ASK, keys.playAtEnd(jsHolds = false, asked = true))
    assertEquals(Act.TELL_PLAY, keys.playAtEnd(jsHolds = true, asked = true))
  }

  @Test fun aPlayPauseEndsAPlayAskedAndStartsOneOtherwise() {
    keys.toggleDown()
    assertEquals(Act.PAUSE, keys.playAtEnd(jsHolds = false, asked = true))
    assertEquals("one press, one act", Act.ASK, keys.playAtEnd(jsHolds = false, asked = true))
    keys.toggleDown()
    assertEquals(Act.ASK, keys.playAtEnd(jsHolds = false, asked = false))
    keys.toggleDown()
    assertEquals("JS knows what it asks for", Act.TELL_TOGGLE, keys.playAtEnd(jsHolds = true, asked = false))
  }

  @Test fun aPlayPauseMedia3HasMadeIsOver() {
    keys.toggleDown()
    keys.toggleOver()
    assertEquals(Act.ASK, keys.playAtEnd(jsHolds = false, asked = true))
  }

  @Test fun aDoubleTapIsNoPlayPause() {
    keys.toggleDown()
    keys.toggleDown()
    assertEquals(Act.ASK, keys.playAtEnd(jsHolds = false, asked = true))
  }

  @Test fun aPauseEndsThePlayPauseJustBeforeIt() {
    keys.toggleDown()
    assertTrue(takes())
    assertEquals(Act.NOTHING, keys.playAtEnd(jsHolds = false, asked = false))
    assertEquals("a play since", Act.ASK, keys.playAtEnd(jsHolds = false, asked = false))
  }
}
