// The watch's address pick: the state behind Net/AddressRouter.swift (which adds the 90 s timer
// and publishes the pick), here so the host tests run it. Wear's AddressRouter holds the same.
// The rules are AddressPicker's; this keeps the pick, drops a probe's answer that came after a
// sign-in, a leave or a sign-out, and lets a token-bearing request wait for the pick in flight.
import Foundation

@MainActor
final class AddressPick {
  /// The pick: nil at a launch before the first, and after a sign-out.
  private(set) var current: String? {
    didSet { if current != oldValue { changed?(current) } }
  }

  /// Told of each new pick (the router publishes it).
  var changed: ((String?) -> Void)?

  private let probe: ServerIdProbe
  private var generation = 0
  /// Counts sign-outs: a request still waiting for the pick then sends nothing.
  private var signOuts = 0
  /// The pick in flight, which a request waiting for its address joins (`proven`).
  private var picking: Task<Void, Never>?

  init(probe: @escaping ServerIdProbe) {
    self.probe = probe
  }

  /// The address for the account now, for what carries no token (the server check, the address
  /// shown): the pick while it is one of its own, else `AddressPicker.unproven`.
  func base(serverURL: String, addresses: ServerAddresses?) -> String {
    tokenBase(serverURL: serverURL, addresses: addresses)
      ?? AddressPicker.unproven(serverURL: serverURL, addresses: addresses)
  }

  /// Where a token may go now (`AddressPicker.tokenBase`): nil while it must wait for the pick.
  func tokenBase(serverURL: String, addresses: ServerAddresses?) -> String? {
    AddressPicker.tokenBase(current: current, serverURL: serverURL, addresses: addresses)
  }

  /// Where a token may go, once the pick allows it: the pick in flight is joined (a launch's, or a
  /// newer one that dropped it), else one is made (a background wake's: the paired URL asked with
  /// no token, never home). Nil after a sign-out meanwhile, when the pick it made was dropped, or
  /// once the waiting task is cancelled (it still waits out the probe in flight).
  func proven(serverURL: String, addresses: ServerAddresses?, serverId: String) async -> String? {
    let session = signOuts
    var made = false
    while session == signOuts {
      if let url = tokenBase(serverURL: serverURL, addresses: addresses) { return url }
      // Given up on (the pull before play's timeout): no pick of its own, and no further wait.
      // `Task.value` does not end on a cancel, so this is Wear's cancelled `join` as near as it goes.
      if Task.isCancelled { return nil }
      if let picking {
        await picking.value
        continue
      }
      if made { return nil }
      made = true
      await repick(serverURL: serverURL, addresses: addresses, serverId: serverId)
    }
    return nil
  }

  /// Pick now (AddressPicker.pick). The answer is dropped when a newer pick, a sign-in, a leave or a
  /// sign-out came first.
  func repick(serverURL: String, addresses: ServerAddresses?, serverId: String) async {
    generation += 1
    let mine = generation
    let probe = self.probe
    let task = Task { @MainActor [weak self] in
      let url = await AddressPicker.pick(serverURL: serverURL, addresses: addresses, serverId: serverId, probe: probe)
      guard let self, mine == self.generation else { return }
      // In the same step: a request joining the pick finds it made.
      self.current = url
      self.picking = nil
    }
    picking = task
    await task.value
  }

  /// Start on the address the sign-in answered at (already proven: the exchange checked it). A
  /// probe still in flight is dropped: its answer is older than the exchange's.
  func start(at url: String?) {
    drop()
    current = url
  }

  /// Going to the background: a home pick is dropped until the next probe proves it again (the
  /// watch may join another network, where the same private address is another box), and a probe
  /// still in flight with it.
  func leaveHome(serverURL: String, addresses: ServerAddresses?) {
    drop()
    guard let c = current, let home = addresses?.home, AddressPicker.sameURL(c, home) else { return }
    current = AddressPicker.fallback(serverURL: serverURL, addresses: addresses)
  }

  /// Signed out: no pick.
  func reset() {
    drop()
    signOuts += 1
    current = nil
  }

  private func drop() {
    generation += 1
    picking = nil
  }
}
