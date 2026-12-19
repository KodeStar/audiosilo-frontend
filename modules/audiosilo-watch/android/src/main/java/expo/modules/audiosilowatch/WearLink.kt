// The phone's ONE user of the Wear Data Layer (nothing else in the app may put or delete under
// `/audiosilo/v1/`): `pair`, `book` and `remove` out as DataItems, the watch's `watch-state` and
// `taken` receipts in. The other end is wear/.../phone/PhoneLink.kt; the rules are WearRules.kt
// (pure, tested), the messages are built in src/watch/watch-model.ts. The Data Layer carries only
// these: the watch talks to the server itself, so there is no sync relay here.
//
// Two ways in, as on the watch: WearLinkService (Play services starts the app for a
// receipt even when it is not running) and, while the app runs, the DataClient and
// CapabilityClient listeners registered at module creation. Both hand their events to `onEvents`.
// Receipts, prunes and sends run one at a time under `lock`, so a send never races the delete of
// the item it replaces.
package expo.modules.audiosilowatch

import android.app.AlarmManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.util.Log
import androidx.concurrent.futures.await
import androidx.wear.remote.interactions.RemoteActivityHelper
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.PutDataRequest
import com.google.android.gms.wearable.Wearable
import expo.modules.kotlin.exception.CodedException
import java.util.concurrent.CopyOnWriteArraySet
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.asDeferred
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull

// The codes are spelled out: one inferred from the class name would not survive R8's renaming.

/** No watch with the app (or no Data Layer at all): nothing was sent. JS gets `ERR_NO_WATCH`. */
class NoWatchException : CodedException("ERR_NO_WATCH", "No paired watch with the app installed", null)

/** Not a `v: 1` `pair`, `book` or `remove` with a `sent_at`: nothing was sent. `ERR_BAD_MESSAGE`. */
class BadMessageException : CodedException("ERR_BAD_MESSAGE", "The message is not one the watch takes", null)

/**
 * The Data Layer did not answer in time, so nothing is known of the watch: not the same as "no
 * watch". JS gets `ERR_NO_ANSWER` and keeps its last answer.
 */
class NoAnswerException : CodedException("ERR_NO_ANSWER", "The Data Layer did not answer", null)

/** A `pair` for an account forgotten since it was built (`cancelPair`): nothing was sent. `ERR_PAIR_CANCELLED`. */
class PairCancelledException : CodedException("ERR_PAIR_CANCELLED", "This watch sign-in was cancelled", null)

object WearLink {
  private const val TAG = "AudiosiloWearLink"
  private const val PREFS = "audiosilo.watch"
  private const val STATE_SEEN = "stateSeenAt."
  private const val STATE_PRINT = "statePrint."

  /** How long a question waits for the Data Layer before giving up, never hanging. */
  private const val WAIT_MS = 5_000L

  /**
   * How long receipts or the sweep at start may hold `lock`: a Data Layer call that never answers
   * must not keep every send waiting behind it. What was not settled waits for the next start.
   */
  private const val HOLD_LIMIT_MS = 30_000L

  /** One change, copied out of the event buffer before Play services releases it. */
  class Event(val deleted: Boolean, val node: String, val path: String, val bytes: ByteArray?)

  /** One Data Layer item and the node that put it. */
  private class Read(val node: String, val item: Item)

  /** A watch's receipt: the node that put it, where, and what it says. */
  private class Taken(val node: String, val path: String, val receipt: Receipt)

  /** Any node's items at `path`. */
  private fun anyNode(path: String): Uri = Uri.parse("wear://*$path")

  /** The item node `node` put at `path` (the phone's own, to read or delete). */
  private fun nodeItem(node: String, path: String): Uri = Uri.parse("wear://$node$path")

  /** `block`'s answer, or null (and a log line) for anything it throws but a cancellation. */
  private inline fun <T> quietly(what: String, block: () -> T): T? =
    try {
      block()
    } catch (x: CancellationException) {
      throw x
    } catch (x: Exception) {
      Log.w(TAG, "$what failed", x)
      null
    }

