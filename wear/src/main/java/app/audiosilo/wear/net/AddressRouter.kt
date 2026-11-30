// Which of the account's addresses the watch uses now (the twin of
// targets/watch/Net/AddressRouter.swift and its Core/AddressPick.swift): re-picked at launch, on
// coming to the foreground and every 90 s while in it. Home, then away, else the paired URL (with no
// home address, the paired URL, then away standing in for it, fe#519), each only once a tokenless
// probe answered this server's id (AddressPicker, fe#560). While none has, a token waits for the pick
// and goes nowhere ([AddressRouter.tokenBase], [AddressRouter.proven]). A background worker picks for
// itself (`AddressPicker.pick` over its own network), so this is the foreground's pick only; a book's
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
import java.io.IOException
import java.time.Instant
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class AddressRouter(
  private val scope: CoroutineScope,
  private val clock: () -> Instant = Instant::now,
  private val probe: ServerIdProbe = { ApiClient.probeServerId(it) },
) {
  private val pick = MutableStateFlow<String?>(null)

  /** The address in use (Sync and account shows it). */
  val current: StateFlow<String?> = pick.asStateFlow()

  private val generation = AtomicInteger()

  /** Counts sign-outs: a request still waiting for the pick then sends nothing. */
  private val signOuts = AtomicInteger()

  /** A pick is in flight, which a request waiting for its address joins ([proven]). */
  @Volatile private var picking = false

  /** What the last pick to land proved (url null: nothing), by its generation. */
  private class Landed(val generation: Int, val url: String?)

  @Volatile private var landed: Landed? = null

  /** When the pick answered. */
  @Volatile private var provenAt: Instant = Instant.EPOCH

  /** Moves when the pick moves, lands or is dropped: what a waiting request waits for. */
  private val changes = MutableStateFlow(0)
  private var timer: Job? = null

  /**
   * The address for `account` now, for what carries no token (the server check, the address shown):
   * the pick while it is still one of its own; with none, `AddressPicker.unproven`.
   */
  fun base(account: Account): String =
    AddressPicker.tokenBase(pick.value, account.serverUrl, account.addresses) ?: AddressPicker.unproven(account.serverUrl, account.addresses)

  /**
   * Where the token may go now (`AddressPicker.tokenBase`): null while no address has answered as this
   * server, and again once the pick's answer is [HOME_RECHECK] old: the watch may be on another
   * network by then, where the paired URL of its home network can be another box (fe#560).
   */
  fun tokenBase(account: Account): String? =
    if (aged(provenAt, clock())) null else AddressPicker.tokenBase(pick.value, account.serverUrl, account.addresses)

  /**
   * Where the token may go, once the pick allows it: the pick in flight is joined (a launch's, or a
   * newer one that dropped it), else one is made (`home`, asked as it begins: false for a background
   * one, `AddressPicker.candidates`). Null when no address answered as this server, after a sign-out
   * meanwhile, or when the pick it made was dropped.
   */
  suspend fun proven(account: Account, home: () -> Boolean = { true }): String? {
    val session = signOuts.get()
    var made = false
    while (session == signOuts.get()) {
      // Read before the state it waits on.
      val seen = changes.value
      tokenBase(account)?.let { return it }
      if (!picking) {
        if (made) return null
        made = true
        begin(account, home())
      }
      val joined = generation.get()
      changes.first { it != seen }
      // It landed: its answer is as new as one of our own, also when nothing answered.
      val l = landed
      if (l != null && l.generation == joined && session == signOuts.get()) {
        return AddressPicker.tokenBase(l.url, account.serverUrl, account.addresses)
      }
    }
    return null
  }

  /** Taken before the server check asks ([proved]). */
  val mark: Int
    get() = generation.get()

  /**
   * The server check at `url`, asked with no token since `mark` and more patiently than a probe (a
   * slow link), answered as this server: it is the pick while nothing else is. Never home (only a
   * pick takes it), nor over a pick in flight or made since.
   */
  fun proved(url: String, since: Int, account: Account) {
    if (since != generation.get() || picking || tokenBase(account) != null) return
    if (!AddressPicker.isOwn(url, account.serverUrl, account.addresses) || AddressPicker.isHome(url, account.addresses)) return
    move(url)
  }

  /** `url` no longer answers as this server (`UnauthorizedOrigin.stands`): not the pick any more. */
  fun disproved(url: String) {
    if (pick.value?.let { AddressPicker.sameURL(it, url) } == true) move(null)
  }

  private fun move(url: String?) {
    provenAt = clock()
    pick.value = url
    changes.update { it + 1 }
  }

  /** Start on the address the sign-in answered at (already proven: the exchange checked it). */
  fun start(at: String?) {
    drop()
    move(at)
  }

  /**
   * Pick now (`AddressPicker.pick`), in [scope] so a request that joined it ([proven]) and gave up
   * leaves it to land. The answer is dropped when a newer pick, a sign-in, a leave or a sign-out came
   * first.
   */
  suspend fun repick(account: Account) = begin(account, home = true).await()

  /**
   * Start a pick. With nothing proven yet and a home address to ask, the address to fall back to is
   * asked beside it and is the pick as soon as it answers, so a token away from home never waits out
   * the home probe. A background pick (`home` false) never stays on home: it answers the request that
   * asked, the paired URL being the home address, and is asked again for the next.
   */
  private fun begin(account: Account, home: Boolean): Deferred<Unit> {
    val mine = generation.incrementAndGet()
    picking = true
    val all = AddressPicker.candidates(account.serverUrl, account.addresses, home)
    val last = all.last().takeIf { account.addresses?.home != null && all.size > 1 && tokenBase(account) == null }
    val early =
      last?.let {
        scope.async {
          val id = probe(last)
          if (mine == generation.get() && id == account.serverId && tokenBase(account) == null) move(last)
          id
        }
      }
    return scope.async {
      val url =
        AddressPicker.pick(account.serverUrl, account.addresses, account.serverId, home) {
          if (early != null && AddressPicker.sameURL(it, last)) early.await() else probe(it)
        }
      if (mine == generation.get()) {
        picking = false
        landed = Landed(mine, url)
        move(url?.takeIf { home || !AddressPicker.isHome(it, account.addresses) })
      }
    }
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
   * it again, and nothing takes its place unasked. A probe still in flight is dropped too, or its
   * answer would land home after this.
   */
  fun leaveHome(account: Account) {
    drop()
    if (pick.value?.let { AddressPicker.isHome(it, account.addresses) } == true) move(null)
  }

  /** Signed out: no pick. */
  fun reset() {
    signOuts.incrementAndGet()
    drop()
    move(null)
  }

  private fun drop() {
    generation.incrementAndGet()
    picking = false
    changes.update { it + 1 }
  }

  companion object {
    /** How often home is asked again in the foreground, and how long an answer proves its address (seconds). */
    const val HOME_RECHECK = 90.0

    /** Whether an answer at `provenAt` is too old to prove its address. A clock set back is no proof either. */
    internal fun aged(provenAt: Instant, now: Instant): Boolean = now.secondsSince(provenAt).let { it < 0 || it >= HOME_RECHECK }
  }
}

/**
 * A book run's server (BookWorker), at an address proven for now (`first`, null when none answered as
 * the account's server: every request is then no answer, as offline). The run's pick was proven on the
 * network its probe ran over, and a run can outlast that network: on the phone's connection the
 * watch leaves the house mid-book, where the same private address (home, or the paired URL) may be
 * another box. So a pick `HOME_RECHECK` old is made again with no token, as the foreground does,
 * before the next request carries the token. One that proves nothing ends the run.
 */
class ProvenBookServer(
  private val account: Account,
  first: String?,
  private val probe: ServerIdProbe,
  private val clock: () -> Instant = Instant::now,
  private val client: (String) -> BookServer,
) : BookServer {
  private var server = first?.let(client)
  private var provenAt = clock()

  private suspend fun proven(): BookServer {
    if (server != null && AddressRouter.aged(provenAt, clock())) {
      server = AddressPicker.pick(account.serverUrl, account.addresses, account.serverId, probe = probe)?.let(client)
      provenAt = clock()
    }
    return server ?: throw IOException("no address of the server answers")
  }

  override suspend fun item(ref: BookRef): Book = proven().item(ref)

  override suspend fun chapters(ref: BookRef): ChaptersResponse = proven().chapters(ref)

  override suspend fun progress(ref: BookRef): ProgressRow? = proven().progress(ref)

  override suspend fun prepareRenditions(ref: BookRef): RenditionsAnswer = proven().prepareRenditions(ref)

  override suspend fun renditionStatus(ref: BookRef): RenditionsAnswer = proven().renditionStatus(ref)

  override suspend fun download(libraryId: Long, file: String, from: Long, ifRange: String?): Fetched =
    proven().download(libraryId, file, from, ifRange)
}
