// Which address the watch talks to, a port of targets/watch/Core/AddressPicker.swift (itself the
// phone's `src/lib/server-address.ts` (`chooseAddress`, `pickAddress`, `mergeAddresses`),
// `src/lib/url-host.ts` (`urlEndpoint`) and `src/components/connect/connect-model.ts`
// (`pairingFallback`)). CROSS-REPO section 7: NEVER does a token (session or pairing) go to a home
// address before a tokenless `GET <home>/api/v1/server` answered this account's `server_id`. Stricter
// than the phone, no session token goes to any of the account's addresses before that, the only one
// it has included (fe#560). Self-signed (W4 decision 4): no
// certificate override; the server's plain-HTTP home address is the way in at home, under
// `pairingFallback`'s rule.
package app.audiosilo.wear.core

import java.io.IOException
import kotlinx.coroutines.CancellationException

/** An absolute URL's scheme, host and port (the port defaulting to the scheme's). */
data class URLEndpoint(val scheme: String, val host: String, val port: String) {
  companion object {
    fun parse(url: String): URLEndpoint? {
      val s = url.trim()
      val schemeEnd = s.indexOf("://")
      if (schemeEnd < 0) return null
      val scheme = s.substring(0, schemeEnd).lowercase()
      val first = scheme.firstOrNull() ?: return null
      if (!first.isLetter() || !scheme.all { it.isLetterOrDigit() || it in "+.-" }) return null
      var rest = s.substring(schemeEnd + 3)
      val stop = rest.indexOfFirst { it in "/?#" }
      if (stop >= 0) rest = rest.substring(0, stop)
      val at = rest.lastIndexOf('@')
      if (at >= 0) rest = rest.substring(at + 1)
      val host: String
      var port: String? = null
      if (rest.startsWith("[")) {
        val close = rest.indexOf(']')
        if (close < 0) return null
        host = rest.substring(1, close)
        val after = rest.substring(close + 1)
        if (after.startsWith(":")) port = after.substring(1)
      } else {
        val colon = rest.indexOf(':')
        if (colon >= 0) {
          host = rest.substring(0, colon)
          port = rest.substring(colon + 1)
        } else {
          host = rest
        }
      }
      if (host.isEmpty()) return null
      if (port != null && (port.isEmpty() || !port.all { it.isDigit() })) return null
      val defaultPort =
        when (scheme) {
          "https" -> "443"
          "http" -> "80"
          else -> ""
        }
      return URLEndpoint(scheme, host.lowercase(), port ?: defaultPort)
    }
  }
}

/** The base that served a tokenless server check and the `server_id` it named ("": none). */
data class ServerAnswer(val base: String, val id: String) {
  fun proven(serverId: String): String? = base.takeIf { id.isNotEmpty() && id == serverId }
  fun idAt(address: String): String? = id.takeIf { AddressPicker.sameURL(base, address) }
}

/** Asks an address who it is with NO token; its answer, else null. Never throws. */
typealias ServerProbe = suspend (String) -> ServerAnswer?

/** An exchange's answer and the configured candidate that led to it. */
data class Exchanged<T>(val answer: T, val candidate: String)

object AddressPicker {
  /**
   * The tokenless check before the pairing POST got no word (no answer, a [noWord] status, a page that
   * is not the server's, or a late answer): the token is unused.
   */
  class ProbeNoWord(cause: Exception) : IOException("no word from the pairing check", cause)

  /** The server or a sign-in proxy refused the tokenless check: the token was not sent. */
  class ProbeRefusal(val response: APIError) : Exception(response)

  /** Another server or user. [tokenSent] false: the tokenless check named another `server_id`. */
  class WrongServer(val tokenSent: Boolean = true) : Exception("another server answered")

  /** A tokenless check's status that says nothing about who is there: a 408, 429 or 5xx. */
  fun noWord(status: Int): Boolean = status >= 500 || status == 408 || status == 429

