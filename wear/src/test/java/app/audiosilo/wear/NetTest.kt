// The server client against a real HTTP server (MockWebServer): the identity header and Bearer on
// every request, never `?token=`, a book path that reads back exactly, the server's refusals as
// APIError, the download's Range + If-Range, the tokenless probe; then the address router's rule
// (no token to home before the probe) and Continue listening.
package app.audiosilo.wear

import app.audiosilo.wear.core.APIError
import app.audiosilo.wear.core.Account
import app.audiosilo.wear.core.AddressPicker
import app.audiosilo.wear.core.Book
import app.audiosilo.wear.core.BookRef
import app.audiosilo.wear.core.BookServer
import app.audiosilo.wear.core.ChaptersResponse
import app.audiosilo.wear.core.ItemCache
import app.audiosilo.wear.core.ContinueOrder
import app.audiosilo.wear.core.DownloadIndex
import app.audiosilo.wear.core.Fetched
import app.audiosilo.wear.core.ProgressRow
import app.audiosilo.wear.core.RenditionsAnswer
import app.audiosilo.wear.core.ServerAddresses
import app.audiosilo.wear.core.ServerAnswer
import app.audiosilo.wear.core.ServerInfo
import app.audiosilo.wear.core.ServerProbe
import app.audiosilo.wear.core.SyncRequest
import app.audiosilo.wear.core.UnauthorizedOrigin
import app.audiosilo.wear.net.AddressRouter
import app.audiosilo.wear.net.ApiClient
import app.audiosilo.wear.net.ContinueListening
import app.audiosilo.wear.net.NoServer
import app.audiosilo.wear.net.ProvenBookServer
import app.audiosilo.wear.phone.dataLayerAnswer
import app.audiosilo.wear.storage.Files
import java.io.File
import java.io.IOException
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URLDecoder
import java.nio.file.Files as NioFiles
import java.time.Instant
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

private fun json(body: String, code: Int = 200) = MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

private fun RecordedRequest.query(name: String): String? =
  requestUrl!!.encodedQuery!!.split("&").map { it.split("=", limit = 2) }.firstOrNull { it[0] == name }?.let { URLDecoder.decode(it[1], "UTF-8") }

class ApiClientTest {
  private val server = MockWebServer()

  @Before
  fun setUp() = server.start()

  @After
  fun tearDown() = server.shutdown()

  private fun base() = server.url("/").toString()

  @Test
  fun everyRequestCarriesTheHeaderAndBearer() = runTest {
    server.enqueue(json("""{"progress":[]}"""))
    ApiClient(base(), "tok-1").allProgress()
    val r = server.takeRequest()
    assertEquals("/api/v1/me/progress", r.path)
    assertEquals("Bearer tok-1", r.getHeader("Authorization"))
    assertEquals("audiosilo-watch/${ApiClient.APP_VERSION} (wearos)", r.getHeader("X-AudioSilo-Client"))
    assertTrue(r.getHeader("X-AudioSilo-Client")!!.endsWith("(wearos)"))
    assertFalse("never ?token=", r.path!!.contains("token="))
  }

  @Test
  fun signedOutRequestsCarryNoToken() = runTest {
    server.enqueue(json("""{"server_id":"srv","version":"2.7.0","capabilities":{"listening_sync":true},"renditions":["watch"]}"""))
    val info = ApiClient(base(), null).serverInfo()
    assertEquals("srv", info.serverId)
    assertTrue(info.supportsWatch)
    assertNull(server.takeRequest().getHeader("Authorization"))
  }

  @Test
  fun aBookPathReadsBackExactly() = runTest {
    val path = "Smith; Jones/Book +1 & 2=3 %41 #?/Brontë.m4b"
    server.enqueue(json("""{"rel_path":"x","title":"T","duration":1}"""))
    ApiClient(base(), "t").item(BookRef(4, path))
    val r = server.takeRequest()
    assertEquals("/api/v1/libraries/4/item", r.requestUrl!!.encodedPath)
    assertEquals(path, r.query("path"))
    assertFalse(r.requestUrl!!.encodedQuery!!.contains(";"))
  }

  @Test
  fun refusalsAreAPIErrorsWithRetryAfter() = runTest {
    server.enqueue(json("""{"error":"still making it","code":"rendition_pending"}""", 503).setHeader("Retry-After", "12"))
    try {
      ApiClient(base(), "t").renditionStatus(BookRef(1, "A/B"))
      fail("no error")
    } catch (e: APIError) {
      assertEquals(503, e.status)
      assertEquals("rendition_pending", e.code)
      assertEquals(12.0, e.retryAfter)
    }
    val r = server.takeRequest()
    assertEquals("watch", r.query("kind"))
  }

  @Test
  fun prepareAndExchangeSendSnakeCaseJSON() = runTest {
    server.enqueue(json("""{"kind":"watch","files":[{"path":"A/B/1.mp3","state":"pending","retry_after_seconds":5}]}""", 202))
    val answer = ApiClient(base(), "t").prepareRenditions(BookRef(1, "A/B"))
    assertEquals(5.0, answer.files[0].retryAfterSeconds)
    val prep = server.takeRequest()
    assertEquals("POST", prep.method)
    assertEquals("""{"kind":"watch"}""", prep.body.readUtf8())

    server.enqueue(json("""{"token":"as_new","server_id":"srv","user":{"id":2,"username":"ann"}}"""))
    val s = ApiClient(base(), null).exchange("pt-1", "Pixel Watch")
    assertEquals("as_new", s.token)
    val ex = server.takeRequest()
    assertEquals("""{"pairing_token":"pt-1","device_name":"Pixel Watch"}""", ex.body.readUtf8())
    assertNull(ex.getHeader("Authorization"))
  }

  @Test
  fun progressOfOneBookMayBeNone() = runTest {
    server.enqueue(json("""{"progress":null}"""))
    assertNull(ApiClient(base(), "t").progress(BookRef(1, "A/B")))
    server.enqueue(json("""{"progress":{"library_id":1,"path":"A/B","position":5,"duration":10,"finished":false,"version":3,"updated_at":"2026-11-01T00:00:00Z"}}"""))
    assertEquals(3, ApiClient(base(), "t").progress(BookRef(1, "A/B"))!!.version)
  }

  @Test
  fun aDownloadResumesWithRangeAndIfRange() = runTest {
    server.enqueue(MockResponse().setResponseCode(206).setHeader("ETag", "\"e1\"").setBody(Buffer().write(ByteArray(10) { 7 })))
    val f = ApiClient(base(), "t").download(1, "A/B/1.mp3", 100, "\"e1\"")
    f.use {
      assertEquals(206, it.status)
      assertEquals("\"e1\"", it.etag)
      assertEquals(10, it.body.readBytes().size)
    }
    val r = server.takeRequest()
    assertEquals("bytes=100-", r.getHeader("Range"))
    assertEquals("\"e1\"", r.getHeader("If-Range"))
    assertEquals("watch", r.query("rendition"))
    assertEquals("1", r.query("download"))
    assertEquals("A/B/1.mp3", r.query("path"))
    assertEquals("Bearer t", r.getHeader("Authorization"))

    server.enqueue(MockResponse().setResponseCode(200).setBody("whole"))
    ApiClient(base(), "t").download(1, "A/B/1.mp3", 0, null).close()
    val whole = server.takeRequest()
    assertNull(whole.getHeader("Range"))
    assertNull(whole.getHeader("If-Range"))

    server.enqueue(json("""{"code":"rendition_pending"}""", 503))
    try {
      ApiClient(base(), "t").download(1, "A/B/1.mp3", 0, null)
      fail("no error")
    } catch (e: APIError) {
      assertEquals("rendition_pending", e.code)
    }
  }

  @Test
  fun theSyncBodyIsSnakeCase() = runTest {
    server.enqueue(json("""{"server_time":"2026-11-12T00:00:00Z","results":[]}"""))
    ApiClient(base(), "t").syncListening(SyncRequest(deviceId = "D1", sentAt = "2026-11-12T00:00:00.000Z", events = emptyList()))
    val body = server.takeRequest().body.readUtf8()
    assertTrue(body, body.contains("\"device_id\":\"D1\""))
    assertTrue(body, body.contains("\"sent_at\""))
    assertFalse("no clock_offset from Wear", body.contains("clock_offset"))
  }

  @Test
  fun theProbeAsksWithNoTokenAndNeverThrows() = runTest {
    server.enqueue(json("""{"server_id":"srv-home"}"""))
    assertEquals("srv-home", ApiClient.probeServer(base())?.id)
    assertNull(server.takeRequest().getHeader("Authorization"))
    server.enqueue(json("{}", 500))
    assertNull(ApiClient.probeServer(base()))
    assertNull(ApiClient.probeServer("http://127.0.0.1:1"))
  }

