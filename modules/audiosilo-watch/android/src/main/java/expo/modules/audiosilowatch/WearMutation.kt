// Call under WearLink's mutex. Play services owns each task and can finish it after our deadline.
package expo.modules.audiosilowatch

import kotlinx.coroutines.Deferred
import kotlinx.coroutines.withTimeoutOrNull

internal class WearMutation(private val waitMs: Long, private val nanoTime: () -> Long = System::nanoTime) {
  private var pending: Deferred<*>? = null

  /** Past this (issue time plus two waits) a task that never answered is dropped. */
  private var deadlineNs = 0L

  // A difference, never a comparison of two readings: `nanoTime` has an arbitrary origin.
  private fun beforeDeadline() = nanoTime() - deadlineNs < 0

  suspend fun settled() {
    val previous = pending ?: return
    // Allow a late completion one more wait. An outer snapshot timeout can cancel this
    // wait too, so measure from issue time, never from the start of the latest caller.
    if (beforeDeadline() && !previous.isCompleted) {
      val remainingMs = (deadlineNs - nanoTime() + 999_999) / 1_000_000
      val settled = withTimeoutOrNull(minOf(waitMs, remainingMs)) { previous.join() }
      if (settled == null && beforeDeadline()) throw NoAnswerException()
    }
    pending = null
  }

  suspend fun run(start: () -> Deferred<*>) {
    settled()
    val task = start()
    deadlineNs = nanoTime() + 2 * waitMs * 1_000_000
    pending = task
    withTimeoutOrNull(waitMs) {
      task.await()
      true
    } ?: throw NoAnswerException()
    pending = null
  }
}
