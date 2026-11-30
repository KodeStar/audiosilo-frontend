// The waiting screen's way out (fe#505). An unreadable session, account, places, acks or sync-state
// file holds the watch on "Waiting to read your watch storage." and is read again every 5 s. Once
// the wait has lasted `OFFER_AFTER_MS` the screen offers Start over, and a fresh pair from the
// phone needs no wait: either moves the files that still do not read aside, in their own folder
// as `<name>.unreadable-<epoch ms>` (never deleted), and the watch goes on as if they were missing.
package app.audiosilo.wear.storage

import java.io.File
import java.nio.file.Files as NioFiles

class StorageWait(
  /** The files whose read decides the wait. */
  private val files: List<File>,
  /** A monotonic clock in ms (the tests' seam). */
  private val nowMs: () -> Long = { System.nanoTime() / 1_000_000 },
) {
  /** When the current wait began, null while not waiting. */
  private var since: Long? = null

  /** The storage did not read (again): true once that has lasted long enough to offer Start over. */
  fun stillWaiting(): Boolean {
    val now = nowMs()
    val start = since ?: now.also { since = it }
    return now - start >= OFFER_AFTER_MS
  }

  /** The storage read: a later wait starts its own count. */
  fun ended() {
    since = null
  }

  /**
   * Move each file that does not read now aside. A file that reads again meanwhile stays and is
   * used. Returns the files still in the way: ones that would not move (the wait goes on).
   */
  fun setAside(epochMs: Long = System.currentTimeMillis()): List<File> =
    files.filter { unreadable(it) && !it.renameTo(File(it.absoluteFile.parentFile, "${it.name}$SUFFIX$epochMs")) && unreadable(it) }

  companion object {
    /** How long the files stay unreadable before the screen offers Start over. */
    const val OFFER_AFTER_MS = 30_000L

    const val SUFFIX = ".unreadable-"

    /** There, and its bytes can't be read (what the stores count as Unreadable, not Missing). */
    fun unreadable(file: File): Boolean =
      try {
        file.readBytes()
        false
      } catch (_: Exception) {
        !(NioFiles.notExists(file.toPath()) || file.absoluteFile.parentFile?.isFile == true)
      }
  }
}
