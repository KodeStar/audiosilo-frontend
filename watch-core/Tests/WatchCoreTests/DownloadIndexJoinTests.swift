// The download index read late joins what was queued meanwhile, unless every book was removed
// meanwhile (an account left): then what it holds is dropped (fe#323).
import XCTest

@testable import WatchCore

private struct Row: Identifiable, Equatable {
  var id: String
  var account: String
}

final class DownloadIndexJoinTests: XCTestCase {
  private let kept = [Row(id: "1|a", account: "old"), Row(id: "1|b", account: "old")]

  func testQueuedMeanwhileJoinsTheIndexOnceEach() {
    let since = [Row(id: "1|b", account: "new"), Row(id: "1|c", account: "new")]
    let joined = DownloadIndexJoin.join(kept: kept, since: since, forgotten: false)
    XCTAssertEqual(joined.records.map(\.id), ["1|a", "1|b", "1|c"])
    XCTAssertEqual(joined.records[1].account, "old", "the index's copy first")
    XCTAssertEqual(joined.dropped, [])
  }

  func testAnAccountLeftWhileTheIndexWasUnreadDropsWhatItHolds() {
    // The account was replaced with the index unread: `removeAll` cleared memory only, and the
    // new account queued a book since. The old account's books must not join under it.
    let since = [Row(id: "1|b", account: "new")]
    let joined = DownloadIndexJoin.join(kept: kept, since: since, forgotten: true)
    XCTAssertEqual(joined.records, since)
    XCTAssertEqual(joined.dropped, kept)
  }

  func testNothingQueuedAndNothingForgottenIsTheIndex() {
    let joined = DownloadIndexJoin.join(kept: kept, since: [Row](), forgotten: false)
    XCTAssertEqual(joined.records, kept)
    XCTAssertEqual(DownloadIndexJoin.join(kept: kept, since: [Row](), forgotten: true).records, [])
  }
}

extension DownloadIndexJoinTests {
  func testOnlyUnreferencedBookDirectoriesAreRemoved() throws {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? fm.removeItem(at: root) }
    let kept = UUID().uuidString, orphan = UUID().uuidString
    for folder in [kept, orphan, ".staging", "other"] {
      try fm.createDirectory(at: root.appendingPathComponent(folder), withIntermediateDirectories: true)
    }
    let link = UUID().uuidString, file = UUID().uuidString
    try fm.createSymbolicLink(at: root.appendingPathComponent(link), withDestinationURL: root.appendingPathComponent(kept))
    try Data().write(to: root.appendingPathComponent(file))
    DownloadIndexJoin.removeOrphans(in: root, keeping: [kept])
    XCTAssertEqual(Set(try fm.contentsOfDirectory(atPath: root.path)), [kept, ".staging", "other", link, file])
  }

  func testUnlockReplaysTerminalEventsInOrderOnceWithoutBufferingProgress() {
    var pending = DeferredDownloadEvents()
    let tag = DownloadTaskTag(book: "1|a", path: "a.m4a")
    let staged = URL(fileURLWithPath: "/staging/copy")
    pending.hold(.progress(tag, fraction: 0.5))
    pending.hold(.failed(tag, resumeData: Data([1]), authorization: "Bearer first"))
    pending.hold(.finished(tag, staged: staged))
    let events = pending.take(ownedBy: [tag.book]).map { $0.0 }
    XCTAssertEqual(events.count, 2)
    guard events.count == 2, case .failed(let first, let resume, let authorization) = events[0],
          case .finished(let second, let file) = events[1] else { return XCTFail("lost or reordered transfer") }
    XCTAssertEqual(first, tag)
    XCTAssertEqual(resume, Data([1]))
    XCTAssertEqual(authorization, "Bearer first")
    XCTAssertEqual(second, tag)
    XCTAssertEqual(file, staged)
    XCTAssertTrue(pending.take(ownedBy: [tag.book]).isEmpty)
  }

  func testASetAsideOrForgottenIndexCannotGiveItsStagedAudioToANewCopy() throws {
    let tag = DownloadTaskTag(book: "1|same", path: "book.m4a")
    let staged = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data([1]).write(to: staged)
    var pending = DeferredDownloadEvents()
    pending.hold(.finished(tag, staged: staged))
    pending.hold(.failed(tag, resumeData: Data([2]), authorization: "Bearer departed"))
    XCTAssertTrue(pending.take(ownedBy: []).isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: staged.path))
  }

  func testTokenReplacementRejectsOnlyThePreviousRequestsErrors() {
    let tag = DownloadTaskTag(book: "1|same", path: "book.m4a", folder: "copy")
    let refused = APIError(status: 401, body: nil, retryAfterHeader: nil)
    func refusal(_ sent: String?) -> DownloadEvent { .refused(tag, refused, authorization: sent) }
    func broken(_ sent: String?) -> DownloadEvent { .failed(tag, resumeData: Data([1]), authorization: sent) }
    // The index and token are read after the first unlock. Decide against the token then.
    var pending = DeferredDownloadEvents()
    pending.hold(refusal("old"))
    pending.hold(broken("old"))
    pending.hold(refusal("current"))
    pending.hold(broken("current"))
    pending.hold(.failed(tag, resumeData: nil, authorization: "current")) // Could not stage the completed file.
    pending.hold(.finished(tag, staged: URL(fileURLWithPath: "/staging/audio")))
    let delivered = pending.take(ownedBy: [tag.book]).map { $0.0 }
    XCTAssertEqual(delivered.map { $0.applies(currentAuthorization: "current") }, [false, false, true, true, true, true])
    XCTAssertEqual(delivered.map(\.authorization), ["old", "old", "current", "current", "current", nil])
    XCTAssertFalse(refusal(nil).applies(currentAuthorization: "current"))
    XCTAssertFalse(broken("old").applies(currentAuthorization: nil))
  }
}
