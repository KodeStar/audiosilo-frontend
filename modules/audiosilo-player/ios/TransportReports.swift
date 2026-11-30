// Values sent across the player bridge for AVQueuePlayer's paused and empty states.
enum TransportReports {
  static func pausedState(itemFailed: Bool, waitingForSeek: Bool) -> String {
    itemFailed || waitingForSeek ? "loading" : "paused"
  }

  static func queueEnded(remoteSeek: Bool, index: Int, duration: Double,
                         send: (String, [String: Any]) -> Void) {
    if remoteSeek, duration.isFinite, duration > 0 {
      let end: [String: Any] = ["trackIndex": index, "position": duration, "duration": duration]
      send("onRemoteMove", end)
      send("onProgress", end)
    }
    send("onState", ["state": "ended"])
  }
}
