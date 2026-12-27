// The books on this watch (On this watch) and getting them here: a book from Continue
// listening's Download button or the phone's `book` message is queued, its item and chapters
// are read and kept for offline playback. Confirmed original files go straight to the background
// session. For the smaller watch copy, each rendition is prepared and
// polled in the FOREGROUND until each file is ready (RenditionPlan), and each ready file goes to
// the background session. With no answer, or a transfer broken, the book waits on the connection
// and asks again on a backoff while the app is in front (`DownloadWait.retryDelay`). Free space
// is checked first: the remaining files plus 200 MB (decision 8). Books are removed by hand.
import Foundation

/// A book's item and chapters, kept for offline playback (items/).
struct ItemCache: Codable, Equatable {
  var book: Book
  var chapters: ChaptersResponse?
  /// The server's place when the download started (the phone's keepServerPlace): what an
  /// offline first play opens at when Continue listening does not list the book.
  var serverPlace: ProgressRow?

  static func load(_ ref: BookRef) -> ItemCache? { JSONFile<ItemCache>(url: Files.item(ref)).read() }
  func save(_ ref: BookRef) { JSONFile<ItemCache>(url: Files.item(ref)).write(self) }
  /// Take a fresh read's title and author, keeping the downloaded files, chapter offsets and
  /// server place: the audio on the watch is still the one they describe after a server retag.
  /// Read after the request, as a download may have saved chapters and a place meanwhile; a cache
  /// that cannot be read is left alone.
  static func refreshTitle(_ ref: BookRef, from item: Book) {
    let file = JSONFile<ItemCache>(url: Files.item(ref))
    switch file.load() {
    case .value(var kept):
      guard let next = TitleRefresh.of(title: kept.book.title, author: kept.book.author, fresh: item) else { return }
      kept.book.title = next.title
      kept.book.author = next.author
      file.write(kept)
    case .missing:
      file.write(ItemCache(book: item))
    case .unreadable, .corrupt:
      break
    }
  }
  var timeline: Timeline { Timeline(book: book, chapters: chapters) }
}

@MainActor
final class DownloadManager: ObservableObject {
  /// A staged file this old has lost its event.
  private static let STAGING_KEEP: TimeInterval = 10 * 60
  /// An index that could not be decoded, kept beside it (Storage/Files.swift).
  private static let ASIDE_PREFIX = "downloads-unread-"

  @Published private(set) var records: [DownloadRecord]
  /// How far each book downloading has come, 0...99 by audio time (`DownloadProgress.percent`),
  /// by book key, never behind the record's `reached`. The bytes in flight are in memory: a
  /// suspended app hears of a file only when it lands.
  @Published private(set) var percents: [String: Int] = [:]
  /// False when the last write of the index failed (a full disk): `records` would not survive a kill.
  private(set) var indexSaved = true
  /// False until the index has been read (`reload`): before the watch's first unlock it can't be,
  /// and until it is nothing is written over it and the phone is told nothing of the books.
  private(set) var loaded = false
  /// Every book was removed while the index was unread (`removeAll`: the account was left), so the
  /// books it holds are that account's: dropped when it reads, never joined (fe#323). In memory
  /// only, so `removeAll` removes the index itself when it can.
  private var clearOnRead = false
  private var deferred = DeferredDownloadEvents()
  /// The files handed to or found in the background session (`DownloadTaskTag`), each with the
  /// system task: a refusal or break rejected for a replaced token
  /// (`DownloadEvent.applies`) still ends its own hand-off, never a newer run's of the same file.
  private var handedOff: [DownloadTaskTag: URLSessionTask] = [:]
  private var requeue = DownloadRequeue()
  private var pendingChecks: [DownloadAddressCheck] = []
  private var listing: Task<Void, Never>?
  var holds: (String) -> Bool = { _ in false }

  private let index = JSONFile<[DownloadRecord]>(url: Files.downloadsIndex)
  /// The client for the account's current address, nil when signed out and while no address has
  /// answered as the account's server (`AppModel.client`).
  var client: () -> APIClient? = { nil }
  /// The same, after waiting for the pick; throws why there is none (`AppModel.serverClient`).
  var serverClient: () async throws -> APIClient? = { nil }
  /// Told an address that no longer answers as the account's server.
  var unreachable: (String) -> Void = { _ in }
  var disproved: (String) -> Void = { _ in }
  var account: () -> Account? = { nil }
  /// Told whenever the list changes (watch-state).
  var onChange: (() -> Void)?
  /// Removing the book that is playing stops it first and closes its span, and its place goes. Not
  /// asked as the account leaves (`removeAll`), where every place and record goes at once.
  var willRemove: ((BookRef) -> Void)?

