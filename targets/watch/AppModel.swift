// The watch app's state: the account (one per watch, decision 4), sign-in from the phone's
// `pair` message (and, in DEBUG builds, from the launch environment), the server gate (decision
// 5), the address in use, Continue listening, the books on the watch, the player, and Sync v2:
// the outbox is sent at launch, on coming to the foreground and after each closed span, and in
// the background as a background URLSession upload with `clock_offset` (decision 10) plus a
// best-effort refresh task. Signing out or replacing the account is blocked while events wait,
// unless the listener discards them (decision 9). A book from the phone that can't be taken yet
// is held on disk until its account is ready (Core/HeldBooks.swift). A launch before the watch's
// first unlock (a background wake) can read nothing kept here: it decides and reports nothing until
// it can, then reads it all (`catchUp`).
import Foundation
import WatchKit

/// Another device's place offered for the loaded book (Jump / Stay).
struct OfferPrompt: Identifiable, Equatable {
  var ref: BookRef
  var offer: PlaceOffer
  var row: ProgressRow

  var id: String { "\(ref.key)|\(offer.key)" }
}

@MainActor
final class AppModel: ObservableObject {
  static let shared = AppModel()
  /// How long the pull before play waits for the server.
  static let PULL_TIMEOUT: TimeInterval = 5
  /// The best-effort refresh task's interval (decision 10).
  static let REFRESH_INTERVAL: TimeInterval = 15 * 60
  /// Also in Info.plist's `BGTaskSchedulerPermittedIdentifiers`.
  static let refreshTask = "sync"
  /// How often the foreground tries again while events wait (the reconnect trigger: a flush
  /// that gets an answer makes the server reachable, so the 15 s cuts start again).
  static let RETRY_INTERVAL: TimeInterval = 60

  enum SetupStatus: Equatable {
    /// Nothing received yet: "Open AudioSilo on your iPhone".
    case waiting
    case signingIn
    /// The pairing token was past `expires_at`: "Send again from your iPhone".
    case expired
    case failed(String)
  }

  enum Phase: Equatable {
    case setup(SetupStatus)
    /// The server lacks `listening_sync` or the watch rendition (needs 2.6 or later).
    case tooOld(version: String?)
    case ready
  }

  /// A pair message for another account, on Home until it is settled (decision 9).
  enum PendingReplace: Equatable {
    /// Listening waited when it came: sync it (or discard it), then switch, or keep this account.
    case waiting
    /// Signing in to the other account: nothing plays until it is done, so no listening made
    /// meanwhile is dropped with this account's.
    case switching
    /// It did not happen (an expired sign-in, a refusal, no answer): why, in plain words.
    case failed(String)
  }

  @Published private(set) var phase: Phase
  @Published private(set) var account: Account?
  @Published private(set) var pendingReplace: PendingReplace?
  @Published private(set) var server: ServerInfo?
  @Published var offerPrompt: OfferPrompt?
  /// What `held` holds, for the screens (`publishState` keeps it current).
  @Published private(set) var heldBooks: [HeldBook] = []
  /// Bumped whenever the outbox or its state changes (Sync status reads the outbox).
  @Published private(set) var syncRevision = 0
  @Published private(set) var syncing = false
  /// False until the scene first becomes active: a launch for a background wake is not in front.
  @Published private(set) var inForeground = false

  /// The account and server kept, read before any store below (declaration order is their
  /// order): a first unlock between the two then finds the keychain unread and the stores read,
  /// which `catchUp` reads again, never the stores unread with `loaded` true.
  private let launchKept = AppModel.readKept()
  let router = AddressRouter()
  let library = ContinueListening()
  let downloads = DownloadManager()
  let acks = AckStore(url: Files.acks)
  let places = PlaceStore(url: Files.places)
  private let held = HeldBooks(url: Files.heldBooks)
  let outbox: Outbox
  let spans: SpanRecorder
  let engine: WatchAudioEngine
  private let offers = OfferThrottle()
  /// The pair message a blocked replace waits on.
  private var pendingPair: PairMessage?
  /// Application context carries the latest state only. A relaunch before delivery still
  /// reports the same refusal. This is the random attempt id, never a pairing token.
  private var rejectedPairId: String? {
    get { UserDefaults.standard.string(forKey: "watch.rejectedPairId") }
    set { UserDefaults.standard.set(newValue, forKey: "watch.rejectedPairId") }
  }
  private var receivedPairId: String? {
    get { UserDefaults.standard.string(forKey: "watch.receivedPairId") }
    set { UserDefaults.standard.set(newValue, forKey: "watch.receivedPairId") }
  }
  private var retryingPair: PairMessage?
  /// The pairing token whose POST lost its answer at some address (`AddressPicker.postMaybeUsed`): the
  /// server may have used it, so no later attempt with it (the 30 s retry, the context read again)
  /// falls back to the http home.
  private var maybeUsedToken: String?
  /// A replace the listener confirmed with Discard whose exchange got no answer: its next attempt
  /// (the retry, or the context read again) keeps that choice instead of asking again.
  private var discardingPair: PairMessage?
  /// The events waiting when that Discard was chosen (`AccountRules.keepsDiscard`).
  private var discardingEvents: Set<String> = []
  private var pairRetry: Task<Void, Never>?
  private var exchangingPair: PairMessage?
  /// A pair that came before the watch's first unlock, kept in memory only (its pairing token is
  /// a secret). Any wake after the unlock can take it.
  private var waitingPair: PairMessage?
  private var unlockCheck: Task<Void, Never>?
  /// A background refresh was asked for in this process.
  private var refreshAsked = false
  /// Whether what is kept here has been read: false from a launch before the first unlock until
  /// `catchUp`. Until then `account` says nobody whoever is signed in, so nothing acts on it.
  private var loaded = false
  /// `watch-state`'s `launch_id`: new at each launch.
  private static let launchId = UUID().uuidString
  /// The phone's messages, handled one at a time in order (`receive`).
  private let inbox = PhoneLink.shared.inbox
  private let afterEmit = Relay()
  private var retryTimer: Timer?
  /// The newest ask to play: one still pulling its row when another came goes no further.
  private var playGeneration = 0

