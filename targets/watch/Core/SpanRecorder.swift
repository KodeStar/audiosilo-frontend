// Listening spans (Sync v2), a port of the span half of the phone's `src/playback/store.ts`
// and the event building in `listening-outbox.ts` (CROSS-REPO section 25, "Listening sync" in
// CONVENTIONS.md). The engine (WatchAudioEngine) tells the recorder what happens; the
// recorder turns it into `listen`, `finish` and `unfinish` events for the outbox.
//
// A span OPENS when playing starts; it is CUT (closed into an event, a `continue` span opening
// at once) every 15 s while the server is reachable, on a rate change and on going to the
// background; offline it stays open and is cut only after an hour (`MAX_SPAN`). It is
// CLOSED on a pause, a move (the next span opens with the move's reason), a stop, a book switch
// and the end (then one `finish`). The open span is stored every 5 s (`OPEN_SPAN_KEEP`) with its
// id fixed at open, and one a kill left is closed into the outbox at the next launch (one a
// move opened and a kill cut short gives the next span, when it is that book's and resumes this
// watch's own place, the move's reason; that move is stored too, so a launch that ends before the
// book plays again, a background wake, keeps it for the next one).
import Foundation

/// One end of a span: whole-book seconds, and the audio file (rel path) and seconds in it.
struct SpanEnd: Codable, Equatable, Sendable {
  var pos: Double
  var file: String?
  var filePos: Double?
}

/// The span being played.
struct OpenSpan: Codable, Equatable, Sendable {
  var libraryId: Int
  var path: String
  var from: SpanEnd
  var to: SpanEnd
  /// The audio's length (`Timeline.audio`, 0 = unknown).
  var duration: Double
  var speed: Double
  var startedAt: Date
  var endedAt: Date
  var start: ListeningStart
  /// The version acknowledged when it opened.
  var baseVersion: Int?
  /// Its event's id, chosen at open: a span closed twice is one event (`duplicate`).
  var id: String
  /// The book's newest resume record when it opened (`Outbox.mark`, fe#460): a launch after a kill
  /// takes this span's place over that record's by order, not by the wall clock (set back since, or
  /// a removal's marker with no time at all).
  var after: String? = nil

  var ref: BookRef { BookRef(libraryId: libraryId, path: path) }

  /// Opened after the book's newest record, one of these (`Outbox.restorePlaces`, fe#460): newer by
  /// order, over a removal or a finished row's marker, and whatever the wall clock did since (a cut
  /// that left the queue, a pause).
  func follows(_ records: [String]) -> Bool {
    after.map(records.contains) ?? false
  }
}

/// The book a span belongs to, the audio's length and its play order.
struct PlayingBook: Equatable, Sendable {
  var ref: BookRef
  /// `Timeline.audio`.
  var audioDuration: Double
  /// The book's files in play order (`Timeline.playsOnBehind`); nil: whole-book seconds alone.
  var timeline: Timeline? = nil
}

enum Spans {
  /// A span shorter than this that moved nowhere says nothing.
  static let EMPTY_SPAN: TimeInterval = 1
  /// The longest wall time an event may claim (the server refuses 24 h).
  static let MAX_EVENT_SPAN: TimeInterval = 23 * 3600
  /// The longest a span stays open before it is cut, online or offline.
  static let MAX_SPAN: TimeInterval = 3600
  /// How often a playing span is cut while the server is reachable.
  static let CUT_INTERVAL: TimeInterval = 15
  /// How often the open span is stored while playing.
  static let OPEN_SPAN_KEEP: TimeInterval = 5

  /// Whether `every` seconds have passed at `now` since `since`, both by the wall clock. A clock set
  /// back since cannot say how long it was, so the time is up (at worst early, once): waiting would
  /// stop the keeps of a book playing on until the clock caught up (fe#460). Not for a cut (`cutDue`).
  static func due(since: Date, now: Date, every: TimeInterval) -> Bool {
    let elapsed = now.timeIntervalSince(since)
    return elapsed < 0 || elapsed >= every
  }

  /// Whether the tick cuts the span, the last cut (or its opening) at `lastCut`. Never while the
  /// clock reads behind that: the span would end held to its start, on the later clock, and the
  /// server, which orders a batch by its ends, would put it after everything played since (fe#460).
  /// It stays whole, its keeps going on (`due`), until the clock catches up or a pause or a move
  /// closes it.
  static func cutDue(lastCut: Date, now: Date) -> Bool { now.timeIntervalSince(lastCut) >= CUT_INTERVAL }