  val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val lock = Mutex()
  // Cancelling await does not cancel a Play services mutation. Before reading the items for
  // another send or receipt, wait for that mutation so a late delete cannot erase a newer send.
  private val mutations = WearMutation(WAIT_MS)
  private val observers = CopyOnWriteArraySet<() -> Unit>()

  @Volatile private var localNode: String? = null

  private var started = false
  private lateinit var app: Context

  /**
   * The pair prune's alarm and its boot receiver (`PruneAlarm` keeps them in step). Made at the
   * first use, from whichever way in that is: the module's start, a send, the alarm or a boot.
   */
  @Volatile private var alarm: PruneAlarm? = null

  private fun pruneAlarm(context: Context): PruneAlarm =
    alarm ?: synchronized(this) { alarm ?: PruneAlarm(PruneDevice(context.applicationContext)).also { alarm = it } }

  private class PruneDevice(private val app: Context) : PruneAlarm.Device {
    override fun alarm(at: Long?, attempt: Int): Boolean =
      quietly("prune alarm") {
        val alarms = app.getSystemService(AlarmManager::class.java) ?: return@quietly false
        val due = PairPruneReceiver.pending(app, attempt)
        // Inexact, and allowed while the phone dozes: a minute late is fine, never kept for hours.
        if (at == null) alarms.cancel(due) else alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, due)
        true
      } ?: false

