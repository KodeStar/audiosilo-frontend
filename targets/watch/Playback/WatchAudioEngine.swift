// The watch's player: one AVQueuePlayer over a downloaded book's local audio files, built
// from a file index (the phone engine's model, `modules/audiosilo-player/ios/AudioEngine.swift`),
// with a seek deferred until the first item is ready and the player started only once it landed,
// so the audio begins at the place, not at the file's start. The session is `.playback` /
// `.spokenAudio` / `.longFormAudio`, so watchOS routes it to Bluetooth (the route picker shows
// when needed, W0); the built-in speaker plays only after a one-time confirmation (decision 11).
// Now Playing shows the chapter (title, times within it); the remote commands are play, pause,
// skip 15 / 30, previous / next chapter and the chapter scrubber.
//
// Every position is whole-book seconds (Timeline). The engine tells the SpanRecorder what
// happens: a span opens on play; closes on pause, a move, a stop, the end (then `finish`) and the
// sleep timer; is cut every 15 s while the server is reachable (else after an hour), on a rate
// change and on going to the background; and is kept every 5 s. The rules are Core's
// (SpanRecorder, PlayerRules, SleepTimer); this file carries them out.
import AVFoundation
import CallKit
import Foundation
import MediaPlayer

/// A downloaded book ready to play.
struct LoadedBook: Equatable {
  var ref: BookRef
  var title: String
  var author: String?
  var timeline: Timeline
  /// The local file per timeline file, in order.
  var urls: [URL]

  var playing: PlayingBook { PlayingBook(ref: ref, audioDuration: timeline.audio, timeline: timeline) }
}

@MainActor
final class WatchAudioEngine: NSObject, ObservableObject {
  static let TICK: TimeInterval = 0.5
  /// A play after this long paused is a book picked up again: another device may have moved its
  /// place on (the phone's `LONG_PAUSE_MS`).
  static let PICKED_UP_AFTER: TimeInterval = 60
  /// A downloaded file not ready to play after this long while playing is not coming (`watchStart`).
  private static let SETTLE_LIMIT: TimeInterval = 30
  /// How long after a queue lands its player's status is read again (`landed`).
  private static let LANDED_RECHECK: TimeInterval = 1
  /// The speed a book with none of its own plays at: the one last chosen here (the watch has no
  /// default speed setting). A book keeps its own (`load`), as on the phone.
  private static let speedKey = "watch.playbackSpeed"
  private static let speakerKey = "watch.speakerConfirmed"

  @Published private(set) var book: LoadedBook?
  @Published private var playback = WatchPlaybackState.paused
  var playing: Bool { playback == .playing }
  var starting: Bool { playback.starting }
  @Published private(set) var position: Double = 0
  @Published private(set) var rate: Double
  @Published private(set) var sleep: SleepTimer?
  @Published private(set) var times: NowPlayingTimes?
  /// The route is the watch's own speaker and the listener has not said yes to it yet.
  @Published var speakerPrompt = false
  @Published private(set) var problem: String?

  /// The listener's plays and moves so far: a held listen's place is offered again after a new one.
  private(set) var localMoves = LocalMoves()
  /// Whether the server answered the last sync (the 15 s cut runs only then).
  var reachable: () -> Bool = { true }
  /// Told when the loaded book plays again after `PICKED_UP_AFTER` of pause.
  var onPickedUp: (() -> Void)?

  private let spans: SpanRecorder
  private let places: PlaceStore
  /// Replaced only after a media services reset (`mediaServicesReset`).
  private var player = AVQueuePlayer()
  /// The queue's items, in order; `items[0]` is file `firstIndex`.
  private var items: [AVPlayerItem] = []
  private var firstIndex = 0
  private var queuePlaces = WatchQueuePlaces()
  private var pendingSeek: Double?
  /// The deferred seek was asked for (an item's status can be delivered twice).
  private var seekAsked = false
  /// A rebuilt queue's first item has not landed yet (ready, and at its place). Until then the
  /// player is held paused on purpose (`landed` starts it) and its status says nothing
  /// (`controlChanged`); asked to play an item not ready, it would drop to rate 0 by itself.
  private var settling = false
  /// One per item in the queue: a file further on can fail too.
  private var statusObservations: [NSKeyValueObservation] = []
  private var controlObservation: NSKeyValueObservation?
  private var timeObserver: Any?
  /// The item and interruption observers (blocks on the main queue).
  private var observers: [NSObjectProtocol] = []
  private var lastTick = Date()
  private var lastKeep = Date()
  private var lastCut = Date()
  /// Whether an interruption's end plays the book again, and when the system last paused it
  /// (monotonic: `StartRefusal.Stamp`).
  private var interruption = InterruptionResume()
  /// When it last paused, for `onPickedUp`.
  private var pausedAt: Date?
  /// Which `play` a session activation is for: a pause or a stop meanwhile ends that one.
  private var startToken = 0
  /// Deadlines and delayed status reads belong to one uninterrupted play of this queue.
  private var playbackAttempt = PlaybackAttempt()
  /// Only read when an interruption may resume, so a wake that never plays builds none.
  private lazy var calls = CXCallObserver()
  private var lastExternalOutput: String?
  /// The external output an automatic resume must still have when the queue starts.
  private var resumeOutput: String?
  /// A refused start's message, held for an interruption's slack (`showRefusal`).
  private var startRefusal = StartRefusal()
  /// The book played to its end: the next play starts it again. Only then: a queue emptied by a
  /// file that failed plays on from the place.
  private var ended = false

