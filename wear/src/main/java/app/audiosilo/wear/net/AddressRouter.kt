// Which of the account's addresses the watch uses now (the twin of
// targets/watch/Net/AddressRouter.swift and its Core/AddressPick.swift): re-picked at launch, on
// coming to the foreground and every 90 s while in it. Home, then away, else the paired URL (with no
// home address, the paired URL, then away standing in for it, fe#519), each only once a tokenless
// probe answered this server's id (AddressPicker, fe#560). While none has, a token waits for the pick
// and goes nowhere ([AddressRouter.tokenBase], [AddressRouter.proven]). A background worker picks for
// itself (`AddressPicker.pick` over its own network), so this is the foreground's pick only; a book's
// long run keeps its own pick proven with ProvenBookServer, below.
package app.audiosilo.wear.net

import android.os.SystemClock
import app.audiosilo.wear.core.APIError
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
  /** The probe with a longer wait, for an address with none left to try after it (`AddressPicker.pick`). */
  private val patient: ServerIdProbe? = null,
  private val probe: ServerIdProbe,
) {
  private val pick = MutableStateFlow<String?>(null)

  /** The address in use (Sync and account shows it). */
  val current: StateFlow<String?> = pick.asStateFlow()

  private val generation = AtomicInteger()

  /** Counts sign-outs: a request still waiting for the pick then sends nothing. */
  private val signOuts = AtomicInteger()

  /** Counts sign-ins: a request of the sign-in before makes no pick once more ([proven]). */
  private val signIns = AtomicInteger()

  /** A pick is in flight, which a request waiting for its address joins ([proven]). */
  @Volatile private var picking = false

  /** What the last pick to land proved (url null: nothing), by its generation, and when it asked. */
  private class Landed(val generation: Int, val url: String?, val asked: Instant)

  @Volatile private var landed: Landed? = null

  /**
   * When each address that answered as this server was asked. Not when its answer was read: a frozen
   * process can read one much later, on another network.
   */
  private val proofs = HashMap<String, Instant>()

  /** When an address was last disproved: an answer asked for before that proves nothing. */
  private val disproofs = HashMap<String, Instant>()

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
    pick.value?.takeIf { holds(it) }?.let { AddressPicker.tokenBase(it, account.serverUrl, account.addresses) }

  /**
   * Whether a client made for `url` may send the token there now, asked before each of its requests:
   * it can outlast the proof it was made on (a freeze between two of them), and the proof can end first
   * (leaving home, [disproved]). `left`: what the proof must have left (seconds).
   */
  fun holds(url: String, left: Double = 0.0): Boolean =
    proofs[AddressPicker.trimSlashes(url)]?.let { !aged(it, clock(), left) } == true

  /** `url` answered as this server, asked then. False when it was disproved since. */
  private fun proof(url: String, asked: Instant): Boolean {
    val key = AddressPicker.trimSlashes(url)
    if (disproofs[key]?.let { asked < it } == true) return false
    // A slow pick's answer is no older than one asked for since.
    proofs[key] = maxOf(asked, proofs[key] ?: asked)
    return true
  }

  /**
   * Where the token may go, once the pick allows it: the pick in flight is joined (a launch's, or a
   * newer one that dropped it), else one is made (`home`, asked as it begins: false for a background
   * one, `AddressPicker.candidates`). Its own pick dropped (leaving home), it makes one more: null
   * there was no word on an address, and a Send again exchanged anew for it (fe#552). Null when no
   * address answered as this server, after a sign-out meanwhile, or when the second pick was dropped
   * too.
   */
  suspend fun proven(account: Account, home: () -> Boolean = { true }): String? {
    val session = signOuts.get()
    val signIn = signIns.get()
    var made: Int? = null
    var again = false
    while (session == signOuts.get()) {
      // Read before the state it waits on.
      val seen = changes.value
      tokenBase(account)?.let { return it }
      if (!picking) {
        // Its own landed too old to count, was dropped for the second time, or by a sign-in (these are
        // the addresses of the one before, and its pick would move the new one's).
        if (made == generation.get() || again || (made != null && signIn != signIns.get())) return null
        again = made != null
        begin(account, home())
        made = generation.get()
      }
      val joined = generation.get()
      changes.first { it != seen }
      // It landed, or one made since: its answer is as new as one of our own, also when nothing answered
      // (unless it was read only after a freeze, or its address was let go since: leaving home).
      val l = landed
      if (l != null && l.generation >= joined && session == signOuts.get() && !aged(l.asked, clock()) && l.url?.let { holds(it) } != false) {
        return AddressPicker.tokenBase(l.url, account.serverUrl, account.addresses)
      }
    }
    return null
  }

  /**
   * `url` no longer answers as this server (`UnauthorizedOrigin.stands`): not the pick any more, and no
   * answer it gave before this makes it one again (a pick in flight). On the main thread, as everything
   * here.
   */
  fun disproved(url: String) {
    val key = AddressPicker.trimSlashes(url)
    proofs.remove(key)
    disproofs[key] = clock()
    if (pick.value?.let { AddressPicker.sameURL(it, url) } == true) move(null)
  }

  private fun move(url: String?) {
    pick.value = url
    changes.update { it + 1 }
  }

  /**
   * Start on the address the sign-in answered at (already proven: the exchange, sent at `asked`, checked
   * it; null when it did not answer there itself).
   */
  fun start(at: String?, asked: Instant = clock()) {
    signIns.incrementAndGet()
    drop()
    // What an account before this one proved is not this one's.
    proofs.clear()
    move(at?.takeIf { proof(it, asked) })
  }

  /**
   * Pick now (`AddressPicker.pick`), in [scope] so a request that joined it ([proven]) and gave up
   * leaves it to land. The answer is dropped when a newer pick, a sign-in, a leave or a sign-out came
   * first.
   */
  suspend fun repick(account: Account) = begin(account, home = true).await()

  /**
   * Start a pick. With nothing proven yet (or its proof about to run out, as at each recheck) and a
   * home address to ask, the address to fall back to is asked beside it and is the pick as soon as it
   * answers, so a token away from home never waits out the home probe (not while the pick is home, only
   * its proof too old: the recheck at home would leave for away and come back). A background pick
   * (`home` false) never stays on home: it answers the request that asked, the paired URL being the home
   * address, and is asked again for the next. An address asked in vain has no proof left.
   */
  private fun begin(account: Account, home: Boolean): Deferred<Unit> {
    val mine = generation.incrementAndGet()
    picking = true
    val asked = clock()
    val all = AddressPicker.candidates(account.serverUrl, account.addresses, home)
    val atHome = pick.value?.let { AddressPicker.isHome(it, account.addresses) } == true
    val lasts = tokenBase(account)?.let { holds(it, PICK) } == true
    val last = all.last().takeIf { account.addresses?.home != null && all.size > 1 && !lasts && !atHome }
    val early =
      last?.let {
        scope.async {
          val id = (patient ?: probe)(last)
          if (mine == generation.get() && id == account.serverId) {
            val none = tokenBase(account) == null
            if (proof(last, asked) && none) move(last)
          }
          id
        }
      }
    return scope.async {
      val url =
        AddressPicker.pick(
          account.serverUrl, account.addresses, account.serverId, home,
          patient = if (early != null) { _ -> early.await() } else patient,
          probe = probe,
        )
      if (mine == generation.get()) {
        picking = false
        for (silent in all.takeWhile { it != url }) proofs.remove(AddressPicker.trimSlashes(silent))
        val proven = url?.takeIf { proof(it, asked) }
        landed = Landed(mine, proven, asked)
        move(proven?.takeIf { home || !AddressPicker.isHome(it, account.addresses) })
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
    account.addresses?.home?.let { proofs.remove(AddressPicker.trimSlashes(it)) }
    if (pick.value?.let { AddressPicker.isHome(it, account.addresses) } == true) move(null)
  }

  /** Signed out: no pick. */
  fun reset() {
    signOuts.incrementAndGet()
    drop()
    proofs.clear()
    disproofs.clear()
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

    /** What a proof must have left for a pick to ask home alone: the longest pick, and some (seconds). */
    private const val PICK = 15.0

    /** The clock a proof is aged by: it runs on while the watch sleeps, and no one can set it. */
    val SINCE_BOOT: () -> Instant = { Instant.ofEpochMilli(SystemClock.elapsedRealtime()) }

    /**
     * Whether an answer asked for at `provenAt` is too old to prove its address, or will be in `left`
     * seconds. A clock set back is no proof either.
     */
    internal fun aged(provenAt: Instant, now: Instant = SINCE_BOOT(), left: Double = 0.0): Boolean =
      now.secondsSince(provenAt).let { it < 0 || it + left >= HOME_RECHECK }
  }
}

/**
 * A book run's server (BookWorker), at an address proven for now (`first`, asked at `asked`, null when none
 * answered as the account's server: every request then throws `whyNoAnswer`, as offline). The run's pick was
 * proven on the network its probe ran over, and a run can outlast that network: on the phone's
 * connection the watch leaves the house mid-book, where the same private address (home, or the paired
 * URL) may be another box. So a pick `HOME_RECHECK` old is made again with no token, as the foreground
 * does, before the next request carries the token. One that proves nothing ends the run. So does a
 * session that is no longer the one signed in (`holds`): a Send again ends the token it replaces
 * (fe#555), and that 401 would fail the book for good.
 */
class ProvenBookServer(
  private val account: Account,
  first: String?,
  private val probe: ServerIdProbe,
  private val patient: ServerIdProbe? = null,
  private val clock: () -> Instant = Instant::now,
  asked: Instant = clock(),
  private val whyNoAnswer: suspend () -> Exception = { IOException("no address of the server answers") },
  private val holds: () -> Boolean = { true },
  private val client: (String) -> BookServer,
) : BookServer {
  private var server = first?.let(client)

  /** When the address was asked; null once another server answered there. */
  @Volatile private var provenAt: Instant? = asked

  /** Another server answers there now: asked again before the next request. */
  fun disproved() {
    provenAt = null
  }

  private suspend fun proven(): BookServer {
    val asked = clock()
    if (server != null && provenAt?.let { AddressRouter.aged(it, asked) } != false) {
      server = AddressPicker.pick(account.serverUrl, account.addresses, account.serverId, patient = patient, probe = probe)?.let(client)
      provenAt = asked
    }
    return server ?: throw whyNoAnswer()
  }

  /** Asked again after a 401: the session may have been replaced while the request was on its way. */
  private suspend fun <T> ask(request: suspend (BookServer) -> T): T {
    val server = proven()
    if (!holds()) throw IOException("signed in again")
    return try {
      request(server)
    } catch (e: APIError) {
      if (e.status == 401 && !holds()) throw IOException("signed in again", e)
      throw e
    }
  }

  override suspend fun item(ref: BookRef): Book = ask { it.item(ref) }

  override suspend fun chapters(ref: BookRef): ChaptersResponse = ask { it.chapters(ref) }

  override suspend fun progress(ref: BookRef): ProgressRow? = ask { it.progress(ref) }

  override suspend fun prepareRenditions(ref: BookRef): RenditionsAnswer = ask { it.prepareRenditions(ref) }

  override suspend fun renditionStatus(ref: BookRef): RenditionsAnswer = ask { it.renditionStatus(ref) }

  override suspend fun download(libraryId: Long, file: String, from: Long, ifRange: String?): Fetched =
    ask { it.download(libraryId, file, from, ifRange) }
}
