// The player's pure rules: speed, skips, chapter moves, the Now Playing times and
// where a book resumes. The engine (Playback/WatchAudioEngine.swift) only carries them out, so
// the positions it plays and reports are the ones tested here. Every position is whole-book
// seconds (the Timeline's), never a file's.
import Foundation

enum PlaybackSpeed {
  /// The product's range and presets (the phone's `rate.ts` and `speed-model.ts`).
  static let MIN: Double = 0.5
  static let MAX: Double = 2
  static let PRESETS: [Double] = [0.8, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 2]

  /// A speed inside the range; anything that is not a number is 1.
  static func clamp(_ rate: Double) -> Double {
    guard rate.isFinite, rate > 0 else { return 1 }
    return min(MAX, max(MIN, rate))
  }

  /// The speed a book plays at when it loads: its own saved speed when it has one, else the
  /// listener's default, in the range (the phone's `bookSpeed`: a 3x saved elsewhere plays at 2x).
  static func book(saved: Double?, defaultRate: Double) -> Double {
    if let saved, saved > 0 { return clamp(saved) }
    return clamp(defaultRate > 0 ? defaultRate : 1)
  }

  /// A speed as it reads on a button: "1x", "1.25x".
  static func label(_ rate: Double) -> String { number(rate) + "x" }

  /// A speed as a sentence says it, the phone's `formatSpeed`: "2×", "1.25×".
  static func sentenceLabel(_ rate: Double) -> String { number(rate) + "×" }

  /// Whether a speed reads as normal speed (the phone's `isNormalSpeed`): two decimals, as shown.
  static func isNormal(_ rate: Double) -> Bool { (clamp(rate) * 100).rounded() == 100 }

  private static func number(_ rate: Double) -> String {
    let r = (clamp(rate) * 100).rounded() / 100
    return r == r.rounded() ? "\(Int(r))" : "\(r)"
  }
}

enum Skips {
  /// The phone's defaults (`skipBackward` 15, `skipForward` 30).
  static let BACK: Double = 15
  static let FORWARD: Double = 30

  /// Where a skip by `delta` lands: never before the start, never past the end (a known end).
  static func target(position: Double, by delta: Double, total: Double) -> Double {
    let p = (position.isFinite ? position : 0) + delta
    if total > 0 { return min(total, max(0, p)) }
    return max(0, p)
  }

  /// Wall-clock seconds left to `total` at `rate`.
  static func timeLeft(position: Double, total: Double, rate: Double) -> Double {
    wallClockSeconds(max(0, total - position), rate: rate)
  }

  /// The two figures beside the bar, the phone's seek bar: both audio time, whatever the speed, in
  /// whole seconds that add up to the length (each rounded alone, they can read a second short).
  static func figures(position: Double, length: Double) -> (elapsed: Double, left: Double) {
    let whole = length.rounded()
    let elapsed = min(whole, (position.isFinite ? max(0, position) : 0).rounded(.down))
    return (elapsed, whole - elapsed)
  }

  /// The line under the figures: "2m left at 2×", the phone's `formatTimeLeft`. Nil at normal speed,
  /// where the figures already say it, and with nothing left.
  static func wallClockLine(position: Double, total: Double, rate: Double) -> String? {
    guard !PlaybackSpeed.isNormal(rate),
      let time = compactDuration(timeLeft(position: position, total: total, rate: rate))
    else { return nil }
    return "\(time) left at \(PlaybackSpeed.sentenceLabel(rate))"
  }

  /// "12h 30m", "45m", "30s", nil for nothing: the phone's `formatDuration`.
  static func compactDuration(_ seconds: Double) -> String? {
    guard seconds.isFinite, seconds > 0 else { return nil }
    let total = Int(seconds.rounded())
    let h = total / 3600, m = (total % 3600) / 60
    if h > 0 { return m > 0 ? "\(h)h \(m)m" : "\(h)h" }
    return m > 0 ? "\(m)m" : "\(total)s"
  }

  /// Whether a place is the book's end (within `FINISHED_TOLERANCE`).
  static func atEnd(position: Double, total: Double) -> Bool {
    total > 0 && position >= total - FINISHED_TOLERANCE
  }
}

