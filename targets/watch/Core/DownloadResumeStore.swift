import Foundation

/// URLSession's opaque resume data can contain the original request's bearer header. Keep only
/// a bounded number of small blobs in the downloads directory, which is excluded from backup.
struct DownloadResumeStore {
  let directory: URL
  let sha256: (Data) -> String
  static let maxFiles = 32
  static let maxBytesPerFile = 256 * 1024

  private func url(for tag: DownloadTaskTag) -> URL {
    // Book and file paths cannot contain NUL. The folder distinguishes a replacement copy.
    let identity = [tag.book, tag.folder ?? "", tag.path].joined(separator: "\0")
    return directory.appendingPathComponent(sha256(Data(identity.utf8)))
  }

  /// The tag's resume data, removed from the store as it is read: a transfer uses it once.
  /// None when the file's expected size changed since it was saved.
  func take(_ tag: DownloadTaskTag, previousBytes: Int64?, expectedBytes: Int64?) -> Data? {
    let file = url(for: tag)
    defer { try? FileManager.default.removeItem(at: file) }
    guard previousBytes == expectedBytes,
          let bytes = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize,
          bytes > 0, bytes <= Self.maxBytesPerFile else { return nil }
    return try? Data(contentsOf: file)
  }

  @discardableResult
  func save(_ data: Data?, for tag: DownloadTaskTag) -> Bool {
    guard let data, !data.isEmpty, data.count <= Self.maxBytesPerFile else {
      remove(tag)
      return false
    }
    let fm = FileManager.default
    let file = url(for: tag)
    do {
      try fm.createDirectory(at: directory, withIntermediateDirectories: true)
      let files = try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])
        .filter { $0.lastPathComponent != file.lastPathComponent }
      if files.count >= Self.maxFiles {
        func written(_ url: URL) -> Date {
          (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        }
        for old in files.sorted(by: { written($0) < written($1) }).dropLast(Self.maxFiles - 1) {
          try fm.removeItem(at: old)
        }
      }
      try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      return true
    } catch {
      remove(tag)
      return false
    }
  }

  func remove(_ tag: DownloadTaskTag) { try? FileManager.default.removeItem(at: url(for: tag)) }
  func removeAll() { try? FileManager.default.removeItem(at: directory) }
}
