// Listening spans (Sync v2), a port of targets/watch/Core/SpanRecorder.swift (itself the span half
// of the phone's `src/playback/store.ts` and the event building in `listening-outbox.ts`; CROSS-REPO
// section 25, "Listening sync" in CONVENTIONS.md). The engine tells the recorder what happens; the
// recorder turns it into `listen`, `finish` and `unfinish` events for the outbox.
//
// A span OPENS when playing starts; it is CUT (closed into an event, a `continue` span opening at
// once) every 15 s while the server is reachable, on a rate change and on going to the background;
// offline it stays open and is cut only after an hour (`MAX_SPAN`). It is CLOSED on a pause, a move
// (the next span opens with the move's reason), a stop, a book switch and the end (then one
// `finish`). The open span is stored every 5 s (`OPEN_SPAN_KEEP`) with its id fixed at open, and one
// a kill left is closed into the outbox at the next launch (one a move opened and a kill cut short
// gives the launch's first span, when it is that book's and resumes this watch's own place, the
// move's reason; kept in the store until a span takes it, so a launch that never plays keeps it).
package app.audiosilo.wear.core

import java.time.Instant
import java.util.UUID
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlinx.serialization.Serializable

/** One end of a span: whole-book seconds, and the audio file (rel path) and seconds in it. */
@Serializable data class SpanEnd(val pos: Double, val file: String? = null, val filePos: Double? = null)

/** The span being played. */
@Serializable
data class OpenSpan(
  val libraryId: Long,
  val path: String,
  val from: SpanEnd,
  val to: SpanEnd,
  /** The audio's length (`Timeline.audio`, 0 = unknown). */
  val duration: Double,
  val speed: Double,
  val startedAt: StoredInstant,
  val endedAt: StoredInstant,
  val start: ListeningStart,
  /** The version acknowledged when it opened. */
  val baseVersion: Int? = null,
  /** Its event's id, chosen at open: a span closed twice is one event (`duplicate`). */
  val id: String,
  /**
   * Wear only: its `from` is a place in its own right, which `PlaceStore.recover` takes before any
   * keep: where the player was as the span before it ended, at that time (a cut's, a playing
   * Stay's; past the closed span's end when the player passed over audio, `Spans.end`), or the
   * target of a move made while playing (the move's place is written after its span, fe#285).
   */
  val fromHeard: Boolean = false,
  /**
   * The book's newest resume record when it opened (`SentPlace.mark`, fe#460): a launch after a
   * kill takes this span's place over that record's by order, not by the wall clock (set back
   * since, or a removal's marker with no time at all).
   */
  val after: String? = null,
) {
  val ref: BookRef
    get() = BookRef(libraryId, path)

  /**
   * Opened after the book's newest record, one of these (`Outbox.recoverListening`, fe#460): newer
   * by order, over a removal or a finished row's marker, and whatever the wall clock did since (a
   * cut that left the queue, a pause).
   */
  fun follows(records: List<String>): Boolean = after != null && after in records
}

/** The book a span belongs to, the audio's length and its play order. */
data class PlayingBook(
  val ref: BookRef,
  /** `Timeline.audio`. */
  val audioDuration: Double,
  /** The book's files in play order (`Timeline.playsOnBehind`); null: whole-book seconds alone. */
  val timeline: Timeline? = null,
)

object Spans {
  /** A span shorter than this that moved nowhere says nothing. */
  const val EMPTY_SPAN: Double = 1.0

  /** The longest wall time an event may claim (the server refuses 24 h). */
  const val MAX_EVENT_SPAN: Double = 23.0 * 3600

  /** The longest a span stays open before it is cut, online or offline. */
  const val MAX_SPAN: Double = 3600.0

  /** How often a playing span is cut while the server is reachable. */
  const val CUT_INTERVAL: Double = 15.0

  /** How often the open span is stored while playing. */
  const val OPEN_SPAN_KEEP: Double = 5.0

  /**
   * Wear only: the audio has not moved for this long at a 15 s tick (buffering, a player that
   * hangs), so the span is stalled (`SpanRecorder.tick`).
   */
  const val STALL: Double = OPEN_SPAN_KEEP

