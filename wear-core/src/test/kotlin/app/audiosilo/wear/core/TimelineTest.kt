// Ported from watch-core/Tests/WatchCoreTests/TimelineTests.swift (itself book-queue.test.ts).
package app.audiosilo.wear.core

import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

fun makeBook(
  relPath: String = "x",
  duration: Double = 0.0,
  size: Long = 0,
  files: List<BookFile>? = null,
  chapters: List<Chapter>? = null,
) = Book(2, relPath, "T", "A", "", duration, size, files, chapters)

fun ch(
  index: Int = 0,
  title: String = "ch",
  fileIndex: Int = 0,
  filePath: String = "f",
  start: Double = 0.0,
  end: Double = 0.0,
  bookOffset: Double = 0.0,
) = Chapter(index, title, fileIndex, filePath, start, end, bookOffset)

fun file(path: String, seq: Int, duration: Double, size: Long = 0) =
  BookFile(path, seq, duration, "mp3", size)

fun spec(path: String, duration: Double = 0.0) = FileSpec(path, duration, 0)

/** A book of one 30 minute file, "x" (the resume plan's tests). */
val book1800 = Timeline.of(makeBook(duration = 1800.0))

class BookFileSpecsTest {
  @Test
  fun prefersTheExplicitFileListSortedBySeq() {
    val book =
      makeBook(
        relPath = "A/Book",
        files = listOf(file("A/Book/02.mp3", 2, 100.0, 10), file("A/Book/01.mp3", 1, 60.0, 5)),
      )
    assertEquals(listOf("A/Book/01.mp3", "A/Book/02.mp3"), bookFileSpecs(book).map { it.path })
  }

  @Test
  fun fallsBackToTheDistinctFilesReferencedByChapters() {
    val book =
      makeBook(
        files = emptyList(),
        chapters =
          listOf(
            ch(index = 0, filePath = "p1.mp3", end = 30.0),
            ch(index = 1, fileIndex = 1, filePath = "p2.mp3", end = 50.0),
          ),
      )
    assertEquals(listOf(spec("p1.mp3", 30.0), spec("p2.mp3", 50.0)), bookFileSpecs(book))
  }

  @Test
  fun fallsBackToTheBookPathItself() {
    assertEquals(
      listOf(FileSpec("solo.m4b", 42.0, 7)),
      bookFileSpecs(makeBook(relPath = "solo.m4b", duration = 42.0, size = 7)),
    )
  }

  @Test
  fun prefersTheChaptersResponseFileList() {
    val book = makeBook(relPath = "A", files = listOf(file("old.mp3", 1, 10.0)))
    val data = ChaptersResponse(20.0, listOf(file("new.mp3", 1, 20.0)), emptyList())
    assertEquals(listOf("new.mp3"), bookFileSpecs(book, data).map { it.path })
  }
}

class TimelineBuildTest {
  @Test
  fun laysMultipleFilesOntoOneTimeline() {
    val t =
      Timeline.of(
        makeBook(
          relPath = "A/Book",
          files = listOf(file("A/Book/01.mp3", 1, 60.0), file("A/Book/02.mp3", 2, 100.0)),
        )
      )
    assertEquals(listOf("A/Book/01.mp3", "A/Book/02.mp3"), t.files.map { it.path })
    assertEquals(listOf(0.0, 60.0), t.offsets)
    assertEquals(160.0, t.total, 0.0)
  }

  @Test
  fun recomputesEachChapterOffsetFromTrackOffsets() {
    val data =
      ChaptersResponse(
        200.0,
        listOf(file("A/single.m4b", 1, 200.0)),
        listOf(
          ch(index = 0, filePath = "A/single.m4b", start = 0.0, end = 100.0, bookOffset = 0.0),
          ch(index = 1, filePath = "A/single.m4b", start = 100.0, end = 200.0, bookOffset = 0.0),
        ),
      )
    val t = Timeline.of(makeBook(relPath = "A/single.m4b", duration = 200.0), data)
    assertEquals(listOf(0.0), t.offsets)
    assertEquals(100.0, t.chapters[1].bookOffset, 0.0)
    assertEquals(200.0, t.total, 0.0)
  }