  /**
   * A pairing POST whose answer was lost after the token may have reached the server: a failure
   * [answerLost] tells from one that sent nothing (a timeout, a dropped connection), a gateway's 504,
   * or an answer that could not be read. Never the tokenless check's own ([ProbeNoWord],
   * [ProbeRefusal], the [WrongServer] it names).
   */
  fun postMaybeUsed(e: Throwable, answerLost: (Throwable) -> Boolean): Boolean =
    when (e) {
      is ProbeNoWord, is ProbeRefusal, is WrongServer, is CancellationException -> false
      is APIError -> e.status == 504
      is IOException -> answerLost(e)
      else -> true
    }

  /** Two URLs say the same, trailing slashes aside. */
  fun sameURL(a: String, b: String): Boolean = trimSlashes(a) == trimSlashes(b)

  fun trimSlashes(s: String): String = s.trim().trimEnd('/')

  /** The address when home is not an option: away, else the paired URL. */
  fun fallback(serverURL: String, addresses: ServerAddresses?): String = addresses?.away ?: serverURL

  /**
   * The address shown, and asked with no token (the server check), while none has answered: what a
   * home that did not answer leaves. Never where a token goes ([tokenBase]).
   */
  fun unproven(serverURL: String, addresses: ServerAddresses?): String =
    if (addresses?.home == null) serverURL else fallback(serverURL, addresses)

  /**
   * The addresses a token may go to, best first, each only once it has answered as this server
   * (fe#560): home, then away (else the paired URL); with no home address the paired URL, then the
   * away address that stands in for it when it is another one (fe#519). `home` false leaves the home
   * address out while another is known (an app in the background: the watch may have left).
   */
  fun candidates(serverURL: String, addresses: ServerAddresses?, home: Boolean = true): List<String> {
    val last = fallback(serverURL, addresses)
    val first = addresses?.home ?: serverURL
    if (sameURL(first, last)) return listOf(first)
    return if (!home && addresses?.home != null) listOf(last) else listOf(first, last)
  }

  /**
   * Whether a tokenless `GET /server` answer at one of the account's addresses is its own server's
   * (fe#552): the `server_id` it names is the account's. A paired URL now held by another server
   * answers with that server's capabilities (`unauthorized_mark` included), which are not kept, so
   * the address counts as not this server. As in the pick and the phone's `acceptsServerAnswer`, an
   * answer that names no `server_id` is not this server's: every server the watch supports sends it
   * (since 1.9.0).
   */
  fun isThisServer(info: ServerInfo, serverId: String): Boolean = serverId.isNotEmpty() && info.serverId == serverId

  /**
   * The address a token may go to given the pick (`current`, null while none has answered): the pick
   * while it is one of the account's own. Null otherwise: whatever is there may be a captive page or
   * another box, the only address the watch has included (fe#560), so the token waits for the pick
   * to prove one, at a launch as in a worker.
   */
  fun tokenBase(current: String?, serverURL: String, addresses: ServerAddresses?): String? =
    current?.takeIf { isOwn(it, serverURL, addresses) }

  /**
   * Pick now: the first of [candidates] that, asked with no token, answers as this server; the last
   * one, with nothing left to try after it, with `patient`'s longer wait (a slow link). Null when none
   * does (offline, a captive page, another server there now): no token goes anywhere. So a sign-in
   * made through away when the paired URL gave a captive page or a gateway error stays there until
   * the paired URL works again.
   */
  suspend fun pick(
    serverURL: String,
    addresses: ServerAddresses?,
    serverId: String,
    home: Boolean = true,
    patient: ServerProbe? = null,
    probe: ServerProbe,
  ): String? {
    val all = candidates(serverURL, addresses, home)
    return all.firstNotNullOfOrNull { (if (it == all.last()) patient ?: probe else probe)(it)?.proven(serverId) }
  }

  /**
   * Whether the foreground asks the pick again every `HOME_RECHECK` (walking in the door, or the
   * paired URL coming back, raises no event): while nothing has answered, with a home address, or
   * while the pick (`current`) is the away address standing in for the paired URL.
   */
  fun rechecks(current: String?, serverURL: String, addresses: ServerAddresses?): Boolean {
    if (addresses?.home != null) return true
    val url = tokenBase(current, serverURL, addresses) ?: return true
    return !sameURL(url, serverURL)
  }

