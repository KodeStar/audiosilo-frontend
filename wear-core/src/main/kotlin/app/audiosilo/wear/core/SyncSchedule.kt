// When the outbox is sent, Wear's twin of targets/watch/Core/BackgroundSync.swift (W4 decision 9).
// The Apple Watch hands a body built ahead to a background upload session; Wear runs a WorkManager
// worker (unique work `sync`, any network) that flushes the outbox itself, so each attempt builds a
// fresh body with its own `sent_at`, and it can run the home probe, so a home address is allowed in
// the background too. What triggers a send:
//  - in the foreground: launch (after the open span is recovered), coming to the foreground, each
//    closed span, and every 60 s while events wait (the reconnect trigger);
//  - in the background: an expedited worker when a span closes with events unsent or the app goes
//    to the background with events unsent, and a 15 minute periodic backstop while events wait
//    (the `WKApplicationRefreshBackgroundTask` twin), cancelled once nothing does.
// `NetworkCallback` only triggers a try: the send itself is the connectivity test (W3 decision).
package app.audiosilo.wear.core

object SyncSchedule {
  /** The unique work name of the sync worker (one at a time). */
  const val UNIQUE_WORK = "sync"

  /** The unique work name of the periodic backstop. */
  const val PERIODIC_WORK = "sync-periodic"

  /** In the foreground, how often a send is tried while events wait. */
  const val FOREGROUND_RETRY: Double = 60.0

  /** The backstop's period (WorkManager's minimum). */
  const val PERIODIC_MINUTES: Long = 15

  enum class Trigger {
    /** The app started (its open span already recovered into the outbox). */
    LAUNCH,

    /** The app came to the foreground. */
    FOREGROUND,

    /** A span closed (its event is in the outbox). */
    SPAN_CLOSED,

    /** The app went to the background. */
    BACKGROUND,

    /** The 60 s foreground timer while events wait. */
    TIMER,

    /** A network came up (a trigger only, never a gate). */
    NETWORK,
  }

  /** What to do for one trigger. */
  data class Plan(
    /** Flush now, in the app's process. */
    val flushNow: Boolean,
    /** Enqueue the expedited sync worker. */
    val expedite: Boolean,
    /** Keep the periodic backstop scheduled (else cancel it). */
    val backstop: Boolean,
  )

  fun plan(trigger: Trigger, unsent: Int, inForeground: Boolean): Plan {
    val waiting = unsent > 0
    if (!waiting) return Plan(flushNow = false, expedite = false, backstop = false)
    // Going to the background hands the send to the worker; anything else sends from the app when
    // it is in front, else from the worker.
    val inApp = inForeground && trigger != Trigger.BACKGROUND
    return Plan(flushNow = inApp, expedite = !inApp, backstop = true)
  }

  /** Whether the 60 s foreground timer runs: only while events wait and the app is in front. */
  fun foregroundTimer(unsent: Int, inForeground: Boolean): Boolean = unsent > 0 && inForeground

  /** What a sync worker's run ends with. */
  enum class Outcome {
    /** Nothing more to do this run (sent, or nothing it can send now; the backstop stays while events wait). */
    DONE,

    /** No answer: WorkManager's backoff tries again (the send is the connectivity test). */
    RETRY,
  }

  /**
   * After a worker's flush: `canSync` false (signed out, or a server without Sync v2) ends it;
   * events still waiting after a flush that got no answer retry with backoff; anything else is done.
   */
  fun outcome(canSync: Boolean, unsent: Int, flushFailed: Boolean): Outcome =
    if (canSync && unsent > 0 && flushFailed) Outcome.RETRY else Outcome.DONE

  /** How many flushes one worker run makes at most while a span keeps closing during it. */
  const val WORKER_ROUNDS = 3

  /** How many times in a row a run that threw is replaced at once (fe#414). */
  const val MAX_REPLACEMENTS = 3

