import XCTest
@testable import WatchCore

final class PlaybackAttemptTests: XCTestCase {
  func testFailedFileKeepsItsOwnPlaceAfterThePlayerSkipsToAnotherTiedFile() throws {
    let t = Timeline(book: makeBook(files: [
      file("one", seq: 1, duration: 0), file("two", seq: 2, duration: 0), file("three", seq: 3, duration: 0),
    ]))
    var queue = WatchQueuePlaces()
    let heard = Date(timeIntervalSinceReferenceDate: 100)
    queue.record(file: 1, at: 42, advancedAt: heard)
    queue.record(file: 2, at: 0.5, advancedAt: heard.addingTimeInterval(1))
    queue.dropped(failedFile: 1, currentFile: 2)
    let retry = try XCTUnwrap(queue.place)
    XCTAssertEqual(t.spanEnd(index: retry.index, positionInTrack: retry.positionInTrack),
                   SpanEnd(pos: 42, file: "two", filePos: 42))
    XCTAssertEqual(queue.lastAdvance, heard)
  }

  func testFailureBeforeAFilePlaysRetriesItFromItsStart() throws {
    var queue = WatchQueuePlaces()
    let heard = Date(timeIntervalSinceReferenceDate: 100)
    queue.record(file: 3, at: 123, advancedAt: heard)
    queue.record(file: 5, at: 0.5, advancedAt: heard.addingTimeInterval(1))
    queue.dropped(failedFile: 4, currentFile: 5)
    let retry = try XCTUnwrap(queue.place)
    XCTAssertEqual(retry.index, 4)
    XCTAssertEqual(retry.positionInTrack, 0)
    XCTAssertEqual(queue.lastAdvance, heard)
  }

  func testTimeoutOrResetKeepsTheCurrentFileOrTheLastKnownSeekOfAnEmptyPlayer() throws {
    var queue = WatchQueuePlaces()
    queue.record(file: 2, at: 65)
    var reset = queue
    queue.dropped(failedFile: nil, currentFile: 3)
    let current = try XCTUnwrap(queue.place)
    XCTAssertEqual(current.index, 3)
    XCTAssertEqual(current.positionInTrack, 0)
    reset.dropped(failedFile: nil, currentFile: nil)
    let last = try XCTUnwrap(reset.place)
    XCTAssertEqual(last.index, 2)
    XCTAssertEqual(last.positionInTrack, 65)
  }

  func testPauseThenResumeNearTheOldDeadlineGivesTheNewAttemptItsOwnTime() {
    var attempt = PlaybackAttempt()
    let oldTimeout = attempt.advance()
    XCTAssertTrue(attempt.timedOut(oldTimeout, settling: true, playing: true))
    attempt.advance() // Paused while the first item is still settling.
    let resumedTimeout = attempt.advance()
    XCTAssertFalse(attempt.timedOut(oldTimeout, settling: true, playing: true))
    XCTAssertFalse(attempt.accepts(oldTimeout), "a landed-status recheck from the old play is stale too")
    XCTAssertTrue(attempt.timedOut(resumedTimeout, settling: true, playing: true))
  }

  func testARebuiltOrStoppedQueueIgnoresThePreviousDeadline() {
    var attempt = PlaybackAttempt()
    let firstQueue = attempt.advance()
    let nextQueue = attempt.advance()
    XCTAssertFalse(attempt.timedOut(firstQueue, settling: true, playing: true))
    XCTAssertTrue(attempt.timedOut(nextQueue, settling: true, playing: true))
    attempt.advance() // Stopped and unloaded.
    XCTAssertFalse(attempt.accepts(nextQueue))
  }

  func testALandedOrPausedQueueDoesNotTimeOut() {
    var attempt = PlaybackAttempt()
    let token = attempt.advance()
    XCTAssertFalse(attempt.timedOut(token, settling: false, playing: true))
    XCTAssertFalse(attempt.timedOut(token, settling: true, playing: false))
  }

  func testStartAndSettlingFailuresOfferRetryWithoutTellingTheListenerToDeleteTheBook() {
    for failure in [PlaybackFailure.audioStart, .settling] {
      XCTAssertTrue(failure.message.contains("Play again"))
      XCTAssertFalse(failure.message.contains("Remove"))
      XCTAssertFalse(failure.message.contains("download"))
    }
    XCTAssertTrue(PlaybackFailure.damagedDownload.message.contains("download it again"))
  }

  func testOnlyAMissingOrUnreadableFileIsADamagedDownload() {
    let unparsable = NSError(domain: "AVFoundationErrorDomain", code: -11829)
    let undecodable = NSError(domain: "AVFoundationErrorDomain", code: -11821)
    let missing = NSError(domain: NSURLErrorDomain, code: NSURLErrorFileDoesNotExist)
    let wrappedMissing = NSError(
      domain: "AVFoundationErrorDomain", code: -11800,
      userInfo: [NSUnderlyingErrorKey: NSError(domain: NSPOSIXErrorDomain, code: Int(ENOENT))])
    for error in [unparsable, undecodable, missing, wrappedMissing] {
      XCTAssertEqual(PlaybackFailure.ofItemError(error), .damagedDownload, "\(error)")
    }
    let refused = NSError(domain: "AVFoundationErrorDomain", code: -11800)
    let sessionDenied = NSError(domain: "NSOSStatusErrorDomain", code: 561_017_449)
    for error in [refused, sessionDenied] {
      XCTAssertEqual(PlaybackFailure.ofItemError(error), .audioStart, "\(error)")
    }
    XCTAssertEqual(PlaybackFailure.ofItemError(nil), .audioStart)
  }
}