  /**
   * Whether `every` seconds have passed at `now` since `since`, both by the wall clock. A clock set
   * back since cannot say how long it was, so the time is up (at worst early, once): waiting would
   * stop the keeps of a book playing on until the clock caught up (fe#460). Not for a cut (`cutDue`).
   */
  fun due(since: Instant, now: Instant, every: Double): Boolean {
    val elapsed = now.secondsSince(since)
    return elapsed < 0 || elapsed >= every
  }

  /**
   * Whether the tick cuts the span, the last cut (or its opening) at `lastCut`. Never while the clock
   * reads behind that: the span would end held to its start, on the later clock, and the server,
   * which orders a batch by its ends, would put it after everything played since (fe#460). It stays
   * whole, its keeps going on (`due`), until the clock catches up or a pause or a move closes it.
   */
  fun cutDue(lastCut: Instant, now: Instant): Boolean = now.secondsSince(lastCut) >= CUT_INTERVAL

  /**
   * How much further on than the wall clock allows a player's place may be before it reads as audio
   * passed over, not heard (`passesOver`): a tick's lag and the player's own rounding.
   */
  const val SKIP_SLACK: Double = 3.0

  /**
   * Whether the player's place `at` is further on than a span last seen at its `to` (at its
   * `endedAt`) can have played by `now` at its speed: the player passed over audio nobody heard (a
   * failed file skipped before its failure is told, fe#535). A wall clock set back since says
   * nothing either way: the place is taken. Shared cases:
   * watch-core/Tests/WatchCoreTests/Fixtures/span-ends.json.
   */
  fun passesOver(span: OpenSpan, at: SpanEnd, now: Instant): Boolean {
    val elapsed = now.secondsSince(span.endedAt)
    if (elapsed < 0) return false
    val rate = if (span.speed.isFinite() && span.speed > 0) span.speed else 1.0
    return at.pos - span.to.pos > elapsed * rate + SKIP_SLACK
  }

  /**
   * Where a span ends when the player says `at` (null: where it was last seen) at `now`: `at`, unless
   * it passed over audio (`passesOver`) or is behind the span's start (a failed file's last tick
   * after a cut moved on, or a file of unknown length, which starts where the one before it did):
   * then where it was last seen, so what the span heard still counts. Never before the span's
   * start: a span never runs backwards.
   */
  fun end(span: OpenSpan, at: SpanEnd?, now: Instant): SpanEnd {
    if (at != null && at.pos >= span.from.pos && !passesOver(span, at, now)) return at
    return if (span.to.pos < span.from.pos) span.from else span.to
  }

  /**
   * A span's start as its event claims it: its own, unless it ran longer than `MAX_EVENT_SPAN`
   * (timers that stood still); then as long before the end as the audio it covered takes to play
   * (at least a second, at most the bound).
   */
  fun claimedStart(span: OpenSpan, endedAt: Instant): Instant {
    if (endedAt.secondsSince(span.startedAt) <= MAX_EVENT_SPAN) return span.startedAt
    val played = wallClockSeconds(abs(span.to.pos - span.from.pos), span.speed)
    val wall = min(MAX_EVENT_SPAN, max(1.0, if (played.isFinite()) played else 0.0))
    return endedAt.addingSeconds(-wall)
  }

  /**
   * A span as its `listen` event. Each end's file pair goes only whole; speed 1, an unknown length
   * and an unknown base are left out.
   */
  fun event(span: OpenSpan): SpanEvent {
    val endedAt = if (span.endedAt < span.startedAt) span.startedAt else span.endedAt
    val fromPair = span.from.file?.let { f -> span.from.filePos?.takeIf { it.isFinite() }?.let { f to it } }
    val toPair = span.to.file?.let { f -> span.to.filePos?.takeIf { it.isFinite() }?.let { f to it } }
    return SpanEvent(
      id = span.id,
      libraryId = span.libraryId,
      path = span.path,
      fromPos = nonNegative(span.from.pos),
      toPos = nonNegative(span.to.pos),
      fromFile = fromPair?.first,
      fromFilePos = fromPair?.second?.let(::nonNegative),
      toFile = toPair?.first,
      toFilePos = toPair?.second?.let(::nonNegative),
      duration = if (span.duration > 0) span.duration else null,
      playbackSpeed = if (span.speed > 0 && span.speed <= 4 && span.speed != 1.0) span.speed else null,
      startedAt = ISOTime.string(claimedStart(span, endedAt)),
      endedAt = ISOTime.string(endedAt),
      start = span.start,
      baseVersion = span.baseVersion,
    )
  }

