// Pass 2's Core: speed, skips, chapter moves and Now Playing times (the phone's rate.ts,
// speed-model.ts and the lock screen's chapter rules), the resume plan (pull before play), the
// sleep timer (sleep-timer.ts cut down), the account rules (decision 9), the background sync
// outcome and answer (decision 10), and the DEBUG pair message.
import XCTest

@testable import WatchCore

private func ch(_ i: Int, _ offset: Double, _ length: Double, title: String = "") -> Chapter {
  Chapter(index: i, title: title.isEmpty ? "Chapter \(i + 1)" : title, fileIndex: 0, filePath: "a.mp3", start: offset,
          end: offset + length, bookOffset: offset)
}

/// Three chapters of 10 minutes.
private let chapters = [ch(0, 0, 600), ch(1, 600, 600), ch(2, 1200, 600)]

/// A book of one 30 minute file with those chapters.
private let chaptered = Timeline(book: makeBook(duration: 1800, chapters: chapters))

final class SpeedAndSkipTests: XCTestCase {
  func testClampsSpeedToTheProductRangeAndNotANumberToOne() {
    XCTAssertEqual(PlaybackSpeed.clamp(3), 2)
    XCTAssertEqual(PlaybackSpeed.clamp(0.25), 0.5)
    XCTAssertEqual(PlaybackSpeed.clamp(1.25), 1.25)
    XCTAssertEqual(PlaybackSpeed.clamp(.nan), 1)
    XCTAssertEqual(PlaybackSpeed.clamp(0), 1)
    XCTAssertEqual(PlaybackSpeed.PRESETS, [0.8, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 2])
  }

  // The phone's `bookSpeed` vectors (time-left.test.ts): a book keeps its own speed, a 3x saved
  // elsewhere plays at 2x, and a book with none plays at the listener's default.
  func testABooksOwnSpeedElseTheDefault() {
    XCTAssertEqual(PlaybackSpeed.book(saved: 1.5, defaultRate: 1.2), 1.5)
    XCTAssertEqual(PlaybackSpeed.book(saved: 3, defaultRate: 1), 2)
    XCTAssertEqual(PlaybackSpeed.book(saved: nil, defaultRate: 1.2), 1.2)
    XCTAssertEqual(PlaybackSpeed.book(saved: 0, defaultRate: 1.2), 1.2)
    XCTAssertEqual(PlaybackSpeed.book(saved: nil, defaultRate: 0), 1)
    XCTAssertEqual(PlaybackSpeed.book(saved: .nan, defaultRate: 1.5), 1.5)
  }

  func testLabelsASpeed() {
    XCTAssertEqual(PlaybackSpeed.label(1), "1x")
    XCTAssertEqual(PlaybackSpeed.label(2), "2x")
    XCTAssertEqual(PlaybackSpeed.label(1.25), "1.25x")
    XCTAssertEqual(PlaybackSpeed.label(0.8), "0.8x")
    XCTAssertEqual(PlaybackSpeed.sentenceLabel(2), "2×")
    XCTAssertEqual(PlaybackSpeed.sentenceLabel(1.25), "1.25×")
    XCTAssertTrue(PlaybackSpeed.isNormal(1.004))
    XCTAssertFalse(PlaybackSpeed.isNormal(1.1))
  }

  func testASkipStaysInsideTheBook() {
    XCTAssertEqual(Skips.target(position: 10, by: -Skips.BACK, total: 1800), 0)
    XCTAssertEqual(Skips.target(position: 100, by: -Skips.BACK, total: 1800), 85)
    XCTAssertEqual(Skips.target(position: 1790, by: Skips.FORWARD, total: 1800), 1800)
    XCTAssertEqual(Skips.target(position: 100, by: Skips.FORWARD, total: 0), 130)
    XCTAssertEqual(Skips.target(position: .nan, by: Skips.FORWARD, total: 1800), 30)
  }

  func testTimeLeftIsWallClockAtTheSpeed() {
    XCTAssertEqual(Skips.timeLeft(position: 600, total: 1800, rate: 2), 600)
    XCTAssertEqual(Skips.timeLeft(position: 1900, total: 1800, rate: 1), 0)
    XCTAssertTrue(Skips.atEnd(position: 1796, total: 1800))
    XCTAssertFalse(Skips.atEnd(position: 1790, total: 1800))
    XCTAssertFalse(Skips.atEnd(position: 0, total: 0))
  }

  func testTheFiguresAreAudioTimeAndAddUpToTheLength() {
    // A 4-minute chapter, whatever the speed: the figures take none.
    XCTAssertTrue(Skips.figures(position: 0, length: 240) == (0, 240))
    XCTAssertTrue(Skips.figures(position: 240, length: 240) == (240, 0))
    XCTAssertTrue(Skips.figures(position: 80, length: 240) == (80, 160))
    for position in stride(from: 0.0, through: 240.4, by: 0.37) {
      let f = Skips.figures(position: position, length: 240.4)
      XCTAssertEqual(f.elapsed + f.left, 240, "at \(position)")
      XCTAssertEqual(f.elapsed, f.elapsed.rounded())
    }
  }

  func testTheFiguresStayInsideTheLength() {
    XCTAssertTrue(Skips.figures(position: 300, length: 240) == (240, 0))
    XCTAssertTrue(Skips.figures(position: -5, length: 240) == (0, 240))
    XCTAssertTrue(Skips.figures(position: .nan, length: 240) == (0, 240))
  }

