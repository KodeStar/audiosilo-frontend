// The player's pure rules, a port of targets/watch/Core/PlayerRules.swift: speed, skips, chapter
// moves, the Now Playing times and where a book resumes. The engine (wear's playback/) only
// carries them out, so the positions it plays and reports are the ones tested here. Every position
// is whole-book seconds (the Timeline's), never a file's.
package app.audiosilo.wear.core

import java.io.File
import java.time.Instant
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

/** Swift's `rounded()`: to the nearest, halves away from zero (Kotlin's `round` is half-even). */
fun roundHalfAway(x: Double): Double = if (x >= 0) floor(x + 0.5) else -floor(-x + 0.5)

object PlaybackSpeed {
  /** The product's range and presets (the phone's `rate.ts` and `speed-model.ts`). */
  const val MIN: Double = 0.5
  const val MAX: Double = 2.0
  val PRESETS: List<Double> = listOf(0.8, 1.0, 1.1, 1.2, 1.25, 1.3, 1.5, 2.0)

  /** A speed inside the range; anything that is not a number is 1. */
  fun clamp(rate: Double): Double {
    if (!rate.isFinite() || rate <= 0) return 1.0
    return min(MAX, max(MIN, rate))
  }

  /**
   * The speed a book plays at when it loads: its own saved speed when it has one, else the
   * listener's default, in the range (the phone's `bookSpeed`: a 3x saved elsewhere plays at 2x).
   */
  fun book(saved: Double?, defaultRate: Double): Double {
    if (saved != null && saved > 0) return clamp(saved)
    return clamp(if (defaultRate > 0) defaultRate else 1.0)
  }

  /** A speed as it reads on a button: "1x", "1.25x". */
  fun label(rate: Double): String = number(rate) + "x"

  /** A speed as a sentence says it, the phone's `formatSpeed`: "2×", "1.25×". */
  fun sentenceLabel(rate: Double): String = number(rate) + "×"

  /** Whether a speed reads as normal speed (the phone's `isNormalSpeed`): two decimals, as shown. */
  fun isNormal(rate: Double): Boolean = roundHalfAway(clamp(rate) * 100) == 100.0

  private fun number(rate: Double): String {
    val r = roundHalfAway(clamp(rate) * 100) / 100
    return if (r == roundHalfAway(r)) r.toInt().toString() else r.toString()
  }
}

/** The two figures beside the bar, in whole seconds. */
data class Figures(val elapsed: Double, val left: Double)

object Skips {
  /** The phone's defaults (`skipBackward` 15, `skipForward` 30). */
  const val BACK: Double = 15.0
  const val FORWARD: Double = 30.0

  /** Where a skip by `delta` lands: never before the start, never past the end (a known end). */
  fun target(position: Double, by: Double, total: Double): Double {
    val p = (if (position.isFinite()) position else 0.0) + by
    if (total > 0) return min(total, max(0.0, p))
    return max(0.0, p)
  }

  /** Wall-clock seconds left to `total` at `rate`. */
  fun timeLeft(position: Double, total: Double, rate: Double): Double =
    wallClockSeconds(max(0.0, total - position), rate)

  /**
   * The two figures beside the bar, the phone's seek bar: both audio time, whatever the speed, in
   * whole seconds that add up to the length (each rounded alone, they can read a second short).
   */
  fun figures(position: Double, length: Double): Figures {
    val whole = roundHalfAway(length)
    val elapsed = min(whole, floor(if (position.isFinite()) max(0.0, position) else 0.0))
    return Figures(elapsed, whole - elapsed)
  }

  /**
   * The line under the figures: "2m left at 2×", the phone's `formatTimeLeft`. Null at normal
   * speed, where the figures already say it, and with nothing left.
   */
  fun wallClockLine(position: Double, total: Double, rate: Double): String? {
    if (PlaybackSpeed.isNormal(rate)) return null
    val time = compactDuration(timeLeft(position, total, rate)) ?: return null
    return "$time left at ${PlaybackSpeed.sentenceLabel(rate)}"
  }

  /** "12h 30m", "45m", "30s", null for nothing: the phone's `formatDuration`. */
  fun compactDuration(seconds: Double): String? {
    if (!seconds.isFinite() || seconds <= 0) return null
    val total = roundHalfAway(seconds).toInt()
    val h = total / 3600
    val m = (total % 3600) / 60
    if (h > 0) return if (m > 0) "${h}h ${m}m" else "${h}h"
    return if (m > 0) "${m}m" else "${total}s"
  }

