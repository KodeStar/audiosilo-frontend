package app.audiosilo.wear.storage

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import app.audiosilo.wear.AppModel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The wall clock was set (fe#555): the pending sign-outs' write times move on to it at once, then
 * they get a pass. Within the boot that wrote a request, the file's write time is moved on to where
 * the corrected clock puts the write (`PendingRevokes.reanchor`, `ageMs`); without it, a clock set
 * right after that boot's last pass leaves the old write time, and the next boot ages the request
 * by it and drops it early. Declared in the manifest, so it runs with the app closed too. A time
 * zone change is not listened for: the wall clock's ms do not move with it.
 */
class ClockChangeReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_TIME_CHANGED) return
    val model = AppModel.get(context)
    val moved = model.clockSet()
    // Held while the write times move (no network, so moments), so a process started for this
    // broadcast is not let go before. The pass that follows can take its probes' time: not held.
    val pending = goAsync()
    model.scope.launch {
      try {
        withTimeoutOrNull(HOLD_MS) { moved.join() }
      } finally {
        pending.finish()
      }
    }
  }

  private companion object {
    /**
     * Well under the 10 s a receiver may hold the system's broadcast: a process started for it
     * spends some of those before `onReceive`.
     */
    const val HOLD_MS = 5_000L
  }
}
