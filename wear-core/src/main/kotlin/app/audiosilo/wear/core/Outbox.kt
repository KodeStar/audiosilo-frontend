// The watch's listening outbox (Sync v2), a port of targets/watch/Core/Outbox.swift (itself the
// sending half of the phone's `src/playback/listening-outbox.ts`; CROSS-REPO section 25). One
// account per watch, so one outbox: events wait here, append-only and immutable, until the server
// answers for them (`POST /me/listening/sync`).
//
// Sending (`flush`): one request in flight, chunks of 200, `sent_at` set per attempt (the body is
// built as it is sent, also by the background SyncWorker: W4 decision 9). Every status but
// `rejected` removes the event; `rejected` moves it to the couldn't-sync list (30 days, at most
// 100). No answer (offline), 401, 403, 404/405 and 5xx keep everything (no PUT fallback: the server
// gate up front). A 413 or `too_many_events` halves the chunk, and one event alone still 413 is
// listed `too_large`; a 400 on a batch sends its events one by one once, and one refused alone is
// listed `invalid`. Before sending, an event older than 89 days is listed `too_old` unsent.
//
// `lastFlushFailed` says the last ANSWER: true from a failed attempt until the server next answers,
// also while a retry is in flight (it is what the 15 s cut reads, so offline the span stays open).
// A file that exists but can't be read is moved aside, never overwritten (`restoredEvents`); one
// that can't be moved either stays in the way, unwritten, until a later save can (`stuck`).
//
// Thread-safe: the app's main thread and the SyncWorker may both call it; one flush runs at a time.
// Given a `DurableWriter`, `outbox.json` and `sync-state.json` are written there, in the order the
// changes were made (each write is queued under the lock that made its change).
package app.audiosilo.wear.core

import java.io.File
import java.time.Instant
import java.util.UUID
import kotlin.math.max
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer

/** An event the server would not take, kept to show (the couldn't-sync list). */
@Serializable
data class CouldNotSync(val event: ListeningEvent, val reason: String, val at: StoredInstant)

/** What Sync status shows, and the server's clock skew. */
@Serializable
data class SyncState(
  val lastSyncAt: StoredInstant? = null,
  val failed: List<CouldNotSync> = emptyList(),
  /** How far ahead of the watch's clock the server's was at the last answer (ms). */
  val clockSkewMs: Double? = null,
)

/**
 * Sends one batch: the ApiClient in the app, a fake in the tests. Throws `APIError` for a server's
 * own answer, anything else for no answer.
 */
fun interface ListeningSyncTransport {
  suspend fun syncListening(request: SyncRequest): SyncResponse
}

