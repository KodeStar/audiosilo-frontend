// The whole-book timeline, a port of the phone's `src/playback/book-queue.ts` (CONVENTIONS.md
// "Whole-book timeline"): each distinct audio file is one track, chapters are markers laid over
// one timeline of summed file durations, and positions are whole-book seconds. Keep the two in
// step; the vectors in watch-core/Tests are book-queue.test.ts's.
import Foundation

/// Treat within 5 s of the end as finished.
let FINISHED_TOLERANCE: Double = 5

/// Default length (seconds) of the chapters made up for a long, chapterless single file.
let DEFAULT_VIRTUAL_CHAPTER_INTERVAL: Double = 30 * 60

/// One distinct audio file of a book, in play order.
struct FileSpec: Codable, Equatable, Sendable {
  var path: String
  var duration: Double
  var size: Int64
}

/// The server's file list for a book (the chapters response's, else the book's).
private func bookFileList(_ book: Book, _ chapterData: ChaptersResponse?) -> [BookFile] {
  if let files = chapterData?.files, !files.isEmpty { return files }
  return book.files ?? []
}

/// The distinct audio files of a book in play order: the explicit file list by `seq`, else the
/// files the chapters name, else the book path itself. Never a folder path.
func bookFileSpecs(_ book: Book, _ chapterData: ChaptersResponse? = nil) -> [FileSpec] {
  let files = bookFileList(book, chapterData)
  if !files.isEmpty {
    return files.enumerated()
      .sorted { $0.element.seq == $1.element.seq ? $0.offset < $1.offset : $0.element.seq < $1.element.seq }
      .map { FileSpec(path: $0.element.relPath, duration: $0.element.duration, size: $0.element.size) }
  }
  let raw = chapterData?.chapters ?? book.chapters ?? []
  if !raw.isEmpty {
    return distinctFilesFromChapters(raw).map { FileSpec(path: $0.path, duration: $0.duration, size: 0) }
  }
  return [FileSpec(path: book.relPath, duration: book.duration, size: book.size ?? 0)]
}

/// Distinct files named by the chapters, in first-seen order, each lasting its largest
/// chapter end.
private func distinctFilesFromChapters(_ chapters: [Chapter]) -> [(path: String, duration: Double)] {
  var order: [String] = []
  var durations: [String: Double] = [:]
  for ch in chapters {
    if !order.contains(ch.filePath) { order.append(ch.filePath) }
    durations[ch.filePath] = max(durations[ch.filePath] ?? 0, ch.end)
  }
  return order.map { ($0, durations[$0] ?? 0) }
}

/// The index of a chapter's file in `files`: by `file_path`, else a valid `file_index`, else -1.
private func fileIndexOf(_ files: [FileSpec], _ ch: Chapter) -> Int {
  files.firstIndex { $0.path == ch.filePath } ?? (files.indices.contains(ch.fileIndex) ? ch.fileIndex : -1)
}

/// Evenly spaced chapters for a long chapterless single file (`ceil(total / interval)` of them,
/// the last ending at `total`); `[]` below 1.5 intervals.
func synthesizeChapters(_ filePath: String, _ total: Double, _ interval: Double = DEFAULT_VIRTUAL_CHAPTER_INTERVAL)
  -> [Chapter]
{
  if interval <= 0 || total <= interval * 1.5 { return [] }
  let count = Int((total / interval).rounded(.up))
  return (0..<count).map { i in
    let start = Double(i) * interval
    return Chapter(
      index: i, title: "", fileIndex: 0, filePath: filePath, start: start,
      end: min(start + interval, total), bookOffset: start)
  }
}

/// Where a chapter ends on the book timeline (bad metadata with `end` before `start` is a
/// chapter of no length).
func chapterEndPosition(_ ch: Chapter) -> Double {
  ch.bookOffset + max(0, ch.end - ch.start)
}

