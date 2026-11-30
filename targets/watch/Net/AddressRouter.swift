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
  private var timer: Timer?

  init() {
    pick = AddressPick(probe: APIClient.probeServerId)
    pick.changed = { [weak self] in self?.current = $0 }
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
  func proves(_ url: String, for account: Account) async -> Bool {
    await pick.proves(url, serverURL: account.serverURL, addresses: account.addresses, serverId: account.serverId)
  }

  /// Taken before the server check asks (`proved`).
  var mark: Int { pick.mark }

  /// The server check at `url` answered as this server: the pick while there is none.
  func proved(_ url: String, since mark: Int, for account: Account) {
    pick.proved(url, since: mark, serverURL: account.serverURL, addresses: account.addresses)
  }

  /// Another server answers at `url` now: not the pick any more.
  func disproved(_ url: String) {
    pick.disproved(url)
  }

  /// Start on the address the sign-in answered at (already proven: the exchange checked it). A
  /// probe still in flight is dropped (Wear's `start`): its answer is older than the exchange's.
  func start(at url: String?) {
    pick.start(at: url)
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
        guard let self, let a = account(),
          AddressPicker.rechecks(current: self.current, serverURL: a.serverURL, addresses: a.addresses)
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

  /// Signed out: no pick.
  func reset() {
    pick.reset()
  }
}
