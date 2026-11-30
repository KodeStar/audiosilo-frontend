import CryptoKit
import XCTest

@testable import WatchCore

final class DownloadResumeStoreTests: XCTestCase {
  private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  private var store: DownloadResumeStore {
    DownloadResumeStore(directory: directory, sha256: { SHA256.hash(data: $0).map { String(format: "%02x", $0) }.joined() })
  }
  private let tag = DownloadTaskTag(book: "3|book", path: "book/part.m4b", folder: "copy")
  private let data = Data([1, 2, 3])

  override func tearDown() {
    try? FileManager.default.removeItem(at: directory)
    super.tearDown()
  }

  @discardableResult
  private func save(_ data: Data?, _ tag: DownloadTaskTag) -> Bool {
    store.save(data, for: tag)
  }

  private func read(_ tag: DownloadTaskTag, expecting size: Int64 = 10) -> Data? {
    store.take(tag, previousBytes: 10, expectedBytes: size)
  }

  func testRelaunchRecoversOnlyTheSameCopyFileAndSize() {
    XCTAssertTrue(save(data, tag))
    XCTAssertNil(read(DownloadTaskTag(book: tag.book, path: tag.path, folder: "replacement")))
    XCTAssertNil(read(DownloadTaskTag(book: tag.book, path: "another", folder: tag.folder)))
    XCTAssertNil(read(DownloadTaskTag(book: "another", path: tag.path, folder: tag.folder)))
    XCTAssertEqual(read(tag), data) // Each access to store opens the same directory afresh.
    XCTAssertNil(read(tag)) // A transfer takes it once.
    XCTAssertTrue(save(data, tag))
    XCTAssertNil(read(tag, expecting: 20)) // The file changed size: dropped, not kept for later.
    XCTAssertNil(read(tag))
  }

  func testRemovalAndNewTokenDiscardTheOldRequest() {
    XCTAssertTrue(save(data, tag))
    store.remove(tag)
    XCTAssertNil(read(tag))
    XCTAssertTrue(save(data, tag))
    store.removeAll()
    XCTAssertNil(read(tag))
    XCTAssertTrue(save(data, tag))
    XCTAssertFalse(save(nil, tag))
    XCTAssertNil(read(tag))
  }

  func testCacheEvictsOldestAndDropsAnOversizedReplacement() throws {
    let old = Data([8])
    XCTAssertTrue(save(old, tag))
    let fm = FileManager.default
    let file = try XCTUnwrap(fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil).first)
    try fm.setAttributes([.modificationDate: Date(timeIntervalSince1970: 100)], ofItemAtPath: file.path)
    for n in 0..<DownloadResumeStore.maxFiles {
      XCTAssertTrue(save(data, DownloadTaskTag(book: tag.book, path: "book/part-\(n).m4b", folder: tag.folder)))
    }
    XCTAssertNil(read(tag))
    XCTAssertEqual(try fm.contentsOfDirectory(atPath: directory.path).count, DownloadResumeStore.maxFiles)
    XCTAssertTrue(save(data, tag))
    XCTAssertFalse(save(Data(repeating: 1, count: DownloadResumeStore.maxBytesPerFile + 1), tag))
    XCTAssertNil(read(tag))
  }
}
