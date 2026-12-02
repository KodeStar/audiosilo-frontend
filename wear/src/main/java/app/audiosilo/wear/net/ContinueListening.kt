// Continue listening on the watch (decision 3: no library browsing in v1; the twin of
// targets/watch/Net/ContinueListening.swift): `GET /me/progress`, the books started and not
// finished, newest first, at most 10. The rows carry no titles, so each book's `/item` is read
// on Refresh or once a day and kept (items/, also what offline playback needs). The rows also keep each book's server
// place for a downloaded book to open at when the pull before play gets no answer (`keptPlace`).
package app.audiosilo.wear.net

import app.audiosilo.wear.core.APIError
import app.audiosilo.wear.core.BookRef
import app.audiosilo.wear.core.ContinueOrder
import app.audiosilo.wear.core.ContinueRow
import app.audiosilo.wear.core.ContinueRows
import app.audiosilo.wear.core.Book
import app.audiosilo.wear.core.DurableWriter
import app.audiosilo.wear.core.JsonLoad
import app.audiosilo.wear.core.JsonFile
import app.audiosilo.wear.core.ProgressRow
import app.audiosilo.wear.core.RenditionPlan
import app.audiosilo.wear.core.orNull
import app.audiosilo.wear.storage.Files
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer

class ContinueListening(private val files: Files, private val onItemRead: (BookRef, Book) -> Unit = { _, _ -> }) {
  private val file = JsonFile(files.continueRows, ListSerializer(ContinueRow.serializer()))

  private val _rows = MutableStateFlow(emptyList<ContinueRow>())
  /** The kept rows were read (or replaced by a refresh): an unreadable file is read again until then. */
  private var loaded = false

  private fun reload() {
    if (loaded) return
    when (val kept = file.load()) {
      JsonLoad.Unreadable -> return
      is JsonLoad.Value -> _rows.value = kept.value
      else -> Unit
    }
    loaded = true
  }

  init { reload() }

  val rows: StateFlow<List<ContinueRow>> = _rows.asStateFlow()

  private val _loading = MutableStateFlow(false)
  val loading: StateFlow<Boolean> = _loading.asStateFlow()

  /** Why the last refresh failed ("" when it did not). */
  private val _problem = MutableStateFlow("")
  val problem: StateFlow<String> = _problem.asStateFlow()

  /**
   * Bumped by each refresh and by `clear`: an answer an older one was waiting for (an account
   * since signed out or replaced, or just an older read) is dropped.
   */
  private val generation = AtomicInteger()
  /** A failed read after proof waits for Home's backoff even when another proof arrives. */
  private var waitingForRetry = false

  /**
   * Read the rows again. The kept file is only a cache of `/me/progress` (fe#540): one that does
   * not read is tried once more first, and then rebuilt from the answer and written over, as
   * `server.json` is, so it never holds Refresh back. Without an answer it stays as it was.
   * `client`: the account's server, waited for while it is asked who answers; throws why none does
   * (`AppModel.serverClient`), null once signed out.
   */
  suspend fun refresh(refreshTitles: Boolean = false, afterProof: Boolean = false, client: suspend () -> ApiClient?) {
    reload()
    val mine = generation.incrementAndGet()
    fun current() = mine == generation.get()
    _loading.value = true
    try {
      val api = client() ?: return
      val all = api.allProgress()
      val next =
        ContinueRows.build(
          all,
          cached = { files.loadItem(it)?.book },
          previous = _rows.value,
          refreshTitles = refreshTitles,
          fetch = { ref ->
            orNull { api.item(ref) }?.also { book ->
              if (current()) {
                // The item file is decoded whole: off the main thread. Asked again there: a
                // sign-out while it waits for the thread clears the items (`Files.clearItems`).
                withContext(Dispatchers.IO) { files.refreshTitle(ref, book, ::current) }
                // And after it: a sign-out or a newer refresh meanwhile must not retag a copy.
                if (current()) onItemRead(ref, book)
              }
            }
          },
          stillWanted = ::current,
        ) ?: return
      if (!current()) return
      _rows.value = next
      // Fresher than any copy an unreadable file holds: never read over them later.
      loaded = true
      _problem.value = ""
      file.write(next)
    } catch (e: CancellationException) {
      throw e
    } catch (e: APIError) {
      // A proxy's 401 is no sign-out (fe#499): said as the proxy's.
      if (current()) _problem.value = if (e.status == 401) RenditionPlan.message(RenditionPlan.refusal(e)) ?: "" else CANT_REACH
    } catch (_: Exception) {
      if (current()) _problem.value = CANT_REACH
    } finally {
      if (current()) {
        waitingForRetry = afterProof && _problem.value == CANT_REACH
        _loading.value = false
      }
    }
  }

  /**
   * The server's place for `ref` as the last refresh read it, for a downloaded book whose pull
   * before play got no answer (the player): offline it opens there, never at 0 under the
   * server's place. A newer place of the watch's own still wins (Resume.plan).
   */
  fun keptPlace(ref: BookRef): ProgressRow? {
    reload()
    return _rows.value.firstOrNull { it.ref == ref }?.keptPlace()
  }

  fun clear(writer: DurableWriter? = null) {
    generation.incrementAndGet()
    waitingForRetry = false
    loaded = true
    _loading.value = false
    _rows.value = emptyList()
    _problem.value = ""
    if (!file.write(null)) writer?.submit(JsonFile.writerKey(file.file)) { file.write(null) }
  }

  /**
   * A fresh proof ([AddressRouter.onProof]): "Can't reach your server." goes over the rows shown
   * (`ContinueOrder.problemAfterProof`). True when the list is to be read again: the last refresh got
   * no answer (or a server error), and none is under way.
   */
  fun reachedServer(): Boolean {
    val problem = _problem.value
    if (_loading.value || waitingForRetry || problem != CANT_REACH) return false
    _problem.value = ContinueOrder.problemAfterProof(problem, _rows.value.size)
    return true
  }

  companion object {
    const val CANT_REACH = ContinueOrder.CANT_REACH
  }
}
