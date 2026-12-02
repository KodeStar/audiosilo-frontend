// The Wear app's server client (the twin of targets/watch/Net/APIClient.swift): `Authorization:
// Bearer` (never `?token=`), the identity header `X-AudioSilo-Client: audiosilo-watch/<version>
// (wearos)` on every request (decision 11), JSON through `Wire`. No connectivity gate (decision
// 3): every call is tried, and an `IOException` (no answer) is what offline means. A server's own
// non-2xx answer throws `APIError`.
package app.audiosilo.wear.net

import app.audiosilo.wear.BuildConfig
import app.audiosilo.wear.core.APIError
import app.audiosilo.wear.core.AddressPicker
import app.audiosilo.wear.core.AuthSession
import app.audiosilo.wear.core.Book
import app.audiosilo.wear.core.BookRef
import app.audiosilo.wear.core.BookServer
import app.audiosilo.wear.core.ChaptersResponse
import app.audiosilo.wear.core.ClientHeader
import app.audiosilo.wear.core.Fetched
import app.audiosilo.wear.core.ListeningSyncTransport
import app.audiosilo.wear.core.PhoneMessages
import app.audiosilo.wear.core.ProgressList
import app.audiosilo.wear.core.ProgressRow
import app.audiosilo.wear.core.QueryString
import app.audiosilo.wear.core.RenditionPlan
import app.audiosilo.wear.core.RenditionsAnswer
import app.audiosilo.wear.core.ServerAddresses
import app.audiosilo.wear.core.ServerAnswer
import app.audiosilo.wear.core.ServerInfo
import app.audiosilo.wear.core.SyncRequest
import app.audiosilo.wear.core.SyncResponse
import app.audiosilo.wear.core.UnauthorizedOrigin
import app.audiosilo.wear.core.Wire
import app.audiosilo.wear.core.orNull
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.PortUnreachableException
import java.net.ProtocolException
import java.net.UnknownHostException
import java.net.UnknownServiceException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/**
 * `marksUnauthorized`: whether the server is known to mark its 401s (its last `/server` answer's
 * `unauthorized_mark`; null when not known): an unmarked 401 is then a proxy's (`APIError.fromProxy`).
 * `serverId`: the account's server, which a 401 to the token is checked against (null: not checked),
 * and `disproved` is told the base when it no longer answers as that server. `holds`: whether the base is
 * still proven for the token, asked before each request with it. `signedIn`: whether its session is still
 * the one signed in, asked then too and again after a 401. (Both always, for a client made for one request
 * or whose caller asks.)
 */
