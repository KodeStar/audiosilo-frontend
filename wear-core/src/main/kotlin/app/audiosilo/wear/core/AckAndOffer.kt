// The acknowledged version per book (`base_version`) and the offer of another device's place, a
// port of targets/watch/Core/AckAndOffer.swift (itself `progress-sync.ts` (`ackVersion`,
// `answerOffer`), `listening-outbox.ts` (`keptMine`) and `place-reconcile.ts` (`offerOf`,
// `OFFER_REPEAT_MS`)). CROSS-REPO section 25: every span carries `base_version`, the version this
// device acknowledged when it closed (0 on a cold start), so an old offline span never moves a
// further place back.
package app.audiosilo.wear.core

import java.io.File
import java.time.Instant
import kotlin.math.abs
import kotlin.math.max
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

/** What the watch keeps per book: the acknowledged version and the offers settled. */
@Serializable
data class BookAck(
  val ackVersion: Int? = null,
  /** `device_id|updated_at` keys of the offers answered (the newest `MAX_ANSWERED`). */
  val answered: List<String> = emptyList(),
  /**
   * Keys of the offers closed with neither answer (the newest `MAX_ANSWERED`; empty in a file from
   * before they were kept apart, whose closed offers are in `answered`). A held listen's new play or
   * move offers such a place again (`OfferThrottle.offer`), an answered one never.
   */
  val ignored: List<String> = emptyList(),
)

/**
 * The acknowledged versions, kept in a file (`acks.json`). Thread-safe. Given the listening's
 * `DurableWriter` (Wear, fe#285), the file is written there, in the order asked with the outbox
 * and the places. An offer's Jump is acknowledged in memory between the span its move ends and the
 * move's own (`SpanRecorder.move`'s `acknowledge`: only the move's events go on the row's version)
 * and written after the move (`answerOffer(save = false)`, then `save`): the acknowledgement on the
 * disk without the move would resume at the old place on the other device's version after a kill,
 * sending that place back.
 */
class AckStore(file: File?, writer: DurableWriter? = null) {
  private val file = file?.let { JsonFile(it, SERIALIZER, writer = writer) }
  private val books = RestoredDocument(this.file, emptyMap<String, BookAck>())

  val loaded: Boolean @Synchronized get() = books.loaded

  @Synchronized fun ackVersion(ref: BookRef): Int? = books.value[ref.key]?.ackVersion

  @Synchronized fun answered(ref: BookRef): List<String> = books.value[ref.key]?.answered ?: emptyList()

  @Synchronized fun ignored(ref: BookRef): List<String> = books.value[ref.key]?.ignored ?: emptyList()

  /** Acknowledge `version` of a book's row; never lowers a known acknowledgement. */
  @Synchronized
  fun ack(ref: BookRef, version: Int) {
    update(ref) { it.copy(ackVersion = max(it.ackVersion ?: version, version)) }
  }

  /**
   * An offer answered (Jump or Stay): the row's version acknowledged (never lowered) and the
   * offer's key noted, the newest `MAX_ANSWERED` kept. `save` false keeps it in memory only until
   * `save` (a Jump, whose move is written first).
   */
  @Synchronized
  fun answerOffer(ref: BookRef, row: ProgressRow, key: String, save: Boolean = true) {
    update(ref, save) { b ->
      b.copy(
        ackVersion = max(b.ackVersion ?: row.version, row.version),
        answered = (b.answered.filter { it != key } + key).takeLast(MAX_ANSWERED),
      )
    }
  }

  /** Write what `answerOffer(save = false)` kept in memory. */
  @Synchronized
  fun save() {
    books.save()
  }

  /**
   * An offer closed with neither Jump nor Stay: its key is noted so it is not offered again (unless a
   * held listen's new play or move asks, `OfferThrottle.offer`), and nothing is acknowledged, so this
   * watch's next spans still never move the other device's place back (the phone's `ignoreOffer`,
   * fe#208).
   */
  @Synchronized
  fun ignoreOffer(ref: BookRef, key: String) {
    update(ref) { b ->
      if (key in b.answered || key in b.ignored) b else b.copy(ignored = (b.ignored + key).takeLast(MAX_ANSWERED))
    }
  }