  /** Whether a place is the book's end (within `FINISHED_TOLERANCE`). */
  fun atEnd(position: Double, total: Double): Boolean =
    total > 0 && position >= total - FINISHED_TOLERANCE
}

object ChapterNav {
  /** Previous restarts the chapter when more than this far into it (the phone's lock screen rule). */
  const val RESTART_THRESHOLD: Double = 3.0

  /**
   * Next skips a start this close ahead, so a press right after a move doesn't land on the same
   * start (the phone's `nextSegmentStart`).
   */
  const val NEXT_SLACK: Double = 1.5

  /**
   * A place this little short of a start is at it: a seek can land a hair before the start it was
   * asked for, and still reads as that chapter (the phone's 0.01).
   */
  const val AT_START: Double = 0.01

  /**
   * The index of the chapter at `position` (the first before every chapter); null with none. In
   * `file` (the playing one) when it has a chapter there; equal starts go by `winsTie`.
   */
  fun index(chapters: List<Chapter>, position: Double, file: String? = null): Int? {
    if (chapters.isEmpty()) return null
    var current: Int? = null
    var own: Int? = null
    fun takes(ch: Chapter, over: Int?): Boolean {
      val best = over?.let { chapters[it] } ?: return true
      return ch.bookOffset > best.bookOffset || (ch.bookOffset == best.bookOffset && winsTie(ch, best))
    }
    for ((i, ch) in chapters.withIndex()) {
      if (!(ch.bookOffset <= position + AT_START)) continue
      if (takes(ch, current)) current = i
      if (ch.filePath == file && takes(ch, own)) own = i
    }
    return own ?: current ?: 0
  }

  /**
   * Markers at one start (the phone's `tiedMarkerWins`): the first in book file order (an unknown
   * file after every known one); within one file a marker with length over one of none (a
   * duplicated marker before the real chapter); else list order.
   */
  fun winsTie(a: Chapter, b: Chapter): Boolean {
    val fa = if (a.fileIndex < 0) Int.MAX_VALUE else a.fileIndex
    val fb = if (b.fileIndex < 0) Int.MAX_VALUE else b.fileIndex
    return fa < fb || (fa == fb && a.end - a.start > 0 && !(b.end - b.start > 0))
  }

  /**
   * Previous chapter: this one's start when more than 3 s in, else the one before's (0 before the
   * first; the phone's `previousSegmentStart`).
   */
  fun previous(chapters: List<Chapter>, position: Double): Double? {
    if (chapters.isEmpty()) return null
    val current = chapters.lastOrNull { it.bookOffset <= position + AT_START }?.bookOffset ?: 0.0
    if (position - current > RESTART_THRESHOLD) return current
    return chapters.lastOrNull { it.bookOffset < current - AT_START }?.bookOffset ?: 0.0
  }

  /** A chapter's title, "Part 2" for one without (synthetic ones). */
  fun title(ch: Chapter, index: Int): String = if (ch.title.isBlank()) "Part ${index + 1}" else ch.title

  /** Next chapter's start: the first more than `NEXT_SLACK` ahead, null at the last one. */
  fun next(chapters: List<Chapter>, position: Double): Double? =
    chapters.firstOrNull { it.bookOffset > position + NEXT_SLACK }?.bookOffset

  /**
   * Previous (-1) or next (+1) from the playing place (`at`: the file and seconds into it), null
   * with no chapters or past the last. By whole-book seconds (`previous`, `next`) unless files
   * share a start (a file of unknown length: its seconds run past the next file's start, so they
   * do not order the chapters); then in file order, as the phone's `stepInFileOrder`: next is the
   * first chapter `NEXT_SLACK` ahead, previous restarts the current chapter (one begun in an
   * earlier file always) and within its first 3 s goes to the one before, else the book's start. A
   * chapter that maps to no file of the book stands where a seek to its whole-book start lands
   * (`Timeline.locate`, in the playing file among files sharing that start), and names no file.
   */
  fun step(t: Timeline, dir: Int, position: Double, at: Located): ChapterStop? {
    val o = t.offsets
    if (t.chapters.isEmpty()) return null
    if (at.index !in o.indices || !hasTiedFiles(o)) {
      return (if (dir < 0) previous(t.chapters, position) else next(t.chapters, position))?.let { ChapterStop(it) }
    }
    class Stop(val index: Int, val pos: Double, val landing: ChapterStop)
    // In file order, then seconds into the file; sortedWith is stable, so then list order.
    val stops = t.chapters.mapNotNull { c ->
      if (c.fileIndex in o.indices) {
        Stop(c.fileIndex, c.start, ChapterStop(c.bookOffset, c.filePath, c.start))
      } else if (c.bookOffset.isFinite()) {
        val lands = t.locate(c.bookOffset, prefer = at.index)
        Stop(lands.index, lands.positionInTrack, ChapterStop(c.bookOffset))
      } else {
        null
      }
    }.sortedWith(compareBy({ it.index }, { it.pos }))
    fun after(s: Stop, index: Int, pos: Double) = s.index > index || (s.index == index && s.pos > pos)
    if (dir > 0) return stops.firstOrNull { after(it, at.index, at.positionInTrack + NEXT_SLACK) }?.landing
    val bookStart = ChapterStop(0.0, t.files[0].path, 0.0)
    val current = stops.lastOrNull { !after(it, at.index, at.positionInTrack + AT_START) } ?: return bookStart
    if (current.index < at.index || at.positionInTrack - current.pos > RESTART_THRESHOLD) return current.landing
    return stops.lastOrNull { after(current, it.index, it.pos + AT_START) }?.landing ?: bookStart
  }
}

