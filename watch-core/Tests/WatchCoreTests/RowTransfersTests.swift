import XCTest

@testable import WatchCore

/// The phone's record of its `book` and `remove` transfers (modules/audiosilo-watch/ios).
final class RowTransfersTests: XCTestCase {
  private let book: [String: Any] = [
    "v": 1, "type": "book", "server_id": "srv", "user_id": 7, "library_id": 2, "path": "A/B",
    "title": "B", "sent_at": "2026-11-12T10:00:00.000Z",
  ]
  private let pair: [String: Any] = ["v": 1, "type": "pair", "server_id": "srv", "user_id": 7]

  private func paths(_ rows: RowTransfers) -> [String] { rows.failed.compactMap { $0["path"] as? String } }

  func testACancelledTransferIsNoFailureWhateverObjectItsReportHangsOn() {
    var rows = RowTransfers()
    let sent = rows.sending(book)
    rows.cancelling(sent)
    _ = rows.sending(sent)
    // The copy sent in its place was delivered first, so nothing is outstanding any more.
    let reported = NSDictionary(dictionary: sent) as? [String: Any] ?? [:]
    rows.finished(reported, error: true, outstanding: [])
    XCTAssertEqual(paths(rows), [])
  }

  func testTheCopySentInItsPlaceCanStillFail() {
    var rows = RowTransfers()
    let sent = rows.sending(book)
    rows.cancelling(sent)
    let copy = rows.sending(sent)
    rows.finished(copy, error: true, outstanding: [])
    XCTAssertEqual(paths(rows), ["A/B"])
    // The cancelled one's report, whichever of the two comes first, changes nothing.
    rows.finished(sent, error: true, outstanding: [])
    XCTAssertEqual(paths(rows), ["A/B"])
  }

  func testAFailureIsKeptOncePerRowUntilSentAgain() {
    var rows = RowTransfers()
    for _ in 1...2 { rows.finished(rows.sending(book), error: true, outstanding: []) }
    rows.finished(book.merging(["path": "C/D"]) { _, new in new }, error: true, outstanding: [])
    XCTAssertEqual(paths(rows), ["A/B", "C/D"])
    _ = rows.sending(book)
    XCTAssertEqual(paths(rows), ["C/D"])
    rows.watchChanged()
    XCTAssertEqual(paths(rows), [])
  }

  func testADeliveryAnotherTransferOfTheRowOrAPairIsNoFailure() {
    var rows = RowTransfers()
    let sent = rows.sending(book)
    rows.finished(sent, error: false, outstanding: [])
    // The last run moved it: its id is unknown here, and its copy is still on its way.
    rows.finished(sent, error: true, outstanding: [pair, rows.sending(book)])
    rows.finished(pair, error: true, outstanding: [])
    XCTAssertEqual(paths(rows), [])
    rows.finished(sent, error: true, outstanding: [pair, book.merging(["type": "remove"]) { _, new in new }])
    XCTAssertEqual(paths(rows), ["A/B"])
  }

  func testOneQueuedBeforeTheIdsGoesByItsBookAndSend() {
    var rows = RowTransfers()
    rows.cancelling(book)
    rows.finished(book, error: true, outstanding: [])
    XCTAssertEqual(paths(rows), [])
    rows.cancelling(book)
    rows.finished(book.merging(["sent_at": "2026-11-12T10:00:01.000Z"]) { _, new in new }, error: true, outstanding: [])
    XCTAssertEqual(paths(rows), ["A/B"])
  }

  func testAWatchReadsAStampedMessageAsBefore() {
    var rows = RowTransfers()
    XCTAssertNotNil(PhoneMessages.decode(book))
    XCTAssertEqual(PhoneMessages.decode(rows.sending(book)), PhoneMessages.decode(book))
  }
}