  @Test
  fun mapsChapterOffsetsByFilePathNotFileIndex() {
    val t =
      Timeline.of(
        makeBook(
          relPath = "A/Book",
          files = emptyList(),
          chapters =
            listOf(
              ch(index = 0, fileIndex = 1, filePath = "p2.mp3", start = 5.0, end = 50.0),
              ch(index = 1, fileIndex = 0, filePath = "p1.mp3", start = 0.0, end = 30.0),
            ),
        )
      )
    assertEquals(listOf("p2.mp3", "p1.mp3"), t.files.map { it.path })
    assertEquals(listOf(0.0, 50.0), t.offsets)
    assertEquals(5.0, t.chapters[0].bookOffset, 0.0)
    assertEquals(50.0, t.chapters[1].bookOffset, 0.0)
  }

  @Test
  fun synthesizesChaptersForALongChapterlessSingleFile() {
    val t = Timeline.of(makeBook(relPath = "big.mp3", duration = 5400.0))
    assertEquals(listOf(0.0), t.offsets)
    assertEquals(listOf(0.0, 1800.0, 3600.0), t.chapters.map { it.bookOffset })
    assertTrue(t.chapters.all { it.filePath == "big.mp3" })
    assertEquals(5400.0, t.total, 0.0)
    assertTrue(t.syntheticChapters)
  }

  @Test
  fun doesNotSynthesizeForAShortSingleFile() {
    val t = Timeline.of(makeBook(relPath = "small.mp3", duration = 600.0))
    assertEquals(emptyList<Chapter>(), t.chapters)
    assertFalse(t.syntheticChapters)
  }

  @Test
  fun synthesizesOverALoneWholeBookChapter() {
    val data =
      ChaptersResponse(
        5400.0,
        listOf(file("A/single.m4b", 1, 5400.0)),
        listOf(ch(filePath = "A/single.m4b", start = 0.0, end = 5400.0)),
      )
    val t = Timeline.of(makeBook(relPath = "A/single.m4b", duration = 5400.0), data)
    assertEquals(3, t.chapters.size)
    assertTrue(t.syntheticChapters)
  }

  @Test
  fun leavesARealMultiChapterBookUntouched() {
    val data =
      ChaptersResponse(
        5400.0,
        listOf(file("A/single.m4b", 1, 5400.0)),
        listOf(
          ch(index = 0, title = "One", filePath = "A/single.m4b", start = 0.0, end = 1800.0),
          ch(index = 1, title = "Two", filePath = "A/single.m4b", start = 1800.0, end = 3600.0),
          ch(index = 2, title = "Three", filePath = "A/single.m4b", start = 3600.0, end = 5400.0),
        ),
      )
    val t = Timeline.of(makeBook(relPath = "A/single.m4b", duration = 5400.0), data)
    assertEquals(listOf("One", "Two", "Three"), t.chapters.map { it.title })
    assertFalse(t.syntheticChapters)
  }

  @Test
  fun doesNotSynthesizeForAMultiFileBook() {
    val t =
      Timeline.of(
        makeBook(
          relPath = "A/Book",
          files = listOf(file("A/Book/01.mp3", 1, 1800.0), file("A/Book/02.mp3", 2, 1800.0)),
        )
      )
    assertEquals(emptyList<Chapter>(), t.chapters)
    assertEquals(listOf(0.0, 1800.0), t.offsets)
    assertFalse(t.syntheticChapters)
  }

  @Test
  fun honorsACustomInterval() {
    val t = Timeline.of(makeBook(relPath = "big.mp3", duration = 5400.0), virtualChapterInterval = 900.0)
    assertEquals(
      listOf(0.0, 900.0, 1800.0, 2700.0, 3600.0, 4500.0),
      t.chapters.map { it.bookOffset },
    )
  }

