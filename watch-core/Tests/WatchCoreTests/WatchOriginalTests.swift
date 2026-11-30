import CryptoKit
import XCTest

@testable import WatchCore

final class WatchOriginalTests: XCTestCase {
  private func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  func testApprovedTimelineAndChangedBook() throws {
    let fixture = try XCTUnwrap(Bundle.module.url(forResource: "phone-messages", withExtension: "json"))
    let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: [String: Any]])
    let approved = try XCTUnwrap(wire["original_book"]?["original_files_sha256"] as? String)
    var book = Book(relPath: "Été", title: "Été", duration: 3600, codec: "aac", isFolder: true)
    let a = FileSpec(path: "Été/01.M4A", duration: 1800, size: 100)
    let b = FileSpec(path: "Été/02.mp4", duration: 1800, size: 200)
    func sizes(_ files: [FileSpec], _ approval: String? = approved) -> [Int64]? {
      RenditionPlan.originalSizes(book: book, files: files, approved: approval, sha256: digest)
    }
    XCTAssertEqual(sizes([a, b]), [100, 200])
    XCTAssertNil(sizes([a, b], nil))
    XCTAssertNil(sizes([a]))
    XCTAssertNil(sizes([b, a]))
    var changed = b
    changed.size += 1
    XCTAssertNil(sizes([a, changed]))
    book.codec = "alac"
    XCTAssertNil(sizes([a, b]))
    let unknown = FileSpec(path: "Été/01.mp3", duration: 1, size: 12)
    book.codec = "aac"
    XCTAssertNil(sizes([unknown], digest(Data((unknown.path + "\0" + "12\0").utf8))))
  }

  func testChapteredSingleFileUsesItemSize() {
    let book = Book(relPath: "Book.M4B", title: "Book", duration: 1, size: 200, codec: "aac", isFolder: false)
    let file = FileSpec(path: book.relPath, duration: 1, size: 0)
    let approved = digest(Data((file.path + "\0" + "200\0").utf8))
    XCTAssertEqual(RenditionPlan.originalSizes(book: book, files: [file], approved: approved, sha256: digest), [200])
    let explicit = FileSpec(path: book.relPath, duration: 1, size: 250)
    XCTAssertNil(RenditionPlan.originalSizes(book: book, files: [explicit], approved: approved, sha256: digest))
    for (path, ext) in [("a/b.M4B", "m4b"), ("a/b.M4A", "m4a"), ("b.mp4", "mp4")] {
      XCTAssertEqual(RenditionPlan.localName(index: 2, path: path, original: true), "002." + ext)
      XCTAssertEqual(RenditionPlan.localName(index: 2, path: path, original: false), "002.m4a")
    }
  }

  func testSavedDownloadsAndBackgroundWake() throws {
    let old = #"{"ref":{"libraryId":3,"path":"book"},"title":"Book","folder":"disk-id","state":"queued","files":[{"path":"a.m4b","local":"000.m4a","done":true,"bytes":100}],"addedAt":0}"#
    var record = try JSONDecoder().decode(DownloadRecord.self, from: Data(old.utf8))
    XCTAssertTrue(record.preparesOnWake)
    XCTAssertNil(record.originalDownloads)
    XCTAssertEqual(record.files[0].local, "000.m4a")
    let oldTask = try JSONDecoder().decode(DownloadTaskTag.self, from: Data(#"{"book":"3|book","path":"a.m4b"}"#.utf8))
    XCTAssertNil(oldTask.folder)
    XCTAssertEqual(record.tag(for: "a.m4b").folder, oldTask.folder)
    let newCopy = DownloadRecord(ref: record.ref, title: "Book", folder: "new-copy", state: .queued, addedAt: Date(),
                                 taskFolder: "new-copy")
    XCTAssertNotEqual(record.tag(for: "a.m4b"), newCopy.tag(for: "a.m4b"))
    XCTAssertEqual(newCopy.tag(for: "a.m4b").folder, "new-copy")
    let savedCopy = try JSONDecoder().decode(DownloadRecord.self, from: JSONEncoder().encode(newCopy))
    XCTAssertEqual(savedCopy.tag(for: "a.m4b"), newCopy.tag(for: "a.m4b"))
    record.originalFilesSha256 = "confirmed"
    record.files[0] = DownloadedFile(path: "a.m4b", local: "000.m4b", done: false, originalBytes: 200)
    let restored = try JSONDecoder().decode(DownloadRecord.self, from: JSONEncoder().encode(record))
    XCTAssertFalse(restored.preparesOnWake)
    XCTAssertTrue(restored.isOriginal)
    XCTAssertEqual(restored.files[0].local, "000.m4b")
    let files = try XCTUnwrap(restored.originalDownloads)
    XCTAssertEqual(files, [RenditionFile(path: "a.m4b", state: "ready", bytes: 200)])
    XCTAssertEqual(RenditionPlan.neededBytes(files, durations: [:]), 200)
  }

  /// An original authenticates as the watch copy does: the Bearer header, never `?token=` in the
  /// URL (access logs, the background task's persisted request). Resume data replays its request,
  /// so it resumes only with the same URL and the same header.
  func testOriginalStreamSendsNoTokenAndResumesOnTheSameHeader() {
    func request(_ original: Bool, auth: String? = "Bearer t", base: String = "https://s") -> URLRequest {
      let query = RenditionPlan.streamQuery(path: "Été/a;+b.m4b", original: original)
      var r = URLRequest(url: URL(string: base + "/api/v1/libraries/3/stream?" + QueryString.encode(query))!)
      r.setValue(auth, forHTTPHeaderField: "Authorization")
      return r
    }
    let original = request(true)
    XCTAssertEqual(original.url?.query, "download=1&path=%C3%89t%C3%A9%2Fa%3B%2Bb.m4b")
    XCTAssertEqual(RenditionPlan.streamQuery(path: "a", original: false), ["path": "a", "download": "1", "rendition": "watch"])
    XCTAssertNil(RenditionPlan.streamQuery(path: "a", original: true)["token"])
    XCTAssertTrue(RenditionPlan.canResume(original, with: request(true)))
    XCTAssertFalse(RenditionPlan.canResume(original, with: request(true, auth: "Bearer new")), "token replaced")
    XCTAssertFalse(RenditionPlan.canResume(original, with: request(true, auth: nil)), "signed out")
    XCTAssertFalse(RenditionPlan.canResume(original, with: request(false)), "the watch copy of the file")
    XCTAssertFalse(RenditionPlan.canResume(original, with: request(true, base: "http://home")), "another address")
    XCTAssertFalse(RenditionPlan.canResume(nil, with: original))
    func keeps(_ wanted: URLRequest) -> Bool {
      RenditionPlan.keepsTransfer(url: original.url?.absoluteString, authorization: "Bearer t",
                                  wantedURL: wanted.url?.absoluteString,
                                  wantedAuthorization: wanted.value(forHTTPHeaderField: "Authorization"), first: nil)
    }
    XCTAssertTrue(keeps(request(true)))
    XCTAssertFalse(keeps(request(true, auth: "Bearer new")))
  }

  /// A file gone from the server makes an original copy read its item again on Try again; a watch
  /// copy learns that from its renditions answer, and other refusals keep the list.
  func testGoneOriginalForgetsItsFiles() {
    XCTAssertTrue(RenditionPlan.forgetsFiles(after: .gone, original: true))
    XCTAssertFalse(RenditionPlan.forgetsFiles(after: .gone, original: false))
    for other: RenditionPlan.Refusal in [.signedOut, .unavailable, .failed(retryAfter: nil), .retry(after: 5)] {
      XCTAssertFalse(RenditionPlan.forgetsFiles(after: other, original: true))
    }
  }

  /// A copy that forgets its files gets a new task tag: the original's transfers still finishing
  /// are not the watch copy's a Try again may fall back to, whose files share the paths.
  func testForgottenFilesTakeANewTaskTag() {
    var record = DownloadRecord(ref: BookRef(libraryId: 3, path: "book"), title: "Book", folder: "disk", state: .downloading,
                                addedAt: Date(), originalFilesSha256: "confirmed", taskFolder: "disk")
    record.files = [DownloadedFile(path: "book/01.m4b", local: "000.m4b", bytes: 10, done: true, originalBytes: 10)]
    let before = record.tag(for: "book/01.m4b")
    record.forgetFiles()
    XCTAssertTrue(record.files.isEmpty)
    XCTAssertEqual(record.folder, "disk")
    XCTAssertNotEqual(record.tag(for: "book/01.m4b"), before)
    XCTAssertNotNil(record.taskFolder)
  }

  func testRetryUsesTheRequestedQualityAndKeepsOnlyMatchingFiles() {
    let file = DownloadedFile(path: "book/01.m4b", local: "000.m4b", bytes: 10, done: true, originalBytes: 10)
    let failed = DownloadRecord(ref: BookRef(libraryId: 3, path: "book"), title: "Book", folder: "disk",
                                state: .failed, files: [file], message: "Not enough space", addedAt: .distantPast,
                                reached: 50, originalFilesSha256: "approved", taskFolder: "first")
    let now = Date()
    for approval in [nil, "new files"] as [String?] {
      let retry = failed.retried(at: now, originalFilesSha256: approval)
      XCTAssertEqual(retry.state, .queued)
      XCTAssertEqual(retry.addedAt, now)
      XCTAssertNil(retry.message)
      XCTAssertEqual(retry.originalFilesSha256, approval)
      XCTAssertEqual(retry.preparesOnWake, approval == nil)
      XCTAssertTrue(retry.files.isEmpty)
      XCTAssertNil(retry.reached)
      XCTAssertNotEqual(retry.tag(for: file.path), failed.tag(for: file.path))
    }
    let same = failed.retried(at: now, originalFilesSha256: "approved")
    XCTAssertEqual(same.files, [file])
    XCTAssertEqual(same.tag(for: file.path), failed.tag(for: file.path))
  }

  /// A server that takes the connection and never answers: the probe gives up at its time limit
  /// (the book is then not offered as originals) instead of holding the phone's lookup.
  func testPhoneProbeGivesUpOnASilentServer() async throws {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    XCTAssertGreaterThanOrEqual(fd, 0)
    defer { Darwin.close(fd) }
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let bound = withUnsafeMutablePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, len) == 0 && getsockname(fd, $0, &len) == 0 }
    }
    XCTAssertTrue(bound)
    XCTAssertEqual(Darwin.listen(fd, 4), 0)  // never accepted: the handshake completes, no answer comes
    let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(UInt16(bigEndian: addr.sin_port))/stream.m4b"))
    let start = Date()
    let accepted = await OriginalAudio.isAAC(url, headers: ["Authorization": "Bearer t"], timeout: 0.5)
    XCTAssertFalse(accepted)
    XCTAssertLessThan(Date().timeIntervalSince(start), 5)
  }

  /// Use the iPhone probe's actual media reader with two codecs in the same m4a container.
  func testPhoneProbeChecksAudioRatherThanTheSuffix() async throws {
    for codec in ["aac", "alac"] {
      let url = try XCTUnwrap(Bundle.module.url(forResource: codec, withExtension: "m4a"))
      let accepted = await OriginalAudio.isAAC(url, headers: [:])
      XCTAssertEqual(accepted, codec == "aac")
    }
  }
}
