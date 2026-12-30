package expo.modules.audiosiloplayer

import android.net.Uri
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.session.MediaSession.MediaItemsWithStartPosition
import java.net.URLDecoder

/** A book's identity (path is the identity, scoped by connection; never a DB id). */
data class BookRef(val connectionId: String, val libraryId: Long, val path: String) {
  /** The book in an event's terms (JS's `BookRef`; the library id as a JS number). */
  fun toEvent(): Map<String, Any> =
    mapOf("connectionId" to connectionId, "libraryId" to libraryId.toDouble(), "path" to path)
}

/** What an engine report adds to name the book it is of: `book`, the loaded item's (JS's
 * `BookReport`, which says why), and with it `load`, the tag of the app's load that item came
 * from ([MediaItems.loadOf]; none for a queue the service loaded itself). None for an item
 * loaded without a book. */
fun reportedBook(book: BookRef?, load: Double?): Map<String, Any> {
  book ?: return emptyMap()
  val named = mapOf("book" to book.toEvent())
  return if (load == null) named else named + ("load" to load)
}

/** A move from outside the app at (fileIndex, seconds within that file) of [book], the service's
 * item when it landed. The module holds it until its controller caught up, and it still names
 * that book then, whatever the controller holds by the time it is sent. */
data class RemoteMove(
  val fileIndex: Int,
  val position: Double,
  val book: BookRef?,
  val load: Double?,
) {
  /** The `onRemoteMove` event. */
  fun toEvent(): Map<String, Any> =
    mapOf("trackIndex" to fileIndex, "position" to position) + reportedBook(book, load)
}

/** The `onRateChange` event for a speed a controller other than the app set on [book] (of the
 * app's load tagged [load]). */
fun rateChangeEvent(rate: Double, book: BookRef?, load: Double?): Map<String, Any> =
  mapOf("rate" to rate) + reportedBook(book, load)

/** The `onState` event for an engine that failed with [book] loaded (of the app's load tagged
 * [load]): it no longer wants to play (the service stopped it, `onEngineFailed`). */
fun failedStateEvent(book: BookRef?, load: Double?): Map<String, Any> =
  mapOf("state" to "error", "playWhenReady" to false) + reportedBook(book, load)

/** One audio file of a queue, the plain-Kotlin twin of the JS `NativeTrack` (the module's
 * `TrackRecord` and the car snapshot's play spec both map onto it). */
data class TrackSpec(
  val id: String,
  val url: String,
  val title: String,
  val album: String?,
  val artist: String?,
  val artwork: String?,
  /** Seconds, 0 when unknown. */
  val duration: Double,
) {
  /** The file's library-relative path, from the id JS names the track with
   * (`<libraryId>:<relPath>`, `trackIdOf`), or null when the id has another shape. */
  val relPath: String? get() = LoadedFiles.pathOf(id)
}

/** One chapter clip, the twin of the JS `NativeChapter` (`endInFile <= 0` = to the file's end). */
data class ClipSpec(
  val fileIndex: Int,
  val startInFile: Double,
  val endInFile: Double,
  val title: String,
)

/** A queue ready for `setMediaItems(items, index, positionMs)`. */
class BuiltQueue(val items: List<MediaItem>, val index: Int, val positionMs: Long)

/**
 * Builds the engine's media items, for the module's `load` AND for a queue the service starts
 * itself (the car, playback resumption), so both produce the same items.
 *
 * Every item carries its FILE mapping (and the book) in `MediaMetadata.extras`. The module used
 * to keep that mapping only in memory from its own `load`, so a queue the SERVICE loaded (Android
 * Auto with no JS running) reported clip-relative positions as if they were file positions. Now
 * the module rebuilds its [TimelineMap] from the controller's timeline instead (on connect and on
 * every timeline change), and the service reads the same extras to report remote moves and
 * bookmarks in file coordinates. Extras survive the session -> controller hop
 * (`MediaMetadata.toBundle` includes them).
 */
