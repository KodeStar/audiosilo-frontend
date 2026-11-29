// Call under WearLink's mutex. Play services owns each task and can finish it after our deadline.
package expo.modules.audiosilowatch

import kotlinx.coroutines.Deferred
import kotlinx.coroutines.withTimeoutOrNull

internal class WearMutation(private val waitMs: Long) {
  private var pending: Deferred<*>? = null

  suspend fun settled() {
    val previous = pending ?: return
    withTimeoutOrNull(waitMs) { previous.join() } ?: throw NoAnswerException()
    pending = null
  }

  suspend fun run(start: () -> Deferred<*>) {
    settled()
    val task = start()
    pending = task
    withTimeoutOrNull(waitMs) {
      task.await()
      true
    } ?: throw NoAnswerException()
    pending = null
  }
}
