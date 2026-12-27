package expo.modules.audiosiloplayer

/**
 * Where a skip that JS never sees lands (headphones, the lock screen's and the car's skip
 * buttons): [AudiobookPlayer.seekBack] and [AudiobookPlayer.seekForward]. Each item is one chapter
 * or one file, so a skip held to the item it began in stuck at its start: headphones' previous
 * could never leave a chapter (fe#247). iOS has the same rule by file
 * (`TransportReports.skipPlace`). The app's own skip (`skipPlace` in `book-queue.ts`) crosses
 * files too, with the same step from an item's start, but without the last item's rule below.
 * Pure Kotlin.
 */
internal object SkipPlace {
  /** This near an item's start a press back leaves it even when the length before is unknown. */
  const val AT_START_MS = 1_000L

  /**
   * [deltaMs] on from [positionMs] of item [item], in play order across the queue's [count] items.
   * [lengthMs]: an item's length, null when unknown; such an item is never skipped over.
   *  - Back stops at the start of the item after it, or, from that start, goes to its start.
   *  - Forward from an earlier item goes into the last one only where that is inside it, else to
   *    its start: a skip never ends a book from the chapter before its last.
   */
  fun of(item: Int, positionMs: Long, deltaMs: Long, count: Int, lengthMs: (Int) -> Long?): MoveLandings.Target {
    val last = count - 1
    var i = item
    var at = positionMs + deltaMs
    while (at < 0 && i > 0) {
      val before = lengthMs(i - 1)
        ?: return MoveLandings.Target(if (i == item && positionMs <= AT_START_MS) i - 1 else i, 0L)
      i--
      at += before
    }
    while (i < last) {
      val length = lengthMs(i) ?: break
      if (at < length) break
      at -= length
      i++
    }
    if (i == last) {
      val length = lengthMs(i)
      if (i != item && (length == null || at >= length)) at = 0L
      else if (length != null) at = minOf(at, length)
    }
    return MoveLandings.Target(i, maxOf(0L, at))
  }
}