  func testTheWallClockLineSaysTheSpeedAndIsAbsentAtNormalSpeed() {
    XCTAssertEqual(Skips.wallClockLine(position: 0, total: 240, rate: 2), "2m left at 2×")
    XCTAssertEqual(Skips.wallClockLine(position: 0, total: 3600, rate: 1.25), "48m left at 1.25×")
    XCTAssertEqual(Skips.wallClockLine(position: 0, total: 3600, rate: 0.8), "1h 15m left at 0.8×")
    XCTAssertEqual(Skips.wallClockLine(position: 210, total: 240, rate: 2), "15s left at 2×")
    XCTAssertNil(Skips.wallClockLine(position: 0, total: 240, rate: 1))
    XCTAssertNil(Skips.wallClockLine(position: 0, total: 240, rate: 1.004), "1x as it is shown")
  }

  func testTheWallClockLineIsAbsentWithNothingLeftOrNoLength() {
    XCTAssertNil(Skips.wallClockLine(position: 240, total: 240, rate: 2))
    XCTAssertNil(Skips.wallClockLine(position: 300, total: 240, rate: 2))
    XCTAssertNil(Skips.wallClockLine(position: 0, total: 0, rate: 2))
  }

  func testTheCompactDurationIsThePhones() {
    // formatDuration's cases, src/lib/format.ts.
    XCTAssertEqual(Skips.compactDuration(45000), "12h 30m")
    XCTAssertEqual(Skips.compactDuration(7200), "2h")
    XCTAssertEqual(Skips.compactDuration(2700), "45m")
    XCTAssertEqual(Skips.compactDuration(30), "30s")
    XCTAssertEqual(Skips.compactDuration(0.4), "0s")
    XCTAssertNil(Skips.compactDuration(0))
    XCTAssertNil(Skips.compactDuration(.nan))
  }
}

final class ChapterNavTests: XCTestCase {
  func testPreviousRestartsTheChapterPastThreeSecondsElseGoesBack() {
    XCTAssertEqual(ChapterNav.previous(chapters, 610), 600)
    XCTAssertEqual(ChapterNav.previous(chapters, 602), 0)
    XCTAssertEqual(ChapterNav.previous(chapters, 2), 0)
    XCTAssertNil(ChapterNav.previous([], 100))
  }

  func testNextIsTheNextStartAndNothingAtTheLast() {
    XCTAssertEqual(ChapterNav.next(chapters, 0), 600)
    XCTAssertEqual(ChapterNav.next(chapters, 700), 1200)
    XCTAssertNil(ChapterNav.next(chapters, 1300))
    // A start under 1.5 s ahead is skipped (the phone's slack).
    XCTAssertEqual(ChapterNav.next(chapters, 599), 1200)
  }

  // A seek lands a hair short of the start it asked for (CMTime rounds down: 1234.567 at
  // timescale 600 is 1234.5666...): it is that chapter, and Next goes on from it.
  func testASeekLandingJustShortOfAStartIsThatChapter() {
    let odd = [ch(0, 0, 1234.567), ch(1, 1234.567, 1165.433), ch(2, 2400, 600)]
    let landed = 740_740.0 / 600
    XCTAssertLessThan(landed, 1234.567)
    XCTAssertEqual(ChapterNav.index(odd, landed), 1)
    XCTAssertEqual(NowPlayingTimes.of(chapters: odd, position: landed, total: 3000, bookTitle: "B").chapterIndex, 1)
    // Next twice moves on twice.
    let first = ChapterNav.next(odd, 10)
    XCTAssertEqual(first, 1234.567)
    XCTAssertEqual(ChapterNav.next(odd, landed), 2400)
    // Previous right after landing goes to the chapter before.
    XCTAssertEqual(ChapterNav.previous(odd, landed), 0)
  }

  func testPreviousBeforeTheFirstChapterGoesToTheStart() {
    let late = [ch(0, 30, 600), ch(1, 630, 600)]
    XCTAssertEqual(ChapterNav.previous(late, 10), 0)
    XCTAssertEqual(ChapterNav.previous(late, 31), 0)
    XCTAssertEqual(ChapterNav.previous(late, 40), 30)
  }

  func testNowPlayingShowsTheChaptersTitleAndTimesWithinIt() {
    let t = NowPlayingTimes.of(chapters: chapters, position: 750, total: 1800, bookTitle: "Book")
    XCTAssertEqual(t, NowPlayingTimes(chapterIndex: 1, title: "Chapter 2", elapsed: 150, duration: 600))
  }

  func testNowPlayingRunsTheLastChapterToTheBooksEndWithoutAnEnd() {
    let open = [ch(0, 0, 600), Chapter(index: 1, title: " ", fileIndex: 0, filePath: "a.mp3", start: 600, end: 0,
                                       bookOffset: 600)]
    let t = NowPlayingTimes.of(chapters: open, position: 1000, total: 1800, bookTitle: "Book")
    XCTAssertEqual(t, NowPlayingTimes(chapterIndex: 1, title: "Part 2", elapsed: 400, duration: 1200))
  }

