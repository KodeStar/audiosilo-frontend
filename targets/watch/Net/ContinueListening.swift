// Continue listening on the watch (decision 7: no library browsing in v1): `GET /me/progress`,
// the books started and not finished, newest first (the phone's `isInProgress` and Home's
// order), at most 10. Keep their titles and server places for offline use.
import Foundation

@MainActor
final class ContinueListening: ObservableObject {
  static let LIMIT = 10

  @Published private(set) var rows: [ContinueRow] = []
  @Published private(set) var loading = false
  /// Why the last refresh failed ("" when it did not).
  @Published private(set) var problem = ""

  private let file = JSONFile<[ContinueRow]>(url: Files.continueRows)
  /// Bumped by each refresh and by `clear`: an answer an older one was waiting for (an account
  /// since signed out or replaced, or just an older read) is dropped.
  private var generation = 0

  init() { reload() }

  /// Read the file: at launch, and again after a launch before the watch's first unlock read none
  /// (nothing refreshes before then: no account is read).
  func reload() {
    if let kept = file.read() { rows = kept }
  }

  func refresh(_ api: APIClient, refreshTitles: Bool = false) async {
    generation += 1
    let mine = generation
    loading = true
    defer { if mine == generation { loading = false } }
    do {
      let all = try await api.allProgress()
      var next: [ContinueRow] = []
      for p in ContinueOrder.inProgress(all, limit: Self.LIMIT) {
        guard mine == generation else { return }
        let previous = rows.first { $0.ref == p.ref }
        var metadata = previous
        if refreshTitles || previous?.needsMetadata(at: Date()) != false {
          let fresh = try? await api.item(p.ref)
          guard mine == generation else { return }
          if let fresh {
            Self.cacheMetadata(fresh, for: p.ref)
            metadata = ContinueRow(progress: p, book: fresh, readAt: Date())
          }
        }
        var row = metadata ?? ContinueRow(progress: p, book: ItemCache.load(p.ref)?.book, readAt: nil)
        row.updateProgress(p)
        next.append(row)
      }
      guard mine == generation else { return }
      rows = next
      problem = ""
      file.write(next)
    } catch let e as APIError where e.status == 401 {
      guard mine == generation else { return }
      problem = RenditionPlan.message(.signedOut) ?? ""
    } catch {
      guard mine == generation else { return }
      problem = "Can't reach your server."
    }
  }

  private static func cacheMetadata(_ book: Book, for ref: BookRef) {
    // Read after the request. A download may have saved chapters and a place while it was in flight.
    let cache = JSONFile<ItemCache>(url: Files.item(ref))
    switch cache.load() {
    case .value(var kept):
      kept.book.refreshDisplayMetadata(from: book)
      cache.write(kept)
    case .missing:
      cache.write(ItemCache(book: book))
    case .unreadable, .corrupt:
      break
    }
  }

  /// The server's place for `ref` as the last refresh read it, for a downloaded book whose pull
  /// before play got no answer: offline it opens there, never at 0 under the server's place (the
  /// phone's keepServerPlace). A newer place of the watch's own still wins (Resume.plan).
  func keptPlace(_ ref: BookRef) -> ProgressRow? {
    rows.first { $0.ref == ref }?.progress
  }

  func clear() {
    generation += 1
    loading = false
    rows = []
    problem = ""
    file.write(nil)
  }
}