/**
 * Where a chapter move lands: whole-book seconds and, among files sharing a start, the file and
 * seconds into it (null: the place goes by the whole-book seconds).
 */
data class ChapterStop(val position: Double, val file: String? = null, val filePos: Double? = null)

/** What Now Playing shows: the chapter's title and times within it (the whole book's without chapters). */
data class NowPlayingTimes(
  val chapterIndex: Int?,
  val title: String,
  val elapsed: Double,
  val duration: Double,
) {
  /** A distinct chapter name goes above the book title. A whole-book chapter often repeats it. */
  fun heading(bookTitle: String): String? = if (chapterIndex != null && title != bookTitle) title else null

  companion object {
    /**
     * The chapter at `position` and the times within it (`ChapterNav.title` names one without a
     * title), else the whole book. `offsets`: the files' whole-book starts (`Timeline.offsets`), for
     * where a chapter ends when files share a start (`chapterEnd`).
     */
    fun of(
      chapters: List<Chapter>,
      position: Double,
      total: Double,
      bookTitle: String,
      file: String? = null,
      offsets: List<Double> = emptyList(),
    ): NowPlayingTimes {
      val i =
        ChapterNav.index(chapters, position, file)
          ?: return NowPlayingTimes(null, bookTitle, max(0.0, position), max(0.0, total))
      val ch = chapters[i]
      val duration = max(0.0, chapterEnd(chapters, i, total, offsets) - ch.bookOffset)
      val into = max(0.0, position - ch.bookOffset)
      val elapsed = if (duration > 0) min(into, duration) else into
      return NowPlayingTimes(i, ChapterNav.title(ch, i), elapsed, duration)
    }

    /**
     * Where chapter `i` ends on the timeline. A chapter runs to the next one's start; the last to
     * its own end, else the book's. Where files share a start (a file of unknown length), whole-book
     * seconds do not order chapters in different files, so a chapter in a file runs to the next
     * chapter in its own file, else to its own end, else to its file's end when that length is
     * known; with none it has no end to show (its own start: no duration).
     */
    private fun chapterEnd(chapters: List<Chapter>, i: Int, total: Double, offsets: List<Double>): Double {
      val ch = chapters[i]
      if (hasTiedFiles(offsets) && ch.fileIndex in offsets.indices) {
        val f = ch.fileIndex
        val next = chapters.filter { it.fileIndex == f && it.start > ch.start }.minByOrNull { it.start }
        if (next != null) return ch.bookOffset + (next.start - ch.start)
        if (ch.end > ch.start) return chapterEndPosition(ch)
        val fileEnd = offsets.getOrNull(f + 1) ?: total
        return if (fileEnd > offsets[f]) max(ch.bookOffset, fileEnd) else ch.bookOffset
      }
      chapters.asSequence().drop(i + 1).firstOrNull { it.bookOffset > ch.bookOffset }?.let { return it.bookOffset }
      return if (chapterEndPosition(ch) > ch.bookOffset) chapterEndPosition(ch) else total
    }
  }
}