  // Sync v2's event duration.
  @Test
  fun audioIsTheFilesSummedThoughAChapterOverhangs() {
    val t =
      Timeline.of(
        makeBook(
          relPath = "A/Book",
          files = listOf(file("A/Book/01.mp3", 1, 60.0), file("A/Book/02.mp3", 2, 100.0)),
          chapters = listOf(ch(fileIndex = 1, filePath = "A/Book/02.mp3", start = 0.0, end = 140.0)),
        )
      )
    assertEquals(200.0, t.total, 0.0)
    assertEquals(160.0, t.audio, 0.0)
  }

  @Test
  fun audioIsTheSingleFileDurationWithoutAFileList() {
    assertEquals(300.0, Timeline.of(makeBook(relPath = "A/one.m4b", duration = 300.0)).audio, 0.0)
  }

  @Test
  fun audioIsUnknownWhenEstimatedOrAFileHasNoLength() {
    val fromChapters =
      makeBook(relPath = "A/Book", chapters = listOf(ch(filePath = "p1.mp3", start = 0.0, end = 50.0)))
    assertEquals(0.0, Timeline.of(fromChapters).audio, 0.0)
    val unknown =
      makeBook(
        relPath = "A/Book",
        files = listOf(file("A/Book/01.mp3", 1, 60.0), file("A/Book/02.mp3", 2, 0.0)),
      )
    assertEquals(0.0, Timeline.of(unknown).audio, 0.0)
  }
}

class SynthesizeAndTimelineMathTest {
  @Test
  fun splitsALongFileIntoEvenBlocks() {
    val out = synthesizeChapters("big.mp3", 5400.0, 1800.0)
    assertEquals(listOf(0.0, 1800.0, 3600.0), out.map { it.start })
    assertEquals(listOf(1800.0, 3600.0, 5400.0), out.map { it.end })
    assertEquals(listOf(0.0, 1800.0, 3600.0), out.map { it.bookOffset })
    assertEquals(listOf(0, 1, 2), out.map { it.index })
    assertTrue(out.all { it.title == "" && it.fileIndex == 0 && it.filePath == "big.mp3" })
  }

  @Test
  fun clampsTheFinalBlock() {
    val out = synthesizeChapters("big.mp3", 5401.0, 1800.0)
    assertEquals(4, out.size)
    assertEquals(5400.0, out[3].start, 0.0)
    assertEquals(5401.0, out[3].end, 0.0)
  }

  @Test
  fun noEmptyTrailingChapterOnAnExactMultiple() {
    val out = synthesizeChapters("big.mp3", 3600.0, 1800.0)
    assertEquals(2, out.size)
    assertEquals(3600.0, out[1].end, 0.0)
  }

  @Test
  fun nothingBelowTheThreshold() {
    assertEquals(emptyList<Chapter>(), synthesizeChapters("big.mp3", 2000.0, 1800.0))
    assertEquals(emptyList<Chapter>(), synthesizeChapters("big.mp3", 0.0, 1800.0))
    assertEquals(3, synthesizeChapters("big.mp3", 5400.0).size)
  }

  @Serializable
  private data class Vector(val name: String, val durations: List<Double>, val markers: List<List<Int>>,
                            val position: Double, val seconds: Double, val track: Int, val chapter: Int,
                            val playingFile: Int, val playingChapter: Int, val missingPathAt: Int? = null,
                            val steps: List<Step> = emptyList(), val skips: List<Skip> = emptyList(),
                            val playsOn: List<PlayOn> = emptyList(), val sleep: List<Sleep> = emptyList(),
                            val resume: List<ResumeCase> = emptyList())