  func testNowPlayingWithoutChaptersIsTheWholeBook() {
    let t = NowPlayingTimes.of(chapters: [], position: 90, total: 1800, bookTitle: "Book")
    XCTAssertEqual(t, NowPlayingTimes(chapterIndex: nil, title: "Book", elapsed: 90, duration: 1800))
  }
}

final class ResumeTests: XCTestCase {
  let at = ISOTime.parse("2026-10-25T08:00:00.000Z")!

  func row(position: Double = 900, finished: Bool = false, version: Int = 5, device: String? = "phone",
           updatedAt: String = "2026-10-25T09:00:00.000Z") -> ProgressRow
  {
    ProgressRow(libraryId: 3, path: "Author/Book", position: position, duration: 1800, finished: finished,
                playbackSpeed: 1, version: version, deviceId: device, updatedAt: updatedAt)
  }

  func testWithNoPlaceHereTheServersRowIsTakenAndAcked() {
    let p = Resume.plan(local: nil, row: row(), deviceId: "watch", ackVersion: nil, timeline: book1800)
    XCTAssertEqual(p, ResumePlan(position: 900, file: nil, filePos: nil, start: .resume, unfinish: false, tookRow: true))
  }

  func testANewerMoveHereKeepsItsFileOverTheWatchsOwnRow() {
    let local = LocalPlace(position: 300, file: "a.mp3", filePos: 300, at: at)
    let p = Resume.plan(local: local, row: row(device: "watch", updatedAt: "2026-10-25T07:59:58Z"),
                        deviceId: "watch", ackVersion: 2, timeline: book1800)
    XCTAssertEqual(p, ResumePlan(position: 300, file: "a.mp3", filePos: 300, start: .resume, unfinish: false, tookRow: false))
  }

  // The same failed-write and clock-skew cases as wear-core's PlayerRulesTest.
  func testRelaunchAfterFailedWritesResumesAtTheNewerCutThisWatchSent() {
    let local = LocalPlace(position: 571.945, file: "a.mp3", filePos: 571.945, at: at)
    let sent = row(position: 640.73, version: 29, device: "watch")
    for ack in [25, 29] {
      let p = Resume.plan(local: local, row: sent, deviceId: "watch", ackVersion: ack, timeline: book1800)
      XCTAssertEqual(p, ResumePlan(position: 640.73, file: nil, filePos: nil, start: .resume, unfinish: false, tookRow: true))
    }
  }

  func testOwnRowMustHaveADifferentPlaceAndBeAtLeastTheAcknowledgedVersion() {
    let local = LocalPlace(position: 300, file: "a.mp3", filePos: 20, at: at)
    for sent in [row(position: 300, version: 29, device: "watch"), row(version: 28, device: "watch")] {
      let p = Resume.plan(local: local, row: sent, deviceId: "watch", ackVersion: 29, timeline: book1800)
      XCTAssertEqual(p, ResumePlan(position: 300, file: "a.mp3", filePos: 20, start: .resume, unfinish: false, tookRow: false))
    }
  }

