// Ported from src/playback/listening-outbox.test.ts (flushOutbox, giving up, the server clock,
// keptMine) and src/playback/place-reconcile.test.ts (offerOf, OFFER_REPEAT_MS).
import XCTest

@testable import WatchCore

let deviceId = "watch-device"

func listen(_ id: String, endedAt: String = "2026-10-25T07:33:30.000Z", lib: Int = 3, path: String = "Author/Book",
            start: ListeningStart = .resume)
  -> ListeningEvent
{
  .listen(SpanEvent(id: id, libraryId: lib, path: path, fromPos: 14400, toPos: 16800, duration: 61200,
                    startedAt: "2026-10-25T07:00:12.000Z", endedAt: endedAt, start: start, baseVersion: 41))
}

/// A transport that answers with `respond` and records every body it was sent.
final class FakeTransport: ListeningSyncTransport {
  var bodies: [SyncRequest] = []
  var respond: (SyncRequest) throws -> SyncResponse

  init(_ respond: @escaping (SyncRequest) throws -> SyncResponse = { answer($0) }) { self.respond = respond }

  func syncListening(_ request: SyncRequest) async throws -> SyncResponse {
    bodies.append(request)
    return try respond(request)
  }
}

struct NoAnswer: Error {}

/// A transport that holds each request until the test lets it go.
@MainActor
final class HeldTransport: ListeningSyncTransport {
  var bodies: [SyncRequest] = []
  private var held: [CheckedContinuation<SyncResponse, Error>] = []

  func syncListening(_ request: SyncRequest) async throws -> SyncResponse {
    bodies.append(request)
    return try await withCheckedThrowingContinuation { held.append($0) }
  }

  /// Until a request has come in.
  func requestArrives() async {
    while held.isEmpty { await Task.yield() }
  }

  func reply(_ r: SyncResponse) { held.removeFirst().resume(returning: r) }
  func refuse(_ e: Error) { held.removeFirst().resume(throwing: e) }
}

func answer(_ body: SyncRequest, serverTime: String = "2026-10-25T07:41:03.480Z",
            status: (ListeningEvent) -> SyncResult? = { _ in nil }, progress: [ProgressRow] = []) -> SyncResponse
{
  SyncResponse(serverTime: serverTime,
               results: body.events.map { status($0) ?? SyncResult(id: $0.id, status: "applied") },
               progress: progress)
}

func row(lib: Int = 3, path: String = "Author/Book", version: Int, device: String? = deviceId) -> ProgressRow {
  ProgressRow(libraryId: lib, path: path, position: 16800, duration: 61200, finished: false, playbackSpeed: 1,
           version: version, deviceId: device, updatedAt: "2026-10-25T07:33:30.000Z")
}

@MainActor
final class OutboxTests: XCTestCase {
  var clock: Clock!
  var acks: AckStore!

  override func setUp() async throws {
    clock = Clock("2026-10-25T08:00:00.000Z")
    acks = AckStore(url: nil)
  }

  func outbox(_ dir: URL? = nil) -> Outbox {
    Outbox(directory: dir, acks: acks, deviceId: deviceId, clock: { [unowned self] in clock.now })
  }

  private func cut(_ id: String, from: Double, to: Double, at: String, start: ListeningStart = .resume) -> ListeningEvent {
    .listen(SpanEvent(id: id, libraryId: 3, path: "Author/Book", fromPos: from, toPos: to,
                      toFile: "b.mp3", toFilePos: 20, playbackSpeed: 1.25, startedAt: at, endedAt: at, start: start))
  }

  private func sentBooks(in dir: URL) throws -> Set<String> {
    let data = try Data(contentsOf: dir.appendingPathComponent("sent-places.json"))
    let document = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    return Set(try XCTUnwrap(document["books"] as? [String: Any]).keys)
  }