  /// Whether the app is in the foreground: the rendition polling runs only then. False until it
  /// first gets there (a launch for a background wake polls nothing).
  private(set) var active = false
  private var working: [String: Task<Void, Never>] = [:]
  /// Which run `working` holds per book.
  private var runs: [String: UUID] = [:]
  private let resumes = DownloadResumeStore(directory: Files.resumeData, sha256: Files.sha256)
  /// The share of each file in flight that has come (0...1), by book key, then by the file's path.
  private var fractions: [String: [String: Double]] = [:]
  /// The files the server last said were ready, by book key (the phone's "n of m files").
  private var serverReady: [String: Set<String>] = [:]
  /// One tokenless reachability check for all idle downloads while the watch app is open.
  private var probe: Task<Void, Never>?
  private var missedProbes = 0
  /// Whether the scheduled `probe` is for a book waiting on the connection (`DownloadProbe.replaces`).
  private var probeWaiting = false
  /// The files whose transfer broke since the server last answered, by book key: until each is
  /// handed over again (or lands), another file landing is no sign the connection is back.
  private var broken: [String: Set<String>] = [:]

  init() {
    records = []
    reload()
    BackgroundDownloads.shared.handler = { [weak self] e, task in self?.handle(e, from: task) }
  }

  /// Read the index, until it has been: at launch, and again once the watch is unlocked
  /// (`AppModel.catchUp`). One that can't be read yet (locked before the first unlock) is left as
  /// it is; one that does not decode is moved aside (`downloads-unread-*.json`, never written over,
  /// as the outbox does) and the watch starts with no books. One that can't be moved either is
  /// still not read: nothing is written over it, and the next `reload` tries again. When every book
  /// was removed meanwhile (an account left), the books it holds go, files and all
  /// (`DownloadIndexJoin`).
  func reload() {
    guard !loaded else { return }
    // Nothing is queued before it reads (no account is read either), but a record that was is kept.
    var kept: [DownloadRecord] = []
    var dropped: [DownloadRecord] = []
    switch index.load() {
    case .unreadable: return
    case .value(let read):
      kept = read
      (records, dropped) = DownloadIndexJoin.join(kept: read, since: records, forgotten: clearOnRead)
    case .corrupt:
      guard index.moveAside(prefix: Self.ASIDE_PREFIX) else { return }
      resumes.removeAll()
    case .missing: break
    }
    let owners = clearOnRead ? [] : Set(kept.map(\.id))
    loaded = true
    clearOnRead = false
    for r in dropped {
      // The same book queued again since keeps its tasks (the left one's were cancelled as it
      // left, `removeAll`) and item cache: only the left one's folder goes.
      if records.contains(where: { $0.id == r.id }) {
        try? FileManager.default.removeItem(at: folder(of: r))
      } else {
        discard(r)
      }
    }
    // Retry an interrupted cleanup on later launches as long as the set-aside index exists.
    if !JSONFile<[DownloadRecord]>.asideFiles(prefix: Self.ASIDE_PREFIX, in: Files.root).isEmpty {
      DownloadIndexJoin.removeOrphans(in: Files.downloads, keeping: Set(records.map(\.folder)))
    }
    indexSaved = records == kept || index.write(records)
    for (event, task) in deferred.take(ownedBy: owners) { handle(event, from: task) }
    for r in records { refreshPercent(r.id) }
    onChange?()
    if active { resumeAll() }
  }

  func record(_ ref: BookRef) -> DownloadRecord? { records.first { $0.ref == ref } }

  /// A fresh read's title and author for the book's record (Continue listening's daily read and
  /// Refresh, fe#217), so On this watch, the next play and the phone's list follow a retag too.
  /// Its files, state and place stay as they are; an unchanged title writes nothing.
  func refreshTitle(_ ref: BookRef, from item: Book) {
    guard let r = record(ref), let next = TitleRefresh.of(title: r.title, author: r.author, fresh: item) else { return }
    update(r.id) { rec in
      rec.title = next.title
      rec.author = next.author
    }
  }

  private func update(_ key: String, _ change: (inout DownloadRecord) -> Void) {
    guard let i = records.firstIndex(where: { $0.id == key }) else { return }
    change(&records[i])
    if records[i].state == .ready {
      // Nothing of it is on its way any more.
      fractions[key] = nil
      serverReady[key] = nil
    }
    refreshPercent(key)
    save()
  }

  private func save(notify: Bool = true) {
    indexSaved = writeIndex()
    if notify { onChange?() }
  }

  /// Never over an index not read yet: a record there would be lost.
  private func writeIndex() -> Bool {
    loaded && index.write(records)
  }

  func folder(of r: DownloadRecord) -> URL {
    Files.downloads.appendingPathComponent(r.folder, isDirectory: true)
  }

  /// A downloaded file's location, for the player.
  func localURL(_ r: DownloadRecord, file: DownloadedFile) -> URL {
    folder(of: r).appendingPathComponent(file.local)
  }

  // MARK: - Queueing

  /// Queue a book (the Download button, the phone's `book`, asked for at `askedAt`, else now). A
  /// failed one is tried again, as asked for now; one already here or on its way is left alone.
  func enqueue(_ ref: BookRef, title: String, author: String?, askedAt: Date? = nil, originalFilesSha256: String? = nil) {
    if let r = record(ref) {
      guard r.state == .failed else { return }
      stopWork(r.id)
      let retry = r.retried(at: askedAt ?? Date(), originalFilesSha256: originalFilesSha256)
      if retry.taskFolder != r.taskFolder { dropTransfers(r) }
      update(r.id) { $0 = retry }
    } else {
      let folder = UUID().uuidString
      records.append(DownloadRecord(ref: ref, title: title, author: author, folder: folder, state: .queued,
                                    addedAt: askedAt ?? Date(), originalFilesSha256: originalFilesSha256,
                                    taskFolder: folder))
      save()
    }
    process(ref.key)
  }

