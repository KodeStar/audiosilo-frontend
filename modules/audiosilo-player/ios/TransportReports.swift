// What the engine sends when AVQueuePlayer runs out of items (fe#510), where a remote skip lands,
// what a seek still landing allows (fe#724), and whether a call's end plays the book on
// (fe#753). Pure, so the host self-check covers it (SelfCheck/run.sh).
import AVFoundation

enum TransportReports {
  /// Where a remote seek inside a file lands: no further than the file's end (`length`, when
  /// known), whichever file it is (fe#510, fe#543), and never before its start.
  static func remoteSkipTarget(_ seconds: Double, length: Double) -> Double {
    let target = max(0, seconds)
    return length.isFinite && length > 0 ? min(length, target) : target
  }

  /// How far back `play` steps after a pause (auto-rewind), or nil for none. None while a seek is
  /// still landing (`seekOut`, anyone's: fe#724): the player can still read the place before it,
  /// and a second seek would replace it.
  static func resumeRewind(max: Double, pausedFor: Double, seekOut: Bool) -> Double? {
    let rewind = min(max, pausedFor)
    return !seekOut && rewind > 0.5 ? rewind : nil
  }

  /// How far from where it was told a remote seek may land and still be the place JS has, seconds:
  /// behind it, and ahead (play goes on as it lands).
  private static let landsBehind: Double = 1
  private static let landsAhead: Double = 5

  /// Did a remote seek land at the place JS was told as it was made (`told`)? If not (it failed,
  /// or ran into another file) the place it landed at is told as a remote move of its own
  /// (fe#724): JS drops a mere tick from the place a move left as one sent before the move.
  static func landed(_ at: ClipTarget, told: ClipTarget) -> Bool {
    let off = at.position - told.position
    return at.fileIndex == told.fileIndex && off >= -landsBehind && off <= landsAhead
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
    while i < last {
      let here = length(i)
      guard here > 0, at >= here else { break }
      at -= here
      i += 1
    }
    if i == last, i != index, at >= length(i) { at = 0 }
    return ClipTarget(fileIndex: i, position: max(0, at))
  }

  /// What a player with no item left does: `next` plays the file after, `again` loads the one it
  /// was given last once more, `failed` stands at that one, `ended` is the end of the queue.
  enum RunOut { case next, again, failed, ended }

  /// The queue ran out with `left` files the player was not given yet (`AudioEngine.feedQueue` gives
  /// one at a time). The last one it was given `failed`: AVQueuePlayer drops such an item as it does
  /// a played one.
  ///  - Not `reached`, it failed while the file before it played, or as that one ended: nobody was
  ///    told, and its server may be back by now.
  ///  - `reached`, it is a dead stream (`playerState`): `ended` would finish a book whose last file
  ///    never played (fe#752), and the next file would leave one out unheard (fe#753).
  static func runOut(failed: Bool, reached: Bool, left: Int) -> RunOut {
    if failed { return reached ? .failed : .again }
    return left > 0 ? .next : .ended
  }

  /// The second of the current file the listener is at. `read` is its item's own time, no number
  /// before it loads. An item played to its end reads a little short of its `length` (0 when
  /// unknown), so a queue that played out is at the end itself, as `queueEnded` tells JS.
  static func place(_ read: Double, length: Double, playedOut: Bool) -> Double {
    if playedOut, length > 0 { return length }
    return read.isFinite ? read : 0
  }

  /// The `onState` state for the player's own `status`, or nil for none: once the queue played out
  /// (`playedOut`) `ended` is the engine's last word (`queueEnded`), as JS holds the end of a
  /// partial download by it (fe#752). The player goes on wanting to play there, "waiting" with no
  /// item, and says so again at every speed or play.
  ///  - `asked`: its `rate`, which a play or pause changes at once. The status can lag it by some ms:
  ///    `playing` right after a pause, or `paused` while the next file loads. Told as read, a paused
  ///    book was playing to JS, and a playing one paused (fe#753).
  ///  - Waiting with an item (a buffer, an underrun) is `loading`: the JS stall watchdog makes an
  ///    `error` of one that lasts.
  ///  - So is a `failed` item, which parks the player at `.paused` (or, the queue's last, leaves it
  ///    waiting with no item), and a rebuild whose play waits for its start seek or its
  ///    item (`startWaits`, fe#511, fe#753): a press does not pause what still wants to play.
  ///    A damaged file goes on `playing`, in silence past its damage: told, that ended the
  ///    watchdog, and no error came.
  static func playerState(_ status: AVPlayer.TimeControlStatus, asked: Bool, playedOut: Bool,
                          failed: Bool, startWaits: Bool) -> String? {
    if playedOut { return nil }
    if status == .playing, asked, !failed { return "playing" }
    return asked || failed || startWaits ? "loading" : "paused"
  }

