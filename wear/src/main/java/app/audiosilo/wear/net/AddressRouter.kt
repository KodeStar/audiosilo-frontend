// Which of the account's addresses the watch uses now (the twin of
// targets/watch/Net/AddressRouter.swift): re-picked at launch, on coming to the foreground and
// every 90 s while in it. Home only after a tokenless probe answered this server's id
// (AddressPicker); else away; else the paired URL. With no home address, away stands in for a paired
// URL that does not answer as this server, so a sign-in through away stays there until the paired
// URL works again (fe#519), and a token waits for that pick instead of going to the paired URL
// unasked ([AddressRouter.tokenBase], [AddressRouter.proven]). A background worker picks for itself
// (`AddressPicker.pick` over its own network), so this is the foreground's pick only; a book's
// long run keeps its own pick proven with ProvenBookServer, below.
package app.audiosilo.wear.net

import app.audiosilo.wear.core.Account
import app.audiosilo.wear.core.AddressPicker
import app.audiosilo.wear.core.Book
import app.audiosilo.wear.core.BookRef
import app.audiosilo.wear.core.BookServer
import app.audiosilo.wear.core.ChaptersResponse
import app.audiosilo.wear.core.Fetched
import app.audiosilo.wear.core.ProgressRow
import app.audiosilo.wear.core.RenditionsAnswer
import app.audiosilo.wear.core.ServerIdProbe
import app.audiosilo.wear.core.secondsSince
import java.time.Instant
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class AddressRouter(private val scope: CoroutineScope, private val probe: ServerIdProbe = { ApiClient.probeServerId(it) }) {
  private val pick = MutableStateFlow<String?>(null)

  /** The address in use (Sync and account shows it). */
  val current: StateFlow<String?> = pick.asStateFlow()

  private val generation = AtomicInteger()

  /** Counts sign-outs: a request still waiting for the pick then sends nothing. */
  private val signOuts = AtomicInteger()

  /** The pick in flight, which a request waiting for its address joins ([proven]). */
  @Volatile private var picking: Deferred<Unit>? = null
  private var timer: Job? = null

  /**
   * The address for `account` now, for what carries no token (the server check, the address shown):
   * the pick while it is still one of its own. With none (a launch, before the probe), what a home
   * that did not answer leaves: never a home address unproven while another is known.
   */
  fun base(account: Account): String = tokenBase(account) ?: AddressPicker.unproven(account.serverUrl, account.addresses)

  /**
   * Where the token may go now: null while it must wait for the pick (no pick yet, and away stands
   * in for a paired URL not yet asked: `AddressPicker.tokenBase`).
   */
  fun tokenBase(account: Account): String? = AddressPicker.tokenBase(pick.value, account.serverUrl, account.addresses)

  /**
   * Where the token may go, once the pick allows it: the pick in flight is joined (a launch's, or a
   * newer one that dropped it), else one is made (the paired URL asked with no token, never home).
   * Null after a sign-out meanwhile, or when the pick it made was dropped.
   */
  suspend fun proven(account: Account): String? {
    val session = signOuts.get()
    var made = false
    while (session == signOuts.get()) {
      tokenBase(account)?.let { return it }
      val inFlight = picking?.takeIf { !it.isCompleted }
      if (inFlight != null) {
        inFlight.join()
        continue
      }
      if (made) return null
      made = true
      repick(account)
    }
    return null
  }

  /** Start on the address the sign-in answered at (already proven: the exchange checked it). */
  fun start(at: String?) {
    drop()
    pick.value = at
  }

  /**
   * Pick now (`AddressPicker.pick`), in [scope] so a request that joined it ([proven]) and gave up
   * leaves it to land. The answer is dropped when a newer pick, a sign-in, a leave or a sign-out came
   * first.
   */
  suspend fun repick(account: Account) {
    val mine = generation.incrementAndGet()
    val task =
      scope.async(start = CoroutineStart.LAZY) {
        val url = AddressPicker.pick(account.serverUrl, account.addresses, account.serverId, probe)
        if (mine == generation.get()) {
          pick.value = url
          picking = null
        }
      }
    picking = task
    task.start()
    task.await()
  }

  /**
   * Ask again every `HOME_RECHECK` while in the foreground (walking in the door, or the paired URL
   * coming back, raises no event): `AddressPicker.rechecks`.
   */
  fun startRechecks(account: () -> Account?) {
    timer?.cancel()
    timer =
      scope.launch {
        while (isActive) {
          delay((HOME_RECHECK * 1000).toLong())
          val a = account() ?: continue
          if (AddressPicker.rechecks(pick.value, a.serverUrl, a.addresses)) repick(a)
        }
      }
  }

  fun stopRechecks() {
    timer?.cancel()
    timer = null
  }

  /**
   * Going to the background: the watch may join another network before it is back, where another
   * box can hold the same private address, so a home pick is dropped until the next probe proves
   * it again. A probe still in flight is dropped too, or its answer would land home after this.
   */
  fun leaveHome(account: Account) {
    drop()
    val c = pick.value ?: return
    val home = account.addresses?.home ?: return
    if (AddressPicker.sameURL(c, home)) pick.value = AddressPicker.fallback(account.serverUrl, account.addresses)
  }

  /** Signed out: no pick. */
  fun reset() {
    drop()
    signOuts.incrementAndGet()
    pick.value = null
  }

  private fun drop() {
    generation.incrementAndGet()
    picking = null
  }

  companion object {
    /** How often home is asked again in the foreground (seconds). */
    const val HOME_RECHECK = 90.0
  }
}

/**
 * A book run's server (BookWorker), at an address proven for now. The run's pick was proven on the
 * network its probe ran over, and a run can outlast that network: on the phone's connection the
 * watch leaves the house mid-book, where the same private address may be another box. So a home
 * pick `HOME_RECHECK` old is asked again with no token, as the foreground does, before the next
 * request carries the token; a home that no longer answers as this server gives way to the away
 * address for the rest of the run (never back: the next run picks afresh).
 */
class ProvenBookServer(
  private val account: Account,
  first: String,
  private val probe: ServerIdProbe,
  private val clock: () -> Instant = Instant::now,
  private val client: (String) -> BookServer,
) : BookServer {
  private var base = first
  private var server = client(first)
  private var provenAt = clock()

  private suspend fun proven(): BookServer {
    val home = account.addresses?.home ?: return server
    if (!AddressPicker.sameURL(base, home)) return server
    val age = clock().secondsSince(provenAt)
    // A clock set back is no proof either.
    if (age >= 0 && age < AddressRouter.HOME_RECHECK) return server
    val next = AddressPicker.pick(account.serverUrl, account.addresses, account.serverId, probe)
    provenAt = clock()
    if (!AddressPicker.sameURL(next, base)) {
      base = next
      server = client(next)
    }
    return server
  }

  override suspend fun item(ref: BookRef): Book = proven().item(ref)

  override suspend fun chapters(ref: BookRef): ChaptersResponse = proven().chapters(ref)

  override suspend fun progress(ref: BookRef): ProgressRow? = proven().progress(ref)

  override suspend fun prepareRenditions(ref: BookRef): RenditionsAnswer = proven().prepareRenditions(ref)

  override suspend fun renditionStatus(ref: BookRef): RenditionsAnswer = proven().renditionStatus(ref)

  override suspend fun download(libraryId: Long, file: String, from: Long, ifRange: String?): Fetched =
    proven().download(libraryId, file, from, ifRange)
}