  /**
   * End of chapter armed at `at` ([file, seconds in it]) stops at whole-book `stopAt`; null: no chapter
   * or book end it can tell, so a duration timer instead.
   */
  @Serializable
  private data class Sleep(val at: List<Double>, val stopAt: Double? = null)

  /**
   * A kept place, in a file (`at`, [file, seconds in it]) or by whole-book seconds alone (`position`),
   * loads as the book's end (`restart`), else resumes there.
   */
  @Serializable
  private data class ResumeCase(val at: List<Double>? = null, val position: Double? = null, val restart: Boolean)

  /** From `at` ([file, seconds in it]) previous and next land at [file, seconds in it], or nowhere. */
  @Serializable
  private data class Step(val at: List<Double>, val next: List<Double>? = null, val previous: List<Double>? = null)

  /** A skip of `by` seconds from `at` ([file, seconds in it]) lands at `to`. */
  @Serializable
  private data class Skip(val at: List<Double>, val by: Double, val to: List<Double>)

  /** Play gone on from `from` to `to` ([file, seconds in it]) went on behind (`playsOnBehind`). */
  @Serializable
  private data class PlayOn(val from: List<Double>, val to: List<Double>, val behind: Boolean)

  @Test
  fun sharedTimelineTies() {
    val json = requireNotNull(javaClass.getResource("/timeline-ties.json")).readText()
    for (v in Json.decodeFromString<List<Vector>>(json)) {
      val files = v.durations.mapIndexed { i, duration -> file("p$i", i, duration) }
      // A marker is [file, start] or [file, start, end]; file -1 is a file the book lacks.
      val chapters = v.markers.mapIndexed { i, marker ->
        val (f, start) = marker
        ch(index = i, fileIndex = if (f < 0) -1 else if (i == v.missingPathAt) f else 0,
           filePath = if (f < 0) "gone" else if (i == v.missingPathAt) "" else "p$f", start = start.toDouble(),
           end = marker.getOrNull(2)?.toDouble() ?: 0.0)
      }
      val t = Timeline.of(makeBook(files = files.reversed(), chapters = chapters))
      assertEquals(v.name, Located(v.track, v.seconds), t.locate(v.position))
      assertEquals(v.name, v.chapter, ChapterNav.index(t.chapters, v.position))
      val marker = t.chapters[v.playingChapter]
      assertEquals(v.name, Located(v.playingFile, marker.start),
                   t.resumePlace(marker.bookOffset, marker.filePath, marker.start))
      assertEquals(v.name, v.playingChapter,
                   NowPlayingTimes.of(t.chapters, v.position, t.total, "Book", "p${v.playingFile}").chapterIndex)
      for (step in v.steps) {
        val at = Located(step.at[0].toInt(), step.at[1])
        for ((dir, want) in listOf(1 to step.next, -1 to step.previous)) {
          val landed = ChapterNav.step(t, dir, t.bookPosition(at.index, at.positionInTrack), at)?.let {
            val place = t.resumePlace(it.position, it.file, it.filePos, prefer = at.index)
            listOf(place.index.toDouble(), place.positionInTrack)
          }
          assertEquals("${v.name} $dir from ${step.at}", want, landed)
        }
      }
      for (skip in v.skips) {
        val to = t.skipPlace(skip.at[0].toInt(), skip.at[1], skip.by)
        assertEquals("${v.name} ${skip.by} from ${skip.at}", skip.to, listOf(to.index.toDouble(), to.positionInTrack))
      }
      for (run in v.playsOn) {
        val was = requireNotNull(t.spanEnd(run.from[0].toInt(), run.from[1]))
        val here = requireNotNull(t.spanEnd(run.to[0].toInt(), run.to[1]))
        assertEquals("${v.name} ${run.from} to ${run.to}", run.behind, t.playsOnBehind(was, here))
      }
      for (sleep in v.sleep) {
        val index = sleep.at[0].toInt()
        val armed = SleepTimer.arm(SleepMode.EndOfChapter, t.bookPosition(index, sleep.at[1]), 1.0, t, index)
        assertEquals("${v.name} sleep from ${sleep.at}", sleep.stopAt, armed.stopAt)
        if (sleep.stopAt == null) assertEquals(v.name, SleepMode.Minutes(SleepTimer.FALLBACK_MINUTES), armed.mode)
      }
      for (kept in v.resume) {
        val local =
          kept.at?.let { at ->
            val index = at[0].toInt()
            LocalPlace(t.bookPosition(index, at[1]), "p$index", at[1], Instant.now())
          } ?: LocalPlace(requireNotNull(kept.position), at = Instant.now())
        val plan = Resume.plan(local, null, "watch", null, t)
        val label = "${v.name} resume ${kept.at ?: kept.position}"
        assertEquals(label, kept.restart, plan.start == ListeningStart.RESTART)
        assertEquals(label, kept.restart, plan.unfinish)
        if (!kept.restart) {
          val place = t.resumePlace(plan.position, plan.file, plan.filePos)
          assertEquals(label, local.position, t.bookPosition(place.index, place.positionInTrack), 0.0)
          kept.at?.let { assertEquals(label, it, listOf(place.index.toDouble(), place.positionInTrack)) }
        }
      }
    }
  }

