// What the engine sends when AVQueuePlayer runs out of items (fe#510), and where a remote skip
// lands. Pure, so the host self-check covers it (SelfCheck/run.sh).
enum TransportReports {
  /// A remote skip rebuilt on an item not ready yet (`AudioEngine.seek`): no further than the
  /// file's end (`length`, when known), whichever file it is (fe#510, fe#543), as Android's
  /// `SkipPlace` clamps in the last item. Never before the file's start.
  static func remoteSkipTarget(_ seconds: Double, length: Double) -> Double {
    let target = max(0, seconds)
    return length.isFinite && length > 0 ? min(length, target) : target
  }

  /// This near a file's start a press back leaves it even when the length before is unknown.
  static let atStart: Double = 1

  /// Where a remote skip of `delta` seconds from second `position` of file `index` lands, in play
  /// order across the queue's `count` files (fe#247; Android's `SkipPlace.of`, by item there).
  /// `length`: a file's length, 0 when unknown; such a file is never skipped over.
  ///  - Back stops at the start of the file after it, or, from that start, goes to its start.
  ///  - Forward from an earlier file goes into the last one only where that is inside it, else to
  ///    its start: a skip never ends a book from the file before its last.
  static func skipPlace(index: Int, position: Double, by delta: Double, count: Int,
                        length: (Int) -> Double) -> ClipTarget {
    let last = count - 1
    var i = index
    var at = position + delta
    while at < 0, i > 0 {
      let before = length(i - 1)
      guard before > 0 else {
        return ClipTarget(fileIndex: i == index && position <= atStart ? i - 1 : i, position: 0)
      }
      i -= 1
      at += before
    }
    while at >= 0, i < last {
      let here = length(i)
      guard here > 0, at >= here else { break }
      at -= here
      i += 1
    }
    if i == last, i != index, at >= length(i) { at = 0 }
    return ClipTarget(fileIndex: i, position: max(0, at))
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
