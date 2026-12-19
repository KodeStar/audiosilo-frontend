import ExpoModulesCore
import UIKit
import WatchConnectivity

// The JS bridge over WatchLink.swift. Its TS surface is modules/audiosilo-watch/index.ts, used
// only by src/watch/link.native.ts.

/// Activates the session as the app launches, whatever launched it: the app delegate runs on a
/// CarPlay-first and a background launch too, with no JS and no phone scene. A subscriber, so
/// `withCarPlay`'s exact-text rewrite of the AppDelegate is left alone.
public class AudiosiloWatchAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    WatchLink.shared.activate()
    return true
  }
}

public class AudiosiloWatchModule: Module {
  private var observer: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("AudiosiloWatch")

    Events("watchState")

    OnStartObserving("watchState") { [weak self] in
      guard let self, self.observer == nil else { return }
      self.observer = NotificationCenter.default.addObserver(
        forName: WatchLink.changed, object: nil, queue: .main
      ) { [weak self] _ in
        self?.sendEvent("watchState", WatchLink.shared.snapshot())
      }
    }

    OnStopObserving("watchState") { [weak self] in
      if let observer = self?.observer { NotificationCenter.default.removeObserver(observer) }
      self?.observer = nil
    }

    Function("isSupported") { () -> Bool in WCSession.isSupported() }

    AsyncFunction("getSnapshot") { (promise: Promise) in
      WatchLink.shared.whenActivated { promise.resolve(WatchLink.shared.snapshot()) }
    }

    AsyncFunction("isAAC") { (address: String, headers: [String: String]) async -> Bool in
      guard let url = URL(string: address) else { return false }
      return await OriginalAudio.isAAC(url, headers: headers)
    }

    // A `book` sent once this answered is behind it.
    AsyncFunction("sendPair") { (message: [String: Any], promise: Promise) in
      WatchLink.shared.sendPair(message) { Self.settle(promise, $0) }
    }

    AsyncFunction("cancelPair") { (account: String, promise: Promise) in
      WatchLink.shared.cancelPair(account) { promise.resolve() }
    }

    AsyncFunction("sendBook") { (message: [String: Any], promise: Promise) in
      WatchLink.shared.transfer(message) { Self.settle(promise, $0) }
    }

    // Behind any `book` sent before it, and ahead of one sent after.
    AsyncFunction("sendRemove") { (message: [String: Any], promise: Promise) in
      WatchLink.shared.transfer(message) { Self.settle(promise, $0) }
    }
  }

  private static func settle(_ promise: Promise, _ result: Result<Void, WatchLinkError>) {
    switch result {
    case .success:
      promise.resolve()
    case .failure(.noWatch):
      promise.reject(
        Exception(name: "ERR_NO_WATCH", description: "No paired watch with the app installed"))
    case .failure(.cancelled):
      promise.reject(Exception(name: "ERR_PAIR_CANCELLED", description: "This watch sign-in was cancelled"))
    case .failure(.badMessage):
      promise.reject(
        Exception(name: "ERR_BAD_MESSAGE", description: "The message is not a property list"))
    }
  }
}