enum ChapterNav {
  /// Previous restarts the chapter when more than this far into it (the phone's lock screen rule).
  static let RESTART_THRESHOLD: Double = 3
  /// Next skips a start this close ahead, so a press right after a move doesn't land on the same
  /// start (the phone's `nextSegmentStart`).
  static let NEXT_SLACK: Double = 1.5
  /// A place this little short of a start is at it: a seek lands a hair before the start it was
  /// asked for (CMTime rounds down), and still reads as that chapter (the phone's 0.01).
  static let AT_START: Double = 0.01

  /// The index of the chapter at `position` (the first before every chapter); nil with none.
  /// In `file` (the playing one) when it has a chapter there; equal starts go by `winsTie`.
  static func index(_ chapters: [Chapter], _ position: Double, file: String? = nil) -> Int? {
    guard !chapters.isEmpty else { return nil }
    var current: Int?
    var own: Int?
    func takes(_ ch: Chapter, over at: Int?) -> Bool {
      guard let at else { return true }
      let best = chapters[at]
      return ch.bookOffset > best.bookOffset || (ch.bookOffset == best.bookOffset && winsTie(ch, best))
    }
    for (i, ch) in chapters.enumerated() where ch.bookOffset <= position + AT_START {
      if takes(ch, over: current) { current = i }
      if ch.filePath == file && takes(ch, over: own) { own = i }
    }
    return own ?? current ?? 0
  }

  /// Markers at one start (the phone's `tiedMarkerWins`): the first in book file order (an
  /// unknown file after every known one); within one file a marker with length over one of
  /// none (a duplicated marker before the real chapter); else list order.
  static func winsTie(_ a: Chapter, _ b: Chapter) -> Bool {
    let fa = a.fileIndex < 0 ? Int.max : a.fileIndex
    let fb = b.fileIndex < 0 ? Int.max : b.fileIndex
    return fa < fb || (fa == fb && a.end - a.start > 0 && !(b.end - b.start > 0))
  }

  /// Previous chapter: this one's start when more than 3 s in, else the one before's (0 before
  /// the first; the phone's `previousSegmentStart`).
  static func previous(_ chapters: [Chapter], _ position: Double) -> Double? {
    guard !chapters.isEmpty else { return nil }
    let current = chapters.last { $0.bookOffset <= position + AT_START }?.bookOffset ?? 0
    if position - current > RESTART_THRESHOLD { return current }
    return chapters.last { $0.bookOffset < current - AT_START }?.bookOffset ?? 0
  }

  /// A chapter's title, "Part 2" for one without (synthetic ones).
  static func title(_ ch: Chapter, index i: Int) -> String {
    ch.title.trimmingCharacters(in: .whitespaces).isEmpty ? "Part \(i + 1)" : ch.title
  }

  /// Next chapter's start: the first more than `NEXT_SLACK` ahead, nil at the last one.
  static func next(_ chapters: [Chapter], _ position: Double) -> Double? {
    chapters.first { $0.bookOffset > position + NEXT_SLACK }?.bookOffset
  }