  /** A book whose 02 has no known length, so 02 and 03 share their start. */
  private fun tiedFixture() =
    Timeline.of(makeBook(
      files = listOf(file("01", 0, 60.0), file("02", 1, 0.0), file("03", 2, 60.0)),
      chapters = listOf(ch(title = "One A", filePath = "01", end = 30.0),
                        ch(title = "One B", filePath = "01", start = 30.0, end = 60.0), ch(title = "Two", filePath = "02"),
                        ch(title = "Three A", filePath = "03", end = 30.0),
                        ch(title = "Three B", filePath = "03", start = 30.0, end = 60.0))))

  @Test
  fun nowPlayingEndsATiedChapterInItsOwnFile() {
    val t = tiedFixture()
    fun times(position: Double, file: String) = NowPlayingTimes.of(t.chapters, position, t.total, "B", file, t.offsets)
    // 100 s into 02 (no length, no later chapter in it): no end to show, not Three B's in 03.
    assertEquals(NowPlayingTimes(2, "Two", 100.0, 0.0), times(160.0, "02"))
    // Three A runs to Three B, in its own file.
    assertEquals(NowPlayingTimes(3, "Three A", 10.0, 30.0), times(70.0, "03"))
    assertEquals(NowPlayingTimes(1, "One B", 5.0, 30.0), times(35.0, "01"))
    // A chapter with no length of its own in a file of known length runs to the file's end.
    val known = Timeline.of(makeBook(files = listOf(file("a", 0, 0.0), file("b", 1, 90.0)),
                                     chapters = listOf(ch(filePath = "a"), ch(filePath = "b"),
                                                       ch(filePath = "b", start = 40.0))))
    assertEquals(50.0, NowPlayingTimes.of(known.chapters, 50.0, known.total, "B", "b", known.offsets).duration, 0.0)
    // Without the offsets (or with no tie) a chapter runs to the next one's start.
    assertEquals(30.0, NowPlayingTimes.of(t.chapters, 160.0, t.total, "B", "02").duration, 0.0)
  }

  @Test
  fun aMoveBehindIsMeasuredInPlayOrder() {
    val t = tiedFixture()
    fun end(file: String, at: Double): SpanEnd = t.spanEnd(t.files.indexOfFirst { it.path == file }, at)!!
    // 02's length is unknown: 03 is ahead of any place in 02, whatever the seconds.
    assertEquals(Double.NEGATIVE_INFINITY, t.placeBehind(end("03", 0.0), end("02", 100.0)), 0.0)
    assertEquals(Double.POSITIVE_INFINITY, t.placeBehind(end("02", 100.0), end("03", 0.0)), 0.0)
    // In one file, or across files of known length, whole-book seconds.
    assertEquals(10.0, t.placeBehind(end("03", 0.0), end("03", 10.0)), 0.0)
    assertEquals(20.0, t.placeBehind(end("01", 50.0), end("02", 10.0)), 0.0)
    assertEquals(65.0, t.placeBehind(SpanEnd(5.0), end("02", 10.0)), 0.0)
  }

