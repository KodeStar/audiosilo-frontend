// The resume record for one book, ported from targets/watch/Core/Outbox.swift.
package app.audiosilo.wear.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
internal sealed interface SentPlace {
  /**
   * The record's own id (fe#460): its event's for a cut or a finish, its own for a removal; null in
   * a record an earlier version kept. A span opened after the record carries it (`OpenSpan.after`),
   * so the launch after a kill knows that span is the newer by order, whatever the clocks say.
   */
  val id: String?

  /**
   * What a span opened after this record keeps (`OpenSpan.after`): its id, or `UNNAMED` for an
   * earlier version's record, which a span this version opens follows all the same.
   */
  val mark: String
    get() = id ?: UNNAMED

  @Serializable @SerialName("heard") data class Heard(val place: LocalPlace, override val id: String? = null) : SentPlace
  @Serializable @SerialName("finished") data class Finished(val through: StoredInstant, override val id: String? = null) : SentPlace
  /** `over`: the id of the book's last cut or finish that waited as it was removed (`overtakenBy`). */
  @Serializable @SerialName("removed") data class Removed(override val id: String? = null, val over: String? = null) : SentPlace

  /** Independent copies use the watch clock. A finish wins a tie. Only fresh listening clears a removal. */
  fun newer(other: SentPlace): SentPlace = when {
    this is Removed -> this
    other is Removed -> other
    this is Finished && other is Finished -> if (other.through > through) other else this
    this is Heard && other is Heard -> if (other.place.at > place.at) other else this
    else -> {
      val heard = this as? Heard ?: other as Heard
      val end = this as? Finished ?: other as Finished
      if (heard.place.at > end.through) heard else end
    }
  }

  /**
   * Whether the queue's last record of the book (`last`) surely came after this one: what this one
   * was made from (its own event, or the last one a removal covered) waits in `queued` before it.
   * By order, whatever the clock did; this record's file then fell behind the queue's.
   */
  fun overtakenBy(last: SentPlace, queued: List<ListeningEvent>): Boolean {
    val from = (this as? Removed)?.over ?: id ?: return false
    return last.id != from && queued.any { it.id == from }
  }

  companion object {
    private const val UNNAMED = "unnamed"

    /** Within one outbox, the last heard cut or finish in queue order wins, even across a clock change. */
    fun lastIn(events: List<ListeningEvent>): Map<String, SentPlace> = buildMap {
      for (event in events) {
        val at = event.time ?: continue
        when (event) {
          is SpanEvent -> if (event.heardPlace) {
            put(event.ref.key, Heard(LocalPlace(event.toPos, event.toFile, event.toFilePos, at, event.playbackSpeed ?: 1.0), event.id))
          }
          is FinishEvent -> if (event.kind == "finish") put(event.ref.key, Finished(at, event.id))
        }
      }
    }
  }
}

/** Each book's heard place, without the markers. */
internal fun Map<String, SentPlace>.heardPlaces(): Map<String, LocalPlace> =
  buildMap { for ((key, kept) in this@heardPlaces) if (kept is SentPlace.Heard) put(key, kept.place) }

@Serializable
internal data class SentPlaces(
  val account: String,
  val books: Map<String, SentPlace> = emptyMap(),
  // Earlier Wear versions stored a list of heard cuts in the fallback directory.
  val cuts: List<SpanEvent> = emptyList(),
) {
  fun upgraded() = if (cuts.isEmpty()) this else SentPlaces(account, SentPlace.lastIn(cuts) + books)
}
