// Continue listening's rule, a port of targets/watch/Core/ContinueOrder.swift (the phone's
// `isInProgress` (progress-view.ts) and Home's order (home-model.ts)): the books started and not
// finished, newest `updated_at` first.
package app.audiosilo.wear.core

object ContinueOrder {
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