  @Test
  fun chapterStepsNameTheFileAmongTiedFilesOnly() {
    // a's length is unknown, so b shares its start; c has no chapter of its own.
    val tied = Timeline.of(makeBook(
      files = listOf(file("a", 0, 0.0), file("b", 1, 200.0), file("c", 2, 40.0)),
      chapters = listOf(ch(filePath = "a"), ch(filePath = "a", start = 100.0), ch(filePath = "b"),
                        ch(filePath = "b", start = 120.0))))
    // A chapter begun in an earlier file restarts, in its own file.
    assertEquals(ChapterStop(120.0, "b", 120.0), ChapterNav.step(tied, -1, 201.0, Located(2, 1.0)))
    assertNull(ChapterNav.step(tied, 1, 201.0, Located(2, 1.0)))
    // The book's start is the first file's, not the playing one's at the same seconds.
    assertEquals(ChapterStop(0.0, "a", 0.0), ChapterNav.step(tied, -1, 1.0, Located(0, 1.0)))
    // Every length known: whole-book seconds, no file named.
    val known = Timeline.of(makeBook(files = listOf(file("a", 0, 100.0), file("b", 1, 100.0)),
                                     chapters = listOf(ch(filePath = "a"), ch(filePath = "b"))))
    assertEquals(ChapterStop(100.0), ChapterNav.step(known, 1, 10.0, Located(0, 10.0)))
    assertEquals(ChapterStop(0.0), ChapterNav.step(known, -1, 101.0, Located(1, 1.0)))
    val noChapters = Timeline.of(makeBook(files = listOf(file("a", 0, 0.0), file("b", 1, 0.0))))
    assertNull(ChapterNav.step(noChapters, 1, 0.0, Located(0, 0.0)))
  }

  @Test
  fun locateAndToBookPositionRoundTrip() {
    val offsets = listOf(0.0, 60.0, 160.0)
    assertEquals(Located(0, 0.0), locateIn(offsets, 0.0))
    assertEquals(Located(1, 10.0), locateIn(offsets, 70.0))
    assertEquals(Located(2, 340.0), locateIn(offsets, 500.0))
    assertEquals(70.0, toBookPosition(offsets, 1, 10.0), 0.0)
  }

  @Test
  fun aPlaceStaysInTheFileThatPlaysAmongTiedFiles() {
    // Files 1 and 2 share their start (file 1's length is unknown): a seek with no file named
    // keeps the playing one, as the phone's `locate(offsets, position, prefer)` does.
    val t = Timeline.of(makeBook(files = listOf(file("a", 0, 60.0), file("b", 1, 0.0), file("c", 2, 40.0))))
    assertEquals(Located(1, 20.0), t.locate(80.0))
    assertEquals(Located(2, 20.0), t.locate(80.0, prefer = 2))
    assertEquals(Located(1, 20.0), t.locate(80.0, prefer = 0))
    assertEquals(Located(2, 20.0), t.resumePlace(80.0, null, null, prefer = 2))
    assertEquals(Located(1, 5.0), t.resumePlace(80.0, "b", 5.0, prefer = 2))
  }

  @Test
  fun theChapterIndexClampsBelowTheFirst() {
    val chapters = listOf(ch(index = 0, bookOffset = 0.0), ch(index = 1, bookOffset = 50.0))
    assertEquals(1, ChapterNav.index(chapters, 75.0))
    assertEquals(0, ChapterNav.index(chapters, -5.0))
    assertNull(ChapterNav.index(emptyList(), 10.0))
  }

