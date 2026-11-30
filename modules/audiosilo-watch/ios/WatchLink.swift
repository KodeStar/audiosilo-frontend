// The phone's ONE `WCSessionDelegate` (nothing else may set `WCSession.default.delegate`): `pair`,
// `book` and `remove` out, the watch's `watch-state` in. The other end is targets/watch/Phone/PhoneLink.swift
// and targets/watch/Core/PhoneMessages.swift; the messages are built in src/watch/watch-model.ts.
// WatchConnectivity carries only these: with the phone in reach the watch's own URLSession already
// rides it, so there is no sync relay here.
//
// It is activated at launch from `AudiosiloWatchAppDelegateSubscriber`, so a launch with no phone
// UI (CarPlay first, a background wake) still takes what the watch sends. Every property of the
// session is only meaningful once it is activated, so a question asked sooner waits for that
// (`whenActivated`). State here is touched on the main queue only; the delegate's callbacks arrive
// on a queue of the system's and hop over.
import Foundation
import WatchConnectivity

/// How a message could not go.
enum WatchLinkError: Error {
  /// No paired watch with the app installed (or the session never activated).
  case noWatch
  /// Not a property list: WatchConnectivity would refuse it.
  case badMessage
  case cancelled
}

final class WatchLink: NSObject, WCSessionDelegate, @unchecked Sendable {
  static let shared = WatchLink()
  /// Posted on the main queue when anything `snapshot()` says may have changed.
  static let changed = Notification.Name("AudiosiloWatchLinkChanged")

  /// How long a question waits for the session to activate before answering with what it has.
  private static let ACTIVATION_WAIT: TimeInterval = 5
  /// How long a `pair` waits for the watch's reply before it also goes by `transferUserInfo`. A
  /// second copy does no harm: its token is single use, and the watch ignores a failed sign-in
  /// again for an account it holds.
  private static let REPLY_WAIT: TimeInterval = 10

  private var waiting: [() -> Void] = []
  private var contextExpiry: DispatchWorkItem?
  private var activating = false
  private var sendingPair: (account: String, cancel: () -> Void)?
  /// Outstanding transfers are visible only for the active watch. Remember removals for one
  /// token lifetime so switching back to a different watch also cancels its old transfer.
  private struct PairCancellation: Codable {
    var until: Date
    var allowed: Set<String> = []
  }
  private static let cancellationsKey = "audiosilo.watch.cancelPairs"
  /// The pair's token lifetime: `WATCH_PAIR_TTL_SECONDS` in src/watch/watch-model.ts.
  private static let pairLifetime: TimeInterval = 600
  /// The `book`s and `remove`s the system could not deliver, this run: it answers once and forgets
  /// them, so they would read as delivered. They stay until sent again or the watch changes.
  private var failedTransfers: [[String: Any]] = []
  /// The transfers this link cancelled (a `pair` replaced, or a `book`/`remove` moved behind a new
  /// `pair`): the system reports each with an error, which says nothing of the copy sent in its place,
  /// and that copy may have been delivered by then. Weak: the system lets go of them once reported.
  private let cancelled = NSHashTable<WCSessionUserInfoTransfer>.weakObjects()

  /// Idempotent. Runs on the main queue.
  func activate() {
    guard !activating, WCSession.isSupported() else { return }
    activating = true
    let session = WCSession.default
    session.delegate = self
    session.activate()
  }

