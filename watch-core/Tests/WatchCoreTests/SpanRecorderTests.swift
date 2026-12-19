// Ported from src/playback/store-listening.test.ts (the span lifecycle) and the event-building
// cases of src/playback/listening-outbox.test.ts (spanToEvent, a span is one event, timers that
// stood still), plus the base_version rules (BRIDGE-PLAN 2026-11-02: base_version on every span).
import XCTest

@testable import WatchCore

final class MemorySpanStore: OpenSpanStore {
  var stored: OpenSpan?
  var saves: [OpenSpan?] = []
  var move: RecoveredMove?
  /// What the store held after each write: what a kill right behind that write leaves.
  var writes: [(span: OpenSpan?, move: RecoveredMove?)] = []
  func load() -> OpenSpan? { stored }
  func save(_ span: OpenSpan?) {
    stored = span
    saves.append(span)
    writes.append((stored, move))
  }
  func loadMove() -> RecoveredMove? { move }
  func saveMove(_ move: RecoveredMove?) {
    self.move = move
    writes.append((stored, move))
  }
}

final class Clock {
  var now: Date
  init(_ iso: String = "2026-10-25T07:00:00.000Z") { now = ISOTime.parse(iso)! }
  func advance(_ s: TimeInterval) { now = now.addingTimeInterval(s) }
}

let folder = BookRef(libraryId: 2, path: "A/Folder")
let book = PlayingBook(ref: folder, audioDuration: 100)

func at(_ pos: Double, _ file: String? = "A/Folder/1.mp3", _ filePos: Double? = nil) -> SpanEnd {
  SpanEnd(pos: pos, file: file, filePos: file == nil ? nil : (filePos ?? pos))
}

@MainActor
final class SpanRecorderTests: XCTestCase {
  var clock: Clock!
  var store: MemorySpanStore!
  var acks: AckStore!
  var emitted: [ListeningEvent] = []
  var ids = 0

  override func setUp() async throws {
    clock = Clock()
    store = MemorySpanStore()
    acks = AckStore(url: nil)
    emitted = []
    ids = 0
  }

  func recorder() -> SpanRecorder {
    SpanRecorder(store: store, acks: acks, clock: { [unowned self] in clock.now },
                 newId: { [unowned self] in ids += 1; return "e\(ids)" },
                 emit: { [unowned self] in emitted += $0 })
  }

  var listens: [SpanEvent] {
    emitted.compactMap { if case .listen(let e) = $0 { return e } else { return nil } }
  }

  var finishes: [FinishEvent] {
    emitted.compactMap { if case .finish(let e) = $0 { return e } else { return nil } }
  }

  // The stored span goes only once its event is kept: a kill between the two sends the span
  // twice under its one id (`duplicate`), the other way round it would be lost.
  func testTheStoredSpanStaysUntilItsEventIsKept() {
    var storedAtEmit: [OpenSpan?] = []
    let r = SpanRecorder(store: store, acks: acks, clock: { [unowned self] in clock.now }, newId: { "e" },
                         emit: { [unowned self] _ in storedAtEmit.append(store.stored) })
    r.open(book, at: at(5), speed: 1)
    clock.advance(10)
    r.close(at: at(15))
    XCTAssertNotNil(storedAtEmit[0])
    XCTAssertNil(store.stored)

    storedAtEmit = []
    store.stored = OpenSpan(libraryId: 2, path: "A/Folder", from: at(5), to: at(15), duration: 100, speed: 1,
                            startedAt: clock.now, endedAt: clock.now.addingTimeInterval(10), start: .resume,
                            baseVersion: 0, id: "left")
    let next = SpanRecorder(store: store, acks: acks, clock: { [unowned self] in clock.now }, newId: { "e" },
                            emit: { [unowned self] _ in storedAtEmit.append(store.stored) })
    next.recover()
    XCTAssertNotNil(storedAtEmit[0])
    XCTAssertNil(store.stored)
  }

  func testJumpClosesOnTheOldVersionAndSavesTheAnswerAfterTheMove() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    acks = AckStore(url: url)
    acks.ack(folder, version: 41)
    let r = recorder()
    r.open(book, at: at(10), speed: 1)
    clock.advance(20)
    let offered = row(lib: folder.libraryId, path: folder.path, version: 44, device: "other")
    r.move(book, to: at(80), from: at(30), reason: .jump, playing: true, speed: 1) {
      XCTAssertEqual(self.listens.map(\.baseVersion), [41])
      self.acks.answerOffer(folder, row: offered, key: "other|t", save: false)
    }
    XCTAssertEqual(store.stored?.from, at(80))
    XCTAssertEqual(store.stored?.baseVersion, 44)
    XCTAssertEqual(AckStore(url: url).ackVersion(folder), 41)
    acks.save()
    XCTAssertEqual(AckStore(url: url).answered(folder), ["other|t"])
    clock.advance(5)
    r.close(at: at(85))
    XCTAssertEqual(listens.map(\.baseVersion), [41, 44])

