import XCTest

@testable import WatchCore

final class WatchScreenTests: XCTestCase {
  func testAWholeBookChapterHasJustTheBookHeadingAndNoChapterChoices() {
    let book = makeBook(duration: 90, chapters: [ch(title: "T", end: 90)])
    let timeline = Timeline(book: book, chapters: nil)
    let times = NowPlayingTimes.of(chapters: timeline.chapters, position: 15, total: timeline.total, bookTitle: book.title)
    XCTAssertNil(times.heading(for: book.title))
    XCTAssertFalse(timeline.hasChapterChoices)
    XCTAssertEqual(times.elapsed, 15)
    XCTAssertEqual(times.duration, 90)

    let parts = [ch(title: "One", end: 40), ch(index: 1, title: "Two", start: 40, end: 90, bookOffset: 40)]
    XCTAssertTrue(Timeline(book: makeBook(chapters: parts), chapters: nil).hasChapterChoices)
    XCTAssertEqual(NowPlayingTimes.of(chapters: parts, position: 45, total: 90, bookTitle: "T").heading(for: "T"), "Two")
  }

  func testContinueExplainsEmptyFilteredLoadingAndFailedLists() {
    XCTAssertEqual(ContinueOrder.status(total: 2, visible: 0, loading: false, problem: ""),
                   "Your books in progress are listed under On the way.")
    XCTAssertNil(ContinueOrder.status(total: 2, visible: 1, loading: false, problem: ""))
    XCTAssertEqual(ContinueOrder.status(total: 0, visible: 0, loading: true, problem: ""), "Loading")
    XCTAssertEqual(ContinueOrder.status(total: 0, visible: 0, loading: false, problem: ""), "Nothing in progress")
    XCTAssertEqual(ContinueOrder.status(total: 2, visible: 0, loading: false, problem: "Offline"), "Offline")
    // A refresh under way after a failed one: an empty list says Loading, rows keep the problem.
    XCTAssertEqual(ContinueOrder.status(total: 0, visible: 0, loading: true, problem: "Offline"), "Loading")
    XCTAssertEqual(ContinueOrder.status(total: 2, visible: 2, loading: true, problem: "Offline"), "Offline")
  }

  func testABlankTitleFallsBackToTheFolderName() {
    let progress = ProgressRow(libraryId: 1, path: "Author/Folder", position: 5, duration: 10,
                               finished: false, version: 1, updatedAt: "now")
    var book = makeBook(duration: 10)
    book.title = "  "
    XCTAssertEqual(ContinueRow(progress: progress, book: book, readAt: nil).title, "Folder")
  }

  // fe#540 S1, Wear's ContinueRows.build: a fresh read with a blank title keeps the title shown.
  func testAFreshReadWithABlankTitleKeepsTheOneShown() {
    let progress = ProgressRow(libraryId: 1, path: "Author/Folder", position: 5, duration: 10,
                               finished: false, version: 1, updatedAt: "now")
    var book = makeBook(duration: 10)
    book.title = " "
    XCTAssertEqual(ContinueRow(progress: progress, book: book, readAt: Date(), shown: "Shown").title, "Shown")
    XCTAssertEqual(ContinueRow(progress: progress, book: book, readAt: Date(), shown: "  ").title, "Folder")
    book.title = "Retagged"
    XCTAssertEqual(ContinueRow(progress: progress, book: book, readAt: Date(), shown: "Shown").title, "Retagged",
                   "a title the server gives is its word")
  }

  func testARetaggedTitleReachesAKeptCopyOnlyWhenItChanged() {
    var fresh = makeBook()
    // Unchanged: nothing to write.
    XCTAssertNil(TitleRefresh.of(title: "T", author: "A", fresh: fresh))
    fresh.title = "New"
    XCTAssertEqual(TitleRefresh.of(title: "T", author: "A", fresh: fresh)?.title, "New")
    XCTAssertEqual(TitleRefresh.of(title: "T", author: "A", fresh: fresh)?.author, "A")
    // A changed author alone, or one the server dropped, is the server's word.
    fresh.title = "T"
    fresh.author = "B"
    XCTAssertEqual(TitleRefresh.of(title: "T", author: "A", fresh: fresh)?.author, "B")
    fresh.author = nil
    let dropped = TitleRefresh.of(title: "T", author: "A", fresh: fresh)
    XCTAssertNotNil(dropped)
    XCTAssertNil(dropped?.author)
    // A blank title keeps the one shown, and on its own changes nothing.
    fresh.title = "  "
    fresh.author = "A"
    XCTAssertNil(TitleRefresh.of(title: "T", author: "A", fresh: fresh))
    fresh.author = "B"
    XCTAssertEqual(TitleRefresh.of(title: "T", author: "A", fresh: fresh)?.title, "T")
  }

  func testNewProgressKeepsCachedMetadataWhenAnItemReadFails() {
    var progress = ProgressRow(libraryId: 1, path: "Author/A", position: 5, duration: 0,
                               finished: false, version: 2, updatedAt: "first")
    let fallback = ContinueRow(progress: progress, book: nil, readAt: nil)
    XCTAssertEqual(fallback.title, "A")
    XCTAssertEqual(fallback.fraction, 0)

    let readAt = Date()
    var row = ContinueRow(progress: progress, book: makeBook(duration: 90), readAt: readAt)
    progress.version = 3
    progress.position = 45
    row.updateProgress(progress)
    XCTAssertEqual(row.title, "T")
    XCTAssertEqual(row.author, "A")
    XCTAssertEqual(row.fraction, 0.5)
    XCTAssertEqual(row.progress.version, 3)
    XCTAssertEqual(row.metadataReadAt, readAt)
  }

  func testOldContinueFileOpensOfflineAndIsDueForFreshTitles() throws {
    let saved = Data(#"[{"ref":{"libraryId":1,"path":"a"},"title":"A","position":15,"duration":60,"updatedAt":"then"}]"#.utf8)
    let row = try XCTUnwrap(JSONDecoder().decode([ContinueRow].self, from: saved).first)
    XCTAssertEqual(row.progress.ref, BookRef(libraryId: 1, path: "a"))
    XCTAssertEqual(row.progress.version, 0)
    XCTAssertEqual(row.progress.updatedAt, "then")
    XCTAssertEqual(row.fraction, 0.25)
    XCTAssertTrue(row.needsMetadata(at: Date()))

    let now = Date()
    var fresh = row
    fresh.metadataReadAt = now
    fresh.progress.version = 7
    fresh.progress.playbackSpeed = 1.25
    fresh.progress.deviceId = "phone"
    XCTAssertFalse(fresh.needsMetadata(at: now.addingTimeInterval(3600)))
    XCTAssertTrue(fresh.needsMetadata(at: now.addingTimeInterval(24 * 3600)))
    XCTAssertEqual(try JSONDecoder().decode(ContinueRow.self, from: JSONEncoder().encode(fresh)), fresh)
  }
}