  private init() {
    let acks = self.acks
    let outbox = Outbox(directory: Files.root, acks: acks, deviceId: Files.deviceId)
    let relay = afterEmit
    self.outbox = outbox
    let spans = SpanRecorder(store: FileSpanStore(), acks: acks, emit: { events in
      outbox.append(events)
      relay.call?()
    }, mark: { outbox.mark($0) })
    self.spans = spans
    engine = WatchAudioEngine(spans: spans, places: places)
    // A sent cut's resume record retires once places.json holds its place (fe#460).
    let places = places
    outbox.placesSaved = { places.saved }
    let kept = launchKept
    loaded = kept != nil
    account = kept?.account
    server = kept?.server
    phase = Self.phase(account: kept?.account, server: kept?.server)
    router.follow { [weak self] in self?.account }
    router.onProof = { [weak self] in self?.reachedServer() }
    relay.call = { [weak self] in self?.spanClosed() }
    engine.reachable = { [weak self] in !(self?.outbox.lastFlushFailed ?? true) }
    engine.onPickedUp = { [weak self] in
      guard let self else { return }
      Task { await self.reconcileLoaded() }
    }
    downloads.client = { [weak self] in self?.client() }
    downloads.serverClient = { [weak self] in try await self?.serverClient() }
    downloads.unreachable = { [weak self] in self?.router.unreachable($0) }
    downloads.disproved = { [weak self] in self?.router.disproved($0) }
    downloads.holds = { [weak self] in self?.router.holds($0) == true }
    router.checkDownloads { [weak self] in self?.downloads.checkTransfers($0) }
    downloads.account = { [weak self] in self?.account }
    downloads.willRemove = { [weak self] ref in
      // Removing the playing book stops it and closes its span first (decision 8).
      if self?.engine.loadedBook == ref { self?.engine.stop() }
      self?.places.remove(ref)
      self?.outbox.forgetPlace(ref)
    }
    held.onChange = { [weak self] in self?.publishState() }
    downloads.onChange = { [weak self] in self?.publishState() }
    library.onItemRead = { [weak self] ref, book in self?.downloads.refreshTitle(ref, from: book) }
    outbox.onChange = { [weak self] in
      self?.syncRevision += 1
      self?.publishState()
    }
    outbox.onAnswer = { [weak self] rows, held in self?.checkOffer(rows, held: held) }
    outbox.takesStay = { [weak self] in self?.takesStay ?? false }
    // A refused `stay` went again as a `jump`: the flag the watch kept is asked again.
    outbox.onStayRefused = { [weak self] in Task { await self?.checkServer() } }
    SyncUploader.shared.handler = { [weak self] answer in
      MainActor.assumeIsolated { self?.applyUpload(answer) }
    }
    PhoneLink.shared.onMessage = { [weak self] m in self?.receive(m) }
    // A span a kill left open goes into the outbox before anything else (sent on becoming active).
    // Before the first unlock its file can't be read: `catchUp` does it (nothing plays until then).
    if loaded { recoverListening() }
    // Held across a kill: aged, and queued if a sign-in finished just before it.
    releaseHeld()
    #if DEBUG
      debugSignIn()
    #endif
    // Once per launch whatever it says (it goes when the session activates): nothing else may
    // change this launch, and the phone can still hold what an earlier install told it. Not before
    // the first unlock (`publishState`).
    publishState()
  }

  /// The account and server kept here; nil before the watch's first unlock, when none reads. A
  /// server answer an earlier build kept from another server now at the address is not the
  /// account's (fe#552, `checkServer`'s rule): dropped, on disk too, where a background download
  /// reads it. Checked against the account kept even with no token (Wear's `keptServerOf`): a
  /// sign-in again for that account keeps the server answer it finds.
  private static func readKept() -> (account: Account?, server: ServerInfo?)? {
    guard let hasToken = Keychain.hasToken() else { return nil }
    let stored = Account.load()
    let account = hasToken ? stored : nil
    var server = ServerCache.load()
    if let a = stored, let s = server, !AddressPicker.isThisServer(s, serverId: a.serverId) {
      server = nil
      ServerCache.save(nil)
    }
    return (account, server)
  }

  /// What the screens start on for what is kept.
  private static func phase(account: Account?, server: ServerInfo?) -> Phase {
    if account == nil { return .setup(.waiting) }
    if let s = server, !s.supportsWatch { return .tooOld(version: s.version) }
    return .ready
  }

  /// Read what is kept here, once it reads: a launch before the watch's first unlock read nothing
  /// (no account, no books, no listening, the outbox set aside), and every store comes before
  /// anything acts on it. Then the books held, the `remove`s left and the phone's view. True once
  /// read. A pair that waited takes its turn in the inbox.
  @discardableResult
  private func catchUp() -> Bool {
    if loaded {
      // An index that did not read at launch for another reason is tried again (a no-op once read).
      downloads.reload()
      return true
    }
    guard let kept = Self.readKept() else { return false }
    account = kept.account
    server = kept.server
    // A setup screen a pair set meanwhile (expired) stands when nobody is signed in.
    if kept.account != nil { phase = Self.phase(account: kept.account, server: kept.server) }
    acks.reload()
    places.reload()
    library.reload()
    held.reload()
    outbox.reload()
    downloads.reload()
    loaded = true
    recoverListening()
    releaseHeld()
    publishState()
    queueWaitingPair()
    return true
  }

  /// Read the message in its inbox turn so a newer sign-in already queued can supersede it.
  private func queueWaitingPair() {
    guard AccountRules.retryWaitingPair(readable: loaded, expiresAt: waitingPair?.expiresAt, now: Date()) else { return }
    inbox.enqueue {
      guard let pair = self.waitingPair else { return }
      self.waitingPair = nil
      await self.signIn(pair)
    }
  }

  /// watchOS has no public protected-data-available notification. Check while the app has
  /// runtime, and ask for a background refresh in case it is suspended before the unlock.
  private func waitForUnlock(_ pair: PairMessage) {
    waitingPair = pair
    guard unlockCheck == nil else { return }
    scheduleRefresh()
    unlockCheck = Task {
      defer { unlockCheck = nil }
      while let pair = waitingPair, !loaded {
        let remaining = pair.expiresAt.timeIntervalSinceNow
        if remaining <= 0 { queueWaitingPair(); return }
        try? await Task.sleep(for: .seconds(min(5, remaining)))
        if waitingPair != nil { catchUp() }
      }
    }
  }

  /// URL session and refresh wakes may carry no new phone message. Bounded like the phone's wake
  /// (`PhoneLink.WAKE_LIMIT` from the wake's start, fe#535): a sign-in or server check that hangs
  /// keeps its turn and goes on in the next run, instead of holding the wake until the system ends it.
  func finishWake(until deadline: ContinuousClock.Instant = PhoneLink.wakeDeadline()) async {
    catchUp()
    scheduleRecovered()
    _ = await inbox.wait(until: deadline)
  }

  private func recoverListening() {
    outbox.restorePlaces(for: account?.accountId, into: places, recoverSpan: spans.recover)
  }

  /// The client for the account's address now, with its token; nil when signed out, and while no
  /// address has answered as the account's server (`AddressRouter.tokenBase`). What a person waits
  /// on uses `provenClient`.
  func client() -> APIClient? {
    guard let a = account, let base = router.tokenBase(for: a) else { return nil }
    return tokenClient(a, base: base)
  }

  /// The kept session's client; `base` has answered as `a`'s server.
  private func tokenClient(_ a: Account, base: String) -> APIClient? {
    guard let token = Keychain.token() else { return nil }
    return APIClient(base: base, token: token, marksUnauthorized: server?.marksUnauthorized, serverId: a.serverId,
                     holds: { [weak self] url in await self?.holds(url, for: a) == true },
                     disproved: { [weak router] url, forget in
                       if forget { await router?.disproved(url) } else { await router?.unreachable(url) }
                     })
  }

