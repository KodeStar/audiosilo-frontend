import AVFoundation
import MediaPlayer
import UIKit

fileprivate extension Array {
  subscript(safe index: Int) -> Element? {
    indices.contains(index) ? self[index] : nil
  }
}

/// Run `work` on the main thread: now when already there, else async. AVFoundation,
/// MPRemoteCommandCenter and CarPlay live there, and AVFoundation's completion handlers (seeks)
/// don't promise a queue. The module's one copy.
func onMain(_ work: @escaping () -> Void) {
  if Thread.isMainThread { work() } else { DispatchQueue.main.async(execute: work) }
}

// MARK: - Engine

/// Whole-book gapless playback via AVQueuePlayer, plus background audio session,
/// Now Playing metadata and lock-screen remote commands. Positions are per-track;
/// the JS store maps them onto the whole-book timeline.
///
/// Also: chapter-relative Now Playing + chapter next/previous when `load` got 2+ chapter clips
/// (ChapterClips.swift), `onRemoteMove` for every move the JS API did not ask for, the rate
/// command and Voice boost (VoiceBoostTap.swift). The CarPlay side reads this engine through
/// AudioEngine+CarPlay.swift.
///
/// No Smart speed on iOS (withdrawn after a device test): the design raised
/// `player.rate` inside silences and put it back before the next word, and every AVPlayer rate
/// change while playing is an audible dropout on a real iPhone, so it stuttered at every pause.
/// `config.smartSpeed` is ignored (`ConfigRecord` doesn't declare it); `onProgress` carries no
/// `silenceSaved`.
final class AudioEngine: NSObject {
  /// The engine the module created (there is one per module instance). Weak: the module owns
  /// it. CarPlay (AudioEngine+CarPlay.swift) reaches the loaded book through this.
  private(set) static weak var shared: AudioEngine?

  private let player = AVQueuePlayer()
  private(set) var tracks: [TrackRecord] = []
  /// The loaded queue's items, paired with their index in `tracks`. The player holds only the
  /// first `given` of them (less those it left).
  private var queued: [(index: Int, item: AVPlayerItem)] = []
  /// How many of `queued` the player was given, up to the file after the one it plays (`feedQueue`).
  private var given = 0
  /// The last file the player was given.
  private var lastGiven: (index: Int, item: AVPlayerItem)? { queued[safe: given - 1] }
  /// The item the queue stopped at (`stopAtFailedFile`). A damaged file's status can still be
  /// ready, but it is as good as failed until the queue is rebuilt.
  private var brokenItem: AVPlayerItem?
  /// Observes the current item's readiness to give the player the file after it (`feedQueue`).
  private var feedObs: NSKeyValueObservation?
  private(set) var currentIndex = 0
  /// The listener's speed: what `player.rate` is set to whenever we play.
  private(set) var rate: Float = 1.0
  /// Output gain (0...1) last asked for by JS - the sleep timer's fade-out. Held here
  /// (not just on the player) because the queue is torn down and rebuilt on every
  /// load/skip/retry; without re-applying it, a fade-in-progress would jump back to
  /// full volume the moment anything rebuilt the queue.
  private var volume: Float = 1.0
  private var autoRewindMax: Double = 0
  private var jumpForward: Double = 30
  private var jumpBackward: Double = 15
  /// The listener's choice for next / previous track presses (`TrackKeys`).
  private var headphoneKeys = "skip"
  private var pausedAt: Date?
  private var timeObserver: Any?
  private var statusObs: NSKeyValueObservation?
  private var rateObs: NSKeyValueObservation?
  private var itemObs: NSKeyValueObservation?
  private var itemStatusObs: NSKeyValueObservation?
  /// Observes the current item's `.failed` status so a stream that dies (server
  /// gone, network drop, unplayable) is reported as a sustained `loading` rather
  /// than a silent stall or a misleading `paused`. The shared JS store owns the
  /// stall→`error` decision (one 3s grace for every engine, never instant); this
  /// module only reports the raw transport state. Re-attached whenever the current
  /// item changes.
  private var failureObs: NSKeyValueObservation?
  private var artworkURL: String?
  /// Suppresses transient state/track events while the queue is being rebuilt
  /// (removeAllItems briefly sets currentItem to nil).
  private var rebuilding = false
  /// Start position (seconds) to apply once the current item is ready to play.
  /// 0 = none. Seeking a not-yet-ready AVPlayerItem is silently dropped, so the
  /// resume/skip seek is deferred until .readyToPlay (see applyPendingSeek).
  private var pendingSeek: Double = 0
  /// A play() was requested while a pendingSeek was still in flight - start the
  /// instant the seek lands, so audio never briefly begins at 0. Or while the item was not ready:
  /// AVQueuePlayer then drops to paused by itself for some ms, which told as `paused` ended the
  /// JS store's wish to play, and a file that failed after a skip to it showed no error (fe#753).
  /// Over once it plays.
  private var wantsPlay = false
  /// Observes the current item's readiness to run the deferred start seek.
  private var startObs: NSKeyValueObservation?
  /// Whether the book plays on once a call or Siri ends.
  private var interruption = InterruptionResume()
  /// Retained handler tokens for the shared MPRemoteCommandCenter so deinit can remove
  /// them. The center is an app-wide singleton that retains each added block for the
  /// app's lifetime; without removal a recreated engine leaks its predecessor's handlers
  /// (they linger as [weak self] no-ops on the shared center). Paired with their command.
  private var commandTargets: [(command: MPRemoteCommand, target: Any)] = []
  private let emit: (String, [String: Any]) -> Void
  /// The transport reports, which name the loaded book (`send`).
  private static let bookReports: Set<String> = [
    "onState", "onProgress", "onTrackChange", "onRemoteMove", "onRateChange",
  ]