  // A finished row of this watch's is finishWins' alone: a newer row time is not a finish newer
  // than the place here.
  func testTheWatchsOwnFinishedRowIsNotTakenAsANewerPlace() {
    let local = LocalPlace(position: 300, file: "a.mp3", filePos: 20, at: at)
    var r = row(position: 1800, finished: true, version: 29, device: "watch")
    r.finishedAt = "2026-10-25T07:00:00Z"
    let p = Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 29, timeline: book1800)
    XCTAssertEqual(p, ResumePlan(position: 300, file: "a.mp3", filePos: 20, start: .jump, unfinish: true, tookRow: false))
  }

  func testAServerClockAheadOfTheWatchDoesNotUndoALaterRewind() {
    let local = LocalPlace(position: 300, at: at)
    let sent = row(position: 640.73, version: 29, device: "watch", updatedAt: "2026-10-25T08:00:10Z")
    for skew in [10_000.0, 15_000.0] {
      let p = Resume.plan(local: local, row: sent, deviceId: "watch", ackVersion: 29, timeline: book1800, clockSkewMs: skew)
      XCTAssertEqual(p.position, 300)
      XCTAssertFalse(p.tookRow)
    }
  }

  func testAnotherDevicesNewerPlaceAtAnUnseenVersionIsTaken() {
    let local = LocalPlace(position: 300, file: nil, filePos: nil, at: at)
    let p = Resume.plan(local: local, row: row(), deviceId: "watch", ackVersion: 4, timeline: book1800)
    XCTAssertEqual(p.position, 900)
    XCTAssertTrue(p.tookRow)
  }

  func testASeenVersionOrAnOlderRowLeavesThePlaceHere() {
    let local = LocalPlace(position: 300, file: nil, filePos: nil, at: at)
    let seen = Resume.plan(local: local, row: row(version: 4), deviceId: "watch", ackVersion: 4, timeline: book1800)
    XCTAssertEqual(seen.position, 300)
    let older = Resume.plan(local: local, row: row(updatedAt: "2026-10-25T07:00:00.000Z"), deviceId: "watch",
                            ackVersion: 1, timeline: book1800)
    XCTAssertEqual(older.position, 300)
    XCTAssertFalse(older.tookRow)
  }

  func testOfflineTheWatchsPlaceElseTheStart() {
    let local = LocalPlace(position: 300, file: nil, filePos: nil, at: at)
    XCTAssertEqual(Resume.plan(local: local, row: nil, deviceId: "watch", ackVersion: nil, timeline: book1800).position, 300)
    let fresh = Resume.plan(local: nil, row: nil, deviceId: "watch", ackVersion: nil, timeline: book1800)
    XCTAssertEqual(fresh, ResumePlan(position: 0, file: nil, filePos: nil, start: .resume, unfinish: false, tookRow: false))
  }

  func testAFinishedBookOrAPlaceAtTheEndStartsAgainWithUnfinishAndRestart() {
    let finished = Resume.plan(local: nil, row: row(position: 1800, finished: true), deviceId: "watch", ackVersion: nil,
                               timeline: book1800)
    XCTAssertEqual(finished, ResumePlan(position: 0, file: nil, filePos: nil, start: .restart, unfinish: true, tookRow: true))
    let local = LocalPlace(position: 1798, file: nil, filePos: nil, at: at)
    let end = Resume.plan(local: local, row: nil, deviceId: "watch", ackVersion: nil, timeline: book1800)
    XCTAssertEqual(end.start, .restart)
    XCTAssertEqual(end.position, 0)
  }

  // The phone's `serverFinishWins`.
  func testAFinishNewerThanThePlaceHereStartsTheBookAgain() {
    let local = LocalPlace(position: 300, file: nil, filePos: nil, at: at)
    var r = row(position: 1800, finished: true, version: 5, device: "watch")
    r.finishedAt = "2026-10-25T08:30:00Z"
    let p = Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 5, timeline: book1800)
    XCTAssertEqual(p, ResumePlan(position: 0, file: nil, filePos: nil, start: .restart, unfinish: true, tookRow: true))
  }

  // The phone's "compares a previously acknowledged finish with the local restart on the same
  // clock": a finish stamped 10 s after the place here by a server 15 s ahead came before it.
  func testAFinishIsComparedWithThePlaceHereOnTheWatchsClock() {
    let local = LocalPlace(position: 300, file: nil, filePos: nil, at: at)
    var r = row(position: 1800, finished: true, version: 5, device: "watch", updatedAt: "2026-10-25T08:00:10.000Z")
    r.finishedAt = "2026-10-25T08:00:10Z"
    let ahead = Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 5, timeline: book1800, clockSkewMs: 15_000)
    XCTAssertEqual(ahead, ResumePlan(position: 300, file: nil, filePos: nil, start: .jump, unfinish: true, tookRow: false))
    let level = Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 5, timeline: book1800)
    XCTAssertEqual(level, ResumePlan(position: 0, file: nil, filePos: nil, start: .restart, unfinish: true, tookRow: true))
  }

  func testAnotherDevicesRowIsComparedWithThePlaceHereOnTheWatchsClock() {
    let local = LocalPlace(position: 300, file: nil, filePos: nil, at: at)
    let r = row(version: 6, updatedAt: "2026-10-25T08:00:10.000Z")
    let ahead = Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 5, timeline: book1800, clockSkewMs: 15_000)
    XCTAssertEqual(ahead.position, 300)
    XCTAssertFalse(ahead.tookRow)
    XCTAssertTrue(Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 5, timeline: book1800).tookRow)
  }

  func testAFinishAtAVersionNotSeenHereStartsTheBookAgain() {
    let local = LocalPlace(position: 300, file: nil, filePos: nil, at: at)
    var r = row(position: 1800, finished: true, version: 6, updatedAt: "2026-10-25T07:00:00.000Z")
    r.finishedAt = "2026-10-25T07:00:00Z"
    let p = Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 5, timeline: book1800)
    XCTAssertEqual(p, ResumePlan(position: 0, file: nil, filePos: nil, start: .restart, unfinish: true, tookRow: true))
  }

  func testAFinishedRowWithThisWatchsEventsWaitingLeavesThePlaceHere() {
    let local = LocalPlace(position: 300, file: "a.mp3", filePos: 300, at: at)
    var r = row(position: 1800, finished: true, version: 6, device: "watch")
    r.finishedAt = "2026-10-25T08:30:00Z"
    let p = Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 5, timeline: book1800,
                        waiting: [listen("mine")])
    XCTAssertEqual(p, ResumePlan(position: 300, file: "a.mp3", filePos: 300, start: .resume, unfinish: false, tookRow: false))
  }

  // Moved back into a book after its end and never played then: a listen never unfinishes, so
  // the first span goes after an `unfinish`.
  func testAPlaceNewerThanASeenFinishUnfinishesFirst() {
    let local = LocalPlace(position: 300, file: "a.mp3", filePos: 300, at: at)
    var r = row(position: 1800, finished: true, version: 5, device: "watch", updatedAt: "2026-10-25T07:00:00.000Z")
    r.finishedAt = "2026-10-25T07:00:00Z"
    let p = Resume.plan(local: local, row: r, deviceId: "watch", ackVersion: 5, timeline: book1800)
    XCTAssertEqual(p, ResumePlan(position: 300, file: "a.mp3", filePos: 300, start: .jump, unfinish: true, tookRow: false))
  }

  // fe#421, shared with wear-core's PlayerRulesTest: the own row by the cut it names (`last_span`),
  // and by its own time when the server names none.
  func testSharedOwnRowVectors() throws {
    struct Place: Decodable {
      let position: Double
      let file: String?
      let filePos: Double?
      let at: String
    }
    struct Expect: Decodable {
      let position: Double
      let file: String?
      let filePos: Double?
      let start: ListeningStart
      let unfinish, tookRow: Bool
    }
    struct Vector: Decodable {
      let name: String
      let local: Place?
      let row: ProgressRow
      let ackVersion: Int?
      let waiting: [ListeningEvent]?
      let clockSkewMs: Double?
      let expect: Expect
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "resume-own-row", withExtension: "json"))
    // The row as the server sends it: Wire.decoder turns its snake_case keys into the model's.
    let vectors = try Wire.decoder.decode([Vector].self, from: Data(contentsOf: url))
    XCTAssertEqual(vectors.count, 24)
    for v in vectors {
      let local = try v.local.map { p in
        LocalPlace(position: p.position, file: p.file, filePos: p.filePos, at: try XCTUnwrap(ISOTime.parse(p.at), v.name))
      }
      let plan = Resume.plan(local: local, row: v.row, deviceId: "watch", ackVersion: v.ackVersion, timeline: book1800,
                             waiting: v.waiting ?? [], clockSkewMs: v.clockSkewMs ?? 0)
      let e = v.expect
      XCTAssertEqual(plan, ResumePlan(position: e.position, file: e.file, filePos: e.filePos, start: e.start,
                                      unfinish: e.unfinish, tookRow: e.tookRow), v.name)
    }
  }

  // A taken own row becomes the watch's place at the cut's own end, not the row's arrival.
  func testTheWatchsOwnRowIsDatedByItsLastSpan() throws {
    var r = row(position: 640.73, version: 29, device: "watch", updatedAt: "2026-10-25T08:00:12.400Z")
    XCTAssertEqual(LocalPlace.fromRow(r, clockSkewMs: 0)?.at, ISOTime.parse("2026-10-25T08:00:12.400Z"))
    r.lastSpan = LastSpan(endedAt: "2026-10-25T08:00:12.000Z", toPos: 640.73)
    let sent = try XCTUnwrap(LocalPlace.fromRow(r, clockSkewMs: 15_000))
    XCTAssertEqual(sent, LocalPlace(position: 640.73, at: ISOTime.parse("2026-10-25T08:00:12.000Z")!, speed: 1))
  }

  // Shared with wear-core's PlayerRulesTest: a taken own row is never dated after now, so what is
  // heard next is the newer.
  func testATakenOwnRowIsNeverDatedInTheFuture() throws {
    struct Vector: Decodable {
      let name: String
      let updatedAt: String
      let spanEndedAt: String?
      let clockSkewMs: Double?
      let now: String
      let expect: String
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "own-row-date", withExtension: "json"))
    let vectors = try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url))
    XCTAssertEqual(vectors.count, 4)
    for v in vectors {
      var r = row(position: 640.73, version: 29, device: "watch", updatedAt: v.updatedAt)
      r.lastSpan = v.spanEndedAt.map { LastSpan(endedAt: $0, toPos: 640.73) }
      let now = try XCTUnwrap(ISOTime.parse(v.now), v.name)
      let place = try XCTUnwrap(LocalPlace.taken(r, clockSkewMs: v.clockSkewMs ?? 0, now: now), v.name)
      XCTAssertEqual(place.at, ISOTime.parse(v.expect), v.name)
      let next = LocalPlace(position: 645.73, at: now.addingTimeInterval(5))
      XCTAssertEqual(LocalPlace.newer(place, next), next, v.name)
    }
  }

  func testTheSpeedFollowsThePlaceTaken() {
    var r = row()
    r.playbackSpeed = 1.5
    let local = LocalPlace(position: 300, file: nil, filePos: nil, at: at, speed: 1.2)
    let took = ResumePlan(position: 900, file: nil, filePos: nil, start: .resume, unfinish: false, tookRow: true)
    let kept = ResumePlan(position: 300, file: nil, filePos: nil, start: .resume, unfinish: false, tookRow: false)
    XCTAssertEqual(Resume.savedSpeed(took, local: local, row: r), 1.5)
    XCTAssertEqual(Resume.savedSpeed(kept, local: local, row: r), 1.2)
    let noSpeedHere = LocalPlace(position: 300, file: nil, filePos: nil, at: at)
    XCTAssertEqual(Resume.savedSpeed(kept, local: noSpeedHere, row: r), 1.5)
    XCTAssertNil(Resume.savedSpeed(kept, local: nil, row: nil))
  }

  func testAPlaceKeepsItsSpeedAcrossAWrite() throws {
    let place = LocalPlace(SpanEnd(pos: 12, file: "a.mp3", filePos: 12), at: at, speed: 1.3)
    let data = try JSONEncoder().encode(place)
    XCTAssertEqual(try JSONDecoder().decode(LocalPlace.self, from: data).speed, 1.3)
    let older = #"{"position":12,"at":0}"#
    XCTAssertNil(try JSONDecoder().decode(LocalPlace.self, from: Data(older.utf8)).speed)
  }

  func testAPlaceThatIsNotANumberIsTheStart() {
    let local = LocalPlace(position: .nan, file: "a.mp3", filePos: .nan, at: at)
    let p = Resume.plan(local: local, row: nil, deviceId: "watch", ackVersion: nil, timeline: book1800)
    XCTAssertEqual(p.position, 0)
    XCTAssertNil(p.file)
  }

  @MainActor
  func testThePlaceStoreKeepsANumberAndPersists() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let url = dir.appendingPathComponent("places.json")
    let ref = BookRef(libraryId: 3, path: "Author/Book")
    let store = PlaceStore(url: url)
    store.set(ref, LocalPlace(position: 42, file: nil, filePos: nil, at: at))
    store.set(ref, LocalPlace(position: .nan, file: nil, filePos: nil, at: at))
    XCTAssertEqual(PlaceStore(url: url).place(ref)?.position, 42)
    store.clear()
    XCTAssertNil(PlaceStore(url: url).place(ref))
  }
}