  /// How much further on than the wall clock allows a player's place may be before it reads as
  /// audio passed over, not heard (`passesOver`): a tick's lag and the player's own rounding.
  static let SKIP_SLACK: Double = 3

  /// A span's start as its event claims it: its own, unless it ran longer than
  /// `MAX_EVENT_SPAN` (timers that stood still); then as long before the end as the audio it
  /// covered takes to play (at least a second, at most the bound).
  static func claimedStart(_ span: OpenSpan, endedAt: Date) -> Date {
    guard endedAt.timeIntervalSince(span.startedAt) > MAX_EVENT_SPAN else { return span.startedAt }
    let played = wallClockSeconds(abs(span.to.pos - span.from.pos), rate: span.speed)
    let wall = min(MAX_EVENT_SPAN, max(1, played.isFinite ? played : 0))
    return endedAt.addingTimeInterval(-wall)
  }

  /// A span as its `listen` event. Each end's file pair goes only whole; speed 1, an unknown
  /// length and an unknown base are left out.
  static func event(_ span: OpenSpan) -> SpanEvent {
    let endedAt = span.endedAt < span.startedAt ? span.startedAt : span.endedAt
    var e = SpanEvent(
      id: span.id, libraryId: span.libraryId, path: span.path,
      fromPos: nonNegative(span.from.pos), toPos: nonNegative(span.to.pos),
      startedAt: ISOTime.string(claimedStart(span, endedAt: endedAt)),
      endedAt: ISOTime.string(endedAt), start: span.start)
    if let f = span.from.file, let p = span.from.filePos, p.isFinite {
      e.fromFile = f
      e.fromFilePos = nonNegative(p)
    }
    if let f = span.to.file, let p = span.to.filePos, p.isFinite {
      e.toFile = f
      e.toFilePos = nonNegative(p)
    }
    if span.duration > 0 { e.duration = span.duration }
    if span.speed > 0 && span.speed <= 4 && span.speed != 1 { e.playbackSpeed = span.speed }
    e.baseVersion = span.baseVersion
    return e
  }

  /// Whether the player's place `at` is further on than a span last seen at its `to` (at its
  /// `endedAt`) can have played by `now` at its speed: the player passed over audio nobody heard
  /// (AVQueuePlayer skips a failed file before its failure is told, fe#535). A wall clock set
  /// back since says nothing either way: the place is taken. Shared cases:
  /// watch-core/Tests/WatchCoreTests/Fixtures/span-ends.json.
  static func passesOver(_ span: OpenSpan, at: SpanEnd, now: Date) -> Bool {
    let elapsed = now.timeIntervalSince(span.endedAt)
    guard elapsed >= 0 else { return false }
    let rate = span.speed.isFinite && span.speed > 0 ? span.speed : 1
    return at.pos - span.to.pos > elapsed * rate + SKIP_SLACK
  }

  /// Where a span ends when the player says `at` (nil: where it was last seen) at `now`: `at`,
  /// unless it passed over audio (`passesOver`) or is behind the span's start (a failed file's last
  /// tick after a cut moved on, or a file of unknown length, which starts where the one before it
  /// did): then where it was last seen, so what the span heard still counts. Never before the
  /// span's start: a span never runs backwards.
  static func end(_ span: OpenSpan, at: SpanEnd?, now: Date) -> SpanEnd {
    if let at, at.pos >= span.from.pos, !passesOver(span, at: at, now: now) { return at }
    return span.to.pos < span.from.pos ? span.from : span.to
  }

  /// `max(0, x)` that keeps a NaN a NaN (Swift's `max(0, .nan)` is 0, which would send a
  /// place that is not one as the start of the book): `isFinite` then keeps it out.
  static func nonNegative(_ x: Double) -> Double { x.isNaN ? x : max(0, x) }

  /// Whether anything was heard in a span: it ran a second, or the place moved one.
  private static func heard(_ span: OpenSpan) -> Bool {
    span.endedAt.timeIntervalSince(span.startedAt) >= EMPTY_SPAN || abs(span.to.pos - span.from.pos) >= 1
  }