  init(spans: SpanRecorder, places: PlaceStore) {
    self.spans = spans
    self.places = places
    rate = PlaybackSpeed.book(saved: nil, defaultRate: UserDefaults.standard.double(forKey: Self.speedKey))
    super.init()
    attachPlayer()
    // On the main queue: AVPlayerItem may post its notifications on another thread, where
    // `MainActor.assumeIsolated` would trap.
    let nc = NotificationCenter.default
    observers = [
      nc.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: nil, queue: .main) { [weak self] n in
        MainActor.assumeIsolated { self?.itemEnded(n) }
      },
      nc.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: nil, queue: .main) { [weak self] n in
        MainActor.assumeIsolated { self?.itemFailed(n) }
      },
      nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
        MainActor.assumeIsolated { self?.interrupted(n) }
      },
      nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] n in
        MainActor.assumeIsolated { self?.routeChanged(n) }
      },
      nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) {
        [weak self] _ in
        MainActor.assumeIsolated { self?.mediaServicesReset() }
      },
    ]
    setUpRemoteCommands()
  }

  /// Set up `player`: at launch, and the new one a media services reset needs.
  private func attachPlayer() {
    player.actionAtItemEnd = .advance
    player.automaticallyWaitsToMinimizeStalling = false
    player.defaultRate = Float(rate)
    timeObserver = player.addPeriodicTimeObserver(
      forInterval: CMTime(seconds: Self.TICK, preferredTimescale: 600), queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.tick() }
    }
    // The system can pause the player itself (the app suspended, headphones gone): a pause
    // like any other, so the span closes where the audio stopped.
    controlObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { MainActor.assumeIsolated { self?.controlChanged() } }
    }
  }

  /// The system's media services restarted: the player and its items went with them (they are
  /// made again), and nothing resumes by itself. A play stops where its audio last moved and asks
  /// for another Play, which builds a new queue from the place; a paused book keeps its message.
  private func mediaServicesReset() {
    interruption.held()
    let wanted = playback.wantsAudio || playback == .activating
    let message = problem
    fail(.audioStart)
    if !wanted { problem = message }
    if let timeObserver { player.removeTimeObserver(timeObserver) }
    controlObservation = nil
    player = AVQueuePlayer()
    attachPlayer()
  }

  /// Read here, not as observed: a rebuild pauses the player and starts it again in one go, and
  /// only a player still paused now was stopped. Not while a rebuilt queue settles: it is held
  /// paused on purpose then, and `landed` reads it again. Stopped before its audio moved, the start
  /// was refused, and its message waits (`StartRefusal`).
  private func controlChanged() {
    guard playback.wantsAudio, !settling, player.currentItem != nil, player.timeControlStatus == .paused, player.rate == 0
    else { return }
    let now = StartRefusal.Stamp.now
    interruption.systemPaused(at: now)
    let refusedStart = starting
    pause(.system)
    if refusedStart {
      startRefusal.refused(at: now)
      showRefusal(of: now)
    }
  }

  /// The message of the start refused at `refusal`, once the slack has passed. No playback
  /// generation: `StartRefusal` keeps that stamp, so a timer finding a newer refusal (or none)
  /// shows nothing. The timer alone is the wait: a clock set back meanwhile cannot drop the message.
  private func showRefusal(of refusal: StartRefusal.Stamp) {
    DispatchQueue.main.asyncAfter(deadline: .now() + StartRefusal.INTERRUPTION_SLACK) { [weak self] in
      MainActor.assumeIsolated {
        guard let self, let message = self.startRefusal.message(for: refusal) else { return }
        self.problem = message
      }
    }
  }

  var loadedBook: BookRef? { book?.ref }

  // MARK: - The place

  /// The file playing and the seconds into it.
  private func where_() -> (index: Int, positionInTrack: Double)? {
    guard let item = player.currentItem, item.status != .failed, let i = items.firstIndex(of: item) else { return nil }
    if let pending = pendingSeek, i == 0 { return (firstIndex, pending) }
    let t = item.currentTime().seconds
    // Not a number is not the file's start: the last known place stands.
    return t.isFinite ? (firstIndex + i, t) : nil
  }

  /// The place now as a span end (nil when the engine reports nothing that is a number).
  private func spanEnd() -> SpanEnd? {
    guard let b = book else { return nil }
    let w = where_() ?? located(b)
    return b.timeline.spanEnd(index: w.index, positionInTrack: w.positionInTrack)
  }

  /// The place without a player reading. A dropped queue kept the file and its own seconds.
  private func located(_ b: LoadedBook) -> (index: Int, positionInTrack: Double) {
    if !ended, let place = queuePlaces.place { return place }
    return b.timeline.locate(position)
  }

  /// Kept as the book plays. `WatchPause` stamps a stop when the audio was heard.
  private func savePlace() {
    guard let b = book, let end = spanEnd() else { return }
    places.set(b.ref, LocalPlace(end, at: Date(), speed: rate))
  }

  // MARK: - Loading

  /// Load `book` at `plan`'s place and at its own speed, `savedSpeed` (a book already playing is
  /// stopped first, its span closed).
  func load(_ next: LoadedBook, plan: ResumePlan, savedSpeed: Double?) {
    if book != nil { stop() }
    book = next
    problem = nil
    startRefusal.reset()
    rate = PlaybackSpeed.book(saved: savedSpeed, defaultRate: UserDefaults.standard.double(forKey: Self.speedKey))
    player.defaultRate = Float(rate)
    spans.prepareStart(plan.start, unfinish: plan.unfinish)
    // The server's row, not this watch's place: a move a kill cut short here is not its reason.
    if plan.tookRow { spans.loadsFromRow(next.ref) }
    let place = next.timeline.resumePlace(position: plan.position, file: plan.file, filePos: plan.filePos)
    position = next.timeline.bookPosition(index: place.index, positionInTrack: place.positionInTrack)
    rebuild(from: place.index, at: place.positionInTrack)
    refreshTimes(force: true)
  }

  /// Replace the queue with the files from `index` on, `seconds` into the first.
  private func rebuild(from index: Int, at seconds: Double) {
    guard let b = book, b.urls.indices.contains(index) else { return }
    queuePlaces = WatchQueuePlaces()
    queuePlaces.record(file: index, at: seconds)
    playbackAttempt.advance()
    statusObservations = []
    ended = false
    seekAsked = false
    settling = true
    if playback.wantsAudio { playback = .starting(from: nil) }
    player.pause()
    player.removeAllItems()
    items = b.urls[index...].map { url in
      let item = AVPlayerItem(url: url)
      item.audioTimePitchAlgorithm = .timeDomain
      return item
    }
    firstIndex = index
    for item in items { player.insert(item, after: nil) }
    pendingSeek = seconds > 0 ? seconds : nil
    statusObservations = items.map { item in
      item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
        DispatchQueue.main.async { MainActor.assumeIsolated { self?.itemStatus(item) } }
      }
    }
    if playback.wantsAudio { watchStart() }
  }

  /// The first item is ready and at its place: the player starts only now, so the audio begins
  /// there. A pause the system made meanwhile showed nothing, and a start it refuses may change no
  /// status, so the status is read again shortly after: never playing in silence with a span open.
  private func landed() {
    guard settling else { return }
    settling = false
    guard playback.wantsAudio else { return }
    startPlayer()
    recheckStart()
  }

  private func recheckStart() {
    let token = playbackAttempt.generation
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.LANDED_RECHECK) { [weak self] in
      MainActor.assumeIsolated {
        guard let self, self.playbackAttempt.accepts(token) else { return }
        self.controlChanged()
      }
    }
  }

  /// A play that never lands or never advances gets a retry. Each new attempt has its own deadline.
  private func watchStart() {
    let token = playbackAttempt.generation
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.SETTLE_LIMIT) { [weak self] in
      MainActor.assumeIsolated {
        guard let self, self.playbackAttempt.timedOut(token, settling: self.settling || self.starting,
                                                     playing: self.playback.wantsAudio) else { return }
        self.fail(self.settling ? .settling : .audioStart)
      }
    }
  }

  private func itemStatus(_ item: AVPlayerItem) {
    guard let i = items.firstIndex(of: item) else { return }
    switch item.status {
    case .readyToPlay:
      guard i == 0 else { return }
      if let s = pendingSeek {
        guard !seekAsked else { return }
        seekAsked = true
        item.seek(to: CMTime(seconds: s, preferredTimescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero) {
          [weak self, weak item] _ in
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              // This queue's seek only: a rebuild meanwhile has its own `pendingSeek`.
              guard let self, let item, item === self.items.first else { return }
              self.pendingSeek = nil
              self.landed()
            }
          }
        }
      } else {
        landed()
      }
    case .failed:
      // AVQueuePlayer skips a failed file by itself, which would carry the listener past it. One
      // further on waits its turn (the file playing may have hours left: `itemEnded`).
      let current = player.currentItem.flatMap { items.firstIndex(of: $0) } ?? items.count
      if i <= current { fail(PlaybackFailure.ofItemError(item.error), file: firstIndex + i) }
    default: break
    }
  }

  // MARK: - Transport

  /// Play: the session first (the route picker may show), the speaker asked about once.
  func play(resumingOn output: String? = nil) {
    if let output, !canResume(on: output) { return }
    guard let b = book, !playing, !starting else { return }
    if output == nil {
      interruption.held()
      localMoves.plays += 1
    }
    problem = nil
    startRefusal.reset()
    if ended {
      // Played to the end: start again (an `unfinish`, then a `restart` span).
      spans.prepareStart(.restart, unfinish: true)
      position = 0
      rebuild(from: 0, at: 0)
    } else if player.items().isEmpty {
      // The queue emptied short of the end (a file failed): try again from the place, a plain
      // resume (never a restart, which the server would apply as a move to 0).
      let place = located(b)
      rebuild(from: place.index, at: place.positionInTrack)
    }
    startToken += 1
    let token = startToken
    playback = .activating
    Task {
      let refused = await activateSession()
      // Paused or stopped while the session was asked for: this play is over. So is one the
      // speaker sheet's yes already started (`confirmSpeaker` during a remote play's activation).
      guard token == startToken, playback == .activating else { return }
      playback = .paused
      guard refused == nil else {
        if output == nil { problem = refused }
        return
      }
      if let output, !canResume(on: output) {
        declineSpeaker()
        return
      }
      if onBuiltInSpeaker() && !UserDefaults.standard.bool(forKey: Self.speakerKey) {
        speakerPrompt = true
        return
      }
      startPlaying(resumingOn: output)
    }
  }

  /// The listener said yes to the watch's speaker (once, kept).
  func confirmSpeaker() {
    guard speakerPrompt else { return }
    UserDefaults.standard.set(true, forKey: Self.speakerKey)
    speakerPrompt = false
    startPlaying()
  }

  func declineSpeaker() {
    guard !playback.wantsAudio else { return }
    speakerPrompt = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func startPlaying(resumingOn output: String? = nil) {
    // No queue: a file failed while the session was asked for, and `problem` says so.
    guard book != nil, !playback.wantsAudio, !items.isEmpty else { return }
    lastExternalOutput = externalOutput
    resumeOutput = output
    playbackAttempt.advance()
    playback = .starting(from: nil)
    watchStart()
    if !settling {
      startPlayer()
      recheckStart()
    }
  }

  private func startPlayer() {
    if let output = resumeOutput, !canResume(on: output) {
      hold(.system)
      declineSpeaker()
      return
    }
    playback = .starting(from: spanEnd())
    player.defaultRate = Float(rate)
    player.play()
    player.rate = Float(rate)
  }

  /// A `play` still asking for the session goes no further.
  private func cancelStart() {
    startToken += 1
    if playback == .activating { playback = .paused }
    speakerPrompt = false
  }

  /// The listener's pause (also what stops a play still starting).
  func pause() { hold(.requested) }

  /// A pause nothing resumes by itself: the listener's, or headphones gone (`routeChanged`).
  private func hold(_ reason: WatchPause) {
    cancelStart()
    interruption.held()
    pause(reason)
  }

  private func pause(_ reason: WatchPause) {
    playbackAttempt.advance()
    resumeOutput = nil
    guard playback.wantsAudio else { return }
    let wasPlaying = playing
    playback = .paused
    player.pause()
    guard let b = book, wasPlaying || spans.span != nil else { return }
    pausedAt = reason.record(b.ref, end: spanEnd(), speed: rate, spans: spans, places: places,
                             lastAdvance: queuePlaces.lastAdvance)
    sleep?.paused(at: Date())
    refreshTimes(force: true)
  }

  func toggle() { playing || starting ? pause() : play() }

  /// Stop and unload (removing the playing book, signing out, another book loading). A book not
  /// playing keeps the place it has: a place it was never heard at (a restart declined) or a
  /// newer time on an old one would read as more than it is.
  func stop() {
    pause()
    pausedAt = nil
    speakerPrompt = false
    spans.close(at: nil)
    statusObservations = []
    player.removeAllItems()
    items = []
    queuePlaces = WatchQueuePlaces()
    pendingSeek = nil
    settling = false
    ended = false
    book = nil
    times = nil
    sleep = nil
    startRefusal.reset()
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  /// Move to `target` (whole-book seconds). `reason` nil: a jump, or moved back when behind.
  /// `file`, `filePos`: the file the place is in and the seconds into it, when the caller names one.
  func seek(to target: Double, reason: ListeningStart? = nil, file: String? = nil, filePos: Double? = nil,
            acknowledge: () -> Void = {}) {
    // No move: an offer's answer is still acknowledged (Wear's `seek`).
    guard let b = book else { return acknowledge() }
    let to = Skips.target(position: target, by: 0, total: b.timeline.total)
    // Among files sharing the place's start (lengths unknown) a skip or scrub stays in the
    // playing one; a chapter names its own.
    let place = b.timeline.resumePlace(position: to, file: file, filePos: filePos,
                                       prefer: (where_() ?? located(b)).index)
    let target = b.timeline.spanEnd(index: place.index, positionInTrack: place.positionInTrack)
    // Previous at the book's start: nothing moves, so no span and no newer time on the place.
    let from = spanEnd()
    // The engine's place alone is not enough: a seek still in flight reads as where it left.
    if reason == nil, Spans.movesNowhere(from: from, to: target), abs(position - to) < ChapterNav.AT_START {
      return acknowledge()
    }
    localMoves.moves += 1
    // Read once: a rebuild below turns a playing book into a starting one until its audio advances.
    let wasPlaying = playing
    let keepPlace = { if let target { self.places.set(b.ref, LocalPlace(target, at: Date(), speed: self.rate)) } }
    // Moved back into a book that played to its end: it is finished on the server and a listen
    // never unfinishes, so the next play sends the `unfinish` (its reason stays the move's).
    if ended { spans.prepareStart(spans.nextStart, unfinish: true) }
    // Paused, the place is kept before the move's own event, as Wear's `SpanRecorder.move` keeps
    // it: a kill between the two never leaves the watch resuming behind a move the server has.
    // Playing, it is kept once the move's span has replaced the closed one in its file.
    // Behind in play order is a move back (`Timeline.placeBehind`): whole-book seconds say nothing
    // across a file of unknown length.
    spans.move(b.playing, to: target, from: from, reason: reason, playing: wasPlaying, speed: rate,
               behind: b.timeline.placeBehind) {
      acknowledge()
      if !wasPlaying { keepPlace() }
    }
    ended = false
    if wasPlaying, let w = where_(), w.index == place.index, pendingSeek == nil, player.currentItem?.status == .readyToPlay {
      player.seek(to: CMTime(seconds: place.positionInTrack, preferredTimescale: 1000), toleranceBefore: .zero,
                  toleranceAfter: .zero)
    } else {
      // The player starts when it lands.
      rebuild(from: place.index, at: place.positionInTrack)
    }
    position = to
    // A chapter timer's stop crossed while paused has nothing left to stop: the next play must
    // not end at once on it (the phone's `fire`). Playing, it fires once the audio plays on,
    // whichever file the move landed in.
    if !wasPlaying, let s = sleep, s.due(position: to) { sleep = nil }
    if wasPlaying { keepPlace() }
    lastKeep = Date()
    lastCut = Date()
    queuePlaces.record(file: place.index, at: place.positionInTrack, advancedAt: Date())
    refreshTimes(force: true)
  }

  /// A skip goes in play order (`Timeline.skipPlace`): never over a file of unknown length.
  func skip(_ delta: Double) {
    guard let b = book else { return }
    let at = where_() ?? located(b)
    let to = b.timeline.skipPlace(index: at.index, positionInTrack: at.positionInTrack, by: delta)
    guard let end = b.timeline.spanEnd(index: to.index, positionInTrack: to.positionInTrack) else { return }
    seek(to: end.pos, file: end.file, filePos: end.filePos)
  }

  func previousChapter() {
    guard let to = chapterStep(-1) else { return skip(-Skips.BACK) }
    seek(to: to.position, file: to.file, filePos: to.filePos)
  }

  func nextChapter() {
    guard let to = chapterStep(1) else { return }
    seek(to: to.position, file: to.file, filePos: to.filePos)
  }

  private func chapterStep(_ dir: Int) -> ChapterStop? {
    guard let b = book else { return nil }
    return ChapterNav.step(b.timeline, dir, position: position, at: where_() ?? located(b))
  }

  func setRate(_ r: Double) {
    let next = PlaybackSpeed.clamp(r)
    guard next != rate else { return }
    if let b = book { spans.cut(b.playing, at: spanEnd(), playing: playing, speed: next) }
    rate = next
    UserDefaults.standard.set(next, forKey: Self.speedKey)
    player.defaultRate = Float(next)
    if playback.wantsAudio && !settling { player.rate = Float(next) }
    // The book's own from now on. Playing, the place the span was cut at is kept with it, as at any
    // cut: once the cut is sent its record retires, and nothing else says where it ended until the
    // next keep (a kill then resumed up to 5 s behind, fe#460). Paused, the place did not move, so
    // its time stays.
    if playing {
      savePlace()
    } else if let b = book, var kept = places.place(b.ref) {
      kept.speed = next
      places.set(b.ref, kept)
    }
    refreshTimes(force: true)
  }

  func setSleep(_ mode: SleepMode?) {
    guard let mode, let b = book else {
      sleep = nil
      return
    }
    // In the playing file: in a book whose files share a start, its chapter ends are the ones a
    // stop can be told at (the phone's `chapterTimerTarget`, fe#662). The place and its file come
    // from one reading, the one the last tick or move kept (`located`): just past a file of
    // unknown length a fresh file with the tick's seconds would be two files' place, and a seek
    // still in flight reads the player where it left.
    let w = located(b)
    sleep = SleepTimer.arm(mode, position: b.timeline.bookPosition(index: w.index, positionInTrack: w.positionInTrack),
                           rate: rate, timeline: b.timeline, playing: w.index)
    if !playing { sleep?.paused(at: Date()) }
  }

  /// Going to the background while playing: the span is cut (Sync v2's trigger), and the place
  /// kept. Paused, the place was kept when it stopped.
  func cutForBackground() {
    guard playing, let b = book else { return }
    spans.cut(b.playing, at: spanEnd(), playing: true, speed: rate)
    savePlace()
  }

  /// An offer answered with Stay: sent at once, playing or paused, as a `stay` span (`stay`: the
  /// server has `listening_stay`) or a `jump` (`SpanRecorder.standBy`).
  func stay(stay: Bool) {
    guard let b = book else { return }
    spans.standBy(b.playing, at: spanEnd(), playing: playing, speed: rate, stay: stay)
  }

  // MARK: - Ticks

  private func audioBegan(_ b: LoadedBook, from origin: SpanEnd, now: Date) {
    playback = .playing
    resumeOutput = nil
    lastKeep = now
    lastCut = now
    sleep = sleep?.resumed(at: now)
    spans.open(b.playing, at: origin, speed: rate)
    if let pausedAt, Spans.due(since: pausedAt, now: now, every: Self.PICKED_UP_AFTER) { onPickedUp?() }
    pausedAt = nil
  }

  private func tick() {
    guard let b = book else { return }
    let now = Date()
    var wall = now.timeIntervalSince(lastTick)
    lastTick = now
    var began = false
    if let w = where_(), let current = b.timeline.spanEnd(index: w.index, positionInTrack: w.positionInTrack) {
      if !settling, let origin = playback.heard(from: current, running: player.timeControlStatus == .playing) {
        audioBegan(b, from: origin, now: now)
        began = true
        wall = 0
      }
      let moving = playing && player.timeControlStatus == .playing && position != current.pos
      queuePlaces.record(file: w.index, at: w.positionInTrack, advancedAt: began || moving ? now : nil)
      position = current.pos
    }
    refreshTimes(force: began)
    guard playing else { return }
    if var s = sleep {
      s.played(wall)
      sleep = s
      if s.due(position: position) {
        sleep = nil
        pause()
        return
      }
    }
    // Play gone on past a file of unknown length into a file behind it in whole-book seconds: the
    // span ends in the earlier file and the next opens as a `jump` (`SpanRecorder.playsOn`), kept
    // and cut from here. Not past a file AVQueuePlayer skipped as failed before its failure
    // arrived (`itemStatus`, `itemEnded`): nobody heard it, and a `jump` would carry the place past
    // it; the failure ends the span instead.
    let skippedFailed = player.currentItem.flatMap { items.firstIndex(of: $0) }
      .map { i in items[..<i].contains { $0.status == .failed } } ?? false
    if !skippedFailed, spans.playsOn(b.playing, at: spanEnd()) {
      lastKeep = now
      lastCut = now
      savePlace()
      return
    }
    var moved = false
    if Spans.due(since: lastKeep, now: now, every: Spans.OPEN_SPAN_KEEP) {
      lastKeep = now
      spans.keep(at: spanEnd())
      moved = true
    }
    if Spans.due(since: lastCut, now: now, every: Spans.CUT_INTERVAL) {
      lastCut = now
      spans.tick(b.playing, at: spanEnd(), playing: true, reachable: reachable(), speed: rate)
      moved = true
    }
    if moved { savePlace() }
  }

  private func itemEnded(_ note: Notification) {
    guard let item = note.object as? AVPlayerItem, let i = items.firstIndex(of: item), let b = book else { return }
    guard firstIndex + i == b.timeline.files.count - 1 else {
      // The next file failed before its turn: the player would skip it (`itemStatus`).
      if items.indices.contains(i + 1), items[i + 1].status == .failed {
        fail(PlaybackFailure.ofItemError(items[i + 1].error), file: firstIndex + i + 1)
      }
      return
    }
    // The book's end: its last span closed, then one `finish`.
    let last = b.timeline.files.count - 1
    let lastDuration = b.timeline.files[last].duration
    let end = b.timeline.spanEnd(index: last, positionInTrack: lastDuration > 0 ? lastDuration : item.currentTime().seconds)
    // The last fraction of a file can finish before the first periodic tick.
    if let end, let origin = playback.heard(from: end, running: true) {
      audioBegan(b, from: origin, now: Date())
    }
    interruption.held()
    cancelStart()
    playback = .paused
    ended = true
    spans.finish(b.playing, at: end)
    position = b.timeline.total
    places.set(b.ref, LocalPlace(position: b.timeline.total, file: nil, filePos: nil, at: Date(), speed: rate))
    sleep = nil
    refreshTimes(force: true)
  }

  private func itemFailed(_ note: Notification) {
    guard let item = note.object as? AVPlayerItem, let i = items.firstIndex(of: item) else { return }
    let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error ?? item.error
    fail(PlaybackFailure.ofItemError(error), file: firstIndex + i)
  }

  /// Retry the failed file at its own last tick, even if the player has already skipped it.
  /// For a timeout or a reset, retry the current item or the last one observed.
  private func fail(_ failure: PlaybackFailure, file: Int? = nil) {
    if let b = book, !items.isEmpty, !ended {
      let current = player.currentItem.flatMap { items.firstIndex(of: $0) }.map { firstIndex + $0 }
      queuePlaces.dropped(failedFile: file, currentFile: current)
      if let place = queuePlaces.place {
        position = b.timeline.bookPosition(index: place.index, positionInTrack: place.positionInTrack)
      }
    }
    cancelStart()
    startRefusal.reset()
    statusObservations = []
    player.removeAllItems()
    items = []
    pendingSeek = nil
    settling = false
    pause(.system)
    problem = failure.message
  }

  private func interrupted(_ note: Notification) {
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: raw)
    else { return }
    let resume = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt)
      .map { AVAudioSession.InterruptionOptions(rawValue: $0).contains(.shouldResume) } ?? false
    switch type {
    case .began:
      // Either order: the system may have paused the player just before this arrives.
      let now = StartRefusal.Stamp.now
      startRefusal.explained(at: now)
      // Headphones gone, said as an interruption (`routeDisconnected`, watchOS 10): a pause nothing
      // resumes, as `routeChanged` makes it, or the end would play the book when they come back.
      // As there, a play still asking for the session goes on: its activation reads what is left.
      let reason = (note.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt)
        .flatMap(AVAudioSession.InterruptionReason.init(rawValue:))
      if reason == .routeDisconnected {
        if playback.wantsAudio { hold(.system) } else { interruption.held() }
        return
      }
      interruption.began(playing: playback.wantsAudio, at: now)
      // Not a play still activating: cancelled here it would leave the session active with no
      // message, and its end would not play it (it never wanted audio yet).
      if playback != .activating { cancelStart() }
      pause(.system)
    case .ended:
      if interruption.ended(shouldResume: resume), let output = lastExternalOutput { play(resumingOn: output) }
    @unknown default: break
    }
  }

  /// Headphones gone (`oldDeviceUnavailable`) pause the play, also one whose queue still settles
  /// (`landed` would start it on whatever route is left), and explain a start refused just before.
  private func routeChanged(_ note: Notification) {
    let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
    guard raw.flatMap(AVAudioSession.RouteChangeReason.init(rawValue:)) == .oldDeviceUnavailable else {
      // An automatic resume whose output went (or a call began) stops and lets the session go, as
      // `startPlayer` does.
      if let output = resumeOutput, !canResume(on: output) {
        hold(.system)
        declineSpeaker()
      }
      // Also while starting: the output it lands on is the one an interruption's end must find.
      if playback.wantsAudio { lastExternalOutput = externalOutput }
      return
    }
    startRefusal.explained(at: .now)
    // The player may have stopped for it already (`controlChanged`): then an interruption beginning
    // within the slack of that pause must not take it for its own and resume the book. Paused by an
    // interruption under way, its end must not play the book either (fe#320). A play still asking
    // for the session goes on: its activation reads the route that is left.
    if playback.wantsAudio { hold(.system) } else { interruption.held() }
  }

  // MARK: - The session

  /// Nil once the session is active; else why not, in plain words.
  private func activateSession() async -> String? {
    let s = AVAudioSession.sharedInstance()
    do {
      try s.setCategory(.playback, mode: .spokenAudio, policy: .longFormAudio, options: [])
    } catch {
      return PlaybackFailure.audioStart.message
    }
    let ok: Bool = await withCheckedContinuation { c in
      let once = Once()
      s.activate(options: []) { ok, _ in once.run { c.resume(returning: ok) } }
      // The route picker can wait for an answer: give up after a minute.
      DispatchQueue.main.asyncAfter(deadline: .now() + 60) { once.run { c.resume(returning: false) } }
    }
    return ok ? nil : "Choose where to listen (headphones or the watch speaker), then play again."
  }

  /// An empty route during activation, or one containing the watch speaker, needs a manual Play.
  private var externalOutput: String? {
    let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
    guard outputs.count == 1, let port = outputs.first,
          port.portType != .builtInSpeaker, port.portType != .builtInReceiver else { return nil }
    return port.uid
  }

  private func canResume(on output: String) -> Bool {
    InterruptionResume.allowsResume(from: output, on: externalOutput, callActive: calls.calls.contains { !$0.hasEnded })
  }

  private func onBuiltInSpeaker() -> Bool {
    AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .builtInSpeaker }
  }

  // MARK: - Now Playing

  private func refreshTimes(force: Bool) {
    guard let b = book else { return }
    let file = where_().flatMap { b.timeline.files.indices.contains($0.index) ? b.timeline.files[$0.index].path : nil }
    let t = NowPlayingTimes.of(chapters: b.timeline.chapters, position: position, total: b.timeline.total,
                               bookTitle: b.title, file: file, offsets: b.timeline.offsets)
    let chapterChanged = t.chapterIndex != times?.chapterIndex
    if t != times { times = t }
    guard force || chapterChanged else { return }
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: t.title,
      MPMediaItemPropertyAlbumTitle: b.title,
      MPNowPlayingInfoPropertyElapsedPlaybackTime: t.elapsed,
      MPMediaItemPropertyPlaybackDuration: t.duration,
      MPNowPlayingInfoPropertyPlaybackRate: playing ? rate : 0,
      MPNowPlayingInfoPropertyDefaultPlaybackRate: rate,
    ]
    if let a = b.author, !a.isEmpty { info[MPMediaItemPropertyArtist] = a }
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
  }

  private func setUpRemoteCommands() {
    let c = MPRemoteCommandCenter.shared()
    c.playCommand.addTarget { [weak self] _ in self?.command { $0.play() } ?? .commandFailed }
    c.pauseCommand.addTarget { [weak self] _ in self?.command { $0.pause() } ?? .commandFailed }
    c.togglePlayPauseCommand.addTarget { [weak self] _ in self?.command { $0.toggle() } ?? .commandFailed }
    c.skipBackwardCommand.preferredIntervals = [NSNumber(value: Skips.BACK)]
    c.skipBackwardCommand.addTarget { [weak self] _ in self?.command { $0.skip(-Skips.BACK) } ?? .commandFailed }
    c.skipForwardCommand.preferredIntervals = [NSNumber(value: Skips.FORWARD)]
    c.skipForwardCommand.addTarget { [weak self] _ in self?.command { $0.skip(Skips.FORWARD) } ?? .commandFailed }
    c.previousTrackCommand.addTarget { [weak self] _ in self?.command { $0.previousChapter() } ?? .commandFailed }
    c.nextTrackCommand.addTarget { [weak self] _ in self?.command { $0.nextChapter() } ?? .commandFailed }
    c.changePlaybackPositionCommand.addTarget { [weak self] e in
      guard let e = e as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
      return self?.command { engine in
        // The scrubber is the chapter's: its start plus the time asked for.
        let start = engine.book.flatMap { b in engine.times?.chapterIndex.map { b.timeline.chapters[$0].bookOffset } } ?? 0
        engine.seek(to: start + e.positionTime)
      } ?? .commandFailed
    }
  }

  private nonisolated func command(_ run: @escaping @MainActor (WatchAudioEngine) -> Void) -> MPRemoteCommandHandlerStatus {
    MainActor.assumeIsolated {
      guard book != nil else { return .noActionableNowPlayingItem }
      run(self)
      return .success
    }
  }
}

/// Runs its closure once (a continuation resumed by whichever comes first).
private final class Once: @unchecked Sendable {
  private let lock = NSLock()
  private var done = false

  func run(_ f: () -> Void) {
    lock.lock()
    let first = !done
    done = true
    lock.unlock()
    if first { f() }
  }
}
