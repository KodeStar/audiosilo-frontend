package app.audiosilo.wear.storage

import android.content.Context
import android.os.SystemClock
import android.provider.Settings
import app.audiosilo.wear.core.APIError
import app.audiosilo.wear.core.Account
import app.audiosilo.wear.core.AddressPicker
import app.audiosilo.wear.core.RevokeRequest
import app.audiosilo.wear.core.JsonLoad
import app.audiosilo.wear.core.JsonFile
import app.audiosilo.wear.core.ServerAnswer
import app.audiosilo.wear.core.ServerProbe
import app.audiosilo.wear.core.Wire
import app.audiosilo.wear.core.sha256Hex
import app.audiosilo.wear.net.AddressRouter
import app.audiosilo.wear.net.ApiClient
import java.io.File
import java.io.FileOutputStream
import java.time.Instant
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.BadPaddingException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** How a sign-in's exchanged session ended on this watch (`PendingRevokes.takeExchanged`). */
internal enum class SignInEnd {
  /** Its token is the session on disk. */
  KEPT,

  /** The account changed while it was exchanged. */
  MOVED_ON,

  /** The previous account's listening could not be removed. */
  NOT_CLEARED,

  /** The token could not be written. */
  NOT_KEPT,
}

/** A session on disk that a sign-in writes over or empties with no sign-out of its own, and whose it is. */
internal class ReplacedSession(val account: Account, val token: String) {
  /** `base`, where `next`'s sign-in was answered: for this session's token only when it is the same server's. */
  fun at(next: Account, base: String?): String? = base.takeIf { sameServer(next) }

  /** Then `next`'s addresses are this session's too (a server that moved, and the pair that says where). */
  fun sameServer(next: Account): Boolean = account.serverId == next.serverId
}

/**
 * Each former session has its own sealed request, kept across subsequent logins and sign-outs, for
 * `MAX_AGE_MS` at most: a server that never answers again (gone, or reinstalled under a new id)
 * does not keep its token on the watch, or its addresses probed, for good. Its age is counted on
 * the monotonic clock within the boot that wrote it (`ageMs`). A session a sign-in has just been
 * issued has one too until the watch keeps it or not, and so has the one it replaces
 * (`takeExchanged`).
 */