  /// The phone asked for a book already here (`HeldBooks.settle`): its copy counts as added then, so
  /// a `remove` asked before this Send leaves it, and the phone sees the copy it sent. Never earlier.
  /// Saved without `onChange`: the caller is publishing.
  func noteAsked(_ ref: BookRef, at askedAt: Date) {
    guard let i = records.firstIndex(where: { $0.ref == ref }), records[i].addedAt < askedAt else { return }
    records[i].addedAt = askedAt
    save(notify: false)
  }

  /// The server answered the phone wake's prepare request for this queued copy.
  func applyWakePreparation(_ r: DownloadRecord, state: WatchStateBook.State) {
    if state == .failed {
      fail(r.id, RenditionPlan.message(.failed(retryAfter: nil)) ?? "")
    } else {
      update(r.id) { $0.state = state }
    }
  }

  /// The app came to the foreground (or signed in): carry on with every book not done.
  func resumeAll() {
    active = true
    if loaded { sweepStaging(olderThan: Self.STAGING_KEEP) }
    for r in records where r.wantsWork && DownloadWait(message: r.message) != .connection { process(r.id) }
    scheduleProbe(resuming: true)
  }

  /// The app went to the background: the polling stops (the background session goes on).
  func pause() {
    active = false
    for t in working.values { t.cancel() }
    working = [:]
    runs = [:]
    stopProbe()
  }

  /// Remove a book from the watch (its files, its record, its tasks).
  func remove(_ ref: BookRef) {
    guard let r = record(ref) else { return }
    willRemove?(ref)
    drop(r)
  }

  /// A book's record goes with everything of it.
  private func drop(_ r: DownloadRecord) {
    discard(r)
    records.removeAll { $0.id == r.id }
    save()
  }

  /// Everything of a book on the watch but its record: its run, its tasks, its files, its item cache.
  private func discard(_ r: DownloadRecord) {
    stopWork(r.id)
    requeue.drop(r.id)
    dropTransfers(r)
    percents[r.id] = nil
    try? FileManager.default.removeItem(at: Files.item(r.ref))
  }

  /// A copy's transfers and landed files, gone.
  private func dropTransfers(_ r: DownloadRecord) {
    broken[r.id] = nil
    BackgroundDownloads.shared.cancel(book: r.id, folder: r.taskFolder)
    // A cancelled task brings no event: forget its hand-off and resume data here, or the same
    // book downloaded again would skip those files (and resume with this sign-in's request).
    for f in r.files {
      let k = r.tag(for: f.path)
      handedOff[k] = nil
      resumes.remove(k)
    }
    fractions[r.id] = nil
    serverReady[r.id] = nil
    try? FileManager.default.removeItem(at: folder(of: r))
  }

  /// The server's file list changed. Read the item afresh on retry and keep a late transfer
  /// from the discarded list from landing in the new one.
  private func forgetFiles(_ r: DownloadRecord, _ message: String) {
    stopWork(r.id)
    dropTransfers(r)
    update(r.id) { $0.forgetFiles() }
    fail(r.id, message)
  }

  /// Remove every book (the account left). Every transfer is that account's, also one of a book no
  /// record here names (the index unread): left going, it would land under the same book queued by
  /// the next account. With the index unread, what it holds is that account's too: it goes now with
  /// every folder, so a kill before it reads brings none of it back. One that can't be removed
  /// either is dropped once it reads (`reload`).
  func removeAll() {
    stopProbe()
    // A listing still under way takes back nothing for the account that left.
    requeue = DownloadRequeue()
    pendingChecks.removeAll()
    resumes.removeAll()
    for r in records { drop(r) }
    BackgroundDownloads.shared.cancelAll()
    if !loaded {
      _ = deferred.take(ownedBy: [])
      clearOnRead = true
      index.write(nil)
      // What is in the directory, not the directory: it is made once, kept out of the backup.
      let fm = FileManager.default
      for url in (try? fm.contentsOfDirectory(at: Files.downloads, includingPropertiesForKeys: nil)) ?? [] {
        try? fm.removeItem(at: url)
      }
      reload()
    }
    sweepStaging(olderThan: 0)
  }

  /// Take back known tasks at a disproved address immediately, then check tasks restored by watchOS
  /// from a previous launch. A pick that landed hands over again what was taken back.
  func checkTransfers(_ check: DownloadAddressCheck) {
    if case .disproved = check { reconcile(handedOff.map { ($0.key, $0.value) }, against: [check]) }
    // A pick landing while the system's tasks are listed hands over again once they are reconciled:
    // what the listing takes back would otherwise wait for the next pick.
    if listing == nil, case .picked = check {
      if client() != nil { resumeWithdrawn() }
      return
    }
    pendingChecks.append(check)
    guard listing == nil else { return }
    listing = Task {
      let tasks = await BackgroundDownloads.shared.inFlight()
      reconcile(tasks, against: pendingChecks)
      let picked = pendingChecks.contains { if case .picked = $0 { true } else { false } }
      pendingChecks.removeAll()
      listing = nil
      if picked, client() != nil { resumeWithdrawn() }
    }
  }

