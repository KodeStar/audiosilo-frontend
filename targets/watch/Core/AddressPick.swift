// The watch's address pick: the state behind Net/AddressRouter.swift (which adds the 90 s timer
// and publishes the pick), here so the host tests run it. Wear's AddressRouter holds the same.
// The rules are AddressPicker's; this keeps the pick, drops a probe's answer that came after a
// sign-in, a leave or a sign-out, and lets a token-bearing request wait for the pick in flight.
import Foundation

@MainActor
final class AddressPick {
  /// How long an answer proves its address for a token (the foreground's recheck, Wear's `HOME_RECHECK`).
  static let PROOF: Duration = .seconds(90)

  /// The pick, an address that answered as the account's server: nil at a launch before the first,
  /// while none answers, and after a sign-out.
  private(set) var current: String? {
    didSet {
      provenAt = now()
      if current != oldValue { changed?(current) }
      wake()
    }
  }

  /// Told of each new pick (the router publishes it).
  var changed: ((String?) -> Void)?

  private let probe: ServerIdProbe
  /// Runs on while the watch sleeps, and no one can set it.
  private let now: () -> ContinuousClock.Instant
  /// When `current` answered.
  private var provenAt: ContinuousClock.Instant?
  private var generation = 0
  /// Counts sign-outs: a request still waiting for the pick then sends nothing.
  private var signOuts = 0
  /// A pick is in flight, which a request waiting for its address joins (`proven`).
  private var picking = false
  /// What the last pick to land proved (nil: nothing), by its generation.
  private var landed: (generation: Int, url: String?)?
  /// The requests waiting (`changes`), each resumed at the next thing that can end its wait.
  private var waiting: [UUID: CheckedContinuation<Void, Never>] = [:]

  init(probe: @escaping ServerIdProbe, now: @escaping () -> ContinuousClock.Instant = { .now }) {
    self.probe = probe
    self.now = now
  }

  /// The address for the account now, for what carries no token (the server check, the address
  /// shown): the pick while it is one of its own, else `AddressPicker.unproven`.
  func base(serverURL: String, addresses: ServerAddresses?) -> String {
    AddressPicker.tokenBase(current: current, serverURL: serverURL, addresses: addresses)
      ?? AddressPicker.unproven(serverURL: serverURL, addresses: addresses)
  }

  /// Where a token may go now (`AddressPicker.tokenBase`): nil while it must wait for the pick, as
  /// it must again once the pick's answer is `PROOF` old. A suspended watch wakes on another
  /// network, where the paired URL of its home network can be another box (fe#560).
  func tokenBase(serverURL: String, addresses: ServerAddresses?) -> String? {
    guard let provenAt, provenAt.duration(to: now()) < Self.PROOF else { return nil }
    return AddressPicker.tokenBase(current: current, serverURL: serverURL, addresses: addresses)
  }

  /// Where a token may go, once the pick allows it: the pick in flight is joined (a launch's, or a
  /// newer one that dropped it), else one is made (`home`, asked as it begins: false for a background
  /// one, `AddressPicker.candidates`). Nil when no address answered as this server, after a sign-out
  /// meanwhile, when the pick it made was dropped, or once the waiting task is cancelled (the pull
  /// before play's timeout).
  func proven(serverURL: String, addresses: ServerAddresses?, serverId: String,
              home: @MainActor () -> Bool = { true }) async -> String?
  {
    let session = signOuts
    var made = false
    while session == signOuts {
      if let url = tokenBase(serverURL: serverURL, addresses: addresses) { return url }
      if Task.isCancelled { return nil }
      if !picking {
        if made { return nil }
        made = true
        begin(serverURL: serverURL, addresses: addresses, serverId: serverId, home: home())
      }
      let joined = generation
      await changes()
      // It landed: its answer is as new as one of our own, also when nothing answered.
      if let landed, landed.generation == joined, session == signOuts {
        return AddressPicker.tokenBase(current: landed.url, serverURL: serverURL, addresses: addresses)
      }
    }
    return nil
  }

  /// Pick now (AddressPicker.pick). The answer is dropped when a newer pick, a sign-in, a leave or a
  /// sign-out came first.
  func repick(serverURL: String, addresses: ServerAddresses?, serverId: String) async {
    await begin(serverURL: serverURL, addresses: addresses, serverId: serverId, home: true).value
  }

