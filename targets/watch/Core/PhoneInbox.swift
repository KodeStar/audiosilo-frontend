import Foundation

/// The watch's connectivity wake waits for the delegate's handoffs, their ordered inbox turns,
/// and the current pair's server check. Expiring the wake leaves those operations alone.
@MainActor
final class PhoneInbox {
  nonisolated private let pending = DispatchGroup()
  private var tail: Task<Void, Never>?
  private var serverCheck: Task<Void, Never>?

  nonisolated init() {}

  /// Register on the session's delegate queue, before decoding or crossing to the main queue.
  nonisolated func deliver(_ handOver: @escaping @MainActor () -> Void) {
    pending.enter()
    DispatchQueue.main.async {
      handOver()
      self.pending.leave()
    }
  }

  func enqueue(_ work: @escaping @MainActor () async -> Void) {
    pending.enter()
    let previous = tail
    tail = Task {
      await previous?.value
      await work()
      pending.leave()
    }
  }

  /// Checking capabilities can release a held book in this wake. A slower answer must let
  /// later messages take their turns, including another sign-in that supersedes this check.
  func checkServer(_ check: @escaping @MainActor () async -> Void) {
    cancelServerCheck()
    serverCheck = Task {
      guard !Task.isCancelled else { return }
      await check()
      if !Task.isCancelled { serverCheck = nil }
    }
  }

  func cancelServerCheck() {
    serverCheck?.cancel()
    serverCheck = nil
  }

  var hasPendingWork: Bool {
    pending.wait(timeout: .now()) != .success || serverCheck != nil
  }

  /// Other callers have no connectivity deadline. Wake them on actual completion.
  func wait() async {
    while hasPendingWork, !Task.isCancelled {
      await withCheckedContinuation { done in pending.notify(queue: .main) { done.resume() } }
      await serverCheck?.value
    }
  }

  func wait(until deadline: ContinuousClock.Instant, sessionPending: () -> Bool = { false }) async -> Bool {
    while !Task.isCancelled {
      let now = ContinuousClock.now
      guard now < deadline else { return false }
      if !sessionPending(), !hasPendingWork { return true }
      try? await Task.sleep(until: min(deadline, now.advanced(by: .milliseconds(200))), clock: .continuous)
    }
    return false
  }
}