object MediaItems {
  const val KEY_FILE_INDEX = "audiosilo.fileIndex"
  const val KEY_START_IN_FILE = "audiosilo.startInFile"
  const val KEY_END_IN_FILE = "audiosilo.endInFile"
  const val KEY_FILE_DURATION = "audiosilo.fileDuration"
  const val KEY_CLIP = "audiosilo.clip"
  const val KEY_CONNECTION = "audiosilo.book.connectionId"
  const val KEY_LIBRARY = "audiosilo.book.libraryId"
  const val KEY_PATH = "audiosilo.book.path"
  /** The book's title (a track's `title` is the book's; a clip's item title is the chapter's),
   * used as the playlist (queue) title the car shows above the chapter list. */
  const val KEY_BOOK_TITLE = "audiosilo.book.title"
  /** The library-relative path of the file the item plays ([TrackSpec.relPath]), so nothing
   * reads it back out of the media id (a clip's id adds `#<startInFile>` to it, fe#172). */
  const val KEY_REL_PATH = "audiosilo.relPath"
  /** The tag of the app's load the item came from (`load`'s `book.load`), which the reports of
   * it carry back to JS ([reportedBook]); absent from a queue the service built itself. */
  const val KEY_LOAD = "audiosilo.load"
  /** On every item of a queue the service started whose end is not the book's
   * ([CarPlaySpec.endsEarly]). Never on the app's own load, whose end JS holds itself
   * ([PlayerBridge.holdsPlayAtEnd]). */
  const val KEY_ENDS_EARLY = "audiosilo.endsEarly"

  /**
   * The queue for one book: chapter clips when [clips] is non-empty (the lock screen gets a
   * chapter scrubber and prev/next chapter), else one item per file. The start position is
   * given in FILE coordinates and mapped onto the clip that holds it.
   *
   * A file too long to clip within [heapBytes] ([ClipBudget]) plays as one whole-file item
   * instead of its chapter clips (fe#194); the other files keep theirs.
   *
   * [load]: the tag of the app's load (none for a queue the service starts), kept on every item;
   * so is [endsEarly] ([KEY_ENDS_EARLY]).
   */
  fun buildQueue(
    tracks: List<TrackSpec>,
    clips: List<ClipSpec>,
    book: BookRef?,
    startIndex: Int,
    positionInTrack: Double,
    heapBytes: Long = Runtime.getRuntime().maxMemory(),
    load: Double? = null,
    endsEarly: Boolean = false,
  ): BuiltQueue {
    if (tracks.isEmpty()) return BuiltQueue(emptyList(), 0, 0L)
    val items: List<MediaItem>
    val itemIndex: Int
    val itemPosMs: Long
    val wholeFiles = ClipBudget.wholeFiles(tracks, clips, heapBytes)
    if (clips.any { it.fileIndex !in wholeFiles }) {
      val built = ArrayList<MediaItem>(clips.size)
      val entries = ArrayList<TimelineMap.Entry>(clips.size)
      val placed = HashSet<Int>()
      for (clip in clips) {
        if (clip.fileIndex in wholeFiles) {
          // One whole-file item, where the file's first clip was; its other clips are dropped.
          if (!placed.add(clip.fileIndex)) continue
          val t = tracks[clip.fileIndex] // wholeFiles holds only indexes of tracks
          built.add(toMediaItem(t, clip.fileIndex, book, load, endsEarly))
          entries.add(TimelineMap.Entry(clip.fileIndex, 0.0, 0.0, t.duration, clip = false))
        } else {
          built.add(toClipItem(clip, tracks, book, load, endsEarly))
          entries.add(entryFor(clip, tracks))
        }
      }
      items = built
      val (idx, ms) = TimelineMap(entries).fileToItem(startIndex, positionInTrack)
      itemIndex = idx
      itemPosMs = ms
    } else {
      items = tracks.mapIndexed { i, t -> toMediaItem(t, i, book, load, endsEarly) }
      itemIndex = startIndex
      itemPosMs = (positionInTrack * 1000).toLong().coerceAtLeast(0L)
    }
    return BuiltQueue(items, itemIndex.coerceIn(0, maxOf(0, items.size - 1)), itemPosMs)
  }