  /**
   * An expedited run threw (its chain went with it, `ExpediteGate.failed`): whether a replacement
   * is enqueued at once, `replaced` being how many runs in a row before it were replacements. Only
   * while events wait, and a few times at most: a run that throws each time leaves them to the
   * next trigger or the backstop, not a loop.
   */
  fun replaceFailed(replaced: Int, unsent: Int): Boolean = unsent > 0 && replaced < MAX_REPLACEMENTS
}

/**
 * Whether an expedite enqueues a sync worker run (fe#285, fe#411, fe#414). The worker is unique
 * work: with KEEP, a request while a run was RUNNING was dropped, so a span closed after that run's
 * last look at the outbox waited for the 15 minute backstop. A request now goes after any run
 * already going (`APPEND_OR_REPLACE`), once per run: while a run waits to start, it sends
 * everything when it does, so asking again adds nothing.
 *
 * Each ask has an id the run carries (its input data), and only the run of the ask that waits
 * opens the gate when it starts: not the periodic backstop's run, which carries none, and not a
 * retry of a run that already started (fe#411), so neither lets a second run be appended behind
 * the one still waiting.
 *
 * A run that throws fails every run appended after it, and WorkManager records that only once the
 * run has ended: one appended in between fails too. So after a failure the next ask starts a new
 * chain (`REPLACE`, which also takes the failing run and those behind it away), never one appended
 * to the failing chain (fe#414). Thread-safe (the main thread asks, the worker starts).
 */
class ExpediteGate {
  /** How an ask's run is enqueued. */
  enum class Enqueue {
    /** After any run going now (`APPEND_OR_REPLACE`). */
    APPEND,

    /** A new chain in place of a failing one (`REPLACE`). */
    REPLACE,
  }

  /** The ask whose run is enqueued and has not started yet; null when none waits. */
  private var waiting: String? = null

  /** The chain failed with a run: the next ask starts a new one. */
  private var chainFailed = false

  /** The waiting ask's run replaces the chain (`REPLACE`). */
  private var replacing = false

  /** An expedite under the ask `id`: how to enqueue its run, or null when a run waiting sends it. */
  @Synchronized
  fun ask(id: String): Enqueue? {
    if (waiting != null) return null
    waiting = id
    replacing = chainFailed
    chainFailed = false
    return if (replacing) Enqueue.REPLACE else Enqueue.APPEND
  }

  /**
   * A run started, `id` its ask (null: the backstop's run). Only the waiting ask's run reads the
   * outbox from now on for it, so a span closed later asks for one after it.
   */
  @Synchronized
  fun started(id: String?) {
    if (id != null && id == waiting) waiting = null
  }

  /**
   * A run threw, `id` its ask. True when it was an expedited run: its chain fails with it, the
   * run waiting behind it too, so the next ask replaces the chain. The backstop's run (null) is
   * a chain of its own: the expedited one is untouched.
   */
  @Synchronized
  fun failed(id: String?): Boolean {
    if (id == null) return false
    waiting = null
    chainFailed = true
    return true
  }

  /** The ask whose run waits to start, null when none does. */
  @Synchronized
  fun waitingAsk(): String? = waiting

  /**
   * WorkManager holds no expedited run still to finish, so the run of `id`, the ask that waited
   * when the backstop's run looked, will never start: its enqueue was dropped, or a run before it
   * failed with no word to the gate (one an older build enqueued carries no ask). Only the waiting
   * ask's own run opens the gate (fe#411), so without this every expedite would wait on it. A newer
   * ask made since stays.
   */
  @Synchronized
  fun lost(id: String) {
    if (waiting == id) waiting = null
  }

  /**
   * The waiting ask's enqueue may not have been made (storage): the next expedite enqueues again. One
   * that was to replace a failed chain leaves that to the next: appended, its run would wait behind
   * the failed one for as long as a full disk kept WorkManager from recording the failure.
   */
  @Synchronized
  fun unscheduled() {
    if (waiting != null && replacing) chainFailed = true
    waiting = null
  }

  /** The runs were cancelled (signed out): nothing waits to start, and the next expedite enqueues afresh. */
  @Synchronized
  fun cancelled() {
    waiting = null
    chainFailed = false
  }
}