  /**
   * Resuming from a server row (pull before play): a version above 0 is acknowledged, so the first
   * span goes on what this device saw. Auto-moving to another device's place is the same.
   */
  fun ackResume(row: ProgressRow) {
    if (row.version > 0) ack(row.ref, row.version)
  }

  /** Forget every book (signing out). */
  @Synchronized
  fun clear() {
    books.clear()
  }

  private fun update(ref: BookRef, save: Boolean = true, change: (BookAck) -> BookAck) {
    books.update(save) { kept -> kept + (ref.key to change(kept[ref.key] ?: BookAck())) }
  }

  companion object {
    const val MAX_ANSWERED = 20
    private val SERIALIZER = MapSerializer(String.serializer(), BookAck.serializer())
  }
}

object AckRules {
  /**
   * Whether the server kept this device's event for the row's book in this answer (applied, or
   * diverged with the event kept): the rule for acknowledging the row's version.
   */
  fun keptMine(
    row: ProgressRow,
    deviceId: String,
    sent: List<ListeningEvent>,
    results: Map<String, SyncResult>,
  ): Boolean {
    if (row.deviceId != deviceId) return false
    return sent.any { e ->
      val r = results[e.id]
      e.ref == row.ref && r != null && (r.status == "applied" || (r.status == "diverged" && r.kept == "event"))
    }
  }

  /**
   * The books whose stored place this answer kept over a listen from here (the phone's
   * `heldListens`): `diverged` with `kept: stored` (another device's Stay holding it, CROSS-REPO
   * section 25 "Stay wins"), or a resume or continue behind a row it had not seen (`not_applied`,
   * `resume_behind`). A held `stay` takes precedence over another held span of the book in the
   * request. `sent` as it went: a `stay` sent as a `jump` (the flag gone) is a listen.
   */
  fun heldListens(sent: List<ListeningEvent>, results: Map<String, SyncResult>): Map<BookRef, HeldListen> {
    val held = LinkedHashMap<BookRef, HeldListen>()
    for (e in sent) {
      if (e !is SpanEvent) continue
      val r = results[e.id] ?: continue
      val kept = (r.status == "diverged" && r.kept == "stored") || (r.status == "not_applied" && r.reason == "resume_behind")
      if (!kept) continue
      if (held[e.ref] != HeldListen.STAY) held[e.ref] = if (e.start == ListeningStart.STAY) HeldListen.STAY else HeldListen.LISTEN
    }
    return held
  }
}

/** What an answer held of this device's listens for a book (`AckRules.heldListens`). */
enum class HeldListen {
  /** A span the stored row was kept over: a new play or move offers that row again. */
  LISTEN,

  /** A Stay another device's Stay held: its kept place is offered again at once. */
  STAY,
}

/**
 * The listener's own plays and moves so far (the engine counts them; the phone's `localPlayAskedAt`
 * and `localMoveCount`): a held listen's place is offered again after a new one.
 */
data class LocalMoves(val plays: Int = 0, val moves: Int = 0) {
  /**
   * With the play about to be asked counted: an offer made just before it (the pull before play) is
   * that play's, so its own held listens never offer the place again (the phone asks first).
   */
  fun askingPlay() = copy(plays = plays + 1)
}

/** Another device's place to offer (never to move to by itself). */
data class PlaceOffer(
  val position: Double,
  /** "" when the server doesn't know the device's name. */
  val deviceName: String,
  /** `device_id|updated_at` of the offered place. */
  val key: String,
)

object Offers {
  /** A smaller difference is not worth offering. */
  const val MOVE_THRESHOLD: Double = 30.0

  /** A device's places are offered at most once in this long per book. */
  const val OFFER_REPEAT: Double = 10.0 * 60

