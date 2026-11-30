// What the app's two background URLSessions share (the downloads and the sync upload): their
// configuration. The handshake of a background wake is Core's `BackgroundWake`.
import Foundation

enum BackgroundSession {
  /// A background session's identifier: the app's bundle id plus `suffix`.
  static func identifier(_ suffix: String) -> String {
    (Bundle.main.bundleIdentifier ?? "app.audiosilo.watchkitapp") + suffix
  }

  static func configuration(_ identifier: String) -> URLSessionConfiguration {
    let c = URLSessionConfiguration.background(withIdentifier: identifier)
    c.isDiscretionary = false
    c.sessionSendsLaunchEvents = true
    c.allowsExpensiveNetworkAccess = true
    c.allowsConstrainedNetworkAccess = true
    return c
  }

  /// Run `work` as the app goes to the background (or in a wake), asking the system not to suspend it
  /// meanwhile (a tokenless probe, then the hand-over to a session).
  @MainActor
  static func keepingAlive(_ reason: String, _ work: @escaping @MainActor () async -> Void) {
    let done = DispatchSemaphore(value: 0)
    ProcessInfo.processInfo.performExpiringActivity(withReason: reason) { expired in
      // Blocks the system's own queue until the work is done, which is what holds the activity. Told
      // that its time is up (a second call), the first lets go at once.
      if expired { done.signal() } else { _ = done.wait(timeout: .now() + KEEP_ALIVE) }
    }
    Task {
      await work()
      done.signal()
    }
  }

  /// The longest probe, and the hand-over.
  private static let KEEP_ALIVE: TimeInterval = APIClient.PATIENT_PROBE_TIMEOUT + 5
}