  func testCutsWriteOnlyTheirOwnFileAndIgnoreTheUnshippedSyncStateField() async throws {
    let dir = try tempDir(self)
    let state = dir.appendingPathComponent("sync-state.json")
    let legacy = Data(#"{ "failed": [], "clockSkewMs": 1250, "sentPlaces": {"accountId":"a","books":{"3\u0000old":{"position":42,"at":0}},"removed":[]} }"#.utf8)
    try legacy.write(to: state)
    let box = outbox(dir)
    let places = PlaceStore(url: nil)
    box.restorePlaces(for: "a", into: places)
    XCTAssertNil(places.place(BookRef(libraryId: 3, path: "old")))
    XCTAssertTrue(try sentBooks(in: dir).isEmpty)
    XCTAssertEqual(box.state.clockSkewMs, 1250)
    box.append([cut("first", from: 600, to: 625.48, at: "2026-10-25T07:33:15Z")])
    let last = cut("last", from: 625.48, to: 640.73, at: "2026-10-25T07:33:30Z")
    box.append([last])
    XCTAssertEqual(try sentBooks(in: dir), [last.ref.key])
    XCTAssertEqual(try Data(contentsOf: state), legacy, "even the original whitespace survives the cuts")
    await box.flush(via: FakeTransport())
    let written = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: state)) as? [String: Any])
    XCTAssertNil(written["sentPlaces"])

    let file = dir.appendingPathComponent("sent-places.json")
    try lock(file)
    let next = outbox(dir)
    try unlock(file)
    next.reload()
    next.restorePlaces(for: "a", into: places)
    XCTAssertEqual(places.place(last.ref)?.position, 640.73)
  }

  func testRelaunchTakesTheServerRowWhenThePlaceQueueAndSentCutWritesAllFail() async throws {
    let dir = try tempDir(self)
    let url = dir.appendingPathComponent("places.json")
    let heard = cut("heard", from: 625.48, to: 640.73, at: "2026-10-25T07:33:30Z")
    let stale = LocalPlace(position: 571.945, at: ISOTime.parse("2026-10-25T07:32:00Z")!)
    let places = PlaceStore(url: url)
    places.set(heard.ref, stale)
    let box = outbox(dir)
    box.restorePlaces(for: "a", into: places)
    let reopen = try sealed(dir)
    box.append([heard])
    places.set(heard.ref, LocalPlace(position: 640.73, at: try XCTUnwrap(heard.time)))
    var own = row(version: 29)
    own.position = 640.73
    let server = FakeTransport { answer($0, progress: [own]) }
    await box.flush(via: server)
    XCTAssertEqual(server.bodies.first?.events, [heard])
    reopen()

    let restored = PlaceStore(url: url)
    outbox(dir).restorePlaces(for: "a", into: restored)
    XCTAssertEqual(restored.place(heard.ref), stale)
    for ack in [25, 29] {
      let plan = Resume.plan(local: restored.place(heard.ref), row: own, deviceId: deviceId, ackVersion: ack, timeline: book1800)
      XCTAssertTrue(plan.tookRow)
      XCTAssertEqual(plan.position, 640.73)
    }
  }

  func testOfflineRelaunchRecoversTheSentCutAfterAPlaceWriteFails() async throws {
    let dir = try tempDir(self)
    let placeDir = try tempDir(self)
    let url = placeDir.appendingPathComponent("places.json")
    let heard = cut("heard", from: 625.48, to: 640.73, at: "2026-10-25T07:33:30Z")
    let stale = LocalPlace(position: 571.945, at: ISOTime.parse("2026-10-25T07:32:00Z")!)
    let latest = LocalPlace(position: 640.73, file: "b.mp3", filePos: 20, at: try XCTUnwrap(heard.time), speed: 1.25)
    let places = PlaceStore(url: url)
    places.set(heard.ref, stale)
    let box = outbox(dir)
    box.restorePlaces(for: "a", into: places)
    let reopen = try sealed(placeDir)
    box.append([heard])
    places.set(heard.ref, latest)
    let server = FakeTransport()
    await box.flush(via: server)
    XCTAssertEqual(server.bodies.first?.events, [heard])
    XCTAssertTrue(box.events.isEmpty)
    reopen()

    let restored = PlaceStore(url: url)
    XCTAssertEqual(restored.place(heard.ref), stale)
    let next = outbox(dir)
    // An older open span can be recovered again before the launch restores places.
    next.restorePlaces(for: "a", into: restored) {
      next.append([cut("old", from: 550, to: 571.945, at: "2026-10-25T07:32:00Z")])
      return nil
    }
    XCTAssertEqual(restored.place(heard.ref), latest)
    let plan = Resume.plan(local: restored.place(heard.ref), row: nil, deviceId: deviceId, ackVersion: 25, timeline: book1800)
    XCTAssertEqual(plan.position, 640.73)
    XCTAssertEqual(plan.filePos, 20)
    var own = row(version: 29)
    own.position = 300
    own.updatedAt = "2026-10-25T07:32:00Z"
    XCTAssertEqual(Resume.plan(local: restored.place(heard.ref), row: own, deviceId: deviceId, ackVersion: 25, timeline: book1800), plan)
    own.updatedAt = "2026-10-25T07:35:00Z"
    let rewind = Resume.plan(local: restored.place(heard.ref), row: own, deviceId: deviceId, ackVersion: 25, timeline: book1800)
    XCTAssertTrue(rewind.tookRow)
    XCTAssertEqual(rewind.position, 300)
  }

  // fe#459: a file left by another account (its removal failed) neither lends its places nor stops
  // this account's queue from giving back its own, and is written over.
  func testAnotherAccountsRecordsCountAsNone() throws {
    let dir = try tempDir(self)
    let first = outbox(dir)
    first.restorePlaces(for: "a", into: PlaceStore(url: nil))
    first.append([listen("theirs", path: "Their book")])
    let theirs = try Data(contentsOf: dir.appendingPathComponent("sent-places.json"))
    first.discardAll()
    let heard = cut("heard", from: 625.48, to: 640.73, at: "2026-10-25T07:33:30Z")
    outbox(dir).append([heard])
    try theirs.write(to: dir.appendingPathComponent("sent-places.json"))

    let places = PlaceStore(url: nil)
    outbox(dir).restorePlaces(for: "b", into: places)
    XCTAssertEqual(places.place(heard.ref)?.position, 640.73)
    XCTAssertNil(places.place(listen("theirs", path: "Their book").ref))
    XCTAssertEqual(try sentBooks(in: dir), [heard.ref.key])
  }

  // fe#459: the outbox could be neither read nor moved at launch, and reads again as the open span
  // is recovered. Its events join before the span's, and their own order still stands (the clock
  // went back between the two cuts).
  func testAQueueJoiningAsTheSpanIsRecoveredKeepsItsOrder() throws {
    let dir = try tempDir(self)
    let first = outbox(dir)
    first.append([listen("set aside", path: "Another book")])
    try FileManager.default.moveItem(at: dir.appendingPathComponent("outbox.json"),
                                     to: dir.appendingPathComponent("outbox-unread-1.json"))
    let heard = cut("heard", from: 600, to: 640, at: "2026-10-25T07:40:00Z")
    let rewind = cut("rewind", from: 300, to: 300, at: "2026-10-25T07:35:00Z", start: .movedBack)
    first.append([heard, rewind])
    let main = dir.appendingPathComponent("outbox.json")
    try JSONEncoder().encode([heard, rewind]).write(to: main)
    try lock(main)
    let reopen = try sealed(dir)
    let next = outbox(dir)
    XCTAssertEqual(next.unsentCount, 1)
    reopen()
    try unlock(main)
    let places = PlaceStore(url: nil)
    next.restorePlaces(for: "a", into: places) {
      next.append([listen("span", path: "A third book")])
      return nil
    }
    XCTAssertEqual(next.unsentCount, 4)
    XCTAssertEqual(places.place(heard.ref)?.position, 300)
  }

  func testRecoveryUsesOutboxOrderAcrossAClockChangeAndIgnoresAnEmptyResume() throws {
    let dir = try tempDir(self)
    let heard = cut("heard", from: 600, to: 640, at: "2026-10-25T07:40:00Z")
    let rewind = cut("rewind", from: 300, to: 300, at: "2026-10-25T07:35:00Z", start: .movedBack)
    let empty = cut("empty", from: 100, to: 100.2, at: "2026-10-25T07:50:00Z")
    let other = listen("other", path: "Another book")
    // On upgrade the outbox can hold cuts, with no sent places in the previous sync state.
    try Data(#"{"failed":[],"clockSkewMs":1250}"#.utf8).write(to: dir.appendingPathComponent("sync-state.json"))
    outbox(dir).append([heard, other, rewind, empty])
    let next = outbox(dir)
    let places = PlaceStore(url: nil)
    let newer = LocalPlace(position: 42, at: clock.now)
    places.set(other.ref, newer)
    next.restorePlaces(for: "a", into: places) {
      next.append([cut("old", from: 550, to: 571.945, at: "2026-10-25T07:32:00Z")])
      return nil
    }
    XCTAssertEqual(places.place(heard.ref), LocalPlace(position: 300, file: "b.mp3", filePos: 20,
                                                       at: try XCTUnwrap(rewind.time), speed: 1.25))
    XCTAssertEqual(places.place(other.ref), newer)
    XCTAssertEqual(next.state.clockSkewMs, 1250)
  }

  func testBackgroundUploadHasARecoverableCutBeforeItsAnswerEvenIfTheOutboxWriteFails() throws {
    let dir = try tempDir(self)
    let box = outbox(dir)
    box.restorePlaces(for: "a", into: PlaceStore(url: nil))
    // A directory at the file's path refuses the atomic replacement.
    let queue = dir.appendingPathComponent("outbox.json")
    try FileManager.default.createDirectory(at: queue, withIntermediateDirectories: false)
    try Data().write(to: queue.appendingPathComponent("block"))
    let heard = cut("heard", from: 625.48, to: 640.73, at: "2026-10-25T07:33:30Z")
    box.append([heard])
    XCTAssertEqual(box.backgroundBody()?.events, [heard])
    let next = outbox(dir)
    XCTAssertTrue(next.events.isEmpty)
    let places = PlaceStore(url: nil)
    next.restorePlaces(for: "a", into: places)
    XCTAssertEqual(places.place(heard.ref)?.position, 640.73)
  }

  func testAnAnsweredCutRetriesItsFailedSentPlaceWrite() async throws {
    let dir = try tempDir(self)
    let box = outbox(dir)
    let heard = listen("heard")
    box.restorePlaces(for: "a", into: PlaceStore(url: nil))
    let reopen = try sealed(dir)
    box.append([heard])
    reopen()
    await box.flush(via: FakeTransport())

    let next = outbox(dir)
    XCTAssertTrue(next.events.isEmpty)
    let places = PlaceStore(url: nil)
    next.restorePlaces(for: "a", into: places)
    XCTAssertEqual(places.place(heard.ref)?.position, 16800)
  }

  func testRemovingABookForgetsItsPlaceEvenWhileItsListeningWaits() async throws {
    let dir = try tempDir(self)
    let box = outbox(dir)
    let removed = listen("old")
    let kept = listen("keep", path: "Another book")
    box.restorePlaces(for: "a", into: PlaceStore(url: nil))
    box.append([removed, kept])
    box.forgetPlace(removed.ref)
    let next = outbox(dir)
    let places = PlaceStore(url: nil)
    next.restorePlaces(for: "a", into: places)
    XCTAssertEqual(next.events, [removed, kept])
    XCTAssertNil(places.place(removed.ref))
    XCTAssertEqual(places.place(kept.ref)?.position, 16800)
    await next.flush(via: FakeTransport())
    XCTAssertEqual(try sentBooks(in: dir), [kept.ref.key], "the removal marker goes with the queued listening")
    next.append([listen("waiting", path: "Another book")])
    next.discardAll()
    XCTAssertFalse(FileManager.default.fileExists(atPath: dir.appendingPathComponent("sent-places.json").path))
    let signedInAgain = PlaceStore(url: nil)
    outbox(dir).restorePlaces(for: "a", into: signedInAgain)
    XCTAssertNil(signedInAgain.place(kept.ref))
  }

  func testAQueueWriteFailureKeepsTheRemovalMarkerForTheOldQueueOnDisk() async throws {
    let dir = try tempDir(self)
    let box = outbox(dir)
    let removed = listen("old")
    box.restorePlaces(for: "a", into: PlaceStore(url: nil))
    box.append([removed])
    box.forgetPlace(removed.ref)
    // Block replacement of just the queue file. Put its old bytes back for the relaunch.
    let queue = dir.appendingPathComponent("outbox.json")
    let old = try Data(contentsOf: queue)
    try FileManager.default.removeItem(at: queue)
    try FileManager.default.createDirectory(at: queue, withIntermediateDirectories: false)
    try Data().write(to: queue.appendingPathComponent("block"))
    await box.flush(via: FakeTransport())
    XCTAssertTrue(box.events.isEmpty)
    try FileManager.default.removeItem(at: queue)
    try old.write(to: queue)
    let next = outbox(dir)
    let places = PlaceStore(url: nil)
    next.restorePlaces(for: "a", into: places)
    XCTAssertEqual(next.events, [removed])
    XCTAssertNil(places.place(removed.ref))
    await next.flush(via: FakeTransport())
    XCTAssertTrue(try sentBooks(in: dir).isEmpty)
  }

  // MARK: - Kill and relaunch (fe#460, Wear's JsonFileTest and OutboxTest cases)

  /// One launch's stores: the outbox and places on disk in `dir` (places.json in `placeDir` when
  /// given), the open span in `store` (the span file). A new one over the same is the relaunch.
  /// `retires` false: the outbox is never told places.json holds its places, so a sent cut's
  /// record stays and the order alone decides (as on a disk that refuses places.json).
  private struct Launch {
    let outbox: Outbox
    let places: PlaceStore
    let spans: SpanRecorder
  }

  private func launch(_ dir: URL, _ store: MemorySpanStore, placeDir: URL? = nil, retires: Bool = true) -> Launch {
    let box = outbox(dir)
    let places = PlaceStore(url: (placeDir ?? dir).appendingPathComponent("places.json"))
    if retires { box.placesSaved = { places.saved } }
    let spans = SpanRecorder(store: store, acks: acks, clock: { [unowned self] in clock.now },
                             emit: { box.append($0) }, mark: { box.mark($0) })
    return Launch(outbox: box, places: places, spans: spans)
  }

  /// The launch's recovery, as AppModel runs it.
  private func recover(_ l: Launch) {
    l.outbox.restorePlaces(for: "a", into: l.places, recoverSpan: l.spans.recover)
  }

  /// What the engine does every 5 s while playing: keep the span (and cut it on `cut`), then
  /// save the place (`WatchAudioEngine.tick`).
  private func play(_ l: Launch, to pos: Double, cut: Bool = false, reachable: Bool = true) {
    clock.advance(5)
    l.spans.keep(at: at(pos))
    if cut { l.spans.tick(book, at: at(pos), playing: true, reachable: reachable, speed: 1) }
    l.places.set(folder, LocalPlace(at(pos), at: clock.now, speed: 1))
  }

  private func answerAll(_ box: Outbox) {
    let sent = box.events
    box.apply(answer(SyncRequest(deviceId: deviceId, events: sent)), sent: sent, sentAt: nil, answeredAt: nil, tookStay: false)
    XCTAssertTrue(box.events.isEmpty)
  }

  // A book removed while its old listening waits, downloaded again and played: its span follows
  // the removal's marker, so a kill before the first cut resumes where it was heard (and the
  // marker, which drops a removed book's place, does not drop this one).
  func testABookDownloadedAgainKeepsItsPlaceThroughAKillBeforeItsFirstCut() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    play(first, to: 10, cut: true)
    clock.advance(2)
    first.spans.close(at: at(12))
    first.places.set(folder, LocalPlace(at(12), at: clock.now, speed: 1))
    // Removed (AppModel's willRemove), its listening still waiting, then downloaded again.
    first.places.remove(folder)
    first.outbox.forgetPlace(folder)
    first.spans.open(book, at: at(60), speed: 1)
    play(first, to: 65)
    play(first, to: 70)
    for n in 1...2 {
      let next = launch(dir, store)
      recover(next)
      XCTAssertEqual(next.places.place(folder)?.position, 70, "launch \(n)")
    }
  }

  // fe#459: the speed changed, playing or paused, stands through a kill right behind it, whichever
  // way the cut's own time was rounded to the millisecond (`WatchAudioEngine.setRate`).
  func testASpeedChangeStandsThroughAKillRightBehindIt() throws {
    for playing in [true, false] {
      for fraction in [0.0, 0.0002, 0.0005, 0.0008] {
        let dir = try tempDir(self)
        let store = MemorySpanStore()
        let first = launch(dir, store)
        recover(first)
        first.spans.open(book, at: at(0), speed: 1)
        play(first, to: 5)
        clock.advance(2 + fraction)
        if playing {
          first.spans.cut(book, at: at(7), playing: true, speed: 2)
        } else {
          first.spans.close(at: at(7))
        }
        first.places.set(folder, LocalPlace(at(7), at: clock.now, speed: 2))
        let next = launch(dir, store)
        recover(next)
        XCTAssertEqual(next.places.place(folder)?.position, 7, "playing \(playing), +\(fraction)")
        XCTAssertEqual(next.places.place(folder)?.speed, 2, "playing \(playing), +\(fraction)")
      }
    }
  }

  // A finished server row taken at play forgets the old place (a marker) and the book starts
  // again; a kill before the restart's first cut resumes where the restart was heard.
  func testARestartAfterAFinishedRowKeepsItsPlaceThroughAKillBeforeItsFirstCut() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store)
    recover(first)
    first.spans.open(book, at: at(80), speed: 1)
    play(first, to: 85)
    first.spans.close(at: at(85))
    // AppModel.play's order: the marker, then the load at 0.
    first.outbox.forgetPlace(folder)
    first.spans.prepareStart(.restart, unfinish: true)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    play(first, to: 10)
    let next = launch(dir, store)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 10)
  }

  // The same restart killed before its first keep (it moved nowhere yet): its move still follows
  // the marker, as on Wear (DurableRateTest's twin), so it starts again at 0.
  func testARestartKilledBeforeItsFirstKeepStillFollowsTheMarker() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store)
    recover(first)
    first.spans.open(book, at: at(80), speed: 1)
    play(first, to: 85)
    first.spans.close(at: at(85))
    first.outbox.forgetPlace(folder)
    first.spans.prepareStart(.restart, unfinish: true)
    first.spans.open(book, at: at(0), speed: 1)
    let next = launch(dir, store)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 0)
  }

  // The cut left the queue (answered), then the wall clock went back: the next span follows that
  // cut's record, so a kill before the next cut resumes at its last keep.
  func testAWallClockSetBackAfterAnAnsweredCutDoesNotHideTheNextSpan() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store, retires: false)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    play(first, to: 10, cut: true)
    answerAll(first.outbox)
    clock.advance(-3600)
    play(first, to: 15)
    play(first, to: 20)
    let next = launch(dir, store, retires: false)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 20)
  }

  /// Play on as the engine's tick does, every 5 s, its keep and cut by `Spans.due` and `Spans.cutDue`.
  @MainActor
  private final class Playing {
    private let l: Launch
    private let clock: Clock
    private var pos: Double
    private var lastKeep: Date
    private var lastCut: Date

    init(_ l: Launch, from pos: Double, clock: Clock) {
      self.l = l
      self.clock = clock
      self.pos = pos
      lastKeep = clock.now
      lastCut = clock.now
    }

    func to(_ end: Double, reachable: Bool = true) {
      while pos < end {
        pos += 5
        clock.advance(5)
        var moved = false
        if Spans.due(since: lastKeep, now: clock.now, every: Spans.OPEN_SPAN_KEEP) {
          lastKeep = clock.now
          l.spans.keep(at: at(pos))
          moved = true
        }
        if Spans.cutDue(lastCut: lastCut, now: clock.now) {
          lastCut = clock.now
          l.spans.tick(book, at: at(pos), playing: true, reachable: reachable, speed: 1)
          moved = true
        }
        if moved { l.places.set(folder, LocalPlace(at(pos), at: clock.now, speed: 1)) }
      }
    }
  }

  private func spanEvents(_ box: Outbox) -> [SpanEvent] {
    box.events.compactMap { if case .listen(let e) = $0 { return e } else { return nil } }
  }

  // The clock set back an hour just after an answered cut, the book playing on online: no cut, and a
  // kill resumes offline at the last keep, also over the row the watch kept of that cut (its own, at
  // the version it acknowledged, dated on the clock before the step).
  func testAKillWhileTheClockReadsBehindResumesAtTheNewestKeep() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    let playing = Playing(first, from: 0, clock: clock)
    playing.to(15)
    let cut = try XCTUnwrap(spanEvents(first.outbox).first)
    answerAll(first.outbox)
    clock.advance(-3600)
    playing.to(75)
    XCTAssertTrue(first.outbox.events.isEmpty, "no cut")
    let next = launch(dir, store)
    recover(next)
    let place = try XCTUnwrap(next.places.place(folder))
    XCTAssertEqual(place.position, 75)
    XCTAssertEqual(spanEvents(next.outbox).map { [$0.fromPos, $0.toPos] }, [[15, 75]], "one span, whole")
    let row = ProgressRow(libraryId: folder.libraryId, path: folder.path, position: 15, duration: 3600, finished: false,
                          version: 6, deviceId: deviceId, updatedAt: cut.endedAt,
                          lastSpan: LastSpan(endedAt: cut.endedAt, toPos: 15))
    let timeline = Timeline(book: makeBook(duration: 3600))
    let plan = Resume.plan(local: place, row: row, deviceId: deviceId, ackVersion: 6, timeline: timeline,
                           waiting: next.outbox.events)
    XCTAssertEqual(plan.position, 75)
    XCTAssertFalse(plan.tookRow)
  }

  // A jump, the clock set back within 15 s of it, a little heard online, then offline to a pause: one
  // event, ending at the last place. Cut at the step, the first part ended on the later clock, and
  // the server (which orders a batch by its ends) left the book there.
  func testAJumpThenAClockSetBackIsOneEventEndingAtTheLastPlace() throws {
    let l = launch(try tempDir(self), MemorySpanStore())
    recover(l)
    l.spans.open(book, at: at(0), speed: 1)
    Playing(l, from: 0, clock: clock).to(10)
    l.spans.move(book, to: at(1000), from: at(10), playing: true, speed: 1)
    answerAll(l.outbox)
    let playing = Playing(l, from: 1000, clock: clock)
    playing.to(1010)
    clock.advance(-3600)
    playing.to(1020)
    playing.to(1080, reachable: false)
    l.spans.close(at: at(1080))
    let events = spanEvents(l.outbox)
    XCTAssertEqual(events.map { [$0.fromPos, $0.toPos] }, [[1000, 1080]])
    XCTAssertEqual(events.first?.start, .jump)
    XCTAssertEqual(l.places.place(folder)?.position, 1080)
  }

  // A pause answered, the wall clock set back two hours, then half an hour played offline (no
  // cut): a kill resumes where play went on, not at the pause.
  func testAWallClockSetBackAfterAnAnsweredPauseResumesWherePlayWentOn() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store, retires: false)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    first.spans.close(at: at(5))
    answerAll(first.outbox)
    clock.advance(-7200)
    first.spans.open(book, at: at(5), speed: 1)
    clock.advance(1795)
    play(first, to: 1805, cut: true, reachable: false)
    let next = launch(dir, store, retires: false)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 1805)
  }

  // The span a failed removal left before the book was removed is not the new download's: it
  // opened before the marker, so the marker still refuses it.
  func testASpanFromBeforeTheRemovalStaysForgotten() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    let stale = try XCTUnwrap(store.stored)
    first.spans.close(at: at(5))
    first.places.remove(folder)
    first.outbox.forgetPlace(folder)
    store.stored = stale
    let next = launch(dir, store)
    recover(next)
    XCTAssertNil(next.places.place(folder))
  }

  // places.json's removal fails (a full disk) while the marker lands: a kill then must not bring
  // the removed book's old place back, even once the old listening has gone (the marker waits for
  // places.json too).
  func testARemovalAFullDiskHeldBackBringsNoOldPlaceBackAfterAKill() async throws {
    let dir = try tempDir(self)
    let placeDir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store, placeDir: placeDir)
    recover(first)
    first.outbox.append([listen("old", lib: folder.libraryId, path: folder.path)])
    first.places.set(folder, LocalPlace(position: 16800, at: clock.now))
    let reopen = try sealed(placeDir)
    first.places.remove(folder)
    first.outbox.forgetPlace(folder)
    await first.outbox.flush(via: FakeTransport())
    XCTAssertTrue(first.outbox.events.isEmpty)
    XCTAssertEqual(try sentBooks(in: dir), [folder.key])
    reopen()
    let placesFile = placeDir.appendingPathComponent("places.json")
    XCTAssertEqual(PlaceStore(url: placesFile).place(folder)?.position, 16800)
    let next = launch(dir, store, placeDir: placeDir)
    recover(next)
    XCTAssertNil(next.places.place(folder))
    XCTAssertNil(PlaceStore(url: placesFile).place(folder), "written")
  }

  // A cut's record retires once its listening has left the outbox and places.json holds its
  // place; while places.json can't be written, the record stays and brings the place back.
  func testACutsRecordRetiresOnceItsPlaceIsSavedAndStaysWhileItIsNot() async throws {
    let dir = try tempDir(self)
    let placeDir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store, placeDir: placeDir)
    recover(first)
    let heard = listen("heard", lib: folder.libraryId, path: folder.path)
    let reopen = try sealed(placeDir)
    first.outbox.append([heard])
    first.places.set(folder, LocalPlace(position: 16800, at: clock.now))
    await first.outbox.flush(via: FakeTransport())
    XCTAssertEqual(try sentBooks(in: dir), [folder.key])
    reopen()
    let next = launch(dir, store, placeDir: placeDir)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 16800)
    XCTAssertTrue(try sentBooks(in: dir).isEmpty, "written at the launch, so retired")
    // And during a run: the next cut's record goes with its answer.
    next.outbox.append([listen("next", lib: folder.libraryId, path: folder.path)])
    XCTAssertEqual(try sentBooks(in: dir), [folder.key])
    await next.outbox.flush(via: FakeTransport())
    XCTAssertTrue(try sentBooks(in: dir).isEmpty)
  }

  // A resume record an earlier version kept (no ids) still reads: its removal holds over the
  // queued listening, and its cut restores the place.
  func testARecordKeptBeforeTheIdsStillReads() throws {
    let dir = try tempDir(self)
    let old = listen("old")
    outbox(dir).append([old])
    let other = BookRef(libraryId: 3, path: "Another book")
    let document: [String: Any] = [
      "accountId": "a",
      "books": [old.ref.key: ["removed": [String: Any]()], other.key: ["heard": ["place": ["position": 42, "at": 0]]]],
    ]
    try JSONSerialization.data(withJSONObject: document).write(to: dir.appendingPathComponent("sent-places.json"))
    let places = PlaceStore(url: nil)
    outbox(dir).restorePlaces(for: "a", into: places)
    XCTAssertNil(places.place(old.ref))
    XCTAssertEqual(places.place(other)?.position, 42)
    XCTAssertEqual(try sentBooks(in: dir), [old.ref.key, other.key])
  }

  // An earlier version's marker (no id) leaves places.json as that version did: a span opened
  // after it has no id to follow it by, so dropping the place would lose what was heard since.
  func testAMarkerKeptBeforeTheIdsLeavesThePlace() throws {
    let dir = try tempDir(self)
    let old = listen("old")
    outbox(dir).append([old])
    let document: [String: Any] = ["accountId": "a", "books": [old.ref.key: ["removed": [String: Any]()]]]
    try JSONSerialization.data(withJSONObject: document).write(to: dir.appendingPathComponent("sent-places.json"))
    let places = PlaceStore(url: nil)
    let heard = LocalPlace(position: 300, at: clock.now)
    places.set(old.ref, heard)
    outbox(dir).restorePlaces(for: "a", into: places)
    XCTAssertEqual(places.place(old.ref), heard)
  }

  // That marker, then the book played by this version, places.json refused (a full disk): the span
  // follows the marker all the same.
  func testASpanOpenedAfterAMarkerKeptBeforeTheIdsKeepsItsPlace() throws {
    let dir = try tempDir(self)
    let placeDir = try tempDir(self)
    let store = MemorySpanStore()
    outbox(dir).append([listen("old", lib: folder.libraryId, path: folder.path)])
    let document: [String: Any] = ["accountId": "a", "books": [folder.key: ["removed": [String: Any]()]]]
    try JSONSerialization.data(withJSONObject: document).write(to: dir.appendingPathComponent("sent-places.json"))
    let first = launch(dir, store, placeDir: placeDir)
    recover(first)
    let reopen = try sealed(placeDir)
    first.spans.open(book, at: at(100), speed: 1)
    play(first, to: 105)
    play(first, to: 110)
    reopen()
    let next = launch(dir, store, placeDir: placeDir)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 110)
  }

  /// A run whose queue and span file stop at a cut (10) and the span after it (kept at 15): what a
  /// disk refusing outbox.json leaves while sent-places.json still lands. `later` goes on from 15.
  private func stuckAfterACut(_ dir: URL, _ store: MemorySpanStore, later: (Launch) throws -> Void) throws {
    let first = launch(dir, store)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    play(first, to: 10, cut: true)
    play(first, to: 15)
    let files = ["outbox.json", "places.json"].map(dir.appendingPathComponent)
    let kept = try files.map { try Data(contentsOf: $0) }
    let span = try XCTUnwrap(store.stored)
    try later(first)
    for (file, data) in zip(files, kept) { try data.write(to: file) }
    store.stored = span
  }

  // The span left follows a cut the old queue still holds, but the records kept since are newer.
  func testASpanLeftBehindByAFailedQueueNeverBeatsALaterCut() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    try stuckAfterACut(dir, store) { first in
      for pos in stride(from: 20.0, through: 60, by: 5) { play(first, to: pos, cut: true) }
    }
    let next = launch(dir, store)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 60)
  }

  func testASpanLeftBehindByAFailedQueueNeverBeatsItsOwnClose() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    try stuckAfterACut(dir, store) { first in
      clock.advance(3)
      first.spans.close(at: at(18))
    }
    let next = launch(dir, store)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 18)
  }

  func testASpanLeftBehindByAFailedQueueBringsNoRemovedBookBack() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    try stuckAfterACut(dir, store) { first in
      first.spans.close(at: at(15))
      first.places.remove(folder)
      first.outbox.forgetPlace(folder)
    }
    let next = launch(dir, store)
    recover(next)
    XCTAssertNil(next.places.place(folder))
  }

  // sent-places.json stopped at a cut the queue still holds, then the clock went back: the queue's
  // last cut is the newer one, and the span follows that.
  func testASpanFollowsTheQueuesLastCutWhenTheRecordKeptFellBehind() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    play(first, to: 10, cut: true)
    let files = ["sent-places.json", "places.json"].map(dir.appendingPathComponent)
    let behind = try files.map { try Data(contentsOf: $0) }
    first.spans.close(at: at(10))
    clock.advance(-3600)
    first.spans.open(book, at: at(10), speed: 1)
    play(first, to: 15, cut: true)
    play(first, to: 20)
    for (file, data) in zip(files, behind) { try data.write(to: file) }
    let next = launch(dir, store)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 20)
  }

  // A kill between the two files of a downloaded book's first cut: the queue holds it, the marker
  // is not replaced yet. The span in its file, closed into that cut, still follows the marker.
  func testAKillBetweenTheFirstCutAndItsRecordKeepsThePlace() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let sent = dir.appendingPathComponent("sent-places.json")
    let first = launch(dir, store)
    recover(first)
    first.outbox.append([listen("old", lib: folder.libraryId, path: folder.path)])
    first.outbox.forgetPlace(folder)
    let marker = try Data(contentsOf: sent)
    first.spans.open(book, at: at(100), speed: 1)
    play(first, to: 105)
    let span = try XCTUnwrap(store.stored)
    clock.advance(5)
    first.spans.close(at: at(110))
    try marker.write(to: sent)
    store.stored = span
    let next = launch(dir, store)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 110)
  }

  // The same at the book's end: the finish the queue holds behind that span replaces the marker, not
  // the span's own place.
  func testAKillBetweenTheFinishAndItsRecordReplacesTheMarker() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let sent = dir.appendingPathComponent("sent-places.json")
    let first = launch(dir, store)
    recover(first)
    first.outbox.append([listen("old", lib: folder.libraryId, path: folder.path)])
    first.outbox.forgetPlace(folder)
    let marker = try Data(contentsOf: sent)
    first.spans.open(book, at: at(100), speed: 1)
    play(first, to: 105)
    let span = try XCTUnwrap(store.stored)
    clock.advance(5)
    first.spans.finish(book, at: at(110))
    try marker.write(to: sent)
    store.stored = span
    let next = launch(dir, store)
    recover(next)
    let document = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: sent)) as? [String: Any])
    let record = (document["books"] as? [String: Any])?[folder.key] as? [String: Any]
    XCTAssertNotNil(record?["finished"])
  }

  // sent-places.json never took the first cuts after a removal (its writes failed), the queue did:
  // they came after the last listening the marker covers, so the marker drops no place, with the
  // span open or paused.
  func testAMarkerItsFileNeverReplacedDropsNoPlaceTheQueueHeardSince() throws {
    for paused in [false, true] {
      let dir = try tempDir(self)
      let store = MemorySpanStore()
      let sent = dir.appendingPathComponent("sent-places.json")
      let first = launch(dir, store)
      recover(first)
      first.outbox.append([listen("old", lib: folder.libraryId, path: folder.path)])
      first.outbox.forgetPlace(folder)
      let marker = try Data(contentsOf: sent)
      first.spans.open(book, at: at(100), speed: 1)
      play(first, to: 105, cut: true)
      play(first, to: 110)
      if paused { first.spans.close(at: at(110)) }
      try marker.write(to: sent)
      let next = launch(dir, store)
      recover(next)
      XCTAssertEqual(next.places.place(folder)?.position, 110, "paused \(paused)")
    }
  }

  // places.json stopped at an earlier place (a full disk), then the clock went back: the span that
  // follows the record kept since is the newer one by order there too, as on Wear.
  func testAStalePlaceFromBeforeTheClockWentBackDoesNotBeatTheSpan() throws {
    let dir = try tempDir(self)
    let placeDir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store, placeDir: placeDir)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    let reopen = try sealed(placeDir)
    first.spans.close(at: at(5))
    clock.advance(-3600)
    first.spans.open(book, at: at(5), speed: 1)
    play(first, to: 10)
    play(first, to: 15)
    reopen()
    let next = launch(dir, store, placeDir: placeDir)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 15)
  }

  // The span's own write fails (a disk with almost no room) while the place saved after it on the
  // same tick lands: the kill leaves the span a tick behind places.json, and the place heard last wins.
  func testASpanWhoseLastKeepFailedDoesNotHideTheNewerPlace() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store)
    recover(first)
    first.spans.open(book, at: at(0), speed: 1)
    play(first, to: 5)
    first.spans.close(at: at(5))
    first.spans.open(book, at: at(5), speed: 1)
    play(first, to: 10)
    let left = try XCTUnwrap(store.stored)
    play(first, to: 15)
    store.stored = left
    let next = launch(dir, store)
    recover(next)
    XCTAssertEqual(next.places.place(folder)?.position, 15)
  }

  // The token went, so the launch recovers the span into the queue with nobody signed in: it came
  // after the listening the marker covers, so its place holds once the same account signs in again.
  func testASpanRecoveredSignedOutKeepsItsPlaceAtTheNextSignIn() throws {
    let dir = try tempDir(self)
    let store = MemorySpanStore()
    let first = launch(dir, store)
    recover(first)
    first.outbox.append([listen("old", lib: folder.libraryId, path: folder.path)])
    first.outbox.forgetPlace(folder)
    first.spans.open(book, at: at(100), speed: 1)
    play(first, to: 105)
    let next = launch(dir, store)
    next.outbox.restorePlaces(for: nil, into: next.places, recoverSpan: next.spans.recover)
    next.outbox.restorePlaces(for: "a", into: next.places)
    XCTAssertEqual(next.places.place(folder)?.position, 105)
  }

  func testFinishForgetsTheCutEvenIfTheFinishIsAnsweredBeforeTheSpan() async throws {
    let dir = try tempDir(self)
    // This span preceded the finish in the queue, even though the watch's clock went back.
    let first = listen("old", endedAt: "2026-10-25T07:35:00Z")
    let other = listen("other", path: "Another book")
    let finish = ListeningEvent.finish(FinishEvent(id: "finish", kind: "finish", libraryId: first.ref.libraryId,
                                                  path: first.ref.path, at: "2026-10-25T07:34:00Z"))
    let box = outbox(dir)
    box.restorePlaces(for: "a", into: PlaceStore(url: nil))
    box.append([first, other, finish])
    box.applyBackground(SyncResponse(results: [SyncResult(id: finish.id, status: "applied")]),
                        tag: SyncUploadTag(accountId: "a", events: [finish]))
    let next = outbox(dir)
    let places = PlaceStore(url: nil)
    next.restorePlaces(for: "a", into: places)
    XCTAssertNil(places.place(first.ref))
    XCTAssertEqual(places.place(other.ref)?.position, 16800)
    await next.flush(via: FakeTransport())
    XCTAssertEqual(try sentBooks(in: dir), [other.ref.key])

    let replay = cut("replay", from: 0, to: 15, at: "2026-10-25T07:40:00Z", start: .restart)
    next.append([replay])
    await next.flush(via: FakeTransport())
    outbox(dir).restorePlaces(for: "a", into: places)
    XCTAssertEqual(places.place(first.ref)?.position, 15)
  }

  // Stay wins (row 9c-2): a queued `stay` goes as a `jump` once the server lacks
  // `listening_stay`, as it is otherwise; the stored event keeps its start and id.
  func testAQueuedStayIsSentAsAJumpWhenTheServerNoLongerTakesIt() async {
    let o = outbox()
    o.append([listen("a", start: .stay), listen("b")])
    var takes = false
    o.takesStay = { takes }
    let t = FakeTransport { _ in throw NoAnswer() }
    await o.flush(via: t)
    takes = true
    await o.flush(via: t)
    func start(_ e: ListeningEvent) -> ListeningStart? {
      if case .listen(let l) = e { return l.start } else { return nil }
    }
    let starts = t.bodies.map { $0.events.compactMap(start) }
    XCTAssertEqual(starts, [[.jump, .resume], [.stay, .resume]])
    XCTAssertEqual(t.bodies[0].events.map(\.id), ["a", "b"])
    guard case .listen(let kept) = o.events[0] else { return XCTFail() }
    XCTAssertEqual(kept.start, .stay)
    takes = false
    XCTAssertEqual(o.backgroundBody()?.events.first.flatMap(start), .jump)
  }

  func testSendsAFreshSentAtPerAttemptAndTheDeviceId() async {
    let o = outbox()
    o.append([listen("a")])
    var fail = true
    let t = FakeTransport { if fail { throw NoAnswer() }; return answer($0) }
    await o.flush(via: t)
    XCTAssertTrue(o.lastFlushFailed)
    clock.now = ISOTime.parse("2026-10-25T09:30:00.000Z")!
    fail = false
    await o.flush(via: t)
    XCTAssertEqual(t.bodies.map(\.sentAt), ["2026-10-25T08:00:00.000Z", "2026-10-25T09:30:00.000Z"])
    XCTAssertEqual(t.bodies[1].deviceId, deviceId)
    XCTAssertNil(t.bodies[1].clockOffset)
    XCTAssertTrue(o.events.isEmpty)
  }

  func testKeepsEverythingOnNoAnswerAnd401403404And5xx() async {
    let o = outbox()
    o.append([listen("a")])
    await o.flush(via: FakeTransport { _ in throw NoAnswer() })
    for status in [401, 403, 404, 405, 500, 503] {
      await o.flush(via: FakeTransport { _ in throw APIError(status: status) })
    }
    XCTAssertEqual(o.events.map(\.id), ["a"])
    XCTAssertTrue(o.couldNotSync().isEmpty)
  }

  func testSendsInChunksOf200RoundAfterRound() async {
    let o = outbox()
    o.append((0..<450).map { listen("e\($0)") })
    let t = FakeTransport()
    await o.flush(via: t)
    XCTAssertEqual(t.bodies.map(\.events.count), [200, 200, 50])
    XCTAssertEqual(t.bodies[1].events[0].id, "e200")
    XCTAssertTrue(o.events.isEmpty)
  }

  func testHalvesTheChunkOnA413OrTooManyEvents() async {
    let o = outbox()
    o.append((0..<300).map { listen("e\($0)") })
    var calls = 0
    let t = FakeTransport { body in
      calls += 1
      if calls == 1 { throw APIError(status: 413) }
      if calls == 2 { throw APIError(status: 400, code: "too_many_events") }
      return answer(body)
    }
    await o.flush(via: t)
    XCTAssertEqual(t.bodies.map(\.events.count), [200, 100, 50, 50, 50, 50, 50, 50])
    XCTAssertTrue(o.events.isEmpty)
  }

  func testA400OnABatchResendsOneByOneOnce() async {
    let o = outbox()
    o.append([listen("good"), listen("bad"), listen("also-good")])
    let t = FakeTransport { body in
      if body.events.count > 1 || body.events[0].id == "bad" { throw APIError(status: 400, message: "invalid request") }
      return answer(body)
    }
    await o.flush(via: t)
    XCTAssertEqual(t.bodies.map { $0.events.map(\.id) }, [["good", "bad", "also-good"], ["good"], ["bad"], ["also-good"]])
    XCTAssertTrue(o.events.isEmpty)
    XCTAssertEqual(o.couldNotSync().map { [$0.event.id, $0.reason] }, [["bad", "invalid"]])
  }

  // A server rolled back under a stale `listening_stay` refuses a `stay` (a 400): it goes once more
  // as the `jump` every server takes, and the flag is asked again, once (the phone's
  // `sendOneByOne`, fe#463). Another event still refused alone is given up.
  func testARefusedStayGoesAgainAsAJump() async {
    for batch in [true, false] {
      let o = outbox()
      o.append(batch ? [listen("s", start: .stay), listen("t", path: "Other", start: .stay), listen("bad")]
                     : [listen("s", start: .stay)])
      o.takesStay = { true }
      var asked = 0
      o.onStayRefused = { asked += 1 }
      let t = FakeTransport { body in
        let refused = body.events.contains { e in
          guard case .listen(let l) = e else { return false }
          return l.start == .stay || l.id == "bad"
        }
        if body.events.count > 1 || refused { throw APIError(status: 400, message: "invalid request") }
        return answer(body)
      }
      await o.flush(via: t)
      func start(_ e: ListeningEvent) -> String {
        if case .listen(let l) = e { return "\(l.id):\(l.start.rawValue)" } else { return "" }
      }
      XCTAssertEqual(t.bodies.map { $0.events.map(start) }, batch
        ? [["s:stay", "t:stay", "bad:resume"], ["s:stay"], ["s:jump"], ["t:stay"], ["t:jump"], ["bad:resume"]]
        : [["s:stay"], ["s:jump"]])
      XCTAssertTrue(o.events.isEmpty)
      XCTAssertEqual(o.couldNotSync().map(\.event.id), batch ? ["bad"] : [])
      XCTAssertEqual(asked, 1)
    }
  }

  // A `stay` sent as a `jump` already (no flag) and refused is not sent again.
  func testARefusedJumpIsNotSentAgain() async {
    let o = outbox()
    o.append([listen("s", start: .stay)])
    var asked = 0
    o.onStayRefused = { asked += 1 }
    let t = FakeTransport { _ in throw APIError(status: 400) }
    await o.flush(via: t)
    XCTAssertEqual(t.bodies.count, 1)
    XCTAssertEqual(o.couldNotSync().map(\.event.id), ["s"])
    XCTAssertEqual(asked, 0)
  }

  func testEveryStatusButRejectedRemovesTheEvent() async {
    let statuses: [String: SyncResult] = [
      "a": SyncResult(id: "a", status: "applied"), "b": SyncResult(id: "b", status: "duplicate"),
      "c": SyncResult(id: "c", status: "diverged", kept: "stored"),
      "d": SyncResult(id: "d", status: "not_applied", reason: "resume_behind"),
      "e": SyncResult(id: "e", status: "rejected", reason: "duration_mismatch"),
    ]
    let o = outbox()
    o.append(["a", "b", "c", "d", "e"].map { listen($0) })
    await o.flush(via: FakeTransport { answer($0, status: { statuses[$0.id] }) })
    XCTAssertTrue(o.events.isEmpty)
    XCTAssertEqual(o.couldNotSync().map { [$0.event.id, $0.reason] }, [["e", "duration_mismatch"]])
    XCTAssertEqual(o.state.lastSyncAt, clock.now)
    o.discardFailed("e")
    XCTAssertTrue(o.couldNotSync().isEmpty)
  }

  func testAnEventWithNoResultWaitsForALaterTry() async {
    let o = outbox()
    o.append([listen("a"), listen("b")])
    await o.flush(via: FakeTransport { body in
      SyncResponse(serverTime: nil, results: [SyncResult(id: "a", status: "applied")], progress: nil)
    })
    XCTAssertEqual(o.events.map(\.id), ["b"])
  }

  func testKeepsTheNewestHundredOnTheCouldntSyncList() async {
    let count = Outbox.MAX_COULD_NOT_SYNC + 50
    let o = outbox()
    o.append((0..<count).map { listen("r\($0)") })
    await o.flush(via: FakeTransport { answer($0, status: { SyncResult(id: $0.id, status: "rejected", reason: "not_found") }) })
    XCTAssertEqual(o.couldNotSync().count, Outbox.MAX_COULD_NOT_SYNC)
    XCTAssertEqual(o.couldNotSync().last?.event.id, "r\(count - 1)")
    XCTAssertTrue(o.events.isEmpty)
  }

  func testKeepsACouldntSyncEntryThirtyDays() async {
    let o = outbox()
    o.append([listen("big")])
    await o.flush(via: FakeTransport { _ in throw APIError(status: 413) })
    XCTAssertEqual(o.couldNotSync().map { [$0.event.id, $0.reason] }, [["big", "too_large"]])
    XCTAssertEqual(o.couldNotSync(now: clock.now.addingTimeInterval(1)).count, 1)
    XCTAssertEqual(o.couldNotSync(now: clock.now.addingTimeInterval(Outbox.COULD_NOT_SYNC_KEEP)).count, 0)
  }

  func testGivesUpAnEventOlderThan89DaysUnsent() async {
    let old = ISOTime.string(clock.now.addingTimeInterval(-Outbox.GIVE_UP_AGE - 60))
    let o = outbox()
    o.append([
      listen("old", endedAt: old),
      .finish(FinishEvent(id: "old-finish", kind: "finish", libraryId: 3, path: "Author/Book", at: old)),
      listen("new", endedAt: ISOTime.string(clock.now)),
    ])
    let t = FakeTransport()
    await o.flush(via: t)
    XCTAssertEqual(t.bodies.flatMap { $0.events.map(\.id) }, ["new"])
    XCTAssertEqual(o.couldNotSync().map { [$0.event.id, $0.reason] }, [["old", "too_old"], ["old-finish", "too_old"]])
    XCTAssertTrue(o.events.isEmpty)
  }

  func testAcknowledgesARowThatKeptThisDevicesEvent() async {
    let o = outbox()
    o.append([listen("a")])
    var rows: [ProgressRow] = []
    o.onAnswer = { r, _ in rows = r }
    await o.flush(via: FakeTransport { answer($0, progress: [row(version: 42)]) })
    XCTAssertEqual(acks.ackVersion(BookRef(libraryId: 3, path: "Author/Book")), 42)
    XCTAssertEqual(rows.map(\.version), [42])
  }

  // Another device's Stay held this watch's (`diverged`, `kept: stored`): the answer says so,
  // so the kept place is offered at once (`OfferThrottle.offer`'s `held`); a held listen is named too.
  func testTheAnswerNamesTheBooksWhoseListenItHeld() async {
    let o = outbox()
    o.append([listen("a", start: .stay), listen("b", path: "Other", start: .stay), listen("c", path: "Third")])
    o.takesStay = { true }
    var held: [BookRef: HeldListen] = [:]
    o.onAnswer = { _, h in held = h }
    let stored = { (e: ListeningEvent) -> SyncResult? in
      e.id == "b" ? nil : SyncResult(id: e.id, status: "diverged", kept: "stored")
    }
    await o.flush(via: FakeTransport {
      o.takesStay = { false }
      return answer($0, status: stored)
    })
    XCTAssertEqual(held, [BookRef(libraryId: 3, path: "Author/Book"): .stay, BookRef(libraryId: 3, path: "Third"): .listen])
  }

  // A `stay` sent as a `jump` (the server no longer takes it) was held as a listen.
  func testAStaySentAsAJumpIsNotAHeldStay() async {
    let o = outbox()
    o.append([listen("a", start: .stay)])
    o.takesStay = { false }
    var held: [BookRef: HeldListen] = [:]
    o.onAnswer = { _, h in held = h }
    await o.flush(via: FakeTransport {
      o.takesStay = { true }
      return answer($0, status: { SyncResult(id: $0.id, status: "diverged", kept: "stored") })
    })
    XCTAssertEqual(held, [BookRef(libraryId: 3, path: "Author/Book"): .listen])
  }

  func testEachRetryJudgesAHeldStayByItsOwnRequest() async {
    let o = outbox()
    let a = listen("a", start: .stay)
    let b = listen("b", path: "Other", start: .stay)
    o.append([a, b])
    var takes = false
    o.takesStay = { takes }
    var held: [[BookRef: HeldListen]] = []
    o.onAnswer = { _, books in held.append(books) }
    await o.flush(via: FakeTransport { body in
      takes.toggle()
      if body.events.count > 1 { throw APIError(status: 400) }
      return answer(body, status: { SyncResult(id: $0.id, status: "diverged", kept: "stored") })
    })
    XCTAssertEqual(held, [[a.ref: .stay], [b.ref: .listen]])
  }

  func testBackgroundAnswersUseTheStayRecordedInTheUploadTag() throws {
    let event = listen("a", start: .stay)
    let response = SyncResponse(results: [SyncResult(id: event.id, status: "diverged", kept: "stored")])
    for takes in [true, false] {
      let dir = try tempDir(self)
      let before = outbox(dir)
      before.append([event])
      before.takesStay = { takes }
      let body = try XCTUnwrap(before.backgroundBody())
      let description = BackgroundSync.describe(SyncUploadTag(accountId: "s.1", events: body.events))
      let tag = try XCTUnwrap(BackgroundSync.tag(description, as: SyncUploadTag.self))
      let after = outbox(dir)
      after.takesStay = { !takes }
      var held: [BookRef: HeldListen]?
      after.onAnswer = { _, books in held = books }
      after.applyBackground(response, tag: tag)
      XCTAssertEqual(held, [event.ref: takes ? .stay : .listen])
      XCTAssertTrue(after.events.isEmpty)
    }
  }

  func testBackgroundAnswersFromAnOlderBuildHaveNoKnownHeldStay() throws {
    let o = outbox()
    o.append([listen("a", start: .stay)])
    o.takesStay = { true }
    let tag = try XCTUnwrap(BackgroundSync.tag(#"{"accountId":"s.1","ids":["a"]}"#, as: SyncUploadTag.self))
    var held: [BookRef: HeldListen]?
    o.onAnswer = { _, books in held = books }
    o.applyBackground(SyncResponse(results: [SyncResult(id: "a", status: "diverged", kept: "stored")]), tag: tag)
    XCTAssertEqual(held, [BookRef(libraryId: 3, path: "Author/Book"): .listen])
    XCTAssertTrue(o.events.isEmpty)
  }

  func testAcknowledgesTheRowAnUnfinishHandsThisDevice() async {
    let o = outbox()
    o.append([.finish(FinishEvent(id: "u", kind: "unfinish", libraryId: 3, path: "Author/Book", at: "2026-10-25T08:00:00.000Z", baseVersion: 9))])
    await o.flush(via: FakeTransport { answer($0, progress: [row(version: 10)]) })
    XCTAssertEqual(acks.ackVersion(BookRef(libraryId: 3, path: "Author/Book")), 10)
  }

  func testDoesNotAcknowledgeAnotherDevicesRow() async {
    let o = outbox()
    o.append([listen("a")])
    await o.flush(via: FakeTransport { answer($0, progress: [row(version: 42, device: "phone")]) })
    XCTAssertNil(acks.ackVersion(BookRef(libraryId: 3, path: "Author/Book")))
  }

  func testOneFlushInFlightACallMeanwhileGoesRoundAgain() async {
    let o = outbox()
    o.append([listen("a")])
    var second: Task<Void, Never>?
    let t = FakeTransport()
    t.respond = { body in
      if second == nil {
        o.append([listen("b")])
        second = Task { @MainActor in await o.flush(via: t) }
      }
      return answer(body)
    }
    await o.flush(via: t)
    await second?.value
    XCTAssertEqual(t.bodies.map { $0.events.map(\.id) }, [["a"], ["b"]])
    XCTAssertTrue(o.events.isEmpty)
  }

  func testTheServerClockIsMeasuredAndKept() async {
    let o = outbox()
    o.append([listen("a")])
    await o.flush(via: FakeTransport { answer($0, serverTime: "2026-10-25T08:00:30.000Z") })
    XCTAssertEqual(o.state.clockSkewMs, 30_000)
  }

  func testDropsAnEventThatIsNotFiniteAndADuplicateId() {
    let o = outbox()
    var bad = SpanEvent(id: "nan", libraryId: 3, path: "p", fromPos: .nan, toPos: 1, startedAt: "x", endedAt: "x", start: .resume)
    bad.toPos = 1
    o.append([.listen(bad), listen("a"), listen("a")])
    XCTAssertEqual(o.events.map(\.id), ["a"])
  }

  func testPersistsAcrossLaunches() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let o = outbox(dir)
    o.append([listen("a"), listen("b")])
    await o.flush(via: FakeTransport { answer($0, status: { $0.id == "b" ? SyncResult(id: "b", status: "rejected", reason: "not_found") : SyncResult(id: $0.id, status: "duplicate") }) })
    o.append([listen("c")])
    let again = outbox(dir)
    XCTAssertEqual(again.events.map(\.id), ["c"])
    XCTAssertEqual(again.couldNotSync().map(\.event.id), ["b"])
    again.discardAll()
    XCTAssertEqual(outbox(dir).unsentCount, 0)
  }

  // The background upload (decision 10): a body built now carries clock_offset, not sent_at.
  func testTheBackgroundBodyCarriesTheLastSkewAsClockOffset() async {
    let o = outbox()
    XCTAssertNil(o.backgroundBody())
    o.append([listen("a")])
    await o.flush(via: FakeTransport { answer($0, serverTime: "2026-10-25T08:00:12.500Z") })
    o.append([listen("b"), listen("c")])
    let body = o.backgroundBody()
    XCTAssertNil(body?.sentAt)
    XCTAssertEqual(body?.clockOffset, 12.5)
    XCTAssertEqual(body?.events.map(\.id), ["b", "c"])
    // Its answer, applied on wake; one a foreground send took meanwhile is skipped.
    let tag = SyncUploadTag(accountId: "a", events: [listen("b"), listen("c"), listen("gone")])
    o.applyBackground(SyncResponse(serverTime: nil, results: [SyncResult(id: "b", status: "applied"), SyncResult(id: "c", status: "duplicate")], progress: nil), tag: tag)
    XCTAssertTrue(o.events.isEmpty)
    XCTAssertEqual(o.state.clockSkewMs, 12_500, "no skew from a request whose times are unknown")
  }

  // `lastFlushFailed` is what the 15 s cut and Sync status read: a background answer, or
  // discarding what waits, ends the failed state a foreground flush left.
  func testABackgroundAnswerOrADiscardEndsAFailedFlush() async {
    let o = outbox()
    o.append([listen("a")])
    await o.flush(via: FakeTransport { _ in throw NoAnswer() })
    XCTAssertTrue(o.lastFlushFailed)
    o.applyBackground(SyncResponse(serverTime: nil, results: [SyncResult(id: "a", status: "applied")], progress: nil),
                      tag: SyncUploadTag(accountId: "a", events: [listen("a")]))
    XCTAssertTrue(o.events.isEmpty)
    XCTAssertFalse(o.lastFlushFailed)
    o.append([listen("b")])
    await o.flush(via: FakeTransport { _ in throw APIError(status: 503) })
    XCTAssertTrue(o.lastFlushFailed)
    o.discardAll()
    XCTAssertFalse(o.lastFlushFailed)
  }

  // Offline, the retry timer's attempts must not read as reachable: the 15 s cut reads this flag,
  // and each cut sends another event and another attempt.
  func testAFailedFlushStaysFailedUntilTheServerAnswers() async {
    let o = outbox()
    o.append([listen("a")])
    await o.flush(via: FakeTransport { _ in throw NoAnswer() })
    XCTAssertTrue(o.lastFlushFailed)
    let t = HeldTransport()
    let retry = Task { await o.flush(via: t) }
    await t.requestArrives()
    XCTAssertTrue(o.lastFlushFailed, "a retry in flight is no answer yet")
    t.refuse(NoAnswer())
    await retry.value
    XCTAssertTrue(o.lastFlushFailed)
    let again = Task { await o.flush(via: t) }
    await t.requestArrives()
    XCTAssertTrue(o.lastFlushFailed)
    t.reply(answer(t.bodies[1]))
    await again.value
    XCTAssertFalse(o.lastFlushFailed)
    XCTAssertTrue(o.events.isEmpty)
  }

  func testOldEventsGivenUpLeaveNothingFailed() async {
    let o = outbox()
    o.append([listen("a")])
    await o.flush(via: FakeTransport { _ in throw NoAnswer() })
    XCTAssertTrue(o.lastFlushFailed)
    clock.now = clock.now.addingTimeInterval(Outbox.GIVE_UP_AGE + 3600)
    await o.flush(via: FakeTransport())
    XCTAssertTrue(o.events.isEmpty)
    XCTAssertFalse(o.lastFlushFailed)
  }

  // The caller that was coalesced may hold a newer address or token (a repick, a sign-in again).
  func testACallDuringAFlushSendsTheNextRoundThroughItsOwnTransport() async {
    let o = outbox()
    o.append([listen("a")])
    let first = HeldTransport()
    let running = Task { await o.flush(via: first) }
    await first.requestArrives()
    o.append([listen("b")])
    let newer = FakeTransport()
    let coalesced = Task { await o.flush(via: newer) }
    await Task.yield()
    first.reply(answer(first.bodies[0]))
    await running.value
    await coalesced.value
    XCTAssertEqual(newer.bodies.flatMap { $0.events.map(\.id) }, ["b"])
    XCTAssertEqual(first.bodies.count, 1)
    XCTAssertTrue(o.events.isEmpty)
  }

  func testACallRightAfterAFlushEndsStartsAnother() async {
    let o = outbox()
    o.append([listen("a")])
    await o.flush(via: FakeTransport())
    o.append([listen("b")])
    let t = FakeTransport()
    await o.flush(via: t)
    XCTAssertEqual(t.bodies.flatMap { $0.events.map(\.id) }, ["b"])
    XCTAssertTrue(o.events.isEmpty)
  }

  // Signing out while a request is out: its answer is no longer this outbox's.
  func testAnAnswerAfterADiscardIsDropped() async {
    let o = outbox()
    o.append([listen("a")])
    let t = HeldTransport()
    let flush = Task { await o.flush(via: t) }
    await t.requestArrives()
    o.discardAll()
    var told = false
    o.onAnswer = { _, _ in told = true }
    t.reply(answer(t.bodies[0], progress: [row(version: 9)]))
    await flush.value
    XCTAssertNil(o.state.lastSyncAt)
    XCTAssertNil(o.state.clockSkewMs)
    XCTAssertNil(acks.ackVersion(BookRef(libraryId: 3, path: "Author/Book")))
    XCTAssertFalse(told)
  }

  func testAFailureAfterADiscardIsDropped() async {
    for failure in [APIError(status: 503) as Error, APIError(status: 400) as Error, NoAnswer() as Error] {
      let o = outbox()
      o.append([listen("a"), listen("b")])
      let t = HeldTransport()
      let flush = Task { await o.flush(via: t) }
      await t.requestArrives()
      o.discardAll()
      t.refuse(failure)
      await flush.value
      XCTAssertFalse(o.lastFlushFailed)
      XCTAssertTrue(o.couldNotSync().isEmpty)
      XCTAssertEqual(t.bodies.count, 1, "nothing more is sent")
    }
  }

  func testAFlushAfterADiscardSendsTheNewAccountsEventsThroughItsTransport() async {
    let o = outbox()
    o.append([listen("a")])
    let old = HeldTransport()
    let running = Task { await o.flush(via: old) }
    await old.requestArrives()
    o.discardAll()
    o.append([listen("b")])
    let fresh = FakeTransport()
    let next = Task { await o.flush(via: fresh) }
    await Task.yield()
    old.reply(answer(old.bodies[0]))
    await running.value
    await next.value
    XCTAssertEqual(fresh.bodies.flatMap { $0.events.map(\.id) }, ["b"])
    XCTAssertTrue(o.events.isEmpty)
  }

  // An outbox that can't be read now (a build's format, or locked until the first unlock) holds
  // listening: the next save must not write over it.
  func testAnUnreadableOutboxIsSetAsideAndJoinsOnceItReads() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let main = dir.appendingPathComponent("outbox.json")
    try Data("not this build's format".utf8).write(to: main)
    let unreadable = outbox(dir)
    XCTAssertTrue(unreadable.events.isEmpty)
    unreadable.append([listen("new")])
    let names = try FileManager.default.contentsOfDirectory(atPath: dir.path)
    let aside = try XCTUnwrap(names.first { $0.hasPrefix("outbox-unread-") })
    XCTAssertEqual(try String(contentsOf: dir.appendingPathComponent(aside), encoding: .utf8), "not this build's format")
    // It stays aside while it can't be read.
    XCTAssertEqual(outbox(dir).events.map(\.id), ["new"])
    XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: dir.path).contains(aside))
    // It reads now: it joins (an id already waiting once), and is gone.
    JSONFile<[ListeningEvent]>(url: dir.appendingPathComponent(aside)).write([listen("old"), listen("new")])
    let joined = outbox(dir)
    XCTAssertEqual(joined.events.map(\.id), ["old", "new"])
    XCTAssertFalse(try FileManager.default.contentsOfDirectory(atPath: dir.path).contains(aside))
    XCTAssertEqual(outbox(dir).events.map(\.id), ["old", "new"], "kept in the outbox itself")
  }

  // A launch before the first unlock set the outbox aside unread and counted nothing waiting: once
  // it reads, it joins in the same launch, before a sign-in or a sign-out asks how much waits.
  func testAnOutboxLockedAtLaunchJoinsOnReload() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let main = dir.appendingPathComponent("outbox.json")
    JSONFile<[ListeningEvent]>(url: main).write([listen("kept")])
    try lock(main)
    let o = outbox(dir)
    XCTAssertEqual(o.unsentCount, 0)
    let aside = try XCTUnwrap(try FileManager.default.contentsOfDirectory(atPath: dir.path).first { $0.hasPrefix("outbox-unread-") })
    o.reload()
    XCTAssertEqual(o.unsentCount, 0, "still locked: it stays aside")
    try unlock(dir.appendingPathComponent(aside))
    var told = 0
    o.onChange = { told += 1 }
    o.reload()
    XCTAssertEqual(o.events.map(\.id), ["kept"])
    XCTAssertGreaterThan(told, 0, "the watch's state and Sync status hear of it")
    XCTAssertFalse(try FileManager.default.contentsOfDirectory(atPath: dir.path).contains(aside))
    XCTAssertEqual(outbox(dir).events.map(\.id), ["kept"])
  }

  private func sealed(_ dir: URL) throws -> () -> Void { try WatchCoreTests.sealed(dir, self) }

  // A damaged outbox that can't be moved aside either stays in the way: the next save must not
  // write over it, and moves it once it can.
  func testAnOutboxThatCantBeMovedAsideIsNeverWrittenOver() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let main = dir.appendingPathComponent("outbox.json")
    try Data("not this build's format".utf8).write(to: main)
    let open = try sealed(dir)
    let o = outbox(dir)
    o.append([listen("first")])
    XCTAssertEqual(try String(contentsOf: main, encoding: .utf8), "not this build's format")
    open()
    // Still in memory, and written with the next save, the damaged file aside by then.
    o.append([listen("second")])
    let names = try FileManager.default.contentsOfDirectory(atPath: dir.path)
    let aside = try XCTUnwrap(names.first { $0.hasPrefix("outbox-unread-") })
    XCTAssertEqual(try String(contentsOf: dir.appendingPathComponent(aside), encoding: .utf8), "not this build's format")
    XCTAssertEqual(outbox(dir).events.map(\.id), ["first", "second"])
  }

  // Locked, and not to be moved either: once it reads, what it holds joins what came meanwhile.
  func testAnOutboxStillInTheWayJoinsAtTheNextSaveOnceItReads() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let main = dir.appendingPathComponent("outbox.json")
    JSONFile<[ListeningEvent]>(url: main).write([listen("kept")])
    try lock(main)
    let open = try sealed(dir)
    let o = outbox(dir)
    XCTAssertEqual(o.unsentCount, 0)
    open()
    try unlock(main)
    o.append([listen("new")])
    XCTAssertEqual(o.events.map(\.id), ["kept", "new"])
    XCTAssertEqual(outbox(dir).events.map(\.id), ["kept", "new"])
    XCTAssertFalse(try FileManager.default.contentsOfDirectory(atPath: dir.path).contains { $0.hasPrefix("outbox-unread-") })
  }

  // A discard drops a file still in the way too: it is never the next account's listening.
  func testADiscardDropsAnOutboxStillInTheWay() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let main = dir.appendingPathComponent("outbox.json")
    JSONFile<[ListeningEvent]>(url: main).write([listen("theirs")])
    try lock(main)
    let open = try sealed(dir)
    let o = outbox(dir)
    open()
    try unlock(main)
    o.discardAll()
    o.append([listen("mine")])
    XCTAssertEqual(o.events.map(\.id), ["mine"])
    XCTAssertEqual(outbox(dir).events.map(\.id), ["mine"])
  }

  // The device id kept can't be read before the first unlock: the outbox asks for it only to send.
  func testTheDeviceIdIsAskedForOnlyToSend() {
    var asked = 0
    func id() -> String {
      asked += 1
      return "watch-1"
    }
    let o = Outbox(directory: nil, acks: acks, deviceId: id())
    o.append([listen("a")])
    XCTAssertEqual(asked, 0)
    XCTAssertEqual(o.backgroundBody()?.deviceId, "watch-1")
    XCTAssertEqual(asked, 1)
  }

  func testADiscardRemovesWhatWasSetAside() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    try Data("damaged".utf8).write(to: dir.appendingPathComponent("outbox.json"))
    let o = outbox(dir)
    o.discardAll()
    let names = try FileManager.default.contentsOfDirectory(atPath: dir.path)
    XCTAssertFalse(names.contains { $0.hasPrefix("outbox-unread-") }, "never joined to the next account's")
  }

  func testTheBodyEncodesExactlyOneClock() throws {
    let fg = SyncRequest(deviceId: "d", sentAt: "2026-10-25T08:00:00.000Z", clockOffset: nil, events: [])
    let bg = SyncRequest(deviceId: "d", sentAt: nil, clockOffset: -3, events: [])
    let a = try JSONSerialization.jsonObject(with: Wire.encoder.encode(fg)) as! [String: Any]
    let b = try JSONSerialization.jsonObject(with: Wire.encoder.encode(bg)) as! [String: Any]
    XCTAssertEqual(Set(a.keys), ["device_id", "sent_at", "events"])
    XCTAssertEqual(Set(b.keys), ["device_id", "clock_offset", "events"])
  }
}