final class SleepTimerTests: XCTestCase {
  let t0 = ISOTime.parse("2026-10-25T22:00:00.000Z")!

  func testADurationTimerCountsDownListeningOnly() {
    var t = SleepTimer.arm(.minutes(15), position: 0, rate: 1, timeline: chaptered, playing: 0)
    XCTAssertEqual(t.left(position: 0, rate: 1), 900)
    t.played(600)
    XCTAssertFalse(t.due(position: 600))
    t.played(-5)
    t.played(.nan)
    XCTAssertEqual(t.remaining, 300)
    t.played(400)
    XCTAssertTrue(t.due(position: 1000))
    XCTAssertEqual(t.remaining, 0)
  }

  func testEndOfChapterStopsAtTheNextEndAtLeast30sAway() {
    let t = SleepTimer.arm(.endOfChapter, position: 100, rate: 1, timeline: chaptered, playing: 0)
    XCTAssertEqual(t.stopAt, 600)
    XCTAssertEqual(t.left(position: 300, rate: 2), 150)
    XCTAssertFalse(t.due(position: 599))
    XCTAssertTrue(t.due(position: 599.6))
    // 20 s from a chapter end: the next one.
    XCTAssertEqual(SleepTimer.arm(.endOfChapter, position: 580, rate: 1, timeline: chaptered, playing: 0).stopAt, 1200)
  }

