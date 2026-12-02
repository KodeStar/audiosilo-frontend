// The watch's address pick: the state behind Net/AddressRouter.swift (which adds the 90 s timer
// and publishes the pick), here so the host tests run it. Wear's AddressRouter holds the same.
// The rules are AddressPicker's; this keeps the pick, drops a probe's answer that came after a
// sign-in, a leave or a sign-out, and lets a token-bearing request wait for the pick in flight.
import Foundation

@MainActor
final class AddressPick {
  /// How long an answer proves its address for a token (the foreground's recheck, Wear's `HOME_RECHECK`).
  nonisolated static let PROOF: Duration = .seconds(90)
  /// What a proof must have left for a pick to ask home alone: the longest pick, and some.
  private static let PICK: Duration = .seconds(15)

  /// The pick, an address that answered as the account's server: nil at a launch before the first,
  /// while none answers, and after a sign-out.
  private(set) var current: String? {
    didSet {
      if current != oldValue { changed?(current) }
      wake()
    }
  }

  /// Told of each new pick (the router publishes it).
  var changed: ((String?) -> Void)?
  /// A fresh proof can restore reachability even when the selected URL stays the same.
  var onProof: (() -> Void)?

  /// Reconcile system downloads when an address is disproved or a pick finishes (`DownloadAddressCheck`).
  var checkDownloads: ((DownloadAddressCheck) -> Void)?
  /// The configured candidate for a proof obtained through its HTTP to HTTPS redirect.
  private var sources: [String: String] = [:]

  private func source(_ base: String) -> String { sources[AddressPicker.trimSlashes(base)] ?? base }

  /// Record that `candidate` proved `base` (nothing when it answered there itself).
  private func note(_ base: String, via candidate: String) {
    sources[AddressPicker.trimSlashes(base)] = AddressPicker.sameURL(base, candidate) ? nil : candidate
  }

  private func eligible(_ base: String?, serverURL: String, addresses: ServerAddresses?) -> String? {
    guard let base, AddressPicker.isOwn(source(base), serverURL: serverURL, addresses: addresses) else { return nil }
    return base
  }

  /// `url` left the account's addresses (`serverURL` and `addresses` now), which is evidence as good as
  /// another server's answer: it and each base it proved by its redirect to https are withdrawn and
  /// forgotten, and the uploads and system downloads handed over to either are taken back
  /// (`ProvenAddresses.forgot`, `.disproved`), to be handed over again at the next proven address, never
  /// left retrying there with the token. An address still the account's (the old paired URL now its home,
  /// the old away its paired URL, an https base the new paired URL itself) keeps its proof and transfers:
  /// only what it is remembered for goes (what answered as home, home no longer).
  private func forget(_ url: String, serverURL: String, addresses: ServerAddresses?) {
    let own = { AddressPicker.isOwn($0, serverURL: serverURL, addresses: addresses) }
    let proved = sources.filter { AddressPicker.sameURL($0.value, url) }.map(\.key)
    for address in [url] + proved {
      if own(url) || own(address) { kept?.disprove(address, at: now()) } else { disproved(address) }
      // Its source left the account: an https base still the account's stands as its own address
      // (`eligible`), not as the departed one's.
      if !own(url) { sources[AddressPicker.trimSlashes(address)] = nil }
    }
  }

  /// Whether the foreground asks the pick again (`AddressPicker.rechecks`), read for the configured
  /// address that proved it: an https base its paired http URL redirected to is that URL's pick.
  func rechecks(serverURL: String, addresses: ServerAddresses?) -> Bool {
    AddressPicker.rechecks(current: current.map(source), serverURL: serverURL, addresses: addresses)
  }

  /// Home can use a live proof or renew the paired URL when the regular timer will skip it.
  func canRetryContinue(serverURL: String, addresses: ServerAddresses?) -> Bool {
    tokenBase(serverURL: serverURL, addresses: addresses) != nil || !rechecks(serverURL: serverURL, addresses: addresses)
  }