final class ClockSkewTests: XCTestCase {
  func testMeasuresFromTheMiddleOfTheRequest() {
    let sentAt = ISOTime.parse("2026-10-25T07:41:00.000Z")!
    XCTAssertEqual(ClockSkew.of(serverTime: "2026-10-25T07:41:21.000Z", sentAt: sentAt, answeredAt: sentAt.addingTimeInterval(2)), 20_000)
    XCTAssertNil(ClockSkew.of(serverTime: "not a time", sentAt: sentAt, answeredAt: sentAt))
    XCTAssertNil(ClockSkew.of(serverTime: nil, sentAt: sentAt, answeredAt: sentAt))
  }

  func testReadsTheServersNanosecondTimes() {
    let a = ISOTime.parse("2026-10-25T07:41:21.123456789Z")!
    XCTAssertEqual(a.timeIntervalSince1970, ISOTime.parse("2026-10-25T07:41:21Z")!.timeIntervalSince1970 + 0.123456789, accuracy: 1e-6)
    XCTAssertEqual(ISOTime.parse("2026-10-25T08:41:21+01:00"), ISOTime.parse("2026-10-25T07:41:21.000Z"))
  }

  func testTheClockOffsetIsSecondsAndZeroWhenUnknown() {
    XCTAssertEqual(ClockSkew.clockOffset(skewMs: 1500), 1.5)
    XCTAssertEqual(ClockSkew.clockOffset(skewMs: nil), 0)
    XCTAssertEqual(ClockSkew.clockOffset(skewMs: .nan), 0)
  }
}