  /** A downloaded book's play spec as the queue Media3 starts (a car play, a resumption). Its
   * cover file goes as the artwork provider's URI for [artworkAuthority], which the car can
   * open ([ArtworkProvider.itemArtwork]). */
  fun startPositionOf(spec: CarPlaySpec, artworkAuthority: String): MediaItemsWithStartPosition {
    val tracks = withItemArtwork(spec.tracks, artworkAuthority)
    val queue = buildQueue(
      tracks, spec.clips, spec.book, spec.startIndex, spec.positionInTrack, endsEarly = spec.endsEarly,
    )
    return MediaItemsWithStartPosition(queue.items, queue.index, queue.positionMs)
  }

  /** [tracks] with each cover as a loaded item may carry it ([ArtworkProvider.itemArtwork], for
   * [artworkAuthority]). Every track of a book shares its cover: each is converted once. */
  fun withItemArtwork(tracks: List<TrackSpec>, artworkAuthority: String): List<TrackSpec> {
    val shared = HashMap<String, String>()
    return tracks.map { t ->
      t.artwork?.let { a -> t.copy(artwork = shared.getOrPut(a) { ArtworkProvider.itemArtwork(a, artworkAuthority) }) } ?: t
    }
  }

  /** A whole-file item (a multi-file book without chapter clips). */
  fun toMediaItem(t: TrackSpec, fileIndex: Int, book: BookRef?, load: Double?, endsEarly: Boolean): MediaItem {
    val metadata = MediaMetadata.Builder()
      .setTitle(t.title)
      .setArtist(t.artist ?: "")
      .setAlbumTitle(t.album ?: t.title)
      .setExtras(
        extras(
          fileIndex, 0.0, 0.0, t.duration,
          clip = false, book = book, track = t, load = load, endsEarly = endsEarly,
        ),
      )
      .apply { artworkUriOf(t)?.let { setArtworkUri(it) } }
      .build()
    return MediaItem.Builder()
      .setUri(t.url)
      .setMediaId(t.id)
      .setMediaMetadata(metadata)
      .build()
  }

  /** A clipped item for one chapter: the file's URL clipped to the chapter's in-file range,
   * titled with the chapter (so the lock screen and the car's queue show the chapter). */
  fun toClipItem(
    clip: ClipSpec,
    tracks: List<TrackSpec>,
    book: BookRef?,
    load: Double?,
    endsEarly: Boolean,
  ): MediaItem {
    val t = tracks.getOrNull(clip.fileIndex) ?: tracks.first()
    val title = clip.title.ifEmpty { t.title }
    val metadata = MediaMetadata.Builder()
      .setTitle(title)
      .setArtist(t.artist ?: "")
      .setAlbumTitle(t.album ?: t.title)
      .setExtras(
        extras(
          clip.fileIndex, clip.startInFile, clip.endInFile, t.duration,
          clip = true, book = book, track = t, load = load, endsEarly = endsEarly,
        ),
      )
      .apply { artworkUriOf(t)?.let { setArtworkUri(it) } }
      .build()
    val clipping = MediaItem.ClippingConfiguration.Builder()
      .setStartPositionMs((clip.startInFile * 1000).toLong())
      .apply { if (clip.endInFile > 0) setEndPositionMs((clip.endInFile * 1000).toLong()) }
      .build()
    return MediaItem.Builder()
      .setUri(t.url)
      .setMediaId("${t.id}#${clip.startInFile}")
      .setMediaMetadata(metadata)
      .setClippingConfiguration(clipping)
      .build()
  }

  /** The artwork URI an item carries, which Media3 hands to every controller and the platform
   * session: never a server URL, whose query holds the media token (fe#349). The module and a
   * play spec name a streamed cover by its token-free URI and a cover file by the artwork
   * provider's ([ArtworkProvider.itemArtwork]), so this only stops a URL that came some
   * other way. */
  private fun artworkUriOf(t: TrackSpec): Uri? =
    t.artwork?.takeUnless(RemoteArtwork::isRemote)?.let(Uri::parse)