  @Test
  fun onlyTheMatchingHttpsAnswerGetsTheToken() = runTest {
    val http = ApiClient.shared.newBuilder().addInterceptor { chain ->
      val request = chain.request()
      val url = request.url
      val me = url.encodedPath.endsWith("/me")
      assertEquals(if (me) "Bearer t" else null, request.header("Authorization"))
      if (me) assertEquals("https://same.test:8443/books/api/v1/me", url.toString())
      val target = when {
        me -> url
        url.host == "foreign.test" -> url.newBuilder().scheme("https").host("elsewhere.test").build()
        url.host == "downgrade.test" -> url.newBuilder().scheme("http").build()
        else -> url.newBuilder().scheme("https").port(8443).encodedPath("/books/api/v1/server").build()
      }
      val id = when (url.host) {
        "wrong.test" -> "another"
        "empty.test" -> ""
        else -> "srv"
      }
      Response.Builder().request(request.newBuilder().url(target).build()).protocol(Protocol.HTTP_1_1)
        .code(200).message("OK").body((if (me) """{"id":7}""" else """{"server_id":"$id"}""").toResponseBody()).build()
    }.build()
    val router = AddressRouter(this) { ApiClient.probeServer(it, http) }
    val account = Account("srv", "Books", 7, "reader", serverUrl = "http://same.test", signedInAt = Instant.EPOCH)
    val at = router.proven(account)
    assertEquals("https://same.test:8443/books", at)
    assertEquals(at, router.tokenBase(account))
    assertFalse(router.holds(account.serverUrl))
    assertFalse("the paired URL's own pick is not asked again each recheck", router.rechecks(account))
    val pairing = ApiClient(account.serverUrl, null, http).pairingBase(account.serverId)
    assertEquals(at, pairing)
    router.start(pairing, candidate = account.serverUrl)
    assertEquals(at, router.tokenBase(account))
    assertFalse(router.holds(account.serverUrl))
    assertEquals(7L, ApiClient(requireNotNull(at), "t", http).me())

    for ((url, id) in listOf("http://wrong.test" to "srv", "http://foreign.test" to "srv",
                             "https://downgrade.test" to "srv", "http://empty.test" to "")) {
      val other = account.copy(serverUrl = url, serverId = id)
      router.repick(other)
      assertNull(url, router.tokenBase(other))
      try {
        ApiClient(url, null, http).pairingBase(id)
        fail("Allowed pairing at $url")
      } catch (e: Exception) {
        assertTrue(url, e is IOException || e is AddressPicker.WrongServer)
      }
    }
  }

  /** One pairing case: its away address ("home" for the home address), and what it allows. */
  private data class PairCase(val away: String?, val allowed: Boolean, val home: Boolean, val post: String?, val used: Boolean = false)

  @Test
  fun pairingCheckWithNoWordAllowsProvenHomeAndARefusalOrAnotherServerOnlyAway() = runTest {
    val base = "https://pair.test:8080"
    val home = "http://pair.test:8080"
    val good = "https://good-away.test"
    val cases = mapOf(
      // No word from the base's check: 429 and any 5xx, like a timeout, fall through to a proven home.
      "timeout" to PairCase(null, allowed = true, home = true, post = "home"),
      "408" to PairCase(null, allowed = true, home = true, post = "home"),
      "429" to PairCase(null, allowed = true, home = true, post = "home"),
      "500" to PairCase(null, allowed = true, home = true, post = "home"),
      "504" to PairCase(null, allowed = true, home = true, post = "home"),
      "511" to PairCase(null, allowed = true, home = true, post = "home"),
      // A connection lost before the check answered: no word, the token never left.
      "lost" to PairCase(null, allowed = true, home = true, post = "home"),
      // A connection lost after the POST went: the server may have used the token, so home never gets it.
      "post-lost" to PairCase(null, allowed = false, home = false, post = base),
      // A refusal or another server at the base rules out its home, not away.
      "refusal" to PairCase(null, allowed = false, home = false, post = null),
      "refusal-away" to PairCase(good, allowed = true, home = false, post = good),
      "other" to PairCase(null, allowed = false, home = false, post = null),
      "other-away" to PairCase(good, allowed = true, home = false, post = good),
      "refusal-silent-away" to PairCase("https://silent-away.test", allowed = false, home = false, post = null),
      "home-other" to PairCase(null, allowed = false, home = true, post = null),
      "away-post-timeout" to PairCase("https://away.test", allowed = false, home = false, post = "https://away.test"),
      "proxy" to PairCase("home", allowed = false, home = false, post = null),
      "proxy-away" to PairCase("https://bypass.test", allowed = true, home = false, post = "https://bypass.test"),
      // At away, before the POST: a proxy's refusal or another server goes on, the server's own refusal stops.
      "away-proxy" to PairCase("https://proxied-away.test", allowed = true, home = true, post = "home"),
      "away-other" to PairCase("https://other-away.test", allowed = true, home = true, post = "home"),
      "away-refusal" to PairCase("https://refusing-away.test", allowed = false, home = false, post = null),
      // An earlier POST of this token timed out: home never gets it, an https away still does.
      "used" to PairCase(null, allowed = false, home = false, post = null, used = true),
      "used-away" to PairCase(good, allowed = true, home = false, post = good, used = true),
    )
    for ((mode, c) in cases) {
      val away = if (c.away == "home") home else c.away
      val posts = mutableListOf<String>()
      val probes = mutableListOf<String>()
      val http = ApiClient.shared.newBuilder().addInterceptor { chain ->
        val req = chain.request()
        val host = req.url.host
        val paired = req.url.isHttps && host == "pair.test"
        assertNull(req.header("Authorization"))
        val code = when {
          paired && mode in listOf("408", "429", "500", "504", "511") -> mode.toInt()
          paired && mode in listOf("proxy", "proxy-away") || host == "proxied-away.test" -> 401
          paired && mode in listOf("refusal", "refusal-away", "refusal-silent-away") || host == "refusing-away.test" -> 403
          else -> 200
        }
        val body = if (req.method == "GET") {
          assertEquals("/api/v1/server", req.url.encodedPath)
          val timesOut = listOf("timeout", "home-other", "away-post-timeout", "away-proxy", "away-other", "away-refusal", "used", "used-away")
          if (paired && mode in timesOut || host == "silent-away.test") throw SocketTimeoutException()
          if (paired && mode == "lost") throw java.net.SocketException("Connection reset")
          val other = (paired && mode in listOf("other", "other-away")) || (!req.url.isHttps && mode == "home-other") ||
            host == "other-away.test"
          """{"server_id":"${if (other) "elsewhere" else "srv"}"}"""
        } else {
          posts += req.url.toString()
          if (host == "away.test") throw SocketTimeoutException()
          if (paired && mode == "post-lost") throw java.net.SocketException("Connection reset")
          """{"token":"session","server_id":"srv","user":{"id":7,"username":"reader"}}"""
        }
        Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(code).message("test").body(body.toResponseBody()).build()
      }.build()
      try {
        val result = AddressPicker.exchange(base, ServerAddresses(home = home, away = away), "srv", attempt = { url ->
          val at = ApiClient(url, null, http).pairingBase("srv")
          ApiClient(at, null, http).exchange("pair", "Watch")
        }, answerLost = ApiClient::answerLost, probe = {
          probes += it
          ApiClient.probeServer(it, http)
        }, tokenMaybeUsed = c.used)
        assertTrue(mode, c.allowed)
        assertEquals("session", result.answer.token)
      } catch (e: Exception) { assertFalse("$mode: $e", c.allowed) }
      assertEquals(mode, if (c.home) listOf(home) else emptyList(), probes)
      val post = if (c.post == "home") home else c.post
      assertEquals(mode, listOfNotNull(post?.let { "$it/api/v1/auth/exchange" }), posts)
    }
  }

  @Test
  fun gatewayErrorsWithdrawLiveProofUntilTheServerAnswersAgain() = runTest {
    val router = AddressRouter(this) { ApiClient.probeServer(it) }
    val account = Account("srv", "Books", 1, "reader", serverUrl = base(), signedInAt = Instant.EPOCH)
    for (status in listOf(502, 503, 504)) {
      server.enqueue(json("""{"server_id":"srv"}"""))
      router.repick(account)
      assertTrue(router.holds(base()))
      server.enqueue(json("{}", status))
      router.repick(account)
      assertNull(router.tokenBase(account))
      server.enqueue(json("""{"server_id":"other"}"""))
      router.repick(account)
      assertNull(router.tokenBase(account))
    }
    server.enqueue(json("""{"server_id":"srv"}"""))
    router.repick(account)
    assertTrue(router.holds(base()))
    repeat(server.requestCount) { assertNull(server.takeRequest().getHeader("Authorization")) }
  }

  // Denied: a box that only points at the server is not it, and would get the token first (OkHttp
  // keeps it from the other address, whose 401 to the bare request must not read as signed out).
  @Test
  fun aRedirectElsewhereIsNoProof() = runTest {
    val real = MockWebServer()
    real.start()
    try {
      val moved = { MockResponse().setResponseCode(307).setHeader("Location", real.url("/api/v1/server")) }
      server.enqueue(moved())
      assertNull(ApiClient.probeServer(base()))
      // fe#568: the probe stops at the hop, so the other address is not even asked.
      assertEquals(0, real.requestCount)

      val disproved = ArrayList<String>()
      server.enqueue(moved())
      real.enqueue(json("""{"error":"missing token"}""", 401).setHeader(UnauthorizedOrigin.HEADER, "unauthorized"))
      server.enqueue(moved())
      try {
        ApiClient(base(), "t", serverId = "srv", disproved = { disproved += it }).allProgress()
        fail("no error")
      } catch (_: IOException) {}
      assertEquals(1, disproved.size)
      assertEquals("only the token's GET went there", 1, real.requestCount)
      assertNull("the token stays behind", real.takeRequest().getHeader("Authorization"))
    } finally {
      real.shutdown()
    }
  }

  private val posts =
    listOf<Pair<String, suspend (ApiClient) -> Unit>>(
      "exchange" to { it.exchange("pt-1", "Pixel Watch") },
      "sync" to { it.syncListening(SyncRequest(deviceId = "D1", events = emptyList())) },
      "renditions" to { it.prepareRenditions(BookRef(1, "A/B")) },
      "logout" to { it.logout() },
    )