  @Test
  fun spanEndCarriesTheFileAndRefusesNaN() {
    val t =
      Timeline.of(
        makeBook(
          relPath = "A/Book",
          files = listOf(file("A/Book/01.mp3", 1, 60.0), file("A/Book/02.mp3", 2, 100.0)),
        )
      )
    assertEquals(SpanEnd(70.0, "A/Book/02.mp3", 10.0), t.spanEnd(1, 10.0))
    assertNull(t.spanEnd(0, Double.NaN))
  }

  // store-listening.test.ts "resume by file (fe#188)".
  @Test
  fun resumesInTheSavedFileThoughTheOrderMoved() {
    val t =
      Timeline.of(
        makeBook(
          relPath = "A/Book",
          files = listOf(file("A/Book/01.mp3", 1, 60.0), file("A/Book/02.mp3", 2, 100.0)),
        )
      )
    assertEquals(Located(1, 30.0), t.resumePlace(5.0, "A/Book/02.mp3", 30.0))
    assertEquals(Located(1, 10.0), t.resumePlace(70.0, "gone.mp3", 30.0))
    assertEquals(Located(0, 60.0), t.resumePlace(70.0, "A/Book/01.mp3", 500.0))
  }
}

class NextChapterEndTest {
  private val chapters =
    listOf(
      ch(index = 0, start = 0.0, end = 60.0, bookOffset = 0.0),
      ch(index = 1, start = 60.0, end = 200.0, bookOffset = 60.0),
      ch(index = 2, start = 200.0, end = 320.0, bookOffset = 200.0),
    )

  @Test
  fun theFirstEndFurtherThanMinSeconds() {
    val out = nextChapterEnd(chapters, 0.0, 1.0, 30.0)
    assertEquals(0, out?.chapter?.index)
    assertEquals(60.0, out?.endPosition)
    assertEquals(60.0, out?.untilEnd)
  }

  @Test
  fun skipsAnEndTooSoon() {
    assertEquals(200.0, nextChapterEnd(chapters, 40.0, 1.0, 30.0)?.endPosition)
  }

  @Test
  fun measuresInWallClock() {
    assertEquals(0, nextChapterEnd(chapters, 20.0, 1.0, 30.0)?.chapter?.index)
    assertEquals(1, nextChapterEnd(chapters, 20.0, 2.0, 30.0)?.chapter?.index)
  }

  @Test
  fun nullWhenNoneIsFarEnough() {
    assertNull(nextChapterEnd(chapters, 300.0, 1.0, 30.0))
    assertNull(nextChapterEnd(emptyList(), 0.0, 1.0, 30.0))
  }

  @Test
  fun takesTheNearestQualifyingEnd() {
    val jumbled =
      listOf(
        ch(index = 5, start = 0.0, end = 14_400.0, bookOffset = 0.0),
        ch(index = 1, start = 60.0, end = 200.0, bookOffset = 60.0),
        ch(index = 2, start = 200.0, end = 320.0, bookOffset = 200.0),
      )
    val out = nextChapterEnd(jumbled, 40.0, 1.0, 30.0)
    assertEquals(200.0, out?.endPosition)
    assertEquals(160.0, out?.untilEnd)
    val near =
      listOf(
        ch(index = 2, start = 200.0, end = 320.0, bookOffset = 200.0),
        ch(index = 0, start = 0.0, end = 60.0, bookOffset = 0.0),
      )
    assertEquals(320.0, nextChapterEnd(near, 40.0, 1.0, 30.0)?.endPosition)
  }

  @Test
  fun badMetadataIsAZeroLengthChapter() {
    val broken = listOf(ch(index = 0, start = 200.0, end = 50.0, bookOffset = 100.0))
    assertEquals(100.0, chapterEndPosition(broken[0]), 0.0)
    assertEquals(100.0, nextChapterEnd(broken, 0.0, 1.0, 30.0)?.endPosition)
  }
}
