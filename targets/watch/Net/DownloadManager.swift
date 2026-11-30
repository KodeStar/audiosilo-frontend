// The books on this watch (On this watch) and getting them here: a book from Continue
// listening's Download button or the phone's `book` message is queued, its item and chapters
// are read and kept (offline playback needs the timeline), its watch rendition is prepared and
// polled in the FOREGROUND until each file is ready (RenditionPlan), and each ready file goes to
// the background session. With no answer, or a transfer broken, the book waits on the connection
// and asks again on a backoff while the app is in front (`DownloadWait.retryDelay`). Free space
// is checked first: the rendition's bytes plus 200 MB (decision 8). Books are removed by hand.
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

struct DownloadedFile: Codable, Equatable {
  /// The original file's rel path (the rendition's `path`).
  var path: String
  /// Its file name in the book's folder.
  var local: String
  var bytes: Int64?
  var done: Bool
  /// Its audio seconds (the timeline's), weighing it in the book's percent; nil on a record
  /// written before 2.7.0, where every file weighs the same.
  var duration: Double? = nil
}

struct DownloadRecord: Codable, Equatable, Identifiable {
  var ref: BookRef
  var title: String
  var author: String?
  /// The book's folder under downloads/.
  var folder: String
  var state: WatchStateBook.State
  /// In play order (the timeline's), filled once the item is read.
  var files: [DownloadedFile] = []
  /// Why it failed, or what it waits for.
  var message: String?
  /// When this copy was last asked for: the phone's `asked_at` for a book it sent (a `remove` asked
  /// before it leaves it alone, `RemoveMessage.covers`), else the watch's clock. `watch-state`'s
  /// `added_at`.
  var addedAt: Date
  /// The furthest its percent has got while downloading (0...99), kept so the row never says less
  /// than it did: a launch has lost the bytes in flight, and a transfer begun again has fewer.
  /// Nil until it downloads, and on a record written before 2.7.0.
  var reached: Int? = nil

  var id: String { ref.key }
  var doneCount: Int { files.filter(\.done).count }
  /// The bytes on the watch (each file's size, set when it lands).
  var bytes: Int64 { files.compactMap(\.bytes).reduce(0, +) }
  /// Neither ready nor failed: a run has work to do (a failed one waits for Try again).
  var wantsWork: Bool { state != .ready && state != .failed }

  /// The server answered or a file landed: a wait the message named is over when `sign` ends it
  /// (`DownloadWait.ends`; a failure stays).
  mutating func endWait(_ sign: DownloadWait.Sign) {
    if let wait = DownloadWait(message: message), wait.ends(by: sign) { message = nil }
  }

  /// Every file has landed: the book is ready.
  mutating func readyIfDone() {
    guard !files.isEmpty, files.allSatisfy(\.done) else { return }
    state = .ready
    message = nil
    reached = nil
  }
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
  /// The files handed to or found in the background session (`DownloadTaskTag.key`).
  private var handedOff: Set<String> = []

  private let index = JSONFile<[DownloadRecord]>(url: Files.downloadsIndex)
  /// The client for the account's current address, nil when signed out.
  var client: () -> APIClient? = { nil }
  var account: () -> Account? = { nil }
  /// Told whenever the list changes (watch-state).
  var onChange: (() -> Void)?
  /// Removing the book that is playing stops it first and closes its span.
  var willRemove: ((BookRef) -> Void)?