/** This watch's own last place in a book, kept as it plays (places.json). */
@Serializable
data class LocalPlace(
  val position: Double,
  val file: String? = null,
  val filePos: Double? = null,
  val at: StoredInstant,
  /** The speed the book plays at here (a book keeps its own, as on the phone). */
  val speed: Double? = null,
) {
  companion object {
    fun of(end: SpanEnd, at: Instant, speed: Double? = null) =
      LocalPlace(end.pos, end.file, end.filePos, at, speed)

    /**
     * A cut this watch sent, dated on the watch's clock so a later local seek still wins: its own
     * end as sent (`lastSpan`), else the row's time moved back by the known skew.
     */
    fun fromRow(row: ProgressRow, clockSkewMs: Double): LocalPlace? {
      val at = row.lastSpan?.let { ISOTime.parse(it.endedAt) } ?: ISOTime.parse(row.updatedAt)?.let { Resume.onWatchClock(it, clockSkewMs) }
      return at?.let { LocalPlace(row.position, at = it, speed = row.playbackSpeed) }
    }

    /**
     * This watch's own row as the place a play takes from it: `fromRow`, dated `now` at the latest.
     * A server ahead of the watch before any skew was measured (or a clock set back since) would
     * date it in the future, where it reads as newer than what is heard next. Shared cases:
     * own-row-date.json.
     */
    fun taken(row: ProgressRow, clockSkewMs: Double, now: Instant): LocalPlace? =
      fromRow(row, clockSkewMs)?.let { it.copy(at = minOf(it.at, now)) }
  }
}

/** Where a book starts when it is loaded, and how its first span begins. */
data class ResumePlan(
  val position: Double,
  val file: String?,
  val filePos: Double?,
  val start: ListeningStart,
  /** A finished book started again: an `unfinish` goes before its first span. */
  val unfinish: Boolean,
  /**
   * The server row was taken (resuming from it, or moving to another device's newer place): its
   * version is acknowledged.
   */
  val tookRow: Boolean,
)

object Resume {
  /**
   * How far apart this watch's own place and the cut a row names may be and still be one moment
   * (the sent end is written to the millisecond), and how far a row's place may sit from the cut's
   * own and still be that place (the server's file offsets sum as the watch's do).
   */
  const val SAME_MOMENT: Double = 0.001
  const val REMAP_SLACK: Double = 0.01

  /**
   * Pull before play (CROSS-REPO section 25): use the newest place this watch heard, including a
   * cut the server received while local writes failed (newer by the cut's own end when the row
   * names it, `lastSpan`, and never a cut the server remapped). Another device's newer place is taken at
   * an unseen version. A place at the end (or a finished row taken) starts again with an `unfinish` and a
   * `restart` span. A place the watch keeps over the row may still be offered (`Offers.offerOf`).
   * `waiting`: the book's events still to send, in queue order (this watch's own unfinish may be
   * among them, so the server's finished row is not news; and they say when the place here follows
   * the cut its own row holds, `followsCut`). The end is read where the place resumes in `timeline`
   * (`Timeline.atEnd`): never from a file of unknown length (fe#660).
   */
  fun plan(
    local: LocalPlace?,
    row: ProgressRow?,
    deviceId: String,
    ackVersion: Int?,
    timeline: Timeline,
    waiting: List<ListeningEvent> = emptyList(),
    clockSkewMs: Double = 0.0,
  ): ResumePlan {
    var take: ResumePlan
    if (
      row != null &&
        (shouldTake(row, local, deviceId, ackVersion, waiting, clockSkewMs) ||
          finishWins(row, local, ackVersion, waiting.isNotEmpty(), clockSkewMs))
    ) {
      take = ResumePlan(row.position, null, null, ListeningStart.RESUME, unfinish = false, tookRow = true)
      if (row.finished) return restart(tookRow = true)
    } else if (local != null) {
      take =
        ResumePlan(local.position, local.file, local.filePos, ListeningStart.RESUME, unfinish = false, tookRow = false)
      // Finished on the server, this place newer and nothing of this watch's on its way (moved back
      // into the book after its end, not played then). A listen never unfinishes, so the first span
      // goes after an `unfinish`, as a deliberate move.
      if (row?.finished == true && waiting.isEmpty()) {
        take = take.copy(unfinish = true, start = ListeningStart.JUMP)
      }
    } else {
      take = ResumePlan(0.0, null, null, ListeningStart.RESUME, unfinish = false, tookRow = false)
    }
    if (!take.position.isFinite() || take.position < 0) {
      take = take.copy(position = 0.0, file = null, filePos = null)
    }
    if (timeline.atEnd(take.position, take.file, take.filePos)) return restart(take.tookRow)
    return take
  }

