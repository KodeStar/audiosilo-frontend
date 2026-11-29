package expo.modules.audiosiloplayer

import kotlin.math.abs

/** The service has already moved. Hold controller samples until its seek discontinuity
 * catches up, then tell JS the cause before exposing the destination. A controller may
 * coalesce several seeks or omit a discontinuity for a seek to its current place. */
internal class RemoteMoveReports(
  private val report: (RemoteMove) -> Unit,
  private val schedule: (Runnable, Long) -> Unit,
  private val cancel: (Runnable) -> Unit,
  /** After the fallback reported moves no discontinuity confirmed: the samples held back
   * meanwhile (a file change, a paused place) are sent now, as none may follow. */
  private val timedOut: () -> Unit = {},
) {
  private val moves = ArrayDeque<RemoteMove>()
  private val fallback = Runnable {
    if (!pending) return@Runnable
    flush()
    timedOut()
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
    repeat(match + 1) { report(moves.removeFirst()) }
    if (!pending) cancel(fallback)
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