  /// Whether a client made for `a` may send its token to `url` now: still the session signed in, whose
  /// server the address proved to be (`AddressPick.holds`).
  private func holds(_ url: String, for a: Account) -> Bool {
    isSession(a) && router.holds(url)
  }

  /// `client()`, after waiting for the pick when no address is proven for the token yet: each is
  /// asked first with no token, so a Refresh, a pull before play, a flush or a sign-in's `GET /me`
  /// never sends it to an address that does not answer as this server (fe#519, fe#560). Nil when
  /// none does (as offline), and when signed out or switched meanwhile.
  func provenClient() async -> APIClient? {
    guard let a = account, let base = await router.proven(for: a, home: { self.inForeground }), isSession(a) else { return nil }
    return tokenClient(a, base: base)
  }

  /// `provenClient()`, or why there is none: a sign-in proxy that turns even the tokenless ask away
  /// says so (fe#499), anything else is no answer. Nil once signed out.
  func serverClient() async throws -> APIClient? {
    guard let a = account else { return nil }
    if let api = await provenClient() { return api }
    try Task.checkCancellation()
    // Signed in again meanwhile: that session's answer.
    guard isSession(a) else { return try await serverClient() }
    throw await APIClient.whyNoAnswer(router.base(for: a), marksUnauthorized: server?.marksUnauthorized)
  }

  /// Whether `a` is still the session signed in (not signed out, switched or signed in again).
  private func isSession(_ a: Account) -> Bool {
    account?.accountId == a.accountId && account?.signedInAt == a.signedInAt
  }

  /// Ends the signed-in session on its server, best effort, as the account is forgotten: what it needs
  /// is read now (the router is reset by then), and nothing waits for it (`APIClient.logout`).
  private func endSession() {
    guard let a = account, let token = Keychain.token() else { return }
    let inUse = router.tokenBase(for: a)
    Task {
      await APIClient.logout(token: token, serverId: a.serverId, serverURL: a.serverURL, addresses: a.addresses, inUse: inUse)
    }
  }

  // MARK: - Life cycle