@MainActor
final class AckAndOfferTests: XCTestCase {
  let ref = BookRef(libraryId: 3, path: "Author/Book")

  func testKeptMineAcknowledgesOnlyThisDevicesRowThatKeptItsEvent() {
    let events = [listen("a")]
    func results(_ status: String, kept: String? = nil) -> [String: SyncResult] {
      ["a": SyncResult(id: "a", status: status, kept: kept)]
    }
    let mine = row(version: 1, device: "me")
    XCTAssertTrue(AckRules.keptMine(mine, deviceId: "me", sent: events, results: results("applied")))
    XCTAssertTrue(AckRules.keptMine(mine, deviceId: "me", sent: events, results: results("diverged", kept: "event")))
    XCTAssertFalse(AckRules.keptMine(mine, deviceId: "me", sent: events, results: results("diverged", kept: "stored")))
    XCTAssertFalse(AckRules.keptMine(mine, deviceId: "me", sent: events, results: results("not_applied")))
    XCTAssertFalse(AckRules.keptMine(row(version: 1, device: "other"), deviceId: "me", sent: events, results: results("applied")))
    XCTAssertFalse(AckRules.keptMine(row(path: "Else", version: 1, device: "me"), deviceId: "me", sent: events, results: results("applied")))
  }

  // The phone's `heldListens`: a stored row kept over a span, or a resume behind a row it had
  // not seen; a held Stay wins over another held span of the book.
  func testHeldListensNameTheBooksTheServerKeptTheStoredRowFor() {
    let events = [listen("a", start: .stay), listen("a2"), listen("b", path: "B"), listen("c", path: "C", start: .stay),
                  listen("d", path: "D", start: .stay), listen("e", path: "E"), listen("f", path: "F")]
    let results: [String: SyncResult] = [
      "a": SyncResult(id: "a", status: "diverged", kept: "stored"),
      "a2": SyncResult(id: "a2", status: "diverged", kept: "stored"),
      "b": SyncResult(id: "b", status: "diverged", kept: "stored"),
      "c": SyncResult(id: "c", status: "diverged", kept: "event"),
      "d": SyncResult(id: "d", status: "applied"),
      "e": SyncResult(id: "e", status: "not_applied", reason: "resume_behind"),
      "f": SyncResult(id: "f", status: "not_applied", reason: "stale"),
    ]
    XCTAssertEqual(AckRules.heldListens(sent: events, results: results), [
      ref: .stay, BookRef(libraryId: 3, path: "B"): .listen, BookRef(libraryId: 3, path: "E"): .listen,
    ])
  }