  /**
   * What the watch keeps after the server told it `fresh`, given what it knew before (the phone's
   * `mergeAddresses`). Null `fresh` keeps `prior`. Otherwise `away` is the server's configuration
   * (absent = none) while `home` falls back to `prior`'s: a server with no home address configured
   * derives it from the request, so an answer read through the away address cannot know it. A home
   * that became the away address is dropped; empty counts as absent.
   */
  fun merge(prior: ServerAddresses?, fresh: ServerAddresses?): ServerAddresses? {
    if (fresh == null) return prior
    val away = fresh.away?.ifEmpty { null }
    var home = (fresh.home ?: prior?.home)?.ifEmpty { null }
    if (home != null && away != null && sameURL(home, away)) home = null
    if (home == null && away == null) return null
    return ServerAddresses(home, away)
  }

  /** Whether `url` is one of the account's own addresses (a pick that no longer is falls back). */
  fun isOwn(url: String, serverURL: String, addresses: ServerAddresses?): Boolean =
    sameURL(url, serverURL) || isHome(url, addresses) || addresses?.away?.let { sameURL(url, it) } == true

  /**
   * Whether the answer came from the address asked (`asked`, a request's URL), given the URL that
   * answered in the end. A redirect to another host or port is no proof of this address (fe#560): its
   * box only points at the server, and the token would go to that box first. (OkHttp drops the token
   * on such a redirect, so nothing signed in works there anyway.) The same host's https is its own answer
   * (the Apple Watch's system makes that change itself too). Shared cases in
   * watch-core/Tests/WatchCoreTests/Fixtures/redirected-answer.json.
   */
  fun answersItself(asked: String, answered: String): Boolean {
    val a = URLEndpoint.parse(asked) ?: return false
    val b = URLEndpoint.parse(answered) ?: return false
    return a == b || (a.host == b.host && a.scheme == "http" && a.port == "80" && b.scheme == "https" && b.port == "443")
  }

  /**
   * Whether a tokenless probe may follow a redirect hop: its own address, or https on the same host
   * (a reverse proxy on a custom port too). Never a downgrade or another host. Shared cases in
   * watch-core/Tests/WatchCoreTests/Fixtures/probe-redirect.json.
   */
  fun probeRedirect(from: String, to: String): Boolean {
    val a = URLEndpoint.parse(from) ?: return false
    val b = URLEndpoint.parse(to) ?: return false
    return a == b || (a.scheme == "http" && b.scheme == "https" && a.host == b.host)
  }

  /**
   * Whether a request may be redirected to `next` (fe#568). A GET may: both watches' HTTP stacks drop
   * the token on the way to another address. A POST carries a body, the pairing token or what was
   * listened to, so it goes only to its own address (`answersItself`), and only as itself: a 301, 302 or
   * 303 makes it a GET without its body, whose answer is none to it. Shared cases in
   * watch-core/Tests/WatchCoreTests/Fixtures/redirect-followed.json.
   */
  fun followsRedirect(method: String, asked: String, nextMethod: String, next: String): Boolean =
    method == "GET" || (method == nextMethod && answersItself(asked, next))

  /** Whether `url` is the account's home address. */
  fun isHome(url: String, addresses: ServerAddresses?): Boolean = addresses?.home?.let { sameURL(url, it) } == true

  /**
   * The home fallback after a connection failure. A POST of this token that lost its answer, now or
   * earlier ([tokenMaybeUsed]), blocks it. The home address must be plain http on the base's own
   * https host and port and, asked with no token, answers as exactly `serverId`. Else null.
   */
  suspend fun pairingFallback(
    base: String,
    home: String?,
    serverId: String?,
    tokenMaybeUsed: Boolean,
    probe: ServerProbe,
  ): String? {
    if (home == null || serverId.isNullOrEmpty() || tokenMaybeUsed) return null
    val b = URLEndpoint.parse(base) ?: return null
    val h = URLEndpoint.parse(home) ?: return null
    if (b.scheme != "https" || h.scheme != "http") return null
    if (h.host != b.host || h.port != b.port) return null
    return probe(home)?.proven(serverId)
  }