    let later = row(lib: folder.libraryId, path: folder.path, version: 52, device: "other")
    r.move(book, to: at(20), from: at(85), reason: .jump, playing: false, speed: 1) {
      self.acks.answerOffer(folder, row: later, key: "other|u", save: false)
    }
    XCTAssertEqual(listens.last?.baseVersion, 52)
    XCTAssertEqual(listens.last?.fromPos, 20)
  }

  func testAPlayToAPauseIsOneSpanWithBothFilePlaces() {
    acks.ack(folder, version: 41)
    let r = recorder()
    r.open(book, at: at(5, "A/Folder/2.mp3", 5), speed: 1)
    clock.advance(55)
    r.close(at: at(60, "A/Folder/10.mp3", 10))
    XCTAssertEqual(listens.count, 1)
    let e = listens[0]
    XCTAssertEqual([e.fromPos, e.toPos], [5, 60])
    XCTAssertEqual(e.fromFile, "A/Folder/2.mp3")
    XCTAssertEqual(e.toFile, "A/Folder/10.mp3")
    XCTAssertEqual(e.toFilePos, 10)
    XCTAssertEqual(e.duration, 100)
    XCTAssertEqual(e.start, .resume)
    XCTAssertEqual(e.baseVersion, 41)
    XCTAssertEqual(e.startedAt, "2026-10-25T07:00:00.000Z")
    XCTAssertEqual(e.endedAt, "2026-10-25T07:00:55.000Z")
    XCTAssertNil(store.stored, "the close clears the stored span")
  }

  func testAStopNoticedLateEndsTheSpanWhenTheAudioStopped() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    let stopped = clock.now.addingTimeInterval(20)
    clock.advance(3600)  // the app was suspended; the system had paused the player
    r.close(at: at(25), stoppedAt: stopped)
    XCTAssertEqual(listens[0].endedAt, "2026-10-25T07:00:20.000Z")
    // Never after now, never before the start.
    r.open(book, at: at(25), speed: 1)
    r.close(at: at(26), stoppedAt: clock.now.addingTimeInterval(-7200))
    XCTAssertEqual(listens[1].endedAt, listens[1].startedAt)
    r.open(book, at: at(26), speed: 1)
    clock.advance(10)
    r.close(at: at(36), stoppedAt: clock.now.addingTimeInterval(60))
    XCTAssertEqual(ISOTime.parse(listens[2].endedAt), clock.now)
  }

  func testALateInterruptionStampsTheSpanAndSavedPlaceAtTheLastAdvance() {
    let r = recorder()
    let places = PlaceStore(url: nil)
    r.open(book, at: at(5), speed: 1)
    clock.advance(20)
    let heard = clock.now
    clock.advance(80) // The audio stopped before the interruption notification arrived.
    let end = at(25)
    let paused = WatchPause.system.record(folder, end: end, speed: 1, spans: r, places: places,
                                          lastAdvance: heard, now: clock.now)
    XCTAssertEqual(paused, heard)
    XCTAssertEqual(listens.first?.endedAt, ISOTime.string(heard))
    XCTAssertEqual(places.place(folder), LocalPlace(end, at: heard, speed: 1))

    // The listener's Pause still records the time of the tap.
    r.open(book, at: end, speed: 1)
    clock.advance(10)
    _ = WatchPause.requested.record(folder, end: at(35), speed: 1, spans: r, places: places,
                                    lastAdvance: clock.now.addingTimeInterval(-0.5), now: clock.now)
    XCTAssertEqual(listens.last?.endedAt, ISOTime.string(clock.now))
    XCTAssertEqual(places.place(folder)?.at, clock.now)
  }

  func testTheTickCutsWhileReachableAndTheNextContinues() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    clock.advance(15)
    r.tick(book, at: at(20), playing: true, reachable: true, speed: 1)
    clock.advance(10)
    r.close(at: at(30))
    XCTAssertEqual(listens.map { [$0.start.rawValue, "\($0.fromPos)", "\($0.toPos)"] },
                   [["resume", "5.0", "20.0"], ["continue", "20.0", "30.0"]])
  }

  func testOfflineTheTickKeepsTheSpanUntilAnHour() {
    let r = recorder()
    r.open(book, at: at(1), speed: 1)
    for i in 0..<(8 * 60 + 2) {
      clock.advance(15)
      r.tick(book, at: at(Double(2 + i)), playing: true, reachable: false, speed: 1)
    }
    XCTAssertEqual(listens.map(\.start), [.resume, .continue])
    for e in listens {
      let ms = ISOTime.parse(e.endedAt)!.timeIntervalSince(ISOTime.parse(e.startedAt)!)
      XCTAssertTrue(ms >= 3600 && ms < 3660, "\(ms)")
    }
    XCTAssertNotNil(r.span, "one still open")
  }

  func testASeekWhilePlayingEndsTheSpanWhereItWas() {
    let r = recorder()
    r.open(book, at: at(30), speed: 1)
    clock.advance(5)
    r.move(book, to: at(70), from: at(35), playing: true, speed: 1)
    clock.advance(5)
    r.move(book, to: at(10), from: at(75), playing: true, speed: 1)
    clock.advance(2)
    r.close(at: at(12))
    XCTAssertEqual(listens.map(\.start), [.resume, .jump, .movedBack])
    XCTAssertEqual(listens.map(\.fromPos), [30, 70, 10])
    XCTAssertEqual(listens.map(\.toPos), [35, 75, 12])
  }

  func testAMoveGoesBackByThePlayOrderItIsGiven() {
    let r = recorder()
    r.open(book, at: at(30), speed: 1)
    clock.advance(5)
    // Whole-book seconds say ahead; play order (a file of unknown length between) says behind,
    // also when the place left is the open span's.
    r.move(book, to: at(70, "A/Folder/2.mp3", 0), from: nil, playing: true, speed: 1, behind: { _, _ in .infinity })
    clock.advance(2)
    r.close(at: at(72, "A/Folder/2.mp3", 2))
    XCTAssertEqual(listens.map(\.start), [.resume, .movedBack])
  }

  /// 2.mp3 has no known length, so 2.mp3 and 3.mp3 both start at 60 and 2.mp3 plays on past it.
  var tiedBook: PlayingBook {
    let t = Timeline(book: makeBook(relPath: folder.path, files: [
      file("A/Folder/1.mp3", seq: 0, duration: 60), file("A/Folder/2.mp3", seq: 1, duration: 0),
      file("A/Folder/3.mp3", seq: 2, duration: 60),
    ]))
    return PlayingBook(ref: folder, audioDuration: t.audio, timeline: t)
  }

  // The 10a fixture's run-on (fe#463): 2.mp3 plays on to 160 whole-book seconds, then 3.mp3 starts
  // at 60. As a `continue` the server refuses the span in 3.mp3 (`resume_behind`) and every one after.
  func testPlayRunOnPastAFileOfUnknownLengthOpensTheNextFileAsAJump() {
    let b = tiedBook
    let r = recorder()
    r.open(b, at: at(150, "A/Folder/2.mp3", 90), speed: 1)
    clock.advance(5)
    r.keep(at: at(155, "A/Folder/2.mp3", 95))
    clock.advance(3)
    XCTAssertFalse(r.playsOn(b, at: at(158, "A/Folder/2.mp3", 98)))
    clock.advance(0.5)
    XCTAssertTrue(r.playsOn(b, at: at(60.3, "A/Folder/3.mp3", 0.3)))
    clock.advance(15)
    r.tick(b, at: at(75.3, "A/Folder/3.mp3", 15.3), playing: true, reachable: true, speed: 1)
    clock.advance(2)
    r.close(at: at(77.3, "A/Folder/3.mp3", 17.3))
    XCTAssertEqual(listens.map(\.start), [.resume, .jump, .continue])
    // The span ends at 2.mp3's last tick, not its last keep: what was heard there counts.
    XCTAssertEqual(listens[0].toFile, "A/Folder/2.mp3")
    XCTAssertEqual(listens[0].toFilePos, 98)
    XCTAssertEqual(listens[1].fromFile, "A/Folder/3.mp3")
    XCTAssertEqual(listens[1].fromPos, 60.3)
  }

  // Missed by the ticks (a cut first): the span ends at its last keep, the next still a `jump`.
  func testACutPastAFileOfUnknownLengthOpensTheNextFileAsAJump() {
    let b = tiedBook
    let r = recorder()
    r.open(b, at: at(150, "A/Folder/2.mp3", 90), speed: 1)
    clock.advance(5)
    r.keep(at: at(155, "A/Folder/2.mp3", 95))
    clock.advance(10)
    r.tick(b, at: at(65, "A/Folder/3.mp3", 5), playing: true, reachable: true, speed: 1)
    clock.advance(15)
    r.tick(b, at: at(80, "A/Folder/3.mp3", 20), playing: true, reachable: true, speed: 1)
    XCTAssertEqual(listens.map(\.start), [.resume, .jump])
    XCTAssertEqual(listens.map(\.toFile), ["A/Folder/2.mp3", "A/Folder/3.mp3"])
  }

  // Not a run-on: lengths all known (no timeline), within one file, back into an earlier file, a
  // book loaded again (it plays from its resume).
  func testOnlyPlayGoneOnPastAFileOfUnknownLengthIsAJump() {
    let b = tiedBook
    let r = recorder()
    r.open(PlayingBook(ref: folder, audioDuration: 100), at: at(150, "A/Folder/2.mp3", 90), speed: 1)
    clock.advance(5)
    XCTAssertFalse(r.playsOn(PlayingBook(ref: folder, audioDuration: 100), at: at(62, "A/Folder/3.mp3", 2)))
    XCTAssertFalse(r.playsOn(b, at: at(155, "A/Folder/2.mp3", 95)))
    r.close(at: at(155, "A/Folder/2.mp3", 95))
    r.prepareStart(.resume)
    r.open(b, at: at(62, "A/Folder/3.mp3", 2), speed: 1)
    clock.advance(5)
    XCTAssertFalse(r.playsOn(b, at: at(155, "A/Folder/2.mp3", 95)))
    r.close(at: nil)
    XCTAssertEqual(listens.map(\.start), [.resume, .resume])
  }

  // A stall closed the span in 2.mp3 and the audio moved on into 3.mp3 (Wear opens it then).
  func testPlayOpeningPastAFileOfUnknownLengthAfterAStopIsAJump() {
    let b = tiedBook
    let r = recorder()
    r.open(b, at: at(150, "A/Folder/2.mp3", 90), speed: 1)
    clock.advance(8)
    r.close(at: at(158, "A/Folder/2.mp3", 98))
    clock.advance(6)
    r.open(b, at: at(61, "A/Folder/3.mp3", 1), speed: 1)
    clock.advance(5)
    r.close(at: nil)
    XCTAssertEqual(listens.map(\.start), [.resume, .jump])
  }

  func testASeekWhilePausedSendsTheMoveAsASpanOfItsOwn() {
    acks.ack(folder, version: 41)
    let r = recorder()
    r.open(book, at: at(30), speed: 1)
    clock.advance(1)
    r.close(at: at(30))
    emitted = []
    r.move(book, to: at(80, "A/Folder/10.mp3", 30), from: nil, playing: false, speed: 1)
    XCTAssertEqual(listens.count, 1)
    XCTAssertEqual(listens[0].fromPos, 80)
    XCTAssertEqual(listens[0].toPos, 80)
    XCTAssertEqual(listens[0].toFile, "A/Folder/10.mp3")
    XCTAssertEqual(listens[0].toFilePos, 30)
    XCTAssertEqual(listens[0].start, .jump)
    XCTAssertEqual(listens[0].baseVersion, 41)
    // The next play begins with the same reason.
    r.open(book, at: at(80), speed: 1)
    XCTAssertEqual(r.span?.start, .jump)
  }

  func testAnExplicitZeroIsARestartAndAPlaceAJump() {
    let r = recorder()
    r.prepareStart(.restart)
    r.open(book, at: at(0), speed: 1)
    clock.advance(4)
    r.close(at: at(4))
    r.prepareStart(.jump)
    r.open(book, at: at(40), speed: 1)
    clock.advance(5)
    r.close(at: at(45))
    XCTAssertEqual(listens.map(\.start), [.restart, .jump])
  }

  func testAFinishedBookStartedAgainSendsUnfinishThenARestartSpan() {
    acks.ack(folder, version: 41)
    let r = recorder()
    r.prepareStart(.restart, unfinish: true)
    r.open(book, at: at(0.5), speed: 1)
    clock.advance(6)
    r.close(at: at(6))
    XCTAssertEqual(emitted.count, 2)
    guard case .finish(let un) = emitted[0] else { return XCTFail("unfinish first") }
    XCTAssertEqual(un.kind, "unfinish")
    XCTAssertEqual(un.baseVersion, 41)
    XCTAssertEqual(listens.map(\.start), [.restart])
    // Paused and played again: the unfinish went once.
    r.open(book, at: at(6), speed: 1)
    clock.advance(5)
    r.close(at: at(11))
    XCTAssertEqual(finishes.map(\.kind), ["unfinish"])
  }

  func testAnUnfinishOwedByABookThatNeverPlayedIsNotCarriedToTheNext() {
    let other = PlayingBook(ref: BookRef(libraryId: 2, path: "B/Other"), audioDuration: 100)
    let r = recorder()
    // A finished book loaded to start again, never played (the speaker declined), then another
    // book loaded and played.
    r.prepareStart(.restart, unfinish: true)
    r.prepareStart(.resume)
    r.open(other, at: at(30, "B/Other/1.mp3"), speed: 1)
    clock.advance(6)
    r.close(at: at(36, "B/Other/1.mp3"))
    XCTAssertEqual(finishes.count, 0)
    XCTAssertEqual(listens.map(\.start), [.resume])
  }

  func testTheNaturalEndClosesTheSpanThenSendsFinishOnce() {
    let r = recorder()
    r.open(book, at: at(45), speed: 1)
    clock.advance(5)
    r.finish(book, at: at(50))
    r.finish(book, at: nil)  // "mark finished" from the end screen
    XCTAssertEqual(listens.count, 1)
    XCTAssertEqual(finishes.map(\.kind), ["finish"])
    // Playing it again clears the mark.
    r.open(book, at: at(0), speed: 1)
    r.finish(book, at: at(0))
    XCTAssertEqual(finishes.count, 2)
  }

  func testAfterStayTheNextSpanBeginsAsAJump() {
    let r = recorder()
    r.standBy(book, at: nil, playing: false, speed: 1, stay: false)
    r.open(book, at: at(5), speed: 1)
    clock.advance(4)
    r.close(at: at(9))
    XCTAssertEqual(listens.map(\.start), [.jump])
  }

  func testStayWhilePlayingIsAJumpSentAtOnce() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    clock.advance(4)
    r.standBy(book, at: at(9), playing: true, speed: 1, stay: false)
    XCTAssertEqual(listens.map(\.start), [.resume, .jump])
    XCTAssertEqual(r.span?.start, .jump)
  }

  func testAPlayingStayAndCutEachReplaceTheStoredSpanInOneWrite() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    store.saves.removeAll()
    clock.advance(4)
    r.standBy(book, at: at(9), playing: true, speed: 1, stay: true)
    XCTAssertEqual(store.saves.map { $0?.start }, [.jump])
    store.saves.removeAll()
    clock.advance(15)
    r.cut(book, at: at(24), playing: true, speed: 1)
    XCTAssertEqual(store.saves.map { $0?.start }, [.continue])
    store.saves.removeAll()
    clock.advance(5)
    r.move(book, to: at(40), from: at(29), playing: true, speed: 1)
    XCTAssertEqual(store.saves.map { $0?.start }, [.jump])
    store.saves.removeAll()
    r.cut(book, at: at(24), playing: false, speed: 1)
    XCTAssertEqual(store.saves.map { $0?.start }, [nil])
  }

  // Stay wins (row 9c-2): on a `listening_stay` server a Stay made while playing goes at once as
  // a `stay` span that moved nowhere, on the version answered (waiting for the next cut let the
  // other device's answers offer this place from before it); the play goes on from there as a
  // `jump`, so nothing is heard twice.
  func testAPlayingStayIsSentAtOnceAndThePlayGoesOnAsAJump() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    clock.advance(4)
    acks.ack(folder, version: 7)
    r.standBy(book, at: at(9), playing: true, speed: 1, stay: true)
    XCTAssertEqual(listens.map(\.start), [.resume, .stay])
    XCTAssertEqual(listens[0].toPos, 9)
    XCTAssertEqual(listens[1].fromPos, 9)
    XCTAssertEqual(listens[1].toPos, 9)
    XCTAssertEqual(listens[1].startedAt, listens[1].endedAt)
    XCTAssertEqual(listens[1].baseVersion, 7)
    XCTAssertEqual(r.span?.start, .jump)
    XCTAssertEqual(r.span?.from, at(9))
    clock.advance(15)
    r.cut(book, at: at(24), playing: true, speed: 1)
    XCTAssertEqual(listens.map(\.start), [.resume, .stay, .jump])
    XCTAssertEqual(listens[2].fromPos, 9)
    XCTAssertEqual(r.span?.start, .continue)
  }

  // Paused, the Stay goes at once as a span that moved nowhere, on the version answered.
  func testAPausedStayIsSentAtOnceAsABareStaySpan() {
    acks.ack(folder, version: 7)
    let r = recorder()
    r.standBy(book, at: at(30), playing: false, speed: 1, stay: true)
    XCTAssertEqual(listens.count, 1)
    XCTAssertEqual(listens[0].start, .stay)
    XCTAssertEqual(listens[0].fromPos, 30)
    XCTAssertEqual(listens[0].toPos, 30)
    XCTAssertEqual(listens[0].startedAt, listens[0].endedAt)
    XCTAssertEqual(listens[0].baseVersion, 7)
    XCTAssertNil(r.span)
    // A bare move: the next play carries it, as a jump (the Stay went; a second `stay` at a later
    // play would beat what another device chose since).
    XCTAssertEqual(r.nextStart, .jump)
    clock.advance(60)
    r.open(book, at: at(30), speed: 1)
    XCTAssertEqual(r.span?.start, .jump)
  }

  func testAPausedStayWithNoPlaceGivesTheNextPlayAJump() {
    let r = recorder()
    r.standBy(book, at: nil, playing: false, speed: 1, stay: true)
    XCTAssertTrue(listens.isEmpty)
    XCTAssertEqual(r.nextStart, .jump)
  }

  func testAPausedStayOnAServerWithoutItIsAJumpSentAtOnce() {
    let r = recorder()
    r.standBy(book, at: at(30), playing: false, speed: 1, stay: false)
    XCTAssertEqual(listens.map(\.start), [.jump])
    XCTAssertEqual(r.nextStart, .jump)
  }

  func testAPlayingStayPausedAtOnceGivesTheNextPlayAJump() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    clock.advance(4)
    r.standBy(book, at: at(9), playing: true, speed: 1, stay: true)
    r.close(at: at(9))
    XCTAssertEqual(listens.map(\.start), [.resume, .stay, .jump])
    XCTAssertEqual(r.nextStart, .jump)
  }

  func testAKillRightBehindAStayGivesTheBooksNextSpanAJump() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    clock.advance(4)
    r.standBy(book, at: at(9), playing: true, speed: 1, stay: true)
    XCTAssertEqual(listens.map(\.start), [.resume, .stay])
    // A kill: a new launch, the same store (the span the Stay opened, nothing heard).
    emitted = []
    clock.advance(3600)
    let next = recorder()
    next.recover()
    XCTAssertEqual(listens.map(\.start), [.jump])
    next.prepareStart(.resume)
    next.open(book, at: at(9), speed: 1)
    XCTAssertEqual(next.span?.start, .jump)
  }

  // Playing with no span open but a place (Wear OS: a call or an alert holds the audio): the
  // Stay goes at once all the same, and the span that opens is a jump.
  func testAPlayingStayWithNoSpanOpenIsSentAtOnce() {
    let r = recorder()
    r.standBy(book, at: at(9), playing: true, speed: 1, stay: true)
    XCTAssertEqual(listens.map(\.start), [.stay])
    XCTAssertNil(r.span)
    r.tick(book, at: at(9), playing: true, reachable: true, speed: 1)
    XCTAssertEqual(r.span?.start, .jump)
  }

  // Playing with no place to send: the Stay waits for the span that opens, a cut with none open
  // (a rate change, the background) leaving it waiting.
  func testAStayWithNoPlaceWaitsForTheSpanThatOpens() {
    let r = recorder()
    r.standBy(book, at: nil, playing: true, speed: 1, stay: true)
    r.cut(book, at: nil, playing: true, speed: 1)
    XCTAssertTrue(listens.isEmpty)
    XCTAssertEqual(r.nextStart, .stay)
    r.tick(book, at: at(9), playing: true, reachable: true, speed: 1)
    XCTAssertEqual(r.span?.start, .stay)
  }

  // With a span open and no place, the cut takes the Stay.
  func testAStayWithNoPlaceCutsTheOpenSpanIntoAStay() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    clock.advance(4)
    r.standBy(book, at: nil, playing: true, speed: 1, stay: true)
    XCTAssertEqual(listens.map(\.start), [.resume])
    XCTAssertEqual(r.span?.start, .stay)
  }

  // Only while that play goes on: one that ends first leaves the next a jump (a `stay` at a
  // play that may come much later would beat what another device chose since).
  func testAStayStillWaitingWhenThePlayEndsGivesTheNextPlayAJump() {
    let r = recorder()
    r.standBy(book, at: nil, playing: true, speed: 1, stay: true)
    r.close(at: at(9))
    XCTAssertTrue(listens.isEmpty)
    XCTAssertEqual(r.nextStart, .jump)
    clock.advance(3600)
    r.open(book, at: at(9), speed: 1)
    XCTAssertEqual(r.span?.start, .jump)
  }

  func testARateChangeCutsTheSpanAndTheNextRunsAtTheNewSpeed() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    clock.advance(10)
    r.cut(book, at: at(15), playing: true, speed: 1.5)
    clock.advance(10)
    r.close(at: at(30))
    XCTAssertNil(listens[0].playbackSpeed)
    XCTAssertEqual(listens[1].playbackSpeed, 1.5)
  }

  func testEmptySpansAreDroppedUnlessADeliberateMove() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    r.close(at: at(5))
    XCTAssertTrue(emitted.isEmpty)
    r.prepareStart(.jump)
    r.open(book, at: at(5), speed: 1)
    r.close(at: at(5))
    XCTAssertEqual(listens.map(\.start), [.jump])
  }

  // A stop right behind a move: its still event can come back `older` when sent apart from the
  // span before it, so the next span carries the move, as after a move made while paused.
  func testAMoveNothingWasHeardAfterGivesTheNextSpanItsReason() {
    let r = recorder()
    r.open(book, at: at(80), speed: 1)
    clock.advance(10)
    r.move(book, to: at(10), from: at(90), playing: true, speed: 1)
    r.close(at: at(10), stoppedAt: clock.now)
    XCTAssertEqual(listens.map(\.start), [.resume, .movedBack])
    XCTAssertEqual(r.nextStart, .movedBack)
    clock.advance(30)
    r.open(book, at: at(10), speed: 1)
    XCTAssertEqual(r.span?.start, .movedBack)
    XCTAssertEqual(r.nextStart, .resume, "taken once")
  }

  func testAMoveHeardForASecondSaysItAllItself() {
    let r = recorder()
    r.prepareStart(.jump)
    r.open(book, at: at(80), speed: 1)
    clock.advance(1)
    r.close(at: at(81))
    r.open(book, at: at(81), speed: 1)
    XCTAssertEqual(r.span?.start, .resume)
  }

  func testAnEmptySpanThatWasNoMoveLeavesTheNextSpanAlone() {
    let r = recorder()
    r.open(book, at: at(5), speed: 1)
    r.close(at: at(5))
    XCTAssertTrue(emitted.isEmpty)
    XCTAssertEqual(r.nextStart, .resume)
  }

  func testACutRightBehindAMoveKeepsTheMovesReason() {
    let r = recorder()
    r.prepareStart(.movedBack)
    r.open(book, at: at(10), speed: 1)
    r.cut(book, at: at(10), playing: true, speed: 1.5)
    XCTAssertEqual(r.span?.start, .movedBack)
    clock.advance(15)
    r.cut(book, at: at(25), playing: true, speed: 1.5)
    XCTAssertEqual(r.span?.start, .continue)
  }

  func testStayRightBehindAMoveIsStillAJump() {
    let r = recorder()
    r.prepareStart(.movedBack)
    r.open(book, at: at(10), speed: 1)
    r.standBy(book, at: at(10), playing: true, speed: 1, stay: false)
    XCTAssertEqual(r.span?.start, .jump)
  }

  func testAnotherBooksMoveIsNotCarriedToTheBookOpening() {
    let r = recorder()
    r.prepareStart(.jump)
    r.open(book, at: at(10), speed: 1)
    let other = PlayingBook(ref: BookRef(libraryId: 2, path: "A/Other"), audioDuration: 50)
    r.open(other, at: at(1, "A/Other/1.mp3"), speed: 1)
    XCTAssertEqual(r.span?.path, "A/Other")
    XCTAssertEqual(r.span?.start, .resume)
    XCTAssertEqual(r.nextStart, .resume)
  }

  // Previous at the book's start, every press: not a move.
  func testAMoveToWhereThePlaceIsMovesNowhere() {
    XCTAssertTrue(Spans.movesNowhere(from: at(0), to: at(0)))
    XCTAssertTrue(Spans.movesNowhere(from: at(180.004), to: at(180)), "a seek lands a hair off")
    XCTAssertFalse(Spans.movesNowhere(from: at(0.5), to: at(0)))
    XCTAssertFalse(Spans.movesNowhere(from: nil, to: at(0)))
    XCTAssertFalse(Spans.movesNowhere(from: at(0), to: nil))
    XCTAssertFalse(Spans.movesNowhere(from: at(.nan), to: at(0)))
    XCTAssertFalse(Spans.movesNowhere(from: at(0), to: at(0, "A/Folder/2.mp3")), "another file")
    XCTAssertTrue(Spans.movesNowhere(from: at(0, nil), to: at(0)), "a file on one end only")
  }

  // The open span is kept every 5 s.
  func testTheKeepStoresTheSpanUpToWhereTheEngineIs() {
    let r = recorder()
    r.open(book, at: at(1), speed: 1)
    clock.advance(5)
    r.keep(at: at(6))
    XCTAssertEqual(store.stored?.to.pos, 6)
    XCTAssertEqual(store.stored?.id, "e1", "the id is fixed at open")
  }

  // fe#535: AVQueuePlayer skips a failed file at once and its failure is told a moment later. A
  // 15 s cut landing in between must not count the failed file's rest as heard, and the stop the
  // failure brings (at the failed file's last tick, behind the cut) must not send a span that runs
  // backwards.
  func testAFailedFileSkippedInsideACutIsNotHeardAndNoSpanRunsBackwards() {
    let r = recorder()
    r.open(book, at: at(100, "a"), speed: 1)
    clock.advance(10)
    r.keep(at: at(110, "a"))
    clock.advance(0.4)
    // The cut in the gap: the player is already at the next file's start.
    r.tick(book, at: at(300, "b", 0), playing: true, reachable: true, speed: 1)
    XCTAssertEqual(listens.map(\.fromPos), [100])
    XCTAssertEqual(listens.map(\.toPos), [110], "the failed file's rest is not heard")
    XCTAssertEqual(r.span?.from, at(300, "b", 0), "the next span begins where the player is")
    clock.advance(0.4)
    // The failure: a system stop at the failed file's last tick.
    r.close(at: at(110, "a"), stoppedAt: clock.now.addingTimeInterval(-1))
    XCTAssertEqual(listens.count, 1, "nothing heard after the skip")
    XCTAssertTrue(listens.allSatisfy { $0.toPos >= $0.fromPos })
  }

  func testAKeepPastWhatTheClockAllowsCutsAndHearsOnFromThere() {
    // Offline the tick does not cut for an hour: the keep starts the next span itself, so what is
    // heard after the skip still counts.
    let r = recorder()
    r.open(book, at: at(10, "a"), speed: 1)
    clock.advance(5)
    r.keep(at: at(15, "a"))
    clock.advance(5)
    r.keep(at: at(200, "b", 0))
    XCTAssertEqual(listens.map { [$0.fromPos, $0.toPos] }, [[10, 15]])
    XCTAssertEqual(r.span?.from.pos, 200)
    clock.advance(5)
    r.keep(at: at(205, "b", 5))
    clock.advance(5)
    r.close(at: at(210, "b", 10))
    XCTAssertEqual(listens.map { [$0.fromPos, $0.toPos] }, [[10, 15], [200, 210]])
    XCTAssertEqual(listens.map(\.start), [.resume, .continue])
  }

  func testACutBehindTheSpansStartKeepsWhatWasHeardAndOpensWhereThePlayerIs() {
    // Files of unknown length share a start: the next file reads behind the span's start. What
    // the span heard still counts, and the next span is never left at a place the player left.
    let r = recorder()
    r.open(book, at: at(100, "a"), speed: 1)
    clock.advance(5)
    r.keep(at: at(105, "a"))
    clock.advance(5)
    r.keep(at: at(2, "b", 2))
    clock.advance(5)
    r.tick(book, at: at(7, "b", 7), playing: true, reachable: true, speed: 1)
    XCTAssertEqual(listens.map { [$0.fromPos, $0.toPos] }, [[100, 105]])
    XCTAssertEqual(r.span?.from, at(7, "b", 7), "the next span begins where the player is")
    clock.advance(5)
    r.close(at: at(12, "b", 12))
    XCTAssertEqual(listens.map { [$0.fromPos, $0.toPos] }, [[100, 105], [7, 12]])
  }

  func testTheSharedSpanEndCases() throws {
    struct Vector: Decodable {
      var name: String
      var from, last: SpanEnd
      var elapsed, speed: Double
      var at: SpanEnd?
      var passesOver: Bool
      var end: SpanEnd
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "span-ends", withExtension: "json"))
    let now = clock.now
    for v in try Wire.decoder.decode([Vector].self, from: Data(contentsOf: url)) {
      let span = OpenSpan(libraryId: 2, path: "A/Folder", from: v.from, to: v.last, duration: 1000, speed: v.speed,
                          startedAt: now.addingTimeInterval(-60), endedAt: now.addingTimeInterval(-v.elapsed),
                          start: .resume, baseVersion: 0, id: "v")
      if let at = v.at { XCTAssertEqual(Spans.passesOver(span, at: at, now: now), v.passesOver, v.name) }
      XCTAssertEqual(Spans.end(span, at: v.at, now: now), v.end, v.name)
    }
  }

  func testTheKeepNeverMovesTheSpanBack() {
    let r = recorder()
    r.open(book, at: at(1), speed: 1)
    clock.advance(5)
    r.keep(at: at(6))
    clock.advance(5)
    r.keep(at: at(2))
    XCTAssertEqual(store.stored?.to.pos, 6)
  }

  func testASpanAKillLeftIsClosedAtTheNextLaunchOnce() {
    let r = recorder()
    r.open(book, at: at(1), speed: 1)
    clock.advance(5)
    r.keep(at: at(6))
    // A kill: a new launch, the same store.
    emitted = []
    let next = recorder()
    next.recover()
    next.recover()
    XCTAssertEqual(listens.count, 1)
    XCTAssertEqual(listens[0].id, "e1")
    XCTAssertEqual(listens[0].toPos, 6)
    XCTAssertNil(store.stored)
  }

  // #216: a kill within `OPEN_SPAN_KEEP` of a move leaves the span the move opened. Its event
  // can lose to the span before it, so the book's next span (a resume) carries the move.
  func testAKillRightBehindAMoveGivesTheBooksNextSpanTheMove() {
    let r = recorder()
    r.open(book, at: at(80), speed: 1)
    clock.advance(10)
    r.move(book, to: at(10), from: at(90), playing: true, speed: 1)
    // A kill: a new launch, the same store.
    emitted = []
    clock.advance(60)
    let next = recorder()
    next.recover()
    XCTAssertEqual(listens.map(\.start), [.movedBack])
    next.prepareStart(.resume)
    next.open(book, at: at(10), speed: 1)
    XCTAssertEqual(next.span?.start, .movedBack)
    XCTAssertEqual(next.nextStart, .resume)
    clock.advance(20)
    next.close(at: at(30))
    next.open(book, at: at(30), speed: 1)
    XCTAssertEqual(next.span?.start, .resume, "taken once")
  }

  // fe#321: a launch that recovered the move but ended before the book played (a background wake)
  // leaves it to the next launch: it is kept in the store, not in memory alone.
  func testAKilledMoveOutlivesALaunchThatNeverPlays() {
    let r = recorder()
    r.open(book, at: at(80), speed: 1)
    clock.advance(10)
    r.move(book, to: at(10), from: at(90), playing: true, speed: 1)
    // A kill, then a background wake that recovers the span and ends without playing.
    let wake = recorder()
    wake.recover()
    XCTAssertNil(store.stored)
    XCTAssertEqual(store.move, RecoveredMove(ref: book.ref, start: .movedBack))
    // The launch after that.
    let next = recorder()
    next.recover()
    next.prepareStart(.resume)
    next.open(book, at: at(10), speed: 1)
    XCTAssertEqual(next.span?.start, .movedBack)
    XCTAssertNil(store.move, "taken once, off the store too")
    // And not again at the launch after.
    next.close(at: at(10))
    let later = recorder()
    later.prepareStart(.resume)
    later.open(book, at: at(10), speed: 1)
    XCTAssertEqual(later.span?.start, .resume)
  }

  func testAKeptMoveGoesWithARowTakenOrTheAccount() {
    store.move = RecoveredMove(ref: book.ref, start: .jump)
    let r = recorder()
    r.loadsFromRow(book.ref)
    XCTAssertNil(store.move, "the place came from the server's row")

    store.move = RecoveredMove(ref: book.ref, start: .jump)
    let s = recorder()
    s.recover()
    s.forgetMove()
    XCTAssertNil(store.move, "the account left")
    s.prepareStart(.resume)
    s.open(book, at: at(10), speed: 1)
    XCTAssertEqual(s.span?.start, .resume)
  }

  // The span that takes a kept move is stored before the move leaves the store: a kill between
  // the two writes leaves both, never neither, and the launch after gives the book the move again.
  func testAKillAsASpanTakesAKeptMoveKeepsTheMove() {
    store.move = RecoveredMove(ref: book.ref, start: .jump)
    let r = recorder()
    r.prepareStart(.resume)
    r.open(book, at: at(10), speed: 1)
    XCTAssertEqual(r.span?.start, .jump)
    XCTAssertNil(store.move)
    // A kill right behind the first of the two writes: a new launch on what the store held then.
    let killed = MemorySpanStore()
    (killed.stored, killed.move) = store.writes[0]
    store = killed
    emitted = []
    let next = recorder()
    next.prepareStart(.resume)
    next.open(book, at: at(10), speed: 1)
    XCTAssertEqual(next.span?.start, .jump)
    XCTAssertEqual(listens.map(\.start), [.jump], "the span the kill left, recovered")
    XCTAssertNil(store.move, "taken once")
  }

  func testASpanHeardAfterTheMoveReplacesAKeptMove() {
    // A kept move whose launch then played and was killed after listening: that span says nothing
    // of a move, so the kept one (stale) does not reach the next play.
    store.move = RecoveredMove(ref: book.ref, start: .jump)
    store.stored = OpenSpan(libraryId: 2, path: "A/Folder", from: at(5), to: at(15), duration: 100, speed: 1,
                            startedAt: clock.now, endedAt: clock.now.addingTimeInterval(10), start: .resume,
                            baseVersion: 0, id: "left")
    let r = recorder()
    r.recover()
    XCTAssertNil(store.move)
    r.prepareStart(.resume)
    r.open(book, at: at(15), speed: 1)
    XCTAssertEqual(r.span?.start, .resume)
  }

  func testAKilledMoveGivesWayToAReasonAskedFor() {
    let r = recorder()
    r.open(book, at: at(80), speed: 1)
    r.move(book, to: at(10), from: at(80), playing: true, speed: 1)
    let next = recorder()
    next.prepareStart(.jump)
    next.open(book, at: at(40), speed: 1)
    XCTAssertEqual(next.span?.start, .jump)
  }

  // `Resume.plan` took another device's newer row: the span begins there, not where the move went.
  func testAKilledMoveIsNotCarriedToAPlaceTakenFromTheServer() {
    let r = recorder()
    r.open(book, at: at(80), speed: 1)
    r.move(book, to: at(10), from: at(80), playing: true, speed: 1)
    let next = recorder()
    next.prepareStart(.resume)
    next.loadsFromRow(book.ref)
    next.open(book, at: at(60), speed: 1)
    XCTAssertEqual(next.span?.start, .resume)
  }

  func testAnotherBooksRowLeavesAKilledMoveToItsOwnBook() {
    let r = recorder()
    r.open(book, at: at(80), speed: 1)
    r.move(book, to: at(10), from: at(80), playing: true, speed: 1)
    let next = recorder()
    // Loaded from its row, never played.
    next.prepareStart(.resume)
    next.loadsFromRow(BookRef(libraryId: 2, path: "A/Other"))
    next.prepareStart(.resume)
    next.open(book, at: at(10), speed: 1)
    XCTAssertEqual(next.span?.start, .movedBack)
  }

  func testAKilledMoveIsNotCarriedToAnotherBookNorPastIt() {
    let r = recorder()
    r.open(book, at: at(80), speed: 1)
    r.move(book, to: at(10), from: at(80), playing: true, speed: 1)
    let next = recorder()
    let other = PlayingBook(ref: BookRef(libraryId: 2, path: "A/Other"), audioDuration: 50)
    next.open(other, at: at(1, "A/Other/1.mp3"), speed: 1)
    XCTAssertEqual(next.span?.start, .resume)
    clock.advance(20)
    next.close(at: at(21, "A/Other/1.mp3"))
    next.prepareStart(.resume)
    next.open(book, at: at(10), speed: 1)
    XCTAssertEqual(next.span?.start, .resume)
  }

  func testASpanAKillLeftAfterItWasHeardGivesTheNextSpanNothing() {
    let r = recorder()
    r.prepareStart(.movedBack)
    r.open(book, at: at(10), speed: 1)
    clock.advance(5)
    r.keep(at: at(15))
    let next = recorder()
    next.prepareStart(.resume)
    next.open(book, at: at(15), speed: 1)
    XCTAssertEqual(next.span?.start, .resume)
  }

  func testTheFirstOpenRecoversFirst() {
    store.stored = OpenSpan(libraryId: 2, path: "A/Folder", from: at(1), to: at(20), duration: 100, speed: 1,
                            startedAt: clock.now.addingTimeInterval(-60), endedAt: clock.now.addingTimeInterval(-40),
                            start: .resume, baseVersion: 3, id: "left")
    let r = recorder()
    r.open(book, at: at(20), speed: 1)
    XCTAssertEqual(listens.map(\.id), ["left"])
  }

  // base_version on every span: the acknowledged version at close, never below the one it
  // opened on, 0 on a cold start.
  func testBaseVersionIsZeroOnAColdStart() {
    let r = recorder()
    r.open(book, at: at(1), speed: 1)
    clock.advance(5)
    r.close(at: at(6))
    XCTAssertEqual(listens[0].baseVersion, 0)
  }

  func testBaseVersionIsTheAckAtCloseNeverLower() {
    acks.ack(folder, version: 41)
    let r = recorder()
    r.open(book, at: at(1), speed: 1)
    acks.ack(folder, version: 44)  // an answer acknowledged while it played
    clock.advance(5)
    r.close(at: at(6))
    XCTAssertEqual(listens[0].baseVersion, 44)
    acks.ack(folder, version: 40)  // never lowers
    XCTAssertEqual(acks.ackVersion(folder), 44)
  }

  // fe#460: keeps and cuts timed by the wall clock, as the engine's tick does (the loop here stands
  // in for it). An hour back while the book plays on must not stop the keeps until the clock catches
  // up (a kill lost all of it), and cuts nothing: the span stays whole.
  func testABookPlayingOnIsKeptWhateverTheClockDoesAndCutOnlyOnceItCatchesUp() async throws {
    let cuts: [(step: TimeInterval, at: [Double])] =
      [(0, [15, 30, 45, 60]), (3600, [15, 22.5, 37.5, 52.5]), (-3600, [15])]
    for (step, expected) in cuts {
      try await setUp()
      let r = recorder()
      r.open(book, at: at(0), speed: 1)
      var lastKeep = clock.now
      var lastCut = clock.now
      func tick(_ pos: Double) {
        let now = clock.now
        if Spans.due(since: lastKeep, now: now, every: Spans.OPEN_SPAN_KEEP) {
          lastKeep = now
          r.keep(at: at(pos))
        }
        if Spans.cutDue(lastCut: lastCut, now: now) {
          lastCut = now
          r.tick(book, at: at(pos), playing: true, reachable: true, speed: 1)
        }
        XCTAssertLessThan(pos - (store.stored?.to.pos ?? 0), Spans.OPEN_SPAN_KEEP, "clock \(step): kept at \(pos)")
      }
      for i in 1...120 {
        clock.advance(0.5)
        if i == 45 { clock.advance(step) }
        tick(Double(i) * 0.5)
      }
      XCTAssertEqual(listens.map(\.toPos), expected, "clock \(step)")
      if step < 0 {
        // The clock has caught up: the whole span in one cut.
        clock.advance(-step)
        tick(60.5)
        XCTAssertEqual(listens.map { [$0.fromPos, $0.toPos] }, [[0, 15], [15, 60.5]])
      }
      // ISO times compare as text: the server refuses a span that ends before it starts.
      XCTAssertTrue(listens.allSatisfy { $0.endedAt >= $0.startedAt }, "clock \(step): no span runs backwards")
    }
  }

  func testAnIntervalIsDueOnceItPassedOrTheClockWentBack() {
    let since = clock.now
    func due(_ after: TimeInterval) -> Bool { Spans.due(since: since, now: since.addingTimeInterval(after), every: 5) }
    XCTAssertEqual([0, 4.5, 5].map(due), [false, false, true])
    XCTAssertTrue(due(3600), "an hour forward")
    XCTAssertTrue(due(-3600), "an hour back")
    func cutDue(_ after: TimeInterval) -> Bool { Spans.cutDue(lastCut: since, now: since.addingTimeInterval(after)) }
    XCTAssertEqual([-3600, 14.5, 15, 3600].map(cutDue), [false, false, true, true], "a cut waits for a clock set back")
  }
}