class Outbox(
  private val directory: File?,
  private val acks: AckStore,
  private val deviceId: String,
  /**
   * Where `outbox.json`'s writes run, and `sync-state.json`'s in order with them (an event moved to
   * the couldn't-sync list lands there one write before it leaves the outbox, so a kill between the
   * two sends it again, never loses it); null: on the caller's thread.
   */
  private val writer: DurableWriter? = null,
  sentPlacesFile: File? = null,
  private val clock: () -> Instant = Instant::now,
) {
  private val lock = Any()
  private val eventsFile = directory?.let { JsonFile(File(it, "outbox.json"), EVENTS, durable = true, writer = writer) }
  private val stateFile = directory?.let { JsonFile(File(it, SYNC_STATE_FILE), SyncState.serializer(), writer = writer) }
  // The alternate directory must still accept a cut or removal while the normal writer is stuck.
  private val sentWriter = if (sentPlacesFile != null && writer != null) DurableWriter() else null
  private val sentFile = sentPlacesFile?.let { JsonFile(it, SentPlaces.serializer(), durable = true, writer = sentWriter) }
  private var sentPlaces: SentPlaces? = null
  /**
   * `sent-places.json` was read, or there is none (fe#540): false while it is there but can't be
   * read, when nothing is written over it (it may hold a removed or finished book's marker) and
   * `recoverListening` waits. Read again on each ask until it reads.
   */
  private var sentRead = false

  init {
    readSentLocked()
  }

  /** Read `sent-places.json` once it reads (a damaged one counts as none). True once read. */
  private fun readSentLocked(): Boolean {
    if (sentRead) return true
    val load = sentFile?.load()
    if (load == JsonLoad.Unreadable) return false
    sentPlaces = (load as? JsonLoad.Value)?.value?.upgraded()
    sentRead = true
    return true
  }

  /** Whether `sent-places.json` has been read: the launch waits on it (`recoverListening`). */
  val sentPlacesLoaded: Boolean
    get() = synchronized(lock) { readSentLocked() }
  // With a writer, JsonFile.write only queues and answers true: these two flags matter only for an
  // outbox without one (the tests), where a refused write must be tried again on the next save.
  private var sentWriteFailed = false
  private var placeAccount: String? = null
  private var queueWriteAccepted = true

  /** The files it keeps (signing out forgets their writes). */
  val files: List<File>
    get() = listOfNotNull(eventsFile?.file, stateFile?.file, sentFile?.file)

  /** Whether an outbox set aside is still there, beside its `files`. */
  val hasAside: Boolean
    get() = eventsFile?.asides(ASIDE_PREFIX)?.isNotEmpty() == true

  /**
   * Restore the account's cuts before its open span leaves disk or a worker can send listening.
   * Nothing is recovered (and nothing written) while `sent-places.json` does not read: the launch
   * waits on `sentPlacesLoaded` first.
   */
  fun recoverListening(account: String, places: PlaceStore, spans: SpanRecorder) {
    try {
      recoverLocked(account, places, spans)
    } finally {
      // The recovered span's own append, told with the lock released (`changed`).
      if (synchronized(lock) { changedInRecovery.also { changedInRecovery = false } }) onChange?.invoke()
    }
  }

  private fun recoverLocked(account: String, places: PlaceStore, spans: SpanRecorder) {
    synchronized(lock) {
      if (placeAccount == account || !readSentLocked()) return
      val queued = events
      val cuts = SentPlace.lastIn(queued)
      val kept = keptLocked(account).books
      val restored = kept.toMutableMap()
      for ((key, cut) in cuts) restored.merge(key, cut) { old, new -> if (old.overtakenBy(new, queued)) new else old.newer(new) }
      // A removal whose places.json write a full disk held back (the marker is on the other writer)
      // brings no old place back (fe#460). A place heard since comes from the span below. Not an
      // earlier version's marker (no id): a span that version opened after it carries nothing to
      // follow it by, so places.json stands as that version left it.
      places.remove(keys = restored.filterValues { it is SentPlace.Removed && it.id != null }.keys)
      places.recoverCuts(restored.heardPlaces())
      var carried: Pair<String, SentPlace.Heard>? = null
      spans.recover { left ->
        val key = left.ref.key
        val previous = restored[key]
        val closed = queued.firstOrNull { it.id == left.id } as? SpanEvent
        // The book's newest record: the one kept (its writer lands also while the queue's is stuck),
        // or the queue's last one where that surely came later (`overtakenBy`, or none kept). Else
        // the span left here can be from before the kept record: a removal, a finish or a later cut
        // the stuck queue never got.
        val record = kept[key]
        val queuedRecord = cuts[key]?.takeIf { record == null || record.overtakenBy(it, queued) }
        val follows = left.follows(listOfNotNull(record?.mark, queuedRecord?.mark))
        if (closed != null && cuts[key] is SentPlace.Finished) {
          // The book's last span, appended with its finish: its end is the book's end, where the
          // book starts again. An older span left on disk stays forgotten, even if the clock went back.
          val last = queued.lastOrNull { it is SpanEvent && it.heardPlace && it.ref.key == key }
          if (last?.id == left.id) places.recover(left, closed)
          // Behind the record kept, so is the finish: it replaces a removal's marker.
          if (follows) restored[key] = cuts.getValue(key)
          return@recover
        }
        places.recover(left, closed) { place ->
          // A span still open on disk was written after every cut the queue on disk holds (one
          // writer, in order), even across a clock change: a cut's successor or a play after a
          // pause. An independent sent cut may be newer if the old span's removal failed. By
          // place: an earlier version's record (no id) is the same cut as the queue's.
          val followsQueue = closed == null && previous is SentPlace.Heard && previous.place == (cuts[key] as? SentPlace.Heard)?.place
          val heard = SentPlace.Heard(place, left.id)
          val accepted = followsQueue || follows || previous == null || previous.newer(heard) == heard
          if (accepted) carried = key to heard
          accepted
        }
        if (follows) {
          // Its own record from now on, over the one it follows (a marker included): the place it
          // carries, else its move's when it moved nowhere yet (a jump or a restart before its
          // first keep), as the Apple Watch's `restorePlaces` takes its event.
          val own = carried?.takeIf { it.first == key }?.second
            ?: if (Spans.saysSomething(left)) SentPlace.lastIn(listOf(Spans.event(left)))[key] else null
          if (own != null) {
            restored[key] = own
            if (own !== carried?.second) (own as? SentPlace.Heard)?.let { places.recoverCuts(mapOf(key to it.place)) }
            if (previous is SentPlace.Removed) {
              // On disk before the span leaves its file (`append`'s first cut likewise): a kill
              // after that with the marker still there would drop this place at the next launch.
              writePlacesLocked(SentPlaces(account, kept + (key to own)))
              sentWriter?.drain()
            }
          }
        }
      }
      // By id, not by count: a save that finds the stuck outbox readable again joins its events first.
      val known = queued.mapTo(HashSet()) { it.id }
      for ((key, cut) in SentPlace.lastIn(events.filter { it.id !in known })) {
        val open = carried
        if (open != null && open.first == key) {
          // The wire event holds its end to its start, and so does places.json (`PlaceStore.recover`).
          // This record keeps the time actually heard if the clock went back: it is weighed against
          // the cuts made after it, on that clock.
          restored[key] = open.second
        } else {
          // A bare move can emit a heard cut without carrying a five-second place.
          val latest = restored[key]?.newer(cut) ?: cut
          restored[key] = latest
          (latest as? SentPlace.Heard)?.let { places.recoverCuts(mapOf(key to it.place)) }
        }
      }
      placeAccount = account
      if (sentPlaces == null || sentPlaces?.account == account) savePlacesLocked(SentPlaces(account, restored))
    }
  }

  /**
   * Forget the book's place until fresh listening: its download removed (after the player closed
   * its last span and its saved place went), or a finished server row taken at a play.
   */
  fun forgetPlace(ref: BookRef) {
    markRemoved(ref)
    // A kill after the download is removed must see the marker, even with the normal writer stuck.
    sentWriter?.drain()
  }

  /** `forgetPlace`, its wait for the disk off the caller's thread (the main one, at a play). */
  suspend fun forgetPlaceOffMain(ref: BookRef) {
    markRemoved(ref)
    withContext(Dispatchers.IO) { sentWriter?.drain() }
  }

  private fun markRemoved(ref: BookRef) {
    synchronized(lock) {
      val kept = keptLocked(placeAccount ?: return)
      // Its own id: a span opened after it is the book's fresh listening (`OpenSpan.after`).
      val removed = SentPlace.Removed(UUID.randomUUID().toString(), over = SentPlace.lastIn(events)[ref.key]?.id)
      savePlacesLocked(kept.copy(books = kept.books + (ref.key to removed)))
    }
  }

  /** The book's newest resume record (`SentPlace.mark`), kept with each span opened (`OpenSpan.after`); null with none. */
  fun mark(ref: BookRef): String? = synchronized(lock) { placeAccount?.let { keptLocked(it).books[ref.key]?.mark } }

  /**
   * Only fresh queue entries replace a marker. An upload retry never records its chunk again. True
   * when a cut replaced a removal's marker.
   */
  private fun recordPlacesLocked(add: List<ListeningEvent>): Boolean {
    val account = placeAccount ?: return false
    val cuts = SentPlace.lastIn(add)
    val kept = keptLocked(account)
    if (cuts.isEmpty()) {
      // The queue changed all the same, so a prune waiting on the old one gives up: ask again.
      if (sentPlaces?.account == account) savePlacesLocked(kept)
      return false
    }
    savePlacesLocked(kept.copy(books = kept.books + cuts))
    return cuts.keys.any { kept.books[it] is SentPlace.Removed }
  }

  /** The account's resume record, or an empty one when the file holds another account's. */
  private fun keptLocked(account: String) = sentPlaces?.takeIf { it.account == account } ?: SentPlaces(account)

  private fun writePlacesLocked(kept: SentPlaces) {
    if (kept == sentPlaces && !sentWriteFailed) return
    sentPlaces = kept
    sentWriteFailed = sentFile?.write(kept) == false
  }

  private fun savePlacesLocked(kept: SentPlaces) {
    val books = kept.books.toMutableMap()
    val waiting = mutableSetOf<String>()
    val queued = events
    for (event in queued) {
      if (event !is SpanEvent || !event.heardPlace) continue
      val key = event.ref.key
      waiting += key
      val finish = books[key] as? SentPlace.Finished ?: continue
      val at = event.time ?: continue
      if (at > finish.through) books[key] = finish.copy(through = at)
    }
    val marked = kept.copy(books = books)
    writePlacesLocked(marked)
    if (stuck || !queueWriteAccepted) return
    // A record retires once no heard listening of its book waits (fe#460): a marker once the old
    // queue has left, a cut once places.json holds it too. Both on the normal writer, which writes
    // places.json, so after every place asked before has landed; not without one (no order to lean
    // on), where a cut stays.
    val needed = books.filter { (key, value) -> key in waiting || (value is SentPlace.Heard && writer == null) }
    if (needed.size == books.size) return
    // A failed queue write leaves its old cuts on disk. Retire the record only after this
    // queue has landed, and only if neither the queue nor its resume record changed meanwhile.
    val prune = {
      val pruned =
        synchronized(lock) {
          val unchanged = events === queued && sentPlaces == marked
          if (unchanged) writePlacesLocked(marked.copy(books = needed))
          unchanged
        }
      // On disk before any write after it (a span opened with no record to follow, `mark`).
      if (pruned) sentWriter?.drain()
      true
    }
    if (writer == null || sentFile == null) prune() else writer.submit(JsonFile.writerKey(sentFile.file), prune)
  }

  /**
   * The outbox file is there, but could be neither read nor moved aside (`kept`; set before
   * `events` reads it): nothing is written over it, so what waits is in memory alone until a save
   * finds it reads or moves (`saveEventsLocked`).
   */
  private var stuck = false

  /** What waits, oldest first. */
  var events: List<ListeningEvent> = eventsFile?.let(::restoredEvents) ?: emptyList()
    get() = synchronized(lock) { field }
    private set

  private val syncState = RestoredDocument(stateFile, SyncState())
  val syncStateLoaded: Boolean get() = synchronized(lock) { syncState.loaded }

  val state: SyncState
    get() = synchronized(lock) { syncState.value }

  /** The server has not answered since a flush failed (offline, or the server failed). */
  @Volatile
  var lastFlushFailed = false
    private set

  private var chunkSize = MAX_CHUNK

  /** How many appends there were, and how many of them were on the disk at the last `protect`. */
  private var recorded = 0
  @Volatile private var protectedAt = -1
  private var running: CompletableDeferred<Unit>? = null
  private var again = false

  /** The transport the newest `flush` call brought: each chunk goes through it. */
  private var transport: ListeningSyncTransport? = null

  /**
   * Bumped by `discardAll`: an answer or a failure of a request sent before it says nothing about
   * what waits now, and ends that flush.
   */
  private var discards = 0

  /** Whether the server takes a `stay` span now (`listening_stay`); asked as each body is built. */
  @Volatile var takesStay: () -> Boolean = { false }

  /**
   * Told when the server refused a `stay` the flag said it takes (it went again as a `jump`): the
   * server's flag is asked again.
   */
  @Volatile var onStayRefused: (() -> Unit)? = null

  /**
   * Told of every answer's progress rows (the offer check), and of the books whose listens it held
   * (`AckRules.heldListens`).
   */
  @Volatile var onAnswer: ((List<ProgressRow>, Map<BookRef, HeldListen>) -> Unit)? = null

  /** Told whenever the events or the state change (watch-state, Sync status). */
  @Volatile var onChange: (() -> Unit)? = null

  // The document

  /**
   * The outbox file's events, null with none that reads. One there that can't be read (damaged, or
   * another build's format) is moved aside; `stuck` says that failed too, so it is still in the
   * way and must not be written over.
   */
  private fun kept(main: JsonFile<List<ListeningEvent>>): List<ListeningEvent>? {
    val kept = main.load()
    stuck = (kept == JsonLoad.Unreadable || kept == JsonLoad.Corrupt) && !main.setAside(ASIDE_PREFIX)
    return (kept as? JsonLoad.Value)?.value
  }

  /**
   * What waited at the last launch. A file that exists but can't be read is moved aside (`kept`),
   * so the next save never writes over that listening, and joins what waits at a later launch if
   * it reads by then. While it is `stuck` nothing is written (what was set aside earlier stays
   * there, joined in memory alone).
   */
  private fun restoredEvents(main: JsonFile<List<ListeningEvent>>): List<ListeningEvent> {
    val current = kept(main)
    val have = (current ?: emptyList()).map { it.id }.toMutableSet()
    val older = ArrayList<ListeningEvent>()
    val joined = ArrayList<File>()
    for (file in main.asides(ASIDE_PREFIX)) {
      val more = JsonFile(file, EVENTS).read() ?: continue
      older += more.filter { have.add(it.id) }
      joined += file
    }
    val events = older + (current ?: emptyList())
    if (joined.isEmpty() || stuck) return events
    // Gone only once they are safely in the outbox. Waits for the write's first try alone: one
    // that fails is tried again in the background, and what it joined stays for the next launch.
    if (main.writeNow(events.ifEmpty { null })) joined.forEach { it.delete() }
    return events
  }

  /** Store what waits (the lock held). Never over a file that could be neither read nor moved. */
  private fun saveEventsLocked() {
    val file = eventsFile ?: return
    if (stuck) {
      // The file in the way, tried again: it joins if it reads now (first, once each by id), else
      // it is moved aside.
      kept(file)?.let { kept ->
        val have = kept.map { it.id }.toSet()
        events = kept + events.filter { it.id !in have }
      }
    }
    if (!stuck) queueWriteAccepted = file.save(events)
  }

  /**
   * Append closed events (immutable from here); one with a number that is not one, or an id already
   * waiting, is dropped.
   */
  fun append(given: List<ListeningEvent>) {
    val replaced =
      synchronized(lock) {
        val have = events.map { it.id }.toMutableSet()
        val add = given.filter { it.isFinite && have.add(it.id) }
        if (add.isEmpty()) return
        recorded += 1
        events = events + add
        saveEventsLocked()
        recordPlacesLocked(add)
      }
    // A fresh cut replaced a removal's marker: on disk before the place written after it, so a
    // kill never finds that place with the marker that drops it (`recoverListening`, fe#460).
    if (replaced) sentWriter?.drain()
    changed()
  }

  /** A change a launch's recovery made (its lock held), told once the lock is released. */
  private var changedInRecovery = false

  /**
   * Tell `onChange`, never with the lock held: its listener takes a lock of its own, and another
   * thread's change takes the two the other way round (fe#459).
   */
  private fun changed() {
    if (Thread.holdsLock(lock)) changedInRecovery = true else onChange?.invoke()
  }

  /** Every event waiting (signing out is blocked while any is). */
  val unsentCount: Int
    get() = events.size

  /** The couldn't-sync list, entries past 30 days left out. */
  fun couldNotSync(now: Instant? = null): List<CouldNotSync> {
    val t = now ?: clock()
    return state.failed.filter { stillKept(it, t) }
  }

  /** Take one event off the couldn't-sync list. */
  fun discardFailed(id: String) {
    synchronized(lock) {
      syncState.update(save = false) { s -> s.copy(failed = s.failed.filter { it.event.id != id }) }
      syncState.save()
    }
    onChange?.invoke()
  }

  /** Drop everything (the listener chose to discard what waits, then signed out). */
  fun discardAll() {
    synchronized(lock) {
      discards += 1
      transport = null
      again = false
      events = emptyList()
      chunkSize = MAX_CHUNK
      // Nothing waits, so nothing failed: the 15 s cut runs again (the cold-start state).
      lastFlushFailed = false
      // Never joined to another account's outbox at a later launch.
      eventsFile?.asides(ASIDE_PREFIX)?.forEach {
        JsonFile(it, EVENTS, durable = true, writer = writer).write(null)
      }
      // A file still in the way goes with them: the listener chose to drop what waits.
      stuck = false
      saveEventsLocked()
      syncState.clear()
      placeAccount = null
      sentPlaces = null
      // Removed below: an unreadable one goes with the rest of the account's listening.
      sentRead = true
      sentWriteFailed = false
      sentFile?.let { file ->
        val key = JsonFile.writerKey(file.file)
        sentWriter?.forget(listOf(key))
        file.write(null)
        // Account replacement waits on the normal writer for this removal too.
        if (sentWriter != null) writer?.submit(key) { sentWriter.drain() }
      }
    }
    onChange?.invoke()
  }

  /** `generation`: the `discards` the events were sent under; a discard since makes this a no-op. */
  private fun moveToFailed(items: List<Pair<ListeningEvent, String>>, generation: Int? = null) {
    if (items.isEmpty()) return
    synchronized(lock) {
      if (generation != null && generation != discards) return
      val now = clock()
      val ids = items.map { it.first.id }.toSet()
      syncState.update { s ->
        val kept = s.failed.filter { stillKept(it, now) && it.event.id !in ids }
        s.copy(failed = (kept + items.map { CouldNotSync(it.first, it.second, now) }).takeLast(MAX_COULD_NOT_SYNC))
      }
      removeLocked(ids)
    }
    onChange?.invoke()
  }

  private fun removeLocked(ids: Set<String>) {
    if (ids.isEmpty()) return
    val before = events.size
    events = events.filter { it.id !in ids }
    if (events.size != before) {
      saveEventsLocked()
      sentPlaces?.takeIf { it.account == placeAccount }?.let(::savePlacesLocked)
    }
  }

  /**
   * Events older than `GIVE_UP_AGE` go to the list unsent (`too_old`): the server refuses one past
   * 90 days, so it could only wait.
   */
  fun giveUpOld() {
    val now = clock()
    val old = events.filter { e -> e.time?.let { now.secondsSince(it) > GIVE_UP_AGE } ?: false }
    moveToFailed(old.map { it to "too_old" })
  }

  // Sending

  /**
   * Send what waits. One flush at a time: a call while one runs makes it go round once more, through
   * the transport that call brought (the address or the token may have changed).
   */
  suspend fun flush(via: ListeningSyncTransport) {
    val mine = CompletableDeferred<Unit>()
    val wait: CompletableDeferred<Unit>?
    synchronized(lock) {
      transport = via
      wait = running
      if (wait != null) again = true else running = mine
    }
    if (wait != null) {
      wait.await()
      return
    }
    try {
      while (true) {
        synchronized(lock) { again = false }
        flushOnce()
        // In the same step that reads `again`: a call can't slip in between and be lost.
        val done = synchronized(lock) {
          if (again) {
            false
          } else {
            running = null
            transport = null
            true
          }
        }
        if (done) break
      }
    } finally {
      synchronized(lock) {
        if (running === mine) {
          running = null
          transport = null
        }
      }
      mine.complete(Unit)
    }
  }

  private enum class Next {
    MORE,
    STOP,
  }

  private suspend fun flushOnce() {
    giveUpOld()
    repeat(MAX_ROUNDS) {
      // The generation is read with the chunk: a discard in between must not send it as current.
      val (chunk, via, generation) =
        synchronized(lock) {
          if (events.isEmpty()) {
            // Nothing waits, so nothing failed.
            lastFlushFailed = false
            return
          }
          val t = transport ?: return
          Triple(events.take(chunkSize), t, discards)
        }
      if (sendChunk(chunk, via, generation) == Next.STOP) return
    }
  }

  private fun body(events: List<ListeningEvent>, takesStay: Boolean) =
    SyncRequest(
      deviceId = deviceId,
      sentAt = ISOTime.string(clock()),
      events = asServerTakes(events, takesStay),
    )

  private fun discardsNow(): Int = synchronized(lock) { discards }

  /**
   * Either directory can protect listening before its POST. A full disk in both still sends the
   * real event to the server. Each drain returns after the first failed try, and both are asked
   * again at the next chunk. Once both landed there is nothing to wait for until something is
   * recorded: the writes since are the answers' own removals (fe#459).
   */
  private suspend fun protect() {
    if (sentFile == null) return
    val upTo = synchronized(lock) { recorded }
    if (upTo == protectedAt) return
    withContext(Dispatchers.IO) {
      val queued = writer?.drain() != false
      val kept = sentWriter?.drain() != false
      if (queued && kept) protectedAt = upTo
    }
  }

  /** `sentBefore`: the `discards` the chunk was taken under (`flushOnce`). */
  private suspend fun sendChunk(chunk: List<ListeningEvent>, transport: ListeningSyncTransport, sentBefore: Int): Next {
    val tookStay = takesStay()
    try {
      protect()
      if (sentBefore != discardsNow()) return Next.STOP
      val sentAt = clock()
      val answer = transport.syncListening(body(chunk, tookStay))
      if (sentBefore != discardsNow()) return Next.STOP
      apply(answer, chunk, sentAt, clock(), tookStay, sentBefore)
      return Next.MORE
    } catch (e: APIError) {
      if (sentBefore != discardsNow()) return Next.STOP
      if (e.status == 413 || e.code == "too_many_events") {
        if (chunk.size > 1) {
          synchronized(lock) { chunkSize = max(1, chunk.size / 2) }
          return Next.MORE
        }
        moveToFailed(listOf(chunk[0] to "too_large"), sentBefore)
        return Next.MORE
      }
      if (e.status == 400) return sendOneByOne(chunk, transport, sentBefore, tookStay)
      // 401, 403, 404/405, 5xx: keep them for a later try.
      lastFlushFailed = true
      return Next.STOP
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (_: Exception) {
      if (sentBefore != discardsNow()) return Next.STOP
      lastFlushFailed = true
      return Next.STOP
    }
  }

  /**
   * A 400 on a batch: each event alone, once; one still refused alone can never be sent, but a
   * `stay` (a server rolled back under a stale `listening_stay`, whose decoder refuses the start)
   * goes once more as the `jump` every server takes (the phone's `sendOneByOne`, fe#321), and the
   * server is asked again (`onStayRefused`, once), so the next Stay goes as a `jump`. `tookStay`:
   * whether the batch sent its stays as stays.
   */
  private suspend fun sendOneByOne(
    chunk: List<ListeningEvent>,
    transport: ListeningSyncTransport,
    sentBefore: Int,
    tookStay: Boolean,
  ): Next {
    var flagAsked = false
    for (event in chunk) {
      // A batch of one was that event alone already.
      var stay = tookStay
      var sent = Sent.REFUSED
      if (chunk.size > 1) {
        stay = takesStay()
        sent = sendAlone(event, transport, sentBefore, stay)
      }
      if (sent == Sent.REFUSED && stay && event is SpanEvent && event.start == ListeningStart.STAY) {
        if (!flagAsked) {
          flagAsked = true
          onStayRefused?.invoke()
        }
        sent = sendAlone(event, transport, sentBefore, stay = false)
      }
      if (sentBefore != discardsNow()) return Next.STOP
      when (sent) {
        Sent.STOP -> return Next.STOP
        Sent.REFUSED -> moveToFailed(listOf(event to "invalid"), sentBefore)
        Sent.SENT -> {}
      }
    }
    return Next.MORE
  }

  private enum class Sent {
    SENT,
    REFUSED,
    STOP,
  }

  /**
   * Send one event alone (`stay`: a `stay` goes as one, else as a `jump`): `REFUSED` on a 400,
   * `STOP` on no answer, another error or a discard meanwhile.
   */
  private suspend fun sendAlone(event: ListeningEvent, transport: ListeningSyncTransport, sentBefore: Int, stay: Boolean): Sent {
    try {
      val answer = transport.syncListening(body(listOf(event), stay))
      if (sentBefore != discardsNow()) return Sent.STOP
      apply(answer, listOf(event), null, null, stay, sentBefore)
      return Sent.SENT
    } catch (e: APIError) {
      if (sentBefore != discardsNow()) return Sent.STOP
      if (e.status == 400) return Sent.REFUSED
      lastFlushFailed = true
      return Sent.STOP
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (_: Exception) {
      if (sentBefore != discardsNow()) return Sent.STOP
      lastFlushFailed = true
      return Sent.STOP
    }
  }

  /**
   * Apply a sync answer for the events `sent`: each answered one leaves (rejected to the list), the
   * skew is measured when the request's times are known, and a row that kept this device's event
   * has its version acknowledged. `generation`: the `discards` it was sent under; once the account's
   * listening is discarded (another thread, sign-out), the rest of the answer is not written, so
   * the next account inherits none of its state or acks.
   */
  fun apply(
    answer: SyncResponse,
    sent: List<ListeningEvent>,
    sentAt: Instant?,
    answeredAt: Instant?,
    tookStay: Boolean,
    generation: Int? = null,
  ) {
    // The server answered: reachable, so the 15 s cuts run again.
    lastFlushFailed = false
    val results = LinkedHashMap<String, SyncResult>()
    for (r in answer.results ?: emptyList()) results.putIfAbsent(r.id, r)
    val done = HashSet<String>()
    val rejected = ArrayList<Pair<ListeningEvent, String>>()
    for (event in sent) {
      val r = results[event.id] ?: continue // no result: try again later
      if (r.status == "rejected") rejected += event to (r.reason ?: "invalid") else done += event.id
    }
    fun discarded() = generation != null && generation != discards
    synchronized(lock) {
      if (discarded()) return
      removeLocked(done)
    }
    moveToFailed(rejected, generation)
    synchronized(lock) {
      if (discarded()) return
      val skew =
        if (sentAt != null && answeredAt != null) ClockSkew.of(answer.serverTime, sentAt, answeredAt) else null
      val at = clock()
      syncState.update { it.copy(lastSyncAt = at, clockSkewMs = skew ?: it.clockSkewMs) }
    }
    onChange?.invoke()
    if (generation != null && generation != discardsNow()) return
    val rows = answer.progress ?: emptyList()
    for (row in rows) {
      if (AckRules.keptMine(row, deviceId, sent, results)) acks.ack(row.ref, row.version)
    }
    // As sent: a `stay` that went as a `jump` (the flag gone) was held as a listen.
    onAnswer?.invoke(rows, AckRules.heldListens(asServerTakes(sent, tookStay), results))
  }

  companion object {
    /** The sync state's file name in the outbox's folder (the storage wait reads it too). */
    const val SYNC_STATE_FILE = "sync-state.json"
    const val MAX_CHUNK = 200
    const val COULD_NOT_SYNC_KEEP: Double = 30.0 * 24 * 3600
    const val MAX_COULD_NOT_SYNC = 100
    const val GIVE_UP_AGE: Double = 89.0 * 24 * 3600

    /** How many rounds one flush makes at most. */
    const val MAX_ROUNDS = 50

    /**
     * The events as the server takes them now: a `stay` queued while it had `listening_stay` goes as
     * a `jump` once the flag is gone (an older server's decoder refuses the start). The stored event
     * is unchanged and keeps its id, so the answer still matches it.
     */
    fun asServerTakes(events: List<ListeningEvent>, stay: Boolean): List<ListeningEvent> =
      if (stay) {
        events
      } else {
        events.map {
          if (it is SpanEvent && it.start == ListeningStart.STAY) it.copy(start = ListeningStart.JUMP) else it
        }
      }

    private const val ASIDE_PREFIX = "outbox-unread-"
    private val EVENTS = ListSerializer(ListeningEvent.serializer())

    /**
     * Store what waits: nothing waiting removes the file (one folder sync, not a synced `[]`); a
     * missing file reads as an empty outbox at launch.
     */
    private fun JsonFile<List<ListeningEvent>>.save(events: List<ListeningEvent>): Boolean = write(events.ifEmpty { null })

    /** Whether a couldn't-sync entry is still kept (30 days). */
    private fun stillKept(f: CouldNotSync, now: Instant): Boolean = now.secondsSince(f.at) < COULD_NOT_SYNC_KEEP
  }
}