internal class PendingRevokes(
  private val directory: File,
  private val cipher: TokenCipher,
  /** Ms since this boot, deep sleep included: monotonic within a boot (the tests' seam). */
  private val sinceBootMs: () -> Long = SystemClock::elapsedRealtime,
  /** This boot's identity (`bootId`), null when unknown: the age is then the wall clock's. */
  private val boot: () -> String? = { null },
  /**
   * Told whether a request waits, so `ClockChangeReceiver` is on only then (fe#555): true before
   * one is sealed, then what each pass, and each exchanged session once it is kept or ended, leaves.
   */
  private val waiting: (Boolean) -> Unit = {},
  /** Wall-clock ms (the tests' seam). */
  private val nowMs: () -> Long = System::currentTimeMillis,
) {
  private val sending = Mutex()

  /** A pass asked for that has not started: one asked for meanwhile is that pass. */
  private val passQueued = AtomicBoolean(false)

  /**
   * The records of sessions being signed in with now, and of those they replace (`takeExchanged`), by
   * file name: a pass leaves them alone. In memory only: after a kill the session on disk says whether
   * one was kept.
   */
  private val inHand = mutableSetOf<String>()

  /**
   * Held while `inHand` changes, while a request is written and a kill's leftovers are taken
   * (`takeCutShort`), while `waiting` is told (a request sealed meanwhile never finds the receiver
   * turned off after it), and while a write time moves (`inBootAge`: a pass and `reanchor` never put
   * back the time the other moved on).
   */
  private val lock = Any()

  /** A sign-out's request: also the mark that the token's session has left (`contains`). */
  private fun file(token: String): File = File(directory, "${sha256Hex(token)}.$SIGN_OUT")

  /** The record of a session exchanged, or replaced, but not known to be kept or not: never a departure mark. */
  private fun exchangedFile(token: String): File = File(directory, "${sha256Hex(token)}.$EXCHANGED")

  private fun requests(): List<File> =
    directory.listFiles().orEmpty().filter { it.extension == SIGN_OUT || it.extension == EXCHANGED }

  fun contains(token: String): Boolean = file(token).isFile

  /** `first`: an address tried before the account's own (the one that answered an exchange). */
  fun remember(account: Account, token: String, first: String? = null): Boolean = record(file(token), account, token, first)

  /**
   * `first`, then `newer`'s (an account on the same server whose addresses are fresher), then the account's
   * own, each once: the address that answered an exchange may differ from the account's by a trailing slash.
   */
  private fun logoutAddresses(account: Account, first: String?, newer: Account? = null): List<String> {
    val own = listOfNotNull(newer, account).flatMap { listOfNotNull(it.addresses?.home, it.addresses?.away, it.serverUrl) }
    return (listOfNotNull(first) + own).distinctBy(AddressPicker::trimSlashes)
  }

  private fun record(kept: File, account: Account, token: String, first: String?, newer: Account? = null): Boolean {
    val addresses = logoutAddresses(account, first, newer)
    val written = boot()
    val request = RevokeRequest(account.serverId, addresses, token, written, written?.let { sinceBootMs() })
    return synchronized(lock) {
      waiting(true)
      seal(kept, request)
    }
  }

  /**
   * Take a session the server has just issued (fe#555): recorded before `decide` keeps its token or
   * not, so a kill at any point leaves it kept or with its sign-out recorded. All synchronous, and
   * before the phone is told how the sign-in ended. Kept, the record goes with no logout. Not kept,
   * it becomes a sign-out's request, which `endUnkept` tries once and the passes take over. A kill
   * (or a throw) in between leaves the record as it is, and a later pass decides by the session on
   * disk (`pass`). One that can't be recorded (a full disk) is tried again when it is not kept: the
   * previous account's files may have made room.
   *
   * `replaced`: recorded the same way, and in hand with it (else a pass would take it for the kept one
   * and drop it before the new token is written). Whatever `decide` says, only the session on disk ends
   * or keeps it: still there, its record goes; gone, a pass logs it out (or `endUnkept`, once the new
   * one is kept). One that can't be recorded is tried again too. Not one whose sign-out is recorded already.
   */
  fun takeExchanged(
    account: Account,
    token: String,
    first: String?,
    replaced: ReplacedSession? = null,
    decide: () -> SignInEnd,
  ): SignInEnd {
    val made = exchangedFile(token)
    val left = replaced?.takeUnless { contains(it.token) }
    val taken = listOfNotNull(made, left?.let { exchangedFile(it.token) }).map { it.name }.toSet()
    fun recordLeft() =
      left == null ||
        record(exchangedFile(left.token), left.account, left.token, left.at(account, first), account.takeIf(left::sameServer))
    synchronized(lock) { inHand += taken }
    try {
      record(made, account, token, first)
      val leftRecorded = recordLeft()
      val end = decide()
      if (!leftRecorded) recordLeft()
      synchronized(lock) {
        if (end == SignInEnd.KEPT) {
          // Not deleted this time: a pass finds it is the session on disk and drops it.
          made.delete()
          tellWaiting()
        } else if (!made.renameTo(file(token)) && !made.isFile) {
          remember(account, token, first)
        }
      }
      return end
    } finally {
      // Last: a pass that finds it here no more reads the session as `decide` left it.
      synchronized(lock) { inHand -= taken }
    }
  }

  /** An emptied request (`empty`) waits for no time: only a session's leaving ends it. */
  private fun waits(): Boolean = requests().any { it.length() > 0 }

  /** Under `lock`. */
  private fun tellWaiting() = waiting(waits())

  /**
   * Write `request` sealed at `kept`, its boot stamp in the clear before it (`clearStamp`): false
   * when it can't be (a full disk).
   */
  private fun seal(kept: File, request: RevokeRequest): Boolean =
    put(kept, stampOf(request)) { cipher.seal(Wire.json.encodeToString(RevokeRequest.serializer(), request).encodeToByteArray()) }

  /**
   * Stamp `kept` into this boot in the clear only, its sealed bytes as they are: one that did not open
   * this time, carried into a boot whose clock is behind (`ageMs`).
   */
  private fun restamp(kept: File, stamp: Stamp): Boolean = put(kept, stamp) { split(kept.readBytes()).second }

  private fun put(kept: File, stamp: Stamp?, sealed: () -> ByteArray): Boolean =
    try {
      val clear = stamp?.let { "$STAMP${it.sinceBootMs} ${it.boot}\n" }.orEmpty()
      JsonFile.atomicWrite(kept, clear.encodeToByteArray() + sealed(), durable = true)
      true
    } catch (_: Exception) {
      false
    }

  private fun open(kept: File): RevokeRequest =
    Wire.json.decodeFromString(RevokeRequest.serializer(), cipher.open(split(kept.readBytes()).second).decodeToString())

  /** Null when it does not open this time. */
  private fun opened(kept: File): RevokeRequest? =
    try {
      open(kept)
    } catch (_: Exception) {
      null
    }

  /** When a request was written on the monotonic clock: the boot, and the ms since it. */
  private class Stamp(val boot: String, val sinceBootMs: Long)

  /**
   * `kept`'s stamp: the sealed one within its boot, else the one in the clear: it did not open this time
   * (`request` null), or not on the pass that stamped it into this boot (`restamp`).
   */
  private fun stamp(kept: File, request: RevokeRequest?): Stamp? =
    request?.let(::stampOf)?.takeIf { it.boot == boot() } ?: clearStamp(kept)

  private fun stampOf(request: RevokeRequest): Stamp? =
    request.sinceBootMs?.let { since -> request.boot?.let { Stamp(it, since) } }

  /**
   * The stamp in the clear, for a request that does not open this time (a Keystore that refuses,
   * fe#555): without it, the writing boot would age it by a write time the clock has since
   * corrected. Only `inBootAge` reads it, so one changed by hand can at most keep the request
   * through this boot or drop it, as changing the file's write time or removing it would. It never
   * outweighs a sealed one of this boot. Null in a file an earlier build wrote, or one not read.
   */
  private fun clearStamp(kept: File): Stamp? =
    try {
      split(kept.readBytes()).first
    } catch (_: Exception) {
      null
    }

  /** A request's file: its stamp in the clear, if it has one, and the sealed bytes. */
  private fun split(bytes: ByteArray): Pair<Stamp?, ByteArray> {
    val mark = STAMP.encodeToByteArray()
    val end = bytes.indexOf('\n'.code.toByte())
    if (end < mark.size || !bytes.copyOf(mark.size).contentEquals(mark)) return null to bytes
    val stamp = bytes.decodeToString(mark.size, end).split(' ', limit = 2)
    // None is written before its boot: one changed to say so could overflow the age (`inBootAge`).
    val since = stamp[0].toLongOrNull()?.takeIf { it >= 0 }
    val writtenBoot = stamp.getOrNull(1)
    return (if (since != null && writtenBoot != null) Stamp(writtenBoot, since) else null) to bytes.copyOfRange(end + 1, bytes.size)
  }

  /**
   * The wall clock was set (fe#555, `ClockChangeReceiver`): each request this boot wrote has its
   * file's write time moved on to where the clock now puts the write, as a pass does (`ageMs`), but
   * at once: no probe, no logout, and no wait for a pass in flight (its network calls can outlast
   * the broadcast). Moving it on only, it never undoes what a pass does meanwhile. A request that
   * does not open now goes by its stamp in the clear.
   */
  fun reanchor() {
    for (kept in requests()) {
      try {
        inBootAge(kept, stamp(kept, opened(kept)))
      } catch (_: Exception) {
        // Its write time could not be moved: the next pass.
      }
    }
  }

  /**
   * A pass over the requests. One asked for while another waits to start is that pass, which reads
   * everything after the ask: a cold start's launch, network and clock-set asks probe once more,
   * not three times.
   */
  suspend fun retry(
    session: () -> JsonLoad<String>,
    probe: ServerProbe = { ApiClient.probeServer(it) },
    logout: suspend (String, String) -> Unit = { base, token -> ApiClient(base, token).logout() },
  ) {
    if (!passQueued.compareAndSet(false, true)) return
    var started = false
    try {
      sending.withLock {
        started = true
        passQueued.set(false)
        pass(session, probe, logout)
      }
    } finally {
      // Cancelled while it waited for the pass in flight: the next ask queues one again.
      if (!started) passQueued.set(false)
    }
  }

  /**
   * The app in front tries what is left again (fe#568): nothing else does while it stays there and the
   * network stands (a server that was restarting). Never a pass like the others, which asks every
   * address of every request: each try asks one address, the next one in turn, and only with a network
   * (`online`). The tries back off and end (`FRONT_RETRY_MS`), at once when none waits.
   */
  suspend fun retryInFront(
    session: () -> JsonLoad<String>,
    online: () -> Boolean,
    probe: ServerProbe = { ApiClient.probeServer(it) },
    logout: suspend (String, String) -> Unit = { base, token -> ApiClient(base, token).logout() },
  ) {
    for ((turn, wait) in FRONT_RETRY_MS.withIndex()) {
      if (!waits()) return
      delay(wait)
      if (waits() && online()) sending.withLock { passAsking(turn, session, probe, logout) }
    }
  }

  /** A pass with one probe at most, its answer used for every request that has the address. */
  private suspend fun passAsking(
    turn: Int,
    session: () -> JsonLoad<String>,
    probe: ServerProbe,
    logout: suspend (String, String) -> Unit,
  ) {
    val all = requests().mapNotNull(::opened).flatMap { it.addresses }.map(AddressPicker::trimSlashes).distinct()
    if (all.isEmpty()) return
    val url = all[turn % all.size]
    var asked: Instant? = null
    var answer: ServerAnswer? = null
    pass(
      session,
      {
        val at = asked
        when {
          !AddressPicker.sameURL(it, url) -> null
          at == null -> {
            asked = sinceBoot()
            probe(it).also { id -> answer = id }
          }
          // After another's logout, which can take its time: an old answer proves nothing (fe#560).
          else -> answer.takeUnless { _ -> AddressRouter.aged(at, sinceBoot()) }
        }
      },
      logout,
    )
  }

  private fun sinceBoot() = Instant.ofEpochMilli(sinceBootMs())

  private suspend fun pass(
    session: () -> JsonLoad<String>,
    probe: ServerProbe,
    logout: suspend (String, String) -> Unit,
  ) {
    takeCutShort()
    for (kept in requests()) {
      try {
        val exchanged = kept.extension == EXCHANGED
        // Asked before the session is read: once it is here no more, the session on disk is the
        // sign-in's answer (`takeExchanged`).
        if (exchanged && synchronized(lock) { kept.name in inHand }) continue
        val local = session()
        if (local is JsonLoad.Value && kept.nameWithoutExtension == sha256Hex(local.value)) {
          // A kill came after the exchanged session was kept, or the one to be replaced was not: it is
          // live, so its record goes with no logout. A sign-out's request instead marks the departure, if
          // both local markers failed: kept until the old session file has been removed or replaced.
          // Asked again under the lock: a sign-in over it since has recorded it anew.
          if (exchanged) synchronized(lock) { if (kept.name !in inHand && session() == local) kept.delete() }
          continue
        }
        // A session that does not read, or reads but does not open (a Keystore that refuses this
        // time), can be any of these: one that may be live gets no logout, and a sign-out's request
        // done with (ended, or never to be sent) is only emptied, so the departure it may mark stays
        // marked (`contains`). One that does not open still has its departures logged out.
        val unsaid = local == JsonLoad.Unreadable || local == JsonLoad.Corrupt
        val mayBeLive = if (exchanged) unsaid else local == JsonLoad.Unreadable
        val drop = { if (unsaid && !exchanged) empty(kept) else kept.delete() }
        val request =
          try {
            open(kept)
          } catch (_: BadPaddingException) {
            // Sealed by a key the Keystore no longer holds, or damaged: no server can ever be told.
            drop()
            continue
          } catch (_: IllegalArgumentException) {
            // Opened but not a request this build reads (SerializationException): the same.
            drop()
            continue
          } catch (_: Exception) {
            // Not read or opened this time (a read that fails, a Keystore that refuses): tried
            // again on the next pass, and aged meanwhile (`ageMs`), never kept for good.
            null
          }
        // One that names no server (`endOnServer`) can never be sent.
        if (request?.serverId?.isEmpty() == true || ageMs(kept, request, nowMs()) > MAX_AGE_MS) {
          drop()
          continue
        }
        if (request == null || mayBeLive) continue
        if (endOnServer(request.serverId, request.token, request.addresses, probe, logout)) drop()
      } catch (e: CancellationException) {
        throw e
      } catch (_: Exception) {
        // A locked file, no network or a refused request stays for the next attempt.
      }
    }
    synchronized(lock) { tellWaiting() }
  }

  /**
   * The sealed bytes a kill inside a record's write left under the temporary name, which nothing else
   * reads or ages. Beside a request of its token they are that one's; else they can be all there is of a
   * live session (a sign-in's, or a sign-out's not yet begun), so they become an exchanged session's
   * record, which the session on disk decides and which marks no departure. Cut short, it does not open
   * and goes. Under `lock`, as every write is that is not this pass's own: none is under way.
   */
  private fun takeCutShort() =
    synchronized(lock) {
      for (tmp in directory.listFiles().orEmpty()) {
        val token = JsonFile.ofTemporary(tmp)?.nameWithoutExtension ?: continue
        val made = File(directory, "$token.$EXCHANGED")
        if (made.isFile || File(directory, "$token.$SIGN_OUT").isFile) tmp.delete() else tmp.renameTo(made)
      }
    }

  /** Emptied in place, as `TokenStore.beginSignOut` does: no token kept, still there. */
  private fun empty(kept: File) {
    if (kept.length() > 0) FileOutputStream(kept).use { it.fd.sync() }
  }

  /**
   * A session exchanged but not kept (fe#540), or one replaced once the new one is kept, recorded by
   * `takeExchanged` (or not: a full disk still gets this one try): its logout tried once at `base`, the
   * address that answered the exchange (null: another server's), if that still answers as `serverId`.
   * True when its request is left for `retry`.
   */
  suspend fun endUnkept(
    serverId: String,
    token: String,
    base: String?,
    // The one address, with nothing left to try after it.
    probe: ServerProbe = { ApiClient.patientProbe(it) },
    logout: suspend (String, String) -> Unit = { b, t -> ApiClient(b, t).logout() },
  ): Boolean {
    // The second where the rename to a sign-out's request was refused.
    val records = listOf(file(token), exchangedFile(token))
    val ended = endOnServer(serverId, token, listOfNotNull(base), probe, logout)
    return synchronized(lock) {
      if (ended) records.forEach(File::delete)
      tellWaiting()
      !ended && records.any(File::isFile)
    }
  }

  /** A sign-out whose request could not be recorded: one logout at most, the address in use asked first. */
  suspend fun endUnrecorded(
    account: Account,
    token: String,
    inUse: String?,
    // Patient at each: there is no other try.
    probe: ServerProbe = { ApiClient.patientProbe(it) },
  ) {
    endOnServer(account.serverId, token, logoutAddresses(account, inUse), probe) { b, t -> ApiClient(b, t).logout() }
  }

  /**
   * Whether the session ends at the first address that, asked with no token, answers as `serverId`: an
   * address, the one that answered the exchange too, can be another box's by now (a network switch). Its
   * logout lands, or the server no longer knows the token (the first logout may have landed just before a
   * kill or a lost response). No answer is false.
   */
  private suspend fun endOnServer(
    serverId: String,
    token: String,
    addresses: List<String>,
    probe: ServerProbe,
    logout: suspend (String, String) -> Unit,
  ): Boolean {
    // An empty id names no server (`endStray` takes the issuer's as it comes).
    if (serverId.isEmpty()) return false
    val base = addresses.firstNotNullOfOrNull { probe(it)?.proven(serverId) } ?: return false
    return try {
      logout(base, token)
      true
    } catch (e: CancellationException) {
      throw e
    } catch (e: APIError) {
      alreadyEnded(e)
    } catch (_: Exception) {
      false
    }
  }

  /**
   * How long ago `kept` was written (fe#540). Within the boot that wrote it, by the monotonic
   * clock: a wall clock behind at the write and set right since (a boot before the network gave
   * the time) would age it by that gap and drop it untried. The file's write time is then moved
   * on to where the wall clock now puts the write, so a later boot counts from there; never back,
   * as a clock set back since would put the write early and a later boot would drop it untried
   * (one ahead is at worst dropped late: a later boot counts again from now). Otherwise (a
   * later boot, no boot identity) by that write time (0: it can't be read, so it is kept). One ahead
   * of now (the clock was set back since, or this boot has not been given the time yet) starts the
   * count again from now: left alone it would keep the request, and probe its addresses, for as long
   * as that gap. Stamped into this boot where it can be (in the clear alone when it does not open), so a
   * clock set right later in this boot never ages it by that gap and drops it untried; else its write
   * time is moved to now. `request` null: it did not open this time, so it goes by its stamp in the
   * clear (`stamp`).
   */
  private fun ageMs(kept: File, request: RevokeRequest?, now: Long): Long {
    inBootAge(kept, stamp(kept, request))?.let { return it }
    val current = boot()
    val sinceBoot = sinceBootMs()
    val written = kept.lastModified()
    if (written > now) {
      val stamped =
        when {
          current == null -> false
          // An emptied one stays empty.
          request == null -> kept.length() > 0 && restamp(kept, Stamp(current, sinceBoot))
          else -> seal(kept, RevokeRequest(request.serverId, request.addresses, request.token, current, sinceBoot))
        }
      if (!stamped) kept.setLastModified(now)
      return 0
    }
    return if (written > 0) now - written else 0
  }

  /**
   * `ageMs` within the boot that wrote the request (`written`): its age by the monotonic clock, the
   * file's write time moved on (never back) to where the wall clock now puts the write. Null in a
   * later boot, or with no stamp. The clock is read under `lock`: a pass that read it just before
   * the clock was set never puts back the time `reanchor` moved on since.
   */
  private fun inBootAge(kept: File, written: Stamp?): Long? {
    if (written == null) return null
    synchronized(lock) {
      val sinceBoot = sinceBootMs()
      if (written.boot != boot() || sinceBoot < written.sinceBootMs) return null
      val age = sinceBoot - written.sinceBootMs
      val anchor = nowMs() - age
      if (anchor - kept.lastModified() > ANCHOR_SLACK_MS) kept.setLastModified(anchor)
      return age
    }
  }

  companion object {
    private const val SIGN_OUT = "bin"
    private const val EXCHANGED = "exchanged"

    /** Begins a request's file that has its stamp in the clear: `<ms since boot> <boot>`, then a line end. */
    private const val STAMP = "audiosilo-boot "

    /** How long a request is tried before it is dropped: 30 days. */
    const val MAX_AGE_MS = 30L * 24 * 60 * 60 * 1000

    /** The waits between the app's own tries while it stays in front (`retryInFront`), about 16 min in all. */
    private val FRONT_RETRY_MS = listOf(15_000L, 30_000L, 60_000L, 120_000L, 240_000L, 480_000L)

    /** How far the file's write time may sit behind the wall clock's view of the write before it is moved on. */
    private const val ANCHOR_SLACK_MS = 60_000L

    /** The server's answer to a logout of a token it no longer knows: the session is over. */
    private fun alreadyEnded(e: APIError) = e.status == 401 && e.message == "invalid or expired token"

    /** A boot outlives the process: read once. */
    @Volatile private var thisBoot: String? = null

    /**
     * This boot's identity: the kernel's random `boot_id`, new on every boot (a boot number that
     * stuck would make each later boot look like the writing one and restart the count), else
     * `Settings.Global.BOOT_COUNT`; null when neither can be read.
     */
    fun bootId(context: Context): String? = thisBoot ?: readBootId(context)?.also { thisBoot = it }

    private fun readBootId(context: Context): String? {
      try {
        val id = File("/proc/sys/kernel/random/boot_id").readText().trim()
        if (id.isNotEmpty()) return id
      } catch (_: Exception) {
        // Not readable on this build: the boot number below.
      }
      return try {
        Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1).takeIf { it >= 0 }?.let { "count:$it" }
      } catch (_: Exception) {
        null
      }
    }
  }
}