final class SpanEventTests: XCTestCase {
  func span(_ change: (inout OpenSpan) -> Void = { _ in }) -> OpenSpan {
    var s = OpenSpan(
      libraryId: 3, path: "Author/Book", from: SpanEnd(pos: 14400, file: "Author/Book/04.mp3", filePos: 812.4),
      to: SpanEnd(pos: 16800, file: "Author/Book/05.mp3", filePos: 1203.9), duration: 61200, speed: 1.2,
      startedAt: ISOTime.parse("2026-10-25T07:00:12.000Z")!, endedAt: ISOTime.parse("2026-10-25T07:33:30.000Z")!,
      start: .resume, baseVersion: 41, id: "e1")
    change(&s)
    return s
  }

  func testSendsBothEndsTheFingerprintTheSpeedAndTheBase() throws {
    let json = try JSONSerialization.jsonObject(with: Wire.encoder.encode(ListeningEvent.listen(Spans.event(span())))) as! [String: Any]
    XCTAssertEqual(json as NSDictionary, [
      "id": "e1", "kind": "listen", "library_id": 3, "path": "Author/Book", "from_pos": 14400, "to_pos": 16800,
      "from_file": "Author/Book/04.mp3", "from_file_pos": 812.4, "to_file": "Author/Book/05.mp3",
      "to_file_pos": 1203.9, "duration": 61200, "playback_speed": 1.2, "started_at": "2026-10-25T07:00:12.000Z",
      "ended_at": "2026-10-25T07:33:30.000Z", "start": "resume", "base_version": 41,
    ] as NSDictionary)
  }