  // Denied (fe#568): the pairing token, what was listened to and the session's token stay here. Never a
  // refusal of the server's (a sign-out, a logout done), so the outbox and the pairing token are kept.
  @Test
  fun aPostRedirectedElsewhereGoesNowhere() = runTest {
    val real = MockWebServer()
    real.start()
    try {
      val elsewhere = real.url("/x")
      // The same port's other spelling is another host.
      for (to in listOf(elsewhere, elsewhere.newBuilder().host(if (elsewhere.host == "localhost") "127.0.0.1" else "localhost").build())) {
        for (status in listOf(301, 302, 303, 307, 308)) {
          for ((what, post) in posts) {
            server.enqueue(MockResponse().setResponseCode(status).setHeader("Location", to))
            try {
              post(ApiClient(base(), "t", serverId = "srv", disproved = { fail("disproved") }))
              fail("$what $status followed")
            } catch (e: IOException) {
              assertTrue("$what $status: no answer, the pairing token unused", AddressPicker.noAnswer(e))
            }
            server.takeRequest()
          }
        }
      }
      assertEquals(0, real.requestCount)
    } finally {
      real.shutdown()
    }
  }

  // Denied: refused as the redirect comes, so an address that can't be reached is not waited for (its
  // timeout would leave the pairing token's home address untried).
  @Test
  fun aRefusedRedirectIsNotConnectedTo() = runTest {
    ServerSocket(0).use { elsewhere ->
      elsewhere.soTimeout = 200
      for ((what, post) in posts) {
        server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "http://127.0.0.1:${elsewhere.localPort}/x"))
        try {
          post(ApiClient(base(), "t"))
          fail("$what followed")
        } catch (e: IOException) {
          assertFalse(what, ApiClient.answerLost(e))
        }
        server.takeRequest()
      }
      try {
        elsewhere.accept().close()
        fail("connected")
      } catch (_: SocketTimeoutException) {}
    }
  }

  // Denied: a redirect that names no place, or none a request can go to, is no word of the server's (an
  // exchange would give the pairing token up).
  @Test
  fun aRedirectNowhereIsNoAnswer() = runTest {
    val all = posts + listOf<Pair<String, suspend (ApiClient) -> Unit>>("progress" to { it.allProgress() })
    // A 304, 305 or 306 is followed nowhere, a Location or not.
    for ((status, location) in listOf(302 to null, 302 to "market://details", 304 to null, 305 to "/x", 306 to null)) {
      for ((what, request) in all) {
        server.enqueue(MockResponse().setResponseCode(status).apply { if (location != null) setHeader("Location", location) })
        try {
          request(ApiClient(base(), "t"))
          fail("$what $status $location answered")
        } catch (e: IOException) {
          assertTrue("$what $status $location", AddressPicker.noAnswer(e))
        }
        server.takeRequest()
      }
    }
  }

  // Denied: a 301, 302 or 303 makes it a GET without its body, whose answer is none to it.
  @Test
  fun aPostMadeAGetIsNoAnswer() = runTest {
    for (status in listOf(301, 302, 303)) {
      for ((what, post) in posts) {
        val asked = server.requestCount
        server.enqueue(MockResponse().setResponseCode(status).setHeader("Location", "/x/"))
        try {
          post(ApiClient(base(), "t"))
          fail("$what $status followed")
        } catch (_: IOException) {}
        assertEquals("$what $status", asked + 1, server.requestCount)
        server.takeRequest()
      }
    }
  }

  // Denied: its own address sends it on elsewhere at the second hop.
  @Test
  fun aPostSentElsewhereByItsOwnAddressLater() = runTest {
    val real = MockWebServer()
    real.start()
    try {
      server.enqueue(MockResponse().setResponseCode(308).setHeader("Location", "/x/"))
      server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", real.url("/x")))
      try {
        ApiClient(base(), null).exchange("pt-1", "Pixel Watch")
        fail("followed")
      } catch (_: IOException) {}
      assertEquals(2, server.requestCount)
      assertEquals(0, real.requestCount)
    } finally {
      real.shutdown()
    }
  }

  // Allowed: the same address under another path, with the token and the body.
  @Test
  fun aPostRedirectedAtItsOwnAddressKeepsTokenAndBody() = runTest {
    for (status in listOf(307, 308)) {
      server.enqueue(MockResponse().setResponseCode(status).setHeader("Location", "/api/v1/me/listening/sync/"))
      server.enqueue(json("""{"server_time":"2026-11-12T00:00:00Z","results":[]}"""))
      ApiClient(base(), "t").syncListening(SyncRequest(deviceId = "D1", events = emptyList()))
      val sent = List(2) { server.takeRequest() }
      assertEquals(listOf("/api/v1/me/listening/sync", "/api/v1/me/listening/sync/"), sent.map { it.path })
      assertEquals(listOf("Bearer t", "Bearer t"), sent.map { it.getHeader("Authorization") })
      assertEquals(1, sent.map { it.body.readUtf8() }.toSet().size)
    }
  }

  // Allowed: a GET goes on elsewhere without its token. Denied: the server's own 401 to the bare request
  // (a server behind its https) reads as signed out; a sign-in proxy's keeps its words.
  @Test
  fun aGetRedirectedElsewhereLeavesItsTokenBehind() = runTest {
    val real = MockWebServer()
    real.start()
    try {
      val api = ApiClient(base(), "t", marksUnauthorized = true, serverId = "srv", disproved = { fail("disproved") })
      for (status in listOf(301, 302, 303, 307, 308)) {
        server.enqueue(MockResponse().setResponseCode(status).setHeader("Location", real.url("/a")))
        real.enqueue(json("""{"progress":[]}"""))
        api.allProgress()
        assertEquals("Bearer t", server.takeRequest().getHeader("Authorization"))
        assertNull(real.takeRequest().getHeader("Authorization"))
      }
      for (marked in listOf(true, false)) {
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", real.url("/a")))
        val refusal = json("""{"error":"missing token"}""", 401)
        real.enqueue(if (marked) refusal.setHeader(UnauthorizedOrigin.HEADER, "unauthorized") else refusal)
        server.enqueue(json("""{"server_id":"srv"}"""))
        try {
          api.allProgress()
          fail("no error")
        } catch (e: IOException) {
          assertTrue("no answer", marked)
        } catch (e: APIError) {
          assertTrue("a proxy's", !marked && e.fromProxy)
        }
      }
    } finally {
      real.shutdown()
    }
  }

  // The same from a client with no server to ask (`serverId`).
  @Test
  fun a401ToTheBareRequestIsNoWordWithNoServerToAsk() = runTest {
    val real = MockWebServer()
    real.start()
    try {
      server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", real.url("/a")))
      real.enqueue(json("""{"error":"invalid or expired token"}""", 401))
      try {
        ApiClient(base(), "t").allProgress()
        fail("no error")
      } catch (_: IOException) {}
    } finally {
      real.shutdown()
    }
  }

  // Allowed: the same address under another path.
  @Test
  fun aRedirectOnTheSameAddressIsItsOwnAnswer() = runTest {
    server.enqueue(MockResponse().setResponseCode(308).setHeader("Location", "/api/v1/server/"))
    server.enqueue(json("""{"server_id":"srv"}"""))
    assertEquals("srv", ApiClient.probeServer(base())?.id)
  }

  // fe#560: the address proved itself before the token went there, but another server may hold it
  // since. Allowed: the account's own 401 reads as one. Denied: another server's is no answer.
  @Test
  fun a401IsCheckedAgainstWhoAnswersThere() = runTest {
    val disproved = ArrayList<String>()
    val api = ApiClient(base(), "t", serverId = "srv", disproved = { disproved += it })
    val refusal = { json("""{"error":"invalid or expired token"}""", 401).setHeader(UnauthorizedOrigin.HEADER, "unauthorized") }
    val calls =
      listOf<suspend () -> Unit>(
        { api.allProgress() },
        { api.me() },
        { api.syncListening(SyncRequest(deviceId = "D1", events = emptyList())) },
        { api.prepareRenditions(BookRef(1, "A/B")) },
        { api.download(1, "A/B/1.mp3", 0, null).close() },
        { api.logout() },
      )
    for (call in calls) {
      server.enqueue(refusal())
      server.enqueue(json("""{"server_id":"srv"}"""))
      try {
        call()
        fail("no error")
      } catch (e: APIError) {
        assertEquals(401, e.status)
      }
      assertEquals("Bearer t", server.takeRequest().getHeader("Authorization"))
      val ask = server.takeRequest()
      assertEquals("/api/v1/server", ask.path)
      assertNull("asked with no token", ask.getHeader("Authorization"))
    }
    assertTrue(disproved.isEmpty())
    for (call in calls) {
      server.enqueue(refusal())
      server.enqueue(json("""{"server_id":"other"}"""))
      try {
        call()
        fail("no error")
      } catch (_: IOException) {}
      server.takeRequest()
      server.takeRequest()
    }
    assertEquals(List(calls.size) { base().trimEnd('/') }, disproved)
  }

  // fe#560: a client kept past its address's proof sends nothing there (as offline).
  @Test
  fun aClientWhoseAddressIsNoLongerProvenSendsNothing() = runTest {
    var proven = true
    val api = ApiClient(base(), "t", serverId = "srv", holds = { proven })
    server.enqueue(json("""{"progress":[]}"""))
    api.allProgress()
    proven = false
    val calls =
      listOf<suspend () -> Unit>(
        { api.allProgress() },
        { api.item(BookRef(1, "A/B")) },
        { api.syncListening(SyncRequest(deviceId = "D1", events = emptyList())) },
      )
    for (call in calls) {
      try {
        call()
        fail("no error")
      } catch (_: IOException) {}
    }
    assertEquals(1, server.requestCount)
  }

  // fe#555: a Send again ends the token it replaces. What still runs with it ends as offline: its 401
  // would fail a book as signed out, or say so over Continue listening.
  @Test
  fun a401ThatCrossedTheEndOfItsSessionIsNoAnswer() = runTest {
    var live = true
    val api = ApiClient(base(), "t", serverId = "srv", signedIn = { live })
    val calls = listOf<suspend () -> Unit>({ api.allProgress() }, { api.item(BookRef(1, "A/B")) }, { api.download(1, "A/B/1.mp3", 0, null).close() })
    for (call in calls) {
      for (replaced in listOf(true, false)) {
        live = true
        server.dispatcher =
          object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
              if (request.path == "/api/v1/server") return json("""{"server_id":"srv"}""")
              live = !replaced
              return json("""{"error":"invalid or expired token"}""", 401).setHeader(UnauthorizedOrigin.HEADER, "unauthorized")
            }
          }
        try {
          call()
          fail("no error")
        } catch (_: IOException) {
          assertTrue(replaced)
        } catch (e: APIError) {
          assertFalse("a 401 of the session signed in stays one", replaced)
        }
      }
      live = false
      val sent = server.requestCount
      try {
        call()
        fail("no error")
      } catch (_: IOException) {}
      assertEquals("the token goes nowhere", sent, server.requestCount)
    }
  }

  // The address's proof ended while the request was out (90 s, home left): whose the 401 is was asked since,
  // so a sign-out, or a proxy's refusal, is said as one, never as "can't reach".
  @Test
  fun a401ThatOutlivedItsAddressesProofIsStillOne() = runTest {
    for (proxy in listOf(false, true)) {
      var proven = true
      server.dispatcher =
        object : Dispatcher() {
          override fun dispatch(request: RecordedRequest): MockResponse {
            if (request.path == "/api/v1/server" && !proxy) return json("""{"server_id":"srv"}""")
            proven = false
            val refusal = json("""{"error":"invalid or expired token"}""", 401)
            return if (proxy) refusal else refusal.setHeader(UnauthorizedOrigin.HEADER, "unauthorized")
          }
        }
      try {
        ApiClient(base(), "t", marksUnauthorized = true, serverId = "srv", holds = { proven }).allProgress()
        fail("no error")
      } catch (e: APIError) {
        assertEquals(401, e.status)
        assertEquals(proxy, e.fromProxy)
      }
    }
  }

  @Test
  fun noServerIsAFailedSend() = runTest {
    try {
      NoServer.syncListening(SyncRequest(deviceId = "D1", events = emptyList()))
      fail("no error")
    } catch (_: IOException) {}
  }

  @Test
  fun noAnswerIsAnIOException() = runTest {
    try {
      ApiClient("http://127.0.0.1:1", "t").allProgress()
      fail("no error")
    } catch (_: IOException) {}
    assertTrue(ApiClient.answerLost(java.net.SocketTimeoutException()))
    assertTrue(ApiClient.answerLost(java.io.InterruptedIOException("timeout")))
    assertTrue(ApiClient.answerLost(java.net.SocketException("Connection reset")))
    assertTrue(ApiClient.answerLost(java.io.EOFException()))
    assertFalse(ApiClient.answerLost(java.net.ConnectException()))
    assertFalse(ApiClient.answerLost(java.net.UnknownHostException()))
    assertFalse(ApiClient.answerLost(javax.net.ssl.SSLHandshakeException("untrusted")))
  }
}