  private func reconcile(_ tasks: [(DownloadTaskTag, URLSessionTask)], against checks: [DownloadAddressCheck]) {
    var withdrawn: [DownloadTaskTag] = []
    var requeued = false
    for (tag, task) in tasks {
      let base = APIClient.base(of: task.originalRequest?.url)
      guard checks.contains(where: { $0.takesBack(base) }) else { continue }
      // An older duplicate of a newer hand-off: it goes, and the book's run and newer transfer stay.
      if let newer = handedOff[tag], newer.taskIdentifier != task.taskIdentifier {
        task.retire()
        continue
      }
      guard requeue.withdraw(task, tag: tag) else { continue }
      requeued = true
      handedOff[tag] = nil
      resumes.remove(tag)
      // Another copy's task leaves this copy's share of the same path alone.
      guard let r = records.first(where: { $0.id == tag.book }), tag == r.tag(for: tag.path),
        r.files.contains(where: { $0.path == tag.path && !$0.done })
      else { continue }
      if r.wantsWork { stopWork(tag.book) }
      withdrawn.append(tag)
    }
    // A failed book keeps saying why; Try again starts the file at byte zero too.
    restart(withdrawn) { if $0.wantsWork { $0.message = DownloadWait.connection.message } }
    // Also when only another copy's or a landed file's task went: its book now waits for the requeue
    // (`process`), which the probe hands over again once the server answers.
    if requeued { scheduleProbe() }
  }

  /// Files whose transfer begins again at byte zero (taken back, refused, broken with nothing to resume
  /// from, cancelled for another address or token, or handed over again without usable resume data):
  /// their shares go, and so does the furthest each book got (`reached`), which counted them, so its
  /// row says what is still held. One save a book; another copy's tag is no file of this copy's.
  private func restart(_ tags: [DownloadTaskTag], _ change: (inout DownloadRecord) -> Void = { _ in }) {
    let mine = tags.filter { tag in records.first { $0.id == tag.book }?.tag(for: tag.path) == tag }
    for tag in mine { fractions[tag.book]?[tag.path] = nil }
    for key in Set(mine.map(\.book)) {
      update(key) {
        $0.reached = nil
        change(&$0)
      }
    }
  }

  private func resumeWithdrawn() {
    guard active else { return }
    for key in requeue.ready() { process(key) }
  }

  /// The account's token was replaced (a Send again that exchanged, `AppModel.signIn`) and the old
  /// one ends on the server next: nothing goes on with it. A transfer the system has yet to begin
  /// or tries again after that, or a run's request still on its way, would be refused 401 and fail
  /// its book as signed out. The runs start again, and hand those files over with the token kept now
  /// (in the background there is no run: at the next foreground, `resumeAll`). A book already failed
  /// as signed out (a `book` handled before its `pair`, tried with the revoked token) is queued again.
  func tokenReplaced() async {
    stopProbe()
    // Also those whose broken transfer has already left the session.
    resumes.removeAll()
    handedOff.removeAll() // The next run reattaches to the session's surviving tasks.
    for key in Array(working.keys) { stopWork(key) }
    // A cancelled task brings no event (as in `startFile`). Its hand-off went above: one noted
    // during the await is a new run's transfer with the token kept now.
    restart(await BackgroundDownloads.shared.cancel(notSending: APIClient.authorization(for: Keychain.token())))
    for r in records where r.state == .failed && RenditionPlan.resumesWithNewToken(r.message) {
      update(r.id) {
        $0.state = .queued
        $0.message = nil
      }
    }
    guard active else { return }
    for r in records where r.wantsWork { process(r.id) }
  }

  /// A staged file whose event never came (a kill just after the move): nothing else removes it.
  /// Not at launch: an event still on its way holds a staged file.
  private func sweepStaging(olderThan age: TimeInterval) {
    let fm = FileManager.default
    let key = URLResourceKey.contentModificationDateKey
    let files = (try? fm.contentsOfDirectory(at: Files.staging, includingPropertiesForKeys: [key])) ?? []
    for file in files {
      let written = (try? file.resourceValues(forKeys: [key]).contentModificationDate) ?? .distantPast
      if Date().timeIntervalSince(written) >= age { try? fm.removeItem(at: file) }
    }
  }

  // MARK: - Preparing

  /// Cancel a book's run (a new one may start at once: `process` skips a book with one).
  private func stopWork(_ key: String) {
    working[key]?.cancel()
    working[key] = nil
    runs[key] = nil
  }

