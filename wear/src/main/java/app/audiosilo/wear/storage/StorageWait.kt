// The waiting screen's way out (fe#505). An unreadable session, account, places, acks, sync-state,
// open-span, open-span-move or sent-places file (`Files.storageGate`) holds the watch on "Waiting
// to read your watch storage." and is read again every 5 s. Once the wait has lasted
// `OFFER_AFTER_MS` the screen offers Start over, and a fresh pair from the phone needs no wait: either moves the files that still do not read aside, in their own folder
// as `<name>.unreadable-<epoch ms>` (never deleted, never written over), and the watch goes on as
// if they were missing.
package app.audiosilo.wear.storage

import app.audiosilo.wear.core.JsonFile
import java.io.File
import java.nio.file.FileAlreadyExistsException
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

  /** Whether any of the files does not read now: what Start over could move aside. */
  fun blocked(): Boolean = files.any(::unreadable)

  /**
   * Move each file that does not read now aside. A file that reads again meanwhile stays and is
   * used: one that read between the check and the move (a durable write landing) is moved back.
   * Returns the files still in the way: ones that would not move (the wait goes on).
   */
  fun setAside(epochMs: Long = System.currentTimeMillis()): List<File> =
    files.filter { file ->
      if (!unreadable(file)) return@filter false
      // Not moved: still in the way unless it reads (or went) meanwhile.
      val aside = moveAside(file, epochMs) ?: return@filter unreadable(file)
      if (!unreadable(aside)) putBack(aside, file)
      unreadable(file)
    }

  companion object {
    /** How long the files stay unreadable before the screen offers Start over. */
    const val OFFER_AFTER_MS = 30_000L

    const val SUFFIX = ".unreadable-"

    /** Names tried past `<name>.unreadable-<epoch ms>` when one is taken (a clock set back). */
    private const val NAME_TRIES = 16

    /** There, and its bytes can't be read (what the stores count as Unreadable, not Missing). */
    fun unreadable(file: File): Boolean =
      try {
        file.readBytes()
        false
      } catch (_: Exception) {
        !JsonFile.gone(file)
      }

    /** `file` moved beside itself under a name not yet taken (never over an earlier one), or null. */
    private fun moveAside(file: File, epochMs: Long): File? {
      val folder = file.absoluteFile.parentFile ?: return null
      for (i in 0 until NAME_TRIES) {
        val aside = File(folder, "${file.name}$SUFFIX${epochMs + i}")
        try {
          NioFiles.move(file.toPath(), aside.toPath())
          return aside
        } catch (_: FileAlreadyExistsException) {
          continue
        } catch (_: Exception) {
          return null
        }
      }
      return null
    }

    /** Back where it was, unless a new file took its place meanwhile (that one is newer). */
    private fun putBack(aside: File, file: File) {
      try {
        NioFiles.move(aside.toPath(), file.toPath())
      } catch (_: Exception) {
        // Kept aside: the file in its place, or none, is what the stores read.
      }
    }
  }
}