  private fun shouldTake(
    row: ProgressRow,
    local: LocalPlace?,
    deviceId: String,
    ackVersion: Int?,
    waiting: List<ListeningEvent>,
    clockSkewMs: Double,
  ): Boolean {
    if (local == null) return true
    val device = row.deviceId
    if (device.isNullOrEmpty()) return false
    if (device == deviceId) {
      // A finished row follows finishWins, including its pending unfinish check. Keep this
      // watch's file at an equal place (a server's remap can move it a hair). An ack alone says
      // nothing about which place survived.
      if (row.finished || abs(row.position - local.position) <= REMAP_SLACK || row.version < (ackVersion ?: 0)) return false
      if (followsCut(local, row, waiting)) return false
      // fe#421: a row the server moved onto its file order carries no file, so it never replaces
      // the place here. The cut is dated by its own end when the row names it (`fromRow`).
      val span = row.lastSpan
      if (span != null && abs(span.toPos - row.position) > REMAP_SLACK) return false
      val sent = LocalPlace.fromRow(row, clockSkewMs) ?: return false
      if (span == null) return sent.at > local.at
      return micros(local.at, sent.at) > micros(SAME_MOMENT)
    }
    val updated = ISOTime.parse(row.updatedAt) ?: return false
    return row.version > (ackVersion ?: 0) && onWatchClock(updated, clockSkewMs) > local.at
  }

  /**
   * Whether the place here came after the cut this watch's own row holds, by the watch's own order
   * and not by a clock: it is where the book's last heard event still waiting ended, and that event
   * followed the cut (made on the row's version or a later one, so once the watch had its answer; or
   * the cut itself still waits, its answer lost). An event from before the row says nothing (a queue
   * a full disk stopped writing holds old ones), nor does a place anywhere else (its later writes
   * can have failed): the clocks decide then. The two are never told apart by their times: a clock
   * set back dates an older place later, and an event's end is held to its start.
   */
  private fun followsCut(local: LocalPlace, row: ProgressRow, waiting: List<ListeningEvent>): Boolean {
    val heard = waiting.filterIsInstance<SpanEvent>().filter { it.heardPlace }
    val last = heard.lastOrNull() ?: return false
    // Less than a span that says something apart: a play stopped at once moves the place and sends nothing.
    if (!(abs(last.toPos - local.position) < Spans.EMPTY_SPAN)) return false
    if (last.toFile != null && local.file != null && last.toFile != local.file) return false
    if (row.version > 0 && (last.baseVersion ?: 0) >= row.version) return true
    val cut = row.lastSpan ?: return false
    val cutEnded = ISOTime.parse(cut.endedAt) ?: return false
    return heard.any { span ->
      val end = span.time
      end != null && abs(micros(cutEnded, end)) < micros(SAME_MOMENT) && abs(span.toPos - cut.toPos) <= REMAP_SLACK
    }
  }

  /**
   * Whole microseconds between two times, as the Swift Core compares (its Date's Double carries
   * about 0.1 µs of rounding): an exact Instant would call a cut a fraction of a microsecond past
   * SAME_MOMENT newer where the Apple Watch calls it the same moment.
   */
  private fun micros(from: Instant, to: Instant): Long = micros(to.secondsSince(from))

  private fun micros(seconds: Double): Long = (seconds * 1e6).roundToLong()

  /**
   * The phone's `serverFinishWins`: the server's finished row beats a newer place here when the
   * finish is newer than that place, or at a version this watch never acknowledged (another
   * device's finish, which the place here only did not know of). A finish is a state the server
   * orders on its own, so the book starts again rather than resuming the old place. The finish is
   * compared on the watch's clock, as the phone compares it on its own (`serverTimeOf`).
   */
  private fun finishWins(
    row: ProgressRow,
    local: LocalPlace?,
    ackVersion: Int?,
    waiting: Boolean,
    clockSkewMs: Double,
  ): Boolean {
    if (local == null || waiting || !row.finished) return false
    val finished = row.finishedAt?.let(ISOTime::parse)
    if (finished != null && onWatchClock(finished, clockSkewMs) > local.at) return true
    return row.version > (ackVersion ?: 0)
  }

  /** A server time on the watch's clock (`LocalPlace.fromRow`'s shift). */
  internal fun onWatchClock(serverTime: Instant, clockSkewMs: Double): Instant = serverTime.minusMillis(clockSkewMs.toLong())

  /**
   * The speed saved for the book `plan` resumes: the row's when it was taken, else this watch's
   * own, else the row's; null for a book with none (it plays at the listener's default).
   */
  fun savedSpeed(plan: ResumePlan, local: LocalPlace?, row: ProgressRow?): Double? =
    if (plan.tookRow) row?.playbackSpeed else (local?.speed ?: row?.playbackSpeed)