  /// Start a book's run (`after` seconds from now: a `rendition_pending` refusal's wait), unless
  /// it has one.
  private func process(_ key: String, after wait: TimeInterval = 0) {
    guard loaded, active, working[key] == nil, !requeue.waiting(key) else { return }
    let run = UUID()
    runs[key] = run
    working[key] = Task { [weak self] in
      if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
      // Cancelled while it waited: whoever cancelled it has cleared its entries.
      if Task.isCancelled { return }
      await self?.run(key)
      // Only this run's own entry: a retry may have started the next one already.
      guard let self, self.runs[key] == run else { return }
      self.working[key] = nil
      self.runs[key] = nil
      self.scheduleProbe()
    }
  }

  private func fail(_ key: String, _ message: String) {
    update(key) {
      $0.state = .failed
      $0.message = message
    }
  }

  /// Read for every request: a run can outlast the pick it began on (the watch left home), and
  /// the token must not go on following that address. No address answering as the account's server
  /// is no answer (the book waits on the connection). Signed out meanwhile, the run is over.
  private func current() async throws -> APIClient {
    guard let api = try await serverClient() else { throw CancellationError() }
    return api
  }

  private func run(_ key: String) async {
    // Ready, or failed (Try again queues it), since the run was asked for: nothing to do.
    guard let r0 = records.first(where: { $0.id == key }), r0.wantsWork, account() != nil else { return }
    let ref = r0.ref
    // A wait stays until the server answers (`DownloadWait.ends`).
    if !r0.isOriginal, r0.files.isEmpty || r0.state == .queued, r0.state != .preparing {
      update(key) { $0.state = .preparing }
    }
    do {
      // The item and chapters first: the timeline orders the files and lasts offline.
      if records.first(where: { $0.id == key })?.files.isEmpty ?? true {
        let book = try await current().item(ref)
        // Kept as "no chapters", a passing failure would stay in the book's timeline for good.
        let chapters: ChaptersResponse?
        do {
          chapters = try await current().chapters(ref)
        } catch let e as APIError where RenditionPlan.meansNoChapters(e) {
          chapters = nil
        }
        let serverPlace = try? await current().progress(ref)
        try Task.checkCancellation()
        let cache = ItemCache(book: book, chapters: chapters, serverPlace: serverPlace)
        cache.save(ref)
        let timeline = cache.timeline
        let sizes = RenditionPlan.originalSizes(book: book, files: timeline.files, approved: r0.originalFilesSha256,
                                               sha256: Files.sha256)
        update(key) { rec in
          if let next = TitleRefresh.of(title: rec.title, author: rec.author, fresh: book) {
            rec.title = next.title
            rec.author = next.author
          }
          if sizes == nil {
            rec.originalFilesSha256 = nil
            rec.state = .preparing
          }
          rec.files = timeline.files.enumerated().map { i, f in
            DownloadedFile(path: f.path, local: RenditionPlan.localName(index: i, path: f.path, original: sizes != nil),
                           bytes: nil, done: false, duration: f.duration, originalBytes: sizes?[i])
          }
          rec.reached = nil
        }
      }
      guard let copy = record(ref) else { return }
      if let originals = copy.originalDownloads {
        guard checkSpace(key, originals) else { return }
        serverAnswered(key)
        try await transfer(key, files: originals)
        markIfDone(key)
        return
      }
      var answer = try await current().prepareRenditions(ref)
      try Task.checkCancellation()
      guard checkSpace(key, answer.files) else { return }
      while !Task.isCancelled {
        serverAnswered(key)
        guard answerCovers(key, answer) else { return }
        let step = RenditionPlan.step(answer)
        try await transfer(key, files: step.ready)
        switch step.action {
        case .done:
          markIfDone(key)
          return
        case .failed:
          fail(key, RenditionPlan.message(.failed(retryAfter: nil)) ?? "")
          return
        case .poll(let after):
          try await Task.sleep(for: .seconds(after))
          answer = try await current().renditionStatus(ref)
        case .prepareAgain(let after):
          try await Task.sleep(for: .seconds(after))
          answer = try await current().prepareRenditions(ref)
        }
      }
    } catch let e where e is CancellationError || Task.isCancelled {
      // Backgrounded (or removed): carried on at the next foreground. A cancelled request
      // throws URLError(.cancelled), not CancellationError.
    } catch {
      switch RenditionPlan.trouble(error) {
      case .refused(.retry(let after)):
        update(key) { $0.message = DownloadWait.server.message }
        try? await Task.sleep(for: .seconds(after))
        if !Task.isCancelled {
          // This run is the one in `working`: clear it so the next can start.
          working[key] = nil
          runs[key] = nil
          process(key)
        }
      case .refused(let refusal):
        if let message = RenditionPlan.message(refusal) { fail(key, message) }
      case .unreadable:
        // The server answered: waiting on the connection would ask it again every minute for good.
        fail(key, RenditionPlan.UNREADABLE)
      case .noAnswer:
        // The book waits on the connection, and the next try starts when this run ends.
        waitOnConnection(key)
      }
    }
  }

  /// An answer that does not hold the book's files can never finish: the book changed on the
  /// server since its item was read. Try again reads the item afresh.
  private func answerCovers(_ key: String, _ answer: RenditionsAnswer) -> Bool {
    guard let r = records.first(where: { $0.id == key }) else { return false }
    if RenditionPlan.covers(answer, wanted: r.files.map(\.path)) { return true }
    forgetFiles(r, "This book changed on the server. Try again.")
    return false
  }