  func testLeavesOutAHalfPairSpeedOneUnknownLengthAndBase() throws {
    let e = Spans.event(span {
      $0.from = SpanEnd(pos: 10)
      $0.to = SpanEnd(pos: 20, file: "x.mp3")
      $0.speed = 1
      $0.duration = 0
      $0.baseVersion = nil
    })
    let json = try JSONSerialization.jsonObject(with: Wire.encoder.encode(e)) as! [String: Any]
    for key in ["from_file", "to_file", "playback_speed", "duration", "base_version"] {
      XCTAssertNil(json[key], key)
    }
  }

  func testIdsAreWhatTheServerTakes() {
    let id = UUID().uuidString
    XCTAssertNotNil(id.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression))
  }

  func testASpanThatMovedNowhereSaysNothingUnlessADeliberateMove() {
    let still: (inout OpenSpan) -> Void = {
      $0.endedAt = $0.startedAt
      $0.to = $0.from
    }
    XCTAssertFalse(Spans.saysSomething(span(still)))
    XCTAssertFalse(Spans.saysSomething(span { still(&$0); $0.start = .continue }))
    XCTAssertTrue(Spans.saysSomething(span { still(&$0); $0.start = .jump }))
    XCTAssertTrue(Spans.saysSomething(span { still(&$0); $0.start = .restart }))
    XCTAssertTrue(Spans.saysSomething(span { still(&$0); $0.start = .stay }))
    XCTAssertTrue(Spans.saysSomething(span()))
    XCTAssertTrue(Spans.isBareMove(span { still(&$0); $0.start = .stay }))
    XCTAssertFalse(Spans.isBareMove(span { $0.start = .stay }))
  }

  // Stay wins (row 9c-2): the start's wire name, which a server without `listening_stay` refuses.
  func testAStayGoesAsStay() throws {
    let e = ListeningEvent.listen(Spans.event(span { $0.start = .stay }))
    let json = try JSONSerialization.jsonObject(with: Wire.encoder.encode(e)) as! [String: Any]
    XCTAssertEqual(json["start"] as? String, "stay")
  }

  func testNeverClaimsMoreThanTheMaximumWallClock() {
    // Timers that stood still: a span open three days.
    let e = Spans.event(span {
      $0.endedAt = $0.startedAt.addingTimeInterval(3 * 24 * 3600)
      $0.from.pos = 0
      $0.to.pos = 600
      $0.speed = 2
    })
    let wall = ISOTime.parse(e.endedAt)!.timeIntervalSince(ISOTime.parse(e.startedAt)!)
    XCTAssertEqual(wall, 300, accuracy: 0.001, "the audio it covered at 2x")
    let long = Spans.event(span {
      $0.endedAt = $0.startedAt.addingTimeInterval(3 * 24 * 3600)
      $0.from.pos = 0
      $0.to.pos = 200_000
    })
    let w2 = ISOTime.parse(long.endedAt)!.timeIntervalSince(ISOTime.parse(long.startedAt)!)
    XCTAssertEqual(w2, Spans.MAX_EVENT_SPAN, accuracy: 0.001)
  }

  // listening-outbox.test.ts "a place that is not a number is never enqueued".
  func testANumberThatIsNotOneIsNotFinite() {
    XCTAssertFalse(ListeningEvent.listen(Spans.event(span { $0.to.pos = .nan })).isFinite)
    var e = Spans.event(span())
    e.toFilePos = .infinity
    XCTAssertFalse(ListeningEvent.listen(e).isFinite)
    XCTAssertTrue(ListeningEvent.listen(Spans.event(span())).isFinite)
  }
}