  /// Run `work` on the main queue once the session has activated, or after `ACTIVATION_WAIT` with
  /// it not (a question answers "no watch" then, never hangs).
  func whenActivated(_ work: @escaping () -> Void) {
    DispatchQueue.main.async {
      self.activate()
      guard WCSession.isSupported(), WCSession.default.activationState != .activated else {
        work()
        return
      }
      // Its own deadline, so a question asked late is not cut short by an earlier one's.
      var ran = false
      let once = {
        guard !ran else { return }
        ran = true
        work()
      }
      self.waiting.append(once)
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.ACTIVATION_WAIT, execute: once)
    }
  }

  private func drain() {
    let pending = waiting
    waiting = []
    pending.forEach { $0() }
  }

  private var active: Bool {
    WCSession.isSupported() && WCSession.default.activationState == .activated
  }

  // MARK: - What the module reads (after `whenActivated`, on the main queue)

  private var isPaired: Bool { active && WCSession.default.isPaired }
  private var isWatchAppInstalled: Bool { isPaired && WCSession.default.isWatchAppInstalled }

  /// Where the latest `watch-state` is copied for a cold start: the folder the system keeps for
  /// this very watch and deletes with it, so a watch paired while the app was not running never
  /// reads the last one's sign-in (no `sessionDidDeactivate` would have told this app).
  private var stateCopy: URL? {
    guard active else { return nil }
    return WCSession.default.watchDirectoryURL?.appendingPathComponent("last-state.plist")
  }

  /// The watch's latest `watch-state`, or nil if it has sent none: what the session keeps for this
  /// watch, else the copy kept here (a cold start).
  private var watchState: [String: Any]? {
    if active, !WCSession.default.receivedApplicationContext.isEmpty {
      return WCSession.default.receivedApplicationContext
    }
    return stateCopy.flatMap { NSDictionary(contentsOf: $0) as? [String: Any] }
  }

  /// Names this very watch for the phone's ledger of what it sent: a file in the folder the system
  /// keeps for it and deletes with it, so another watch (or the app taken off this one) starts empty.
  /// Nil with no folder (no app on the watch) or if it can't be written.
  private var watchId: String? {
    guard active, let folder = WCSession.default.watchDirectoryURL else { return nil }
    let file = folder.appendingPathComponent("watch-id")
    if let id = try? String(contentsOf: file, encoding: .utf8), !id.isEmpty { return id }
    let id = UUID().uuidString
    do {
      try id.write(to: file, atomically: true, encoding: .utf8)
      return id
    } catch {
      return nil
    }
  }

  /// The `book`s and `remove`s not delivered yet, then those that failed. The rows' names only:
  /// a `pair` carries a token, and nothing here needs it.
  private var outstanding: [[String: Any]] {
    guard active else { return [] }
    return WCSession.default.outstandingUserInfoTransfers.compactMap { Self.row(of: $0.userInfo) }
      + failedTransfers.map { $0.merging(["failed": true]) { _, new in new } }
  }

  func snapshot() -> [String: Any] {
    var out: [String: Any] = ["paired": isPaired, "installed": isWatchAppInstalled, "outstanding": outstanding]
    if let id = watchId { out["watch_id"] = id }
    if let state = watchState { out["state"] = state }
    return out
  }

  // MARK: - Sending

  /// `pair`: the application context (`PairDelivery`), plus, for a watch not known to read it,
  /// `sendMessage` when the watch is reachable, else (or if that fails) `transferUserInfo`, which
  /// survives the watch app being closed. With that ordinary copy, when `done` runs the pair is
  /// ahead of any `book` sent after it. A receipt-aware watch takes the context alone, in no order
  /// against the books: one for an account it is not signed in to is only held until it is.
  func sendPair(_ message: [String: Any], done: @escaping (Result<Void, WatchLinkError>) -> Void) {
    DispatchQueue.main.async {
      guard Self.isPropertyList(message), let account = Self.pairAccount(message) else { return done(.failure(.badMessage)) }
      var settled = false
      let complete: (Result<Void, WatchLinkError>) -> Void = { result in
        guard !settled else { return }
        settled = true
        self.sendingPair = nil
        done(result)
      }
      self.sendingPair?.cancel()
      self.sendingPair = (account, { complete(.failure(.cancelled)) })
      self.whenActivated {
        guard !settled else { return }
        guard self.isWatchAppInstalled else { return complete(.failure(.noWatch)) }
        let session = WCSession.default
        session.outstandingUserInfoTransfers.filter { Self.type(of: $0.userInfo) == "pair" }.forEach(self.cancel)
        let finish = {
          guard !settled else { return }
          // Only rows still outstanding now, in order behind the new pair.
          for transfer in session.outstandingUserInfoTransfers where Self.row(of: transfer.userInfo) != nil {
            self.cancel(transfer)
            session.transferUserInfo(transfer.userInfo)
          }
          complete(.success(()))
        }
        var pair = message
        var cancellations = self.pairCancellations()
        if cancellations[account] != nil {
          let id = pair["pair_id"] as? String ?? UUID().uuidString
          pair["pair_id"] = id
          cancellations[account]?.allowed.insert(id)
          self.saveCancellations(cancellations)
        }
        var contextSent = false
        if pair["pair_id"] is String {
          do {
            try session.updateApplicationContext(pair)
            contextSent = true
            self.maintainPairContext()
          } catch {
            // Use the ordered handoff when this session refuses an application context.
          }
        }
        if !contextSent { self.clearPairContext() }
        guard let ordinary = PairDelivery.transfer(pair, contextSent: contextSent, state: self.watchState) else {
          // The context alone: no transfer to put the rows behind, so they stay where they are
          // (a book ahead of the sign-in waits in the watch's held books).
          return complete(.success(()))
        }
        let transfer = {
          guard !settled else { return }
          session.transferUserInfo(ordinary)
          finish()
        }
        guard session.isReachable else { return transfer() }
        session.sendMessage(ordinary, replyHandler: { _ in
          DispatchQueue.main.async(execute: finish)
        }, errorHandler: { _ in
          DispatchQueue.main.async(execute: transfer)
        })
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.REPLY_WAIT, execute: transfer)
      }
    }
  }

  private func clearPairContext() {
    contextExpiry?.cancel()
    contextExpiry = nil
    if active, Self.pairAccount(WCSession.default.applicationContext) != nil {
      try? WCSession.default.updateApplicationContext(["v": 1, "type": "no-pair"])
    }
  }

  /// Only the receipt for the current attempt releases it. The system's own copy survives either
  /// process restarting. Recheck its deadline and the current watch whenever the session activates.
  private func maintainPairContext() {
    contextExpiry?.cancel()
    contextExpiry = nil
    guard active else { return }
    let pair = WCSession.default.applicationContext
    guard let account = Self.pairAccount(pair) else { return }
    guard let until = PairDelivery.deadline(pair: pair, state: watchState,
        allowed: pairCancellations()[account]?.allowed, now: Date()) else {
      clearPairContext()
      return
    }
    let expiry = DispatchWorkItem { [weak self] in self?.maintainPairContext() }
    contextExpiry = expiry
    DispatchQueue.main.asyncAfter(deadline: .now() + until.timeIntervalSinceNow, execute: expiry)
  }

  private static func pairAccount(_ message: [String: Any]) -> String? {
    guard type(of: message) == "pair", let server = message["server_id"] as? String,
          let user = userId(message["user_id"]) else { return nil }
    return "\(server).\(user)"
  }

  /// A JS number reaches the module as a Swift `Double` (`as? Int` alone refuses it), a queued
  /// transfer's as an `NSNumber`. Whole numbers only, as the watch reads them (`PhoneMessages.int`).
  private static func userId(_ value: Any?) -> Int? {
    if let n = value as? Int { return n }
    if let d = value as? Double { return Int(exactly: d) }
    return nil
  }

  /// Stop a delayed sendMessage fallback as well as queued transfers, including a prior launch's.
  /// The cancellation survives activation and watch switches for the remaining token lifetime.
  func cancelPair(_ account: String, done: @escaping () -> Void) {
    DispatchQueue.main.async {
      if self.sendingPair?.account == account { self.sendingPair?.cancel() }
      var cancellations = self.pairCancellations()
      cancellations[account] = PairCancellation(until: Date().addingTimeInterval(Self.pairLifetime))
      self.saveCancellations(cancellations)
      self.whenActivated {
        self.cancelForgottenPairs()
        self.maintainPairContext()
        done()
      }
    }
  }

  private func pairCancellations() -> [String: PairCancellation] {
    guard let data = UserDefaults.standard.data(forKey: Self.cancellationsKey),
          let stored = try? JSONDecoder().decode([String: PairCancellation].self, from: data) else { return [:] }
    let live = stored.filter { $0.value.until > Date() }
    if live.count != stored.count { saveCancellations(live) }
    return live
  }

  private func saveCancellations(_ live: [String: PairCancellation]) {
    if live.isEmpty { UserDefaults.standard.removeObject(forKey: Self.cancellationsKey) }
    else { UserDefaults.standard.set(try? JSONEncoder().encode(live), forKey: Self.cancellationsKey) }
  }

  private func cancelForgottenPairs() {
    guard active else { return }
    let cancellations = pairCancellations()
    guard !cancellations.isEmpty else { return }
    for transfer in WCSession.default.outstandingUserInfoTransfers {
      let info = transfer.userInfo
      guard let account = Self.pairAccount(info), let cancelled = cancellations[account] else { continue }
      if let id = info["pair_id"] as? String, cancelled.allowed.contains(id) { continue }
      cancel(transfer)
    }
  }

  /// `book` and `remove`: always `transferUserInfo`, delivered in order and when the watch app is
  /// closed.
  func transfer(_ message: [String: Any], done: @escaping (Result<Void, WatchLinkError>) -> Void) {
    whenActivated {
      guard Self.isPropertyList(message) else { return done(.failure(.badMessage)) }
      guard self.isWatchAppInstalled else { return done(.failure(.noWatch)) }
      if let row = Self.row(of: message) { self.failedTransfers.removeAll { Self.same($0, row) } }
      WCSession.default.transferUserInfo(message)
      done(.success(()))
    }
  }

  /// Cancel a transfer this link no longer wants, remembering it so its error report is not read as
  /// a failure (`didFinish`).
  private func cancel(_ transfer: WCSessionUserInfoTransfer) {
    cancelled.add(transfer)
    transfer.cancel()
  }

  private static func type(of message: [String: Any]) -> String? { message["type"] as? String }

  /// What a `book` or `remove` names, nil for anything else.
  private static func row(of message: [String: Any]) -> [String: Any]? {
    guard let type = type(of: message), type == "book" || type == "remove" else { return nil }
    return message.filter { ["type", "server_id", "user_id", "library_id", "path"].contains($0.key) }
  }

  private static func same(_ a: [String: Any], _ b: [String: Any]) -> Bool {
    (a as NSDictionary).isEqual(to: b)
  }

  private static func isPropertyList(_ message: [String: Any]) -> Bool {
    PropertyListSerialization.propertyList(message, isValidFor: .binary)
  }

  private func notify() {
    NotificationCenter.default.post(name: Self.changed, object: self)
  }

  // MARK: - WCSessionDelegate

  func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
    DispatchQueue.main.async {
      // One that did not activate is tried again by the next question (`whenActivated`).
      self.activating = activationState == .activated
      self.cancelForgottenPairs()
      self.maintainPairContext()
      self.drain()
      self.notify()
    }
  }

  func sessionDidBecomeInactive(_ session: WCSession) {}

  /// The listener switched to another watch: the session must be activated again to reach it.
  func sessionDidDeactivate(_ session: WCSession) {
    DispatchQueue.main.async {
      self.failedTransfers = []
      session.activate()
      self.notify()
    }
  }

  /// Paired, or the watch app installed, changed.
  func sessionWatchStateDidChange(_ session: WCSession) {
    DispatchQueue.main.async { self.notify() }
  }

  /// A `book` or `remove` went, or could not. One this link cancelled (`cancel`) is no failure: a
  /// copy went in its place, delivered by now or still on its way, which is why a report on one with
  /// a copy outstanding is none either (the system may hand over another object for the same transfer).
  func session(_ session: WCSession, didFinish userInfoTransfer: WCSessionUserInfoTransfer, error: Error?) {
    DispatchQueue.main.async {
      if self.cancelled.contains(userInfoTransfer) {
        self.cancelled.remove(userInfoTransfer)
      } else if error != nil, let row = Self.row(of: userInfoTransfer.userInfo),
        !session.outstandingUserInfoTransfers.contains(where: {
          Self.row(of: $0.userInfo).map { Self.same($0, row) } ?? false
        })
      {
        self.failedTransfers.removeAll { Self.same($0, row) }
        self.failedTransfers.append(row)
      }
      self.notify()
    }
  }

  func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    DispatchQueue.main.async {
      self.maintainPairContext()
      if let file = self.stateCopy { (applicationContext as NSDictionary).write(to: file, atomically: true) }
      self.notify()
    }
  }
}