@OptIn(ExperimentalCoroutinesApi::class)
class AddressRouterTest {
  private val home = "http://192.168.1.10:8080"
  private val away = "https://books.example.com"
  private val account =
    Account("srv", "Home", 1, "ann", serverUrl = away, addresses = ServerAddresses(home, away), signedInAt = Instant.EPOCH)

  private val bothAnswer = mapOf(home to "srv", away to "srv")

  @Test
  fun capabilityCheckOnlyUsesFreshAnswersAtTheSourceAndHttpsBase() = runTest {
    val now = Instant.EPOCH.plusSeconds(1000)
    val https = "https://192.168.1.10:8443"
    for (current in listOf(home, https)) {
      val router = AddressRouter(this, clock = { now }) { null }
      router.start(current)
      fun accepts(id: String, age: Long) =
        router.acceptsServerInfo(ServerInfo(serverId = id), "srv", home, https, now.minusSeconds(age))
      assertFalse(accepts("other", 90))
      assertFalse(accepts("srv", 90))
      assertTrue(router.holds(current))
      assertTrue(accepts("srv", 89))
      assertEquals(current == https, router.holds(current))
      router.start(current)
      assertFalse(accepts("other", 0))
      assertFalse(router.holds(current))
    }
  }

  @Test
  fun signInStartsAtTheHttpsBaseProvenByTheHomeFallback() = runTest {
    val paired = "https://192.168.1.10:8080"
    val https = "https://192.168.1.10:8443/books"
    val a = account.copy(serverUrl = paired, addresses = ServerAddresses(home))
    val result = AddressPicker.exchange(paired, a.addresses, a.serverId, attempt = { url ->
      if (url == paired) throw IOException("unavailable")
      assertEquals(https, url)
      url
    }, answerLost = { false }, probe = {
      assertEquals(home, it)
      ServerAnswer(https, a.serverId)
    })
    val router = AddressRouter(this) { fail("a fresh sign-in already has a pick"); null }
    router.start(result.answer, candidate = result.candidate)
    assertEquals(https, router.tokenBase(a))
    assertFalse(router.holds(home))
    router.leaveHome(a)
    assertNull(router.tokenBase(a))
  }

  @Test
  fun neverHomeBeforeTheProbe() = runTest {
    var answers = bothAnswer
    val router = AddressRouter(this) { answers[it]?.let { id -> ServerAnswer(it, id) } }
    assertNull(router.tokenBase(account))
    assertEquals("asked with no token: away", away, router.base(account))
    router.repick(account)
    assertEquals(home, router.tokenBase(account))
    router.leaveHome(account)
    assertNull("left home on going to the background: nothing takes its place unasked", router.tokenBase(account))
    answers = mapOf(home to "another-box", away to "srv")
    router.repick(account)
    assertEquals("another box on the same private address", away, router.tokenBase(account))
    answers = mapOf(home to "another-box", away to "another-server")
    router.repick(account)
    assertNull("neither answers as this server", router.tokenBase(account))
  }

  @Test
  fun aPickNoLongerTheAccountsIsNotUsed() = runTest {
    val router = AddressRouter(this) { null }
    router.start("http://elsewhere:1")
    assertNull(router.tokenBase(account))
    router.start(away)
    assertEquals(away, router.tokenBase(account))
    router.reset()
    assertNull(router.current.value)
  }

  @Test
  fun aProbeAnsweredAfterLeavingHomeIsDropped() = runTest {
    val gate = CompletableDeferred<String?>()
    val router = AddressRouter(this) { gate.await()?.let { id -> ServerAnswer(it, id) } }
    val job = launch { router.repick(account) }
    runCurrent()
    router.leaveHome(account)
    gate.complete("srv")
    job.join()
    assertNull(router.tokenBase(account))
  }

  /** A probe whose answers the test gives, address by address. */
  private class HeldProbe {
    val asked = ArrayList<String>()
    private val gates = HashMap<String, CompletableDeferred<String?>>()

    fun gate(url: String) = gates.getOrPut(url) { CompletableDeferred() }

    val probe: ServerProbe = {
      asked += it
      gate(it).await()?.let { id -> ServerAnswer(it, id) }
    }
  }

  // fe#519, fe#560: the token waits for an address to answer as the account's server (a launch's
  // Refresh, the pull before play), and goes nowhere while none does.
  private val paired = "https://paired.example"
  private val standIn =
    Account("srv", "Home", 1, "ann", serverUrl = paired, addresses = ServerAddresses(away = away), signedInAt = Instant.EPOCH)
  private val only = Account("srv", "Home", 1, "ann", serverUrl = paired, addresses = null, signedInAt = Instant.EPOCH)

