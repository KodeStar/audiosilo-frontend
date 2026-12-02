// Continue listening's rule, a port of targets/watch/Core/ContinueOrder.swift (the phone's
// `isInProgress` (progress-view.ts) and Home's order (home-model.ts)): the books started and not
// finished, newest `updated_at` first.
package app.audiosilo.wear.core

import kotlinx.coroutines.delay

object ContinueOrder {
  const val CANT_REACH = "Can't reach your server."

  /**
   * The problem left once an address proves the server again: only the connection's own goes, and
   * only over rows to show. An empty list keeps it until it is read again: a list never read is not
   * said to hold nothing (`problemAfterProof` in targets/watch/Core/ContinueOrder.swift).
   */
  fun problemAfterProof(problem: String, rows: Int): String = if (problem == CANT_REACH && rows > 0) "" else problem

  /** Home owns the wait. Recheck after sleeping before obtaining a client for this read. */
  suspend fun retry(needed: () -> Boolean, read: suspend () -> Unit) {
    var seconds = 10L
    while (needed()) {
      delay(seconds * 1000)
      if (!needed()) return
      read()
      seconds = (seconds * 2).coerceAtMost(60)
    }
  }

  /**
   * The note above Continue listening's rows, null with rows to show. An empty list says it is
   * loading before a failed refresh's problem, as a refresh is already under way.
   */
  fun status(total: Int, visible: Int, loading: Boolean, problem: String): String? =
    when {
      total == 0 && loading -> "Loading"
      problem.isNotEmpty() -> problem
      visible > 0 -> null
      total > 0 -> "Your books in progress are listed under On the way."
      else -> "Nothing in progress"
    }

  fun inProgress(all: List<ProgressRow>, limit: Int): List<ProgressRow> =
    all
      .filter { !it.finished && it.position > 0 }
      .sortedByDescending { ISOTime.parse(it.updatedAt)?.epochSeconds ?: 0.0 }
      .take(limit)
}

/**
 * A fresh `/item` read's title and author for a copy the watch keeps (the item cache, a
 * download's record) after a server retag (fe#217; `TitleRefresh` in
 * targets/watch/Core/ContinueOrder.swift): the server's word, but a blank title keeps the one
 * shown. Null when neither changed, so an unchanged read writes nothing.
 */
object TitleRefresh {
  data class Names(val title: String, val author: String?)

  fun of(title: String, author: String?, fresh: Book): Names? {
    val named = fresh.title.ifBlank { title }
    return if (named != title || fresh.author != author) Names(named, fresh.author) else null
  }
}
