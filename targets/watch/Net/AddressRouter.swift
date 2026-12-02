// Which of the account's addresses the watch uses now (the phone's address runner, cut down):
// re-picked at launch, on coming to the foreground and every 90 s while in it. Home, then away,
// else the paired URL (with no home address, the paired URL, then away standing in for it, fe#519),
// each only once a tokenless probe answered this server's id (AddressPicker, fe#560). While none
// has, a token waits for the pick and goes nowhere (`tokenBase`, `proven`). The state and its
// rules are Core's AddressPick; this adds the timer and publishes the pick.
import Foundation

@MainActor
final class AddressRouter: ObservableObject {
  /// How often home is asked again in the foreground (a proof lasts as long: `AddressPick.PROOF`).
  static let HOME_RECHECK: TimeInterval = 90

  @Published private(set) var current: String?
  /// The pick's state and rules (Core, tested on the host).
  private let pick: AddressPick
  /// What has answered as the server in this sign-in (Core).
  private let kept = ProvenAddresses(url: Files.provenAddresses)
  private var timer: Timer?

  init() {
    pick = AddressPick(
      probe: { await APIClient.answerAt($0, timeout: APIClient.PROBE_TIMEOUT) },
      patient: { await APIClient.answerAt($0, timeout: APIClient.PATIENT_PROBE_TIMEOUT) }, kept: kept)
    pick.changed = { [weak self] in self?.current = $0 }
    kept.forgot = { base in
      if let base { SyncUploader.shared.cancel(to: base) } else { SyncUploader.shared.cancelAll() }
    }
  }

  /// Told when a proof is withdrawn and when a pick lands, to take back system downloads.
  func checkDownloads(_ check: @escaping (DownloadAddressCheck) -> Void) {
    pick.checkDownloads = check
  }

  /// The address for `account` now, for what carries no token (the server check, the address
  /// shown): the pick while it is still one of its own; with none, `AddressPicker.unproven`.
  func base(for account: Account) -> String {
    pick.base(serverURL: account.serverURL, addresses: account.addresses)
  }

  /// Where the token may go now: nil while no address has answered as this server in the last 90 s
  /// (`AddressPick.tokenBase`).
  func tokenBase(for account: Account) -> String? {
    pick.tokenBase(serverURL: account.serverURL, addresses: account.addresses)
  }

  /// Where the token may go once the pick allows it: joins the pick in flight, else makes one
  /// (`home` false in the background: never home while another is known).
  func proven(for account: Account, home: @MainActor () -> Bool) async -> String? {
    await pick.proven(serverURL: account.serverURL, addresses: account.addresses, serverId: account.serverId, home: home)
  }

  /// Whether `url` has answered as this server, asked now unless it is the pick.
  func provenBase(_ url: String, for account: Account) async -> String? {
    await pick.provenBase(url, serverURL: account.serverURL, addresses: account.addresses, serverId: account.serverId)
  }

  /// Where the background upload may be handed over with nothing proven now (`AddressPicker.remembered`).
  func remembered(for account: Account) -> String? {
    pick.remembered(serverURL: account.serverURL, addresses: account.addresses)
  }

  /// Told of each fresh proof, even one at the URL already picked (`AddressPick.onProof`).
  var onProof: (() -> Void)? {
    get { pick.onProof }
    set { pick.onProof = newValue }
  }

  /// Whose sign-in is remembered.
  func follow(_ account: @escaping () -> Account?) {
    kept.signIn = { account().map { ProvenAddresses.signIn(accountId: $0.accountId, at: $0.signedInAt) } }
  }

  /// The phone sent the pair again, for the sign-in kept.
  func sentAgain(from old: Account, to next: Account) {
    pick.sentAgain(from: old.serverURL, to: next.serverURL, addresses: next.addresses)
  }

  /// The account's addresses changed (`AddressPick.moved`).
  func moved(from old: Account, to next: Account) {
    pick.moved(from: old.addresses, to: next.addresses, serverURL: next.serverURL)
  }

  /// Whether a client made for `url` may send the token there now (`AddressPick.holds`).
  func holds(_ url: String) -> Bool {
    pick.holds(url)
  }

  func canRetryContinue(_ account: Account) -> Bool {
    pick.canRetryContinue(serverURL: account.serverURL, addresses: account.addresses)
  }

  func acceptsServerInfo(_ info: ServerInfo, serverId: String, from base: String, at answered: String,
                         asked: ContinuousClock.Instant) -> Bool {
    pick.acceptsServerInfo(info, serverId: serverId, from: base, at: answered, asked: asked)
  }

  /// Another server answers at `url` now: not the pick any more.
  func disproved(_ url: String) {
    pick.disproved(url)
  }

  /// No proof at `url` now (no answer, or this server's only at another base): requests stop there
  /// until the next live proof, and the address stays remembered.
  func unreachable(_ url: String) {
    pick.withdraw(url, forget: false)
  }

  /// Start on the address the sign-in answered at (already proven: the exchange, sent at `asked`,
  /// checked it; nil when it did not answer there itself). A probe still in flight is dropped (Wear's
  /// `start`): its answer is older than the exchange's.
  func start(at url: String?, via candidate: String?, asked: ContinuousClock.Instant) {
    pick.start(at: url, via: candidate, asked: asked)
  }

  func repick(_ account: Account) async {
    await pick.repick(serverURL: account.serverURL, addresses: account.addresses, serverId: account.serverId)
  }

  /// Ask again every `HOME_RECHECK` while in the foreground (walking in the door, or the paired URL
  /// coming back, raises no event): `AddressPicker.rechecks`.
  func startRechecks(_ account: @escaping () -> Account?) {
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: Self.HOME_RECHECK, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self, let a = account(), self.pick.rechecks(serverURL: a.serverURL, addresses: a.addresses)
        else { return }
        await self.repick(a)
      }
    }
  }

  func stopRechecks() {
    timer?.invalidate()
    timer = nil
  }

  /// Going to the background: the watch may join another network before it is back, where
  /// another box can hold the same private address, so a home pick is dropped until the next
  /// probe proves it again (the token never goes to a home address checked elsewhere), and
  /// nothing takes its place unasked. A probe still in flight is dropped too, or its answer
  /// would land home after this.
  func leaveHome(_ account: Account) {
    pick.leaveHome(serverURL: account.serverURL, addresses: account.addresses)
  }

  /// Signed out: no pick, and no upload left with the system (`ProvenAddresses.end`).
  func reset() {
    pick.reset()
  }
}