  func testEndOfChapterWithNoChapterEndLeftAimsAtTheBooksEndElseFifteenMinutes() {
    XCTAssertEqual(SleepTimer.arm(.endOfChapter, position: 100, rate: 1, timeline: book1800, playing: 0).stopAt, 1800)
    let fallback = SleepTimer.arm(.endOfChapter, position: 1790, rate: 1, timeline: chaptered, playing: 0)
    XCTAssertNil(fallback.stopAt)
    XCTAssertEqual(fallback.mode, .minutes(15))
    XCTAssertEqual(fallback.remaining, 900)
  }

  func testAShortPauseKeepsTheCountdownALongOneReArmsItAnAbandonedOneEndsIt() {
    var t = SleepTimer.arm(.minutes(30), position: 0, rate: 1, timeline: book1800, playing: 0)
    t.played(1200)
    t.paused(at: t0)
    XCTAssertEqual(t.resumed(at: t0.addingTimeInterval(5 * 60))?.remaining, 600)
    XCTAssertEqual(t.resumed(at: t0.addingTimeInterval(25 * 60))?.remaining, 1800)
    XCTAssertNil(t.resumed(at: t0.addingTimeInterval(3 * 3600)))
    XCTAssertNil(t.resumed(at: t0.addingTimeInterval(60))?.pausedAt)
  }

  func testAChapterTimerOutlivesAPause() {
    var t = SleepTimer.arm(.endOfChapter, position: 100, rate: 1, timeline: chaptered, playing: 0)
    t.paused(at: t0)
    XCTAssertEqual(t.resumed(at: t0.addingTimeInterval(5 * 3600))?.stopAt, 600)
  }
}

final class AccountRulesTests: XCTestCase {
  func testAConfirmedDiscardStandsOnlyUntilNewListeningWaits() {
    XCTAssertTrue(AccountRules.keepsDiscard(chosen: ["a", "b"], unsent: ["a", "b"]))
    XCTAssertTrue(AccountRules.keepsDiscard(chosen: ["a", "b"], unsent: ["b"]), "some sent since: still only what was chosen")
    XCTAssertTrue(AccountRules.keepsDiscard(chosen: ["a"], unsent: []))
    XCTAssertFalse(AccountRules.keepsDiscard(chosen: ["a", "b"], unsent: ["b", "c"]), "a span recorded since the choice")
    XCTAssertFalse(AccountRules.keepsDiscard(chosen: [], unsent: ["c"]))
  }

  func testAPairForAnotherAccountIsBlockedWhileEventsWaitUnlessDiscarded() {
    XCTAssertEqual(AccountRules.change(current: nil, incoming: "s.1", unsent: 3), .signIn)
    XCTAssertEqual(AccountRules.change(current: "s.1", incoming: "s.1", unsent: 3), .sameAccount)
    XCTAssertEqual(AccountRules.change(current: "s.1", incoming: "s.2", unsent: 3), .blocked(unsent: 3))
    XCTAssertEqual(AccountRules.change(current: "s.1", incoming: "s.2", unsent: 3, discard: true), .replace)
    XCTAssertEqual(AccountRules.change(current: "s.1", incoming: "t.1", unsent: 0), .replace)
  }

