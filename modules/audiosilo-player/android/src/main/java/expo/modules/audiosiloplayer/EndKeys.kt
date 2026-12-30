package expo.modules.audiosiloplayer

import android.view.KeyEvent

/**
 * The pause and play/pause keys of a headset at the end of a partial download the app plays on from
 * ([AudiobookPlayer.endIsTheApps], fe#748), where a play can be asked and not heard yet. To Media3
 * (1.9.0) an ended player is a stopped one, with a play to press and no pause
 * (`Util.shouldShowPlayButton`), so there:
 *  - **A pause is lost** until its notification controller connects, a moment after the service
 *    starts: Media3 leaves the key to Android, which runs only what the session's actions allow.
 *    Taken here ([takesPause]); with that controller Media3 pauses the player itself.
 *  - **A play/pause is a play**, made once the double-tap window is over. Told from a play by its
 *    key ([toggleDown]), it ends the play asked for ([playAtEnd]).
 * Pure, tested; main thread only.
 */
internal class EndKeys {
  private enum class Toggle { NONE, PRESSED, CALLED_OFF }

  /** A play at that end comes to this. */
  enum class Act { NOTHING, PAUSE, ASK, TELL_PLAY, TELL_TOGGLE }

  private var toggle = Toggle.NONE

  /** Whether this key press ([firstDown]: no repeat, no release) is a pause Media3 would lose. */
  fun takesPause(keyCode: Int, firstDown: Boolean, atHeldEnd: Boolean, notificationController: Boolean): Boolean {
    if (keyCode != KeyEvent.KEYCODE_MEDIA_PAUSE || !firstDown || !atHeldEnd || notificationController) return false
    // Media3 has yet to make the play/pause pressed just before, and hears of no pause since.
    if (toggle == Toggle.PRESSED) toggle = Toggle.CALLED_OFF
    return true
  }

  /** A play/pause key went down, for Media3 to make once no second one follows ([toggleOver]): two
   * are a next. */
  fun toggleDown() {
    toggle = if (toggle == Toggle.PRESSED) Toggle.NONE else Toggle.PRESSED
  }

  /** Media3 has made that press. */
  fun toggleOver() {
    toggle = Toggle.NONE
  }

  /** A play reached the player at that end. [jsHolds]: JS has taken the book over, and knows what
   * it asks for; else [asked] says whether a play still stands ([EndAsk]). */
  fun playAtEnd(jsHolds: Boolean, asked: Boolean): Act {
    val by = toggle
    toggle = Toggle.NONE
    return when {
      by == Toggle.CALLED_OFF -> Act.NOTHING
      jsHolds -> if (by == Toggle.PRESSED) Act.TELL_TOGGLE else Act.TELL_PLAY
      by == Toggle.PRESSED && asked -> Act.PAUSE
      else -> Act.ASK
    }
  }
}