  /// Refuse a book that would not leave 200 MB free. Only for what is still to come: a file
  /// landed or already with the session (its bytes are noted when handed over) has its space.
  private func checkSpace(_ key: String, _ files: [RenditionFile]) -> Bool {
    guard let r = records.first(where: { $0.id == key }), let free = Files.freeBytes() else { return true }
    let handed = Set(r.files.filter { $0.done || $0.bytes != nil }.map(\.path))
    let durations = ItemCache.load(r.ref).map { cache in
      Dictionary(cache.timeline.files.map { ($0.path, $0.duration) }, uniquingKeysWith: { a, _ in a })
    } ?? [:]
    let needed = RenditionPlan.neededBytes(files.filter { !handed.contains($0.path) }, durations: durations)
    if RenditionPlan.fits(needed: needed, free: free) { return true }
    fail(key, "Not enough space on this watch: it needs \(Labels.bytes(needed)) and keeps \(Labels.bytes(RenditionPlan.HEADROOM_BYTES)) free; \(Labels.bytes(free)) is free.")
    return false
  }

  private func transfer(_ key: String, files: [RenditionFile]) async throws {
    noteServerReady(key, files)
    guard !files.isEmpty else { return }
    let api = try await current()
    // Drain checks of the previous tasks before handing over a replacement at a freshly proven base.
    while let listing { await listing.value }
    // Listed after them: a task they took back is no transfer to keep. A duplicate a previous launch
    // left goes (its events are dropped, `handle`), the one handed over kept when either is.
    var inFlight: [DownloadTaskTag: URLSessionTask] = [:]
    for (tag, task) in await BackgroundDownloads.shared.inFlight() where task.taskDescription != nil {
      guard let other = inFlight[tag] else {
        inFlight[tag] = task
        continue
      }
      let keep = handedOff[tag]?.taskIdentifier == task.taskIdentifier ? task : other
      (keep === task ? other : task).retire()
      inFlight[tag] = keep
    }
    try Task.checkCancellation()
    guard holds(api.base) else { throw URLError(.cannotConnectToHost) }
    for file in files { try startFile(key, file, api: api, inFlight: inFlight) }
  }

  private func startFile(_ key: String, _ file: RenditionFile, api: APIClient, inFlight: [DownloadTaskTag: URLSessionTask]) throws {
    guard let r = records.first(where: { $0.id == key }),
          let f = r.files.first(where: { $0.path == file.path }), !f.done
    else { return }
    let tag = r.tag(for: file.path)
    let request = try api.audioDownload(libraryId: r.ref.libraryId, file: file.path, original: r.isOriginal)
    if let task = inFlight[tag] {
      let auth = "Authorization"
      // An address with no live proof now (asked in vain, or not asked since) keeps its transfer: only
      // evidence takes one back (`DownloadAddressCheck`, fe#568).
      let keeps = RenditionPlan.keepsTransfer(
        url: task.originalRequest?.url?.absoluteString, authorization: task.originalRequest?.value(forHTTPHeaderField: auth),
        wantedURL: request.url?.absoluteString, wantedAuthorization: request.value(forHTTPHeaderField: auth),
        first: account().flatMap { AddressPicker.candidates(serverURL: $0.serverURL, addresses: $0.addresses).first })
      if keeps {
        handedOff[tag] = task
        if r.state != .downloading { update(key) { $0.state = .downloading } }
        return
      }
      task.retire()
      handedOff[tag] = nil
      resumes.remove(tag)
      restart([tag])
    } else if handedOff[tag] != nil {
      return
    }
    // Taken before the file's new size is saved: a changed file's resume data is dropped.
    let resume = resumes.take(tag, previousBytes: f.bytes, expectedBytes: file.bytes)
    update(key) { rec in
      rec.state = .downloading
      if let i = rec.files.firstIndex(where: { $0.path == file.path }) { rec.files[i].bytes = file.bytes }
    }
    let started = BackgroundDownloads.shared.start(request, tag: tag, expectedBytes: file.bytes, resumeData: resume)
    handedOff[tag] = started.task
    // Begun at byte zero after a transfer of it before (its resume data dropped for a changed size, or
    // made for another address or token): what that one brought no longer counts.
    if !started.resumed, f.bytes != nil || fractions[key]?[file.path] != nil { restart([tag]) }
  }

  private func markIfDone(_ key: String) {
    update(key) { $0.readyIfDone() }
  }

  // MARK: - The background session's events