/// The nearest chapter end more than `minSeconds` of wall clock ahead (the sleep timer's end of
/// chapter); nil when none is. `reachable`: only the ends it says a stop can be told at
/// (`Timeline.endsReachable`, the phone's `nextChapterEnd`).
func nextChapterEnd(_ chapters: [Chapter], _ position: Double, rate: Double, minSeconds: Double,
                    reachable: ((Chapter) -> Bool)? = nil)
  -> (chapter: Chapter, endPosition: Double, untilEnd: Double)?
{
  var nearest: (chapter: Chapter, endPosition: Double, untilEnd: Double)?
  for ch in chapters where reachable?(ch) ?? true {
    let end = chapterEndPosition(ch)
    let until = wallClockSeconds(end - position, rate: rate)
    if until > minSeconds && (nearest == nil || end < nearest!.endPosition) {
      nearest = (ch, end, until)
    }
  }
  return nearest
}

/// Content seconds as wall-clock seconds at `rate` (rate.ts's `wallClockSeconds`).
func wallClockSeconds(_ contentSeconds: Double, rate: Double) -> Double {
  rate > 0 && rate.isFinite ? contentSeconds / rate : contentSeconds
}

/// A whole-book position as (track index, seconds into it), over the tracks' `offsets`.
func locateIn(_ offsets: [Double], _ position: Double) -> (index: Int, positionInTrack: Double) {
  var index = 0
  for (i, o) in offsets.enumerated() {
    guard position >= o else { break }
    if o != offsets[index] { index = i }
  }
  let start = offsets.indices.contains(index) ? offsets[index] : 0
  return (index, max(0, position - start))
}

/// Do files share a whole-book start (one of unknown length before the next)? Then whole-book
/// seconds do not order places in different files (the phone's `hasTiedFiles`).
func hasTiedFiles(_ offsets: [Double]) -> Bool {
  offsets.indices.dropFirst().contains { offsets[$0] == offsets[$0 - 1] }
}

/// (track index, seconds into it) as a whole-book position.
func toBookPosition(_ offsets: [Double], _ index: Int, _ positionInTrack: Double) -> Double {
  (offsets.indices.contains(index) ? offsets[index] : 0) + positionInTrack
}

/// A book's playable timeline.
struct Timeline: Equatable, Sendable {
  var files: [FileSpec]
  /// Whole-book start (seconds) of each file.
  var offsets: [Double]
  /// The timeline's length: the book's, the files' summed, or the furthest chapter end.
  var total: Double
  /// The audio's own length: every file's duration summed, from the server's file list; 0 when
  /// unknown (estimated from the chapters, or a file without one). A span event's `duration`.
  var audio: Double
  var chapters: [Chapter]
  var syntheticChapters: Bool

  init(book: Book, chapters chapterData: ChaptersResponse? = nil,
       virtualChapterInterval: Double = DEFAULT_VIRTUAL_CHAPTER_INTERVAL)
  {
    let raw = chapterData?.chapters ?? book.chapters ?? []
    let specs = bookFileSpecs(book, chapterData)
    var offsets: [Double] = []
    var acc = 0.0
    for s in specs {
      offsets.append(acc)
      if s.duration > 0 { acc += s.duration }
    }
    let chapters = raw.map { ch -> Chapter in
      var c = ch
      c.fileIndex = fileIndexOf(specs, ch)
      if specs.indices.contains(c.fileIndex) { c.filePath = specs[c.fileIndex].path }
      c.bookOffset = toBookPosition(offsets, c.fileIndex, ch.start)
      return c
    }
    let furthest = chapters.reduce(0.0) { max($0, chapterEndPosition($1)) }
    let total = max(book.duration > 0 ? book.duration : 0, acc, furthest)
    let estimated = bookFileList(book, chapterData).isEmpty && !raw.isEmpty
    let audio = !estimated && specs.allSatisfy({ $0.duration > 0 }) ? acc : 0
    let synthetic =
      specs.count == 1 && chapters.count <= 1
      ? synthesizeChapters(specs[0].path, total, virtualChapterInterval) : []
    self.files = specs
    self.offsets = offsets
    self.total = total
    self.audio = audio
    self.chapters = synthetic.isEmpty ? chapters : synthetic
    self.syntheticChapters = !synthetic.isEmpty
  }