  /// Has a play asked for begun? Not by the player's `status` alone: AVQueuePlayer can read `playing`
  /// for some ms on a rebuilt queue whose item is not `ready` (a skip off a stalled stream), and a
  /// start seek that still `waits` needs the wish to play, or it lands paused (fe#753).
  static func started(_ status: AVPlayer.TimeControlStatus, seekWaits: Bool, ready: Bool) -> Bool {
    status == .playing && ready && !seekWaits
  }

  /// Does the queue stand in silence, whatever the player still wants? At its end (`playedOut`), or
  /// at a file that `failed`; a damaged one can sound for some seconds more. JS, in `error` already,
  /// pauses nothing for a play that failed again, so Now Playing and a press take it for stopped, or
  /// the lock screen's clock would run on and the next press only pause (fe#753).
  static func standsStill(_ status: AVPlayer.TimeControlStatus, playedOut: Bool, failed: Bool) -> Bool {
    playedOut || (failed && status != .playing)
  }

  /// The body of an `onState` report. The first `playing` after the engine resumed by itself
  /// (`resuming`: a call or Siri ended) carries `resumed`, once.
  static func state(_ state: String, resuming: inout Bool) -> [String: Any] {
    guard resuming, state == "playing" else { return ["state": state] }
    resuming = false
    return ["state": state, "resumed": true]
  }

  /// The queue ran out in file `index`. A remote seek still out (`told`, the place JS has for it)
  /// tells the move to that file's end first, unless that is the place it told; a natural end
  /// tells `ended` alone.
  static func queueEnded(told: ClipTarget?, index: Int, duration: Double,
                         send: (String, [String: Any]) -> Void) {
    if let told, duration.isFinite, duration > 0,
       told.fileIndex != index || abs(duration - told.position) > landsBehind {
      let end: [String: Any] = ["trackIndex": index, "position": duration, "duration": duration]
      send("onRemoteMove", end)
      send("onProgress", end)
    }
    send("onState", ["state": "ended"])
  }
}

/// Whether the end of an interruption (a call, Siri) plays the book on: only while that interruption
/// is still what paused it. The charging chime is one too, and its end says `shouldResume` whether
/// the book played or not, so a book the listener had paused started as the phone was plugged in.
/// The Apple Watch has its own, on its own rules (`Core/StartRefusal.swift`).
struct InterruptionResume {
  /// The interruption under way paused the book, and nobody has paused or stopped it since.
  private(set) var holds = false
  /// The book was on headphones (a car, a speaker over Bluetooth), or some went since.
  private var onHeadphones = false
  /// It ended, the book to play on, its headphones not back yet: until when they are waited for.
  private var waitsUntil: Date?

  /// How long after the end the route may still name the phone's speaker while Bluetooth goes back
  /// from the call to music. Not longer: headphones put on later are not the call's end.
  static let routeSlack: TimeInterval = 5

  /// It began. `playing`: the book was, before the engine paused for it. One that begins during
  /// another finds it paused, so that one's end plays nothing either. `onHeadphones`: not on the
  /// phone's own speaker.
  mutating func began(playing: Bool, onHeadphones: Bool) {
    paused()
    holds = playing
    self.onHeadphones = onHeadphones
  }

  /// Headphones went. Not a pause: a call that takes them over may read the same as ones pulled
  /// out (Apple's documentation does not say), and only the route at the end tells the two apart.
  mutating func headphonesGone() { onHeadphones = true }

  /// The book was paused or stopped: the listener's press, the sleep timer, a stop. A play during
  /// the call takes nothing away, as iOS can refuse it; a pause after it does, the JS stall
  /// watchdog's too (the book shows its error then).
  mutating func paused() {
    holds = false
    waitsUntil = nil
  }

  /// The engine loaded a queue. Another book was never playing before the call. The same one is
  /// loaded again without anyone asking, once its download finishes, and still plays on.
  mutating func loaded(sameBook: Bool) {
    if !sameBook { paused() }
  }

  /// It ended. Whether to play the book, asked once. `onHeadphones`: where it would sound now. A
  /// book that was on headphones never starts out loud: it waits for them a moment (`routeChanged`).
  mutating func ended(shouldResume: Bool, onHeadphones back: Bool, at now: Date) -> Bool {
    let plays = holds && shouldResume
    holds = false
    guard plays, onHeadphones, !back else { return plays }
    waitsUntil = now + Self.routeSlack
    return false
  }

  /// The route changed. Whether to play the book, its headphones back just after the end.
  mutating func routeChanged(onHeadphones back: Bool, at now: Date) -> Bool {
    guard let until = waitsUntil, back else { return false }
    waitsUntil = nil
    return now < until
  }
}
