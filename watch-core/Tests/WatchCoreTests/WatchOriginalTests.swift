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

  func testOriginalStreamAndResumeCredentials() {
    func stream(_ token: String, _ original: Bool = true, _ base: String = "https://s") -> String {
      let query = RenditionPlan.streamQuery(path: "Été/a;+b.m4b", original: original, token: token)
      return base + "/api/v1/libraries/3/stream?" + QueryString.encode(query)
    }
    let original = stream("a+b; &")
    XCTAssertTrue(original.hasSuffix("download=1&path=%C3%89t%C3%A9%2Fa%3B%2Bb.m4b&token=a%2Bb%3B%20%26"))
    let request = URLRequest(url: URL(string: original)!)
    XCTAssertEqual(RenditionPlan.downloadAuthorization(request), "Bearer a+b; &")
    let copy = stream("a+b; &", false)
    XCTAssertTrue(copy.hasSuffix("&rendition=watch"))
    var rendition = URLRequest(url: URL(string: copy)!)
    rendition.setValue("Bearer a+b; &", forHTTPHeaderField: "Authorization")
    XCTAssertEqual(RenditionPlan.downloadAuthorization(rendition), "Bearer a+b; &")
    XCTAssertTrue(RenditionPlan.canResume(request, with: request))
    XCTAssertFalse(RenditionPlan.canResume(request, with: rendition))
    XCTAssertFalse(RenditionPlan.canResume(request, with: URLRequest(url: URL(string: stream("new"))!)))
    let home = stream("a+b; &", true, "http://home")
    XCTAssertFalse(RenditionPlan.canResume(request, with: URLRequest(url: URL(string: home)!)))
    XCTAssertFalse(RenditionPlan.keepsTransfer(url: home, authorization: nil, wantedURL: original,
                                              wantedAuthorization: nil, home: "http://home"))
    XCTAssertTrue(RenditionPlan.keepsTransfer(url: original, authorization: nil, wantedURL: home,
                                             wantedAuthorization: nil, home: "http://home"))
    func keeps(_ next: String) -> Bool {
      RenditionPlan.keepsTransfer(url: original, authorization: nil, wantedURL: next, wantedAuthorization: nil, home: nil)
    }
    XCTAssertTrue(keeps(original))
    XCTAssertFalse(keeps(stream("new")))
    XCTAssertFalse(keeps(copy))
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

  /// Use the iPhone probe's actual media reader with two codecs in the same m4a container.
  func testPhoneProbeChecksAudioRatherThanTheSuffix() async throws {
    for codec in ["aac", "alac"] {
      let url = try XCTUnwrap(Bundle.module.url(forResource: codec, withExtension: "m4a"))
      let accepted = await OriginalAudio.isAAC(url, headers: [:])
      XCTAssertEqual(accepted, codec == "aac")
    }
  }
}
