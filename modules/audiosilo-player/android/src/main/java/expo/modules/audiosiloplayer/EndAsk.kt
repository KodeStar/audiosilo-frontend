package expo.modules.audiosiloplayer

import android.os.SystemClock

/**
 * Whether the listener still wants a partly downloaded book that has played out to go on (fe#748).
 * The service can start such a book with no JS running ([CarPlaySpec.endsEarly]) and reach the
 * download's end before JS is up: only JS can stream the rest, so it is told, as it takes the book
 * over (`getLoadedBook`), that a play was asked ([ask]: the one that ran to the end, or one pressed
 * there). For [WINDOW_MS] only, so an app opened long after never starts to play by itself; a pause
 * since ends it, as it takes the player's playWhenReady.
 */
internal class EndAsk(private val clock: () -> Long = SystemClock::elapsedRealtime) {
  private var askedAt: Long? = null

  fun ask() {
    askedAt = clock()
  }

  fun stands(playWhenReady: Boolean): Boolean {
    val at = askedAt ?: return false
    return playWhenReady && clock() - at <= WINDOW_MS
  }

  companion object {
    /** Longer than a cold start of the JS on a slow phone. */
    const val WINDOW_MS = 30_000L
  }
}