  private fun extras(
    fileIndex: Int,
    startInFile: Double,
    endInFile: Double,
    fileDuration: Double,
    clip: Boolean,
    book: BookRef?,
    track: TrackSpec,
    load: Double?,
    endsEarly: Boolean,
  ) = Bundle().apply {
    putInt(KEY_FILE_INDEX, fileIndex)
    putDouble(KEY_START_IN_FILE, startInFile)
    putDouble(KEY_END_IN_FILE, endInFile)
    putDouble(KEY_FILE_DURATION, fileDuration)
    putBoolean(KEY_CLIP, clip)
    putString(KEY_BOOK_TITLE, track.title)
    track.relPath?.let { putString(KEY_REL_PATH, it) }
    if (book != null) {
      putString(KEY_CONNECTION, book.connectionId)
      putLong(KEY_LIBRARY, book.libraryId)
      putString(KEY_PATH, book.path)
    }
    load?.let { putDouble(KEY_LOAD, it) }
    if (endsEarly) putBoolean(KEY_ENDS_EARLY, true)
  }

  private fun entryFor(clip: ClipSpec, tracks: List<TrackSpec>) = TimelineMap.Entry(
    fileIndex = clip.fileIndex,
    startInFile = clip.startInFile,
    endInFile = clip.endInFile,
    fileDuration = tracks.getOrNull(clip.fileIndex)?.duration ?: 0.0,
    clip = true,
  )

  /** The mapping entry an item carries, or null for an item without our extras. */
  fun entryOf(item: MediaItem?): TimelineMap.Entry? {
    val e = item?.mediaMetadata?.extras ?: return null
    if (!e.containsKey(KEY_FILE_INDEX)) return null
    return TimelineMap.Entry(
      fileIndex = e.getInt(KEY_FILE_INDEX),
      startInFile = e.getDouble(KEY_START_IN_FILE),
      endInFile = e.getDouble(KEY_END_IN_FILE),
      fileDuration = e.getDouble(KEY_FILE_DURATION),
      clip = e.getBoolean(KEY_CLIP),
    )
  }

  /** The book title an item carries (else its album title), for the playlist metadata. */
  fun bookTitleOf(item: MediaItem?): CharSequence? =
    item?.mediaMetadata?.extras?.getString(KEY_BOOK_TITLE) ?: item?.mediaMetadata?.albumTitle

  /** The book an item belongs to, or null (an item loaded without a book, e.g. an older JS). */
  fun bookOf(item: MediaItem?): BookRef? {
    val e = item?.mediaMetadata?.extras ?: return null
    val connection = e.getString(KEY_CONNECTION) ?: return null
    val path = e.getString(KEY_PATH) ?: return null
    return BookRef(connection, e.getLong(KEY_LIBRARY), path)
  }

  /** The tag of the app's load an item came from ([KEY_LOAD]), or null (a queue the service
   * built itself, an older JS's load). */
  fun loadOf(item: MediaItem?): Double? {
    val e = item?.mediaMetadata?.extras ?: return null
    return if (e.containsKey(KEY_LOAD)) e.getDouble(KEY_LOAD) else null
  }

  /** Whether the end of the item's queue is short of the book's ([KEY_ENDS_EARLY]). */
  fun endsEarly(item: MediaItem?): Boolean = item?.mediaMetadata?.extras?.getBoolean(KEY_ENDS_EARLY) == true

  /** The library-relative path of the file an item plays ([KEY_REL_PATH]), or null (an item
   * without our extras, or a track id of another shape). */
  fun relPathOf(item: MediaItem?): String? = item?.mediaMetadata?.extras?.getString(KEY_REL_PATH)
}