  private let probe: ServerProbe
  /// The same with a longer wait, for an address with none left to try after it (`AddressPicker.pick`).
  private let patient: ServerProbe
  /// What answered as this server in this sign-in, kept past its proof (`remembered`).
  private let kept: ProvenAddresses?
  /// Runs on while the watch sleeps, and no one can set it.
  private let now: () -> ContinuousClock.Instant
  /// When each address that answered as this server was asked. Not when its answer was read: a
  /// suspended watch can read one much later, on another network.
  private var proofs: [String: ContinuousClock.Instant] = [:]
  /// When an address was last disproved: an answer asked for before that proves nothing.
  private var disproofs: [String: ContinuousClock.Instant] = [:]
  private var generation = 0
  /// Counts sign-outs: a request still waiting for the pick then sends nothing.
  private var signOuts = 0
  /// Counts sign-ins: a request of the sign-in before makes no pick any more (`proven`).
  private var signIns = 0
  /// A pick is in flight, which a request waiting for its address joins (`proven`).
  private var picking = false
  /// What the last pick to land proved (nil: nothing), by its generation, and when it asked.
  private var landed: (generation: Int, url: String?, asked: ContinuousClock.Instant)?
  /// The requests waiting (`changes`), each resumed at the next thing that can end its wait.
  private var waiting: [UUID: CheckedContinuation<Void, Never>] = [:]

  init(probe: @escaping ServerProbe, patient: ServerProbe? = nil, kept: ProvenAddresses? = nil,
       now: @escaping () -> ContinuousClock.Instant = { .now })
  {
    self.probe = probe
    self.patient = patient ?? probe
    self.kept = kept
    self.now = now
  }

  /// The address for the account now, for what carries no token (the server check, the address
  /// shown): the pick while it is one of its own, else `AddressPicker.unproven`.
  func base(serverURL: String, addresses: ServerAddresses?) -> String {
    eligible(current, serverURL: serverURL, addresses: addresses)
      ?? AddressPicker.unproven(serverURL: serverURL, addresses: addresses)
  }

  /// Where a token may go now (`AddressPicker.tokenBase`): nil while it must wait for the pick, as
  /// it must again once the pick's answer is `PROOF` old. A suspended watch wakes on another
  /// network, where the paired URL of its home network can be another box (fe#560).
  func tokenBase(serverURL: String, addresses: ServerAddresses?) -> String? {
    guard let current, holds(current) else { return nil }
    return eligible(current, serverURL: serverURL, addresses: addresses)
  }

  /// Whether a client made for `url` may send the token there now, asked before each of its requests:
  /// it can outlast the proof it was made on (a suspension between two of them), and the proof can end
  /// first (leaving home, `disproved`). `left`: what the proof must have left.
  func holds(_ url: String, for left: Duration = .zero) -> Bool {
    guard let asked = proofs[AddressPicker.trimSlashes(url)] else { return false }
    return Self.isProof(asked: asked, now: now(), for: left)
  }

  /// Whether an answer asked for then still proves its address.
  nonisolated static func isProof(asked: ContinuousClock.Instant, now: ContinuousClock.Instant = .now,
                                  for left: Duration = .zero) -> Bool
  {
    asked.duration(to: now) + left < PROOF
  }

  /// `url` answered as this server, asked then. False when it was disproved since.
  private func proof(_ url: String, asked: ContinuousClock.Instant) -> Bool {
    let key = AddressPicker.trimSlashes(url)
    if let at = disproofs[key], asked < at { return false }
    // A slow pick's answer is no older than one asked for since.
    proofs[key] = max(asked, proofs[key] ?? asked)
    if Self.isProof(asked: asked, now: now()) {
      kept?.note(key, asked: asked)
      onProof?()
    }
    return true
  }

  /// Withdraw live proofs as each candidate answers. Only a definitive answer clears its upload history.
  private func hearing(_ probe: @escaping ServerProbe, serverId: String) -> ServerProbe {
    let mine = generation
    return { @MainActor [weak self] url in
      let asked = self?.now()
      let answer = await probe(url)
      guard let self, mine == self.generation else { return answer }
      // Given up on (a wake's time ran out), or read only after a suspension: no word on the address,
      // not its silence, so nothing it proved is withdrawn.
      if answer == nil, Task.isCancelled || asked.map({ !Self.isProof(asked: $0, now: self.now()) }) ?? true { return answer }
      let base = answer?.proven(for: serverId)
      var previous = Set(self.sources.keys.filter { AddressPicker.sameURL(self.source($0), url) })
      previous.insert(AddressPicker.trimSlashes(url))
      if let answer { previous.insert(AddressPicker.trimSlashes(answer.base)) }
      if let base {
        previous.remove(AddressPicker.trimSlashes(base))
        self.note(base, via: url)
      }
      for old in previous {
        self.sources[old] = nil
        self.withdraw(old, forget: ServerAnswer.disproves(answer, serverId: serverId))
      }
      return answer
    }
  }

  /// Where the background upload may be handed over with nothing proven now (offline):
  /// `AddressPicker.remembered`.
  func remembered(serverURL: String, addresses: ServerAddresses?) -> String? {
    AddressPicker.remembered(serverURL: serverURL, addresses: addresses, proven: kept?.urls ?? [])
  }

