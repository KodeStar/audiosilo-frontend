// The watch's ONE `WCSessionDelegate` (nothing else may set `WCSession.default.delegate`):
// `pair`, `book` and `remove` in (sendMessage while reachable, transferUserInfo otherwise, delivered
// even when the app was closed), `watch-state` out (updateApplicationContext, the latest only).
// No sync relay through the phone (decision 2): with the phone in reach watchOS already routes
// the watch's own URLSession through it. Activated at launch, before any message can arrive, and
// again on coming to the foreground if that failed (`retryState`).
import Foundation
import OSLog
import WatchConnectivity

final class PhoneLink: NSObject, WCSessionDelegate, @unchecked Sendable {
  static let shared = PhoneLink()
  private let log = Logger(subsystem: "app.audiosilo.watch", category: "WatchConnectivity")
  /// How long a wake for the phone's messages waits for the session to hand them over.
  static let WAKE_LIMIT: TimeInterval = 20

  /// Told of every message the contract knows, on the main queue. Messages that arrive before
  /// it is set wait for it.
  var onMessage: ((PhoneMessage) -> Void)? {
    didSet { drain() }
  }

  private var waiting: [PhoneMessage] = []
  /// What the phone is still owed (main queue only).
  private var publication = StatePublication()
  /// The last activation ended not activated (main queue only). `.notActivated` alone also means
  /// one still on its way, as at a launch straight into the foreground.
  private var activationFailed = false

  func activate() {
    guard WCSession.isSupported() else { return }
    let s = WCSession.default
    s.delegate = self
    s.activate()
  }

  /// A wake for the phone's messages (`backgroundTask(.watchConnectivity)`): until the session
  /// holds no more of them, `WAKE_LIMIT` at most.
  func contentDelivered(until deadline: ContinuousClock.Instant) async {
    guard WCSession.isSupported() else { return }
    let s = WCSession.default
    while !Task.isCancelled, .now < deadline, s.activationState != .activated || s.hasContentPending {
      try? await Task.sleep(for: .milliseconds(200))
    }
  }

  /// Send the watch's state to the phone (the latest wins; sent once the session is active).
  @MainActor
  func publish(_ state: WatchState) {
    // Hand off the accepted prepare before the connectivity wake returns.
    guard publication.update(state) else { return }
    sendState()
  }

  /// A natural moment for a state the session has not taken yet: its activation, a return to the
  /// foreground, a reachability or companion change. No timer. `activating` (the foreground): a
  /// session whose activation failed is activated again first, as the system never tries again;
  /// not from the delegate, where a failing activation would ask again at once.
  func retryState(activating: Bool = false) {
    DispatchQueue.main.async {
      if activating, self.activationFailed, WCSession.isSupported(), WCSession.default.activationState == .notActivated {
        // Its delegate sends the state once it has activated.
        self.activationFailed = false
        self.activate()
        return
      }
      self.sendState()
      if activating { self.readPairContext() }
    }
  }

  private func sendState() {
    guard let state = publication.due, WCSession.isSupported(), WCSession.default.activationState == .activated else { return }
    do {
      // Content identical to the session's last context returns success and sends nothing, so it
      // needs no case of its own. A refusal (WCError 7018, the companion not known yet) throws.
      try WCSession.default.updateApplicationContext(PhoneMessages.encode(state))
      publication.tookIt(state)
    } catch {
      let failure = error as NSError
      if publication.shouldLogRefusal(code: failure.code) {
        log.error("Watch state context refused (\(failure.domain, privacy: .public) \(failure.code)). Will retry.")
      }
    }
  }

  var currentPairId: String? {
    guard WCSession.isSupported(), WCSession.default.activationState == .activated else { return nil }
    return WCSession.default.receivedApplicationContext["pair_id"] as? String
  }

  /// WatchConnectivity retains this until the phone sees a definitive receipt or the pair expires.
  private func readPairContext() {
    guard currentPairId != nil,
          case .pair(var p) = PhoneMessages.decode(WCSession.default.receivedApplicationContext) else { return }
    p.fromContext = true
    waiting.append(.pair(p))
    drain()
  }

  func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    DispatchQueue.main.async { self.readPairContext() }
  }

  private func receive(_ dict: [String: Any]) {
    // Unknown or newer: ignored. A request a week old is not acted on (`staleRequest`).
    guard PairDelivery.takesTransfer(dict), !PhoneMessages.staleRequest(dict, now: Date()),
          let m = PhoneMessages.decode(dict) else { return }
    DispatchQueue.main.async {
      self.waiting.append(m)
      self.drain()
    }
  }

  private func drain() {
    guard let handler = onMessage else { return }
    let pending = waiting
    waiting = []
    pending.forEach(handler)
  }

  // MARK: - WCSessionDelegate

  func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
    DispatchQueue.main.async {
      self.activationFailed = activationState == .notActivated
      if activationState == .activated { self.readPairContext() }
    }
    retryState()
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    retryState()
  }

  func sessionCompanionAppInstalledDidChange(_ session: WCSession) {
    retryState()
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    receive(message)
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
    receive(message)
    replyHandler(["v": PhoneMessages.VERSION, "received": true])
  }

  func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
    receive(userInfo)
  }
}