  private fun restart(tookRow: Boolean) =
    ResumePlan(0.0, null, null, ListeningStart.RESTART, unfinish = true, tookRow = tookRow)
}

/**
 * The places this watch played to, per book (`places.json`). Thread-safe. Given a `DurableWriter`,
 * the file is written there, each write queued under the lock that made its change.
 */
class PlaceStore(file: File?, writer: DurableWriter? = null) {
  private val file = file?.let { JsonFile(it, SERIALIZER, durable = true, writer = writer) }
  private val places = RestoredDocument(this.file, emptyMap<String, LocalPlace>())

  val loaded: Boolean @Synchronized get() = places.loaded

  @Synchronized fun place(ref: BookRef): LocalPlace? = places.value[ref.key]

  /**
   * `save` false keeps it in memory only (the 5 s tick while playing): the open span, stored every
   * 5 s, carries that place across a kill (`recover`), and the next saved place writes it too.
   */
  @Synchronized
  fun set(ref: BookRef, place: LocalPlace, save: Boolean = true) {
    if (!place.position.isFinite()) return
    places.update(save = false) { it + (ref.key to place) }
    if (save) places.save()
  }

  /**
   * The place an open span a kill left carries (`SpanRecorder.recover`), over the saved one. Its
   * newest end is its own event's when `closed` is already in the outbox: the kill came after the close
   * kept the event and before the span file changed (a cut's next span, a pause's removal); else
   * its last keep. Taken only when that is a place heard: it moved a second or more from where the
   * span opened (`Spans.EMPTY_SPAN`, so a player settling a hair off the place it was given is no
   * listening), or the span's `from` is a place in its own right (`fromHeard`: where the one before
   * it ended, a cut's, or a playing move's target; a kill between that span's write and its place
   * write). A play's span that never moved carries the loaded place, stamped later than it was
   * heard.
   * Never by the clock: while a span is open its book's place is saved only as it opens (a cut, a
   * seek), so the span the kill left is the newer, and a wall clock set back since would hide it.
   * `accepts` (the outbox's rule) can still refuse it: a removal or finish marker, or a sent cut
   * kept apart from the queue and newer than the span.
   */
  @Synchronized
  fun recover(span: OpenSpan, closed: SpanEvent? = null, accepts: (LocalPlace) -> Boolean = { true }) {
    val to = closed?.let { SpanEnd(it.toPos, it.toFile, it.toFilePos) } ?: span.to
    val at = closed?.let { ISOTime.parse(it.endedAt) } ?: span.endedAt
    if (!span.fromHeard && abs(to.pos - span.from.pos) < Spans.EMPTY_SPAN) return
    val place = LocalPlace.of(to, at, span.speed)
    if (!accepts(place)) return
    // Moved on since it opened, yet dated before: the clock was set back since. Kept no earlier than
    // the span's start, as its event claims it, or a row the watch kept of the cut before it would
    // read as newer (`Resume.plan`).
    val setBack = at < span.startedAt && to.pos != span.from.pos
    set(span.ref, if (setBack) place.copy(at = span.startedAt) else place)
  }

  /**
   * A cut can reach the outbox or the server before its place lands. Newer local seeks stand.
   * The outbox has already merged its queue with the account's sent places and markers.
   */
  @Synchronized
  fun recoverCuts(cuts: Map<String, LocalPlace>) {
    if (cuts.isEmpty()) return
    places.update { kept ->
      val updated = kept.toMutableMap()
      for ((key, cut) in cuts) updated.merge(key, cut) { old, new -> if (new.at > old.at) new else old }
      updated
    }
  }

  @Synchronized
  fun remove(ref: BookRef) {
    places.update { it - ref.key }
  }

  /** Drop the places of these books (`BookRef.key`): written only when one was kept. */
  @Synchronized
  fun remove(keys: Collection<String>) {
    if (keys.none { it in places.value }) return
    places.update { it - keys.toSet() }
  }

  @Synchronized
  fun clear() {
    places.clear()
  }

  private companion object {
    val SERIALIZER = MapSerializer(String.serializer(), LocalPlace.serializer())
  }
}

/** A play's span that never moved carries the loaded place, not one this watch heard. */
internal val SpanEvent.heardPlace: Boolean
  get() = start != ListeningStart.RESUME || abs(toPos - fromPos) >= Spans.EMPTY_SPAN