  // Before the watch's first unlock nothing kept reads: no account is no proof of none (fe#216).
  func testAPairWaitsWhileNothingKeptReads() {
    XCTAssertEqual(AccountRules.change(current: nil, incoming: "s.1", unsent: 0, readable: false), .wait)
    XCTAssertEqual(AccountRules.change(current: nil, incoming: "s.1", unsent: 0, discard: true, readable: false), .wait)
    XCTAssertEqual(AccountRules.change(current: "s.1", incoming: "s.2", unsent: 2, readable: false), .wait)
    XCTAssertEqual(AccountRules.change(current: nil, incoming: "s.1", unsent: 0, readable: true), .signIn)
  }

  // An expired pair that comes after the unlock is never tried: the pair that waited still signs in.
  func testAnExpiredPairDoesNotEndTheWaitOfAValidOne() {
    XCTAssertFalse(AccountRules.endsWait(readable: true, incomingExpired: true, waitingExpired: false))
    // A pair that can be tried stands for the one that waited, and the waiting pair's own turn ends it.
    XCTAssertTrue(AccountRules.endsWait(readable: true, incomingExpired: false, waitingExpired: false))
    // Run out as well (or the expired pair is the one that waited): nothing is left to sign in with.
    XCTAssertTrue(AccountRules.endsWait(readable: true, incomingExpired: true, waitingExpired: true))
    // Still before the first unlock: the turn only makes a pair wait.
    XCTAssertFalse(AccountRules.endsWait(readable: false, incomingExpired: false, waitingExpired: false))
    XCTAssertFalse(AccountRules.endsWait(readable: false, incomingExpired: true, waitingExpired: true))
    // None waiting.
    XCTAssertFalse(AccountRules.endsWait(readable: true, incomingExpired: false, waitingExpired: nil))
  }

  func testSigningOutIsBlockedWhileEventsWaitUnlessDiscarded() {
    XCTAssertEqual(AccountRules.signOut(unsent: 2, discard: false), .blocked(unsent: 2))
    XCTAssertEqual(AccountRules.signOut(unsent: 2, discard: true), .allowed)
    XCTAssertEqual(AccountRules.signOut(unsent: 0, discard: false), .allowed)
  }

  // D6 (fe#219): a pair for the account signed in keeps the token only on the server's word that it
  // signs in as the pair's user.
  func testASameAccountPairKeepsTheTokenOnlyWhenTheServerNamesItsUser() {
    XCTAssertTrue(AccountRules.keepsToken(meUserId: 7, userId: 7))
    XCTAssertFalse(AccountRules.keepsToken(meUserId: 8, userId: 7), "the token signs in as someone else")
    // A 401, any other refusal, a body with no id, no answer at all: the exchange decides.
    XCTAssertFalse(AccountRules.keepsToken(meUserId: nil, userId: 7))
  }

  // fe#322: exchanged anyway (no word on the token kept), the old token's session ends on the server.
  func testAnExchangeForTheSameAccountEndsTheTokenItReplaces() {
    XCTAssertTrue(AccountRules.endsKeptToken(.sameAccount, kept: "old", new: "new"))
    XCTAssertFalse(AccountRules.endsKeptToken(.sameAccount, kept: "same", new: "same"), "never the token now kept")
    XCTAssertFalse(AccountRules.endsKeptToken(.sameAccount, kept: nil, new: "new"), "none kept")
    XCTAssertFalse(AccountRules.endsKeptToken(.sameAccount, kept: "", new: "new"))
    XCTAssertFalse(AccountRules.endsKeptToken(.replace, kept: "old", new: "new"), "a replace ends its own")
    XCTAssertFalse(AccountRules.endsKeptToken(.signIn, kept: "old", new: "new"))
  }
}

@MainActor
final class BackgroundSyncTests: XCTestCase {
  func testOnlyASuccessWithAnAnswerIsApplied() throws {
    let body = try Wire.encoder.encode(SyncResponse(serverTime: "2026-10-25T08:00:00Z", results: [], progress: nil))
    XCTAssertEqual(BackgroundSync.outcome(status: 200, body: body, itself: true),
                   .answered(SyncResponse(serverTime: "2026-10-25T08:00:00Z", results: [], progress: nil)))
    XCTAssertEqual(BackgroundSync.outcome(status: nil, body: nil, itself: true), .keep)
    XCTAssertEqual(BackgroundSync.outcome(status: 413, body: body, itself: true), .keep)
    XCTAssertEqual(BackgroundSync.outcome(status: 401, body: body, itself: true), .keep)
    XCTAssertEqual(BackgroundSync.outcome(status: 200, body: Data("<html>".utf8), itself: true), .keep)
    // fe#568: the system followed a redirect elsewhere by itself. No answer to the batch, whatever it says.
    XCTAssertEqual(BackgroundSync.outcome(status: 200, body: body, itself: false), .keep)
  }