  /// The starts that say a deliberate move.
  private static let MOVE_STARTS: Set<ListeningStart> = [.jump, .movedBack, .restart, .stay]

  /// Whether a span carries anything: listening, or a deliberate move.
  static func saysSomething(_ span: OpenSpan) -> Bool { heard(span) || MOVE_STARTS.contains(span.start) }

  /// A deliberate move nothing was heard after (a stop right behind a seek): all it says is the
  /// move, like a move made while paused. Stamped ms after the span before it, its event can lose
  /// to that span's when they are sent apart (`not_applied/older`; two batches' clock shifts
  /// differ by their latency), so the next span must carry the move too.
  static func isBareMove(_ span: OpenSpan) -> Bool { saysSomething(span) && !heard(span) }

  /// The reason a bare move sent already gives the book's next play: its own, but a Stay's as a
  /// `jump`. That play may come hours later, and the server measures a Stay's slack from its
  /// span's end (`staysWin`): a second `stay` then would beat what another device chose since the
  /// first one (the phone's `carriedStart`).
  static func carried(_ start: ListeningStart) -> ListeningStart { start == .stay ? .jump : start }

  /// A move to where the place already is moves nothing (Previous at the book's start). A place
  /// that is not one is not this: `abs(.nan)` compares false; nor is a move to another file,
  /// whatever the timeline says (the phone's book with unknown file lengths starts each at 0).
  static func movesNowhere(from: SpanEnd?, to: SpanEnd?) -> Bool {
    guard let from, let to else { return false }
    if let a = from.file, let b = to.file, a != b { return false }
    return abs(to.pos - from.pos) < ChapterNav.AT_START
  }
}

/// A move a kill cut short (`SpanRecorder.recover`): the book and the reason its next span takes.
struct RecoveredMove: Codable, Equatable, Sendable {
  var ref: BookRef
  var start: ListeningStart
}

/// Where the open span is kept between launches (Files.swift's `open-span.json`; a memory
/// copy in the tests), and the move a kill cut short until a span takes it
/// (`open-span-move.json`, fe#321).
protocol OpenSpanStore: AnyObject {
  func load() -> OpenSpan?
  func save(_ span: OpenSpan?)
  func loadMove() -> RecoveredMove?
  func saveMove(_ move: RecoveredMove?)
}

/// The span lifecycle. One per app; used on the main actor.
@MainActor
final class SpanRecorder {
  private let store: OpenSpanStore
  private let acks: AckStore
  private let clock: () -> Date
  private let newId: () -> String
  /// Takes closed events (the outbox's `append`; the caller sends after).
  private let emit: ([ListeningEvent]) -> Void
  /// The book's newest resume record (the outbox's `mark`), kept with each span it opens.
  private let mark: (BookRef) -> String?

  private(set) var span: OpenSpan?
  /// Why the next span begins; back to `resume` once a span takes it.
  private(set) var nextStart: ListeningStart = .resume
  /// A finished book started again owes an `unfinish` before its first span.
  private var unfinishDue = false
  /// The book whose `finish` was sent: one per end, until it plays again.
  private var finishSent: BookRef?
  private var recovered = false
  /// The move a kill cut short (`recover`): the next span, when it is that book's, nothing else
  /// was asked for (a resume) and it begins at this watch's own place (`loadsFromRow`), begins
  /// with the move's reason. Kept in the store until a span opens, so a launch that ends before
  /// one does (a background wake) leaves it to the next (fe#321).
  private var recoveredMove: RecoveredMove?
  /// Where the last span closed ended, and its book: the book's next span opens as a `jump` when
  /// play went on from there past a file of unknown length (`open`). Cleared per load.
  private var lastEnd: (ref: BookRef, to: SpanEnd)?
  /// Where the engine's last tick saw the open span's play (`playsOn`).
  private var heard: SpanEnd?

  init(store: OpenSpanStore, acks: AckStore, clock: @escaping () -> Date = Date.init,
       newId: @escaping () -> String = { UUID().uuidString },
       emit: @escaping ([ListeningEvent]) -> Void, mark: @escaping (BookRef) -> String? = { _ in nil })
  {
    self.store = store
    self.acks = acks
    self.clock = clock
    self.newId = newId
    self.emit = emit
    self.mark = mark
  }

