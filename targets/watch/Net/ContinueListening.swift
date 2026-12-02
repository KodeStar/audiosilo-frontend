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

  /// Told of each fresh item read, after the item cache took its title: a download's record
  /// takes it too (`DownloadManager.refreshTitle`).
  var onItemRead: ((BookRef, Book) -> Void)?

  private let file = JSONFile<[ContinueRow]>(url: Files.continueRows)
  /// Bumped by each refresh and by `clear`: an answer an older one was waiting for (an account
  /// since signed out or replaced, or just an older read) is dropped.
  private var generation = 0
  /// A read after proof failed. Further proofs during Home's backoff must not start another read.
  private var waitingForRetry = false

  init() { reload() }

  /// Read the file: at launch, and again after a launch before the watch's first unlock read none
  /// (nothing refreshes before then: no account is read).
  func reload() {
    if let kept = file.read() { rows = kept }
  }

  /// `client`: the account's server, waited for while it is asked who answers; throws why none does
  /// (`AppModel.serverClient`), nil once signed out.
  func refresh(refreshTitles: Bool = false, afterProof: Bool = false, client: () async throws -> APIClient?) async {
    generation += 1
    let mine = generation
    loading = true
    defer {
      if mine == generation {
        waitingForRetry = afterProof && problem == ContinueOrder.cantReach
        loading = false
      }
    }
    do {
      guard let api = try await client() else { return }
      let all = try await api.allProgress()
      let wanted = ContinueOrder.inProgress(all, limit: Self.LIMIT)
      let now = Date()
      let due = wanted.filter { p in refreshTitles || rows.first { $0.ref == p.ref }?.needsMetadata(at: now) != false }
      let fresh = await Self.items(due.map(\.ref), api)
      guard mine == generation else { return }
      let next = wanted.map { p in
        var row: ContinueRow
        let before = rows.first { $0.ref == p.ref }
        if let book = fresh[p.ref] {
          ItemCache.refreshTitle(p.ref, from: book)
          onItemRead?(p.ref, book)
          // A blank title keeps the one shown (the row's, else the item cache's; Wear's rule).
          row = ContinueRow(progress: p, book: book, readAt: now, shown: before?.title ?? ItemCache.load(p.ref)?.book.title)
        } else {
          // A failed read keeps the title shown, so a wrist raise offline never blanks it.
          row = before ?? ContinueRow(progress: p, book: ItemCache.load(p.ref)?.book, readAt: nil)
          row.updateProgress(p)
        }
        return row
      }
      rows = next
      problem = ""
      file.write(next)
    } catch let e as APIError where e.status == 401 {
      guard mine == generation else { return }
      // A proxy's 401 is no sign-out (fe#499): said as the proxy's.
      problem = RenditionPlan.message(RenditionPlan.refusal(e)) ?? ""
    } catch {
      guard mine == generation else { return }
      problem = ContinueOrder.cantReach
    }
  }

  /// A fresh proof (`AddressPick.onProof`): "Can't reach your server." goes over the rows shown
  /// (`ContinueOrder.problemAfterProof`). True when the list is to be read again: the last refresh got
  /// no answer (or a server error), and none is under way.
  func reachedServer() -> Bool {
    guard !loading, !waitingForRetry, problem == ContinueOrder.cantReach else { return false }
    let next = ContinueOrder.problemAfterProof(problem, rows: rows.count)
    if next != problem { problem = next }
    return true
  }

  /// The items for `refs`, read at once; one that fails is left out.
  private static func items(_ refs: [BookRef], _ api: APIClient) async -> [BookRef: Book] {
    await withTaskGroup(of: (BookRef, Book?).self) { group in
      for ref in refs { group.addTask { (ref, try? await api.item(ref)) } }
      var out: [BookRef: Book] = [:]
      for await (ref, book) in group { out[ref] = book }
      return out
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
    waitingForRetry = false
    loading = false
    rows = []
    problem = ""
    file.write(nil)
  }
}
