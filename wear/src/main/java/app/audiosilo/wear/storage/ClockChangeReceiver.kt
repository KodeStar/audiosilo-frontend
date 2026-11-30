package app.audiosilo.wear.storage

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import app.audiosilo.wear.AppModel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The wall clock was set (fe#555): the pending sign-outs get a pass at once. Within the boot that
 * wrote a request, the pass moves its file's write time on to where the corrected clock puts the
 * write (`PendingRevokes.ageMs`); without it, a clock set right after that boot's last pass leaves
 * the old write time, and the next boot ages the request by it and drops it early. Declared in the
 * manifest, so it runs with the app closed too. A time zone change is not listened for: the wall
 * clock's ms do not move with it.
 */
class ClockChangeReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_TIME_CHANGED) return
    val model = AppModel.get(context)
    val pass = model.retryRevokes()
    // Held while the pass runs (within the receiver's time), so a process started for this
    // broadcast is not let go before it.
    val pending = goAsync()
    model.scope.launch {
      try {
        withTimeoutOrNull(HOLD_MS) { pass.join() }
      } finally {
        pending.finish()
      }
    }
  }

  private companion object {
    /** Under the 10 s a receiver may hold the system's broadcast. */
    const val HOLD_MS = 8_000L
  }
}
