// What the engine sends when AVQueuePlayer runs out of items (fe#510), and where a remote skip
// on an item not ready yet lands. Pure, so the host self-check covers it (SelfCheck/run.sh).
enum TransportReports {
  /// A remote skip rebuilt on an item not ready yet (`AudioEngine.seek`): no further than the
  /// file's end (`length`, when known), whichever file it is (fe#510, fe#543), as Android's
  /// `seekForward` clamps within the item. Never before the file's start.
  static func remoteSkipTarget(_ seconds: Double, length: Double) -> Double {
    let target = max(0, seconds)
    return length.isFinite && length > 0 ? min(length, target) : target
  }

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