  /// Close a span a kill left open (at its last stored values) into the outbox. Once per
  /// launch, before the first span opens (every open runs it first). Returns that span (the
  /// outbox's `restorePlaces` weighs its place), nil with none or once recovered.
  @discardableResult
  func recover() -> OpenSpan? {
    guard !recovered else { return nil }
    recovered = true
    // One an earlier launch recovered and no span took.
    recoveredMove = store.loadMove()
    if let left = store.load() {
      // In this order, as in `close`: a kill between the two sends the span twice under its one
      // id (`duplicate`), the other way round it would lose the span. The move goes before the
      // span leaves the store: a kill in between recovers both again.
      append(left)
      // A kill within `OPEN_SPAN_KEEP` of a move left the span the move opened, nothing heard:
      // a bare move, so the book's next span carries it, as after a pause (`close`).
      keepMove(Spans.isBareMove(left) ? RecoveredMove(ref: left.ref, start: Spans.carried(left.start)) : nil)
      store.save(nil)
      return left
    }
    return nil
  }

  /// The recovered move, in memory and in the store (written only when it changes).
  private func keepMove(_ move: RecoveredMove?) {
    guard move != recoveredMove else { return }
    recoveredMove = move
    store.saveMove(move)
  }

  /// The account left the watch: a move it recovered is no other account's. Written even with none
  /// in memory (not `keepMove(nil)`): before `recover` the store may still hold one.
  func forgetMove() {
    recoveredMove = nil
    lastEnd = nil
    store.saveMove(nil)
  }

  /// The base a span goes on as it closes: the version acknowledged now, never below the one
  /// it opened on.
  private func baseAtClose(_ span: OpenSpan) -> Int? {
    guard let acked = acks.ackVersion(span.ref) else { return span.baseVersion }
    return max(span.baseVersion ?? 0, acked)
  }

  private func append(_ span: OpenSpan) {
    guard Spans.saysSomething(span) else { return }
    var closing = span
    closing.baseVersion = baseAtClose(span)
    emit([.listen(Spans.event(closing))])
  }

  /// The next span's reason and whether an `unfinish` goes first: an explicit 0 is a restart,
  /// an explicit place a jump; a finished book started again is unfinished, then `restart`.
  /// Set per load (the phone's `unfinishDue`): one owed by a book that never played is not
  /// carried to the next.
  func prepareStart(_ start: ListeningStart, unfinish: Bool = false) {
    nextStart = start
    unfinishDue = unfinish
    // A book loaded plays from its resume, never as play gone on from a span before the load.
    lastEnd = nil
  }

  /// When the book loads at a server row (`ResumePlan.tookRow`), its first span starts from
  /// that row. Drop any move recovered from the old local place.
  func loadsFromRow(_ ref: BookRef) {
    recover()
    if recoveredMove?.ref == ref { keepMove(nil) }
  }

  /// Playing began (or goes on after a cut) at `at`.
  func open(_ book: PlayingBook, at: SpanEnd, speed: Double) {
    recover()
    if span?.ref == book.ref { return }
    // Taken first: closing another book's span may leave that book's move in `nextStart`.
    var start = nextStart
    if let m = recoveredMove, m.ref == book.ref, start == .resume { start = m.start }
    // Play went on from the book's last span past a file of unknown length (`playsOnBehind`): as a
    // `resume` or `continue` the server's backstop (`resume_behind`) refuses it and the spans after
    // it. In play order it is forward: a `jump`.
    if start == .resume || start == .continue, let last = lastEnd, last.ref == book.ref,
      book.timeline?.playsOnBehind(was: last.to, here: at) == true
    {
      start = .jump
    }
    close(at: nil)
    let now = clock()
    nextStart = .resume
    let base = acks.ackVersion(book.ref) ?? 0
    if finishSent == book.ref { finishSent = nil }
    if unfinishDue {
      unfinishDue = false
      emit([.finish(finishEvent("unfinish", book.ref, at: now, base: base))])
    }
    let opened = OpenSpan(
      libraryId: book.ref.libraryId, path: book.ref.path, from: at, to: at,
      duration: book.audioDuration, speed: speed, startedAt: now, endedAt: now,
      start: start, baseVersion: base, id: newId(),
      // Asked last: the span closed above, or the unfinish, may have changed the record.
      after: mark(book.ref))
    span = opened
    store.save(opened)
    // Any book's span ends the recovered move, once that span is stored: a kill in between leaves
    // both, and the next launch recovers the move again (`recover`).
    keepMove(nil)
  }