  /// The loaded book's chapter clips (the same ones Android plays as clipped items). Active
  /// with 2+ clips; otherwise every path below keeps the whole-file behaviour.
  private(set) var clips = ChapterClips()
  /// `load`'s 5th argument: which book the queue is (nil from an older JS bundle). CarPlay
  /// matches its items against it (`loadedBook`); cleared by `reset`.
  private(set) var book: BookRecord?
  /// The clip Now Playing currently shows (nil in whole-file mode). Changes post
  /// `.audiosiloPlayerDidChange`.
  private(set) var nowPlayingClip: Int?
  /// Only the latest seek may publish a landing.
  private var seekGeneration = 0
  /// The seek in the loaded item still out (`seek(to:)`), and where it goes: the player can
  /// still read the place before it, and a skip counts on from here (`remoteSeek(by:)`).
  private var seekOut: (target: ClipTarget, remote: Bool)?
  /// That target when the seek is a remote one: it is the engine's place already
  /// (`currentPosition`), told to JS as it was made. The progress timer and a natural file change
  /// wait for its landing. The app's own seek holds back nothing.
  private var remoteSeekTarget: ClipTarget? { seekOut.flatMap { $0.remote ? $0.target : nil } }
  private var queueEndReported = false
  /// The player holds nothing of the loaded queue any more.
  private var queueRanOut: Bool { player.currentItem == nil && !tracks.isEmpty }
  /// Did the current item fail, or, with none left, the last one given (AVQueuePlayer drops an
  /// item that fails)?
  private var itemFailed: Bool {
    guard let item = player.currentItem ?? lastGiven?.item else { return false }
    return item.status == .failed || item === brokenItem
  }
  /// The queue ran out at its end (`TransportReports.runOut`). The player goes on wanting to
  /// play there, waiting for an item that never comes: told to nobody (`playerState`, `isPlaying`).
  private var playedOut: Bool { queueRanOut && runOut == .ended }
  /// What follows once the player holds no item.
  private var runOut: TransportReports.RunOut {
    TransportReports.runOut(failed: itemFailed, reached: currentIndex == lastGiven?.index,
                            left: queued.count - given)
  }
  /// Nothing sounds, or will by itself (`TransportReports.standsStill`).
  private var standsStill: Bool {
    TransportReports.standsStill(player.timeControlStatus, playedOut: playedOut, failed: itemFailed)
  }
  /// JS plays on from the end of the loaded queue itself (a partial download, whose rest its server
  /// holds): a press there is told (`onPlayAtEnd`), as the player has nothing left to play.
  var holdsPlayAtEnd = false
  /// The engine plays again by itself (`handleInterruption`): the next `playing` report says so.
  /// Over at any play or pause.
  private var resumingByItself = false
  /// The file JS was last told the engine is in (`onProgress`, `onTrackChange`,
  /// `onRemoteMove`). The player can have left it while a remote seek is out (`seek(to:)`).
  private var publishedIndex = 0
  /// Items a Voice Boost tap was requested for (see `attachVoiceBoostTaps`). Cleared with the
  /// queue on every rebuild, so an identifier is never compared against a freed item.
  private var tapRequested = Set<ObjectIdentifier>()

  init(send: @escaping (String, [String: Any]) -> Void) {
    // Every onState also tells the CarPlay templates (`.audiosiloPlayerDidChange`, the one
    // engine -> CarPlay notification; the play state is read back from the engine).
    self.emit = { name, body in
      send(name, body)
      if name == "onState" { AudioEngine.postPlayerDidChange() }
    }
    super.init()
    configureSession()
    setupRemoteCommands()
    observePlayer()
    observeNotifications()
    startProgressTimer()
    AudioEngine.shared = self
  }

  /// An event to JS. A transport report (`bookReports`) names the book it is of (`book`, when
  /// `load` named one: JS's `BookReport`, which says why), and the tag of that load (`load`,
  /// when JS gave one), so JS drops a report of a load a later one superseded.
  private func send(_ name: String, _ body: [String: Any]) {
    var body = body
    if Self.bookReports.contains(name), let b = loadedBook {
      body["book"] = b.event
      if let tag = book?.load { body["load"] = tag }
    }
    emit(name, body)
  }

  // MARK: Session

