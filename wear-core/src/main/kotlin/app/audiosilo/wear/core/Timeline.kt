// The whole-book timeline, a port of targets/watch/Core/Timeline.swift (itself the phone's
// `src/playback/book-queue.ts`, CONVENTIONS.md "Whole-book timeline"): each distinct audio file is
// one track, chapters are markers laid over one timeline of summed file durations, and positions
// are whole-book seconds. Keep the three in step; the vectors in the tests are book-queue.test.ts's.
package app.audiosilo.wear.core

import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlinx.serialization.Serializable

/** Treat within 5 s of the end as finished. */
const val FINISHED_TOLERANCE: Double = 5.0

/** Default length (seconds) of the chapters made up for a long, chapterless single file. */
const val DEFAULT_VIRTUAL_CHAPTER_INTERVAL: Double = 30.0 * 60

/** One distinct audio file of a book, in play order. */
@Serializable data class FileSpec(val path: String, val duration: Double, val size: Long)

/** A whole-book position as a track index and the seconds into it. */
data class Located(val index: Int, val positionInTrack: Double)

/** The server's file list for a book (the chapters response's, else the book's). */
private fun bookFileList(book: Book, chapterData: ChaptersResponse?): List<BookFile> {
  val files = chapterData?.files
  if (!files.isNullOrEmpty()) return files
  return book.files ?: emptyList()
}

/**
 * The distinct audio files of a book in play order: the explicit file list by `seq`, else the
 * files the chapters name, else the book path itself. Never a folder path.
 */
fun bookFileSpecs(book: Book, chapterData: ChaptersResponse? = null): List<FileSpec> {
  val files = bookFileList(book, chapterData)
  if (files.isNotEmpty()) {
    // sortedBy is stable: equal `seq`s keep their order.
    return files.sortedBy { it.seq }.map { FileSpec(it.relPath, it.duration, it.size) }
  }
  val raw = chapterData?.chapters ?: book.chapters ?: emptyList()
  if (raw.isNotEmpty()) {
    return distinctFilesFromChapters(raw).map { FileSpec(it.first, it.second, 0) }
  }
  return listOf(FileSpec(book.relPath, book.duration, book.size ?: 0))
}

/** Distinct files named by the chapters, in first-seen order, each lasting its largest chapter end. */
private fun distinctFilesFromChapters(chapters: List<Chapter>): List<Pair<String, Double>> {
  val durations = LinkedHashMap<String, Double>()
  for (ch in chapters) durations[ch.filePath] = max(durations[ch.filePath] ?: 0.0, ch.end)
  return durations.map { it.key to it.value }
}

/** The index of a chapter's file in `files`: by `file_path`, else a valid `file_index`, else -1. */
private fun fileIndexOf(files: List<FileSpec>, ch: Chapter): Int {
  val byPath = files.indexOfFirst { it.path == ch.filePath }
  return if (byPath >= 0) byPath else if (ch.fileIndex in files.indices) ch.fileIndex else -1
}

/**
 * Evenly spaced chapters for a long chapterless single file (`ceil(total / interval)` of them, the
 * last ending at `total`); empty below 1.5 intervals.
 */
fun synthesizeChapters(
  filePath: String,
  total: Double,
  interval: Double = DEFAULT_VIRTUAL_CHAPTER_INTERVAL,
): List<Chapter> {
  if (interval <= 0 || total <= interval * 1.5) return emptyList()
  val count = ceil(total / interval).toInt()
  return (0 until count).map { i ->
    val start = i * interval
    Chapter(i, "", 0, filePath, start, min(start + interval, total), start)
  }
}

/** Where a chapter ends on the book timeline (`end` before `start` is a chapter of no length). */
fun chapterEndPosition(ch: Chapter): Double = ch.bookOffset + max(0.0, ch.end - ch.start)

/** The sleep timer's end of chapter: the chapter, its end on the timeline, wall seconds to it. */
data class ChapterEnd(val chapter: Chapter, val endPosition: Double, val untilEnd: Double)