  /// Previous (-1) or next (+1) from the playing place (`at`: the file and seconds into it), nil
  /// with no chapters or past the last. By whole-book seconds (`previous`, `next`) unless files
  /// share a start (a file of unknown length: its seconds run past the next file's start, so
  /// they do not order the chapters); then in file order, as the phone's `stepInFileOrder`: next
  /// is the first chapter `NEXT_SLACK` ahead, previous restarts the current chapter (one begun in
  /// an earlier file always) and within its first 3 s goes to the one before, else the book's start.
  /// A chapter that maps to no file of the book stands where a seek to its whole-book start lands
  /// (`Timeline.locate`, in the playing file among files sharing that start), and names no file.
  static func step(_ t: Timeline, _ dir: Int, position: Double,
                   at: (index: Int, positionInTrack: Double)) -> ChapterStop? {
    let o = t.offsets
    guard !t.chapters.isEmpty else { return nil }
    guard o.indices.contains(at.index), hasTiedFiles(o) else {
      return (dir < 0 ? previous(t.chapters, position) : next(t.chapters, position)).map { ChapterStop(position: $0) }
    }
    struct Stop {
      var index: Int
      var pos: Double
      var landing: ChapterStop
    }
    // In file order, then seconds into the file, then list order (a stable sort).
    let stops = t.chapters.enumerated().compactMap { n, c -> (Int, Stop)? in
      if o.indices.contains(c.fileIndex) {
        return (n, Stop(index: c.fileIndex, pos: c.start,
                        landing: ChapterStop(position: c.bookOffset, file: c.filePath, filePos: c.start)))
      }
      guard c.bookOffset.isFinite else { return nil }
      let lands = t.locate(c.bookOffset, prefer: at.index)
      return (n, Stop(index: lands.index, pos: lands.positionInTrack, landing: ChapterStop(position: c.bookOffset)))
    }
    .sorted { ($0.1.index, $0.1.pos, $0.0) < ($1.1.index, $1.1.pos, $1.0) }
    .map(\.1)
    func after(_ s: Stop, _ index: Int, _ pos: Double) -> Bool {
      s.index > index || (s.index == index && s.pos > pos)
    }
    if dir > 0 { return stops.first { after($0, at.index, at.positionInTrack + NEXT_SLACK) }?.landing }
    let bookStart = ChapterStop(position: 0, file: t.files[0].path, filePos: 0)
    guard let current = stops.last(where: { !after($0, at.index, at.positionInTrack + AT_START) }) else {
      return bookStart
    }
    if current.index < at.index || at.positionInTrack - current.pos > RESTART_THRESHOLD { return current.landing }
    return stops.last { after(current, $0.index, $0.pos + AT_START) }?.landing ?? bookStart
  }
}

/// Where a chapter move lands: whole-book seconds and, among files sharing a start, the file and
/// seconds into it (nil: the place goes by the whole-book seconds).
struct ChapterStop: Equatable {
  var position: Double
  var file: String?
  var filePos: Double?
}

/// What Now Playing shows: the chapter's title and times within it (the whole book's without chapters).
struct NowPlayingTimes: Equatable {
  var chapterIndex: Int?
  var title: String
  var elapsed: Double
  var duration: Double

  /// A distinct chapter name goes above the book title. A whole-book chapter often repeats it.
  func heading(for bookTitle: String) -> String? {
    chapterIndex != nil && title != bookTitle ? title : nil
  }

  /// The chapter at `position` and the times within it (`ChapterNav.title` names one without a
  /// title), else the whole book. `offsets`: the files' whole-book starts (`Timeline.offsets`),
  /// for where a chapter ends when files share a start (`chapterEnd`).
  static func of(chapters: [Chapter], position: Double, total: Double, bookTitle: String, file: String? = nil,
                 offsets: [Double] = []) -> NowPlayingTimes {
    guard let i = ChapterNav.index(chapters, position, file: file) else {
      return NowPlayingTimes(chapterIndex: nil, title: bookTitle, elapsed: max(0, position), duration: max(0, total))
    }
    let ch = chapters[i]
    let duration = max(0, chapterEnd(chapters, i, total: total, offsets: offsets) - ch.bookOffset)
    let into = max(0, position - ch.bookOffset)
    let elapsed = duration > 0 ? min(into, duration) : into
    return NowPlayingTimes(chapterIndex: i, title: ChapterNav.title(ch, index: i), elapsed: elapsed, duration: duration)
  }

  /// Where chapter `i` ends on the timeline. A chapter runs to the next one's start; the last to its
  /// own end, else the book's. Where files share a start (a file of unknown length), whole-book
  /// seconds do not order chapters in different files, so a chapter in a file runs to the next
  /// chapter in its own file, else to its own end, else to its file's end when that length is known;
  /// with none it has no end to show (its own start: no duration).
  private static func chapterEnd(_ chapters: [Chapter], _ i: Int, total: Double, offsets: [Double]) -> Double {
    let ch = chapters[i]
    if hasTiedFiles(offsets), offsets.indices.contains(ch.fileIndex) {
      let f = ch.fileIndex
      if let next = chapters.filter({ $0.fileIndex == f && $0.start > ch.start }).min(by: { $0.start < $1.start }) {
        return ch.bookOffset + (next.start - ch.start)
      }
      if ch.end > ch.start { return chapterEndPosition(ch) }
      let fileEnd = offsets.indices.contains(f + 1) ? offsets[f + 1] : total
      return fileEnd > offsets[f] ? max(ch.bookOffset, fileEnd) : ch.bookOffset
    }
    if let next = chapters.dropFirst(i + 1).first(where: { $0.bookOffset > ch.bookOffset }) { return next.bookOffset }
    return chapterEndPosition(ch) > ch.bookOffset ? chapterEndPosition(ch) : total
  }
}