  var hasChapterChoices: Bool { chapters.count > 1 }

  /// A whole-book position as (file index, seconds into it): the first of files sharing its
  /// start, or `prefer` (the playing file) when it is one of them (the phone's `locate`).
  func locate(_ position: Double, prefer: Int? = nil) -> (index: Int, positionInTrack: Double) {
    let at = locateIn(offsets, position)
    guard let p = prefer, p > at.index, offsets.indices.contains(p), offsets[p] == offsets[at.index] else {
      return at
    }
    return (p, max(0, position - offsets[p]))
  }

  /// (file index, seconds into it) as a whole-book position.
  func bookPosition(index: Int, positionInTrack: Double) -> Double {
    toBookPosition(offsets, index, positionInTrack)
  }

  /// A file's length on the timeline (the last runs to `total`), 0 when the server lists none: a
  /// chapter end inside an unsized last file raises `total`, and is still no length of that file
  /// (the phone's `timelineLength`).
  private func lengthOf(_ i: Int) -> Double {
    guard files[i].duration > 0 else { return 0 }
    return (offsets.indices.contains(i + 1) ? offsets[i + 1] : total) - offsets[i]
  }

  /// Does every file between `a` and `b` (the later one not counted) have a known length? Then
  /// whole-book seconds order places in the two.
  private func lengthsKnownBetween(_ a: Int, _ b: Int) -> Bool {
    (min(a, b)..<max(a, b)).allSatisfy { lengthOf($0) > 0 }
  }

  /// Which chapter ends a stop can be told at by whole-book seconds from a place in file `playing`
  /// (the sleep timer's end of chapter, the phone's `endsReachableFrom`); nil for every end where
  /// files share no start. Where they do, only the end of a chapter with
  /// a length of its own, in the playing file or in a later one with every length up to it known.
  /// Any other end falls inside a file of unknown length on the whole-book timeline (or is no end:
  /// a chapter of no length there runs to its file's unknown end), and a stop there is mid-file.
  func endsReachable(from playing: Int) -> ((Chapter) -> Bool)? {
    guard hasTiedFiles(offsets) else { return nil }
    return { ch in
      ch.end > ch.start
        && (ch.fileIndex == playing
          || (ch.fileIndex > playing && lengthsKnownBetween(playing, ch.fileIndex)))
    }
  }

  /// Can the book's end be told by whole-book seconds from a place in file `index` (the phone's
  /// `bookEndReachable`)? Only with every length from that file to the last known, whether or not
  /// files share a start: with the last file's unknown, `total` is that file's start (or a chapter
  /// end inside it).
  func bookEndReachable(from index: Int) -> Bool {
    offsets.indices.contains(index) && lengthsKnownBetween(index, offsets.count)
  }

  /// Is a saved place the book's end (`Skips.atEnd`), where a load starts the book again? Read where
  /// it resumes (`resumePlace`): a place in a file of the book is at the end only when every length
  /// from that file on is known. A place in a file of unknown length runs on past the next file's
  /// start, and past the book's total, while still in that file, so its whole-book seconds never
  /// say it ended (fe#660). A place in no file of the book (a server row's, or the total this watch
  /// keeps for a finished book) goes by its whole-book seconds, except where it resumes in a file
  /// the book goes on past, or in one of unknown length that alone can hold it: in a sized file with
  /// an unsized one after it (the total is then no end), past the total where `locate` puts it in an
  /// unsized one, or short of a total that a chapter end raised past the start of an unsized last
  /// file. The phone's `queueEndsBook`. Shared cases: timeline-ties.json `resume`.
  func atEnd(position: Double, file: String?, filePos: Double?) -> Bool {
    guard let file, let filePos, filePos.isFinite, files.contains(where: { $0.path == file }) else {
      let at = locate(position)
      if offsets.indices.contains(at.index) {
        let goesOn =
          lengthOf(at.index) > 0
          ? !bookEndReachable(from: at.index)
          : position > total || (position < total && at.index == offsets.count - 1)
        if goesOn { return false }
      }
      return Skips.atEnd(position: position, total: total)
    }
    let at = resumePlace(position: position, file: file, filePos: filePos)
    return bookEndReachable(from: at.index)
      && Skips.atEnd(position: bookPosition(index: at.index, positionInTrack: at.positionInTrack), total: total)
  }