/**
 * The nearest chapter end more than `minSeconds` of wall clock ahead; null when none is.
 * `reachable`: only the ends it says a stop can be told at (`Timeline.endsReachable`, the phone's
 * `nextChapterEnd`).
 */
fun nextChapterEnd(
  chapters: List<Chapter>,
  position: Double,
  rate: Double,
  minSeconds: Double,
  reachable: ((Chapter) -> Boolean)? = null,
): ChapterEnd? {
  var nearest: ChapterEnd? = null
  for (ch in chapters) {
    if (reachable != null && !reachable(ch)) continue
    val end = chapterEndPosition(ch)
    val until = wallClockSeconds(end - position, rate)
    if (until > minSeconds && (nearest == null || end < nearest.endPosition)) {
      nearest = ChapterEnd(ch, end, until)
    }
  }
  return nearest
}

/** Content seconds as wall-clock seconds at `rate` (rate.ts's `wallClockSeconds`). */
fun wallClockSeconds(contentSeconds: Double, rate: Double): Double =
  if (rate > 0 && rate.isFinite()) contentSeconds / rate else contentSeconds

/** A whole-book position as (track index, seconds into it), over the tracks' `offsets`. */
fun locateIn(offsets: List<Double>, position: Double): Located {
  var index = 0
  for ((i, o) in offsets.withIndex()) {
    if (!(position >= o)) break
    if (o != offsets[index]) index = i
  }
  val start = offsets.getOrNull(index) ?: 0.0
  return Located(index, max(0.0, position - start))
}

/**
 * Do files share a whole-book start (one of unknown length before the next)? Then whole-book seconds
 * do not order places in different files (the phone's `hasTiedFiles`).
 */
fun hasTiedFiles(offsets: List<Double>): Boolean = (1 until offsets.size).any { offsets[it] == offsets[it - 1] }

/** (track index, seconds into it) as a whole-book position. */
fun toBookPosition(offsets: List<Double>, index: Int, positionInTrack: Double): Double =
  (offsets.getOrNull(index) ?: 0.0) + positionInTrack