class ApiClient(
  base: String,
  private val token: String?,
  private val http: OkHttpClient = shared,
  private val marksUnauthorized: Boolean? = null,
  private val serverId: String? = null,
  private val holds: suspend () -> Boolean = { true },
  private val signedIn: suspend () -> Boolean = { true },
  private val disproved: suspend (String) -> Unit = {},
) : BookServer, ListeningSyncTransport {
  val base: String = AddressPicker.trimSlashes(base)

  fun url(path: String, query: Map<String, String> = emptyMap()): HttpUrl? {
    // Encoded by hand: a raw `;` or `+` in a book path would not read back (QueryString).
    val q = if (query.isEmpty()) "" else "?" + QueryString.encode(query)
    return "$base/api/v1$path$q".toHttpUrlOrNull()
  }

  /** A request with the identity header and, when signed in, the bearer token. */
  fun request(method: String, path: String, query: Map<String, String> = emptyMap(), body: String? = null): Request {
    val u = url(path, query) ?: throw IOException("not a URL: $base$path")
    val b = Request.Builder().url(u).header(ClientHeader.NAME, ClientHeader.value(APP_VERSION)).header("Accept", "application/json")
    token?.let { b.header("Authorization", "Bearer $it") }
    b.method(method, body?.toRequestBody(JSON))
    return b.build()
  }

  /**
   * The answer's body when it is a success; else the server's answer as an `APIError`. The body is
   * read off the caller's thread: the model calls from the main thread, where a body still on the
   * wire must not be read.
   */
  private suspend fun execute(r: Request, timeout: Double): String = answer(r, timeout).first

  /** [execute]'s body and the URL that answered (a probe's hops are checked as they come: [OwnAddressOnly]). */
  private suspend fun answer(r: Request, timeout: Double): Pair<String, HttpUrl> =
    withContext(Dispatchers.IO) {
      // The client's read timeout cuts a slow answer whatever the call's budget, so a longer
      // budget (an unscanned book indexed on demand) needs a client that waits as long.
      val client = if (timeout > TIMEOUT) http.newBuilder().readTimeout((timeout * 1000).toLong(), TimeUnit.MILLISECONDS).build() else http
      val call = client.newCall(r)
      call.timeout().timeout((timeout * 1000).toLong(), TimeUnit.MILLISECONDS)
      call.await().use { resp ->
        val text = resp.body?.string()
        checked(resp, text)
        (text ?: "") to resp.request.url
      }
    }

  /**
   * [check], then whose a 401 to the token is: one that says nothing of this account
   * (`UnauthorizedOrigin.stands`, the base asked again with no token) is thrown as no answer. So is one
   * that crossed the end of its session: a Send again ends the token it replaces (fe#555), which is no
   * sign-out. The address's proof ending meanwhile changes nothing: whose the 401 is was asked just now.
   * So is the server's own to a request redirected without the token (OkHttp drops it on the way to
   * another host, port or scheme).
   */
  private suspend fun checked(resp: Response, body: String?) {
    try {
      check(resp, body, marksUnauthorized)
    } catch (e: APIError) {
      if (e.status != 401 || token == null) throw e
      if (serverId != null) {
        if (!UnauthorizedOrigin.stands(e.fromProxy, patientProbe(base, http)?.idAt(base), serverId)) {
          disproved(base)
          throw IOException("another server at $base")
        }
        stillSignedIn()
      }
      if (resp.request.header("Authorization") == null && !e.fromProxy) throw IOException("redirected without the token")
      throw e
    }
  }

  /**
   * No answer, as if it were offline: the next client asks who answers first. The session last: one
   * still signed in after the proof was asked is the one it was of.
   */
  private suspend fun stillHolds() {
    if (!holds()) throw IOException("$base is no longer proven")
    stillSignedIn()
  }

  private suspend fun stillSignedIn() {
    if (!signedIn()) throw IOException("no longer the session signed in")
  }

  private suspend fun <T> send(r: Request, serializer: KSerializer<T>, timeout: Double = TIMEOUT): T =
    withContext(Dispatchers.IO) {
      stillHolds()
      Wire.json.decodeFromString(serializer, execute(r, timeout))
    }

  // Routes

  /** The server information at an allowed probe destination. */
  suspend fun serverInfo(timeout: Double = TIMEOUT): ServerInfo = serverAnswer(timeout).first

  suspend fun serverAnswer(timeout: Double = TIMEOUT): Pair<ServerInfo, String> = withContext(Dispatchers.IO) {
    val request = request("GET", "/server").newBuilder().tag(Probing::class.java, Probing).build()
    val (body, answered) = answer(request, timeout)
    val at = probeBase(base, request.url, answered) ?: throw IOException("another address answers for $base")
    Wire.json.decodeFromString(ServerInfo.serializer(), body) to at
  }

  /**
   * Prove the destination before putting the single-use pairing token in a POST. It throws only the
   * check's own failures, never one `AddressPicker.postMaybeUsed` counts: no word (`ProbeNoWord`: no
   * answer, a 408, 429 or 5xx, a page that is not the server's, a redirect elsewhere or a late answer),
   * a refusal (`ProbeRefusal`), or another `server_id` (`WrongServer`).
   */
  suspend fun pairingBase(serverId: String): String {
    val asked = AddressRouter.SINCE_BOOT()
    val (info, at) = try {
      serverAnswer(PATIENT_PROBE_TIMEOUT)
    } catch (e: IOException) {
      throw AddressPicker.ProbeNoWord(e)
    } catch (e: APIError) {
      if (AddressPicker.noWord(e.status)) throw AddressPicker.ProbeNoWord(e)
      throw AddressPicker.ProbeRefusal(e)
    } catch (e: kotlinx.serialization.SerializationException) {
      throw AddressPicker.ProbeNoWord(e)
    }
    if (AddressRouter.aged(asked)) throw AddressPicker.ProbeNoWord(IOException("a late answer from $base"))
    if (!AddressPicker.isThisServer(info, serverId)) throw AddressPicker.WrongServer(tokenSent = false)
    return at
  }

  /** A sign-in's session, issued at this address itself ([OwnAddressOnly]). */
  suspend fun exchange(pairingToken: String, deviceName: String): AuthSession {
    val body = buildJsonObject {
      put("pairing_token", pairingToken)
      put("device_name", deviceName)
    }
    return withContext(Dispatchers.IO) {
      Wire.json.decodeFromString(
        AuthSession.serializer(),
        execute(request("POST", "/auth/exchange", body = body.toString()), TIMEOUT),
      )
    }
  }

  /**
   * `GET /me`: the id of the user this token signs in as (an `APIError` 401 once it no longer does),
   * null from a body with no id.
   */
  suspend fun me(): Long? = PhoneMessages.id(send(request("GET", "/me"), JsonObject.serializer())["id"])

  /** `GET /addresses`: the server's addresses as seen from here (capability `addresses`). */
  suspend fun addresses(): ServerAddresses = send(request("GET", "/addresses"), ServerAddresses.serializer())

  suspend fun allProgress(): List<ProgressRow> = send(request("GET", "/me/progress"), ProgressList.serializer()).progress ?: emptyList()

  /** `{"progress": row}`, or `{"progress": null}` when the server has no place for the book. */
  override suspend fun progress(ref: BookRef): ProgressRow? {
    val one = send(request("GET", "/libraries/${ref.libraryId}/progress", mapOf("path" to ref.path)), JsonObject.serializer())
    val row = one["progress"]
    return if (row == null || row is JsonNull) null else Wire.json.decodeFromJsonElement(ProgressRow.serializer(), row)
  }

  override suspend fun item(ref: BookRef): Book =
    send(request("GET", "/libraries/${ref.libraryId}/item", mapOf("path" to ref.path)), Book.serializer(), UPSTREAM_TIMEOUT)

  override suspend fun chapters(ref: BookRef): ChaptersResponse =
    send(request("GET", "/libraries/${ref.libraryId}/chapters", mapOf("path" to ref.path)), ChaptersResponse.serializer(), UPSTREAM_TIMEOUT)

  /** `POST .../renditions {"kind":"watch"}`: queue every file of the book (202). */
  override suspend fun prepareRenditions(ref: BookRef): RenditionsAnswer =
    send(
      request("POST", "/libraries/${ref.libraryId}/renditions", mapOf("path" to ref.path), """{"kind":"watch"}"""),
      RenditionsAnswer.serializer(),
    )

  /** `GET .../renditions?kind=watch`: where each file stands, queueing nothing. */
  override suspend fun renditionStatus(ref: BookRef): RenditionsAnswer =
    send(request("GET", "/libraries/${ref.libraryId}/renditions", mapOf("path" to ref.path, "kind" to "watch")), RenditionsAnswer.serializer())

  /**
   * A file's watch rendition as a download (Bearer, `?rendition=watch&download=1`), from byte
   * `from` with `If-Range` when resuming. No overall time limit: a stall is the read timeout.
   */
  override suspend fun download(libraryId: Long, file: String, from: Long, ifRange: String?): Fetched {
    val b = request("GET", "/libraries/$libraryId/stream", mapOf("path" to file, "rendition" to "watch", "download" to "1")).newBuilder()
    if (from > 0) {
      b.header("Range", "bytes=$from-")
      ifRange?.let { b.header("If-Range", it) }
    }
    stillHolds()
    val resp = http.newCall(b.build()).await()
    if (RenditionPlan.downloadSucceeded(resp.code)) {
      val body = resp.body ?: run {
        resp.close()
        throw IOException("no body")
      }
      return Fetched(resp.code, resp.header("ETag"), body.byteStream())
    }
    resp.use { checked(it, it.body?.string()) }
    throw IOException("unexpected ${resp.code}")
  }

  /** `POST /auth/logout`: end this watch's token on the server (sign-out, or a replaced account). */
  suspend fun logout() {
    execute(request("POST", "/auth/logout", body = "{}"), PROBE_TIMEOUT * 2)
  }

  /** `POST /me/listening/sync`, the outbox's transport (a fresh `sent_at` per attempt). */
  override suspend fun syncListening(request: SyncRequest): SyncResponse =
    send(
      request("POST", "/me/listening/sync", body = Wire.json.encodeToString(SyncRequest.serializer(), request)),
      SyncResponse.serializer(),
    )

  companion object {
    /** The ordinary request budget (seconds). */
    const val TIMEOUT = 20.0

    /** An unscanned book folder is indexed on demand by `/item` and `/chapters` (fe#154). */
    const val UPSTREAM_TIMEOUT = 30.0

    /** How long an address gets to answer the tokenless probe while another is left to try. */
    const val PROBE_TIMEOUT = 2.5

    /** The same with none left to try ([patientProbe]). */
    private const val PATIENT_PROBE_TIMEOUT = 10.0

    /** This build's version (`versionName`, the phone app's). */
    val APP_VERSION: String = BuildConfig.VERSION_NAME ?: "0"

    private val JSON = "application/json".toMediaType()

    /** One connection pool for the app; a book's worker binds a copy to its network. */
    val shared: OkHttpClient =
      OkHttpClient.Builder()
        .connectTimeout(TIMEOUT.toLong(), TimeUnit.SECONDS)
        .readTimeout(TIMEOUT.toLong(), TimeUnit.SECONDS)
        .writeTimeout(TIMEOUT.toLong(), TimeUnit.SECONDS)
        .cache(null)
        .addNetworkInterceptor(OwnAddressOnly)
        .build()

    /** Throw the server's answer as an `APIError` unless it is a success. */
    fun check(resp: Response, body: String?, marksUnauthorized: Boolean?) {
      if (resp.isSuccessful) return
      throw APIError.of(resp.code, body, resp.header("Retry-After"), resp.header(UnauthorizedOrigin.HEADER), marksUnauthorized)
    }

    internal fun probeBase(base: String, from: HttpUrl, answered: HttpUrl): String? {
      if (!AddressPicker.probeRedirect(from.toString(), answered.toString())) return null
      if (from.scheme == answered.scheme) return base
      val path = answered.encodedPath.trimEnd('/')
      val suffix = "/api/v1/server"
      if (!path.endsWith(suffix) || answered.username.isNotEmpty() || answered.password.isNotEmpty()) return null
      return answered.newBuilder().encodedPath(path.removeSuffix(suffix).ifEmpty { "/" })
        .query(null).fragment(null).build().toString().trimEnd('/')
    }

    /** The address that answered the tokenless probe, within the lifetime of its proof. */
    suspend fun probeServer(url: String, http: OkHttpClient = shared, timeout: Double = PROBE_TIMEOUT): ServerAnswer? {
      val asked = AddressRouter.SINCE_BOOT()
      val answer = orNull {
        val (info, base) = ApiClient(url, null, http).serverAnswer(timeout)
        info.serverId?.let { ServerAnswer(base, it) }
      }
      return answer.takeUnless { AddressRouter.aged(asked) }
    }

    /**
     * The probe of an address with none left to try: a slow link's first connection can outlast
     * `PROBE_TIMEOUT`.
     */
    suspend fun patientProbe(url: String, http: OkHttpClient = shared): ServerAnswer? = probeServer(url, http, PATIENT_PROBE_TIMEOUT)

    /**
     * Why no address answered as the account's server, `base` asked again with no token: a sign-in
     * proxy's refusal (fe#499) when it turns even that ask away, else no answer. The server itself
     * never answers it with a 401, and one that reads as a server's is another server's: no word on
     * the sign-in (`UnauthorizedOrigin.stands`).
     */
    suspend fun whyNoAnswer(base: String, marksUnauthorized: Boolean?, http: OkHttpClient = shared): Exception {
      try {
        ApiClient(base, null, http, marksUnauthorized).serverInfo(PROBE_TIMEOUT)
      } catch (e: CancellationException) {
        throw e
      } catch (e: APIError) {
        if (e.fromProxy) return e
      } catch (_: Exception) {}
      return IOException("no address of the server answers")
    }

    /**
     * Whether a request's failure may have lost its answer after it went out (`AddressPicker.postMaybeUsed`,
     * no fallback to a home address after one): a timeout, or a connection that dropped or garbled
     * mid-answer. Not one that sent nothing: no host, route or connection, a TLS handshake or
     * certificate refused, cleartext not allowed, or a redirect not followed ([OwnAddressOnly]).
     */
    fun answerLost(e: Throwable): Boolean =
      e is IOException && e !is UnknownHostException && e !is ConnectException && e !is NoRouteToHostException &&
        e !is PortUnreachableException && e !is UnknownServiceException && e !is SSLHandshakeException &&
        e !is SSLPeerUnverifiedException && e !is RedirectRefused
  }
}