  @Test
  fun aTokenAtALaunchWaitsForThePickInFlight() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    assertNull("not before the paired URL was asked", router.tokenBase(standIn))
    assertEquals("what carries no token still asks it", paired, router.base(standIn))
    val launch = launch { router.repick(standIn) }
    runCurrent()
    val refresh = async { router.proven(standIn) }
    runCurrent()
    held.gate(paired).complete(null) // a captive page or a gateway error
    held.gate(away).complete("srv")
    assertEquals(away, refresh.await())
    launch.join()
    assertEquals("the launch's probe is joined, not asked again", listOf(paired, away), held.asked)
  }

  // Allowed: the only address, once it answered as this server.
  @Test
  fun theOnlyAddressIsAskedBeforeTheTokenGoesThere() = runTest {
    val asked = ArrayList<String>()
    val router =
      AddressRouter(this) {
        asked += it
        ServerAnswer(it, "srv")
      }
    assertNull(router.tokenBase(only))
    assertEquals(paired, router.proven(only))
    assertEquals(paired, router.current.value)
    assertEquals(paired, router.proven(only))
    assertEquals("remembered as long as the pick", listOf(paired), asked)
  }

  // The watch was carried away from the paired URL's network: an old answer is no proof.
  @Test
  fun anOldAnswerIsNoProof() = runTest {
    var answer: String? = "srv"
    var now = Instant.EPOCH
    var probes = 0
    val router =
      AddressRouter(this, clock = { now }) {
        probes++
        answer?.let { id -> ServerAnswer(it, id) }
      }
    assertEquals(paired, router.proven(only))
    now = now.plusSeconds(89)
    assertEquals(paired, router.tokenBase(only))
    now = now.plusSeconds(1)
    assertNull(router.tokenBase(only))
    assertEquals("still the one shown", paired, router.base(only))
    assertEquals("asked again, with no token", paired, router.proven(only))
    assertEquals(2, probes)
    now = now.minusSeconds(3600)
    assertNull("a clock set back is no proof either", router.tokenBase(only))
    answer = "other"
    assertNull("another box holds the address on this network", router.proven(only))
  }

  // The process was frozen with a probe in flight: its answer, read much later, may be another network's.
  @Test
  fun anAnswerReadLateIsNoProof() = runTest {
    val held = HeldProbe()
    var now = Instant.EPOCH
    val router = AddressRouter(this, clock = { now }, probe = held.probe)
    val wake = async { router.proven(only) { false } }
    runCurrent()
    now = now.plusSeconds(3600)
    held.gate(paired).complete("srv")
    assertNull(wake.await())
    assertNull(router.tokenBase(only))
    assertEquals("asked again, with no token", paired, router.proven(only))
    assertEquals(listOf(paired, paired), held.asked)
  }

  // In front at home, the 90 s recheck: the pick does not leave for away while home is asked again.
  @Test
  fun anAgedHomeIsAskedAgainOnItsOwn() = runTest {
    val held = HeldProbe()
    var now = Instant.EPOCH
    val router = AddressRouter(this, clock = { now }, probe = held.probe)
    router.start(home)
    now = now.plusSeconds(90)
    val recheck = launch { router.repick(account) }
    runCurrent()
    val refresh = async { router.proven(account) }
    runCurrent()
    assertEquals(listOf(home), held.asked)
    held.gate(home).complete("srv")
    assertEquals(home, refresh.await())
    recheck.join()
    assertEquals(listOf(home), held.asked)
  }

  // Away from home past the 90 s: home's recheck is in flight, and nobody waits it out, also when the
  // timer fired just before the proof ran out.
  @Test
  fun anAgedAwayIsAskedBesideHomeAgain() = runTest {
    for (age in listOf(89L, 90L)) {
      val held = HeldProbe()
      var now = Instant.EPOCH
      val router = AddressRouter(this, clock = { now }, probe = held.probe)
      router.start(away)
      now = now.plusSeconds(age)
      val recheck = launch { router.repick(account) }
      runCurrent()
      now = now.plusSeconds(1)
      val refresh = async { router.proven(account) }
      runCurrent()
      held.gate(away).complete("srv")
      assertEquals("home not heard from yet", away, refresh.await())
      assertTrue(router.holds(away))
      held.gate(home).complete(null)
      recheck.join()
      assertEquals(away, router.current.value)
      assertEquals("away asked once", 2, held.asked.size)
    }
  }

  // A fresh away pick is not asked again while home is (the first recheck of a new proof).
  @Test
  fun aFreshAwayIsAskedOnlyAfterHome() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, clock = { Instant.EPOCH }, probe = held.probe)
    router.start(away)
    val recheck = launch { router.repick(account) }
    runCurrent()
    held.gate(home).complete("srv")
    recheck.join()
    assertEquals(listOf(home), held.asked)
    assertEquals(home, router.current.value)
  }

  // A client made while its address was proven asks before each request (a freeze between two of them,
  // a second chunk of listening).
  @Test
  fun aClientStopsWithItsAddressesProof() = runTest {
    var answers = bothAnswer
    var now = Instant.EPOCH
    val router = AddressRouter(this, clock = { now }) { answers[it]?.let { id -> ServerAnswer(it, id) } }
    assertFalse(router.holds(home))
    router.repick(account)
    assertTrue(router.holds("$home/"))
    now = now.plusSeconds(90)
    assertFalse("too old", router.holds(home))
    router.repick(account)
    assertTrue(router.holds(home))
    router.leaveHome(account)
    assertFalse("left home", router.holds(home))
    router.proven(account) { false }
    assertTrue(router.holds(away))
    router.disproved(away)
    assertFalse("another server there", router.holds(away))
    router.repick(account)
    assertTrue(router.holds(home))
    answers = mapOf(away to "srv")
    router.repick(account)
    assertFalse("home did not answer", router.holds(home))
    assertTrue(router.holds(away))
    router.reset()
    assertFalse("signed out", router.holds(away))
    // A home-only server in the background: never the pick, but the flush that asked may use it.
    answers = mapOf(home to "srv")
    router.proven(account.copy(serverUrl = home, addresses = ServerAddresses(home))) { false }
    assertNull(router.current.value)
    assertTrue(router.holds(home))
  }

  // The exchange's answer read after a freeze: as old as the ask.
  @Test
  fun aSignInsProofIsAsOldAsItsExchange() = runTest {
    val now = Instant.EPOCH.plusSeconds(1000)
    val router = AddressRouter(this, clock = { now }) { null }
    router.start(paired, asked = now.minusSeconds(89))
    assertEquals(paired, router.tokenBase(only))
    router.start(paired, asked = now.minusSeconds(90))
    assertNull(router.tokenBase(only))
  }

  // A pick in flight asked an address before it was disproved: that answer makes it the pick no more.
  @Test
  fun anAnswerFromBeforeADisproofIsNone() = runTest {
    val held = HeldProbe()
    var now = Instant.EPOCH
    val router = AddressRouter(this, clock = { now }, probe = held.probe)
    val launch = launch { router.repick(account) }
    runCurrent()
    held.gate(away).complete("srv")
    runCurrent()
    assertEquals(away, router.current.value)
    now = now.plusSeconds(1)
    router.disproved(away)
    held.gate(home).complete(null)
    launch.join()
    assertNull(router.current.value)
    assertNull(router.tokenBase(account))
    now = now.plusSeconds(1)
    assertEquals("asked since", away, router.proven(account))
  }

  // Denied: another server there, or nothing.
  @Test
  fun theOnlyAddressGetsNoTokenWhileAnotherServerHoldsIt() = runTest {
    var answer: String? = "other"
    val router = AddressRouter(this) { answer?.let { id -> ServerAnswer(it, id) } }
    assertNull(router.proven(only))
    assertNull(router.current.value)
    answer = null
    assertNull(router.proven(only))
    answer = "srv"
    assertEquals("asked again by the next request", paired, router.proven(only))
    answer = "other"
    router.repick(only)
    assertNull("a pick that no longer answers holds no token", router.tokenBase(only))
  }

  // Offline the pull before play must not wait for a second round of probes.
  @Test
  fun aWaiterTakesAPickThatProvedNothingForItsAnswer() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    val launch = launch { router.repick(only) }
    runCurrent()
    val pull = async { router.proven(only) }
    runCurrent()
    held.gate(paired).complete(null)
    assertNull(pull.await())
    launch.join()
    assertEquals(listOf(paired), held.asked)
  }

  @Test
  fun aSignInDuringThePickIsWhereTheTokenGoes() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    val launch = launch { router.repick(standIn) }
    runCurrent()
    val refresh = async { router.proven(standIn) }
    runCurrent()
    router.start(away)
    held.gate(paired).complete("srv")
    assertEquals("the probe's older answer is dropped", away, refresh.await())
    launch.join()
    assertEquals(away, router.current.value)
  }

  @Test
  fun aSignOutDuringThePickSendsNothing() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    val launch = launch { router.repick(standIn) }
    runCurrent()
    val refresh = async { router.proven(standIn) }
    runCurrent()
    router.reset()
    held.gate(paired).complete("srv")
    assertNull(refresh.await())
    launch.join()
    assertNull(router.current.value)
    assertEquals("no pick made for a signed-out account", listOf(paired), held.asked)
  }

  // Away from home: the away address is asked beside home, so the token never waits out home's probe.
  @Test
  fun withAHomeAddressAwayIsTheTokensAsSoonAsItAnswers() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    val launch = launch { router.repick(account) }
    runCurrent()
    val refresh = async { router.proven(account) }
    runCurrent()
    held.gate(away).complete("srv")
    assertEquals("home not heard from yet", away, refresh.await())
    held.gate(home).complete("srv")
    launch.join()
    assertEquals("home once it answered", home, router.current.value)
    assertEquals("each asked once", setOf(home, away), held.asked.toSet())
    assertEquals(2, held.asked.size)
  }

  @Test
  fun aBackgroundPickNeverAsksHomeWhileAnotherIsKnownNorStaysOnIt() = runTest {
    val asked = ArrayList<String>()
    val router =
      AddressRouter(this) {
        asked += it
        ServerAnswer(it, "srv")
      }
    assertEquals(away, router.proven(account) { false })
    assertEquals(listOf(away), asked)
    router.reset()
    val homeOnly = account.copy(serverUrl = home, addresses = ServerAddresses(home))
    assertEquals(home, router.proven(homeOnly) { false })
    assertNull("asked again by the next request", router.current.value)
  }

  // Dropped as the app went to the background: the pick made instead is a background one.
  @Test
  fun aWaiterWhosePickWasDroppedOnLeavingAsksNoHomeAgain() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    var inFront = true
    val launch = launch { router.repick(account) }
    runCurrent()
    val joined = async { router.proven(account) { inFront } }
    runCurrent()
    inFront = false
    router.leaveHome(account)
    runCurrent()
    held.gate(away).complete("srv")
    assertEquals(away, joined.await())
    held.gate(home).complete("srv")
    launch.join()
    assertEquals(away, router.current.value)
    assertEquals("home only by the foreground's pick", 1, held.asked.count { it == home })
  }

  // fe#552: the wrist drops during a Send again's own pick. Null was no word from the server, so the
  // watch exchanged again for a session it had.
  @Test
  fun aWaiterWhoseOwnPickWasDroppedOnLeavingAsksOnceMore() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    val again = async { router.proven(standIn) { false } }
    runCurrent()
    router.leaveHome(standIn)
    runCurrent()
    assertEquals("its own pick dropped: asked once more", listOf(paired, paired), held.asked)
    held.gate(paired).complete(null)
    held.gate(away).complete("srv")
    assertEquals(away, again.await())
    assertEquals(away, router.current.value)
    // With a home address, home not again.
    val both = HeldProbe()
    val second = AddressRouter(this, probe = both.probe)
    var inFront = true
    val pull = async { second.proven(account) { inFront } }
    runCurrent()
    inFront = false
    second.leaveHome(account)
    runCurrent()
    assertEquals(away, both.asked.last())
    both.gate(away).complete("srv")
    assertEquals(away, pull.await())
    both.gate(home).complete("srv")
    runCurrent()
    assertEquals(away, second.current.value)
    assertEquals(1, both.asked.count { it == home })
  }

  // Denied: another server there by then gets no token, and nothing is asked a third time.
  @Test
  fun aWaiterWhosePickWasDroppedGetsNoAddressUnasked() = runTest {
    val stranger = HeldProbe()
    val router = AddressRouter(this, probe = stranger.probe)
    val again = async { router.proven(only) { false } }
    runCurrent()
    router.leaveHome(only)
    runCurrent()
    stranger.gate(paired).complete("other")
    assertNull(again.await())
    assertNull(router.current.value)
    val held = HeldProbe()
    val twice = AddressRouter(this, probe = held.probe)
    val dropped = async { twice.proven(only) { false } }
    runCurrent()
    twice.leaveHome(only)
    runCurrent()
    twice.leaveHome(only)
    assertNull(dropped.await())
    assertEquals(listOf(paired, paired), held.asked)
    held.gate(paired).complete("srv")
    runCurrent()
    assertNull("a dropped pick's answer", twice.current.value)
  }

  // Home answered, and the app left before the waiter heard: that address is not handed out.
  @Test
  fun aWaiterWhosePickLandedHomeAsTheAppLeftAsksAgainAway() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    var inFront = true
    val again = async { router.proven(account) { inFront } }
    runCurrent()
    val leaves =
      launch(UnconfinedTestDispatcher(testScheduler)) {
        router.current.first { it == home }
        inFront = false
        router.leaveHome(account)
      }
    held.gate(home).complete("srv")
    runCurrent()
    leaves.join()
    held.gate(away).complete("srv")
    assertEquals(away, again.await())
    assertEquals(1, held.asked.count { it == home })
  }

  // Only leaving home: a newer pick that took its own's place is its answer, also when it proved nothing,
  // and after a sign-in its addresses are the ones before.
  @Test
  fun aWaiterWhosePickWasDroppedOtherwiseAsksNothingMore() = runTest {
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    val own = async { router.proven(only) }
    runCurrent()
    val newer = launch { router.repick(only) }
    runCurrent()
    held.gate(paired).complete(null)
    assertNull(own.await())
    newer.join()
    assertEquals(listOf(paired, paired), held.asked)
    val signedIn = HeldProbe()
    val second = AddressRouter(this, probe = signedIn.probe)
    val before = async { second.proven(only) }
    runCurrent()
    second.start(away)
    assertNull(before.await())
    signedIn.gate(paired).complete("srv")
    runCurrent()
    assertEquals(listOf(paired), signedIn.asked)
    assertEquals(away, second.current.value)
    // Nor one that only joined the pick, woken inside the sign-in itself (on the main thread): asked again
    // for the account by then, it finds the sign-in's address, with no pick of its own.
    val launched = HeldProbe()
    val third = AddressRouter(this, probe = launched.probe)
    val launch = launch { third.repick(only) }
    runCurrent()
    val next = only.copy(serverUrl = away)
    val joined = async(UnconfinedTestDispatcher(testScheduler)) { third.proven(only) to third.proven(next) }
    third.start(away)
    assertEquals(null to away, joined.await())
    launched.gate(paired).complete("srv")
    launch.join()
    assertEquals(listOf(paired), launched.asked)
    assertEquals(away, third.current.value)
  }

  // A home-only server: asked again for this request, the pick never staying on home.
  @Test
  fun aWaiterWhosePickWasDroppedNeverKeepsHome() = runTest {
    val homeOnly = account.copy(serverUrl = home, addresses = ServerAddresses(home))
    val held = HeldProbe()
    val router = AddressRouter(this, probe = held.probe)
    val again = async { router.proven(homeOnly) { false } }
    runCurrent()
    router.leaveHome(homeOnly)
    runCurrent()
    held.gate(home).complete("srv")
    assertEquals(home, again.await())
    assertNull(router.current.value)
  }

  // A slow link: the last address to try gets the longer wait, the ones before it don't.
  @Test
  fun onlyTheLastAddressIsWaitedForLonger() = runTest {
    val quick = ArrayList<String>()
    val patient = ArrayList<String>()
    val router =
      AddressRouter(
        this,
        patient = {
          patient += it
          if (it == away) ServerAnswer(it, "srv") else null
        },
      ) {
        quick += it
        null
      }
    assertEquals(away, router.proven(standIn))
    assertEquals(listOf(paired), quick)
    assertEquals(listOf(away), patient)
    router.reset()
    assertEquals("asked beside home too", away, router.proven(account))
    assertEquals("once", listOf(away, away), patient)
    router.reset()
    assertNull(router.proven(account.copy(serverUrl = home, addresses = ServerAddresses(home))))
    assertEquals("a home address that is the only one", home, patient.last())
  }

  @Test
  fun anAddressAnotherServerAnswersAtIsNoLongerThePick() = runTest {
    val router = AddressRouter(this) { null }
    router.start(away)
    router.disproved(paired)
    assertEquals(away, router.current.value)
    router.disproved("$away/")
    assertNull("another server answers there now", router.current.value)
  }

  /** A book server that only says which address it was asked at. */
  private class AskedAt(val base: String, val asked: MutableList<String>) : BookServer {
    override suspend fun renditionStatus(ref: BookRef): RenditionsAnswer {
      asked += base
      return RenditionsAnswer("watch", emptyList())
    }

    override suspend fun prepareRenditions(ref: BookRef): RenditionsAnswer = renditionStatus(ref)

    override suspend fun item(ref: BookRef): Book = error("not asked")

    override suspend fun chapters(ref: BookRef): ChaptersResponse = error("not asked")

    override suspend fun progress(ref: BookRef): ProgressRow? = null

    override suspend fun download(libraryId: Long, file: String, from: Long, ifRange: String?): Fetched = error("not asked")
  }

  @Test
  fun aBooksRunProvesAnAgingHomeAgainBeforeTheTokenGoesThere() = runTest {
    var answers = bothAnswer
    var now = Instant.EPOCH
    var probes = 0
    val asked = ArrayList<String>()
    val ref = BookRef(1, "A/B")
    val server =
      ProvenBookServer(account, home, probe = { probes++; answers[it]?.let { id -> ServerAnswer(it, id) } }, clock = { now }) { AskedAt(it, asked) }
    server.renditionStatus(ref)
    now = now.plusSeconds(89)
    server.renditionStatus(ref)
    assertEquals("the run's own pick stands for 90 s", 0, probes)
    now = now.plusSeconds(1)
    server.renditionStatus(ref)
    assertEquals(1, probes)
    assertEquals(listOf(home, home, home), asked)
    // Out of the door on the phone's connection: another box holds the address now.
    now = now.plusSeconds(90)
    answers = mapOf(home to "another-box", away to "srv")
    server.prepareRenditions(ref)
    assertEquals("home, then away", 3, probes)
    assertEquals("asked with no token first, so the token goes away", away, asked.last())
  }

  // The paired URL of the home network, and nothing else: the same private address elsewhere.
  @Test
  fun aBooksRunProvesAnAgingPairedURLAgainToo() = runTest {
    var now = Instant.EPOCH
    var answer: String? = "srv"
    val asked = ArrayList<String>()
    val server = ProvenBookServer(only, paired, probe = { answer?.let { id -> ServerAnswer(it, id) } }, clock = { now }) { AskedAt(it, asked) }
    server.renditionStatus(BookRef(1, "A/B"))
    now = now.plusSeconds(90)
    server.renditionStatus(BookRef(1, "A/B"))
    now = now.plusSeconds(90)
    answer = "other"
    try {
      server.renditionStatus(BookRef(1, "A/B"))
      fail("no error")
    } catch (_: IOException) {}
    assertEquals(listOf(paired, paired), asked)
  }

  // A 401 another server gave (swallowed for the place, which a run can do without) ends the proof.
  @Test
  fun aBooksRunAsksAgainOnceAnotherServerAnswered() = runTest {
    val asked = ArrayList<String>()
    var probes = 0
    val server = ProvenBookServer(only, paired, probe = { probes++; ServerAnswer(it, "other") }, clock = { Instant.EPOCH }) { AskedAt(it, asked) }
    server.renditionStatus(BookRef(1, "A/B"))
    assertEquals(0, probes)
    server.disproved()
    try {
      server.renditionStatus(BookRef(1, "A/B"))
      fail("no error")
    } catch (_: IOException) {}
    assertEquals(1, probes)
    assertEquals(listOf(paired), asked)
  }

  // Frozen during the run's own pick: that answer is as old as the ask too.
  @Test
  fun aBooksRunAgesItsFirstProofFromTheAsk() = runTest {
    var now = Instant.EPOCH.plusSeconds(60)
    var probes = 0
    val asked = ArrayList<String>()
    val server =
      ProvenBookServer(only, paired, probe = { probes++; ServerAnswer(it, "srv") }, clock = { now }, asked = Instant.EPOCH) { AskedAt(it, asked) }
    server.renditionStatus(BookRef(1, "A/B"))
    assertEquals(0, probes)
    now = now.plusSeconds(30)
    server.renditionStatus(BookRef(1, "A/B"))
    assertEquals(1, probes)
  }

  // Frozen while it was asked again: the answer is as old as the ask.
  @Test
  fun aBooksRunAgesItsProofFromTheAsk() = runTest {
    var now = Instant.EPOCH
    var probes = 0
    val asked = ArrayList<String>()
    val server =
      ProvenBookServer(only, paired, probe = { probes++; now = now.plusSeconds(60); ServerAnswer(it, "srv") }, clock = { now }) { AskedAt(it, asked) }
    now = now.plusSeconds(90)
    server.renditionStatus(BookRef(1, "A/B"))
    assertEquals(1, probes)
    now = now.plusSeconds(30)
    server.renditionStatus(BookRef(1, "A/B"))
    assertEquals(2, probes)
  }

  @Test
  fun aBooksRunSendsNothingWhileNoAddressAnswers() = runTest {
    val asked = ArrayList<String>()
    val ref = BookRef(1, "A/B")
    suspend fun refused(server: ProvenBookServer) {
      try {
        server.renditionStatus(ref)
        fail("no error")
      } catch (_: IOException) {}
    }
    // None answered the run's own pick.
    refused(ProvenBookServer(only, null, probe = { error("not asked") }) { AskedAt(it, asked) })
    // A sign-in proxy turned the ask away: the book says so.
    val proxy = ProvenBookServer(only, null, probe = { null }, whyNoAnswer = { APIError(401, fromProxy = true) }) { AskedAt(it, asked) }
    try {
      proxy.renditionStatus(ref)
      fail("no error")
    } catch (e: APIError) {
      assertTrue(e.fromProxy)
    }
    // Home left mid-run, and another server at away.
    var now = Instant.EPOCH
    val left = ProvenBookServer(account, home, probe = { ServerAnswer(it, "other") }, clock = { now }) { AskedAt(it, asked) }
    left.renditionStatus(ref)
    now = now.plusSeconds(90)
    refused(left)
    assertEquals(listOf(home), asked)
  }

  @Test
  fun rechecksEvery90sWhileInFront() {
    val scope = TestScope(StandardTestDispatcher())
    var probes = 0
    val router = AddressRouter(scope) {
      if (it == home) probes++
      ServerAnswer(it, "srv")
    }
    router.startRechecks { account }
    scope.advanceTimeBy(89_000)
    scope.runCurrent()
    assertEquals(0, probes)
    scope.advanceTimeBy(2_000)
    scope.runCurrent()
    assertEquals(1, probes)
    router.stopRechecks()
    scope.advanceTimeBy(200_000)
    scope.runCurrent()
    assertEquals(1, probes)
  }
}

