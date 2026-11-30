// What the engine sends when AVQueuePlayer runs out of items (fe#510). Pure, so the host
// self-check covers it (SelfCheck/run.sh).
enum TransportReports {
  /// A remote seek that ran off the last file tells the move to that file's end, then `ended`;
  /// a natural end tells `ended` alone.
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
