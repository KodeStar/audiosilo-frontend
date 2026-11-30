// The Apple Watch app's entry (Track W3a). Standalone (`WKRunsIndependentlyOfCompanionApp`):
// its own token, device_id, outbox and downloads, talking to the server directly. The phone
// link and the two background sessions (downloads, the sync upload) are attached before anything
// else, so a message, a finished download or an upload answer from while the app was closed is
// delivered at launch.
import SwiftUI

@main
struct AudioSiloWatchApp: App {
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var model: AppModel

  init() {
    PhoneLink.shared.activate()
    BackgroundDownloads.shared.attach()
    SyncUploader.shared.attach()
    _model = StateObject(wrappedValue: AppModel.shared)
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
      await BackgroundDownloads.shared.wake()
      await AppModel.shared.finishWake()
    }
    .backgroundTask(.urlSession(SyncUploader.identifier)) {
      // A background upload of the outbox finished: its answer is applied (AppModel).
      await SyncUploader.shared.wake()
      await AppModel.shared.finishWake()
    }
    .backgroundTask(.watchConnectivity) {
      // A message from the phone woke the app: stay up until it is delivered and handled (a
      // `pair` signs in over the network).
      let deadline = ContinuousClock.now.advanced(by: .seconds(PhoneLink.WAKE_LIMIT))
      await PhoneLink.shared.contentDelivered(until: deadline)
      await AppModel.shared.preparePhoneBooks(until: deadline)
    }
    .backgroundTask(.appRefresh(AppModel.refreshTask)) {
      // Decision 10's best-effort refresh: send what waits.
      await AppModel.shared.backgroundRefresh()
    }
  }
}