  /// `asked`: whose a 401 is has been asked (below).
  private func handle(_ e: DownloadEvent, from task: URLSessionTask? = nil, asked: Bool = false) {
    if let task, task.taskDescription == nil || handedOff[e.tag].map({ $0.taskIdentifier != task.taskIdentifier }) == true {
      if case .finished(_, let staged) = e { try? FileManager.default.removeItem(at: staged) }
      return
    }
    if !loaded {
      deferred.hold(e, from: task)
      reload()
      return
    }
    // A late event from a removed copy must never install the other quality's bytes.
    let tag = e.tag
    guard let r = records.first(where: { $0.id == tag.book }), tag == r.tag(for: tag.path),
          let i = r.files.firstIndex(where: { $0.path == tag.path && !$0.done }) else {
      if case .finished(_, let staged) = e { try? FileManager.default.removeItem(at: staged) }
      return
    }
    // At first unlock a delegate event can read the index before AppModel has restored its client.
    guard e.applies(currentAuthorization: APIClient.authorization(for: Keychain.token())) else {
      // Its own hand-off ends with it, so the file is handed over again (with the token kept now);
      // a newer run's hand-off of the same file stays.
      if let prior = handedOff[tag], BackgroundDownloads.authorization(of: prior) == e.authorization {
        handedOff[tag] = nil
        process(tag.book)
      }
      return
    }
    if case .refused(_, let error, _, let base) = e, DownloadEvent.asks(error.status), !asked {
      // Another server may hold the address since the file was handed over (fe#560): its 401 signs no
      // one out, and its other 4xx fails no book (fe#568). The hand-off stays while it is asked, so
      // no run starts the file.
      let serverId = account()?.serverId
      Task {
        var answer: ServerAnswer?
        // Asked after the refusal, never joined to an ask already under way: an answer from before it
        // (another network) would say nothing of who refused.
        if let base { answer = await APIClient.patientProbe(base) }
        let settled = e.settled(answered: base.flatMap { answer?.serverId(at: $0) }, serverId: serverId)
        if let task, task.taskDescription == nil { return }
        // Asked for the account read before the ask: another's since says nothing of its addresses.
        if let base, case .failed = settled, account()?.serverId == serverId {
          // Another box answered there: no token goes there, and its transfers go. No answer, or this
          // server's own at its https: only the proof ends.
          if ServerAnswer.disproves(answer, serverId: serverId) { disproved(base) } else { unreachable(base) }
        }
        handle(settled, from: task, asked: true)
      }
      return
    }
    switch e {
    case .finished(_, let staged):
      handedOff[tag] = nil
      resumes.remove(tag)
      let dest = localURL(r, file: r.files[i])
      try? FileManager.default.createDirectory(at: folder(of: r), withIntermediateDirectories: true)
      try? FileManager.default.removeItem(at: dest)
      do {
        try FileManager.default.moveItem(at: staged, to: dest)
        let size = Files.size(of: dest)
        fractions[tag.book]?[tag.path] = nil
        // A file landing ends a wait on the connection only when no other file's transfer is
        // still broken: its last bytes may have been on the wire when the server went away.
        broken[tag.book]?.remove(tag.path)
        let whole = broken[tag.book]?.isEmpty ?? true
        // Ready in the same change when it was the last: the phone is never told of a book still
        // downloading with every file here.
        update(tag.book) {
          $0.files[i].done = true
          $0.files[i].bytes = size
          if whole { $0.endWait(.landed) }
          $0.readyIfDone()
        }
      } catch {
        try? FileManager.default.removeItem(at: staged)
        fail(tag.book, "The watch could not keep a file of this book.")
      }
    case .refused(_, let error, _, _):
      handedOff[tag] = nil
      resumes.remove(tag)
      restart([tag])
      let refusal = RenditionPlan.refusal(error)
      if case .retry(let after) = refusal {
        // Not ready after all (`rendition_pending`): poll again, after the server's wait (the
        // next answer can say ready at once, and refuse again). Until then it is not one of the
        // files ready, nor with the session (its bytes are noted again when it is handed over).
        stopWork(tag.book)
        serverReady[tag.book]?.remove(tag.path)
        update(tag.book) { r in
          r.state = r.isOriginal ? .downloading : .preparing
          if let i = r.files.firstIndex(where: { $0.path == tag.path && !$0.done }) { r.files[i].bytes = nil }
        }
        process(tag.book, after: after)
      } else if let message = RenditionPlan.message(refusal) {
        if RenditionPlan.forgetsFiles(after: refusal, original: r.isOriginal) {
          forgetFiles(r, message)
        } else {
          fail(tag.book, message)
        }
      }
    case .failed(_, let data, _):
      handedOff[tag] = nil
      if !resumes.save(data, for: tag) { restart([tag]) }
      // A failed book keeps saying why.
      guard r.state != .failed else { return }
      broken[tag.book, default: []].insert(tag.path)
      waitOnConnection(tag.book)
    case .progress(_, let fraction):
      // No sign the server answers (`DownloadWait.ends`): a wait stays.
      fractions[tag.book, default: [:]][tag.path] = fraction
      // Kept with the index at each step, so the next launch starts from it.
      if refreshPercent(tag.book) { save() }
    }
  }

  // MARK: - How far a book has come (watch-state, Home)

  /// The server answered this book's renditions request. The run can hand broken files over again.
  private func serverAnswered(_ key: String) {
    // This run hands over again the files whose transfer broke.
    broken[key] = nil
    guard let r = records.first(where: { $0.id == key }), DownloadWait(message: r.message) != nil else { return }
    update(key) { $0.endWait(.answered) }
  }

