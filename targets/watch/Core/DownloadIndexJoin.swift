// The download index read late (DownloadManager `reload`: before the watch's first unlock, or a
// damaged one that could not be moved aside yet) joins the books queued while it was unread. Pure,
// so the rule has vectors; the manager removes the files of what it drops.
import Foundation

enum DownloadIndexJoin {
  /// Only direct book folders allocated by enqueue. Staging, other entries and symlinks stay.
  /// Call only after reading the index or successfully setting a corrupt one aside.
  static func removeOrphans(in directory: URL, keeping folders: Set<String>) {
    let fm = FileManager.default
    let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
    guard let urls = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys)) else { return }
    for url in urls {
      let name = url.lastPathComponent
      guard !folders.contains(name), UUID(uuidString: name) != nil,
            let values = try? url.resourceValues(forKeys: keys),
            values.isDirectory == true, values.isSymbolicLink == false else { continue }
      try? fm.removeItem(at: url)
    }
  }

  /// `kept`: the books the index holds; `since`: those queued meanwhile, in memory. Each book once,
  /// the index's copy first. `forgotten`: every book was removed meanwhile (`removeAll`, the
  /// account was left): the index's books are the account that left's, so they are dropped (their
  /// files go too), never joined under the account signed in now (fe#323). `dropped` is what the
  /// index held that is not kept.
  static func join<R: Identifiable>(kept: [R], since: [R], forgotten: Bool) -> (records: [R], dropped: [R]) {
    if forgotten { return (since, kept) }
    let have = Set(kept.map(\.id))
    return (kept + since.filter { !have.contains($0.id) }, [])
  }
}