/// This watch's own last place in a book, kept as it plays (places.json).
struct LocalPlace: Codable, Equatable, Sendable {
  var position: Double
  var file: String?
  var filePos: Double?
  var at: Date
  /// The speed the book plays at here (a book keeps its own, as on the phone).
  var speed: Double?
}

extension LocalPlace {
  init(_ end: SpanEnd, at: Date, speed: Double? = nil) {
    self.init(position: end.pos, file: end.file, filePos: end.filePos, at: at, speed: speed)
  }

  /// The later of a place kept and a cut's. The same moment is the kept one's: a cut's time is
  /// rounded to the millisecond on the wire, so it can read as later than the place set right after
  /// it, which has the speed just chosen (fe#459). Wear's writer cuts the fraction off instead.
  static func newer(_ kept: LocalPlace, _ cut: LocalPlace) -> LocalPlace {
    Resume.micros(from: kept.at, to: cut.at) > Resume.micros(Resume.SAME_MOMENT) ? cut : kept
  }

  /// A cut this watch sent, dated on the watch's clock so a later local seek still wins: its own
  /// end as sent (`lastSpan`), else the row's time moved back by the known skew.
  static func fromRow(_ row: ProgressRow, clockSkewMs: Double) -> LocalPlace? {
    let at = row.lastSpan.flatMap { ISOTime.parse($0.endedAt) }
      ?? ISOTime.parse(row.updatedAt).map { Resume.onWatchClock($0, clockSkewMs) }
    return at.map { LocalPlace(position: row.position, at: $0, speed: row.playbackSpeed) }
  }

  /// This watch's own row as the place a play takes from it: `fromRow`, dated `now` at the latest.
  /// A server ahead of the watch before any skew was measured (or a clock set back since) would date
  /// it in the future, where it reads as newer than what is heard next. Shared cases:
  /// own-row-date.json.
  static func taken(_ row: ProgressRow, clockSkewMs: Double, now: Date) -> LocalPlace? {
    guard var place = fromRow(row, clockSkewMs: clockSkewMs) else { return nil }
    place.at = min(place.at, now)
    return place
  }
}

extension SpanEvent {
  /// A play's span that never moved carries the loaded place, not one this watch heard.
  var heardPlace: Bool { start != .resume || abs(toPos - fromPos) >= Spans.EMPTY_SPAN }
}

/// Where a book starts when it is loaded, and how its first span begins.
struct ResumePlan: Equatable {
  var position: Double
  var file: String?
  var filePos: Double?
  var start: ListeningStart
  /// A finished book started again: an `unfinish` goes before its first span.
  var unfinish: Bool
  /// The server row was taken (resuming from it, or moving to another device's newer place):
  /// its version is acknowledged.
  var tookRow: Bool
}

enum Resume {
  /// How far apart this watch's own place and the cut a row names may be and still be one moment
  /// (the sent end is written to the millisecond), and how far a row's place may sit from the
  /// cut's own and still be that place (the server's file offsets sum as the watch's do).
  static let SAME_MOMENT: TimeInterval = 0.001
  static let REMAP_SLACK: Double = 0.01