class ContinueListeningTest {
  private val server = MockWebServer()
  private val dir: File = NioFiles.createTempDirectory("continue").toFile()

  @Before
  fun setUp() = server.start()

  @After
  fun tearDown() {
    server.shutdown()
    dir.deleteRecursively()
  }

  private fun files() = Files(dir, File(dir, "nb"))

  @Test
  fun freshProofClearsOnlyTheConnectionProblem() = runTest {
    val base = server.url("/").toString()
    val a = Account("srv", "Books", 1, "ann", serverUrl = base, signedInAt = Instant.EPOCH)
    val list = ContinueListening(files())
    val router = AddressRouter(this) { ApiClient.probeServer(it) }
    var rereads = 0
    router.onProof = { if (list.reachedServer()) rereads++ }
    list.refresh { throw IOException("offline") }
    // An answer read only after a freeze proves nothing now (before any disproof, which would turn
    // it away on its own).
    router.start(base, Instant.now().minusSeconds(90))
    assertEquals(0, rereads)
    server.enqueue(json("""{"server_id":"other"}"""))
    router.repick(a)
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    assertEquals(0, rereads)
    // A list never read is not said to hold nothing: the note stays, and the list is read again.
    server.enqueue(json("""{"server_id":"srv"}"""))
    router.repick(a)
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    assertEquals(1, rereads)
    server.enqueue(json("""{"progress":[${progressRow("A/One", "2026-11-02T00:00:00Z")}]}"""))
    server.enqueue(json("""{"rel_path":"A/One","title":"One","duration":100}"""))
    list.refresh { ApiClient(base, "t") }
    list.refresh { throw IOException("offline") }
    server.enqueue(json("""{"server_id":"srv"}"""))
    router.repick(a)
    assertEquals("", list.problem.value)
    assertEquals(2, rereads)
    list.refresh { throw APIError(401, fromProxy = true) }
    server.enqueue(json("""{"server_id":"srv"}"""))
    router.repick(a)
    assertEquals(UnauthorizedOrigin.REFUSED, list.problem.value)
    assertEquals(2, rereads)
    val probes = List(6) { server.takeRequest() }.filter { it.path!!.endsWith("/server") }
    assertEquals(4, probes.size)
    probes.forEach { assertNull(it.getHeader("Authorization")) }
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun homeRetriesProgressWithBackoffAndRenewsOnlyAnExpiredProof() = runTest {
    val base = server.url("/").toString()
    val a = Account("srv", "Books", 1, "ann", serverUrl = base, signedInAt = Instant.EPOCH)
    for (sameServer in listOf(true, false)) {
      val list = ContinueListening(files())
      val initialRequests = server.requestCount
      val started = testScheduler.currentTime
      fun elapsed() = testScheduler.currentTime - started
      val router = AddressRouter(this, clock = { Instant.EPOCH.plusMillis(elapsed()) }) { ApiClient.probeServer(it) }
      server.enqueue(json("""{"server_id":"srv"}"""))
      repeat(4) { server.enqueue(json("{}", 502)) }
      server.enqueue(json(if (sameServer) """{"server_id":"srv"}""" else """{"server_id":"other"}"""))
      if (sameServer) {
        server.enqueue(json("{}", 502))
        server.enqueue(json("""{"progress":[]}"""))
      }
      suspend fun read() {
        if (!list.loading.value && router.canRetryContinue(a)) {
          list.refresh(afterProof = true) {
            router.proven(a)?.let { at -> ApiClient(at, "home", holds = { router.holds(at) }) }
          }
        }
      }
      router.repick(a)
      read()
      assertEquals(ContinueListening.CANT_REACH, list.problem.value)
      assertFalse("a second proof must respect the backoff", list.reachedServer())
      val times = mutableListOf<Long>()
      ContinueOrder.retry(needed = { elapsed() < 250_000 && list.problem.value == ContinueListening.CANT_REACH }) {
        times += elapsed()
        read()
      }
      assertEquals(listOf(10_000L, 30_000L, 70_000L, 130_000L, 190_000L), times)
      assertEquals(if (sameServer) "" else ContinueListening.CANT_REACH, list.problem.value)
      val count = server.requestCount - initialRequests
      assertEquals(if (sameServer) 8 else 6, count)
      val requests = List(count) { server.takeRequest() }
      assertEquals(List(2) { "/api/v1/server" }, requests.filter { it.getHeader("Authorization") == null }.map { it.path })
      assertEquals(List(if (sameServer) 6 else 4) { "/api/v1/me/progress" },
        requests.filter { it.getHeader("Authorization") == "Bearer home" }.map { it.path })
      if (!sameServer) assertEquals("/api/v1/server", requests.last().path)
    }
  }

  private fun progressRow(path: String, updated: String) =
    """{"library_id":1,"path":"$path","position":30,"duration":100,"finished":false,"version":2,"updated_at":"$updated"}"""

  @Test
  fun readsEachItemOnceAndKeepsTheRows() = runTest {
    val files = files()
    val list = ContinueListening(files)
    val api = ApiClient(server.url("/").toString(), "t")
    server.enqueue(json("""{"progress":[${progressRow("A/One", "2026-11-02T00:00:00Z")},${progressRow("A/Two", "2026-11-01T00:00:00Z")}]}"""))
    server.enqueue(json("""{"rel_path":"A/One","title":"One","author":"Ann","duration":100}"""))
    server.enqueue(json("""{"rel_path":"A/Two","title":"Two","duration":100}"""))
    list.refresh { api }
    assertEquals(listOf("One", "Two"), list.rows.value.map { it.title })
    assertEquals(3, server.requestCount)
    assertEquals("", list.problem.value)
    assertFalse(list.loading.value)
    // Again: the items are kept, so only /me/progress is read.
    server.enqueue(json("""{"progress":[${progressRow("A/One", "2026-11-02T00:00:00Z")}]}"""))
    list.refresh { api }
    assertEquals(4, server.requestCount)
    assertEquals(listOf("One"), list.rows.value.map { it.title })
    assertEquals(listOf("One"), ContinueListening(files).rows.value.map { it.title })
    assertEquals(30.0, list.keptPlace(BookRef(1, "A/One"))!!.position, 0.0)
  }

  @Test
  fun aManualRefreshRetagsTheDownloadWithoutReplacingItsAudioDetails() = runTest {
    val files = files()
    val ref = BookRef(1, "A/One")
    val book = Book(relPath = ref.path, title = "Old", author = "Ann", duration = 123.0)
    val progress = ProgressRow(1, ref.path, 45.0, 123.0, false, version = 8, updatedAt = "2026-11-02T00:00:00Z")
    val original = ItemCache(book, ChaptersResponse(duration = 123.0), progress)
    files.saveItem(ref, original)
    val downloads = DownloadIndex(files.downloadsIndex)
    downloads.enqueue(ref, book.title, book.author, Instant.EPOCH)
    val list = ContinueListening(files) { readRef, fresh -> downloads.update(readRef) { it.withTitle(fresh) } }
    val api = ApiClient(server.url("/").toString(), "t")
    val rows = """{"progress":[${progressRow(ref.path, progress.updatedAt)}]}"""
    for (title in listOf("Old", "Retagged")) {
      server.enqueue(json(rows))
      server.enqueue(json("""{"rel_path":"A/One","title":"$title","duration":2}"""))
      list.refresh(refreshTitles = title == "Retagged") { api }
    }
    val copy = DownloadIndex(files.downloadsIndex).record(ref)!!
    assertEquals("Retagged", copy.title)
    assertNull(copy.author)
    assertEquals("Retagged", ContinueListening(files).rows.value.single().title)
    assertEquals(original.copy(book = book.copy(title = "Retagged", author = null)), files.loadItem(ref))
  }

  @Test
  fun aDamagedItemIsReplacedByTheFreshReadSoTheBookCanPlay() = runTest {
    val files = files()
    val ref = BookRef(1, "A/One")
    files.items.mkdirs()
    files.item(ref).writeText("{not an item")
    val list = ContinueListening(files)
    server.enqueue(json("""{"progress":[${progressRow(ref.path, "2026-11-02T00:00:00Z")}]}"""))
    server.enqueue(json("""{"rel_path":"A/One","title":"One","duration":100}"""))
    list.refresh { ApiClient(server.url("/").toString(), "t") }
    assertEquals("One", files.loadItem(ref)?.book?.title)
  }

  @Test
  fun anUnreadableContinueFileIsKeptWhileTheServerIsOfflineAndRestoredOnceItReads() = runTest {
    val files = files()
    val ref = BookRef(1, "A/One")
    files.continueRows.writeText("""[{"ref":{"library_id":1,"path":"A/One"},"title":"One","position":30,"duration":100,"updated_at":"then"}]""")
    val original = files.continueRows.readText()
    files.continueRows.setReadable(false)
    val list = try {
      org.junit.Assume.assumeFalse(files.continueRows.canRead())
      ContinueListening(files).also { it.refresh { ApiClient("http://127.0.0.1:1", "t") } }
    } finally {
      files.continueRows.setReadable(true)
    }
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    assertEquals(original, files.continueRows.readText())
    assertEquals(30.0, list.keptPlace(ref)!!.position, 0.0)
  }

  // fe#540: continue.json is only a cache of /me/progress. Unreadable, it never holds Refresh back:
  // the answer rebuilds it, as server.json is rebuilt.
  @Test
  fun anUnreadableContinueFileIsRebuiltByRefresh() = runTest {
    val files = files()
    files.continueRows.writeText("""[{"ref":{"library_id":1,"path":"A/Old"},"title":"Old","position":30,"duration":100,"updated_at":"then"}]""")
    files.continueRows.setReadable(false)
    val list = try {
      org.junit.Assume.assumeFalse(files.continueRows.canRead())
      server.enqueue(json("""{"progress":[${progressRow("A/One", "2026-11-02T00:00:00Z")}]}"""))
      server.enqueue(json("""{"rel_path":"A/One","title":"One","duration":100}"""))
      ContinueListening(files).also { it.refresh { ApiClient(server.url("/").toString(), "t") } }
    } finally {
      files.continueRows.setReadable(true)
    }
    assertEquals("", list.problem.value)
    assertEquals(listOf("One"), list.rows.value.map { it.title })
    // Never read back over the fresh rows.
    assertEquals(listOf("One"), ContinueListening(files).rows.value.map { it.title })
    assertNull(list.keptPlace(BookRef(1, "A/Old")))
  }

  @Test
  fun aFailureKeepsTheRowsAndSaysWhy() = runTest {
    val list = ContinueListening(files())
    val api = ApiClient(server.url("/").toString(), "t")
    server.enqueue(json("""{"progress":[${progressRow("A/One", "2026-11-02T00:00:00Z")}]}"""))
    server.enqueue(json("""{"rel_path":"A/One","title":"One","duration":100}"""))
    list.refresh { api }
    // fe#499, denied: a sign-in proxy's 401 (its page, or the server's shape unmarked on a server
    // that marks its 401s) is no sign-out.
    server.enqueue(json("<html>Sign in</html>", 401))
    list.refresh { api }
    assertEquals(1, list.rows.value.size)
    assertEquals(UnauthorizedOrigin.REFUSED, list.problem.value)
    val marking = ApiClient(server.url("/").toString(), "t", marksUnauthorized = true)
    server.enqueue(json("""{"error":"invalid or expired token"}""", 401))
    list.refresh { marking }
    assertEquals(UnauthorizedOrigin.REFUSED, list.problem.value)
    // Allowed: the server's own 401, by its mark or (the mark not known) its JSON error.
    server.enqueue(json("<html>rewritten</html>", 401).setHeader(UnauthorizedOrigin.HEADER, "unauthorized"))
    list.refresh { marking }
    assertEquals("Signed out. Set up the watch again from your phone.", list.problem.value)
    server.enqueue(json("""{"error":"invalid or expired token"}""", 401))
    list.refresh { api }
    assertEquals(1, list.rows.value.size)
    assertEquals("Signed out. Set up the watch again from your phone.", list.problem.value)
    list.refresh { ApiClient("http://127.0.0.1:1", "t") }
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    // fe#560: another server's 401 is no sign-out, nor is there one with no address answering.
    server.enqueue(json("""{"error":"invalid or expired token"}""", 401).setHeader(UnauthorizedOrigin.HEADER, "unauthorized"))
    server.enqueue(json("""{"server_id":"srv"}"""))
    val checked = ApiClient(server.url("/").toString(), "t", serverId = "srv")
    list.refresh { checked }
    assertEquals("Signed out. Set up the watch again from your phone.", list.problem.value)
    server.enqueue(json("""{"error":"invalid or expired token"}""", 401).setHeader(UnauthorizedOrigin.HEADER, "unauthorized"))
    server.enqueue(json("""{"server_id":"other"}"""))
    list.refresh { checked }
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    assertEquals(1, list.rows.value.size)
    server.enqueue(json("""{"progress":[${progressRow("A/One", "2026-11-02T00:00:00Z")}]}"""))
    list.refresh { checked }
    assertEquals("", list.problem.value)
    // A proxy that turns the tokenless ask away too (no token sent) still says so; another server's
    // 401 to it says nothing of the sign-in.
    suspend fun unproven() = list.refresh { throw ApiClient.whyNoAnswer(server.url("/").toString(), null) }
    val before = server.requestCount
    server.enqueue(MockResponse().setResponseCode(401).setBody("<html>Sign in</html>"))
    unproven()
    assertEquals(UnauthorizedOrigin.REFUSED, list.problem.value)
    server.enqueue(json("""{"error":"who are you"}""", 401))
    unproven()
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    server.enqueue(MockResponse().setResponseCode(401).setHeader(UnauthorizedOrigin.HEADER, "unauthorized"))
    unproven()
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    server.enqueue(json("""{"server_id":"other"}"""))
    unproven()
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    assertEquals(1, list.rows.value.size)
    val sent = List(server.requestCount) { server.takeRequest() }.drop(before)
    assertEquals(4, sent.size)
    for (r in sent) assertNull(r.getHeader("Authorization"))
    // Signed out meanwhile: no word.
    list.refresh { null }
    assertFalse(list.loading.value)
    assertEquals(ContinueListening.CANT_REACH, list.problem.value)
    list.clear()
    assertTrue(list.rows.value.isEmpty())
  }
}


class PhoneLinkTimeoutTest {
  @Test
  fun aStalledWatchReadOrWriteLeavesTheNextInboxOperationFreeToRun() = runTest {
    val lock = kotlinx.coroutines.sync.Mutex()
    val stalled = kotlinx.coroutines.CompletableDeferred<Unit>()
    val seen = mutableListOf<String>()
    val first = launch {
      lock.withLock {
        try {
          dataLayerAnswer(20) { stalled.await() }
          seen += "received"
        } catch (_: IOException) {
          seen += "timeout"
        }
      }
    }
    val next = launch { lock.withLock { seen += dataLayerAnswer { "next" } } }
    first.join()
    next.join()
    assertEquals(listOf("timeout", "next"), seen)
    assertFalse(stalled.isCompleted)
  }
}