  // fe#568: a hand-over waits for the session's tasks to be listed.
  func testAnUploadTakenBackBeforeItsTaskIsMadeIsNotSent() throws {
    let turn = UploadTurn()
    var sent: [UInt64] = []
    func begin(_ base: String) -> UInt64 {
      let number = turn.next()
      turn.begin(number, to: base)
      return number
    }
    func take(_ number: UInt64) -> Bool {
      let taken = turn.take(number) { sent.append(number) }
      XCTAssertEqual(taken, sent.last == number)
      return taken
    }
    let at = try XCTUnwrap(URLEndpoint("https://books.example.com:443/"))
    let other = try XCTUnwrap(URLEndpoint("https://away.example.com"))

    XCTAssertTrue(take(begin("https://books.example.com")), "handed over")
    let disproved = begin("https://books.example.com")
    turn.end(to: at)
    XCTAssertFalse(take(disproved), "its address disproved meanwhile")
    let elsewhere = begin("https://books.example.com")
    turn.end(to: other)
    XCTAssertTrue(take(elsewhere), "another address disproved")
    let ended = begin("https://books.example.com")
    turn.end()
    XCTAssertFalse(take(ended), "signed out")
    let older = begin("https://books.example.com")
    let newer = begin("https://away.example.com")
    turn.end(to: at)
    XCTAssertFalse(take(older), "overtaken")
    XCTAssertTrue(take(newer), "the older one's address is not its own")
    XCTAssertGreaterThan(newer, older)

    // Taken back, with the clock set back since: still numbered after it, so a late callback of it can't
    // delete the next one's body.
    let ahead = UInt64.max - 2
    turn.begin(ahead, to: "https://books.example.com")
    turn.end(to: at)
    XCTAssertFalse(take(ahead), "taken back")
    let next = begin("https://books.example.com")
    XCTAssertGreaterThan(next, ahead)
    turn.end()
    XCTAssertGreaterThan(turn.next(), next)
  }

  func testTheTagRoundTripsAndAppliesOnlyToItsAccount() {
    let tag = SyncUploadTag(accountId: "s.1", events: [listen("a"), listen("b")])
    XCTAssertEqual(BackgroundSync.tag(BackgroundSync.describe(tag)), tag)
    XCTAssertNil(BackgroundSync.tag("not json", as: SyncUploadTag.self))
    XCTAssertTrue(BackgroundSync.applies(tag, accountId: "s.1"))
    XCTAssertFalse(BackgroundSync.applies(tag, accountId: "s.2"))
    XCTAssertFalse(BackgroundSync.applies(tag, accountId: nil))
    XCTAssertFalse(BackgroundSync.applies(SyncUploadTag(accountId: "s.1", events: []), accountId: "s.1"))
  }

  func testABackgroundAnswerIsAppliedLikeAForegroundOne() async throws {
    let acks = AckStore(url: nil)
    let o = Outbox(directory: nil, acks: acks, deviceId: deviceId)
    o.append([listen("a"), listen("b"), listen("c")])
    let body = try XCTUnwrap(o.backgroundBody())
    XCTAssertNil(body.sentAt)
    // A foreground flush answered "c" meanwhile.
    o.apply(SyncResponse(serverTime: nil, results: [SyncResult(id: "c", status: "applied")], progress: nil),
            sent: o.events.filter { $0.id == "c" }, sentAt: nil, answeredAt: nil, tookStay: false)
    let answer = SyncResponse(
      serverTime: "2026-10-25T08:00:00Z",
      results: [SyncResult(id: "a", status: "applied"), SyncResult(id: "b", status: "rejected", reason: "no_access"),
                SyncResult(id: "c", status: "duplicate")],
      progress: [row(version: 9)])
    var rows: [ProgressRow] = []
    o.onAnswer = { r, _ in rows = r }
    o.applyBackground(answer, tag: SyncUploadTag(accountId: "s.1", events: body.events))
    XCTAssertTrue(o.events.isEmpty)
    XCTAssertEqual(o.couldNotSync().map(\.event.id), ["b"])
    XCTAssertEqual(o.couldNotSync().first?.reason, "no_access")
    XCTAssertEqual(acks.ackVersion(BookRef(libraryId: 3, path: "Author/Book")), 9)
    XCTAssertEqual(rows.map(\.version), [9])
    XCTAssertNil(o.state.clockSkewMs)
  }
}

final class DebugPairTests: XCTestCase {
  func testAPairMessageReadsFromJSONText() throws {
    let json = """
      {"v":1,"type":"pair","server_id":"srv","server_name":"Home","user_id":2,"user_name":"kode",
       "base_url":"http://192.168.1.5:8080","server_url":"http://192.168.1.5:8080","addresses":{},
       "pairing_token":"tok","expires_at":"2026-11-04T12:00:00Z","phone_name":"Simulator"}
      """
    guard case .pair(let p)? = PhoneMessages.decodeJSON(json) else { return XCTFail("not a pair") }
    XCTAssertEqual(p.accountId, "srv.2")
    XCTAssertEqual(p.baseURL, "http://192.168.1.5:8080")
    XCTAssertNil(PhoneMessages.decodeJSON("{"))
    XCTAssertNil(PhoneMessages.decodeJSON(#"{"v":2,"type":"pair"}"#))
  }
}

final class WaitingPairTests: XCTestCase {
  func testAWakeCanTakeThePairAfterUnlockOrEndItAtExpiry() {
    let now = Date()
    let expiry = now.addingTimeInterval(600)
    XCTAssertFalse(AccountRules.retryWaitingPair(readable: false, expiresAt: expiry, now: now))
    XCTAssertTrue(AccountRules.retryWaitingPair(readable: true, expiresAt: expiry, now: now))
    XCTAssertTrue(AccountRules.retryWaitingPair(readable: false, expiresAt: expiry, now: expiry))
    XCTAssertFalse(AccountRules.retryWaitingPair(readable: true, expiresAt: nil, now: now))
  }
}
