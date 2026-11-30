package app.audiosilo.wear.core

/** A listening document may be unreadable at launch. Keep subsequent edits in their original
 * order and apply them to the disk value once it reads. Each queued save captures only the edits
 * made before it, so a later seek or acknowledgement never lands ahead of its listening event.
 * The owning store serializes calls. Only Initial.read also runs on the durable writer.
 */
internal class RestoredDocument<T : Any>(private val file: JsonFile<T>?, private val empty: T) {
  private class Initial<T : Any>(val file: JsonFile<T>?, val empty: T) {
    private var kept: T? = null

    @Synchronized
    fun read(): T? {
      kept?.let { return it }
      val value = when (val load = file?.load()) {
        JsonLoad.Unreadable -> return null
        is JsonLoad.Value -> load.value
        else -> empty
      }
      kept = value
      return value
    }
  }

  private var initial: Initial<T>? = Initial(file, empty)
  private var current = empty
  private var changes = emptyList<(T) -> T>()
  // Without a writer the caller retries the last requested save on the next read.
  private var retry: (() -> T?)? = null

  init { reload() }

  private fun reload() {
    val start = initial ?: return
    val base = start.read() ?: return
    current = changes.fold(base) { value, change -> change(value) }
    changes = emptyList()
    initial = null
    retry?.let { file?.writeWhenReady(it) }
    retry = null
  }

  val loaded: Boolean
    get() {
      reload()
      return initial == null
    }

  val value: T
    get() {
      reload()
      return current
    }

  fun update(save: Boolean = true, change: (T) -> T) {
    reload()
    val next = change(current)
    if (initial == null && next == current) return
    current = next
    if (initial != null) changes = changes + change
    if (save) save()
  }

  fun save() {
    reload()
    val start = initial
    if (start == null) {
      file?.write(current)
      return
    }
    val snapshot = changes
    val resolve = { start.read()?.let { snapshot.fold(it) { value, change -> change(value) } } }
    if (file?.writeWhenReady(resolve) == false) retry = resolve
  }

  fun clear() {
    initial = null
    changes = emptyList()
    retry = null
    current = empty
    file?.write(null)
  }
}