  /// Pull before play (CROSS-REPO section 25): take a newer place from another device at an unseen
  /// version, or this watch's newer cut at or above its acknowledged version (newer by the cut's own
  /// end when the row names it, `lastSpan`, and never a cut the server remapped). Take the server's
  /// place when the watch has none. A place at the end (or a finished row taken) starts again
  /// from 0 with an `unfinish` and a `restart` span. A place the watch keeps over the row may still be offered
  /// (`Offers.offerOf`). `waiting`: the book's events still to send, in queue order (this watch's
  /// own unfinish may be among them, so the server's finished row is not news; and they say when the
  /// place here follows the cut its own row holds, `followsCut`). The end is read where the place
  /// resumes in `timeline` (`Timeline.atEnd`): never from a file of unknown length (fe#660).
  static func plan(local: LocalPlace?, row: ProgressRow?, deviceId: String, ackVersion: Int?, timeline: Timeline,
                   waiting: [ListeningEvent] = [], clockSkewMs: Double = 0) -> ResumePlan
  {
    var take: ResumePlan
    if let row, shouldTake(row, local: local, deviceId: deviceId, ackVersion: ackVersion, waiting: waiting, clockSkewMs: clockSkewMs)
      || finishWins(row, local: local, ackVersion: ackVersion, waiting: !waiting.isEmpty, clockSkewMs: clockSkewMs)
    {
      take = ResumePlan(position: row.position, file: nil, filePos: nil, start: .resume, unfinish: false, tookRow: true)
      if row.finished { return restart(tookRow: true) }
    } else if let local {
      take = ResumePlan(position: local.position, file: local.file, filePos: local.filePos, start: .resume,
                        unfinish: false, tookRow: false)
      // Finished on the server, this place newer and nothing of this watch's on its way (moved
      // back into the book after its end, not played then). A listen never unfinishes, so the
      // first span goes after an `unfinish`, as a deliberate move.
      if row?.finished == true, waiting.isEmpty {
        take.unfinish = true
        take.start = .jump
      }
    } else {
      take = ResumePlan(position: 0, file: nil, filePos: nil, start: .resume, unfinish: false, tookRow: false)
    }
    if !take.position.isFinite || take.position < 0 {
      take.position = 0
      take.file = nil
      take.filePos = nil
    }
    if timeline.atEnd(position: take.position, file: take.file, filePos: take.filePos) {
      return restart(tookRow: take.tookRow)
    }
    return take
  }

  private static func shouldTake(_ row: ProgressRow, local: LocalPlace?, deviceId: String, ackVersion: Int?,
                                 waiting: [ListeningEvent], clockSkewMs: Double) -> Bool {
    guard let local else { return true }
    guard let device = row.deviceId, !device.isEmpty else { return false }
    if device == deviceId {
      // A finished row follows finishWins. The ack can survive a failed place write, so the ack
      // alone says nothing about which place survived: the cut is taken when it is newer here. Never
      // at the place here already (a server's remap can move it a hair), which has the file too.
      guard !row.finished, !(abs(row.position - local.position) <= REMAP_SLACK), row.version >= (ackVersion ?? 0),
        !followsCut(local, row: row, waiting: waiting)
      else { return false }
      // fe#421: a row the server moved onto its file order carries no file, so it never replaces
      // the place here. The cut is dated by its own end when the row names it (`fromRow`).
      let span = row.lastSpan
      if let span, abs(span.toPos - row.position) > REMAP_SLACK { return false }
      guard let sent = LocalPlace.fromRow(row, clockSkewMs: clockSkewMs) else { return false }
      guard span != nil else { return sent.at > local.at }
      return micros(from: local.at, to: sent.at) > micros(SAME_MOMENT)
    }
    guard let updated = ISOTime.parse(row.updatedAt) else { return false }
    return row.version > (ackVersion ?? 0) && onWatchClock(updated, clockSkewMs) > local.at
  }

  /// Whether the place here came after the cut this watch's own row holds, by the watch's own order
  /// and not by a clock: it is where the book's last heard event still waiting ended, and that event
  /// followed the cut (made on the row's version or a later one, so once the watch had its answer; or
  /// the cut itself still waits, its answer lost). An event from before the row says nothing (a queue
  /// a full disk stopped writing holds old ones), nor does a place anywhere else (its later writes
  /// can have failed): the clocks decide then. The two are never told apart by their times: a clock
  /// set back dates an older place later, and an event's end is held to its start.
  private static func followsCut(_ local: LocalPlace, row: ProgressRow, waiting: [ListeningEvent]) -> Bool {
    let heard = waiting.compactMap { event -> SpanEvent? in
      if case .listen(let span) = event, span.heardPlace { return span }
      return nil
    }
    // Less than a span that says something apart: a play stopped at once moves the place and sends nothing.
    guard let last = heard.last, abs(last.toPos - local.position) < Spans.EMPTY_SPAN,
      last.toFile == nil || local.file == nil || last.toFile == local.file
    else { return false }
    if row.version > 0, last.baseVersion ?? 0 >= row.version { return true }
    guard let cut = row.lastSpan, let cutEnded = ISOTime.parse(cut.endedAt) else { return false }
    return heard.contains { span in
      guard let end = ISOTime.parse(span.endedAt) else { return false }
      return abs(micros(from: cutEnded, to: end)) < micros(SAME_MOMENT) && abs(span.toPos - cut.toPos) <= REMAP_SLACK
    }
  }

