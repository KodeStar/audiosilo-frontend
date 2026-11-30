package app.audiosilo.wear.storage

import app.audiosilo.wear.core.APIError
import app.audiosilo.wear.core.Account
import app.audiosilo.wear.core.RevokeRequest
import app.audiosilo.wear.core.JsonLoad
import app.audiosilo.wear.core.JsonFile
import app.audiosilo.wear.core.Wire
import app.audiosilo.wear.core.sha256Hex
import app.audiosilo.wear.net.ApiClient
import java.io.File
import javax.crypto.BadPaddingException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Each former session has its own sealed request, kept across subsequent logins and sign-outs, for
 * `MAX_AGE_MS` at most: a server that never answers again (gone, or reinstalled under a new id)
 * does not keep its token on the watch, or its addresses probed, for good.
 */
internal class PendingRevokes(
  private val directory: File,
  private val cipher: TokenCipher,
  /** Wall-clock ms (the tests' seam). */
  private val nowMs: () -> Long = System::currentTimeMillis,
) {
  private val sending = Mutex()

  private fun file(token: String): File = File(directory, "${sha256Hex(token)}.bin")

  fun contains(token: String): Boolean = file(token).isFile

  fun remember(account: Account, token: String): Boolean {
    val addresses = listOfNotNull(account.addresses?.home, account.addresses?.away, account.serverUrl).distinct()
    val request = RevokeRequest(account.serverId, addresses, token)
    return try {
      val plain = Wire.json.encodeToString(RevokeRequest.serializer(), request).encodeToByteArray()
      JsonFile.atomicWrite(file(token), cipher.seal(plain), durable = true)
      true
    } catch (_: Exception) {
      false
    }
  }

  suspend fun retry(
    session: () -> JsonLoad<String>,
    probe: suspend (String) -> String? = { ApiClient.probeServerId(it) },
    logout: suspend (String, String) -> Unit = { base, token -> ApiClient(base, token).logout() },
  ) = sending.withLock {
    for (kept in directory.listFiles().orEmpty()) {
      if (kept.extension != "bin") continue
      try {
        // If both local sign-out markers failed, this request itself marks the departure.
        // Keep it until the old session file has been removed or replaced.
        val local = session()
        if (local == JsonLoad.Unreadable || (local is JsonLoad.Value && kept == file(local.value))) continue
        // Written once, when the session was left (0: the time can't be read, so it is kept). A
        // write time ahead of now (the clock was set back since) starts the count again from now:
        // left alone it would keep the request, and probe its addresses, for as long as that gap.
        val now = nowMs()
        val written = kept.lastModified()
        if (written > now) kept.setLastModified(now)
        if (written in 1..now && now - written > MAX_AGE_MS) {
          kept.delete()
          continue
        }
        val request =
          try {
            Wire.json.decodeFromString(RevokeRequest.serializer(), cipher.open(kept.readBytes()).decodeToString())
          } catch (_: BadPaddingException) {
            // Sealed by a key the Keystore no longer holds, or damaged: no server can ever be told.
            kept.delete()
            continue
          } catch (_: IllegalArgumentException) {
            // Opened but not a request this build reads (SerializationException): the same.
            kept.delete()
            continue
          }
        // A saved address can belong to another server when the network comes back.
        val base = request.addresses.firstOrNull { probe(it) == request.serverId } ?: continue
        try {
          logout(base, request.token)
        } catch (e: APIError) {
          // The first logout may have landed just before a kill or a lost response.
          if (e.status != 401 || e.message != "invalid or expired token") throw e
        }
        kept.delete()
      } catch (e: CancellationException) {
        throw e
      } catch (_: Exception) {
        // A locked file, no network or a refused request stays for the next attempt.
      }
    }
  }

  companion object {
    /** How long a request is tried before it is dropped: 30 days. */
    const val MAX_AGE_MS = 30L * 24 * 60 * 60 * 1000
  }
}
