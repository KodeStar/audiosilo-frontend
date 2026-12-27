package expo.modules.audiosiloplayer

import android.view.KeyEvent
import expo.modules.audiosiloplayer.TrackKeys.Press
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackKeysTest {
  private val keys = mapOf(
    KeyEvent.KEYCODE_MEDIA_NEXT to Press.NEXT,
    KeyEvent.KEYCODE_MEDIA_PREVIOUS to Press.PREVIOUS,
    KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE to Press.PLAY_PAUSE,
    KeyEvent.KEYCODE_HEADSETHOOK to Press.PLAY_PAUSE,
  )

  @Test fun aHeadsetsKeysFollowTheChoice() {
    for ((code, press) in keys) assertEquals(press, TrackKeys.press(code, fromCar = false, drawn = false))
  }

  @Test fun theCarsAndTheNotificationsDoNot() {
    for (code in keys.keys) {
      assertNull(TrackKeys.press(code, fromCar = true, drawn = false))
      assertNull(TrackKeys.press(code, fromCar = false, drawn = true))
    }
  }

  @Test fun onlyBluetoothsCommandsAreHeadphones() {
    for (name in listOf("com.android.bluetooth", "com.google.android.bluetooth")) {
      assertTrue(name, TrackKeys.fromHeadphones(name))
    }
    for (name in listOf("com.android.systemui", "com.google.android.projection.gearhead", "app.audiosilo", null)) {
      assertFalse("$name", TrackKeys.fromHeadphones(name))
    }
  }

  @Test fun otherKeysAreMedia3s() {
    for (code in listOf(KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD)) {
      assertNull(TrackKeys.press(code, fromCar = false, drawn = false))
    }
  }
}