/**
 * Whether a file's chapter clips fit in the Java heap (fe#194). Each clip is its own media
 * period, and ExoPlayer prepares the next clip about a buffer's length before the boundary while
 * the current one still plays, so two extractors over the same file are alive at every chapter
 * boundary. Media3's Mp4Extractor keeps the whole sample table on the Java heap (offsets,
 * sizes, timestamps, flags and accumulated sizes: about 33 bytes per sample, plus the stsz box
 * while parsing), and an MP4 holds one AAC sample per 1024 audio samples. A 23.5 h m4b at
 * 44.1 kHz (3.65 M samples) needs about 120 MB per extractor, so two of them ran out of the
 * emulator's 192 MB heap at every boundary. Such a file plays as ONE whole-file item instead:
 * one extractor for the whole book (the lock screen then scrubs the file, without prev/next
 * chapter; the app's own chapters are file-based and unchanged).
 *
 * Only MP4-family files (m4b, m4a, mp4...) are counted, and a file whose container the URL and
 * id don't name is counted as MP4: MP3, FLAC, Ogg, WAV, ADTS and Matroska extractors seek
 * without a per-sample table. Pure Kotlin (unit-tested on the JVM).
 */
object ClipBudget {
  /** AAC frames per second at 48 kHz (1024 samples each): the upper end for audiobooks. */
  const val SAMPLES_PER_SECOND = 48_000.0 / 1024
  /** Java heap per MP4 sample while an extractor holds its table (measured ~33, rounded up). */
  const val BYTES_PER_SAMPLE = 36.0
  /** Heap kept free for everything else (the app, the loader's sample buffers). */
  const val RESERVE_BYTES = 64L * 1024 * 1024

  private val LIGHT_CONTAINER = Regex("""\.(mp3|flac|ogg|oga|opus|wav|aac|mka|webm)(?=$|[?&#])""")

  /** The heap one extractor's sample table takes for [t], 0 when its container has none. */
  fun tableBytes(t: TrackSpec): Long {
    if (t.duration <= 0.0) return 0L
    val names = listOf(t.id, decoded(t.url)).map { it.lowercase() }
    if (names.any { LIGHT_CONTAINER.containsMatchIn(it) }) return 0L
    return (t.duration * SAMPLES_PER_SECOND * BYTES_PER_SAMPLE).toLong()
  }

  /** True when two of [t]'s extractors (the playing clip and the next) fit in [heapBytes]. */
  fun clipsFit(t: TrackSpec, heapBytes: Long): Boolean = 2 * tableBytes(t) + RESERVE_BYTES <= heapBytes

  /**
   * The file indexes among [clips] that must play as whole-file items. A file whose duration
   * is unknown (0) is as long as its clips reach into it ([reach]): an unknown length is no
   * reason to clip a long m4b.
   */
  fun wholeFiles(tracks: List<TrackSpec>, clips: List<ClipSpec>, heapBytes: Long): Set<Int> =
    clips.groupBy { it.fileIndex }.filter { (i, fileClips) ->
      val t = tracks.getOrNull(i) ?: return@filter false
      !clipsFit(if (t.duration > 0.0) t else t.copy(duration = reach(fileClips)), heapBytes)
    }.keys

  /**
   * How far a file's [clips] reach into it. A clip "to end" (`endInFile <= 0`, the file's last
   * chapter as the JS sends it) is taken to run as long as the file's longest clip that names
   * its end, so a book of a few long chapters is not counted a chapter short.
   */
  private fun reach(clips: List<ClipSpec>): Double {
    val longest = clips.filter { it.endInFile > 0.0 }
      .maxOfOrNull { it.endInFile - it.startInFile }?.coerceAtLeast(0.0) ?: 0.0
    return clips.maxOf {
      if (it.endInFile > 0.0) maxOf(it.startInFile, it.endInFile) else it.startInFile + longest
    }
  }

  private fun decoded(url: String): String =
    try {
      URLDecoder.decode(url, "UTF-8")
    } catch (_: IllegalArgumentException) {
      url
    }
}

/** Every item of the player's queue, in order. */
fun Player.mediaItems(): List<MediaItem> = List(mediaItemCount) { getMediaItemAt(it) }