  /// Close the open span at `at` (nil: where it was last seen) into the outbox. Returns it.
  /// `stoppedAt`: when the audio stopped, for a stop noticed late (the system paused the
  /// player while the app was suspended); never after now, never before the span's start.
  /// A playing cut, move or Stay replaces the stored span as it opens its successor.
  @discardableResult
  func close(at: SpanEnd?, stoppedAt: Date? = nil, clearStore: Bool = true) -> OpenSpan? {
    guard var closing = span else {
      // A Stay still waiting for its span (`standBy`, playing with none open) does not outlive
      // the play: one that ends first leaves the next a `jump` (`carried`).
      nextStart = Spans.carried(nextStart)
      return nil
    }
    span = nil
    heard = nil
    let now = clock()
    closing.to = Spans.end(closing, at: at, now: now)
    closing.endedAt = max(closing.startedAt, min(now, stoppedAt ?? now))
    lastEnd = (closing.ref, closing.to)
    append(closing)
    if clearStore { store.save(nil) }
    // Like a paused move: the next play begins with the same reason (`isBareMove`, `carried`).
    if Spans.isBareMove(closing) { nextStart = Spans.carried(closing.start) }
    return closing
  }

  /// Cut the span (close it, a span opening where the player is for `start`) while playing. When
  /// the player passed over audio or is behind the span's start (`Spans.end`), the span ends where
  /// it was last seen and the next one still opens where the player is: what was passed over is
  /// never counted as heard, and the next span never starts at a place the player left.
  func cut(_ book: PlayingBook, at: SpanEnd?, playing: Bool, speed: Double, start: ListeningStart = .continue) {
    // None open: nothing to cut, and a Stay waiting for its span goes on waiting (`close`).
    guard span != nil, let closed = close(at: at, clearStore: !playing), playing else { return }
    // A bare move's reason is already there (`close`); a reason asked for (Stay) still wins.
    if start != .continue || !Spans.isBareMove(closed) { nextStart = start }
    open(book, at: at ?? closed.to, speed: speed)
  }

  /// The 15 s tick: cut while reachable, else only once the span has run `MAX_SPAN`. Playing
  /// with none open (the play's own could not open one), one opens here.
  func tick(_ book: PlayingBook, at: SpanEnd?, playing: Bool, reachable: Bool, speed: Double) {
    guard let s = span else {
      if playing, let at { open(book, at: at, speed: speed) }
      return
    }
    if reachable || clock().timeIntervalSince(s.startedAt) >= Spans.MAX_SPAN {
      cut(book, at: at, playing: playing, speed: speed)
    }
  }

  /// The engine's every tick while playing, with where the player is (`at`). Play gone on from the
  /// open span past a file of unknown length into a later file whose whole-book seconds are behind
  /// the span's end (`Timeline.playsOnBehind`) ends the span where the earlier file was last heard
  /// and opens the next at `at` as a `jump` (`open`): as a `continue` the server's backstop
  /// (`resume_behind`) refuses it and every span after it until the listener moves, and the next
  /// cut would end the span at its last keep. True when it cut.
  @discardableResult
  func playsOn(_ book: PlayingBook, at: SpanEnd?) -> Bool {
    guard let s = span, s.ref == book.ref, let at else { return false }
    let last = heard
    heard = at
    guard book.timeline?.playsOnBehind(was: s.to, here: at) == true else { return false }
    // The earlier file's last tick, never behind the span's last keep.
    close(at: last.flatMap { $0.file == s.to.file && $0.pos >= s.to.pos ? $0 : nil }, clearStore: false)
    open(book, at: at, speed: s.speed)
    return true
  }

  /// Bring the open span up to `at` (never back: a remote move landing first ends the span at
  /// its last place) and store it. Every `OPEN_SPAN_KEEP` while playing. A place the player
  /// reached by passing over audio (`Spans.passesOver`) cuts the span instead: it ends where it
  /// was last seen and the next opens at `at`, so a span offline (cut only after `MAX_SPAN`) goes
  /// on counting what is heard from there.
  func keep(at: SpanEnd?) {
    guard var s = span else { return }
    let now = clock()
    if let at, Spans.passesOver(s, at: at, now: now) {
      cut(PlayingBook(ref: s.ref, audioDuration: s.duration), at: at, playing: true, speed: s.speed)
      return
    }
    if let at, at.pos >= s.to.pos - 1 { s.to = at }
    if s.to.pos < s.from.pos { s.to = s.from }
    s.endedAt = now
    span = s
    store.save(s)
  }