  /// The phone sent the pair again, the token kept: what is remembered goes, and what was handed over to
  /// the old paired URL when that is none of the account's addresses now (`addresses`, the new ones).
  func sentAgain(from old: String, to next: String, addresses: ServerAddresses?) {
    if !AddressPicker.sameURL(old, next) { forget(old, serverURL: next, addresses: addresses) }
    kept?.drop(at: now())
  }

  /// The account's addresses are `next` now (its paired URL `serverURL`): with another away address
  /// nothing is remembered, and an away or home address that left them is forgotten.
  func moved(from old: ServerAddresses?, to next: ServerAddresses?, serverURL: String) {
    if old?.away != next?.away {
      if let away = old?.away { forget(away, serverURL: serverURL, addresses: next) }
      kept?.drop(at: now())
    }
    if let home = old?.home, home != next?.home { forget(home, serverURL: serverURL, addresses: next) }
  }

  /// Where a token may go, once the pick allows it: the pick in flight is joined (a launch's, or a
  /// newer one that dropped it), else one is made (`home`, asked as it begins: false for a background
  /// one, `AddressPicker.candidates`). Its own pick dropped (leaving home), it makes one more: nil
  /// there was no word on an address, and a Send again exchanged anew for it (fe#552). Nil when no
  /// address answered as this server, after a sign-out or another sign-in meanwhile, when the second
  /// pick was dropped too, or once the waiting task is cancelled (the pull before play's timeout).
  func proven(serverURL: String, addresses: ServerAddresses?, serverId: String,
              home: @MainActor () -> Bool = { true }) async -> String?
  {
    let session = signOuts
    let signIn = signIns
    var made: Int?
    var again = false
    while session == signOuts {
      if let url = tokenBase(serverURL: serverURL, addresses: addresses) { return url }
      // After a sign-in these are the addresses of the one before: a pick of them would move the new one's.
      if Task.isCancelled || signIn != signIns { return nil }
      if !picking {
        // Its own landed too old to count, or was dropped for the second time.
        if made == generation || again { return nil }
        again = made != nil
        begin(serverURL: serverURL, addresses: addresses, serverId: serverId, home: home())
        made = generation
      }
      let joined = generation
      await changes()
      // It landed, or one made since: its answer is as new as one of our own, also when nothing answered
      // (unless it was read only after a suspension, or its address was let go since: leaving home).
      if let landed, landed.generation >= joined, session == signOuts, Self.isProof(asked: landed.asked, now: now()),
        landed.url.map({ holds($0) }) ?? true
      {
        return eligible(landed.url, serverURL: serverURL, addresses: addresses)
      }
    }
    return nil
  }

  /// Pick now (AddressPicker.pick). The answer is dropped when a newer pick, a sign-in, a leave or a
  /// sign-out came first.
  func repick(serverURL: String, addresses: ServerAddresses?, serverId: String) async {
    await begin(serverURL: serverURL, addresses: addresses, serverId: serverId, home: true).value
  }

  /// Join a pick in flight or probe the upload candidate directly. Return its proven base, which
  /// may be HTTPS after a redirect. A sign-out or a pick that proved nothing ends the wait.
  func provenBase(_ url: String, serverURL: String, addresses: ServerAddresses?, serverId: String) async -> String? {
    let session = signOuts
    while session == signOuts {
      if let c = tokenBase(serverURL: serverURL, addresses: addresses), AddressPicker.sameURL(source(c), url) { return c }
      // A wake that ran out still hands over to the pick, but asks nothing more.
      if Task.isCancelled { return nil }
      let joined = generation
      guard picking else {
        let asked = now()
        guard let base = await hearing(patient, serverId: serverId)(url)?.proven(for: serverId), session == signOuts,
          Self.isProof(asked: asked, now: now())
        else { return nil }
        let none = tokenBase(serverURL: serverURL, addresses: addresses) == nil
        guard proof(base, asked: asked) else { return nil }
        if joined == generation, none { current = base }
        return base
      }
      await changes()
      if let landed, landed.generation == joined, landed.url == nil { return nil }
    }
    return nil
  }

  /// Apply the tokenless capability check on the same clock as a pick. A late answer says
  /// nothing about either the configured address or the HTTPS base that answered.
  func acceptsServerInfo(_ info: ServerInfo, serverId: String, from base: String, at answered: String,
                         asked: ContinuousClock.Instant) -> Bool {
    guard Self.isProof(asked: asked, now: now()) else { return false }
    let mine = AddressPicker.isThisServer(info, serverId: serverId)
    if !AddressPicker.sameURL(base, answered) { withdraw(base, forget: !mine) }
    if !mine { disproved(answered) }
    return mine
  }

