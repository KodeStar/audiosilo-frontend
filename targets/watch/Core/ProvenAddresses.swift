// The addresses that have answered as the account's server since this sign-in, kept on disk: where
// listening recorded with no network may be handed to the system (`AddressPicker.remembered`), which
// sends it later with nothing to ask first. Never where the app itself sends the token now (that takes
// a proof of the last 90 s, `AddressPick`).
import Foundation

@MainActor
final class ProvenAddresses {
  struct Kept: Codable {
    /// Whose they are (`signIn(accountId:at:)`): another sign-in's are none.
    var signIn: String
    var urls: [String]
  }

  /// The sign-in kept here now; nil while signed out, and before what is kept has been read.
  var signIn: () -> String? = { nil }
  /// Told of an address disproved, or nil for every address (`end`): an upload already handed over
  /// there goes too.
  var forgot: ((String?) -> Void)?

  private let file: JSONFile<Kept>
  /// An answer asked for before the last drop, or before its address was disproved, is not kept.
  private var dropped: ContinuousClock.Instant?
  private var disproofs: [String: ContinuousClock.Instant] = [:]

  init(url: URL) {
    file = JSONFile(url: url)
  }

  /// A sign-in's name, the same after the date was written and read back.
  nonisolated static func signIn(accountId: String, at: Date) -> String {
    "\(accountId)@\(Int64((at.timeIntervalSince1970 * 1000).rounded()))"
  }

  var urls: [String] {
    guard let id = signIn(), let kept = file.read(), kept.signIn == id else { return [] }
    return kept.urls
  }

  /// `url` answered as this server, asked then.
  func note(_ url: String, asked: ContinuousClock.Instant) {
    let key = AddressPicker.trimSlashes(url)
    if let dropped, asked < dropped { return }
    if let at = disproofs[key], asked < at { return }
    guard let id = signIn() else { return }
    let known = urls
    guard !known.contains(key) else { return }
    file.write(Kept(signIn: id, urls: known + [key]))
  }

  /// Something else answers at `url`, however it is spelled, or it is not the account's any more.
  func disprove(_ url: String, at: ContinuousClock.Instant) {
    let key = AddressPicker.trimSlashes(url)
    disproofs[key] = at
    forgot?(key)
    guard let id = signIn() else { return }
    // Not read now: none rather than the one disproved, once it reads again.
    guard let kept = file.read() else {
      file.write(nil)
      return
    }
    let left = kept.urls.filter { URLEndpoint($0) != URLEndpoint(key) }
    guard kept.signIn == id, left != kept.urls else { return }
    // Not stored (a full disk): the same.
    if !file.write(Kept(signIn: id, urls: left)) { file.write(nil) }
  }

  /// Signed out or in: an upload already handed over carries a token that is not this sign-in's, so it
  /// goes wherever it was handed over to.
  func end(at: ContinuousClock.Instant) {
    drop(at: at)
    forgot?(nil)
  }

  /// The pair sent again, its token kept, or the away address moved.
  func drop(at: ContinuousClock.Instant) {
    dropped = at
    file.write(nil)
  }
}
