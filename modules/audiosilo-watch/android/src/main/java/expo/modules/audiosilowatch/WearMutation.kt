// Call under WearLink's mutex. Play services owns each task and can finish it after our deadline.
package expo.modules.audiosilowatch

import kotlinx.coroutines.Deferred
import kotlinx.coroutines.withTimeoutOrNull

internal class WearMutation(private val waitMs: Long, private val nanoTime: () -> Long = System::nanoTime) {
  private var pending: Deferred<*>? = null

  private var started = 0L

  suspend fun settled() {
    val previous = pending ?: return
    // Allow a late completion one more wait. An outer snapshot timeout can cancel this
    // wait too, so measure from issue time, never from the start of the latest caller.
    val remaining = 2 * waitMs - (nanoTime() - started) / 1_000_000
    if (remaining > 0 && !previous.isCompleted) {
      val settled = withTimeoutOrNull(minOf(waitMs, remaining)) { previous.join() }
      if (settled == null && (nanoTime() - started) / 1_000_000 < 2 * waitMs) throw NoAnswerException()
    }
    pending = null
  }

  suspend fun run(start: () -> Deferred<*>) {
    settled()
    val task = start()
    started = nanoTime()
    pending = task
    withTimeoutOrNull(waitMs) {
      task.await()
      true
    } ?: throw NoAnswerException()
    pending = null
  }
}