  /// A move of the place (a seek, a chapter, an offer's Jump) to `target`: the span ends where
  /// it was (`from`, else where it was last seen), the next one begins at the target with the
  /// move's reason (`moved_back` when behind, else `jump`). Paused, the move is sent at once as
  /// a span of its own that moved nowhere, and the next play begins with the same reason.
  /// `behind`: how far a place is behind a mark, seconds (`Timeline.placeBehind`, in play order).
  func move(_ book: PlayingBook, to target: SpanEnd?, from: SpanEnd?, reason: ListeningStart? = nil,
            playing: Bool, speed: Double, behind: (SpanEnd, SpanEnd) -> Double = { $1.pos - $0.pos },
            acknowledge: () -> Void = {})
  {
    let before = from ?? span?.to
    let closed = close(at: before, clearStore: !playing || target == nil)
    // Only the move itself goes on the version of the offer the listener accepted.
    acknowledge()
    guard let target else { return }
    let why = reason ?? (before.map { behind(target, $0) > 1 } == true ? .movedBack : .jump)
    if closed != nil && playing {
      nextStart = why
      open(book, at: target, speed: speed)
      return
    }
    sendStill(book, at: target, start: why, speed: speed)
  }

  /// A move made while paused, or a Stay (`start`, to `at`): sent at once as a span of its own
  /// that moved nowhere, and the next span begins with the same reason (a Stay's as a `jump`:
  /// `carried`).
  private func sendStill(_ book: PlayingBook, at: SpanEnd, start: ListeningStart, speed: Double) {
    let now = clock()
    let still = OpenSpan(
      libraryId: book.ref.libraryId, path: book.ref.path, from: at, to: at,
      duration: book.audioDuration, speed: speed, startedAt: now, endedAt: now, start: start,
      baseVersion: acks.ackVersion(book.ref) ?? 0, id: newId())
    emit([.listen(Spans.event(still))])
    nextStart = Spans.carried(start)
  }

  /// The book's last span closed, then its `finish`, once.
  func finish(_ book: PlayingBook, at: SpanEnd?) {
    close(at: at)
    if finishSent == book.ref { return }
    finishSent = book.ref
    emit([.finish(finishEvent("finish", book.ref, at: clock(), base: acks.ackVersion(book.ref) ?? 0))])
  }

  /// The listener answered an offer with Stay: this device's place stands, sent at once as a
  /// span that moved nowhere (a paused move's) on the version the answer acknowledged: a `stay`
  /// on a `listening_stay` server (`stay`), which the server applies over the other device's
  /// writes since the offer, else a `jump`. Sent at once while playing too: a Stay that waited for
  /// the next cut would let the other device's sync answers offer this place from before it
  /// meanwhile. Playing, the span ends here and the next one begins here as a `jump` (`carried`),
  /// so nothing is heard twice; paused, the next play begins as a `jump`: a `stay` sent at a play
  /// that may come much later would beat what another device chose since. With no place to send
  /// (`at` nil), the next span is the Stay: the one cut now while playing, else the one that
  /// opens while this play goes on (`close`); paused, the next play is a `jump`.
  func standBy(_ book: PlayingBook, at: SpanEnd?, playing: Bool, speed: Double, stay: Bool) {
    let start: ListeningStart = stay ? .stay : .jump
    if let at {
      // The open span (a playing one, or a stop noticed late) ends where the Stay is.
      let closed = close(at: at, clearStore: !playing)
      sendStill(book, at: at, start: start, speed: speed)
      if playing && closed != nil { open(book, at: at, speed: speed) }
      return
    }
    if playing {
      if span != nil { cut(book, at: nil, playing: true, speed: speed, start: start) } else { nextStart = start }
      return
    }
    close(at: nil)
    nextStart = Spans.carried(start)
  }

  private func finishEvent(_ kind: String, _ ref: BookRef, at: Date, base: Int) -> FinishEvent {
    FinishEvent(id: newId(), kind: kind, libraryId: ref.libraryId, path: ref.path, at: ISOTime.string(at), baseVersion: base)
  }
}