/** A book's playable timeline. */
data class Timeline(
  val files: List<FileSpec>,
  /** Whole-book start (seconds) of each file. */
  val offsets: List<Double>,
  /** The timeline's length: the book's, the files' summed, or the furthest chapter end. */
  val total: Double,
  /**
   * The audio's own length: every file's duration summed, from the server's file list; 0 when
   * unknown (estimated from the chapters, or a file without one). A span event's `duration`.
   */
  val audio: Double,
  val chapters: List<Chapter>,
  val syntheticChapters: Boolean,
) {
  /** More than one chapter to move between: a single one is the whole book. */
  val hasChapterChoices: Boolean
    get() = chapters.size > 1

  /**
   * A whole-book position as (file index, seconds into it): the first of files sharing its start,
   * or `prefer` (the playing file) when it is one of them (the phone's `locate`).
   */
  fun locate(position: Double, prefer: Int? = null): Located {
    val at = locateIn(offsets, position)
    if (prefer == null || prefer <= at.index || prefer >= offsets.size || offsets[prefer] != offsets[at.index]) {
      return at
    }
    return Located(prefer, max(0.0, position - offsets[prefer]))
  }

  /** (file index, seconds into it) as a whole-book position. */
  fun bookPosition(index: Int, positionInTrack: Double): Double =
    toBookPosition(offsets, index, positionInTrack)

  /**
   * A file's length on the timeline (the last runs to `total`), 0 when the server lists none: a
   * chapter end inside an unsized last file raises `total`, and is still no length of that file (the
   * phone's `timelineLength`).
   */
  private fun lengthOf(i: Int): Double =
    if (files[i].duration > 0) (offsets.getOrNull(i + 1) ?: total) - offsets[i] else 0.0

  /**
   * Does every file between `a` and `b` (the later one not counted) have a known length? Then
   * whole-book seconds order places in the two.
   */
  private fun lengthsKnownBetween(a: Int, b: Int): Boolean = (min(a, b) until max(a, b)).all { lengthOf(it) > 0 }

  /**
   * Which chapter ends a stop can be told at by whole-book seconds from a place in file `playing`
   * (the sleep timer's end of chapter, the phone's `endsReachableFrom`); null for every end where
   * files share no start. Where they do, only the end of a chapter with a
   * length of its own, in the playing file or in a later one with every length up to it known. Any
   * other end falls inside a file of unknown length on the whole-book timeline (or is no end: a
   * chapter of no length there runs to its file's unknown end), and a stop there is mid-file.
   */
  fun endsReachable(playing: Int): ((Chapter) -> Boolean)? {
    if (!hasTiedFiles(offsets)) return null
    return { ch ->
      ch.end > ch.start &&
        (ch.fileIndex == playing ||
          (ch.fileIndex > playing && lengthsKnownBetween(playing, ch.fileIndex)))
    }
  }

  /**
   * Can the book's end be told by whole-book seconds from a place in file `index` (the phone's
   * `bookEndReachable`)? Only with every length from that file to the last known, whether or not files
   * share a start: with the last file's unknown, `total` is that file's start (or a chapter end inside
   * it).
   */
  fun bookEndReachable(index: Int): Boolean =
    index in offsets.indices && lengthsKnownBetween(index, offsets.size)

  /**
   * Is a saved place the book's end (`Skips.atEnd`), where a load starts the book again? Read where it
   * resumes (`resumePlace`): a place in a file of the book is at the end only when every length from
   * that file on is known. A place in a file of unknown length runs on past the next file's start,
   * and past the book's total, while still in that file, so its whole-book seconds never say it
   * ended (fe#660). A place in no file of the book (a server row's, or the total this watch keeps for
   * a finished book) goes by its whole-book seconds, except where it resumes in a file the book goes
   * on past, or in one of unknown length that alone can hold it: in a sized file with an unsized one
   * after it (the total is then no end), past the total where `locate` puts it in an unsized one, or
   * short of a total that a chapter end raised past the start of an unsized last file. The phone's
   * `queueEndsBook`. Shared cases: timeline-ties.json `resume`.
   */
  fun atEnd(position: Double, file: String?, filePos: Double?): Boolean {
    if (file == null || filePos == null || !filePos.isFinite() || files.none { it.path == file }) {
      val at = locate(position)
      if (at.index in offsets.indices) {
        val goesOn =
          if (lengthOf(at.index) > 0) !bookEndReachable(at.index)
          else position > total || (position < total && at.index == offsets.size - 1)
        if (goesOn) return false
      }
      return Skips.atEnd(position, total)
    }
    val at = resumePlace(position, file, filePos)
    return bookEndReachable(at.index) && Skips.atEnd(bookPosition(at.index, at.positionInTrack), total)
  }

  /**
   * How far `place` is behind `mark` in play order, seconds (negative: ahead), the phone's
   * `placeBehind`: whole-book seconds within one file or between files whose lengths are all known;
   * across a file of unknown length the file order alone says it (a later file is ahead, an earlier
   * one behind). A place in no file of the book goes by whole-book seconds.
   */
  fun placeBehind(place: SpanEnd, mark: SpanEnd): Double {
    fun index(e: SpanEnd): Int = e.file?.let { f -> files.indexOfFirst { it.path == f } } ?: -1
    val p = index(place)
    val m = index(mark)
    if (p < 0 || m < 0 || p == m || lengthsKnownBetween(p, m)) return mark.pos - place.pos
    return if (p > m) Double.NEGATIVE_INFINITY else Double.POSITIVE_INFINITY
  }

  /**
   * Has play gone on from `was` into a later file whose whole-book seconds are behind it (the
   * phone's `playsOnBehind`)? Only past a file of unknown length, which plays on beyond the next
   * file's start: `placeBehind` then reads the later file as ahead whatever its seconds. Never with
   * every length known between the two. Shared cases: timeline-ties.json `playsOn`.
   */
  fun playsOnBehind(was: SpanEnd, here: SpanEnd): Boolean =
    here.file != was.file && here.pos < was.pos && placeBehind(here, was) == Double.NEGATIVE_INFINITY

  /**
   * Where a skip of `delta` seconds from `positionInTrack` of file `index` lands, in play order (the
   * phone's `skipPlace`). Across files of known length it is the whole-book skip, held to the book's
   * ends; a file of unknown length is never skipped over: forward the place stays in it (it plays on
   * past the next file's start), back it stops at the start of the file after it.
   */
  fun skipPlace(index: Int, positionInTrack: Double, delta: Double): Located {
    if (offsets.isEmpty()) return Located(0, max(0.0, positionInTrack + delta))
    val last = offsets.size - 1
    var i = index.coerceIn(0, last)
    var at = positionInTrack + delta
    while (at < 0 && i > 0) {
      val before = lengthOf(i - 1)
      if (!(before > 0)) return Located(i, 0.0)
      i--
      at += before
    }
    if (at < 0) return Located(i, 0.0)
    while (i < last && lengthOf(i) > 0 && at >= lengthOf(i)) {
      at -= lengthOf(i)
      i++
    }
    val length = lengthOf(i)
    return Located(i, if (i == last && length > 0) min(at, length) else at)
  }

  /**
   * A place in the book as a span end (its file and seconds in it), null when it is not a number
   * (an engine that reports NaN never puts one in a span).
   */
  fun spanEnd(index: Int, positionInTrack: Double): SpanEnd? {
    val pos = bookPosition(index, positionInTrack)
    if (!pos.isFinite() || !positionInTrack.isFinite()) return null
    val file = files.getOrNull(index)?.path
    return SpanEnd(max(0.0, pos), file, if (file == null) null else max(0.0, positionInTrack))
  }

  /**
   * Where a saved place resumes: in its file at its own seconds when the book still has the file
   * (clamped to the file's length), else by the whole-book position (fe#188), in `prefer` when
   * files share its start (`locate`).
   */
  fun resumePlace(position: Double, file: String?, filePos: Double?, prefer: Int? = null): Located {
    if (file != null && filePos != null && filePos.isFinite()) {
      val i = files.indexOfFirst { it.path == file }
      if (i >= 0) {
        val d = files[i].duration
        return Located(i, max(0.0, if (d > 0) min(filePos, d) else filePos))
      }
    }
    return locate(position, prefer)
  }

  companion object {
    fun of(
      book: Book,
      chapters: ChaptersResponse? = null,
      virtualChapterInterval: Double = DEFAULT_VIRTUAL_CHAPTER_INTERVAL,
    ): Timeline {
      val raw = chapters?.chapters ?: book.chapters ?: emptyList()
      val specs = bookFileSpecs(book, chapters)
      val offsets = ArrayList<Double>(specs.size)
      var acc = 0.0
      for (s in specs) {
        offsets.add(acc)
        if (s.duration > 0) acc += s.duration
      }
      val laid = raw.map { ch ->
        val index = fileIndexOf(specs, ch)
        ch.copy(fileIndex = index, filePath = specs.getOrNull(index)?.path ?: ch.filePath,
                bookOffset = toBookPosition(offsets, index, ch.start))
      }
      val furthest = laid.fold(0.0) { m, c -> max(m, chapterEndPosition(c)) }
      val total = maxOf(if (book.duration > 0) book.duration else 0.0, acc, furthest)
      val estimated = bookFileList(book, chapters).isEmpty() && raw.isNotEmpty()
      val audio = if (!estimated && specs.all { it.duration > 0 }) acc else 0.0
      val synthetic =
        if (specs.size == 1 && laid.size <= 1) {
          synthesizeChapters(specs[0].path, total, virtualChapterInterval)
        } else {
          emptyList()
        }
      return Timeline(
        files = specs,
        offsets = offsets,
        total = total,
        audio = audio,
        chapters = synthetic.ifEmpty { laid },
        syntheticChapters = synthetic.isNotEmpty(),
      )
    }
  }
}
