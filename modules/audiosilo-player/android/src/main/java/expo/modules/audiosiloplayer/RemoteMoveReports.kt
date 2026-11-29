package expo.modules.audiosiloplayer

import kotlin.math.abs

/** The service has already moved. Hold controller samples until its seek discontinuity
 * catches up, then tell JS the cause before exposing the destination. A controller may
 * coalesce several seeks or omit a discontinuity for a seek to its current place, so each
 * held move waits at most [FALLBACK_MS] once it heads the queue. */
internal class RemoteMoveReports(
  private val report: (RemoteMove) -> Unit,
  private val schedule: (Runnable, Long) -> Unit,
  private val cancel: (Runnable) -> Unit,
  /** After the fallback reported moves no discontinuity confirmed: the samples held back
   * meanwhile (a file change, a paused place) are sent now, as none may follow. */
  private val timedOut: () -> Unit = {},
) {
  private val moves = ArrayDeque<RemoteMove>()
  private val fallback: Runnable = object : Runnable {
    override fun run() {
      if (!pending) return
      // Only the move whose wait ran out: one added since may still be confirmed by the
      // controller's next discontinuity, and the samples stay held for it until then.
      report(moves.removeFirst())
      if (pending) schedule(this, FALLBACK_MS) else timedOut()
    }
  }
  val pending: Boolean get() = moves.isNotEmpty()

  fun add(move: RemoteMove) {
    if (!pending) schedule(fallback, FALLBACK_MS)
    moves.addLast(move)
  }

  fun landed(file: Int, position: Double, book: BookRef?, load: Double?) {
    val match = moves.indexOfFirst {
      it.fileIndex == file && it.book == book && it.load == load &&
        abs(it.position - position) <= MoveLandings.NEAR_MS / 1000.0
    }
    if (match < 0) return
    repeat(match + 1) { report(moves.removeFirst()) }
    // The next move held, if any, gets a whole wait of its own.
    cancel(fallback)
    if (pending) schedule(fallback, FALLBACK_MS)
  }

  fun flush() {
    while (pending) report(moves.removeFirst())
    cancel(fallback)
  }

  fun clear() {
    moves.clear()
    cancel(fallback)
  }

  companion object {
    /** Reported anyway after this if the controller sends no matching discontinuity (the
     * service already moved; never lose the event). Inside the JS hold (`LANDING_HOLD_MS`). */
    const val FALLBACK_MS = 300L
  }
}