/**
 * The book-relative paths of a loaded queue's FILES, in file-index order (fe#134), so JS can
 * map the service's track index through the order the service really plays instead of the
 * manifest's. Each item carries its file's path in its extras ([MediaItems.KEY_REL_PATH], fe#172).
 * Null when an item has no path, two items of one file disagree, or a file index has no item:
 * JS then keeps its own order. Pure Kotlin (unit-tested on the JVM).
 */
object LoadedFiles {
  /** One item of the queue: the path of the file it plays (null when unknown) and its index. */
  data class Item(val path: String?, val fileIndex: Int)

  /** The library-relative path a track id names (JS's `<libraryId>:<relPath>`), or null when
   * the id has another shape. A path may hold a ':' itself: only the library id goes. */
  fun pathOf(trackId: String): String? {
    val colon = trackId.indexOf(':')
    if (colon <= 0 || colon == trackId.length - 1) return null
    return trackId.substring(colon + 1)
  }

  fun paths(items: List<Item>): List<String>? {
    if (items.isEmpty()) return null
    val byIndex = HashMap<Int, String>()
    for (item in items) {
      if (item.fileIndex < 0) return null
      val path = item.path ?: return null
      val known = byIndex.put(item.fileIndex, path)
      if (known != null && known != path) return null
    }
    val count = byIndex.keys.max() + 1
    return List(count) { i -> byIndex[i] ?: return null }
  }

  /** The [paths] of a player's queue. */
  fun of(player: Player): List<String>? =
    paths(
      player.mediaItems().mapIndexed { i, item ->
        Item(MediaItems.relPathOf(item), MediaItems.entryOf(item)?.fileIndex ?: i)
      },
    )
}

/**
 * Translates between the media items the engine plays and the FILE-based timeline the JS store
 * works in. The store thinks in (fileIndex, positionInFile); each engine item is one chapter clip
 * or one whole file. Built from each item's extras ([MediaItems.entryOf]), so it is right for a
 * queue the module loaded and for one the service loaded. Pure Kotlin (unit-tested on the JVM).
 */
class TimelineMap(val entries: List<Entry>) {
  data class Entry(
    val fileIndex: Int,
    /** Seconds; 0 for a whole-file item. */
    val startInFile: Double,
    /** Seconds; <= 0 means to the end of the file. */
    val endInFile: Double,
    /** The FILE's duration in seconds (0 when unknown). */
    val fileDuration: Double,
    val clip: Boolean,
  ) {
    /** The item's own length in ms, null when it runs to the end of a file of unknown length. */
    val lengthMs: Long?
      get() {
        val end = if (endInFile > startInFile) endInFile else fileDuration
        return if (end > 0) ((end - startInFile) * 1000).toLong().coerceAtLeast(0L) else null
      }
  }

  /** True when the items are chapter clips (positions need translating). */
  val clipped: Boolean get() = entries.any { it.clip }

  /** (fileIndex, seconds-within-file) -> (item index, item-relative ms). */
  fun fileToItem(fileIndex: Int, fileRelSec: Double): Pair<Int, Long> {
    // Fallback candidate: the latest clip of this file that starts at or before the
    // target, else the file's first clip (when the target precedes every clip).
    var candidate = -1
    for (i in entries.indices) {
      val c = entries[i]
      if (c.fileIndex != fileIndex) continue
      val end = if (c.endInFile > c.startInFile) c.endInFile else Double.MAX_VALUE
      if (fileRelSec >= c.startInFile && fileRelSec < end) {
        return Pair(i, (((fileRelSec - c.startInFile) * 1000).toLong()).coerceAtLeast(0L))
      }
      if (candidate < 0 || c.startInFile <= fileRelSec) candidate = i
    }
    // Position not inside any clip of that file (a gap between chapters, or rounding past
    // the last boundary). Snap to the candidate and measure the offset against THAT
    // clip's start - measuring against the file's first clip seeked into the wrong
    // chapter's content. Clamp within the chosen clip so we never cross its clipped end;
    // before the first clip the negative offset clamps to 0 (the clip's start).
    val idx = candidate.coerceAtLeast(0)
    val clip = entries.getOrNull(idx)
    val start = clip?.startInFile ?: 0.0
    val clipLenMs = clip?.let {
      if (it.endInFile > it.startInFile) ((it.endInFile - it.startInFile) * 1000).toLong() else Long.MAX_VALUE
    } ?: Long.MAX_VALUE
    return Pair(idx, (((fileRelSec - start) * 1000).toLong()).coerceIn(0L, clipLenMs))
  }

