package expo.modules.audiosiloplayer

import android.view.KeyEvent

/** What a media key is to the "Headphone next / previous" choice (fe#247). Pure, tested. */
internal object TrackKeys {
  enum class Press { NEXT, PREVIOUS, PLAY_PAUSE }

  /**
   * The press on headphones or a keyboard that [keyCode] is, or null for a key the choice is not
   * about: any other key, the car's ([fromCar]), and one [drawn] by our own notification (below
   * Android 13 its buttons, and the lock screen's, send keys too). Those stay chapters.
   */
  fun press(keyCode: Int, fromCar: Boolean, drawn: Boolean): Press? = when {
    fromCar || drawn -> null
    keyCode == KeyEvent.KEYCODE_MEDIA_NEXT -> Press.NEXT
    keyCode == KeyEvent.KEYCODE_MEDIA_PREVIOUS -> Press.PREVIOUS
    keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || keyCode == KeyEvent.KEYCODE_HEADSETHOOK -> Press.PLAY_PAUSE
    else -> null
  }

  /**
   * Whether a transport command from [controllerPackage] is a press on headphones: an LE Audio
   * headset's next / previous reach us as commands from Android's Bluetooth (its media control
   * service calls `skipToNext`), not as keys. Classic Bluetooth sends keys.
   */
  fun fromHeadphones(controllerPackage: String?): Boolean = controllerPackage in BLUETOOTH_PACKAGES

  private val BLUETOOTH_PACKAGES = setOf(
    "com.android.bluetooth", // AOSP
    "com.google.android.bluetooth", // Google's Bluetooth module (Pixels)
  )
}