  /// Whether `url` has answered as this server: the pick did, any other is asked now, with no token
  /// (a background upload's away address, also while the pick is another one). False after a
  /// sign-out meanwhile.
  func proves(_ url: String, serverURL: String, addresses: ServerAddresses?, serverId: String) async -> Bool {
    if let c = tokenBase(serverURL: serverURL, addresses: addresses), AddressPicker.sameURL(c, url) { return true }
    let session = signOuts
    let mine = mark
    guard await probe(url) == serverId, session == signOuts else { return false }
    proved(url, since: mine, serverURL: serverURL, addresses: addresses)
    return true
  }

  /// Taken before asking an address outside a pick (`proved`).
  var mark: Int { generation }

  /// `url`, asked with no token since `mark`, answered as this server outside a pick (the server
  /// check's patient ask, on a link too slow for the probe): it is the pick while nothing else is.
  /// Never home (only a pick takes it), nor over a pick in flight or made since.
  func proved(_ url: String, since mark: Int, serverURL: String, addresses: ServerAddresses?) {
    guard mark == generation, !picking, tokenBase(serverURL: serverURL, addresses: addresses) == nil,
      AddressPicker.isOwn(url, serverURL: serverURL, addresses: addresses), !AddressPicker.isHome(url, addresses)
    else { return }
    current = url
  }

  /// `url` no longer answers as this server (`UnauthorizedOrigin.stands`): not the pick any more.
  func disproved(_ url: String) {
    if let c = current, AddressPicker.sameURL(c, url) { current = nil }
  }

  /// Start on the address the sign-in answered at (already proven: the exchange checked it). A
  /// probe still in flight is dropped: its answer is older than the exchange's.
  func start(at url: String?) {
    drop()
    current = url
  }

  /// Going to the background: a home pick is dropped until the next probe proves it again (the
  /// watch may join another network, where the same private address is another box), and a probe
  /// still in flight with it. Nothing takes its place unasked.
  func leaveHome(serverURL: String, addresses: ServerAddresses?) {
    drop()
    if let c = current, AddressPicker.isHome(c, addresses) { current = nil }
  }

  /// Signed out: no pick.
  func reset() {
    signOuts += 1
    drop()
    current = nil
  }

  private func drop() {
    generation += 1
    picking = false
    wake()
  }

  /// Start a pick. With nothing proven yet and a home address to ask, the address to fall back to is
  /// asked beside it and is the pick as soon as it answers, so a token away from home never waits
  /// out the home probe. A background pick (`home` false) never stays on home: it answers the
  /// request that asked, the paired URL being the home address, and is asked again for the next.
  @discardableResult
  private func begin(serverURL: String, addresses: ServerAddresses?, serverId: String, home: Bool) -> Task<Void, Never> {
    generation += 1
    picking = true
    let mine = generation
    var ask = probe
    let all = AddressPicker.candidates(serverURL: serverURL, addresses: addresses, home: home)
    if addresses?.home != nil, all.count > 1, let last = all.last,
      tokenBase(serverURL: serverURL, addresses: addresses) == nil
    {
      let probe = self.probe
      let early = Task { @MainActor [weak self] in
        let id = await probe(last)
        if let self, mine == self.generation, id == serverId,
          self.tokenBase(serverURL: serverURL, addresses: addresses) == nil
        {
          self.current = last
        }
        return id
      }
      ask = { url in AddressPicker.sameURL(url, last) ? await early.value : await probe(url) }
    }
    return Task { @MainActor [weak self] in
      let url = await AddressPicker.pick(
        serverURL: serverURL, addresses: addresses, serverId: serverId, home: home, probe: ask)
      guard let self, mine == self.generation else { return }
      // In the same step: a request joining the pick finds it made.
      self.picking = false
      self.landed = (mine, url)
      self.current = url.flatMap { !home && AddressPicker.isHome($0, addresses) ? nil : $0 }
    }
  }

  /// Until the pick moves, lands or is dropped, or the waiting task is cancelled.
  private func changes() async {
    let id = UUID()
    await withTaskCancellationHandler {
      await withCheckedContinuation { c in
        if Task.isCancelled { c.resume() } else { waiting[id] = c }
      }
    } onCancel: {
      Task { @MainActor in self.waiting.removeValue(forKey: id)?.resume() }
    }
  }

  private func wake() {
    let all = waiting.values
    waiting = [:]
    for c in all { c.resume() }
  }
}