  /// Whole microseconds between two times, as Wear's Core compares: a Date's seconds are a Double
  /// that carries about 0.1 µs of rounding, so a cut exactly SAME_MOMENT later could otherwise read
  /// as later.
  fileprivate static func micros(from: Date, to: Date) -> Double {
    micros(to.timeIntervalSince(from))
  }

  fileprivate static func micros(_ seconds: TimeInterval) -> Double { (seconds * 1_000_000).rounded() }

  /// The phone's `serverFinishWins`: the server's finished row beats a newer place here when the
  /// finish is newer than that place, or at a version this watch never acknowledged (another
  /// device's finish, which the place here only did not know of). A finish is a state the server
  /// orders on its own, so the book starts again rather than resuming the old place. The finish
  /// is compared on the watch's clock, as the phone compares it on its own (`serverTimeOf`).
  private static func finishWins(_ row: ProgressRow, local: LocalPlace?, ackVersion: Int?, waiting: Bool,
                                 clockSkewMs: Double) -> Bool {
    guard let local, !waiting, row.finished else { return false }
    if let finished = row.finishedAt.flatMap(ISOTime.parse), onWatchClock(finished, clockSkewMs) > local.at {
      return true
    }
    return row.version > (ackVersion ?? 0)
  }

  /// A server time on the watch's clock (`LocalPlace.fromRow`'s shift too).
  static func onWatchClock(_ serverTime: Date, _ clockSkewMs: Double) -> Date {
    serverTime.addingTimeInterval(-clockSkewMs.rounded(.towardZero) / 1000)
  }

  /// The speed saved for the book `plan` resumes: the row's when it was taken, else this watch's
  /// own, else the row's; nil for a book with none (it plays at the listener's default).
  static func savedSpeed(_ plan: ResumePlan, local: LocalPlace?, row: ProgressRow?) -> Double? {
    plan.tookRow ? row?.playbackSpeed : (local?.speed ?? row?.playbackSpeed)
  }

  private static func restart(tookRow: Bool) -> ResumePlan {
    ResumePlan(position: 0, file: nil, filePos: nil, start: .restart, unfinish: true, tookRow: tookRow)
  }
}

/// The places this watch played to, per book (`places.json`).
@MainActor
final class PlaceStore {
  private let file: JSONFile<[String: LocalPlace]>?
  private var places: [String: LocalPlace] = [:]
  /// The last write landed, so the file holds every place set (a sent cut's record may retire:
  /// `Outbox.placesSaved`). Kept in memory alone: true until a write fails.
  private(set) var saved = true

  /// `url` nil keeps them in memory (tests).
  init(url: URL?) {
    file = url.map { JSONFile(url: $0) }
    reload()
  }

  /// Read the file: at launch, and again after a launch before the watch's first unlock read none
  /// (nothing has changed it since: no book plays until then).
  func reload() {
    if let kept = file?.read() { places = kept }
  }

  func place(_ ref: BookRef) -> LocalPlace? { places[ref.key] }

  /// A cut can reach the outbox before its place lands. A later local move or speed change stands.
  /// Wear's `recoverCuts`, given each book's last heard cut already.
  func recoverCuts(_ cuts: [String: LocalPlace]) {
    let restored = places.merging(cuts, uniquingKeysWith: LocalPlace.newer)
    guard restored != places else { return }
    places = restored
    write(places)
  }

  func set(_ ref: BookRef, _ place: LocalPlace) {
    guard place.position.isFinite else { return }
    places[ref.key] = place
    write(places)
  }

  func remove(_ ref: BookRef) { remove(keys: [ref.key]) }

  /// Drop the places of these books (`BookRef.key`): written only when one was kept, or the file
  /// can still hold one (`saved`).
  func remove(keys: some Collection<String>) {
    guard !saved || keys.contains(where: { places[$0] != nil }) else { return }
    for key in keys { places[key] = nil }
    write(places)
  }

  private func write(_ value: [String: LocalPlace]?) {
    guard let file else { return }
    saved = file.write(value)
  }

  func clear() {
    places = [:]
    write(nil)
  }
}