/**
 * Where the outbox goes while no address has answered as the account's server: nothing is sent, and
 * it counts as a failed attempt.
 */
object NoServer : ListeningSyncTransport {
  override suspend fun syncListening(request: SyncRequest): SyncResponse = throw IOException("no address of the server answers")
}

/** Tags a tokenless server check: it follows only `AddressPicker.probeRedirect`'s hops ([OwnAddressOnly]). */
private object Probing

/**
 * Follows no redirect `AddressPicker.followsRedirect` would not, nor one that names no place OkHttp knows:
 * no answer (a `ProtocolException`, which OkHttp does not try again on another route). Decided as the
 * redirect comes, so nothing is looked up, opened or sent there.
 */
private object OwnAddressOnly : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val asked = chain.call().request()
    val resp = chain.proceed(chain.request())
    if (resp.code !in 300..399) return resp
    // A code OkHttp does not follow (304, 305, 306) goes nowhere either.
    val next = if (resp.isRedirect) resp.header("Location")?.let { resp.request.url.resolve(it) } else null
    // As OkHttp goes on: a 307 or 308 as it was, any other as a GET.
    val nextMethod = if (resp.code in 307..308) asked.method else "GET"
    // A tokenless server check asks nothing beyond its address and the same host's https (fe#568).
    val probing = asked.tag(Probing::class.java) != null
    if (next != null && (!probing || AddressPicker.probeRedirect(resp.request.url.toString(), next.toString())) &&
      AddressPicker.followsRedirect(asked.method, asked.url.toString(), nextMethod, next.toString())
    ) {
      return resp
    }
    resp.close()
    throw RedirectRefused("${asked.url.host} redirects a ${asked.method}")
  }
}

/** A redirect [OwnAddressOnly] does not follow: a 3xx answered, so no exchange took the pairing token. */
private class RedirectRefused(message: String) : ProtocolException(message)

/** Run a call without blocking a thread; a cancelled coroutine cancels the call. */
suspend fun Call.await(): Response = suspendCancellableCoroutine { cont ->
  cont.invokeOnCancellation { cancel() }
  enqueue(
    object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        if (cont.isActive) cont.resumeWithException(e)
      }

      override fun onResponse(call: Call, response: Response) {
        cont.resume(response) { _, value, _ -> value.close() }
      }
    }
  )
}