  /** (item index, item-relative ms) -> (fileIndex, seconds-within-file). */
  fun itemToFile(itemIndex: Int, itemRelMs: Long): Pair<Int, Double> =
    toFile(entries.getOrNull(itemIndex), itemIndex, itemRelMs)

  /** The FILE duration for an item (seconds, 0 when unknown). */
  fun fileDurationAt(itemIndex: Int): Double = entries.getOrNull(itemIndex)?.fileDuration ?: 0.0

  /** One progress tick in the store's terms: the FILE it is in, the place in that file and the
   * file's duration, in seconds. */
  data class Sample(val fileIndex: Int, val position: Double, val duration: Double) {
    /** An item transition can arrive without a preceding tick, including at a nonzero chapter. */
    fun trackChangeEvent(): Map<String, Any> =
      mapOf("index" to fileIndex, "position" to position, "duration" to duration)
  }

  /** The tick for the controller at [positionMs] in item [itemIndex], whose own duration is
   * [durationMs] (not positive when unknown). The duration is the engine's own measure of the
   * FILE where the item tells it ([measureOf]: the store stops a move past it, fe#351), else the
   * file's from the entry (the server's). The file index rides along: Media3 reports a new
   * item's place before its item change, and the store must not read that place, or that
   * length, as the old file's. */
  fun sample(itemIndex: Int, positionMs: Long, durationMs: Long): Sample {
    val (fileIndex, inFile) = itemToFile(itemIndex, positionMs)
    val position = if (clipped) inFile else positionMs / 1000.0
    return Sample(fileIndex, position, measureOf(itemIndex, durationMs) ?: fileDurationAt(itemIndex))
  }

  /** The engine's own measure of item [itemIndex]'s FILE in seconds, read from the item's
   * duration [durationMs], or null when the item does not tell it (no duration yet, or a clip
   * that ends inside its file). A whole-file item's duration is the file's. A chapter clip's is
   * the clip's, which ends where the engine has the file end when the clip runs to the file's
   * end (the file's last chapter, and the only one of a book with a chapter per file: most
   * multi-file MP3 books, the ones an engine measures short), or when it came out shorter than
   * its bounds (the file ends inside the chapter, as the engine measures it): the file's
   * measure is then the clip's start plus its length. */
  private fun measureOf(itemIndex: Int, durationMs: Long): Double? {
    if (durationMs <= 0) return null
    val length = durationMs / 1000.0
    val entry = entries.getOrNull(itemIndex)
    if (entry == null || !entry.clip) return length
    val bounds = entry.endInFile - entry.startInFile
    return if (bounds <= 0 || length < bounds - CLIP_CUT_SHORT_S) entry.startInFile + length else null
  }

  companion object {
    /** How much shorter than its bounds a clip's duration must be for the engine to have ended
     * the file inside it ([measureOf]): a clip is its bounds long to the millisecond otherwise. */
    const val CLIP_CUT_SHORT_S = 0.5

    /** One item's (entry, index, item-relative ms) -> (fileIndex, seconds-within-file). An item
     * without our extras (null [entry]) is taken as a whole file at its own index. */
    fun toFile(entry: Entry?, itemIndex: Int, itemRelMs: Long): Pair<Int, Double> =
      if (entry == null) Pair(itemIndex, itemRelMs / 1000.0) else Pair(entry.fileIndex, entry.startInFile + itemRelMs / 1000.0)
  }
}
