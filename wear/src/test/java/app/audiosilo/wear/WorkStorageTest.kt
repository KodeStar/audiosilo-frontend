package app.audiosilo.wear

import android.database.sqlite.SQLiteDiskIOException
import android.database.sqlite.SQLiteException
import android.database.sqlite.SQLiteFullException
import androidx.work.Configuration
import app.audiosilo.wear.net.WorkRequests
import app.audiosilo.wear.net.isWorkStorageFailure
import app.audiosilo.wear.net.storageAwareExecutor
import java.io.IOException
import java.util.concurrent.CompletionException
import java.util.concurrent.Executor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class WorkStorageTest {
  @Test
  fun launchInstallsStorageHandlersForWorkManager() {
    assertTrue(
      "WorkManager must use the watch's configuration at first use",
      Configuration.Provider::class.java.isAssignableFrom(AudioSiloApp::class.java),
    )
    Dispatchers.setMain(StandardTestDispatcher())
    try {
      assertNotNull(AudioSiloApp().workManagerConfiguration.initializationExceptionHandler)
    } finally {
      Dispatchers.resetMain()
    }
  }

  @Test
  fun cleanupAndForceStopRollbackDoNotEscapeTheTaskExecutor() {
    val rollback = object : SQLiteException() {
      override val message = "cannot rollback - no transaction is active (code 1 SQLITE_ERROR)"
    }
    val failures = mutableListOf<Throwable>()
    val executor = storageAwareExecutor(Executor(Runnable::run)) { failures += it }
    val init = IllegalStateException("Database inaccessible", SQLiteFullException())
    for (failure in listOf(rollback, init)) executor.execute { throw failure }
    assertEquals(listOf(rollback, init), failures)
    assertFalse(SQLiteException().isWorkStorageFailure())
    assertTrue(IllegalStateException(IOException("write failed: ENOSPC (No space left on device)")).isWorkStorageFailure())
    assertFalse("not a storage failure", IllegalStateException(IOException("Broken pipe")).isWorkStorageFailure())
    val looped = RuntimeException()
    looped.initCause(RuntimeException(looped))
    assertFalse("a cause cycle ends", looped.isWorkStorageFailure())
    assertThrows(IllegalArgumentException::class.java) { executor.execute { throw IllegalArgumentException("invalid work") } }
  }

  @Test
  fun fullDiskDefersInitializationAndRetriesFailedOperationsWithoutAnotherTrigger() = runTest {
    var hasSpace = false
    val work = WorkRequests(this) { hasSpace }
    var attempts = 0
    work.submit("sync") {
      attempts++
      when (attempts) {
        1 -> throw SQLiteFullException()
        2 -> throw CompletionException(SQLiteDiskIOException())
      }
    }
    runCurrent()
    assertEquals("a full volume must not open WorkManager", 0, attempts)
    hasSpace = true
    advanceTimeBy(3 * WorkRequests.RETRY_MS)
    runCurrent()
    assertEquals(3, attempts)
  }

  @Test
  fun signOutDropsDeferredBooksAndSyncBeforeTheNextAccountEnqueues() = runTest {
    var hasSpace = false
    val work = WorkRequests(this) { hasSpace }
    val ran = mutableListOf<String>()
    work.submit("book:a") { ran += "old book" }
    work.submit("sync") { ran += "old sync" }
    runCurrent()
    work.submit("book", dropPrefix = "book:") { ran += "cancel books" }
    work.submit("sync", cancel = true) { ran += "cancel sync" }
    work.submit("book:a") { ran += "new book" }
    work.submit("sync") { ran += "new sync" }
    runCurrent()
    hasSpace = true
    advanceTimeBy(WorkRequests.RETRY_MS)
    runCurrent()
    assertEquals(listOf("cancel books", "cancel sync", "new book", "new sync"), ran)
  }

  // fe#459: a full disk held a cancellation back with the enqueues, so what it ends went on.
  @Test
  fun aFullDiskDoesNotHoldACancellationBack() = runTest {
    var hasSpace = false
    var open = false
    val work = WorkRequests(this, { open }) { hasSpace }
    val ran = mutableListOf<String>()
    work.submit("book:a") { ran += "book a" }
    work.submit("book:b", cancel = true) { ran += "cancel book b" }
    runCurrent()
    assertEquals("a full volume is not where WorkManager opens", emptyList<String>(), ran)
    open = true
    work.submit("sync-periodic", cancel = true) { ran += "cancel backstop" }
    runCurrent()
    assertEquals(listOf("cancel backstop"), ran)
    advanceTimeBy(WorkRequests.RETRY_MS)
    runCurrent()
    assertEquals(listOf("cancel backstop", "cancel book b"), ran)
    hasSpace = true
    advanceTimeBy(WorkRequests.RETRY_MS)
    runCurrent()
    assertEquals(listOf("cancel backstop", "cancel book b", "book a"), ran)
  }

  // fe#459: a request the database keeps refusing, with room on the disk, held every other back.
  @Test
  fun aRequestThatKeepsFailingHoldsBackOnlyItsOwnKind() = runTest {
    val work = WorkRequests(this) { true }
    val ran = mutableListOf<String>()
    var opens = false
    work.submit("book", dropPrefix = "book:") { if (opens) ran += "cancel books" else throw SQLiteDiskIOException() }
    work.submit("book:a") { ran += "next account's book" }
    work.submit("sync") { ran += "sync" }
    runCurrent()
    assertEquals("the book waits for the cancellation before it", listOf("sync"), ran)
    opens = true
    advanceTimeBy(WorkRequests.RETRY_MS)
    runCurrent()
    assertEquals(listOf("sync", "cancel books", "next account's book"), ran)
  }

  // fe#459: every new ask while the disk is full left one more run to enqueue.
  @Test
  fun aNewestRequestTakesThePlaceOfTheOneWaiting() = runTest {
    var hasSpace = false
    val work = WorkRequests(this) { hasSpace }
    val ran = mutableListOf<String>()
    for (n in 1..3) work.submit("sync", newest = true) { ran += "sync $n" }
    for (n in 1..2) work.submit("book:a") { ran += "book $n" }
    runCurrent()
    hasSpace = true
    advanceTimeBy(WorkRequests.RETRY_MS)
    runCurrent()
    assertEquals("a book's restart is never lost to a plain ask after it", listOf("sync 3", "book 1", "book 2"), ran)
  }

  // fe#459: a refusal that is no storage failure is not tried again here, so its asker must hear.
  @Test
  fun aRequestRefusedForGoodSaysSoOnce() = runTest {
    val work = WorkRequests(this) { true }
    var refused = 0
    var ran = 0
    work.submit("sync", newest = true, failed = { refused++ }) { throw IllegalStateException("refused") }
    work.submit("sync-periodic", failed = { refused++ }) { ran++ }
    advanceTimeBy(3 * WorkRequests.RETRY_MS)
    runCurrent()
    assertEquals(1, refused)
    assertEquals(1, ran)
  }
}
