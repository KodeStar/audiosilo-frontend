// WorkManager uses its own SQLite database, independently of the listening writer.
package app.audiosilo.wear.net

import android.database.sqlite.SQLiteCantOpenDatabaseException
import android.database.sqlite.SQLiteDiskIOException
import android.database.sqlite.SQLiteException
import android.database.sqlite.SQLiteFullException
import android.util.Log
import java.io.IOException
import java.util.concurrent.Executor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

internal fun Throwable.isWorkStorageFailure(): Boolean =
  // Bounded: a cause chain can loop back on itself (initCause across two throwables).
  generateSequence(this) { it.cause }.take(MAX_CAUSES).any {
    it is SQLiteFullException || it is SQLiteDiskIOException || it is SQLiteCantOpenDatabaseException ||
      // A file error only when it names a storage errno: a broken pipe or a bug stays a crash.
      (it is IOException && it.message?.let(STORAGE_ERRNO::containsMatchIn) == true) ||
      // SQLite may auto-rollback on SQLITE_FULL, masking the original error at endTransaction.
      (it is SQLiteException && it.message?.startsWith("cannot rollback - no transaction is active") == true)
  }

private const val MAX_CAUSES = 16
private val STORAGE_ERRNO = Regex("""\b(ENOSPC|EDQUOT|EIO|EROFS)\b""")

/** Cleanup after a job and force-stop reconciliation can throw outside an Operation. */
internal fun storageAwareExecutor(delegate: Executor, failed: (Throwable) -> Unit) =
  Executor { task ->
    delegate.execute {
      try {
        task.run()
      } catch (e: Exception) {
        if (!e.isWorkStorageFailure()) throw e
        failed(e)
      }
    }
  }

/**
 * Submit work in order. A cancellation drops the work it superseded before it reached SQLite, and
 * goes ahead of the enqueues that wait, also on a full volume once WorkManager runs (`isOpen`): it
 * needs little or no room, but a full volume must not be where WorkManager opens. A request that
 * fails on the storage is tried again in `RETRY_MS`, and holds back only its own
 * kind (`group`, fe#459): a book enqueued for the next account must not land before the last one's
 * books were cancelled. The main dispatcher owns the queue. Awaiting an Operation or a retry leaves
 * playback running.
 */
internal class WorkRequests(
  private val scope: CoroutineScope,
  private val isOpen: () -> Boolean = { true },
  private val hasSpace: () -> Boolean,
) {
  private class Request(val name: String, val cancel: Boolean, val failed: () -> Unit, val send: suspend () -> Unit) {
    /** Every book's work together (`book:<name>`, and `book`, their tag), else the one work. */
    val group = name.substringBefore(':')
  }

  private val pending = ArrayDeque<Request>()
  private var draining = false

  /** The groups whose last cancellation, or whose last enqueue, failed: each until its retry is due. */
  private val heldCancels = HashSet<String>()
  private val heldEnqueues = HashSet<String>()

  /**
   * `newest`: takes the place of an earlier enqueue of `name` still waiting (one that asks no less).
   * `failed`: told when WorkManager refused the request for good (not a storage failure, which is
   * tried again): nothing was scheduled, or cancelled.
   */
  fun submit(
    name: String,
    cancel: Boolean = false,
    dropPrefix: String? = null,
    newest: Boolean = false,
    failed: () -> Unit = {},
    request: suspend () -> Unit,
  ) {
    val cancels = cancel || dropPrefix != null
    scope.launch {
      if (cancels) {
        pending.removeAll { it.name == name || (dropPrefix != null && it.name.startsWith(dropPrefix)) }
      } else if (newest) {
        pending.removeAll { it.name == name && !it.cancel }
      }
      pending.addLast(Request(name, cancels, failed, request))
      drain()
    }
  }

  /** The first request nothing holds back: a cancellation, else an enqueue with none of its group before it. */
  private fun next(): Request? =
    pending.firstOrNull { it.cancel && it.group !in heldCancels }
      ?: pending.firstOrNull { r ->
        !r.cancel && r.group !in heldEnqueues && pending.none { it.cancel && it.group == r.group }
      }

  private suspend fun drain() {
    if (draining) return
    draining = true
    try {
      while (true) {
        val request = next() ?: return
        // Gone meanwhile when a later one superseded it.
        if (tryRequest(request)) pending.remove(request) else retryLater(request)
      }
    } finally {
      draining = false
    }
  }

  private fun retryLater(request: Request) {
    val held = if (request.cancel) heldCancels else heldEnqueues
    held += request.group
    scope.launch {
      delay(RETRY_MS)
      held -= request.group
      drain()
    }
  }

  private suspend fun tryRequest(request: Request): Boolean {
    if (!hasSpace() && !(request.cancel && isOpen())) return false
    try {
      request.send()
    } catch (e: Exception) {
      currentCoroutineContext().ensureActive()
      if (e.isWorkStorageFailure()) return false
      Log.w("WorkManager", "Background work request failed", e)
      request.failed()
    }
    return true
  }

  companion object {
    const val RETRY_MS = 30_000L
  }
}