    /** A boot drops the alarm. Enable the receiver while there is an outstanding deadline. */
    override fun bootReceiver(on: Boolean) {
      quietly("boot receiver") {
        app.packageManager.setComponentEnabledSetting(
          ComponentName(app, PairPruneBootReceiver::class.java),
          if (on) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DEFAULT,
          PackageManager.DONT_KILL_APP,
        )
      }
    }
  }

  private val dataListener =
    DataClient.OnDataChangedListener { buffer ->
      val events = freeze(buffer)
      if (events.isNotEmpty()) scope.launch { onEvents(app, events) }
    }

  private val capabilityListener = CapabilityClient.OnCapabilityChangedListener { notifyChanged() }

  /** Play services is on this phone (the Data Layer may still be missing: `snapshot` says so). */
  fun supported(context: Context): Boolean =
    try {
      GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS
    } catch (e: Exception) {
      false
    }

  /** At module creation: listen while the app runs, and settle what came while it did not. */
  fun start(context: Context) {
    synchronized(this) {
      if (started) return
      started = true
      app = context.applicationContext
    }
    try {
      Wearable.getDataClient(app).addListener(dataListener, anyNode(WearPaths.ROOT), DataClient.FILTER_PREFIX)
      Wearable.getCapabilityClient(app).addListener(capabilityListener, WearPaths.WEAR_CAPABILITY)
    } catch (e: Exception) {
      Log.w(TAG, "no Data Layer listener", e)
    }
    scope.launch { sweep(app) }
  }

  /** Told when anything the snapshot says may have changed. Returns the way to stop. */
  fun observe(observer: () -> Unit): () -> Unit {
    observers.add(observer)
    return { observers.remove(observer) }
  }

  private fun notifyChanged() = observers.forEach { it() }

  fun freeze(buffer: DataEventBuffer): List<Event> =
    buffer.mapNotNull { e ->
      val uri = e.dataItem.uri
      val path = uri.path ?: return@mapNotNull null
      val deleted = e.type == DataEvent.TYPE_DELETED
      Event(deleted, uri.host ?: "", path, if (deleted) null else e.dataItem.data)
    }

  /** Changes from either way in: note who put a `watch-state`, act on receipts, then tell JS. */
  suspend fun onEvents(context: Context, events: List<Event>) {
    val changed = events.filter { !it.deleted }
    val states =
      changed
        .filter { it.path == WearPaths.WATCH_STATE && it.node.isNotEmpty() }
        .mapNotNull { e -> Json.decodeObject(e.bytes)?.let { e.node to it } }
        .toMap()
    if (states.isNotEmpty()) noteStates(context, states, put = true)
    val taken =
      changed
        .filter { WearPaths.isTaken(it.path, it.node) }
        .mapNotNull { e -> WearRules.receipt(Json.decodeObject(e.bytes))?.let { Taken(e.node, e.path, it) } }
    if (taken.isNotEmpty()) {
      quietly("receipts") {
        withTimeoutOrNull(HOLD_LIMIT_MS) {
          lock.withLock {
            val me = me(context) ?: return@withLock
            armPrune(context, settle(context, me, taken, ownItems(context, me, System.currentTimeMillis())))
          }
        }
      }
    }
    notifyChanged()
  }

  /**
   * At start, at the prune's alarm and at a cancelled pair: drop the pairs to drop (`ownItems`), and
   * act on every receipt waiting (one put while no process ran and the service was not started, or
   * one the last process died on). True when it got through (or there is no Data Layer to settle with, `noApiIsDone`);
   * false when the Data Layer failed or did not answer, so the alarm's sweep is tried again
   * (`armRetry`).
   */
  private suspend fun sweep(context: Context, noApiIsDone: Boolean = true): Boolean {
    val done =
      quietly("sweep") {
        withTimeoutOrNull(HOLD_LIMIT_MS) {
          // A phone with no Wear OS app has nothing to settle (and no local node to ask for).
          if (!available(context)) return@withTimeoutOrNull noApiIsDone
          lock.withLock {
            val me = me(context) ?: return@withLock false
            val now = System.currentTimeMillis()
            val own = ownItems(context, me, now)
            val taken =
              read(context, anyNode(WearPaths.FROM), prefix = true).mapNotNull { r ->
                WearRules.receipt(r.item.payload)?.let { Taken(r.node, r.item.path, it) }
              }
            val left = settle(context, me, taken, own)
            val states = read(context, anyNode(WearPaths.WATCH_STATE), prefix = false).map { it.node }.toSet()
            pruneBooks(context, me, left, states, capabilities(context), now)
            true
          }
        }
      } ?: false
    notifyChanged()
    return done
  }

  /** Delete the phone's items these receipts name, where it still holds those very sends. Under `lock`. */
  private suspend fun settle(context: Context, me: String, taken: List<Taken>, own: List<Item>): List<Item> {
    val held = own.associateBy { it.path }
    val gone = taken.mapNotNull { WearRules.deletable(it.path, it.node, it.receipt, held[it.receipt.path]) }
    if (gone.isEmpty()) return own
    drop(context, me, gone)
    return own.filter { it.path !in gone }
  }

  /** A preference file that holds only times (epoch ms) by key. */
  private fun times(prefs: SharedPreferences): Map<String, Long> =
    prefs.all.mapNotNull { (key, time) -> (time as? Long)?.let { key to it } }.toMap()

  private fun keepTimes(prefs: SharedPreferences, times: Map<String, Long>) {
    val edit = prefs.edit().clear()
    for ((key, time) in times) edit.putLong(key, time)
    edit.apply()
  }

  private fun absencePrefs(context: Context) = context.getSharedPreferences("audiosilo.watch.absent", Context.MODE_PRIVATE)

  private fun absentSince(context: Context): Map<String, Long> = times(absencePrefs(context))

  /** Recompute with the same lock used for puts and deletes. The boot receiver re-arms this alarm. */
  private fun armPrune(context: Context, own: List<Item>, absent: Map<String, Long> = absentSince(context)) =
    pruneAlarm(context).arm(WearRules.nextPrune(own, absent))

  /**
   * The alarm went off (PairPruneReceiver) or the phone booted: sweep, which sets the next
   * alarm. False when the sweep did not get through (the caller sets the retry).
   */
  suspend fun pruneDue(context: Context): Boolean {
    // Set again whatever is found: an alarm a moment early must not leave the pair to the next
    // start. With no pending deadline, the sweep's own `armPrune` turns the boot receiver off under `lock`.
    pruneAlarm(context).due()
    // A prune is due only after an item was sent, or a cancelled pair the Data Layer did not answer
    // for, so the Wearable API answered here then: one that does not answer now is
    // Play services not ready (just after a boot, an update), tried again.
    return sweep(context, noApiIsDone = false)
  }

  /**
   * Try a sweep that did not get through again later (fe#285), its `attempt`th retry
   * (`PruneAlarm.retry`); with those spent, the next start's sweep. Not under `lock`: the sweep it
   * follows may have timed out waiting for it.
   */
  fun armRetry(context: Context, attempt: Int) = pruneAlarm(context).retry(System.currentTimeMillis(), attempt)

  private fun cancelPrefs(context: Context) = context.getSharedPreferences("audiosilo.watch.cancelled", Context.MODE_PRIVATE)

  /** The accounts whose pairs were cancelled within a token's life, and when. */
  private fun pairCancels(context: Context, now: Long): Map<String, Long> =
    WearRules.liveCancels(times(cancelPrefs(context)), now)

  /** Two connections removed at once each keep theirs. */
  @Synchronized
  private fun noteCancel(context: Context, account: String) {
    val now = System.currentTimeMillis()
    keepTimes(cancelPrefs(context), pairCancels(context, now) + (account to now))
  }

  /**
   * Whether `pair`, about to go, was cancelled since it was built. If not, its account is in use again
   * and an earlier cancellation ends, carried out by the read before this: kept, it would take this
   * pair as well (`WearRules.stalePairs`).
   */
  @Synchronized
  private fun cancelledMeanwhile(context: Context, pair: Map<String, Any?>): Boolean {
    val now = System.currentTimeMillis()
    if (WearRules.cancelled(pair, pairCancels(context, now), now)) return true
    WearRules.pairAccount(pair)?.let { cancelPrefs(context).edit().remove(it).apply() }
    return false
  }

  /**
   * Forget `account` (`<server_id>.<user_id>`: its connection was removed, or its password changed):
   * delete the pair held for it on any watch, so a watch back in reach does not sign in to it. One
   * the watch has taken already is past recall: its item is gone, or goes here as its receipt would
   * have it, and its token ends by itself (`PAIR_LIFE_MS`). With no answer from the Data Layer the
   * cancellation stays, kept across launches, and whatever reads the items next carries it out
   * (`ownItems`), or the sweep tried again in a minute; this never fails and never waits for longer than
   * `WAIT_MS`. A `send` of that very pair still waiting its turn is refused.
   */
  suspend fun cancelPair(context: Context, account: String) {
    noteCancel(context, account)
    // With an alarm set an item was sent, so a Wearable API that does not answer is tried again, as in
    // `pruneDue`. With none it is likely a phone with no Wear OS app, which is left asleep.
    val sent = alarmSet(context)
    // Before the sweep, which sets the alarm right once it gets through: the app may be closed
    // while the Data Layer is slow to answer, with nothing left here to set it.
    if (sent) armRetry(context, 1)
    val done = withTimeoutOrNull(WAIT_MS) { sweep(context, noApiIsDone = !sent) }
    if (done != true) armRetry(context, 1)
  }

  /** Whether the prune alarm is set: the boot receiver is on with it, and a new process can read that. */
  private fun alarmSet(context: Context): Boolean =
    quietly("boot receiver") {
      context.packageManager.getComponentEnabledSetting(ComponentName(context, PairPruneBootReceiver::class.java)) ==
        PackageManager.COMPONENT_ENABLED_STATE_ENABLED
    } ?: false

  /**
   * What `getSnapshot` answers. "No watch" only where that is known (no Wearable API on this phone).
   * With no Data Layer answer within `WAIT_MS`, or a failed one, it throws (NoAnswerException, or the
   * error): nothing is known, and JS keeps its last answer rather than taking a slow moment for a
   * watch that has gone.
   */
  suspend fun snapshot(context: Context): Map<String, Any?> {
    val view = withTimeoutOrNull(WAIT_MS) { lock.withLock { view(context, System.currentTimeMillis()) } }
    return WearRules.snapshot(view ?: throw NoAnswerException())
  }

  /** `snapshot` for the `watchState` event: null (and a log line) when there is nothing to tell. */
  suspend fun snapshotOrNull(context: Context): Map<String, Any?>? = quietly("snapshot") { snapshot(context) }

  /**
   * Put a message for the target watch. A `pair` takes the place of any other pair held (one watch
   * at a time, and its token is the one that counts). Answers once the Data Layer holds the item:
   * the watch takes it when it is in reach, with the app closed, a `pair` ahead of the books.
   */
  suspend fun send(context: Context, message: Map<String, Any?>) {
    val slot = WearRules.slot(message) ?: throw BadMessageException()
    val encoded = try {
      Json.encode(message).toByteArray(Charsets.UTF_8)
    } catch (_: IllegalArgumentException) {
      throw BadMessageException()
    }
    withTimeoutOrNull(HOLD_LIMIT_MS) {
      lock.withLock {
        val now = System.currentTimeMillis()
        val view = withTimeoutOrNull(WAIT_MS) { view(context, now) } ?: throw NoAnswerException()
        val target = WearRules.target(view) ?: throw NoWatchException()
        val me = me(context) ?: throw NoWatchException()
        if (slot == WearPaths.PAIR) {
          drop(context, me, WearRules.stalePairs(view.own, now, sendingTo = target))
          // Asked here, not on the way in: the view above can take seconds.
          if (cancelledMeanwhile(context, message)) {
            // The pair it was to take the place of goes too, whoever it is for: JS takes every other
            // pair as gone by now (`mintAndSendPair` in src/watch/send.ts), as the iPhone cancels them.
            drop(context, me, view.own.map { it.path }.filter { it == WearPaths.pair(target) })
            throw PairCancelledException()
          }
        }
        val path = WearPaths.to(target) + slot
        val put = PutDataRequest.create(path).setData(encoded).setUrgent()
        // A timed-out put may still land. Cover the pending and previous item until its task settles.
        armPrune(context, view.own + Item(path, message))
        mutations.run { Wearable.getDataClient(context).putDataItem(put).asDeferred() }
      }
    } ?: throw NoAnswerException()
    notifyChanged()
  }

  /** Open AudioSilo's Play listing on every connected watch (the same package as the phone's). */
  suspend fun openInstallOnWatch(context: Context) {
    val intent =
      Intent(Intent.ACTION_VIEW)
        .addCategory(Intent.CATEGORY_BROWSABLE)
        .setData(Uri.parse("market://details?id=${context.packageName}"))
    // Null node: every connected watch (from a phone).
    RemoteActivityHelper(context.applicationContext, Dispatchers.IO.asExecutor()).startRemoteActivity(intent, null).await()
  }

  /** Everything the snapshot is made of (`ownItems` at `now`). Under `lock`. */
  private suspend fun view(context: Context, now: Long): LinkView {
    if (!available(context)) return LinkView.NONE
    val me = me(context) ?: throw NoAnswerException()
    // Four questions that do not wait on each other: asked together, the answer takes the slowest.
    return coroutineScope {
      val connected = async { Wearable.getNodeClient(context).connectedNodes.await().map { WatchNode(it.id, it.isNearby) } }
      val capable = async { capabilities(context) }
      val states = async {
        read(context, anyNode(WearPaths.WATCH_STATE), prefix = false)
          .filter { it.node != me }
          .mapNotNull { r -> r.item.payload?.let { r.node to it } }
          .toMap()
      }
      val own = async { ownItems(context, me, now) }
      val installed = capable.await()
      val reported = states.await()
      noteStates(context, reported, put = false)
      val (gone, kept) = pruneBooks(context, me, own.await(), reported.keys, installed, now)
      LinkView(true, connected.await(), installed, reported - gone, stateSeen(context), kept)
    }
  }

  /** The Wearable API answers here. No Wear OS app on the phone, or Play services too old: no watch to talk to. */
  private suspend fun available(context: Context): Boolean =
    try {
      GoogleApiAvailability.getInstance().checkApiAvailability(Wearable.getDataClient(context)).await()
      true
    } catch (x: CancellationException) {
      throw x
    } catch (x: Exception) {
      false
    }

  private suspend fun capabilities(context: Context): Set<String> =
    Wearable.getCapabilityClient(context).getCapability(WearPaths.WEAR_CAPABILITY, CapabilityClient.FILTER_ALL)
      .await().nodes.map { it.id }.toSet()

  /** Under the link lock, and only after a successful capability lookup. */
  private suspend fun pruneBooks(
    context: Context, me: String, own: List<Item>, states: Set<String>, capable: Set<String>, now: Long,
  ): Pair<Set<String>, List<Item>> {
    val previous = absentSince(context)
    val known = states + own.mapNotNull { WearPaths.addressee(it.path) }
    val next = WearRules.absences(known, capable, previous, now)
    if (next != previous) keepTimes(absencePrefs(context), next)
    val gone = WearRules.gone(next, now)
    val stale = WearRules.staleItems(own, capable, gone, now).toSet()
    drop(context, me, stale)
    val left = own.filter { it.path !in stale }
    armPrune(context, left, next)
    return gone to left
  }

  /**
   * The phone's own items, the only way to read them: the pairs past their time at `now`, or of an
   * account cancelled since, are deleted first and left out. Under `lock`.
   */
  private suspend fun ownItems(context: Context, me: String, now: Long): List<Item> {
    mutations.settled()
    val own = read(context, nodeItem(me, WearPaths.TO), prefix = true).map { it.item }
    val stale = WearRules.stalePairs(own, now, cancels = pairCancels(context, now))
    drop(context, me, stale)
    return own.filter { it.path !in stale }
  }

  private suspend fun read(context: Context, uri: Uri, prefix: Boolean): List<Read> {
    val buffer =
      Wearable.getDataClient(context)
        .getDataItems(uri, if (prefix) DataClient.FILTER_PREFIX else DataClient.FILTER_LITERAL)
        .await()
    try {
      return buffer.mapNotNull { d ->
        val path = d.uri.path ?: return@mapNotNull null
        Read(d.uri.host ?: "", Item(path, Json.decodeObject(d.data)))
      }
    } finally {
      buffer.release()
    }
  }

  private suspend fun drop(context: Context, me: String, paths: Collection<String>) {
    val data = Wearable.getDataClient(context)
    for (path in paths) {
      mutations.run { data.deleteDataItems(nodeItem(me, path), DataClient.FILTER_LITERAL).asDeferred() }
    }
  }

  private suspend fun me(context: Context): String? {
    localNode?.let { return it }
    return quietly("local node") { Wearable.getNodeClient(context).localNode.await().id.also { localNode = it } }
  }

  // Which watch spoke last, kept across launches for the target choice (WearRules.target).

  /**
   * Note the watches whose `watch-state` is new: every one in `states` when they came as changes
   * (`put`), else those `WearRules.freshStates` finds changed since they were last noted.
   */
  private fun noteStates(context: Context, states: Map<String, Map<String, Any?>>, put: Boolean) {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val prints = states.mapValues { WearRules.fingerprint(it.value) }
    val kept =
      prefs.all
        .filterKeys { it.startsWith(STATE_PRINT) }
        .mapNotNull { (k, v) -> (v as? Int)?.let { k.removePrefix(STATE_PRINT) to it } }
        .toMap()
    val fresh = if (put) prints.keys else WearRules.freshStates(prints, kept, stateSeen(context).keys)
    if (fresh.isEmpty() && prints.all { (node, print) -> kept[node] == print }) return
    val now = System.currentTimeMillis()
    val edit = prefs.edit()
    for ((node, print) in prints) edit.putInt(STATE_PRINT + node, print)
    for (node in fresh) edit.putLong(STATE_SEEN + node, now)
    edit.apply()
  }

  private fun stateSeen(context: Context): Map<String, Long> =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).all
      .filterKeys { it.startsWith(STATE_SEEN) }
      .mapNotNull { (k, v) -> (v as? Long)?.let { k.removePrefix(STATE_SEEN) to it } }
      .toMap()
}