  /**
   * `max(0, x)` that keeps a NaN a NaN (`max(0, NaN)` would send a place that is not one as the
   * start of the book): `isFinite` then keeps it out.
   */
  fun nonNegative(x: Double): Double = if (x.isNaN()) x else max(0.0, x)

  /** Whether anything was heard in a span: it ran a second, or the place moved one. */
  private fun heard(span: OpenSpan): Boolean =
    span.endedAt.secondsSince(span.startedAt) >= EMPTY_SPAN || abs(span.to.pos - span.from.pos) >= 1

  /** The starts that say a deliberate move. */
  private val MOVE_STARTS =
    setOf(ListeningStart.JUMP, ListeningStart.MOVED_BACK, ListeningStart.RESTART, ListeningStart.STAY)

  /** Whether a span carries anything: listening, or a deliberate move. */
  fun saysSomething(span: OpenSpan): Boolean = heard(span) || span.start in MOVE_STARTS

  /**
   * The reason a bare move sent already gives the book's next play: its own, but a Stay's as a
   * `jump`. That play may come hours later, and the server measures a Stay's slack from its span's
   * end (`staysWin`): a second `stay` then would beat what another device chose since the first one
   * (the phone's `carriedStart`).
   */
  fun carried(start: ListeningStart): ListeningStart =
    if (start == ListeningStart.STAY) ListeningStart.JUMP else start

  /**
   * A deliberate move nothing was heard after (a stop right behind a seek): all it says is the move,
   * like a move made while paused. Stamped ms after the span before it, its event can lose to that
   * span's when they are sent apart (`not_applied/older`), so the next span must carry the move too.
   */
  fun isBareMove(span: OpenSpan): Boolean = saysSomething(span) && !heard(span)

  /**
   * A move to where the place already is moves nothing (Previous at the book's start). A place that
   * is not one is not this: a NaN difference compares false; nor is a move to another file, whatever
   * the timeline says (the phone's book with unknown file lengths starts each at 0).
   */
  fun movesNowhere(from: SpanEnd?, to: SpanEnd?): Boolean {
    if (from == null || to == null) return false
    if (from.file != null && to.file != null && from.file != to.file) return false
    return abs(to.pos - from.pos) < ChapterNav.AT_START
  }
}

/** A move a kill cut short (`SpanRecorder.recover`): its book and the reason its next span takes. */
@Serializable data class RecoveredMove(val ref: BookRef, val start: ListeningStart)

/**
 * Where the open span is kept between launches (Files' `open-span.json`; a memory copy in tests),
 * and the move a kill cut short until a span takes it (`open-span-move.json`).
 */
interface OpenSpanStore {
  fun load(): OpenSpan?

  fun save(span: OpenSpan?)

  fun loadMove(): RecoveredMove?

  fun saveMove(move: RecoveredMove?)
}

/**
 * The span lifecycle. One per app. Not thread-safe: the app calls it from the main thread only
 * (the Swift one is `@MainActor`).
 */