  private func waitOnConnection(_ key: String) {
    guard let r = records.first(where: { $0.id == key }), r.wantsWork else { return }
    if r.message != DownloadWait.connection.message { update(key) { $0.message = DownloadWait.connection.message } }
    scheduleProbe()
  }

  private func probeWork(_ r: DownloadRecord) -> DownloadProbe? {
    guard working[r.id] == nil else { return nil }
    if requeue.waiting(r.id), r.wantsWork { return .retry }
    let allHanded = !r.files.isEmpty && r.files.allSatisfy {
      $0.done || handedOff[r.tag(for: $0.path)] != nil
    }
    return DownloadProbe(state: r.state, waiting: DownloadWait(message: r.message), allHanded: allHanded)
  }

  private func stopProbe() {
    probe?.cancel()
    probe = nil
    missedProbes = 0
  }

  private func scheduleProbe(resuming: Bool = false) {
    guard loaded, active, account() != nil else { return }
    let copies = records.filter { probeWork($0) != nil }
    let waiting = copies.contains { requeue.waiting($0.id) || DownloadWait(message: $0.message) == .connection }
    if probe != nil {
      guard DownloadProbe.replaces(scheduledWaiting: probeWaiting, waiting: waiting, resuming: resuming) else { return }
      probe?.cancel()
      probe = nil
    }
    guard !copies.isEmpty else { missedProbes = 0; return }
    let delay = DownloadProbe.delay(waiting: waiting, missed: missedProbes, resuming: resuming)
    probeWaiting = waiting
    probe = Task {
      try? await Task.sleep(for: .seconds(delay))
      guard !Task.isCancelled else { return }
      let copies = records.filter { probeWork($0) != nil }
      if !copies.isEmpty, let owner = account() {
        // One request for every book, read against the account and address it was made for. With
        // no address answering as its server yet, the pick's own ask says (with no token too).
        let base = client()?.base
        var online = false
        if let base {
          // Patient, as for an address with none left to try: the transfers going on there are what
          // keeps a slow link busy, and no answer ends the address's proof.
          let answered = await APIClient.patientProbe(base)
          online = answered?.proven(for: owner.serverId).map { AddressPicker.sameURL($0, base) } == true
          // Another server's answer: no token goes there any more, and its transfers go (fe#560). No
          // answer, or this server's own at another base (its https), only ends the proof.
          if !online, !Task.isCancelled, account() == owner {
            if ServerAnswer.disproves(answered, serverId: owner.serverId) { disproved(base) } else { unreachable(base) }
          }
        } else {
          online = (try? await serverClient()) != nil
        }
        guard !Task.isCancelled else { return }
        missedProbes = DownloadProbe.missed(missedProbes, online: online, waiting: waiting)
        let now = client()?.base
        if online, let base, now == base, account() == owner { resumeWithdrawn() }
        if account()?.accountId == owner.accountId, base == nil || now == nil || now == base {
          for before in copies {
            guard let r = record(before.ref), r.folder == before.folder,
                  let work = probeWork(r) else { continue }
            switch work.action(online: online) {
            case .wait: waitOnConnection(r.id)
            case .retry: process(r.id) // Recheck the address and keep usable transfers.
            case .keepTransferring: break
            }
          }
        }
      }
      guard !Task.isCancelled else { return }
      probe = nil
      scheduleProbe()
    }
  }

  /// The files the server has ready now; told to the phone when they change.
  private func noteServerReady(_ key: String, _ ready: [RenditionFile]) {
    let paths = Set(ready.map(\.path))
    guard serverReady[key] != paths else { return }
    serverReady[key] = paths
    onChange?()
  }

  /// Work the book's percent out again (every change of its record, every chunk told); true when
  /// the step `watch-state` carries moved, which is news for the phone.
  @discardableResult
  private func refreshPercent(_ key: String) -> Bool {
    let was = percents[key]
    var now: Int?
    if let i = records.firstIndex(where: { $0.id == key }) {
      now = records[i].percent(fractions: fractions[key] ?? [:])
      if let now, records[i].reached != now { records[i].reached = now }
    }
    if now != was { percents[key] = now }
    return now.map(DownloadProgress.published) != was.map(DownloadProgress.published)
  }

  /// What `watch-state` says of a book: its stage, its size once ready, and while on its way how
  /// far it has come (fe#241: the phone's Downloads row).
  func stateBook(_ r: DownloadRecord) -> WatchStateBook {
    var b = WatchStateBook(ref: r.ref, title: r.title, state: r.state, bytes: r.state == .ready ? r.bytes : nil,
                           addedAt: r.addedAt)
    guard r.state == .preparing || r.state == .downloading else { return b }
    b.waiting = DownloadWait(message: r.message)
    guard !r.files.isEmpty else { return b }
    let handed = Set(r.files.filter { f in
      f.done || f.bytes != nil || handedOff[r.tag(for: f.path)] != nil
    }.map(\.path))
    b.filesTotal = r.files.count
    b.filesReady = DownloadProgress.filesReady(r.files.map(\.path), handed: handed, serverReady: serverReady[r.id] ?? [])
    if r.state == .downloading {
      b.progress = DownloadProgress.published(percents[r.id] ?? 0)
    }
    return b
  }
}
