// The Apple Watch app's entry (Track W3a). Standalone (`WKRunsIndependentlyOfCompanionApp`):
// its own token, device_id, outbox and downloads, talking to the server directly. The phone
// link is activated first, then the model installs the event handlers, then the two background
// sessions (downloads, the sync upload) are attached, so a message, a finished download or an
// upload answer from while the app was closed is delivered at launch.
import SwiftUI

@main
struct AudioSiloWatchApp: App {
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var model: AppModel

  init() {
    PhoneLink.shared.activate()
    // Install the event handlers before a reattached session can deliver a broken transfer.
    let model = AppModel.shared
    _model = StateObject(wrappedValue: model)
    BackgroundDownloads.shared.attach()
    SyncUploader.shared.attach()
  }

  var body: some Scene {
    WindowGroup {
      RootView(engine: model.engine).environmentObject(model)
    }
    .onChange(of: scenePhase) { _, phase in
      switch phase {
      case .active: model.becameActive()
      case .background: model.wentToBackground()
      default: break
      }
    }
    .backgroundTask(.urlSession(BackgroundDownloads.identifier)) {
      // A finished download woke the app: let the session deliver its events.
      let deadline = ContinuousClock.now.advanced(by: .seconds(PhoneLink.WAKE_LIMIT))
      await BackgroundDownloads.shared.wake()
      await AppModel.shared.finishWake(until: deadline)
    }
    .backgroundTask(.urlSession(SyncUploader.identifier)) {
      // A background upload of the outbox finished: its answer is applied (AppModel).
      let deadline = ContinuousClock.now.advanced(by: .seconds(PhoneLink.WAKE_LIMIT))
      await SyncUploader.shared.wake()
      await AppModel.shared.finishWake(until: deadline)
    }
    .backgroundTask(.watchConnectivity) {
      // Delivery, sign-in and preparing a book share one connectivity wake budget.
      let deadline = ContinuousClock.now.advanced(by: .seconds(PhoneLink.WAKE_LIMIT))
      await AppModel.shared.preparePhoneBooks(until: deadline)
    }
    .backgroundTask(.appRefresh(AppModel.refreshTask)) {
      // Decision 10's best-effort refresh: send what waits.
      await AppModel.shared.backgroundRefresh()
    }
  }
}
