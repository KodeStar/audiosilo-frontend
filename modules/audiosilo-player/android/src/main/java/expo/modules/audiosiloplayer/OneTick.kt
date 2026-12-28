package expo.modules.audiosiloplayer

/**
 * The one tick JS asks for ([askIn]) to run its limits with the screen off (fe#723): Android stops
 * JS timers then, and an engine whose book has ended sends no event either. The phone is kept awake
 * until it, for the seconds a start may wait, never for longer ([MAX_AWAKE_MS]). Main thread only;
 * pure (unit-tested on the JVM).
 */
class OneTick(
  private val schedule: (Runnable, Long) -> Unit,
  private val cancel: (Runnable) -> Unit,
  private val keepAwake: (Long) -> Unit,
  private val tick: () -> Unit,
) {
  /** The phone is not let go here: JS acts on the tick first ([GRACE_MS]). */
  private val run = Runnable(tick)

  /** One tick in [ms], in place of the one asked for before; 0 or less asks for none. */
  fun askIn(ms: Long) {
    cancel(run)
    if (ms <= 0) {
      keepAwake(0)
      return
    }
    keepAwake(if (ms <= MAX_AWAKE_MS) ms + GRACE_MS else 0)
    schedule(run, ms)
  }

  companion object {
    /** Longer than any limit a start waits on. */
    const val MAX_AWAKE_MS = 60_000L

    /** For JS to act on the tick. */
    const val GRACE_MS = 2_000L
  }
}
