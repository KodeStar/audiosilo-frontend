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
  /** The file JS was last told the engine is in ([published], or a move reported). */
  private var publishedFile = -1
  private val fallback: Runnable = object : Runnable {
    override fun run() {
      if (!pending) return
      // Only the move whose wait ran out: one added since may still be confirmed by the
      // controller's next discontinuity, and the samples stay held for it until then.
      send(moves.removeFirst())
      if (pending) schedule(this, FALLBACK_MS) else timedOut()
    }
  }
  val pending: Boolean get() = moves.isNotEmpty()

  fun add(move: RemoteMove) {
    if (!pending) schedule(fallback, FALLBACK_MS)
    moves.addLast(move)
  }

  /** JS was told the engine is in [file] (a progress sample or a file change). */
  fun published(file: Int) {
    publishedFile = file
  }

  /** A JS move supersedes the moves still held: they are dropped, never reported (the move
   * JS makes wins, as on iOS). Returns the file JS was last told of when a held move may have
   * left it (the service has already moved), else null: the controller's file is JS's. */
  fun supersede(): Int? {
    val file = publishedFile.takeIf { pending && it >= 0 }
    clear()
    return file
  }

  fun landed(file: Int, position: Double, book: BookRef?, load: Double?) {
    val match = moves.indexOfFirst {
      it.fileIndex == file && it.book == book && it.load == load &&
        abs(it.position - position) <= MoveLandings.NEAR_MS / 1000.0
    }
    if (match < 0) return
    repeat(match + 1) { send(moves.removeFirst()) }
    // The next move held, if any, gets a whole wait of its own.
    cancel(fallback)
    if (pending) schedule(fallback, FALLBACK_MS)
  }

  private fun send(move: RemoteMove) {
    publishedFile = move.fileIndex
    report(move)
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
