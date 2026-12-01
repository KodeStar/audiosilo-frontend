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
import app.audiosilo.wear.core.Wire
import app.audiosilo.wear.core.sha256Hex
import app.audiosilo.wear.net.ApiClient
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.BadPaddingException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Each former session has its own sealed request, kept across subsequent logins and sign-outs, for
 * `MAX_AGE_MS` at most: a server that never answers again (gone, or reinstalled under a new id)
 * does not keep its token on the watch, or its addresses probed, for good. Its age is counted on
 * the monotonic clock within the boot that wrote it (`ageMs`).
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
   * one is sealed, then what each pass leaves.
   */
  private val waiting: (Boolean) -> Unit = {},
  /** Wall-clock ms (the tests' seam). */
  private val nowMs: () -> Long = System::currentTimeMillis,
) {
  private val sending = Mutex()

  /** A pass asked for that has not started: one asked for meanwhile is that pass. */
  private val passQueued = AtomicBoolean(false)

  /**
   * Held while `waiting` is told (a request sealed meanwhile never finds the receiver turned off
   * after it), and while a write time moves (`inBootAge`: a pass and `reanchor` never put back the
   * time the other moved on).
   */
  private val lock = Any()

  private fun file(token: String): File = File(directory, "${sha256Hex(token)}.bin")

  fun contains(token: String): Boolean = file(token).isFile

  /** `first`: an address tried before the account's own (the one that answered an exchange). */
  fun remember(account: Account, token: String, first: String? = null): Boolean {
    // One probe per address: the exchange's base may differ from the account's by a trailing slash.
    val addresses =
      listOfNotNull(first, account.addresses?.home, account.addresses?.away, account.serverUrl).distinctBy(AddressPicker::trimSlashes)
    val written = boot()
    val request = RevokeRequest(account.serverId, addresses, token, written, written?.let { sinceBootMs() })
    return synchronized(lock) {
      waiting(true)
      seal(file(token), request)
    }
  }

  /** Write `request` sealed at `kept`: false when it can't be (a full disk). */
  private fun seal(kept: File, request: RevokeRequest): Boolean =
    try {
      val plain = Wire.json.encodeToString(RevokeRequest.serializer(), request).encodeToByteArray()
      JsonFile.atomicWrite(kept, cipher.seal(plain), durable = true)
      true
    } catch (_: Exception) {
      false
    }

  private fun open(kept: File): RevokeRequest =
    Wire.json.decodeFromString(RevokeRequest.serializer(), cipher.open(kept.readBytes()).decodeToString())

  /**
   * The wall clock was set (fe#555, `ClockChangeReceiver`): each request this boot wrote has its
   * file's write time moved on to where the clock now puts the write, as a pass does (`ageMs`), but
   * at once: no probe, no logout, and no wait for a pass in flight (its network calls can outlast
   * the broadcast). Moving it on only, it never undoes what a pass does meanwhile. A request that
   * does not open now waits for the next pass.
   */
  fun reanchor() {
    for (kept in directory.listFiles().orEmpty()) {
      if (kept.extension != "bin") continue
      try {
        inBootAge(kept, open(kept))
      } catch (_: Exception) {
        // Not opened this time (a Keystore that refuses, a read that fails): the next pass.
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
    probe: suspend (String) -> String? = { ApiClient.probeServerId(it) },
    logout: suspend (String, String) -> Unit = { base, token -> ApiClient(base, token).logout() },
  ) {
    if (!passQueued.compareAndSet(false, true)) return
    var started = false
    try {
      sending.withLock {
        started = true
        passQueued.set(false)
        pass(session, probe, logout)
        synchronized(lock) { waiting(directory.listFiles().orEmpty().any { it.extension == "bin" }) }
      }
    } finally {
      // Cancelled while it waited for the pass in flight: the next ask queues one again.
      if (!started) passQueued.set(false)
    }
  }

  private suspend fun pass(
    session: () -> JsonLoad<String>,
    probe: suspend (String) -> String?,
    logout: suspend (String, String) -> Unit,
  ) {
    for (kept in directory.listFiles().orEmpty()) {
      if (kept.extension != "bin") continue
      try {
        // If both local sign-out markers failed, this request itself marks the departure.
        // Keep it until the old session file has been removed or replaced.
        val local = session()
        if (local == JsonLoad.Unreadable || (local is JsonLoad.Value && kept == file(local.value))) continue
        val request =
          try {
            open(kept)
          } catch (_: BadPaddingException) {
            // Sealed by a key the Keystore no longer holds, or damaged: no server can ever be told.
            kept.delete()
            continue
          } catch (_: IllegalArgumentException) {
            // Opened but not a request this build reads (SerializationException): the same.
            kept.delete()
            continue
          } catch (_: Exception) {
            // Not read or opened this time (a read that fails, a Keystore that refuses): tried
            // again on the next pass, and aged by its write time meanwhile, never kept for good.
            null
          }
        if (ageMs(kept, request, nowMs()) > MAX_AGE_MS) {
          kept.delete()
          continue
        }
        if (request == null) continue
        // A saved address can belong to another server when the network comes back.
        val base = request.addresses.firstOrNull { probe(it) == request.serverId } ?: continue
        if (endsAt(base, request.token, logout)) kept.delete()
      } catch (e: CancellationException) {
        throw e
      } catch (_: Exception) {
        // A locked file, no network or a refused request stays for the next attempt.
      }
    }
  }

  /**
   * A session exchanged but not kept (fe#540: the account changed meanwhile, or the watch could not
   * clear the previous one or keep the new one): recorded as a sign-out's is, the address that
   * answered the exchange first (the account's own may not reach the server), then its logout
   * tried once there (`base` null: that address only redirected to the server, so it is not). Ended
   * there, the request goes; otherwise it waits for `retry`, and the answer is true. One that can't be
   * recorded (a full disk) still gets the one try, as before.
   */
  suspend fun endUnkept(
    account: Account,
    token: String,
    base: String?,
    logout: suspend (String, String) -> Unit = { b, t -> ApiClient(b, t).logout() },
  ): Boolean {
    val recorded = remember(account, token, first = base)
    val ended = base != null && endsAt(base, token, logout)
    if (recorded && ended) file(token).delete()
    return recorded && !ended
  }

  /**
   * Whether the session ends at `base`: its logout lands, or the server no longer knows the token
   * (the first logout may have landed just before a kill or a lost response). No answer is false.
   */
  private suspend fun endsAt(base: String, token: String, logout: suspend (String, String) -> Unit): Boolean =
    try {
      logout(base, token)
      true
    } catch (e: CancellationException) {
      throw e
    } catch (e: APIError) {
      alreadyEnded(e)
    } catch (_: Exception) {
      false
    }

  /**
   * How long ago `kept` was written (fe#540). Within the boot that wrote it, by the monotonic
   * clock: a wall clock behind at the write and set right since (a boot before the network gave
   * the time) would age it by that gap and drop it untried. The file's write time is then moved
   * on to where the wall clock now puts the write, so a later boot counts from there; never back,
   * as a clock set back since would put the write early and a later boot would drop it untried
   * (one ahead is at worst dropped late: a later boot counts again from now). Otherwise (a
   * later boot, no boot identity, or `request` null: it did not open this time) by that write time
   * (0: it can't be read, so it is kept). One ahead of now (the clock was set back since, or this
   * boot has not been given the time yet) starts the count again from now: left alone it would
   * keep the request, and probe its addresses, for as long as that gap. Stamped into this boot
   * where it can be, so a clock set right later in this boot never ages it by that gap and drops
   * it untried; else its write time is moved to now.
   */
  private fun ageMs(kept: File, request: RevokeRequest?, now: Long): Long {
    inBootAge(kept, request)?.let { return it }
    val current = boot()
    val sinceBoot = sinceBootMs()
    val written = kept.lastModified()
    if (written > now) {
      val stamped =
        request != null && current != null &&
          seal(kept, RevokeRequest(request.serverId, request.addresses, request.token, current, sinceBoot))
      if (!stamped) kept.setLastModified(now)
      return 0
    }
    return if (written > 0) now - written else 0
  }

  /**
   * `ageMs` within the boot that wrote `request`: its age by the monotonic clock, the file's write
   * time moved on (never back) to where the wall clock now puts the write. Null in a later boot,
   * with no boot identity, or with `request` null. The clock is read under `lock`: a pass that read
   * it just before the clock was set never puts back the time `reanchor` moved on since.
   */
  private fun inBootAge(kept: File, request: RevokeRequest?): Long? {
    val writtenBoot = request?.boot ?: return null
    val writtenSinceBoot = request.sinceBootMs ?: return null
    synchronized(lock) {
      val sinceBoot = sinceBootMs()
      if (writtenBoot != boot() || sinceBoot < writtenSinceBoot) return null
      val age = sinceBoot - writtenSinceBoot
      val anchor = nowMs() - age
      if (anchor - kept.lastModified() > ANCHOR_SLACK_MS) kept.setLastModified(anchor)
      return age
    }
  }

  companion object {
    /** How long a request is tried before it is dropped: 30 days. */
    const val MAX_AGE_MS = 30L * 24 * 60 * 60 * 1000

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