  /// Launch and every return to the foreground.
  func becameActive() {
    inForeground = true
    PhoneLink.shared.retryState(activating: true)
    catchUp()
    releaseHeld()
    guard let a = account else { return }
    router.startRechecks { [weak self] in self?.account }
    retryTimer?.invalidate()
    retryTimer = Timer.scheduledTimer(withTimeInterval: Self.RETRY_INTERVAL, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self, self.outbox.unsentCount > 0, !self.syncing else { return }
        await self.flush()
      }
    }
    Task {
      await router.repick(a)
      await checkServer()
      await refreshAddresses(of: a)
      // Before the gate: a server without the watch rendition still takes the listening.
      await flush()
      guard phase == .ready, isSession(a) else { return }
      // Not when the app went to the background meanwhile (the downloads were paused). With no
      // address answering, the books wait on the connection and ask again (`DownloadManager`).
      if inForeground {
        downloads.resumeAll()
        if !engine.playing && !engine.starting { await reconcileLoaded() }
      }
      await library.refresh { try await self.serverClient() }
    }
  }

  /// A fresh proof after Continue listening got no answer: read again while the app is in front
  /// (`ContinueListening.reachedServer`), so its rows and note say what the server holds now. Asked
  /// in a Task, after the proof's pick has moved (Wear posts it the same way): a second proof before
  /// then finds the first read under way, not two reads.
  private func reachedServer() {
    Task {
      guard inForeground, phase == .ready, let a = account, router.tokenBase(for: a) != nil,
        library.reachedServer() else { return }
      await library.refresh(afterProof: true) { self.client() }
    }
  }

  /// Reuse the live proof for each retry. Renew it on demand only when the regular address
  /// recheck skips the paired URL.
  func retryContinue() async {
    guard let a = account else { return }
    await ContinueOrder.retry(while: { self.inForeground && self.isSession(a) && self.library.problem == ContinueOrder.cantReach }) {
      // The account as it is now: its addresses may have moved since the wait began (`keep`).
      guard !library.loading, let now = account, router.canRetryContinue(now) else { return }
      await library.refresh(afterProof: true) { await self.provenClient() }
    }
  }

  func wentToBackground() {
    inForeground = false
    router.stopRechecks()
    retryTimer?.invalidate()
    retryTimer = nil
    if let a = account { router.leaveHome(a) }
    downloads.pause()
    // Sync v2: the playing span is cut, then what waits goes as a background upload.
    engine.cutForBackground()
    // The address may have to be asked first: kept running for that.
    if outbox.unsentCount > 0 { BackgroundSession.keepingAlive("sync") { await self.uploadInBackground() } }
    scheduleRefresh()
  }

  /// Ask the server whether it can serve the watch (kept for offline launches).
  func checkServer() async {
    guard let a = account else { return }
    let base = router.base(for: a)
    let asked = ContinuousClock.now
    guard let (info, answered) = try? await APIClient(base: base, token: nil).serverAnswer(),
      !Task.isCancelled, isSession(a),
      router.acceptsServerInfo(info, serverId: a.serverId, from: base, at: answered, asked: asked)
    else { return }
    server = info
    ServerCache.save(info)
    phase = info.supportsWatch ? .ready : .tooOld(version: info.version)
    // A server that was too old may serve the watch now.
    releaseHeld()
  }

  /// Keep what the server says its addresses are now (the phone's `refreshAddresses`): one moved
  /// since the pairing would otherwise go on failing here. Quiet on any failure.
  private func refreshAddresses(of a: Account) async {
    guard server?.capabilities?.addresses == true, let api = client(), let fresh = try? await api.addresses(),
      // Signed out or switched while it was asked: the answer is no longer this account's.
      let now = account, now.accountId == a.accountId
    else { return }
    var next = now
    next.addresses = AddressPicker.merge(prior: now.addresses, fresh: fresh)
    await keep(next, over: now)
  }

  /// Keep `next` as the signed-in account, saved only on a change. New addresses (or a new paired
  /// URL, a Send again's) are picked among at once, but not in the background: leaving home dropped
  /// the home pick, and no probe runs there. Until that pick lands a book's run may find no address
  /// and wait on the connection: the runs start again once it has.
  private func keep(_ next: Account, over old: Account) async {
    guard next != old else { return }
    router.moved(from: old, to: next)
    Account.save(next)
    account = next
    guard inForeground, next.addresses != old.addresses || next.serverURL != old.serverURL else { return }
    await router.repick(next)
    if inForeground, downloads.active { downloads.resumeAll() }
  }

  // MARK: - Sync

  /// Whether what waits can be sent. The listening needs only Sync v2: a server without the watch
  /// rendition (`.tooOld`, ffmpeg gone) still takes it, so it is not held until it is discarded.
  private var canSync: Bool {
    account != nil && (phase == .ready || server?.capabilities?.listeningSync == true)
  }

  /// A span closed into the outbox: send it. In the background (audio keeps the app running)
  /// it is tried the same way, and what still waits goes to the background upload.
  private func spanClosed() {
    Task {
      // Before the send: the app can be suspended during it once the audio stops.
      if !inForeground { scheduleRefresh() }
      await flush()
      if !inForeground { await handOverUnsent() }
    }
  }

  /// Send what waits now (one flush at a time; the outbox coalesces calls).
  func flush() async {
    guard canSync, outbox.unsentCount > 0, let a = account else { return }
    // Syncing from the wait for a launch's pick on: Sync now says so, and the retry timer waits.
    syncing = true
    let api = await provenClient()
    guard isSession(a) else {
      syncing = false
      return
    }
    // No address answered as the account's server: a failed attempt, as offline.
    await outbox.flush(via: api ?? NoServer())
    syncing = false
    syncRevision += 1
    publishState()
  }

  /// After a flush in the background: what still waits goes to the background upload. Its address is
  /// asked again only where the flush's pick proved one (`uploadClient`). A refresh tries later too, if
  /// watchOS wakes the app for it.
  private func handOverUnsent() async {
    guard outbox.unsentCount > 0 else { return }
    await uploadInBackground(asking: account.flatMap(router.tokenBase) != nil)
    scheduleRefresh()
  }

  /// Decision 10: the outbox's first chunk, with `clock_offset`, for the system to send. Never
  /// to the home address, whatever the pick: the system may send it on another network, where
  /// nothing runs the `server_id` probe first (a home-only server syncs in the foreground).
  private func uploadInBackground(asking: Bool = true) async {
    guard canSync, outbox.unsentCount > 0, let a = account, let api = await uploadClient(a, asking: asking), canSync,
      // Back in front while the address was asked: the foreground's flush sends it.
      !inForeground, let body = outbox.backgroundBody()
    else { return }
    SyncUploader.shared.enqueue(body, api: api, accountId: a.accountId)
  }

  /// The upload's client: `unattendedClient` (`asking`), else one for `AddressPicker.remembered`. The
  /// upload only: the app's own requests never go there (`holds`).
  private func uploadClient(_ a: Account, asking: Bool) async -> APIClient? {
    if asking, let api = await unattendedClient(a) { return api }
    // The account as it is now: its addresses may have moved meanwhile.
    guard isSession(a), let now = account, let base = router.remembered(for: now) else { return nil }
    return tokenClient(now, base: base)
  }

  /// The client for work the watch does in the background: never the home address, and only once
  /// the address has answered as this server (asked now, with no token, unless it is the pick).
  private func unattendedClient(_ a: Account) async -> APIClient? {
    guard let base = AddressPicker.unattended(serverURL: a.serverURL, addresses: a.addresses),
      let proven = await router.provenBase(base, for: a), !AddressPicker.isHome(proven, a.addresses), isSession(a)
    else { return nil }
    return tokenClient(a, base: proven)
  }

  /// A background upload's answer (a later wake, or while running): applied like a foreground one.
  private func applyUpload(_ answer: SyncUploadAnswer) {
    // After the first unlock it finds the account and the outbox, whatever else has woken.
    catchUp()
    guard BackgroundSync.applies(answer.tag, accountId: account?.accountId) else { return }
    if let (base, unauthorized) = answer.refused {
      BackgroundSession.keepingAlive("sync") { await self.recheck(base, unauthorized: unauthorized) }
    }
    guard case .answered(let response) = answer.outcome else { return }
    outbox.applyBackground(response, tag: answer.tag)
    if !inForeground, outbox.unsentCount > 0 { BackgroundSession.keepingAlive("sync") { await self.uploadInBackground() } }
  }

  /// The upload's 401 says nothing of the sign-in (the next foreground send does), but another server
  /// may hold the address, as with any answer that is not the batch's: asked with no token, and nothing
  /// more is handed over there if one does.
  private func recheck(_ base: String, unauthorized: APIError?) async {
    guard let a = account else { return }
    let answered = await APIClient.answerAt(base, timeout: APIClient.PATIENT_PROBE_TIMEOUT)
    guard isSession(a) else { return }
    // Another server at the https it redirects to disproves it too (`ServerAnswer.disproves`), as in
    // the pick; this server's own there is no answer from the address itself.
    let stands = !ServerAnswer.disproves(answered, serverId: a.serverId)
      && BackgroundSync.addressStands(answered: answered?.id(at: base), unauthorized: unauthorized, serverId: a.serverId)
    if !stands { router.disproved(base) }
  }

  /// The best-effort refresh task (decision 10): flush, else leave the background upload.
  /// watchOS runs it only with a complication on the active face, which the app does not have yet (fe#670).
  func backgroundRefresh() async {
    catchUp()
    // First: a wake that runs out of time, in the inbox or the send, must not be the last.
    if canSync { scheduleRefresh() }
    await finishWake()
    if waitingPair != nil { scheduleRefresh() }
    guard canSync, outbox.unsentCount > 0 else { return }
    await flush()
    await handOverUnsent()
  }

  /// Any wake: listening a crash left (read back at this launch) has no refresh coming. Once, as each
  /// wake would put it off.
  private func scheduleRecovered() {
    if !inForeground, canSync, !refreshAsked { scheduleRefresh() }
  }

  private func scheduleRefresh() {
    let awaitingUnlock = waitingPair.map { !$0.expired(now: Date()) } ?? false
    guard awaitingUnlock || outbox.unsentCount > 0 else { return }
    refreshAsked = true
    WKApplication.shared().scheduleBackgroundRefresh(
      withPreferredDate: Date().addingTimeInterval(awaitingUnlock ? 10 : Self.REFRESH_INTERVAL),
      userInfo: Self.refreshTask as NSString
    ) { _ in }
  }

  // MARK: - Playing

  /// Play a book on the watch: pull its row first (a few seconds at most), resume by the
  /// Core rule, and offer another device's place when that rule keeps this one. With no
  /// answer, the server's place kept for it stands in (the last Continue listening refresh's,
  /// or the one read when its download started), so an in-progress book never opens at 0
  /// offline (the phone's keepServerPlace).
  func play(_ record: DownloadRecord) async {
    guard record.state == .ready, pendingReplace != .switching, let who = account?.accountId else { return }
    playGeneration += 1
    let mine = playGeneration
    if engine.loadedBook == record.ref {
      engine.play()
      return
    }
    guard let cache = ItemCache.load(record.ref) else { return }
    let timeline = cache.timeline
    let byPath = Dictionary(record.files.map { ($0.path, $0) }, uniquingKeysWith: { a, _ in a })
    let urls = timeline.files.compactMap { f in byPath[f.path].map { downloads.localURL(record, file: $0) } }
    guard urls.count == timeline.files.count, !urls.isEmpty else { return }
    let pulled = await pull(record.ref)
    // Asked to play something else (or the same book again), a switch or a sign-out, or the book
    // removed meanwhile: this one no longer plays.
    guard mine == playGeneration, account?.accountId == who, pendingReplace != .switching,
      downloads.record(record.ref)?.state == .ready
    else { return }
    let row: ProgressRow?
    switch pulled {
    case .answered(let r): row = r  // nil: the server has no place for it
    case .noAnswer: row = [library.keptPlace(record.ref), cache.serverPlace].compactMap { $0 }.max { $0.version < $1.version }
    }
    let local = places.place(record.ref)
    let me = Files.deviceId
    let skew = outbox.state.clockSkewMs ?? 0
    let plan = Resume.plan(local: local, row: row, deviceId: me, ackVersion: acks.ackVersion(record.ref),
                           timeline: timeline, waiting: outbox.events.filter { $0.ref == record.ref },
                           clockSkewMs: skew)
    if plan.tookRow, let row {
      if row.finished {
        outbox.forgetPlace(record.ref)
      } else if row.deviceId == me, let sent = LocalPlace.taken(row, clockSkewMs: skew, now: Date()) {
        // A play that never saves another place still leaves this watch's own cut for an offline relaunch.
        places.set(record.ref, sent)
      }
      acks.ackResume(row)
    }
    engine.load(LoadedBook(ref: record.ref, title: record.title, author: record.author, timeline: timeline, urls: urls),
                plan: plan, savedSpeed: Resume.savedSpeed(plan, local: local, row: row))
    // Offered only from the server's answer, never from a kept place; as this play's (it is asked
    // just below), so its own held spans do not offer the place again (the phone asks the play first).
    if !plan.tookRow, case .answered(let r?) = pulled { checkOffer([r], playAsked: true) }
    engine.play()
  }

  /// The book's row from the server (`.answered(nil)`: it has none), or `.noAnswer` offline
  /// (waits `PULL_TIMEOUT` at most).
  private func pull(_ ref: BookRef) async -> PulledRow {
    guard account != nil else { return .noAnswer }
    return await withTaskGroup(of: PulledRow.self) { group in
      group.addTask { @MainActor [weak self] in
        // The wait for a launch's pick counts against the timeout too.
        guard let api = await self?.provenClient() else { return .noAnswer }
        do { return .answered(try await api.progress(ref)) } catch { return .noAnswer }
      }
      group.addTask {
        try? await Task.sleep(for: .seconds(Self.PULL_TIMEOUT))
        return .noAnswer
      }
      let first = await group.next() ?? .noAnswer
      group.cancelAll()
      return first
    }
  }

  /// Ask the server about the loaded book, which plays from the engine's place with no pull of
  /// its own: on coming to the foreground while it is not playing, and when it plays again after
  /// a long pause (the phone's `reconcileLoadedPlace`). Offers only, never moves it.
  private func reconcileLoaded() async {
    guard let ref = engine.loadedBook, case .answered(let row?) = await pull(ref), engine.loadedBook == ref else { return }
    checkOffer([row])
  }

  /// Offer another device's place for the loaded book (Offers.offerOf + the throttles,
  /// `OfferThrottle.offer`): again after a new play or move when the answer held this watch's
  /// listen on it, at once when it held this watch's Stay (`held`). Not over the speaker question:
  /// it comes again with the next answer. `playAsked`: a play is asked for right after (the pull
  /// before play), counted as this offer's, so only a later play or move offers it again.
  private func checkOffer(_ rows: [ProgressRow], held: [BookRef: HeldListen] = [:], playAsked: Bool = false) {
    let local = playAsked ? engine.localMoves.askingPlay() : engine.localMoves
    guard let ref = engine.loadedBook, offerPrompt == nil, !engine.speakerPrompt,
      let row = rows.first(where: { $0.ref == ref }),
      let offer = offers.offer(row, for: ref, deviceId: Files.deviceId, ackVersion: acks.ackVersion(ref),
                               enginePosition: engine.position, answered: acks.answered(ref),
                               ignored: acks.ignored(ref), held: held[ref], local: local, now: Date())
    else { return }
    offerPrompt = OfferPrompt(ref: ref, offer: offer, row: row)
  }

  /// Jump: move to the offered place (acknowledging the row).
  func jump(_ p: OfferPrompt) {
    offerPrompt = nil
    let acknowledge = { self.acks.answerOffer(p.ref, row: p.row, key: p.offer.key, save: false) }
    if engine.loadedBook == p.ref {
      engine.seek(to: p.offer.position, reason: .jump, acknowledge: acknowledge)
    } else {
      acknowledge()
    }
    // Written once the move has recorded its span and place.
    acks.save()
  }

  /// Stay: this place stands (acknowledged), sent at once as a Stay span (`stay` on a
  /// `listening_stay` server, else `jump`).
  func stay(_ p: OfferPrompt) {
    acks.answerOffer(p.ref, row: p.row, key: p.offer.key)
    offers.stayed(p.offer, for: p.ref, local: engine.localMoves)
    offerPrompt = nil
    if engine.loadedBook == p.ref { engine.stay(stay: takesStay) }
  }

  /// Whether the server takes a `stay` span (`listening_stay`; unknown: no).
  private var takesStay: Bool { server?.capabilities?.listeningStay == true }

  /// The offer closed with neither (swiped away): not offered again, nothing acknowledged (the
  /// phone's toast timing out, `ignoreOffer`). After Jump or Stay its key is noted already.
  func ignore(_ p: OfferPrompt) {
    acks.ignoreOffer(p.ref, key: p.offer.key)
  }

  // MARK: - Messages from the phone

  /// The phone's messages, one at a time in order (the listener's switch queues the same way):
  /// a `book` that follows its `pair` (the phone sends both to a watch not signed in to that
  /// connection) is handled once that sign-in is done.
  private func receive(_ m: PhoneMessage) {
    switch m {
    case .pair(let p):
      // signIn reads the stores in its turn. A fresh pair arriving at unlock can supersede
      // the one that waited before catchUp queues a retry for it.
      inbox.enqueue {
        if self.pendingPair != p || p.expired(now: Date()) { await self.signIn(p) }
      }
    case .book(let b):
      catchUp()
      // On disk now, not when its turn comes: a sign-in ahead of it can take a while, and the phone
      // has said "Sent", so a kill meanwhile must not lose it.
      held.hold(b, now: Date())
      // Queued now if its account is ready, else it waits for that.
      inbox.enqueue { self.releaseHeld() }
    case .remove(let r):
      catchUp()
      // On disk now, like a book: a kill before its turn must not lose it.
      let ticket = held.noteRemove(r, now: Date())
      inbox.enqueue { self.remove(ticket) }
    }
  }

  /// A connectivity wake can start the server's work without keeping the watch awake to poll.
  func preparePhoneBooks(until deadline: ContinuousClock.Instant) async {
    guard !Task.isCancelled, .now < deadline else { return }
    catchUp()
    scheduleRecovered()
    guard await inbox.wait(until: deadline, sessionPending: { PhoneLink.shared.contentPending }),
          !inForeground, loaded, downloads.loaded, phase == .ready, server?.supportsWatch == true,
          // Nothing to prepare: no address is asked.
          downloads.records.contains(where: \.preparesOnWake),
          let a = account,
          // Asked within this wake's budget too.
          let api = await PhoneBookWake.within(deadline, { await self.unattendedClient(a) })
    else { return }
    await PhoneBookWake.prepare(downloads.records.filter(\.preparesOnWake), until: deadline,
      isQueued: { r in
        guard !self.inForeground, self.phase == .ready, self.pendingReplace != .switching, self.account == a,
              let current = self.downloads.record(r.ref) else { return false }
        return current.folder == r.folder && current.preparesOnWake
      }, request: { try await api.prepareRenditions($0.ref) }, received: downloads.applyWakePreparation)
  }

  /// A `remove`'s turn: the same path as removing by hand, so the playing book stops and its span
  /// closes first (`downloads.willRemove`). Refused for any account but this one (`finishRemove`),
  /// and a copy added after the listener asked (by the watch's own Download button, or sent again)
  /// stays (`covers`).
  private func remove(_ ticket: RemoveTicket) {
    // Before the first unlock no account is read, and refused it would be lost: `catchUp` hands it
    // out again with the rest (`takeLeftoverRemoves`). One finished already is not done twice, and
    // the ticket as kept now is the one used (reading the file may have found its row).
    guard loaded, let ticket = held.removes.first(where: { $0.id == ticket.id }) else { return }
    held.finishRemove(ticket, accountId: account?.accountId, now: Date()) {
      let ref = ticket.message.ref
      if let r = downloads.record(ref), ticket.takes(copyAddedAt: r.addedAt) { downloads.remove(ref) }
    }
  }

  /// The `remove`s a kill left on disk, once an account is there to finish them (before the first
  /// unlock none is read yet, and refused they would be lost). Now, not through the inbox: they
  /// arrived before anything this run, so a `pair` queued since must not switch the account under
  /// them, and a book sent again behind one must find its old copy gone when `releaseHeld` queues
  /// it (left behind them, `enqueue` would take that copy for the book and leave it alone).
  private func finishLeftoverRemoves() {
    guard account != nil else { return }
    for ticket in held.takeLeftoverRemoves() { remove(ticket) }
  }

  /// Queue what waits for the account, if it is ready, and age the rest. Through the Download
  /// button's path; `publishState` then settles what is on the watch out of the list. Ready needs
  /// the server's own word: a sign-in sets `.ready` before `checkServer` has asked, and a server
  /// too old for the watch would turn a held book into a failed download ("no longer on the
  /// server", its 404). `checkServer` releases them once it has answered. The `remove`s a kill left
  /// are finished first (`finishLeftoverRemoves`).
  private func releaseHeld() {
    // Not while a replace signs in to another account: a server check of the account it leaves
    // can answer meanwhile (`inbox.checkServer`). A failed replace releases them (`signIn`).
    guard pendingReplace != .switching else { return }
    finishLeftoverRemoves()
    guard !held.books.isEmpty else { return }
    let ready = phase == .ready && server?.supportsWatch == true
    for b in held.due(accountId: account?.accountId, ready: ready, now: Date()) {
      downloads.enqueue(b.ref, title: b.title, author: b.author, askedAt: b.askedAt, originalFilesSha256: b.originalFilesSha256)
    }
    publishState()
  }

  /// Sign in from a `pair` message: exchange its token (base_url, then away, then home under
  /// pairingFallback's rule), keep the token in the keychain, then gate on the server.
  /// `discard`: the listener chose to drop what waits to replace the account.
  func signIn(_ p: PairMessage, discard: Bool = false) async {
    // The phone can clear an expired context before this watch wakes. Finish the local wait
    // even then. A cancelled or superseded context can never start another exchange.
    let finishingExpiry = (p == retryingPair || p == pendingPair) && p.expired(now: Date())
    guard finishingExpiry || p.canHandle(receivedId: receivedPairId, currentContextId: PhoneLink.shared.currentPairId) else {
      if p == retryingPair {
        // The phone withdrew or replaced the pair this watch was retrying (a removed connection,
        // a password change): nothing is on its way now, so its "waiting" word goes too.
        retryingPair = nil
        if discardingPair == p { discardingPair = nil }
        if account == nil {
          phase = .setup(.waiting)
        } else if case .failed? = pendingReplace {
          pendingReplace = nil
        }
      }
      return
    }
    pairRetry?.cancel()
    pairRetry = nil
    retryingPair = nil
    exchangingPair = p
    defer { exchangingPair = nil }
    let readable = catchUp()
    let now = Date()
    // A pair that can be tried stands for one that waited on the first unlock; an expired one does
    // not, unless that one has run out as well (or is this one).
    if AccountRules.endsWait(readable: readable, incomingExpired: p.expired(now: now),
                             waitingExpired: waitingPair?.expired(now: now)) {
      waitingPair = nil
    }
    let another = account != nil && account?.accountId != p.accountId
    // An expired pairing token is never tried, and stops nothing.
    if p.expired(now: now) {
      rejectPair(p)
      if account == nil {
        phase = .setup(.expired)
      } else if another {
        pendingReplace = .failed("That sign-in has expired. Send again from your iPhone.")
        pendingPair = nil
      }
      return
    }
    if another {
      // The open span goes into the outbox before the rule is asked.
      engine.stop()
    }
    // A Discard chosen for this pair's earlier try, unless listening was recorded since.
    let discard = discard || (p == discardingPair
      && AccountRules.keepsDiscard(chosen: discardingEvents, unsent: outbox.events.map(\.id)))
    let change = AccountRules.change(current: account?.accountId, incoming: p.accountId, unsent: outbox.unsentCount,
                                     discard: discard, readable: readable)
    if change == .wait {
      // Before the first unlock: no account reads, so a sign-in would forget the one kept here and
      // discard its listening. Wait for readable storage.
      waitForUnlock(p)
      return
    }
    if case .blocked = change {
      pendingReplace = .waiting
      pendingPair = p
      return
    }
    pendingPair = nil
    pendingReplace = change == .replace ? .switching : nil
    // A launch or a wake picked no address yet: the token goes only where the pick allows.
    if change == .sameAccount, let current = account {
      // Anything but its answer (a refusal, an unreadable body, no answer) is no word on the token.
      let api = await provenClient()
      let meUserId = try? await api?.me()
      // Signed out or switched while it was asked: this pair is not for the watch as it is now.
      // The account as it is now, not as it was: an address refresh may have landed meanwhile.
      guard let now = account, now.accountId == current.accountId else { return }
      if AccountRules.keepsToken(meUserId: meUserId, userId: p.userId) {
        receivedPairId = p.pairId
        await keepSignIn(now, p)
        return
      }
    }
    if account == nil { phase = .setup(.signingIn) }
    /// Why it failed: on the setup screen, or on Home when it was replacing another account
    /// (a same-account refresh fails quietly: its sign-in stands). An answer that may still come
    /// (`definitive` false) leaves the attempt unsettled.
    func failed(_ message: String, definitive: Bool = true) {
      guard exchangingPair == p else { return }
      if definitive { rejectPair(p) }
      if account == nil {
        phase = .setup(.failed(message))
      } else if change == .replace {
        pendingReplace = .failed(message)
        // The account stays: what waited for it during the switch is released now.
        releaseHeld()
      }
    }
    let deviceName = WKInterfaceDevice.current().name
    // Whose a 401 is (fe#499): known only for the server this watch already reads.
    let marks = server?.serverId == p.serverId ? server?.marksUnauthorized : nil
    do {
      let (answer, candidate) = try await AddressPicker.exchange(
        base: p.baseURL, addresses: p.addresses, serverId: p.serverId,
        tokenMaybeUsed: maybeUsedToken == p.pairingToken,
        postMaybeUsed: { maybeUsedToken = p.pairingToken },
        attempt: { url in
          let asked = ContinuousClock.now
          let at = try await APIClient(base: url, token: nil, marksUnauthorized: marks).pairingBase(serverId: p.serverId)
          let a = try await APIClient(base: at, token: nil, marksUnauthorized: marks)
            .exchange(p, deviceName: deviceName)
          return (session: a.session, base: a.itself ? at : nil, asked: asked)
        },
        probe: APIClient.probeServer)
      let session = answer.session
      /// Where the exchange proved the server; nil when another address than the one asked did (the
      /// system's own change to https; a redirect elsewhere is never followed).
      let proven = answer.base
      /// Ends a session there, best effort; nothing waits for it (a turn, a wake).
      func end(_ token: String) {
        guard let proven else { return }
        Task { await APIClient.logout(token: token, serverId: session.serverId, serverURL: proven) }
      }
      guard exchangingPair == p else {
        end(session.token)
        return
      }
      if change == .replace {
        // Its token ends on its server too (as Sign out does): this watch forgets it now. A sign-in
        // again for the same account exchanges only without the server's word for its token (D6,
        // above).
        endSession()
        forgetAccount()
      } else if change == .signIn, Account.load()?.accountId != p.accountId {
        // The token was lost, and what is here is another account's: never sent under this one.
        forgetAccount()
      }
      // Read before it is written over: ended on its server below once the new one is kept.
      let keptToken = Keychain.token()
      guard Keychain.setToken(session.token) else {
        failed("The watch could not keep its sign-in.")
        // The session the exchange just made is kept nowhere: ended on its server, best effort.
        end(session.token)
        // The account may be gone already (above): the phone is told, and its titles leave.
        publishState()
        return
      }
      let a = Account(
        serverId: p.serverId, serverName: p.serverName, userId: p.userId,
        userName: p.userName.isEmpty ? session.user.username : p.userName, serverURL: p.serverURL,
        addresses: AddressPicker.merge(prior: p.addresses, fresh: session.addresses), signedInAt: Date(),
        passwordEpoch: p.passwordEpoch)
      Account.save(a)
      account = a
      outbox.restorePlaces(for: a.accountId, into: places)
      let source = [candidate, proven].compactMap { $0 }.first { AddressPicker.isOwn($0, serverURL: a.serverURL, addresses: a.addresses) }
      router.start(at: source == nil ? nil : proven, via: source, asked: answer.asked)
      if let keptToken, AccountRules.endsKeptToken(change, kept: keptToken, new: session.token) {
        // A Send again whose `GET /me` got no word: the session the old token holds ends too, once
        // no download goes on with it (one refused 401 after this would fail its book as signed out).
        Task {
          await downloads.tokenReplaced()
          end(keptToken)
        }
      }
      receivedPairId = p.pairId
      discardingPair = nil
      phase = .ready
      pendingReplace = nil
      publishState()
      if !inForeground {
        // A message delivered in the background (background audio, a wake): no foreground
        // timers and no home pick (dropped as on going to the background); the front runs
        // becameActive when the listener raises the watch.
        releaseHeld()
        router.leaveHome(a)
        // The book behind this pair can be released during the same connectivity wake.
        inbox.checkServer { await self.checkServer() }
        Task { await backgroundRefresh() }
      } else {
        becameActive()
      }
    } catch let e where AddressPicker.noAnswer(e) {
      // No answer, a gateway's 502/503/504, or no word from the tokenless check: the token may be unused.
      guard exchangingPair == p else { return }
      failed("Waiting for your server to sign in.", definitive: false)
      // Re-read the phone's retained pair in its turn. An older phone's transfer can retry
      // in this process too. Neither path mints a new token or extends the deadline.
      retryingPair = p
      discardingPair = discard ? p : nil
      discardingEvents = discard ? Set(outbox.events.map(\.id)) : []
      pairRetry = Task {
        do { try await Task.sleep(for: .seconds(max(0, min(30, p.expiresAt.timeIntervalSinceNow)))) }
        catch { return }
        self.inbox.enqueue {
          guard self.retryingPair == p else { return }
          await self.signIn(p)
        }
      }
    } catch let e as APIError where e.fromProxy {
      // A sign-in proxy's 401 at every address: the sign-in never reached the server (fe#499).
      failed(UnauthorizedOrigin.SIGN_IN_REFUSED)
    } catch let e as APIError {
      failed(e.status == 401 || e.status == 404 ? "That sign-in has expired. Send again from your iPhone." : "Your server refused the sign-in (\(e.status)).")
    } catch let e as AddressPicker.ProbeRefusal {
      failed(e.response.fromProxy ? UnauthorizedOrigin.SIGN_IN_REFUSED : "Your server refused the sign-in check (\(e.response.status)).")
    } catch is AddressPicker.WrongServer {
      failed("Another server answered. Send again from your iPhone.")
    } catch {
      failed("The sign-in answer could not be read. Send again from your iPhone.")
    }
  }

  /// A `pair` for this account while its token still signs in as that user (D6): no exchange, so no
  /// new session on the server, and the phone's pairing token runs out unused. What the phone now
  /// says of the account (its label, the user's name, the addresses) is taken, as a sign-in would.
  private func keepSignIn(_ current: Account, _ p: PairMessage) async {
    let a = Account(
      serverId: current.serverId, serverName: p.serverName, userId: current.userId,
      userName: p.userName.isEmpty ? current.userName : p.userName, serverURL: p.serverURL,
      addresses: AddressPicker.merge(prior: current.addresses, fresh: p.addresses), signedInAt: current.signedInAt,
      passwordEpoch: p.passwordEpoch ?? current.passwordEpoch)
    router.sentAgain(from: current, to: a)
    await keep(a, over: current)
    // The gate is asked again, as a sign-in asks it, unless it stands: a server that was too old
    // may serve the watch now, and a book behind this pair waits for that word (`releaseHeld`).
    if phase != .ready || server?.supportsWatch != true {
      if inForeground {
        await checkServer()
      } else {
        inbox.checkServer { await self.checkServer() }
      }
    }
    publishState()
  }

  /// Switch to the account the blocked pair message is for: `discard` drops the listening that
  /// waits (an explicit choice); without it, the switch is blocked again if listening waits.
  func replace(discard: Bool) {
    inbox.enqueue {
      guard let p = self.pendingPair else { return }
      await self.signIn(p, discard: discard)
    }
  }

  private func rejectPair(_ pair: PairMessage) {
    // Before the first unlock nothing is reported or kept (`publishState`), and the phone's hold
    // on a pair that ran out meanwhile ended with it.
    if discardingPair == pair { discardingPair = nil }
    guard loaded, let id = pair.pairId else { return }
    receivedPairId = id
    rejectedPairId = id
    publishState()
  }

  /// Keep this account: the blocked pair message is dropped, and its books can't come now.
  func keepAccount() {
    if let p = pendingPair {
      held.forget(accountId: p.accountId, now: Date())
      rejectPair(p)
    }
    pendingPair = nil
    pendingReplace = nil
  }

  /// Sign out (decision 9): stops the player first (its span closes), then blocked while
  /// events wait unless `discard`.
  @discardableResult
  func signOut(discard: Bool) -> SignOutGate {
    engine.stop()
    let gate = AccountRules.signOut(unsent: outbox.unsentCount, discard: discard)
    guard gate == .allowed else { return gate }
    pairRetry?.cancel()
    pairRetry = nil
    if let p = exchangingPair ?? retryingPair ?? pendingPair { rejectPair(p) }
    retryingPair = nil
    exchangingPair = nil
    discardingPair = nil
    endSession()
    forgetAccount()
    phase = .setup(.waiting)
    publishState()
    return gate
  }

  /// Drop everything of the account (decision 9 was checked first).
  private func forgetAccount() {
    inbox.cancelServerCheck()
    engine.stop()
    // Definitely gone now (a blocked or failed replace never gets here): no titles of it stay.
    held.forget(accountId: account?.accountId ?? Account.load()?.accountId, now: Date())
    downloads.removeAll()
    library.clear()
    // Continue listening's item caches too (removeAll takes only the downloaded books').
    try? FileManager.default.removeItem(at: Files.items)
    acks.clear()
    places.clear()
    spans.forgetMove()
    outbox.discardAll()
    router.reset()
    ServerCache.save(nil)
    server = nil
    offerPrompt = nil
    pendingReplace = nil
    pendingPair = nil
    Keychain.setToken(nil)
    Account.save(nil)
    account = nil
  }

  // MARK: - DEBUG sign-in

  #if DEBUG
    /// The simulator has no paired phone, and simctl cannot tap, so the launch environment
    /// stands in (`SIMCTL_CHILD_<NAME>=... xcrun simctl launch ...`; not in release builds):
    /// - `AUDIOSILO_DEBUG_PAIR`: a v1 `pair` message as JSON, signed in as if the phone had sent
    ///   it; for the account already signed in it is a Send again (D6: the token kept stays while
    ///   `GET /me` takes it). `scripts/watch-debug-pair.mjs` mints one.
    /// - `AUDIOSILO_DEBUG_BOOK`: a v1 `book` message as JSON, queued like the Download button.
    /// - `AUDIOSILO_DEBUG_REMOVE`: a v1 `remove` message as JSON, taken as if the phone had sent it.
    /// - `AUDIOSILO_DEBUG_PLAY=1`: play the first book on the watch once signed in.
    private func debugSignIn() {
      let env = ProcessInfo.processInfo.environment
      var pair: PairMessage?
      if let json = env["AUDIOSILO_DEBUG_PAIR"], !json.isEmpty {
        guard case .pair(let p)? = PhoneMessages.decodeJSON(json) else {
          phase = .setup(.failed("AUDIOSILO_DEBUG_PAIR is not a v1 pair message."))
          return
        }
        pair = p
      }
      Task {
        if let pair { await signIn(pair) }
        if let json = env["AUDIOSILO_DEBUG_BOOK"], let m = PhoneMessages.decodeJSON(json) {
          receive(m)
          await inbox.wait()
        }
        if let json = env["AUDIOSILO_DEBUG_REMOVE"], let m = PhoneMessages.decodeJSON(json) {
          receive(m)
          await inbox.wait()
        }
        if env["AUDIOSILO_DEBUG_PLAY"] == "1", let r = downloads.records.first(where: { $0.state == .ready }) {
          await play(r)
        }
      }
    }
  #endif

  // MARK: - The phone's view of the watch

  private var publishingState = false

  func publishState() {
    // Not before what is kept has been read (the first unlock, then the download index): "signed
    // out, no books" would be a guess, and on that word the phone drops the rows it keeps for this
    // watch. `catchUp` publishes once it has read them.
    // Settling a row below calls held.onChange. This publication already includes it.
    guard loaded, downloads.loaded, !publishingState else { return }
    publishingState = true
    defer { publishingState = false }
    let who = account?.accountId
    // A row goes only for a record a kill can't lose (a full disk keeps it in memory alone), and
    // not for a failed one: sent again, that book still wants the retry `enqueue` gives it.
    let onWatch = downloads.indexSaved ? downloads.records.filter { $0.state != .failed }.map(\.ref) : []
    // A book sent again for a copy already here: that copy is the one asked for now.
    for b in held.settle(accountId: who, onWatch: onWatch, now: Date()) {
      if let at = b.askedAt { downloads.noteAsked(b.ref, at: at) }
    }
    if heldBooks != held.books { heldBooks = held.books }
    let rows = held.stateRows(accountId: who)
    // One entry per book: a row kept beside its record speaks for it until it settles.
    let rowRefs = Set(rows.map(\.ref))
    let books = downloads.records.filter { !rowRefs.contains($0.ref) }.map(downloads.stateBook) + rows
    PhoneLink.shared.publish(WatchState(
      signedIn: account != nil, serverId: account?.serverId, userId: account?.userId, appVersion: appVersion,
      books: books, unsentEvents: outbox.unsentCount, couldntSync: outbox.couldNotSync().count,
      lastSyncAt: outbox.state.lastSyncAt, launchId: Self.launchId,
      receivedPairId: receivedPairId, rejectedPairId: rejectedPairId, passwordEpoch: account?.passwordEpoch))
  }
}

/// A late-bound callback (the span recorder's emit runs before `self` exists).
private final class Relay {
  var call: (() -> Void)?
}

/// What the pull before play got: the server's answer, which may be no row at all, or none
/// (offline, or slower than `PULL_TIMEOUT`). Only no answer lets a kept place stand in.
private enum PulledRow: Sendable {
  case answered(ProgressRow?)
  case noAnswer
}