  /// How far `place` is behind `mark` in play order, seconds (negative: ahead), the phone's
  /// `placeBehind`: whole-book seconds within one file or between files whose lengths are all
  /// known; across a file of unknown length the file order alone says it (a later file is ahead,
  /// an earlier one behind). A place in no file of the book goes by whole-book seconds.
  func placeBehind(_ place: SpanEnd, _ mark: SpanEnd) -> Double {
    func index(_ e: SpanEnd) -> Int? { e.file.flatMap { f in files.firstIndex { $0.path == f } } }
    guard let p = index(place), let m = index(mark), p != m, !lengthsKnownBetween(p, m) else {
      return mark.pos - place.pos
    }
    return p > m ? -.infinity : .infinity
  }

  /// Has play gone on from `was` into a later file whose whole-book seconds are behind it (the
  /// phone's `playsOnBehind`)? Only past a file of unknown length, which plays on beyond the next
  /// file's start: `placeBehind` then reads the later file as ahead whatever its seconds. Never with
  /// every length known between the two. Shared cases: timeline-ties.json `playsOn`.
  func playsOnBehind(was: SpanEnd, here: SpanEnd) -> Bool {
    here.file != was.file && here.pos < was.pos && placeBehind(here, was) == -.infinity
  }

  /// Where a skip of `delta` seconds from `positionInTrack` of file `index` lands, in play order
  /// (the phone's `skipPlace`). Across files of known length it is the whole-book skip, held to the
  /// book's ends; a file of unknown length is never skipped over: forward the place stays in it (it
  /// plays on past the next file's start), back it stops at the start of the file after it.
  func skipPlace(index: Int, positionInTrack: Double, by delta: Double) -> (index: Int, positionInTrack: Double) {
    guard !offsets.isEmpty else { return (0, max(0, positionInTrack + delta)) }
    let last = offsets.count - 1
    var i = max(0, min(index, last))
    var at = positionInTrack + delta
    while at < 0 && i > 0 {
      let before = lengthOf(i - 1)
      if !(before > 0) { return (i, 0) }
      i -= 1
      at += before
    }
    if at < 0 { return (i, 0) }
    while i < last, lengthOf(i) > 0, at >= lengthOf(i) {
      at -= lengthOf(i)
      i += 1
    }
    let length = lengthOf(i)
    return (i, i == last && length > 0 ? min(at, length) : at)
  }

  /// A place in the book as a span end (its file and seconds in it), nil when it is not a
  /// number (an engine that reports NaN never puts one in a span).
  func spanEnd(index: Int, positionInTrack: Double) -> SpanEnd? {
    let pos = bookPosition(index: index, positionInTrack: positionInTrack)
    guard pos.isFinite, positionInTrack.isFinite else { return nil }
    let file = files.indices.contains(index) ? files[index].path : nil
    return SpanEnd(pos: max(0, pos), file: file, filePos: file == nil ? nil : max(0, positionInTrack))
  }

  /// Where a saved place resumes: in its file at its own seconds when the book still has the
  /// file (clamped to the file's length), else by the whole-book position (fe#188), in
  /// `prefer` when files share its start (`locate`).
  func resumePlace(position: Double, file: String?, filePos: Double?,
                   prefer: Int? = nil) -> (index: Int, positionInTrack: Double) {
    if let file, let filePos, filePos.isFinite, let i = files.firstIndex(where: { $0.path == file }) {
      let d = files[i].duration
      return (i, max(0, d > 0 ? min(filePos, d) : filePos))
    }
    return locate(position, prefer: prefer)
  }
}