  /// `url` no longer answers as this server (`UnauthorizedOrigin.stands`): not the pick any more, and
  /// no answer it gave before this makes it one again (a pick in flight).
  func disproved(_ url: String) {
    withdraw(url, forget: true)
  }

  /// No token goes to `url` until its next proof. `forget`: there is evidence it is not this server
  /// (another or no `server_id`, a refusal, a redirect elsewhere, or it left the account's addresses:
  /// `forget(_:serverURL:addresses:)`), so what is remembered there goes and
  /// the system's transfers there are taken back. A timeout or a 5xx forgets nothing.
  func withdraw(_ url: String, forget: Bool) {
    let key = AddressPicker.trimSlashes(url)
    proofs[key] = nil
    disproofs[key] = now()
    if let c = current, AddressPicker.sameURL(c, key) { current = nil }
    // Only evidence against the address takes back what the system already holds there.
    if forget {
      kept?.disprove(key, at: now())
      checkDownloads?(.disproved(key))
    }
  }

  /// Start on the address the sign-in answered at (already proven: the exchange, sent at `asked`,
  /// checked it). A probe still in flight is dropped: its answer is older than the exchange's. So is
  /// every upload handed over before it (`ProvenAddresses.end`).
  func start(at url: String?, via candidate: String? = nil, asked: ContinuousClock.Instant? = nil) {
    signIns += 1
    drop()
    // What an account before this one proved is not this one's.
    sources = [:]
    proofs = [:]
    let asked = asked ?? now()
    kept?.end(at: asked)
    if let url, let candidate { note(url, via: candidate) }
    current = url.flatMap { proof($0, asked: asked) ? $0 : nil }
  }

  /// Going to the background: a home pick is dropped until the next probe proves it again (the
  /// watch may join another network, where the same private address is another box), and a probe
  /// still in flight with it. Nothing takes its place unasked.
  func leaveHome(serverURL: String, addresses: ServerAddresses?) {
    drop()
    for key in proofs.keys where AddressPicker.isHome(source(key), addresses) { proofs[key] = nil }
    if let c = current, AddressPicker.isHome(source(c), addresses) { current = nil }
  }

  /// Signed out: no pick.
  func reset() {
    signOuts += 1
    drop()
    sources = [:]
    proofs = [:]
    disproofs = [:]
    kept?.end(at: now())
    current = nil
  }

  private func drop() {
    generation += 1
    picking = false
    wake()
  }

  /// Start a pick. With nothing proven yet (or its proof about to run out, as at each recheck) and a
  /// home address to ask, the address to fall back to is asked beside it and is the pick as soon as it
  /// answers, so a token away from home never waits out the home probe (not while the pick is home,
  /// only its proof too old: the recheck at home would leave for away and come back). A background
  /// pick (`home` false) never stays on home: it answers the request that asked, the paired URL being
  /// the home address, and is asked again for the next. An address asked in vain has no proof left.
  @discardableResult
  private func begin(serverURL: String, addresses: ServerAddresses?, serverId: String, home: Bool) -> Task<Void, Never> {
    generation += 1
    picking = true
    let mine = generation
    let asked = now()
    let probe = hearing(self.probe, serverId: serverId)
    let patient = hearing(self.patient, serverId: serverId)
    var askLast = patient
    let all = AddressPicker.candidates(serverURL: serverURL, addresses: addresses, home: home)
    let lasts = tokenBase(serverURL: serverURL, addresses: addresses).map { holds($0, for: Self.PICK) } ?? false
    if addresses?.home != nil, all.count > 1, let last = all.last, !lasts,
      current.map({ AddressPicker.isHome(source($0), addresses) }) != true
    {
      let early = Task { @MainActor [weak self] in
        let answer = await patient(last)
        if let self, mine == self.generation, let base = answer?.proven(for: serverId) {
          let none = self.tokenBase(serverURL: serverURL, addresses: addresses) == nil
          if self.proof(base, asked: asked), none { self.current = base }
        }
        return answer
      }
      askLast = { _ in await early.value }
    }
    return Task { @MainActor [weak self, askLast] in
      let url = await AddressPicker.pick(
        serverURL: serverURL, addresses: addresses, serverId: serverId, home: home, probe: probe, patient: askLast)
      guard let self, mine == self.generation else { return }
      // In the same step: a request joining the pick finds it made.
      self.picking = false
      let proven = url.flatMap { self.proof($0, asked: asked) ? $0 : nil }
      self.landed = (mine, proven, asked)
      self.current = proven.flatMap { !home && AddressPicker.isHome(self.source($0), addresses) ? nil : $0 }
      self.checkDownloads?(.picked)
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