  /// Whether the app is in the foreground: the rendition polling runs only then. False until it
  /// first gets there (a launch for a background wake polls nothing).
  private(set) var active = false
  private var working: [String: Task<Void, Never>] = [:]
  /// Which run `working` holds per book.
  private var runs: [String: UUID] = [:]
  /// Resume data for a file whose transfer broke (`book|path`).
  private var resumeData: [String: Data] = [:]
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
    BackgroundDownloads.shared.handler = { [weak self] e in self?.handle(e) }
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
    for event in deferred.take(ownedBy: owners) { handle(event) }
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
  func enqueue(_ ref: BookRef, title: String, author: String?, askedAt: Date? = nil) {
    if let r = record(ref) {
      guard r.state == .failed else { return }
      update(r.id) {
        $0.state = .queued
        $0.message = nil
        $0.addedAt = askedAt ?? Date()
      }
    } else {
      records.append(DownloadRecord(ref: ref, title: title, author: author, folder: UUID().uuidString, state: .queued,
                                    addedAt: askedAt ?? Date()))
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
    discard(r)
    records.removeAll { $0.id == r.id }
    save()
  }

  /// Everything of a book on the watch but its record: its run, its tasks, its files, its item cache.
  private func discard(_ r: DownloadRecord) {
    stopWork(r.id)
    broken[r.id] = nil
    BackgroundDownloads.shared.cancel(book: r.id)
    // A cancelled task brings no event: forget its hand-off and resume data here, or the same
    // book downloaded again would skip those files (and resume with this sign-in's request).
    for f in r.files {
      let k = DownloadTaskTag(book: r.id, path: f.path).key
      handedOff.remove(k)
      resumeData[k] = nil
    }
    fractions[r.id] = nil
    serverReady[r.id] = nil
    percents[r.id] = nil
    try? FileManager.default.removeItem(at: folder(of: r))
    try? FileManager.default.removeItem(at: Files.item(r.ref))
  }

  /// Remove every book (the account left). Every transfer is that account's, also one of a book no
  /// record here names (the index unread): left going, it would land under the same book queued by
  /// the next account. With the index unread, what it holds is that account's too: it goes now with
  /// every folder, so a kill before it reads brings none of it back. One that can't be removed
  /// either is dropped once it reads (`reload`).
  func removeAll() {
    stopProbe()
    for r in records { remove(r.ref) }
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

  /// The account's token was replaced (a Send again that exchanged, `AppModel.signIn`) and the old
  /// one ends on the server next: nothing goes on with it. A transfer the system has yet to begin
  /// or tries again after that, or a run's request still on its way, would be refused 401 and fail
  /// its book as signed out. The runs start again, and hand those files over with the token kept now
  /// (in the background there is no run: at the next foreground, `resumeAll`). A book already failed
  /// as signed out (a `book` handled before its `pair`, tried with the revoked token) is queued again.
  func tokenReplaced() async {
    stopProbe()
    for key in Array(working.keys) { stopWork(key) }
    for tag in await BackgroundDownloads.shared.cancel(notSending: client()?.authorization) {
      // A cancelled task brings no event (as in `startFile`).
      handedOff.remove(tag.key)
      resumeData[tag.key] = nil
      fractions[tag.book]?[tag.path] = nil
    }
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
    guard loaded, active, working[key] == nil else { return }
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

  private func run(_ key: String) async {
    // Ready, or failed (Try again queues it), since the run was asked for: nothing to do.
    guard let r0 = records.first(where: { $0.id == key }), r0.wantsWork, client() != nil else { return }
    let ref = r0.ref
    /// Read for every request: a run can outlast the pick it began on (the watch left home), and
    /// the token must not go on following that address. Signed out meanwhile, the run is over.
    func current() throws -> APIClient {
      guard let api = client() else { throw CancellationError() }
      return api
    }
    // A wait stays until the server answers (`DownloadWait.ends`).
    if r0.files.isEmpty || r0.state == .queued, r0.state != .preparing {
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
        update(key) { rec in
          if let next = TitleRefresh.of(title: rec.title, author: rec.author, fresh: book) {
            rec.title = next.title
            rec.author = next.author
          }
          rec.files = timeline.files.enumerated().map { i, f in
            DownloadedFile(path: f.path, local: String(format: "%03d.m4a", i), bytes: nil, done: false,
                           duration: f.duration)
          }
          rec.reached = nil
        }
      }
      var answer = try await current().prepareRenditions(ref)
      try Task.checkCancellation()
      guard checkSpace(key, answer) else { return }
      while !Task.isCancelled {
        serverAnswered(key)
        guard answerCovers(key, answer) else { return }
        let step = RenditionPlan.step(answer)
        noteServerReady(key, step.ready)
        if !step.ready.isEmpty {
          // What the session carries now, a previous launch's transfers too: never handed twice.
          let inFlight = await BackgroundDownloads.shared.inFlight()
          try Task.checkCancellation()
          let api = try current()
          for f in step.ready { startFile(key, f, api: api, inFlight: inFlight) }
        }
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
    update(key) { $0.files = [] }
    fail(key, "This book changed on the server. Try again.")
    return false
  }

  /// Refuse a book that would not leave 200 MB free. Only for what is still to come: a file
  /// landed or already with the session (its bytes are noted when handed over) has its space.
  private func checkSpace(_ key: String, _ answer: RenditionsAnswer) -> Bool {
    guard let r = records.first(where: { $0.id == key }), let free = Files.freeBytes() else { return true }
    let handed = Set(r.files.filter { $0.done || $0.bytes != nil }.map(\.path))
    let durations = ItemCache.load(r.ref).map { cache in
      Dictionary(cache.timeline.files.map { ($0.path, $0.duration) }, uniquingKeysWith: { a, _ in a })
    } ?? [:]
    let needed = RenditionPlan.neededBytes(answer.files.filter { !handed.contains($0.path) }, durations: durations)
    if RenditionPlan.fits(needed: needed, free: free) { return true }
    fail(key, "Not enough space on this watch: it needs \(Labels.bytes(needed)) and keeps \(Labels.bytes(RenditionPlan.HEADROOM_BYTES)) free; \(Labels.bytes(free)) is free.")
    return false
  }

  private func startFile(_ key: String, _ file: RenditionFile, api: APIClient, inFlight: [String: URLSessionTask]) {
    guard let r = records.first(where: { $0.id == key }),
          let f = r.files.first(where: { $0.path == file.path }), !f.done
    else { return }
    let tag = DownloadTaskTag(book: key, path: file.path)
    guard let request = try? api.renditionDownload(libraryId: r.ref.libraryId, file: file.path) else { return }
    if let task = inFlight[tag.key] {
      let auth = "Authorization"
      let keeps = RenditionPlan.keepsTransfer(
        url: task.originalRequest?.url?.absoluteString, authorization: task.originalRequest?.value(forHTTPHeaderField: auth),
        wantedURL: request.url?.absoluteString, wantedAuthorization: request.value(forHTTPHeaderField: auth),
        home: account()?.addresses?.home)
      if keeps {
        handedOff.insert(tag.key)
        if r.state != .downloading { update(key) { $0.state = .downloading } }
        return
      }
      // A plain cancel brings no event (the delegate reads it as removed by hand).
      task.cancel()
      handedOff.remove(tag.key)
      resumeData[tag.key] = nil
      fractions[key]?[file.path] = nil
    } else if handedOff.contains(tag.key) {
      return
    }
    handedOff.insert(tag.key)
    update(key) { rec in
      rec.state = .downloading
      if let i = rec.files.firstIndex(where: { $0.path == file.path }) { rec.files[i].bytes = file.bytes }
    }
    BackgroundDownloads.shared.start(request, tag: tag, expectedBytes: file.bytes, resumeData: resumeData.removeValue(forKey: tag.key))
  }

  private func markIfDone(_ key: String) {
    update(key) { $0.readyIfDone() }
  }

  // MARK: - The background session's events

  private func handle(_ e: DownloadEvent) {
    if !loaded {
      deferred.hold(e)
      reload()
      return
    }
    switch e {
    case .finished(let tag, let staged):
      handedOff.remove(tag.key)
      guard let r = records.first(where: { $0.id == tag.book }),
            let i = r.files.firstIndex(where: { $0.path == tag.path })
      else {
        try? FileManager.default.removeItem(at: staged)  // removed meanwhile
        return
      }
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
    case .refused(let tag, let error):
      handedOff.remove(tag.key)
      fractions[tag.book]?[tag.path] = nil
      let refusal = RenditionPlan.refusal(error)
      if case .retry(let after) = refusal {
        // Not ready after all (`rendition_pending`): poll again, after the server's wait (the
        // next answer can say ready at once, and refuse again). Until then it is not one of the
        // files ready, nor with the session (its bytes are noted again when it is handed over).
        stopWork(tag.book)
        serverReady[tag.book]?.remove(tag.path)
        update(tag.book) { r in
          r.state = .preparing
          if let i = r.files.firstIndex(where: { $0.path == tag.path && !$0.done }) { r.files[i].bytes = nil }
        }
        process(tag.book, after: after)
      } else if let message = RenditionPlan.message(refusal) {
        fail(tag.book, message)
      }
    case .failed(let tag, let data):
      handedOff.remove(tag.key)
      guard let r = records.first(where: { $0.id == tag.book }) else { return }  // removed meanwhile
      // With no resume data the file starts again from nothing.
      if let data { resumeData[tag.key] = data } else { fractions[tag.book]?[tag.path] = nil }
      // A failed book keeps saying why.
      guard r.state != .failed else { return }
      broken[tag.book, default: []].insert(tag.path)
      waitOnConnection(tag.book)
    case .progress(let tag, let fraction):
      // No sign the server answers (`DownloadWait.ends`): a wait stays.
      guard records.contains(where: { $0.id == tag.book }) else { return }  // removed meanwhile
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
    let allHanded = !r.files.isEmpty && r.files.allSatisfy {
      $0.done || handedOff.contains(DownloadTaskTag(book: r.id, path: $0.path).key)
    }
    return DownloadProbe(state: r.state, waiting: DownloadWait(message: r.message), allHanded: allHanded)
  }

  private func stopProbe() {
    probe?.cancel()
    probe = nil
    missedProbes = 0
  }

  private func scheduleProbe(resuming: Bool = false) {
    guard loaded, active, client() != nil else { return }
    let copies = records.filter { probeWork($0) != nil }
    let waiting = copies.contains { DownloadWait(message: $0.message) == .connection }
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
      if !copies.isEmpty, let base = client()?.base, let owner = account() {
        // One request for every book, read against the account and address it was made for.
        let online = await APIClient.probeServerId(base) == owner.serverId
        guard !Task.isCancelled else { return }
        missedProbes = DownloadProbe.missed(missedProbes, online: online, waiting: waiting)
        if account()?.accountId == owner.accountId, client()?.base == base {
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
      now = percent(records[i])
      if let now, records[i].reached != now { records[i].reached = now }
    }
    if now != was { percents[key] = now }
    return now.map(DownloadProgress.published) != was.map(DownloadProgress.published)
  }

  /// A downloading book's share of its audio on the watch, nil for any other: under 100 and never
  /// behind what it reached before (`DownloadProgress.shown`).
  private func percent(_ r: DownloadRecord) -> Int? {
    guard r.state == .downloading, !r.files.isEmpty else { return nil }
    let coming = fractions[r.id] ?? [:]
    let now = DownloadProgress.percent(r.files.map { f in
      DownloadProgress.File(duration: f.duration ?? 0, done: f.done, fraction: coming[f.path] ?? 0)
    })
    return DownloadProgress.shown(now, reached: r.reached)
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
      f.done || f.bytes != nil || handedOff.contains(DownloadTaskTag(book: r.id, path: f.path).key)
    }.map(\.path))
    b.filesTotal = r.files.count
    b.filesReady = DownloadProgress.filesReady(r.files.map(\.path), handed: handed, serverReady: serverReady[r.id] ?? [])
    if r.state == .downloading {
      b.progress = DownloadProgress.published(percents[r.id] ?? 0)
    }
    return b
  }
}