  func testAckNeverLowersAndResumeAcksAVersionAboveZero() {
    let acks = AckStore(url: nil)
    XCTAssertNil(acks.ackVersion(ref))
    acks.ackResume(row(version: 0))
    XCTAssertNil(acks.ackVersion(ref), "a cold start stays 0")
    acks.ackResume(row(version: 9))
    acks.ack(ref, version: 5)
    XCTAssertEqual(acks.ackVersion(ref), 9)
  }

  func testAnsweringAnOfferAcksTheRowAndNotesTheKey() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let url = dir.appendingPathComponent("acks.json")
    let acks = AckStore(url: url)
    acks.ack(ref, version: 12)
    acks.answerOffer(ref, row: row(version: 7), key: "k1")
    XCTAssertEqual(acks.ackVersion(ref), 12, "never lowered")
    for i in 0..<30 { acks.answerOffer(ref, row: row(version: 13), key: "k\(i)") }
    let reread = AckStore(url: url)
    XCTAssertEqual(reread.ackVersion(ref), 13)
    XCTAssertEqual(reread.answered(ref).count, AckStore.MAX_ANSWERED)
    XCTAssertEqual(reread.answered(ref).last, "k29")
  }

  // An offer swiped away unanswered (the phone's ignoreOffer): noted, nothing acknowledged.
  func testIgnoringAnOfferNotesTheKeyAndAcksNothing() {
    let acks = AckStore(url: nil)
    acks.ack(ref, version: 4)
    let key = "other-device|2026-10-08T10:00:00Z"
    acks.ignoreOffer(ref, key: key)
    acks.ignoreOffer(ref, key: key)
    XCTAssertEqual(acks.ignored(ref), [key])
    XCTAssertEqual(acks.answered(ref), [])
    XCTAssertEqual(acks.ackVersion(ref), 4, "nothing acknowledged")
    XCTAssertNil(OfferThrottle().offer(progressRow(version: 5), for: ref, deviceId: "this-device", ackVersion: 4,
                                       enginePosition: 105, answered: acks.answered(ref), ignored: acks.ignored(ref),
                                       now: Date()), "not offered again")
    // Jump or Stay noted it already: closing the sheet after either changes nothing.
    acks.answerOffer(ref, row: row(version: 9), key: "k2")
    acks.ignoreOffer(ref, key: "k2")
    XCTAssertEqual(acks.answered(ref), ["k2"])
    XCTAssertEqual(acks.ignored(ref), [key])
    XCTAssertEqual(acks.ackVersion(ref), 9)
  }

  // A file from before closed offers were kept apart (no `ignored`) still reads.
  func testAnAckFileWithoutIgnoredKeysReads() throws {
    let dir = try tempDir(self)
    let url = dir.appendingPathComponent("acks.json")
    struct OldAck: Encodable {
      var ackVersion: Int
      var answered: [String]
    }
    try JSONEncoder().encode([ref.key: OldAck(ackVersion: 3, answered: ["k"])]).write(to: url)
    let acks = AckStore(url: url)
    XCTAssertEqual(acks.ackVersion(ref), 3)
    XCTAssertEqual(acks.answered(ref), ["k"])
    XCTAssertEqual(acks.ignored(ref), [])
  }

  func progressRow(position: Double = 400, finished: Bool = false, version: Int = 3, device: String = "other-device",
              name: String? = nil, other: OtherPlace? = nil, updatedAt: String = "2026-10-08T10:00:00Z") -> ProgressRow
  {
    ProgressRow(libraryId: 2, path: "A/Book.m4b", position: position, duration: 1000, finished: finished, playbackSpeed: 1,
             version: version, deviceId: device, updatedAt: updatedAt, deviceName: name, otherPlace: other)
  }

  let other = OtherPlace(position: 900, deviceId: "watch", deviceName: "Chris's Watch", updatedAt: "2026-10-08T11:00:00Z")

  func testOffersTheKeptRowOfAnotherDeviceAtAnUnseenVersion() {
    XCTAssertEqual(Offers.offerOf(progressRow(version: 4, name: "Pixel"), deviceId: "this-device", ackVersion: 3, enginePosition: 105),
                   PlaceOffer(position: 400, deviceName: "Pixel", key: "other-device|2026-10-08T10:00:00Z"))
    XCTAssertNil(Offers.offerOf(progressRow(version: 3), deviceId: "this-device", ackVersion: 3, enginePosition: 105))
    XCTAssertNil(Offers.offerOf(progressRow(device: "this-device"), deviceId: "this-device", ackVersion: 0, enginePosition: 105))
    XCTAssertNil(Offers.offerOf(progressRow(finished: true), deviceId: "this-device", ackVersion: 0, enginePosition: 105))
    XCTAssertNil(Offers.offerOf(progressRow(), deviceId: "this-device", ackVersion: 0, enginePosition: 371))
    XCTAssertEqual(Offers.offerOf(progressRow(), deviceId: "this-device", ackVersion: 0, enginePosition: 369)?.position, 400)
    XCTAssertEqual(Offers.offerOf(progressRow(), deviceId: "this-device", ackVersion: nil, enginePosition: 105)?.deviceName, "")
  }

  func testElseTheRowsOtherPlaceUntilAnswered() {
    let r = progressRow(device: "this-device", other: other)
    XCTAssertEqual(Offers.offerOf(r, deviceId: "this-device", ackVersion: 3, enginePosition: 400),
                   PlaceOffer(position: 900, deviceName: "Chris's Watch", key: "watch|2026-10-08T11:00:00Z"))
    XCTAssertNil(Offers.offerOf(r, deviceId: "this-device", ackVersion: 3, enginePosition: 400, answered: ["watch|2026-10-08T11:00:00Z"]))
    var mine = other
    mine.deviceId = "this-device"
    XCTAssertNil(Offers.offerOf(progressRow(device: "this-device", other: mine), deviceId: "this-device", ackVersion: 3, enginePosition: 400))
    XCTAssertNil(Offers.offerOf(r, deviceId: "this-device", ackVersion: 3, enginePosition: 880))
    let both = progressRow(version: 9, other: other)
    XCTAssertEqual(Offers.offerOf(both, deviceId: "this-device", ackVersion: 3, enginePosition: 105)?.position, 400)
    XCTAssertEqual(Offers.offerOf(both, deviceId: "this-device", ackVersion: 3, enginePosition: 105, answered: ["other-device|2026-10-08T10:00:00Z"])?.position, 900)
    XCTAssertNil(Offers.offerOf(nil, deviceId: "this-device", ackVersion: 3, enginePosition: 105))
  }

  /// Another device's kept row at `updatedAt`, above this watch's acknowledged version 3.
  func keptRow(_ device: String, _ updatedAt: String, position: Double = 800) -> ProgressRow {
    progressRow(position: position, version: 5, device: device, updatedAt: updatedAt)
  }

  func testADevicePlayingOnIsOfferedOnceInTenMinutes() {
    let throttle = OfferThrottle()
    let t0 = Date()
    func offer(_ r: ProgressRow, for book: BookRef = BookRef(libraryId: 2, path: "A/Book.m4b"), at: TimeInterval)
      -> String?
    {
      throttle.offer(r, for: book, deviceId: "this-device", ackVersion: 3, enginePosition: 105, answered: [],
                     ignored: [], now: t0.addingTimeInterval(at))?.key
    }
    let first = keptRow("tablet", "2026-10-08T11:50:00Z")
    XCTAssertEqual(offer(first, at: 0), "tablet|2026-10-08T11:50:00Z")
    XCTAssertNil(offer(first, at: Offers.OFFER_REPEAT * 2), "each offer once per launch")
    let next = keptRow("tablet", "2026-10-08T11:50:15Z", position: 815)
    XCTAssertNil(offer(next, at: 15))
    XCTAssertNotNil(offer(keptRow("tablet", "2026-10-08T12:00:15Z", position: 900), at: Offers.OFFER_REPEAT))
    let later = keptRow("tablet", "2026-10-08T12:00:30Z", position: 915)
    XCTAssertNotNil(offer(later, at: Offers.OFFER_REPEAT - 3600), "the clock set back an hour holds back no offer")
    XCTAssertNotNil(offer(next, for: BookRef(libraryId: 9, path: "other"), at: 0), "per book")
  }

  // This watch's Stay came back held by the other device's: the place kept is offered at once,
  // not ten minutes after that device's last offer, and still once per launch.
  func testAStayHeldOffersTheKeptPlaceAtOnce() {
    let throttle = OfferThrottle()
    let t0 = Date()
    func offer(_ r: ProgressRow, at: TimeInterval, held: HeldListen? = nil) -> PlaceOffer? {
      throttle.offer(r, for: ref, deviceId: "this-device", ackVersion: 3, enginePosition: 105, answered: [],
                     ignored: [], held: held, now: t0.addingTimeInterval(at))
    }
    XCTAssertNotNil(offer(keptRow("phone", "2026-10-08T11:50:00Z"), at: 0))
    let stayed = keptRow("phone", "2026-10-08T11:50:20Z")
    XCTAssertNil(offer(stayed, at: 30))
    XCTAssertNotNil(offer(stayed, at: 30, held: .stay))
    XCTAssertNil(offer(stayed, at: 40, held: .stay), "once per launch")
  }

  // The phone's re-offer of a held listen (fe#463): the server kept another device's row over a
  // listen from here, so after a new play or move of the listener's that row is offered again,
  // though it was shown already, within ten minutes, or closed unanswered. Never an answered one.
  func testAHeldListenIsOfferedAgainAfterANewPlayOrMove() {
    let throttle = OfferThrottle()
    let acks = AckStore(url: nil)
    let t0 = Date()
    let kept = keptRow("phone", "2026-10-08T11:50:00Z")
    func offer(at: TimeInterval, held: HeldListen? = .listen, plays: Int = 0, moves: Int = 0) -> PlaceOffer? {
      throttle.offer(kept, for: ref, deviceId: "this-device", ackVersion: 3, enginePosition: 105,
                     answered: acks.answered(ref), ignored: acks.ignored(ref), held: held,
                     local: LocalMoves(plays: plays, moves: moves), now: t0.addingTimeInterval(at))
    }
    let first = offer(at: 0)
    XCTAssertEqual(first?.key, "phone|2026-10-08T11:50:00Z")
    acks.ignoreOffer(ref, key: "phone|2026-10-08T11:50:00Z")
    XCTAssertNil(offer(at: 30), "no play or move since: closed unanswered")
    XCTAssertNotNil(offer(at: 40, moves: 1), "a move")
    XCTAssertNil(offer(at: 50, moves: 1), "that move offered it already")
    XCTAssertNil(offer(at: 60, held: nil, moves: 2), "not held: closed unanswered")
    XCTAssertNotNil(offer(at: 70, plays: 1, moves: 2), "a play")
    // A move made while it showed is the Stay's.
    throttle.stayed(first!, for: ref, local: LocalMoves(plays: 1, moves: 3))
    XCTAssertNil(offer(at: 80, plays: 1, moves: 3))
    acks.answerOffer(ref, row: kept, key: "phone|2026-10-08T11:50:00Z")
    XCTAssertNil(offer(at: 90, plays: 2, moves: 4), "answered: never again")
  }

  // An offer made before Play (the pull before play) is that play's: the play's own held listen
  // does not offer it again; a later play does.
  func testAnOfferBeforeAPlayIsNotOfferedAgainByThatPlay() {
    let throttle = OfferThrottle()
    let acks = AckStore(url: nil)
    let t0 = Date()
    let kept = keptRow("phone", "2026-10-08T11:50:00Z")
    func offer(at: TimeInterval, held: HeldListen?, local: LocalMoves) -> PlaceOffer? {
      throttle.offer(kept, for: ref, deviceId: "this-device", ackVersion: 3, enginePosition: 105,
                     answered: acks.answered(ref), ignored: acks.ignored(ref), held: held, local: local,
                     now: t0.addingTimeInterval(at))
    }
    XCTAssertNotNil(offer(at: 0, held: nil, local: LocalMoves().askingPlay()))
    acks.ignoreOffer(ref, key: "phone|2026-10-08T11:50:00Z")
    XCTAssertNil(offer(at: 15, held: .listen, local: LocalMoves(plays: 1)), "the play it was offered with")
    XCTAssertNotNil(offer(at: 60, held: .listen, local: LocalMoves(plays: 2)), "a later play")
  }
}