  /**
   * Whether a failed exchange may still get the server's own answer: none came at all (an
   * `IOException`), or a gateway in front of the server said 502, 503 or 504. The pairing token may
   * be unused, so another address, or the same one later, is tried with it.
   */
  fun noAnswer(e: Throwable): Boolean = e is IOException || (e is APIError && e.status in 502..504)

  /**
   * Whether a failed exchange left the pairing token unused: no answer ([noAnswer]), or a sign-in
   * proxy in front of the server turned it away (`APIError.fromProxy`, fe#499).
   */
  fun tokenUnused(e: Throwable): Boolean = noAnswer(e) || (e is APIError && e.fromProxy)

  /**
   * Exchange a pairing token (W4 decision 12: the pair message's `base_url`, then `away`, then the
   * home http address under `pairingFallback`'s rule). A server's own answer (`APIError`, not a
   * gateway's, [noAnswer], nor a proxy's) ends it. Anything else at the base goes on to away, but a
   * refusal of its tokenless check or another `server_id` there rules out home, on the base's own
   * host, and then away's no word leaves the pair waiting for it. At away, no answer, a proxy's
   * refusal or another `server_id` before the POST goes on; a lost answer after it ends it.
   * [tokenMaybeUsed]: an earlier POST of this token lost its answer, so it never goes to home.
   * [onPostMaybeUsed] is told each time a POST of the token loses its answer here ([postMaybeUsed]),
   * for the caller to remember it. `attempt` proves and exchanges at a base; `answerLost` tells an
   * `IOException` that may have lost the POST's answer from one that sent nothing. Returns the answer
   * and the configured candidate that led to it, or throws the base's own error, or away's when its
   * answer, lost answer or no word ends the exchange.
   */
  suspend fun <T> exchange(
    base: String,
    addresses: ServerAddresses?,
    serverId: String,
    attempt: suspend (String) -> T,
    answerLost: (Throwable) -> Boolean,
    probe: ServerProbe,
    tokenMaybeUsed: Boolean = false,
    onPostMaybeUsed: () -> Unit = {},
  ): Exchanged<T> {
    // The tokenless check throws only its own failures (`ApiClient.pairingBase`): any other followed the POST.
    var maybeUsed = tokenMaybeUsed
    suspend fun at(url: String): T =
      try {
        attempt(url)
      } catch (e: Exception) {
        if (postMaybeUsed(e, answerLost)) {
          maybeUsed = true
          onPostMaybeUsed()
        }
        throw e
      }
    val firstError: Exception
    try {
      return Exchanged(at(base), base)
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      if (e is WrongServer && e.tokenSent) throw e
      if (e is APIError && !tokenUnused(e)) throw e
      firstError = e
    }
    val checkFailed = firstError is ProbeRefusal || firstError is WrongServer
    val away = addresses?.away
    if (away != null && !sameURL(away, base) && !(checkFailed && isHome(away, addresses))) {
      try {
        return Exchanged(at(away), away)
      } catch (e: Exception) {
        val goesOn = tokenUnused(e) || (e is ProbeRefusal && e.response.fromProxy) || (e is WrongServer && !e.tokenSent)
        if (!goesOn || postMaybeUsed(e, answerLost)) throw e
        // The base is not the way in, and away may answer later: the pair waits for it.
        if (checkFailed && noAnswer(e)) throw e
      }
    }
    val home = addresses?.home
    if (!checkFailed && home != null) {
      val proven = pairingFallback(base, home, serverId, maybeUsed, probe)
      if (proven != null) {
        try {
          return Exchanged(at(proven), home)
        } catch (e: Exception) {
          if (!tokenUnused(e)) throw e
        }
      }
    }
    throw firstError
  }
}