  private func configureSession() {
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .spokenAudio, policy: .longFormAudio)
      try session.setActive(true)
    } catch {
      // best effort - playback still works without long-form policy
    }
  }

  func setConfig(_ c: ConfigRecord) {
    autoRewindMax = c.autoRewindMax
    jumpForward = c.jumpForward
    jumpBackward = c.jumpBackward
    headphoneKeys = c.headphoneKeys
    let cc = MPRemoteCommandCenter.shared()
    cc.skipForwardCommand.preferredIntervals = [NSNumber(value: jumpForward)]
    cc.skipBackwardCommand.preferredIntervals = [NSNumber(value: jumpBackward)]
    // Voice Boost: only flip the flag every tap reads (the tap ramps toward it). Every item
    // already carries its tap (`attachVoiceBoostTaps`), so a toggle never touches `audioMix`.
    VoiceBoost.isEnabled = c.voiceBoost
  }

  // MARK: Queue

  /// An address that is none gives an item that fails: its file is never skipped over in silence.
  private func makeItem(_ t: TrackRecord) -> AVPlayerItem {
    let url = URL(string: t.url) ?? URL(fileURLWithPath: "/")
    let asset: AVURLAsset
    // Only what may go to the track's own origin: a proxy header never over plain http
    // (`AuthScope`, fe#295).
    if let headers = AuthScope.headers(for: url, from: t.headers, scope: url) {
      // "AVURLAssetHTTPHeaderFieldsKey" is the undocumented/unofficial AVFoundation
      // option for injecting request headers (no public symbol exists). It is the
      // mechanism we rely on for the Authorization header on streams; if Apple ever
      // changes it, native stream auth breaks (cover art uses a separate URLRequest).
      asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
    } else {
      asset = AVURLAsset(url: url)
    }
    let item = AVPlayerItem(asset: asset)
    item.audioTimePitchAlgorithm = .timeDomain // pitch-corrected speed for speech
    return item
  }

  /// Give the current item and the two after it their Voice Boost tap, whatever the switch
  /// (bypassed inside while it is off). Why every item, switch on or not: setting `audioMix` on
  /// an item that is PLAYING rebuilds its render chain, an audible ~1 s dropout on a device
  /// (found on an iPhone Air when the switch only attached taps on its first enable). So the
  /// mix is set while an item is still waiting (the asset's tracks load before the item can
  /// play, and the first item's resume seek waits for readiness too), and a toggle afterwards
  /// only flips `VoiceBoost.isEnabled`.
  ///
  /// Why a window and not the whole queue: `loadTracks` on a streamed asset reads the file's
  /// header over HTTP, and a book can be a hundred files. Two ahead means the next item got its
  /// tap a whole file earlier, before AVQueuePlayer prerolls it for the gapless hand-over.
  /// Playback never waits for a tap: an item whose tracks are slow to load plays untapped
  /// meanwhile (`VoiceBoost.attach` is asynchronous).
  private func attachVoiceBoostTaps() {
    guard let cur = player.currentItem,
          let start = queued.firstIndex(where: { $0.item === cur }) else { return }
    for q in queued[start..<min(queued.count, start + 3)] {
      let id = ObjectIdentifier(q.item)
      guard !tapRequested.contains(id) else { continue }
      tapRequested.insert(id)
      VoiceBoost.attach(to: q.item)
    }
  }

  func load(tracks: [TrackRecord], startIndex: Int, position: Double, chapters: [ChapterRecord], book: BookRecord?) {
    let held = loadedBook
    self.tracks = tracks
    self.book = book
    interruption.loaded(sameBook: held != nil && held == loadedBook)
    clips = Self.validClips(chapters, trackCount: tracks.count)
    nowPlayingClip = nil
    rebuildQueue(from: max(0, min(startIndex, tracks.count - 1)), position: position)
    send("onState", ["state": "ready"])
  }

  /// The clips `load` received, or none when any is unusable (a file index outside the
  /// tracks): the same safe fallback to file mode `buildChapterClips` takes in JS.
  private static func validClips(_ chapters: [ChapterRecord], trackCount: Int) -> ChapterClips {
    var out: [ChapterClip] = []
    for c in chapters {
      guard c.fileIndex >= 0, c.fileIndex < trackCount, c.startInFile.isFinite, c.endInFile.isFinite else {
        return ChapterClips()
      }
      out.append(ChapterClip(fileIndex: c.fileIndex, startInFile: max(0, c.startInFile),
                             endInFile: c.endInFile, title: c.title))
    }
    return ChapterClips(out)
  }

  /// Rebuild the player queue starting at `startIndex`. AVQueuePlayer plays on into the next
  /// item gaplessly (`feedQueue` gives it); arbitrary skips rebuild from the target index.
  ///
  /// `remote`: a lock-screen / headset / CarPlay move. JS hears it at once, at the chosen file
  /// and target, before that file and place: a stream that never readies, a download hot-swap
  /// or a kill during the wait keeps the chosen place, not the one before the move. The
  /// deferred seek's landing then tells only the place it landed at (`performPendingSeek`).
  private func rebuildQueue(from startIndex: Int, position: Double, remote: Bool = false) {
    rebuilding = true
    queueEndReported = false
    wantsPlay = false
    seekGeneration += 1
    seekOut = nil
    startObs?.invalidate()
    startObs = nil
    player.pause()
    emptyQueue()
    guard startIndex < tracks.count else { rebuilding = false; pendingSeek = 0; return }
    queued = tracks[startIndex...].enumerated().map { (index: startIndex + $0, item: makeItem($1)) }
    giveNext()
    currentIndex = startIndex
    attachVoiceBoostTaps()
    // Re-assert the intended gain on the rebuilt queue. Today the AVQueuePlayer instance
    // itself is reused (only its items are swapped), so this is belt-and-braces - but if
    // it is ever recreated here, a fade must not silently reset to full volume.
    player.volume = volume
    // Defer the start seek until the item is actually ready. Seeking a freshly
    // created AVPlayerItem before .readyToPlay is silently dropped - especially
    // for streaming assets - which made resume play the book from 0.
    pendingSeek = max(0, position)
    applyPendingSeek()
    reassertRateWhenReady()
    rebuilding = false
    updateNowPlayingInfo()
    publishPlace(remote: remote, fileChanged: true)
    // After the move is told: an item already failed reports `loading` at once.
    observeItemFailure()
    feedQueue()
  }

  /// Take everything out of the player, and forget it.
  private func emptyQueue() {
    feedObs?.invalidate()
    feedObs = nil
    player.removeAllItems()
    queued.removeAll()
    given = 0
    brokenItem = nil
    tapRequested.removeAll()
  }

  private func giveNext() {
    player.insert(queued[given].item, after: nil)
    given += 1
  }

  /// Give the player the file after the one it plays, once that one is ready and none waits behind
  /// it. Never more than the one: AVQueuePlayer drops an item that fails and plays the one behind
  /// it at once, before the failure is told here, so a whole file went by unheard (fe#753). With
  /// nothing behind a file that never played, the player stops there instead (`goOn`). It loads
  /// only the next item ahead anyway, so the hand-over stays gapless.
  private func feedQueue() {
    feedObs?.invalidate()
    feedObs = nil
    guard given < queued.count, !itemFailed, let item = player.currentItem, item === lastGiven?.item
    else { return }
    if item.status == .readyToPlay {
      giveNext()
      return
    }
    // The initial notification also catches readiness reached while installing the observer.
    feedObs = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
      guard item.status == .readyToPlay else { return }
      DispatchQueue.main.async { self?.feedQueue() }
    }
  }

  /// The player holds no item: give it the file that follows, if there is one to play. A file that
  /// failed while the one before it still played was told to nobody, and is loaded once more now
  /// that it is reached. False where the queue stands: its end, or a file that failed as it was
  /// played (a dead stream, `playerState`).
  private func goOn() -> Bool {
    switch runOut {
    case .again:
      given -= 1
      tapRequested.remove(ObjectIdentifier(queued[given].item))
      queued[given].item = makeItem(tracks[queued[given].index])
    case .next: break
    case .failed, .ended: return false
    }
    giveNext()
    return true
  }

  /// The file the engine is in failed or stops part-way for good (`item`): take back the one behind
  /// it, which AVQueuePlayer goes on with some 60 ms later (or did already), and report `loading`.
  /// Not for any other item: a preload (`goOn` tries it again), or one of a queue a load replaced
  /// meanwhile, as that load names its own book in `send`, and this failure is not of it.
  private func stopAtFailedFile(_ item: AVPlayerItem) {
    guard !rebuilding, let at = queued.firstIndex(where: { $0.item === item }), at < given,
          item === player.currentItem || queued[at].index == currentIndex else { return }
    brokenItem = item
    let behind = queued[(at + 1)..<given]
    given = at + 1
    behind.forEach { player.remove($0.item) }
    updateNowPlayingInfo()
    send("onState", ["state": "loading"])
  }

  /// Apply the queued start position once the current item can honor it. If it's
  /// already ready, seek now; otherwise wait for .readyToPlay (mirrors
  /// reassertRateWhenReady, which exists for the same not-ready-yet reason).
  private func applyPendingSeek() {
    guard pendingSeek > 0, let item = player.currentItem else { pendingSeek = 0; return }
    // The initial notification also catches readiness reached while installing the observer.
    startObs?.invalidate()
    startObs = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
      guard let self = self, item.status == .readyToPlay else { return }
      DispatchQueue.main.async { self.performPendingSeek(on: item) }
    }
  }

  private func performPendingSeek(on item: AVPlayerItem) {
    // A deferred readiness callback hops to main async, so a newer load() can swap the
    // current item before it runs. Ignore a stale item: proceeding would invalidate the
    // NEW load's startObs and consume its pendingSeek, then seek the old item - leaving
    // the new book stuck at 0 (its deferred resume seek never fires).
    guard item === player.currentItem, let observer = startObs else { return }
    observer.invalidate()
    startObs = nil
    guard pendingSeek > 0 else { return }
    let target = pendingSeek
    let generation = seekGeneration
    item.seek(to: CMTime(seconds: target, preferredTimescale: 1000)) { [weak self] _ in
      onMain {
        guard let self, self.seekGeneration == generation else { return }
        self.pendingSeek = 0
        // Off the queue's end: no start is waiting any more (`skip` reads `wantsToPlay`).
        guard self.synchronizeCurrentIndex() else { self.wantsPlay = false; return }
        // The place only (`rebuildQueue` told the rest), and the file when the seek ran on.
        self.publishPlace(remote: false, fileChanged: self.player.currentItem !== item)
        if self.wantsPlay {
          self.wantsPlay = false
          self.player.rate = self.rate
        }
        self.updateNowPlayingInfo()
      }
    }
  }

  /// AVPlayer can silently drop a `rate` set on a not-yet-ready item back to 1.0 once
  /// that item becomes ready - which made the chosen speed revert to 1x when a
  /// mid-playback download swap replaced the streaming item with the local file (the
  /// JS state still showed the old speed because the engine never reads `player.rate` back).
  /// Watch the freshly-current item and re-assert the intended rate once it's ready.
  private func reassertRateWhenReady() {
    itemStatusObs?.invalidate()
    itemStatusObs = nil
    guard let item = player.currentItem, item.status != .readyToPlay else { return }
    itemStatusObs = item.observe(\.status, options: [.new]) { [weak self] item, _ in
      guard let self = self, item.status == .readyToPlay else { return }
      DispatchQueue.main.async {
        if self.player.rate != 0, self.player.rate != self.rate {
          self.player.rate = self.rate
        }
      }
    }
  }

  /// Watch the current item for a fatal `.failed` status, stop there and report it as a sustained
  /// `loading` to JS (`stopAtFailedFile`). A failed item parks the player at `.paused`,
  /// which would look like a user pause; reporting `loading` instead lets the shared JS stall
  /// watchdog promote it to `error` after the same grace as a mid-stream stall - uniform, and
  /// never instant (an instant error caused a rapid-retry race). Re-attach on every
  /// current-item change (skip/advance/rebuild).
  private func observeItemFailure() {
    failureObs?.invalidate()
    failureObs = nil
    guard let item = player.currentItem else { return }
    if item.status == .failed {
      stopAtFailedFile(item)
      return
    }
    failureObs = item.observe(\.status, options: [.new]) { [weak self] item, _ in
      guard item.status == .failed else { return }
      DispatchQueue.main.async { self?.stopAtFailedFile(item) }
    }
  }

  /// `failedToPlayToEndTime`: the file stopped part-way (damaged, or its stream is gone) -
  /// fires instead of flipping `.status` to `.failed`. Posted on the main thread as a rule, and
  /// handled there and then: the next file starts a moment later. A file played from near its damage
  /// fails as it starts, before the `playing` of that start was told (its hop to main): that one
  /// goes first, as JS in `error` follows a play from outside the app by it alone.
  @objc private func itemFailedToEnd(_ n: Notification) {
    guard let item = n.object as? AVPlayerItem else { return }
    onMain { [weak self] in
      guard let self else { return }
      if item === self.player.currentItem { self.reportState() }
      self.stopAtFailedFile(item)
    }
  }

  /// `playbackStalled` (buffer underrun). Report a sustained `loading` so the shared JS stall
  /// watchdog surfaces `error` after its grace - every failure path converges on the same
  /// consistent, non-instant feedback. The observer is registered with object:nil (it fires for
  /// ANY item), so filter to the current item - a stale/queued item tearing down must not be
  /// attributed to the live stream and trip a spurious error. Capture n.object now, compare on
  /// main.
  @objc private func reportLoadingIfCurrent(_ n: Notification) {
    let item = n.object as? AVPlayerItem
    DispatchQueue.main.async {
      guard !self.rebuilding, item === self.player.currentItem else { return }
      self.send("onState", ["state": "loading"])
    }
  }

  // MARK: Transport

  /// Flip playback from the *real* transport state. All remote play/pause/toggle
  /// commands route here (see setupRemoteCommands) so a single earbud press always
  /// toggles, even when iOS's idea of our state is stale. A start still waiting
  /// (`wantsPlay`) counts as "playing" so the press pauses it.
  private func togglePlayback() {
    if holdsPlayAtEnd, queueRanOut {
      send("onPlayAtEnd", [:])
      return
    }
    if isPlaying {
      pause()
    } else {
      play()
    }
  }

  func play() {
    resumingByItself = false
    // Reclaim the audio session so we're the active Now Playing app when (re)starting
    // - another app may have taken it since we last played.
    try? AVAudioSession.sharedInstance().setActive(true)
    // An item that failed never plays again: its file is loaded afresh, where it stopped.
    if itemFailed {
      rebuildQueue(from: currentIndex, position: currentPosition())
    } else if let p = pausedAt, let item = player.currentItem,
       let rewind = TransportReports.resumeRewind(max: autoRewindMax, pausedFor: Date().timeIntervalSince(p),
                                                  seekOut: seekOut != nil || pendingSeek > 0) {
      // Auto-rewind is the engine's own move, never a remote one: no onRemoteMove.
      let target = max(0, item.currentTime().seconds - rewind)
      item.seek(to: CMTime(seconds: target, preferredTimescale: 1000))
    }
    pausedAt = nil
    wantsPlay = pendingSeek > 0 || player.currentItem?.status == .unknown
    // A resume/skip seek hasn't landed yet - start the moment it does, so playback
    // begins at the saved position instead of at 0.
    if pendingSeek > 0 {
      // We want to play but are waiting for the item to become ready (resume/retry):
      // report 'loading' so the UI shows a spinner instead of an idle play button. The
      // shared JS stall watchdog surfaces `error` if it never becomes ready (dead stream).
      send("onState", ["state": "loading"])
      updateNowPlayingInfo()
      return
    }
    player.rate = rate
    updateNowPlayingInfo()
  }

  func pause() {
    interruption.paused()
    stopSound()
  }

  /// `pause` without its word on the interruption under way (`InterruptionResume`).
  private func stopSound() {
    resumingByItself = false
    let cancelledStart = wantsPlay && player.timeControlStatus == .paused
    wantsPlay = false
    player.pause()
    pausedAt = Date()
    // No KVO comes for it (the player was paused already): told here, as that observer does.
    if cancelledStart {
      syncPlaybackState()
      send("onState", ["state": "paused"])
    }
    updateNowPlayingInfo()
  }

  /// Seek within file `fileIndex` (JS's: the file its scrubber showed; a rebuild when the
  /// player is in another), else the current file. `remote` = the lock screen, a headset or CarPlay asked
  /// (never the JS API): `onRemoteMove` goes out at once with the place asked for, as for one that
  /// rebuilds (`rebuildQueue`), so a kill while a slow link still seeks keeps it (fe#724). The
  /// landing then tells only the place, unless it is not the one told (`TransportReports.landed`):
  /// a second `onRemoteMove` puts JS where the engine is. `landed`: run then too, superseded or
  /// not (the JS `seekTo` resolves on it, fe#351, so no tick from before the seek reaches JS
  /// after it).
  func seek(to seconds: Double, fileIndex: Int? = nil, remote: Bool = false, landed: (() -> Void)? = nil) {
    guard let item = player.currentItem else {
      // A move from outside the app names no file. Where the queue stopped at a file that failed,
      // its item gone, it is a move in that file, loaded afresh; at the queue's end it is none.
      if let file = fileIndex ?? (itemFailed ? currentIndex : nil) {
        let target = remote ? TransportReports.remoteSkipTarget(seconds, length: currentDuration()) : seconds
        skip(to: file, position: target, remote: remote)
      }
      landed?()
      return
    }
    // The displayed file can lag the player's (a file change waits for a remote seek). An older
    // caller that supplied no index meant the last published file.
    let playing = playingIndex
    let targetFile = fileIndex ?? publishedIndex
    if !remote, targetFile != playing {
      skip(to: targetFile, position: seconds)
      landed?()
      return
    }
    // A remote seek lands inside the file, last or not (`remoteSkipTarget`).
    let target = remote
      ? TransportReports.remoteSkipTarget(seconds, length: duration(of: item, index: playing))
      : seconds
    // AVPlayer can drop a seek on an unready item, or a pending start seek can overwrite it, and
    // one that failed takes none. Rebuild at the new target so readiness and completion belong to
    // this move.
    if pendingSeek > 0 || item.status == .unknown || itemFailed {
      skip(to: playing, position: target, remote: remote)
      landed?()
      return
    }
    seekGeneration += 1
    let generation = seekGeneration
    let told = ClipTarget(fileIndex: playing, position: target)
    seekOut = (target: told, remote: remote)
    if remote, synchronizeCurrentIndex() {
      publishPlace(remote: true, fileChanged: currentIndex != publishedIndex)
      updateNowPlayingInfo()
    }
    // Unclamped: a seek past the last file's end ends the book.
    player.seek(to: CMTime(seconds: max(0, seconds), preferredTimescale: 1000)) { [weak self] _ in
      onMain {
        defer { landed?() }
        guard let self, self.seekGeneration == generation else { return }
        // A seek past the file end may already be in the next item, before its KVO
        // callback runs. Read that item's index and time together.
        guard self.synchronizeCurrentIndex() else {
          self.reportQueueEnd()
          return
        }
        // A remote seek on an item that failed meanwhile lands nowhere: the place told stands (a
        // Retry loads there), as for a rebuild whose stream never readies.
        if remote, self.itemFailed { return }
        self.seekOut = nil
        let at = ClipTarget(fileIndex: self.currentIndex, position: self.currentPosition())
        self.publishPlace(remote: remote && !TransportReports.landed(at, told: told),
                          fileChanged: self.currentIndex != self.publishedIndex)
        self.updateNowPlayingInfo()
      }
    }
  }

  /// The skip forward / back commands: always a remote move, one even into another file
  /// (`TransportReports.skipPlace`). A file's length is the item's own reading, else the load's.
  /// Nothing at the queue's end; from a file that failed it moves on as from any other.
  private func remoteSeek(by delta: Double) {
    guard player.currentItem != nil || itemFailed else { return }
    let playing = playingIndex
    // The app's own seek still out counts too: a skip never brings back the place before it.
    let out = seekOut?.target
    let position = out?.fileIndex == playing ? out?.position : nil
    let to = TransportReports.skipPlace(
      index: playing, position: position ?? currentPosition(), by: delta, count: tracks.count,
      length: { i in self.duration(of: self.queuedItem(i), index: i) })
    if to.fileIndex == playing {
      seek(to: to.position, remote: true)
    } else {
      skip(to: to.fileIndex, position: to.position, remote: true)
    }
  }

  /// Jump to a file at a position. `remote`: see `rebuildQueue`.
  func skip(to index: Int, position: Double, remote: Bool = false) {
    guard index >= 0, index < tracks.count else { return }
    // The player's own wish: a move back from the queue's end plays on, as on Android.
    let wasPlaying = wantsToPlay
    let hadEnded = queueEndReported
    rebuildQueue(from: index, position: position, remote: remote)
    // Route through play() so a non-zero target waits for the deferred seek before
    // starting, instead of beginning at 0 on the freshly-rebuilt (not-ready) item.
    if wasPlaying {
      play()
    } else if hadEnded {
      // JS holds the queue for ended until it is told another state, and a player that was
      // paused there may have none to tell.
      send("onState", ["state": "paused"])
    }
  }

  /// The next file, as a remote move (the lock screen's next without chapters).
  private func remoteSkipToNext() {
    if currentIndex + 1 < tracks.count { skip(to: currentIndex + 1, position: 0, remote: true) }
  }

  /// The previous file (the first file: its start), as a remote move.
  private func remoteSkipToPrevious() {
    if currentIndex - 1 >= 0 {
      skip(to: currentIndex - 1, position: 0, remote: true)
    } else {
      seek(to: 0, remote: true)
    }
  }

  func setRate(_ r: Double) {
    rate = Float(r)
    if player.rate != 0 { player.rate = rate }
    updateNowPlayingInfo()
  }

  /// Set the player's own output gain (0...1). This is AVPlayer.volume - our audio,
  /// independent of the device/ringer volume - so a fade to 0 silences the book without
  /// touching the user's system volume. Sticky by design (see `volume`): whoever faded
  /// down is responsible for restoring it.
  func setVolume(_ v: Double) {
    volume = Float(max(0, min(1, v)))
    player.volume = volume
  }

  func reset() {
    seekGeneration += 1
    itemStatusObs?.invalidate()
    itemStatusObs = nil
    failureObs?.invalidate()
    failureObs = nil
    startObs?.invalidate()
    startObs = nil
    pendingSeek = 0
    wantsPlay = false
    resumingByItself = false
    interruption.paused()
    seekOut = nil
    player.pause()
    emptyQueue()
    tracks = []
    book = nil
    clips = ChapterClips()
    nowPlayingClip = nil
    currentIndex = 0
    publishedIndex = 0
    pausedAt = nil
    artworkURL = nil
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    syncPlaybackState()
    send("onState", ["state": "idle"])
  }

  private func currentDuration() -> Double {
    duration(of: heardItem, index: currentIndex)
  }

  /// The player's item, or, with none left, the last one heard: it keeps its time and its length.
  private var heardItem: AVPlayerItem? {
    player.currentItem ?? queuedItem(currentIndex)
  }

  /// File `index`'s item, one already played too.
  private func queuedItem(_ index: Int) -> AVPlayerItem? {
    queued.first(where: { $0.index == index })?.item
  }

  /// The item's measured duration, else the track's from the load.
  private func duration(of item: AVPlayerItem?, index: Int) -> Double {
    if let d = item?.duration.seconds, d.isFinite, d > 0 { return d }
    return tracks[safe: index]?.duration ?? 0
  }

  /// Where the current file is, or is about to be: the target of a seek still out, the deferred
  /// start seek (the fresh item reads 0 until it lands) or a remote one. With no item left it is the
  /// last file's end (`TransportReports.place`), not the empty player's 0.
  func currentPosition() -> Double {
    if pendingSeek > 0 { return pendingSeek }
    if let target = remoteSeekTarget, target.fileIndex == playingIndex { return target.position }
    return TransportReports.place(heardItem?.currentTime().seconds ?? 0, length: currentDuration(),
                                  playedOut: playedOut)
  }

  /// Whether the engine is playing or about to (a start waiting for its deferred seek or its item).
  var isPlaying: Bool { wantsToPlay && !standsStill }

  /// Whether the player is to play, at the end of its queue too: nothing there turns it off. Its
  /// `rate` says so at once; `timeControlStatus` can lag it (`TransportReports.playerState`), and a
  /// skip that read that one started a book just paused, or left a playing one paused.
  private var wantsToPlay: Bool { player.rate != 0 || wantsPlay }

  /// `onProgress` with the file it is in (`trackIndex`), as Android's tells it: JS reads the
  /// place and the length as that file's whatever order the events reach it in.
  private func sendProgress() {
    publishedIndex = currentIndex
    send("onProgress", ["position": currentPosition(), "duration": currentDuration(),
                        "trackIndex": currentIndex])
  }

  /// Where the engine is (or, for a rebuild, is about to be), in the order JS reads it: the
  /// remote move first (its cause), then the file change, then the place.
  private func publishPlace(remote: Bool, fileChanged: Bool) {
    if remote { reportRemoteMove() }
    if fileChanged { sendTrackChange() }
    sendProgress()
  }

  /// The file the player is in. `currentIndex` can still name the one before it (its KVO hop).
  private var playingIndex: Int {
    guard let item = player.currentItem else { return currentIndex }
    return queued.first(where: { $0.item === item })?.index ?? currentIndex
  }

  /// Read the file from the queue that owns the player's current time, giving the player the next
  /// one if it has none left. False where the queue stands (`goOn`).
  private func synchronizeCurrentIndex() -> Bool {
    guard player.currentItem != nil || goOn(),
          let item = player.currentItem, let match = queued.first(where: { $0.item === item })
    else { return false }
    currentIndex = match.index
    return true
  }

  private func sendTrackChange() {
    publishedIndex = currentIndex
    send("onTrackChange", ["index": currentIndex, "duration": currentDuration()])
  }

  private func reportRemoteMove() {
    publishedIndex = currentIndex
    send("onRemoteMove", ["trackIndex": currentIndex, "position": currentPosition(),
                          "duration": currentDuration()])
  }

  /// CarPlay's bookmark button: `onRemoteBookmark` with the file and position right now (a
  /// pending start seek's target while one is waiting), and the loaded book when `load` named
  /// it, so JS adds the bookmark to the book the listener heard. The file goes by its path too
  /// (`relPath`, from the track id `<libraryId>:<relPath>`, fe#185), so JS finds it in whatever
  /// order the book's files are in when it reads the press.
  func emitRemoteBookmark() {
    guard !tracks.isEmpty else { return }
    var body: [String: Any] = ["trackIndex": currentIndex, "position": currentPosition()]
    if let id = tracks[safe: currentIndex]?.id, let colon = id.firstIndex(of: ":"),
      colon != id.startIndex, id.index(after: colon) != id.endIndex
    {
      body["relPath"] = String(id[id.index(after: colon)...])
    }
    if let b = loadedBook { body.merge(b.event) { $1 } }
    send("onRemoteBookmark", body)
  }

  // MARK: Observers

  /// The current-item observer, paused observer and seek completion can see the empty
  /// queue in any order, so each asks here. The last queued item still owns its measured duration.
  /// A queue that stopped at a file that failed ends nothing (`playedOut`), and the place JS has
  /// stands.
  private func reportQueueEnd() {
    guard playedOut, !queueEndReported, let last = lastGiven else { return }
    queueEndReported = true
    let told = remoteSeekTarget
    seekOut = nil
    currentIndex = last.index
    publishedIndex = last.index
    TransportReports.queueEnded(told: told, index: last.index,
                                duration: duration(of: last.item, index: last.index), send: send)
    updateNowPlayingInfo()
  }

  private func observePlayer() {
    // Both KVO callbacks can fire on an internal AVFoundation thread. Hop to main
    // before touching engine state (currentIndex, queued, Now Playing) so they stay
    // serialized with the main-thread mutators (rebuildQueue/skip); otherwise
    // currentIndex tears. This mirrors the item observers, which already hop. Re-reading
    // p.* on main also avoids acting on a value already superseded by a newer rebuild
    // (e.g. the transient nil currentItem during removeAllItems).
    statusObs = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.reportState() }
    }
    // The state is read from both, and they change apart.
    rateObs = player.observe(\.rate, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.reportState() }
    }
    itemObs = player.observe(\.currentItem, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async {
        guard let self = self, !self.rebuilding else { return }
        let before = self.currentIndex
        guard self.synchronizeCurrentIndex() else {
          self.reportQueueEnd()
          return
        }
        self.observeItemFailure() // re-attach to the now-current item
        self.feedQueue()
        // Slide the Voice Boost window: the item two ahead gets its tap now, a whole file
        // before it plays.
        self.attachVoiceBoostTaps()
        if self.currentIndex != before {
          // A natural file advance: never a remote move.
          self.updateNowPlayingInfo()
          if self.remoteSeekTarget == nil { self.sendTrackChange() }
        }
      }
    }
  }

  /// Tell JS the player's own state (`TransportReports.playerState`).
  private func reportState() {
    guard !rebuilding else { return }
    endStartOncePlaying()
    if itemFailed { updateNowPlayingInfo() } else { syncPlaybackState() }
    guard let state = TransportReports.playerState(
      player.timeControlStatus, asked: player.rate != 0, playedOut: playedOut, failed: itemFailed,
      startWaits: wantsPlay)
    else {
      reportQueueEnd()
      return
    }
    send("onState", TransportReports.state(state, resuming: &resumingByItself))
  }

  /// The start asked for (`wantsPlay`) is over once it plays. The tick asks too: a player that read
  /// `playing` before its item was ready may tell no other state as it starts.
  private func endStartOncePlaying() {
    if TransportReports.started(player.timeControlStatus, seekWaits: pendingSeek > 0,
                                ready: player.currentItem?.status == .readyToPlay) {
      wantsPlay = false
    }
  }

  private func startProgressTimer() {
    let interval = CMTime(seconds: 1.0, preferredTimescale: 1)
    timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] _ in
      guard let self = self else { return }
      self.endStartOncePlaying()
      // Don't report progress while a (re)load is in flight: a fresh AVPlayerItem
      // reads currentTime() == 0 until it's ready AND the deferred resume seek has
      // applied. Emitting that 0 would clobber the saved position in JS - which made
      // a retry after a failed reload resume the book from the start.
      guard self.remoteSeekTarget == nil, self.pendingSeek == 0,
            let item = self.player.currentItem,
            item.status == .readyToPlay else { return }
      // The player is already on the next file, and the hop to main that names it
      // (`observePlayer`) has not run yet: this tick would tell the new file's place and
      // length under the old file's index (`sendProgress`). The file change is told first; the
      // next tick is the new file's.
      if self.playingIndex != self.currentIndex { return }
      self.sendProgress()
      self.updateNowPlayingElapsed(self.currentPosition())
    }
  }

  private func observeNotifications() {
    let nc = NotificationCenter.default
    nc.addObserver(self, selector: #selector(handleInterruption(_:)),
                   name: AVAudioSession.interruptionNotification, object: nil)
    nc.addObserver(self, selector: #selector(handleRouteChange(_:)),
                   name: AVAudioSession.routeChangeNotification, object: nil)
    nc.addObserver(self, selector: #selector(itemFailedToEnd(_:)),
                   name: AVPlayerItem.failedToPlayToEndTimeNotification, object: nil)
    nc.addObserver(self, selector: #selector(reportLoadingIfCurrent(_:)),
                   name: AVPlayerItem.playbackStalledNotification, object: nil)
  }

  @objc private func handleInterruption(_ n: Notification) {
    guard let info = n.userInfo,
          let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    switch type {
    case .began:
      // Capture intent *before* pausing (pause() clears wantsPlay). The system may have stopped the
      // player already, its status yet to follow: that counts too, but after a pause of ours.
      let playing = isPlaying
        || (pausedAt == nil && player.timeControlStatus != .paused && !standsStill)
      // iOS 17 tells headphones pulled out of a playing book as an interruption too, the phone's
      // own speaker its route by then.
      var wasOnHeadphones = Self.onHeadphones
      if #available(iOS 17.0, *), let reason = info[AVAudioSessionInterruptionReasonKey] as? UInt {
        wasOnHeadphones = wasOnHeadphones
          || reason == AVAudioSession.InterruptionReason.routeDisconnected.rawValue
      }
      interruption.began(playing: playing, onHeadphones: wasOnHeadphones)
      pauseByPhone()
    case .ended:
      let shouldResume = AVAudioSession.InterruptionOptions(
        rawValue: info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0).contains(.shouldResume)
      // The route is the call's until the session is ours again.
      if interruption.holds, shouldResume { try? AVAudioSession.sharedInstance().setActive(true) }
      if interruption.ended(shouldResume: shouldResume, onHeadphones: Self.onHeadphones, at: Date()) {
        resumeByItself()
      }
    @unknown default:
      break
    }
  }

  /// Play on after a call. Nobody pressed play: JS never takes it for the listener's (fe#723).
  private func resumeByItself() {
    play()
    resumingByItself = true
  }

  @objc private func handleRouteChange(_ n: Notification) {
    guard let info = n.userInfo,
          let raw = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
          let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
    // iOS posts this on a secondary thread, unlike an interruption, and the queue `pauseByPhone`
    // reads is the main thread's.
    onMain { [weak self] in
      guard let self else { return }
      if reason == .oldDeviceUnavailable {
        // Headphones unplugged, say.
        self.interruption.headphonesGone()
        self.pauseByPhone()
      }
      // Whatever the reason: the call's own route going can be the word that they are back.
      if self.interruption.routeChanged(onHeadphones: Self.onHeadphones, at: Date()), !self.isPlaying {
        self.resumeByItself()
      }
    }
  }

  /// Does the sound go anywhere but the phone's own speaker (headphones, a car, AirPlay)?
  private static var onHeadphones: Bool {
    AVAudioSession.sharedInstance().currentRoute.outputs.contains {
      $0.portType != .builtInSpeaker && $0.portType != .builtInReceiver
    }
  }

  /// The phone stops the sound (a call begins, the headphones go), which may play on after a call
  /// (`InterruptionResume`). At the end of a queue JS plays on from (`holdsPlayAtEnd`) no state tells
  /// of it (`playerState`), and JS may be asking its server for the rest: told, or that rest would
  /// start over the call or out loud.
  private func pauseByPhone() {
    if holdsPlayAtEnd, queueRanOut { send("onRemotePause", [:]) }
    stopSound()
  }

  // MARK: Remote commands

  /// The speeds the lock screen / CarPlay rate button offer (`changePlaybackRateCommand`).
  static let supportedRates: [NSNumber] = [0.75, 1, 1.25, 1.5, 1.75, 2]

  /// Add a remote-command handler and retain its token so deinit can remove it.
  private func addCommand(_ command: MPRemoteCommand,
                          _ handler: @escaping (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus) {
    let target = command.addTarget { event in
      if Thread.isMainThread { return handler(event) }
      return DispatchQueue.main.sync { handler(event) }
    }
    commandTargets.append((command, target))
  }

  private func setupRemoteCommands() {
    // Receive hardware remote-control events (Bluetooth/AVRCP earbud, wired headset).
    UIApplication.shared.beginReceivingRemoteControlEvents()
    let cc = MPRemoteCommandCenter.shared()
    // A single earbud/headset press is a *toggle*, but iOS/AVRCP delivers it as a
    // discrete Play OR Pause chosen from iOS's own notion of our play state - which
    // on iOS a third-party app can't correct (MPNowPlayingInfoCenter.playbackState is
    // entitlement-gated and silently ignored, so iOS infers the state itself and can
    // get stuck on "paused"). When it guesses wrong it sends Play while we're already
    // playing, so the press no-ops and the user has to press a second time. Routing
    // Play, Pause and Toggle all through one real-state toggle makes a single press
    // always flip playback, regardless of what iOS believes.
    addCommand(cc.playCommand) { [weak self] _ in self?.togglePlayback(); return .success }
    addCommand(cc.pauseCommand) { [weak self] _ in self?.togglePlayback(); return .success }
    addCommand(cc.togglePlayPauseCommand) { [weak self] _ in self?.togglePlayback(); return .success }
    // Every move below is a REMOTE move (onRemoteMove as it is made): the JS store treats it
    // as the listener's own and lowers the resume floor, so a scrub back is saved.
    cc.skipForwardCommand.preferredIntervals = [NSNumber(value: jumpForward)]
    addCommand(cc.skipForwardCommand) { [weak self] event in
      guard let self = self else { return .commandFailed }
      self.remoteSeek(by: (event as? MPSkipIntervalCommandEvent)?.interval ?? self.jumpForward)
      return .success
    }
    cc.skipBackwardCommand.preferredIntervals = [NSNumber(value: jumpBackward)]
    addCommand(cc.skipBackwardCommand) { [weak self] event in
      guard let self = self else { return .commandFailed }
      self.remoteSeek(by: -((event as? MPSkipIntervalCommandEvent)?.interval ?? self.jumpBackward))
      return .success
    }
    addCommand(cc.changePlaybackPositionCommand) { [weak self] event in
      guard let self = self, let e = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
      self.remoteScrub(to: e.positionTime)
      return .success
    }
    addCommand(cc.nextTrackCommand) { [weak self] _ in self?.trackKey(next: true); return .success }
    addCommand(cc.previousTrackCommand) { [weak self] _ in self?.trackKey(next: false); return .success }
    // CarPlay's Now Playing rate button needs this command (and the rates it may offer). The
    // engine applies the rate, then tells JS so the store's speed follows (it doesn't call
    // setRate back).
    cc.changePlaybackRateCommand.supportedPlaybackRates = Self.supportedRates
    addCommand(cc.changePlaybackRateCommand) { [weak self] event in
      guard let self = self, let e = event as? MPChangePlaybackRateCommandEvent,
            e.playbackRate > 0 else { return .commandFailed }
      self.setRateFromRemote(Double(e.playbackRate))
      return .success
    }
  }

  /// A speed chosen outside the app (the rate command, CarPlay's rate button): apply it, then
  /// send `onRateChange` once so the store's speed follows (the store doesn't call setRate back).
  func setRateFromRemote(_ r: Double) {
    guard r > 0, r.isFinite else { return }
    setRate(r)
    send("onRateChange", ["rate": r])
  }

  /// The clip the playhead is in (nil in whole-file mode).
  func currentClip() -> Int? {
    guard clips.isActive else { return nil }
    return clips.index(fileIndex: currentIndex, position: currentPosition())
  }

  /// Move to a chapter target from a remote command. Same file and a settled item: a plain
  /// seek. Another file, or an item still waiting for its deferred start seek (a seek on a
  /// not-ready item is silently dropped): a rebuild through skip(to:position:), which owns
  /// that deferral.
  func moveRemotely(to target: ClipTarget) {
    if target.fileIndex == currentIndex, pendingSeek == 0, player.currentItem?.status == .readyToPlay {
      seek(to: target.position, remote: true)
    } else {
      skip(to: target.fileIndex, position: target.position, remote: true)
    }
  }

  /// The lock-screen scrubber. With chapters its time is chapter-relative (Now Playing shows
  /// the chapter), so it maps into the shown clip, clamped inside it.
  private func remoteScrub(to positionTime: Double) {
    guard let ci = nowPlayingClip ?? currentClip() else {
      seek(to: positionTime, remote: true)
      return
    }
    let fileDuration = currentDuration()
    guard let target = clips.filePosition(clip: ci, chapterTime: positionTime,
                                          fileDuration: fileDuration > 0 ? fileDuration : nil) else { return }
    moveRemotely(to: target)
  }

  /// A next / previous track press: a skip or a chapter step, as the listener chose
  /// (`TrackKeys`). CarPlay is told by where the sound goes: its Now Playing buttons and its
  /// wheel arrive as this same command.
  private func trackKey(next: Bool) {
    let inCarPlay = AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .carAudio }
    if let delta = TrackKeys.skip(next: next, headphoneKeys: headphoneKeys, inCarPlay: inCarPlay,
                                  forward: jumpForward, back: jumpBackward) {
      remoteSeek(by: delta)
    } else if next {
      remoteNext()
    } else {
      remotePrevious()
    }
  }

  /// Next chapter (the last chapter: nothing), or the next file without chapters.
  private func remoteNext() {
    guard let ci = currentClip() else { remoteSkipToNext(); return }
    guard let target = clips.next(from: ci) else { return }
    moveRemotely(to: target)
  }

  /// Previous chapter, or this chapter's start when more than 3 s in; the previous file
  /// without chapters.
  private func remotePrevious() {
    guard let ci = currentClip() else { remoteSkipToPrevious(); return }
    guard let target = clips.previous(from: ci, position: currentPosition()) else { return }
    moveRemotely(to: target)
  }

  // MARK: Now Playing

  /// Now Playing's rate: the listener's speed while playing, 0 while paused, at the queue's end or
  /// at a file that failed.
  private var nowPlayingRate: Float { player.rate != 0 && !standsStill ? rate : 0 }

  private func updateNowPlayingInfo() {
    guard currentIndex < tracks.count else { return }
    let t = tracks[currentIndex]
    var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [String: Any]()
    let fileDuration = currentDuration()
    let pos = currentPosition()
    if clips.isActive, let ci = clips.index(fileIndex: currentIndex, position: pos) {
      // Chapter mode (parity with Android's clipped items): the chapter is the "track"
      // (title, a chapter-relative scrubber, chapter number/count), the book is the album.
      let c = clips.clips[ci]
      let times = clips.nowPlayingTimes(clip: ci, position: pos, fileDuration: fileDuration > 0 ? fileDuration : nil)
      info[MPMediaItemPropertyTitle] = c.title.isEmpty ? t.title : c.title
      info[MPMediaItemPropertyArtist] = t.artist ?? ""
      info[MPMediaItemPropertyAlbumTitle] = t.title
      info[MPMediaItemPropertyPlaybackDuration] = times.duration ?? max(0, fileDuration - c.startInFile)
      info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = times.elapsed
      // Zero-based, per MPNowPlayingInfoPropertyChapterNumber.
      info[MPNowPlayingInfoPropertyChapterNumber] = ci
      info[MPNowPlayingInfoPropertyChapterCount] = clips.count
      setNowPlayingClip(ci)
    } else {
      info[MPMediaItemPropertyTitle] = t.title
      info[MPMediaItemPropertyArtist] = t.artist ?? ""
      info[MPMediaItemPropertyAlbumTitle] = t.album ?? t.title
      info[MPMediaItemPropertyPlaybackDuration] = fileDuration
      info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = pos
      info[MPNowPlayingInfoPropertyChapterNumber] = nil
      info[MPNowPlayingInfoPropertyChapterCount] = nil
      setNowPlayingClip(nil)
    }
    info[MPNowPlayingInfoPropertyPlaybackRate] = nowPlayingRate
    // The listener's speed even while paused: CarPlay's rate button reads it (without it the
    // button shows 0x while paused, since PlaybackRate is 0 then).
    info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = rate
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    syncPlaybackState()
    loadArtwork(t.artwork, headers: t.headers, track: URL(string: t.url))
  }

  /// Tell Now Playing whether we play. On a device iOS ignores this (it reads the audio
  /// session: MPNowPlayingInfoCenter.h, "This only applies on macOS"), but the iOS SIMULATOR is
  /// macOS underneath: without it mediaremoted keeps the app "Paused" forever (its log shows only
  /// `PlaybackState changed from Unknown to Paused`, on the pre-Phase-6 engine too), so CarPlay's
  /// Now Playing window showed a play button, a frozen 0:00 and a "0x" rate while the book
  /// played. Setting it there flips mediaremoted to Playing (checked in the Simulator). From the
  /// real transport state, so it can't disagree with the earbud toggle either.
  private func syncPlaybackState() {
    let state: MPNowPlayingPlaybackState = tracks.isEmpty ? .stopped : (isPlaying ? .playing : .paused)
    let center = MPNowPlayingInfoCenter.default()
    if center.playbackState != state { center.playbackState = state }
  }

  /// The 1 s tick: elapsed (and rate) only, unless the playhead crossed into another chapter,
  /// which needs the whole info (title, duration, number). Still inside the shown clip (nearly
  /// every tick): no search through the book's clips.
  private func updateNowPlayingElapsed(_ pos: Double) {
    if clips.isActive, !clips.contains(clip: nowPlayingClip, fileIndex: currentIndex, position: pos) {
      let ci = clips.index(fileIndex: currentIndex, position: pos)
      if ci != nowPlayingClip {
        updateNowPlayingInfo()
        return
      }
    }
    var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [String: Any]()
    if let ci = nowPlayingClip, let c = clips.clips[safe: ci] {
      info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = max(0, pos - c.startInFile)
    } else {
      info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = pos
    }
    info[MPNowPlayingInfoPropertyPlaybackRate] = nowPlayingRate
    info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = rate
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
  }

  private func setNowPlayingClip(_ ci: Int?) {
    guard ci != nowPlayingClip else { return }
    nowPlayingClip = ci
    Self.postPlayerDidChange()
  }

  /// The cover for Now Playing. The track's headers go with it only when the cover is on the
  /// track's own origin (`AuthScope`, fe#295): a cover on another host gets none.
  private func loadArtwork(_ urlString: String?, headers: [String: String]?, track: URL?) {
    guard let urlString = urlString, let url = URL(string: urlString), artworkURL != urlString else { return }
    artworkURL = urlString
    var req = URLRequest(url: url)
    if let track = track {
      AuthScope.headers(for: url, from: headers, scope: track)?.forEach {
        req.setValue($1, forHTTPHeaderField: $0)
      }
    }
    URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
      guard let self = self, let data = data, let image = UIImage(data: data) else { return }
      let artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
      DispatchQueue.main.async {
        guard self.artworkURL == urlString else { return }
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [String: Any]()
        info[MPMediaItemPropertyArtwork] = artwork
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
      }
    }.resume()
  }

  deinit {
    if let timeObserver = timeObserver { player.removeTimeObserver(timeObserver) }
    statusObs?.invalidate()
    rateObs?.invalidate()
    itemObs?.invalidate()
    itemStatusObs?.invalidate()
    failureObs?.invalidate()
    startObs?.invalidate()
    feedObs?.invalidate()
    for (command, target) in commandTargets { command.removeTarget(target) }
    commandTargets.removeAll()
    NotificationCenter.default.removeObserver(self)
  }
}