class SpanRecorder(
  private val store: OpenSpanStore,
  private val acks: AckStore,
  private val clock: () -> Instant = Instant::now,
  private val newId: () -> String = { UUID.randomUUID().toString().uppercase() },
  /** Takes closed events (the outbox's `append`; the caller sends after). */
  private val emit: (List<ListeningEvent>) -> Unit,
  /**
   * Wear only: keeps a book's place (`PlaceStore.set`, synced). The recorder writes the place where
   * the order of the files matters (fe#285): a span closed with nothing to follow it keeps its
   * place after its event and before it leaves its file, and a move keeps its target.
   */
  private val keepPlace: (BookRef, LocalPlace) -> Unit = { _, _ -> },
  /** The book's newest resume record (the outbox's `mark`), kept with each span it opens. */
  private val mark: (BookRef) -> String? = { null },
) {
  var span: OpenSpan? = null
    private set

  /** Why the next span begins; back to `resume` once a span takes it. */
  var nextStart: ListeningStart = ListeningStart.RESUME
    private set

  /** A finished book started again owes an `unfinish` before its first span. */
  private var unfinishDue = false

  /** The book whose `finish` was sent: one per end, until it plays again. */
  private var finishSent: BookRef? = null
  private var recovered = false

  /**
   * The move a kill cut short (`recover`): the launch's first span, when it is that book's,
   * nothing else was asked for (a resume) and it begins at this watch's own place (`loadsFromRow`),
   * begins with the move's reason. Kept in the store too, until a span opens: a launch that ends
   * before the listener plays (a background one) leaves it to the next (fe#321).
   */
  private var recoveredMove: RecoveredMove? = null

  /**
   * Where the last span closed ended, and its book: the book's next span opens as a `jump` when play
   * went on from there past a file of unknown length (`open`). Cleared per load.
   */
  private var lastEnd: Pair<BookRef, SpanEnd>? = null

  /** Where the engine's last tick saw the open span's play (`playsOn`). */
  private var heard: SpanEnd? = null

  /**
   * Close a span a kill left open (at its last stored values) into the outbox. Once per launch,
   * before the first span opens (every open runs it first). `carry` is given that span
   * first (the place it carries: `PlaceStore.recover`, which reads the outbox as the last process
   * left it), so a kill before the span leaves the store finds it there again.
   */
  fun recover(carry: (OpenSpan) -> Unit = {}) {
    if (recovered) return
    recovered = true
    recoveredMove = store.loadMove()
    val left = store.load() ?: return
    carry(left)
    // In this order, as in `close`: a kill between the two sends the span twice under its one id
    // (`duplicate`), the other way round it would lose the span.
    append(left)
    // A kill within `OPEN_SPAN_KEEP` of a move left the span the move opened, nothing heard: a
    // bare move, so the book's next span carries it, as after a pause (`close`). Any span left is
    // newer than a move kept from an earlier launch: it opened after it, and took it or dropped it.
    keepMove(if (Spans.isBareMove(left)) RecoveredMove(left.ref, Spans.carried(left.start)) else null)
    store.save(null)
  }

  /** The recovered move, in memory and in the store (written only when it changes). */
  private fun keepMove(move: RecoveredMove?) {
    if (move == recoveredMove) return
    recoveredMove = move
    store.saveMove(move)
  }

  /** The account left. Re-ask both removals even if the writer dropped the stop's pending one. */
  fun forgetAccount() {
    recovered = true
    span = null
    recoveredMove = null
    lastEnd = null
    heard = null
    nextStart = ListeningStart.RESUME
    unfinishDue = false
    finishSent = null
    store.save(null)
    store.saveMove(null)
  }

  /** The base a span goes on as it closes: the version acknowledged now, never below the one it opened on. */
  private fun baseAtClose(span: OpenSpan): Int? {
    val acked = acks.ackVersion(span.ref) ?: return span.baseVersion
    return max(span.baseVersion ?: 0, acked)
  }

  /** `then`: what goes into the outbox with the span's event, in the one append (`finish`). */
  private fun append(span: OpenSpan, then: List<ListeningEvent> = emptyList()) {
    val own =
      if (Spans.saysSomething(span)) listOf(Spans.event(span.copy(baseVersion = baseAtClose(span)))) else emptyList()
    val events = own + then
    if (events.isNotEmpty()) emit(events)
  }

  /**
   * The next span's reason and whether an `unfinish` goes first: an explicit 0 is a restart, an
   * explicit place a jump; a finished book started again is unfinished, then `restart`. Set per load
   * (the phone's `unfinishDue`): one owed by a book that never played is not carried to the next.
   */
  fun prepareStart(start: ListeningStart, unfinish: Boolean = false) {
    nextStart = start
    unfinishDue = unfinish
    // A book loaded plays from its resume, never as play gone on from a span before the load.
    lastEnd = null
  }

  /**
   * `ref` loads at the server's row (`ResumePlan.tookRow`: another device's newer place, or the
   * server's when the watch has none), not where this watch left it. A move a kill cut short here
   * was not made from that place, so it is not the reason of the book's first span.
   */
  fun loadsFromRow(ref: BookRef) {
    recover()
    if (recoveredMove?.ref == ref) keepMove(null)
  }

  /** Playing began (or goes on after a cut) at `at`. */
  fun open(book: PlayingBook, at: SpanEnd, speed: Double) = open(book, at, speed, fromHeard = false)

  /**
   * `fromHeard`: `at` is where the player was as the span before it closed just now
   * (`OpenSpan.fromHeard`). `heardAt`
   * (a cut on the engine's tick): when the audio last moved, so a cut while buffering opens a span
   * that ends then, as `keep` would, and a kill before its first keep recovers the place stamped
   * when it was heard.
   */
  private fun open(book: PlayingBook, at: SpanEnd, speed: Double, fromHeard: Boolean, heardAt: Instant? = null) {
    recover()
    if (span?.ref == book.ref) return
    // Taken first: closing another book's span may leave that book's move in `nextStart`.
    var start = nextStart
    val moved = recoveredMove
    if (moved != null && moved.ref == book.ref && start == ListeningStart.RESUME) start = moved.start
    // Play went on from the book's last span past a file of unknown length (`playsOnBehind`): as a
    // `resume` or `continue` the server's backstop (`resume_behind`) refuses it and the spans after
    // it. In play order it is forward: a `jump`.
    val last = lastEnd
    if ((start == ListeningStart.RESUME || start == ListeningStart.CONTINUE) && last != null &&
      last.first == book.ref && book.timeline?.playsOnBehind(last.second, at) == true
    ) {
      start = ListeningStart.JUMP
    }
    close(null)
    val now = clock()
    nextStart = ListeningStart.RESUME
    val base = acks.ackVersion(book.ref) ?: 0
    if (finishSent == book.ref) finishSent = null
    if (unfinishDue) {
      unfinishDue = false
      emit(listOf(finishEvent("unfinish", book.ref, now, base)))
    }
    val opened =
      OpenSpan(
        libraryId = book.ref.libraryId,
        path = book.ref.path,
        from = at,
        to = at,
        duration = book.audioDuration,
        speed = speed,
        startedAt = now,
        endedAt = minOf(heardAt ?: now, now),
        start = start,
        baseVersion = base,
        id = newId(),
        fromHeard = fromHeard,
        // Asked last: the span closed above, or the unfinish, may have changed the record.
        after = mark(book.ref),
      )
    span = opened
    store.save(opened)
    // Taken or dropped (another book's span, a reason asked for), after the span that took it is kept.
    keepMove(null)
  }

  /**
   * Close the open span at `at` (null: where it was last seen) into the outbox. Returns it.
   * `stoppedAt`: when the audio stopped, for a stop noticed late; never after now, never before the
   * span's start.
   */
  fun close(at: SpanEnd?, stoppedAt: Instant? = null): OpenSpan? = close(at, stoppedAt, clearStore = true)

  /**
   * `clearStore` false: the caller opens the next span at once, and its store replaces this one in
   * one write (still after the event is kept), rather than a removal and a write. `then`: an event
   * kept with the span's own in the one append (the book's `finish`), built once the span has
   * ended; not asked for with no span open.
   */
  private fun close(
    at: SpanEnd?,
    stoppedAt: Instant?,
    clearStore: Boolean,
    then: (() -> ListeningEvent)? = null,
  ): OpenSpan? {
    var closing = span
    if (closing == null) {
      // A Stay still waiting for its span (`standBy`, playing with none open) does not outlive the
      // play: one that ends first leaves the next a `jump` (`carried`).
      nextStart = Spans.carried(nextStart)
      return null
    }
    span = null
    heard = null
    val now = clock()
    closing = closing.copy(to = Spans.end(closing, at, now))
    val stop = stoppedAt ?: now
    val ended = maxOf(closing.startedAt, minOf(now, stop))
    closing = closing.copy(endedAt = ended)
    lastEnd = closing.ref to closing.to
    append(closing, listOfNotNull(then?.invoke()))
    if (clearStore) {
      // The place in between (fe#285): a kill before it finds the span again (recovered with its
      // event's end), a kill after it the place where the span ended; never neither. Stamped when
      // the audio stopped, not held to the span's start as its event is: a span a cut opened while
      // buffering starts after the audio last moved, and a place stamped later than it was heard
      // reads as newer than another device's.
      // The player's own place (`at`), also where the span's end differs (`Spans.end`).
      keepPlace(closing.ref, LocalPlace.of(at ?: closing.to, minOf(now, stop), closing.speed))
      store.save(null)
    }
    // Like a paused move: the next play begins with the same reason (`isBareMove`, `carried`).
    if (Spans.isBareMove(closing)) nextStart = Spans.carried(closing.start)
    return closing
  }

  /**
   * Cut the span (close it, a span opening where it ended for `start`) while playing. `heardAt`:
   * when the audio last moved (the engine's tick), where the next span ends until a keep. When the
   * player passed over audio or is behind the span's start (`Spans.end`), the span ends where it was
   * last seen and the next one still opens where the player is: what was passed over is never
   * counted as heard, and the next span never starts at a place the player left.
   */
  fun cut(
    book: PlayingBook,
    at: SpanEnd?,
    playing: Boolean,
    speed: Double,
    start: ListeningStart = ListeningStart.CONTINUE,
    heardAt: Instant? = null,
  ) {
    // None open: nothing to cut, and a Stay waiting for its span goes on waiting (`close`).
    if (span == null) return
    val closed = close(at, null, clearStore = !playing) ?: return
    if (!playing) return
    // A bare move's reason is already there (`close`); a reason asked for (Stay) still wins.
    if (start != ListeningStart.CONTINUE || !Spans.isBareMove(closed)) nextStart = start
    open(book, at ?: closed.to, speed, fromHeard = true, heardAt = heardAt)
  }

  /**
   * The 15 s tick: cut while reachable, else only once the span has run `MAX_SPAN`. Playing with
   * none open (the play's own could not open one), one opens here. True when it cut. `heardAt`:
   * when the audio last moved (`cut`).
   *
   * Wear only, a stalled span is never cut (fe#285): when the audio has not moved for `STALL`, the
   * span closes where and when it last moved and no span follows (a cut would end it now and open
   * the next where it stands, a span every 15 s with nothing heard), and none opens here until the
   * audio moves again (the engine opens it then, as after a hold). True: it closed.
   */
  fun tick(
    book: PlayingBook,
    at: SpanEnd?,
    playing: Boolean,
    reachable: Boolean,
    speed: Double,
    heardAt: Instant? = null,
  ): Boolean {
    val s = span
    val stalled = heardAt != null && clock().secondsSince(heardAt) >= Spans.STALL
    if (s == null) {
      if (playing && at != null && !stalled) open(book, at, speed)
      return false
    }
    if (playing && stalled) {
      close(at, heardAt)
      return true
    }
    if (reachable || clock().secondsSince(s.startedAt) >= Spans.MAX_SPAN) {
      cut(book, at, playing, speed, heardAt = heardAt)
      return true
    }
    return false
  }

  /**
   * One playing tick of the engine (Wear's PlayerEngine): the 15 s `tick` when `cutDue`, then the
   * 5 s `keep` when `keepDue`, unless the tick already stored the span (a cut or an open): the open
   * span is written once a tick. True when it cut (a span closed: the place is kept durably then).
   * `heardAt`: when the audio last moved (`keep`, and the span a cut opens).
   */
  fun playingTick(
    book: PlayingBook,
    at: SpanEnd?,
    speed: Double,
    keepDue: Boolean,
    cutDue: Boolean,
    reachable: Boolean,
    heardAt: Instant? = null,
  ): Boolean {
    val before = span
    val cut = cutDue && tick(book, at, true, reachable, speed, heardAt)
    if (!keepDue || span !== before) return cut
    // A keep that cut (the player passed over audio, `keep`) closed a span too. A tick that cut or
    // closed changed the span, so it returned above.
    return keep(at, heardAt)
  }

  /**
   * The engine's every tick while playing, with where the player is (`at`). Play gone on from the
   * open span past a file of unknown length into a later file whose whole-book seconds are behind the
   * span's end (`Timeline.playsOnBehind`) ends the span where the earlier file was last heard and
   * opens the next at `at` as a `jump` (`open`): as a `continue` the server's backstop
   * (`resume_behind`) refuses it and every span after it until the listener moves, and the next cut
   * would end the span at its last keep. `heardAt`: when the audio last moved (`cut`). True when it
   * cut.
   */
  fun playsOn(book: PlayingBook, at: SpanEnd?, heardAt: Instant? = null): Boolean {
    val s = span ?: return false
    if (s.ref != book.ref || at == null) return false
    val last = heard
    heard = at
    if (book.timeline?.playsOnBehind(s.to, at) != true) return false
    // The earlier file's last tick, never behind the span's last keep.
    val left = last?.takeIf { it.file == s.to.file && it.pos >= s.to.pos }
    close(left, null, clearStore = false)
    open(book, at, s.speed, fromHeard = true, heardAt = heardAt)
    return true
  }

  /**
   * Bring the open span up to `at` (never back: a remote move landing first ends the span at its
   * last place) and store it. Every `OPEN_SPAN_KEEP` while playing. `heardAt` (Wear): when the
   * audio last moved, so a span held up by buffering ends then, not now: a kill's recovered place
   * (`PlaceStore.recover`) is stamped when it was heard, never later. A place the player reached by
   * passing over audio (`Spans.passesOver`) cuts the span instead: it ends where it was last seen and
   * the next opens at `at`, so a span offline (cut only after `MAX_SPAN`) goes on counting what is
   * heard from there. True when it cut.
   */
  fun keep(at: SpanEnd?, heardAt: Instant? = null): Boolean {
    var s = span ?: return false
    val now = clock()
    if (at != null && Spans.passesOver(s, at, now)) {
      cut(PlayingBook(s.ref, s.duration), at, true, s.speed, heardAt = heardAt)
      return true
    }
    if (at != null && at.pos >= s.to.pos - 1) s = s.copy(to = at)
    if (s.to.pos < s.from.pos) s = s.copy(to = s.from)
    s = s.copy(endedAt = minOf(heardAt ?: now, now))
    // Held by buffering nothing changed: no write to the disk for it.
    if (s == span) return false
    span = s
    store.save(s)
    return false
  }

  /**
   * A move of the place (a seek, a chapter, an offer's Jump) to `target`: the span ends where it was
   * (`from`, else where it was last seen), the next one begins at the target with the move's reason
   * (`moved_back` when behind, else `jump`). Paused, the move is sent at once as a span of its own
   * that moved nowhere, and the next play begins with the same reason. The target is kept as the
   * book's place (`keepPlace`): playing, after the next span replaces the closed one in its file (a
   * kill before the place recovers it from that span, `fromHeard`); paused, before the move's event,
   * so the watch never resumes behind a move the server has. `behind`: how far a place is behind a
   * mark, seconds (`Timeline.placeBehind`, in play order).
   *
   * `acknowledge` (an offer's Jump: its row acknowledged, `AckStore.answerOffer`) runs once the span
   * the move ends is in the outbox and before the move's own span or event: the closing span goes on
   * the version this watch knew while it was heard (`baseAtClose`), never the offered row's, which
   * would let the place left behind replace the other device's newer one on the server (sent alone
   * when a kill stops the move's own writes); the move goes on the row's.
   */
  fun move(
    book: PlayingBook,
    to: SpanEnd?,
    from: SpanEnd?,
    reason: ListeningStart? = null,
    playing: Boolean,
    speed: Double,
    behind: (SpanEnd, SpanEnd) -> Double = { place, mark -> mark.pos - place.pos },
    acknowledge: () -> Unit = {},
  ) {
    val before = from ?: span?.to
    val closed = close(before, null, clearStore = !playing || to == null)
    acknowledge()
    val target = to ?: return
    val why =
      reason
        ?: if (before != null && behind(target, before) > 1) ListeningStart.MOVED_BACK else ListeningStart.JUMP
    if (closed != null && playing) {
      nextStart = why
      open(book, target, speed, fromHeard = true)
      keepPlace(book.ref, LocalPlace.of(target, clock(), speed))
      return
    }
    keepPlace(book.ref, LocalPlace.of(target, clock(), speed))
    sendStill(book, target, why, speed)
  }

  /**
   * A move made while paused, or a Stay (`start`, to `at`): sent at once as a span of its own that
   * moved nowhere, and the next span begins with the same reason (a Stay's as a `jump`: `carried`).
   */
  private fun sendStill(book: PlayingBook, at: SpanEnd, start: ListeningStart, speed: Double) {
    val now = clock()
    val still =
      OpenSpan(
        libraryId = book.ref.libraryId,
        path = book.ref.path,
        from = at,
        to = at,
        duration = book.audioDuration,
        speed = speed,
        startedAt = now,
        endedAt = now,
        start = start,
        baseVersion = acks.ackVersion(book.ref) ?: 0,
        id = newId(),
      )
    emit(listOf(Spans.event(still)))
    nextStart = Spans.carried(start)
  }

  /**
   * The book's last span closed, then its `finish`, once. The two go into the outbox in one append:
   * a kill between them would leave the span's event there without the `finish`, and the launch
   * after it takes that event's end, the book's end, as the place (`PlaceStore.recover`), where the
   * book starts again and never plays to its end to send one.
   */
  fun finish(book: PlayingBook, at: SpanEnd?) {
    val due = finishSent != book.ref
    val finish = { finishEvent("finish", book.ref, clock(), acks.ackVersion(book.ref) ?: 0) }
    val closed = close(at, null, clearStore = true, then = if (due) finish else null)
    if (!due) return
    finishSent = book.ref
    if (closed == null) emit(listOf(finish()))
  }

  /**
   * The listener answered an offer with Stay: this device's place stands, sent at once as a span
   * that moved nowhere (a paused move's) on the version the answer acknowledged: a `stay` on a
   * `listening_stay` server (`stay`), which the server applies over the other device's writes since
   * the offer, else a `jump`. Sent at once while playing too: a Stay that waited for the next cut
   * would let the other device's sync answers offer this place from before it meanwhile. Playing,
   * the span ends here and the next one begins here as a `jump` (`carried`), so nothing is heard
   * twice; paused, the next play begins as a `jump`: a `stay` sent at a play that may come much
   * later would beat what another device chose since. With no place to send (`at` null), the next
   * span is the Stay: the one cut now while playing, else the one that opens while this play goes
   * on (`close`); paused, the next play is a `jump`.
   */
  fun standBy(book: PlayingBook, at: SpanEnd?, playing: Boolean, speed: Double, stay: Boolean) {
    val start = if (stay) ListeningStart.STAY else ListeningStart.JUMP
    if (at != null) {
      // The open span (a playing one, or a stop noticed late) ends where the Stay is; playing, the
      // span opened next replaces it in the store (`cut`).
      val closed = close(at, null, clearStore = !playing)
      sendStill(book, at, start, speed)
      if (playing && closed != null) open(book, at, speed, fromHeard = true)
      return
    }
    if (playing) {
      if (span != null) cut(book, null, true, speed, start) else nextStart = start
      return
    }
    close(null)
    nextStart = Spans.carried(start)
  }

  private fun finishEvent(kind: String, ref: BookRef, at: Instant, base: Int) =
    FinishEvent(newId(), kind, ref.libraryId, ref.path, ISOTime.string(at), base)
}

/**
 * The open span on disk (Files' `open-span.json`), what a kill leaves for the next launch to
 * recover, and the move recovered from one until a span takes it (`open-span-move.json`). Given a
 * `DurableWriter`, both are written there (read only at launch, before any write).
 */
class FileSpanStore(file: java.io.File, moveFile: java.io.File, writer: DurableWriter? = null) : OpenSpanStore {
  private val doc = JsonFile(file, OpenSpan.serializer(), durable = true, writer = writer)
  private val moveDoc = JsonFile(moveFile, RecoveredMove.serializer(), durable = true, writer = writer)

  override fun load(): OpenSpan? = doc.read()

  override fun save(span: OpenSpan?) {
    doc.write(span)
  }

  override fun loadMove(): RecoveredMove? = moveDoc.read()

  override fun saveMove(move: RecoveredMove?) {
    moveDoc.write(move)
  }
}