  /**
   * The offer for a row, or null: (a) the kept row when another device wrote it above this device's
   * ack version; else (b) the row's `other_place` when another device's; either only when more than
   * 30 s from here and not answered yet.
   */
  fun offerOf(
    row: ProgressRow?,
    deviceId: String,
    ackVersion: Int?,
    enginePosition: Double,
    answered: List<String> = emptyList(),
  ): PlaceOffer? {
    if (row == null) return null
    fun candidate(position: Double, device: String?, name: String?, updatedAt: String): PlaceOffer? {
      if (device.isNullOrEmpty() || device == deviceId) return null
      if (abs(position - enginePosition) <= MOVE_THRESHOLD) return null
      val key = "$device|$updatedAt"
      return if (answered.contains(key)) null else PlaceOffer(position, name ?: "", key)
    }
    val kept =
      if (!row.finished && row.version > (ackVersion ?: 0)) {
        candidate(row.position, row.deviceId, row.deviceName, row.updatedAt)
      } else {
        null
      }
    if (kept != null) return kept
    val other = row.otherPlace ?: return null
    return candidate(other.position, other.deviceId, other.deviceName, other.updatedAt)
  }
}

/**
 * Each offer once per launch, each device at most once per book in `OFFER_REPEAT` (the phone's
 * `offerLoadedPlace`), except a held listen's place (`HeldListen`): offered again after a new play
 * or move of the listener's, even when it was shown or closed unanswered, and a held Stay's kept
 * place at once.
 */
class OfferThrottle {
  private class Offered(val at: Instant, var local: LocalMoves)

  private val shown = HashSet<String>()
  private val offeredAt = HashMap<String, Offered>()

  /**
   * The offer to show for `ref` from its server `row` now, recorded when there is one, else null.
   * `answered`, `ignored`: the book's settled offer keys (`AckStore`); `held`: what the answer held of
   * this watch's listens for the book; `local`: the listener's plays and moves so far.
   */
  @Synchronized
  fun offer(
    row: ProgressRow,
    ref: BookRef,
    deviceId: String,
    ackVersion: Int?,
    enginePosition: Double,
    answered: List<String>,
    ignored: List<String>,
    held: HeldListen? = null,
    local: LocalMoves = LocalMoves(),
    now: Instant,
  ): PlaceOffer? {
    val keptKey = "${row.deviceId ?: ""}|${row.updatedAt}"
    val previous = offeredAt["${ref.key}|${row.deviceId ?: ""}"]
    // A held listen with a play or move since its place was last offered offers it again.
    val changed = held != null && previous?.local != local
    val settled = answered + ignored.filter { !changed || it != keptKey }
    val offer = Offers.offerOf(row, deviceId, ackVersion, enginePosition, settled) ?: return null
    val again = changed && offer.key == keptKey
    val shownKey = "${ref.key}|${offer.key}"
    if (!again && shownKey in shown) return null
    val deviceKey = "${ref.key}|${deviceOf(offer)}"
    val stayHeld = held == HeldListen.STAY && offer.key == keptKey
    val last = offeredAt[deviceKey]
    if (!again && !stayHeld && last != null && now.secondsSince(last.at) < Offers.OFFER_REPEAT) return null
    shown.add(shownKey)
    offeredAt[deviceKey] = Offered(now, local)
    return offer
  }

  /**
   * The listener answered `offer` with Stay: a move made while it showed is the Stay's, so only a
   * later one offers its place again (the phone's `latest.moves`).
   */
  @Synchronized
  fun stayed(offer: PlaceOffer, ref: BookRef, local: LocalMoves) {
    offeredAt["${ref.key}|${deviceOf(offer)}"]?.let { it.local = it.local.copy(moves = local.moves) }
  }

  private fun deviceOf(offer: PlaceOffer): String {
    val bar = offer.key.lastIndexOf('|')
    return if (bar >= 0) offer.key.substring(0, bar) else offer.key
  }
}
