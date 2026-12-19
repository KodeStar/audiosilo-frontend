import XCTest

@testable import WatchCore

/// The phone's bookkeeping of the transfers it cancelled (modules/audiosilo-watch/ios).
final class CancelledTransfersTests: XCTestCase {
  private let book: [String: Any] = [
    "v": 1, "type": "book", "server_id": "srv", "user_id": 7, "library_id": 2, "path": "A/B",
    "title": "B", "sent_at": "2026-11-12T10:00:00.000Z",
  ]

  func testACancelledTransferIsKnownByItsIdNotItsObjectAndOnce() {
    var cancelled = CancelledTransfers()
    let sent = CancelledTransfers.stamped(book)
    cancelled.note(sent)
    // The system's report brings the dictionary back, whatever object it hangs on.
    let reported = NSDictionary(dictionary: sent) as? [String: Any] ?? [:]
    XCTAssertTrue(cancelled.take(reported))
    XCTAssertFalse(cancelled.take(reported))
  }

  func testTheCopySentInItsPlaceIsNotTheCancelledOne() {
    var cancelled = CancelledTransfers()
    let sent = CancelledTransfers.stamped(book)
    let copy = CancelledTransfers.stamped(sent)
    cancelled.note(sent)
    // The copy could not be delivered: that is a failure, whichever of the two is reported first.
    XCTAssertFalse(cancelled.take(copy))
    XCTAssertTrue(cancelled.take(sent))
  }

  func testOneQueuedBeforeTheIdsGoesByItsBookAndSend() {
    var cancelled = CancelledTransfers()
    cancelled.note(book)
    XCTAssertFalse(cancelled.take(CancelledTransfers.stamped(book)))
    XCTAssertFalse(cancelled.take(book.merging(["sent_at": "2026-11-12T10:00:01.000Z"]) { _, new in new }))
    XCTAssertTrue(cancelled.take(book))
  }

  func testAWatchReadsAStampedMessageAsBefore() {
    XCTAssertEqual(PhoneMessages.decode(CancelledTransfers.stamped(book)), PhoneMessages.decode(book))
    XCTAssertNotNil(PhoneMessages.decode(CancelledTransfers.stamped(book)))
    XCTAssertTrue(PropertyListSerialization.propertyList(CancelledTransfers.stamped(book), isValidFor: .binary))
  }
}
