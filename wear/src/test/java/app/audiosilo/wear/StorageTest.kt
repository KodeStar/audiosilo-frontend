// The token store's rules (decision 11) with a plain AES key standing in for the Keystore one,
// the device id, and the file names.
package app.audiosilo.wear

import android.content.Intent
import app.audiosilo.wear.core.Account
import app.audiosilo.wear.core.AccountChange
import app.audiosilo.wear.core.AckStore
import app.audiosilo.wear.core.BookRef
import app.audiosilo.wear.core.DownloadIndex
import app.audiosilo.wear.core.FileSpanStore
import app.audiosilo.wear.core.JsonLoad
import app.audiosilo.wear.core.JsonFile
import app.audiosilo.wear.core.ListeningStart
import app.audiosilo.wear.core.LocalPlace
import app.audiosilo.wear.core.Outbox
import app.audiosilo.wear.core.PairMessage
import app.audiosilo.wear.core.PhoneMessage
import app.audiosilo.wear.core.PlaceStore
import app.audiosilo.wear.core.ServerAddresses
import app.audiosilo.wear.core.ServerAnswer
import app.audiosilo.wear.core.ServerProbe
import app.audiosilo.wear.core.ServerInfo
import app.audiosilo.wear.core.SpanEvent
import app.audiosilo.wear.core.SpanRecorder
import app.audiosilo.wear.core.WatchStateBook
import app.audiosilo.wear.core.sha256Hex
import app.audiosilo.wear.net.ApiClient
import app.audiosilo.wear.storage.DeviceIdentity
import app.audiosilo.wear.storage.Files
import app.audiosilo.wear.storage.KeystoreCipher
import app.audiosilo.wear.storage.PendingRevokes
import app.audiosilo.wear.storage.ReplacedSession
import app.audiosilo.wear.storage.SignInEnd
import app.audiosilo.wear.storage.StorageWait
import app.audiosilo.wear.storage.TokenCipher
import app.audiosilo.wear.storage.TokenStore
import java.io.File
import java.nio.file.Files as NioFiles
import java.time.Instant
import java.util.concurrent.TimeUnit
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import kotlin.concurrent.thread
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeFalse
import org.junit.Test

private class PlainCipher(val key: SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()) : TokenCipher {
  override fun seal(plain: ByteArray) = KeystoreCipher.sealWith(key, plain)

  override fun open(sealed: ByteArray) = KeystoreCipher.openWith(key, sealed)
}

/** A key that does not open its bytes while `refuses` (a Keystore that refuses this time). */
private class RefusingCipher(private val inner: TokenCipher = PlainCipher()) : TokenCipher {
  var refuses = false

  override fun seal(plain: ByteArray) = inner.seal(plain)

  override fun open(sealed: ByteArray): ByteArray {
    if (refuses) throw java.security.ProviderException("the Keystore refuses")
    return inner.open(sealed)
  }
}

@OptIn(ExperimentalCoroutinesApi::class)
class TokenStoreTest {
  private val dir: File = NioFiles.createTempDirectory("tokens").toFile()

  @After
  fun tearDown() {
    dir.deleteRecursively()
  }

  @Test
  fun keepsReadsAndDeletes() {
    val file = File(dir, "nb/session.bin")
    val store = TokenStore(file, PlainCipher())
    assertNull(store.token())
    assertTrue(store.setToken("as_tok_1"))
    assertEquals("as_tok_1", store.token())
    assertFalse("never the token in the clear", String(file.readBytes(), Charsets.ISO_8859_1).contains("as_tok_1"))
    assertTrue(store.setToken("as_tok_2"))
    assertEquals("as_tok_2", store.token())
    assertTrue(store.setToken(null))
    assertNull(store.token())
    assertFalse(file.exists())
    assertTrue("deleting nothing is fine", store.setToken(null))
  }

  @Test
  fun aNewTokenIsInstalledOnlyOnceTheOwnerCanBeKeptOnDisk() {
    val account = Account("server", "Home", 1, "reader", "https://home.invalid", signedInAt = Instant.EPOCH)
    val accountFile = JsonFile(File(dir, "account.json"), Account.serializer())
    val store = TokenStore(File(dir, "session.bin"), PlainCipher())
    val blocked = File(dir, ".account.json.tmp").apply { mkdir() }
    assertFalse(store.startSession(account, accountFile, "new token"))
    assertNull(store.token())
    blocked.delete()
    assertTrue(store.startSession(account, accountFile, "new token"))
    assertEquals(account, accountFile.read())
    assertEquals("new token", store.token())
  }

  // fe#459: an address refresh keeps the account off the main thread, so a sign-out or another
  // sign-in can come first. The account file is theirs then.
  @Test
  fun aChangedAccountIsKeptOnlyOverItsOwnSignIn() {
    val account = Account("server", "Home", 1, "reader", "https://home.invalid", signedInAt = Instant.EPOCH)
    val accountFile = JsonFile(File(dir, "account.json"), Account.serializer())
    val session = File(dir, "session.bin")
    val store = TokenStore(session, PlainCipher())
    assertTrue(store.startSession(account, accountFile, "token"))
    val moved = account.copy(serverUrl = "https://moved.invalid")
    assertTrue(store.keepAccount(moved, accountFile))
    assertEquals(moved, accountFile.read())
    val again = account.copy(signedInAt = Instant.EPOCH.plusSeconds(1))
    assertTrue(store.startSession(again, accountFile, "new token"))
    assertFalse("signed in again since", store.keepAccount(moved, accountFile))
    assertEquals(again, accountFile.read())
    assertTrue(store.beginSignOut())
    assertFalse("a sign-out under way", store.keepAccount(again.copy(serverName = "New"), accountFile))
    assertTrue(accountFile.write(null) && store.setToken(null))
    assertFalse("signed out", store.keepAccount(again, accountFile))
    assertNull(accountFile.read())
  }

  // A session file that can't be emptied leaves the account file the only word on who is signed in:
  // its removal waits for an address refresh between its look at that file and its write.
  @Test
  fun theAccountIsRemovedOnlyOnceNothingKeepsIt() {
    val account = Account("server", "Home", 1, "reader", "https://home.invalid", signedInAt = Instant.EPOCH)
    val accountFile = JsonFile(File(dir, "account.json"), Account.serializer())
    val store = TokenStore(File(dir, "session.bin"), PlainCipher())
    assertTrue(store.startSession(account, accountFile, "token"))
    var removed = false
    val remover = store.holding {
      thread { removed = store.dropAccount(accountFile) }.also {
        it.join(200)
        assertEquals(account, accountFile.read())
      }
    }
    remover.join(5_000)
    assertTrue(removed)
    assertFalse(store.keepAccount(account, accountFile))
    assertNull(accountFile.read())
  }

  // The main thread asks for the token at every play and send, also while an address refresh keeps
  // the account (a synced write under the store's lock).
  @Test
  fun anOpenedTokenIsAnsweredWhileTheStoreIsHeld() {
    val store = TokenStore(File(dir, "session.bin"), PlainCipher())
    assertTrue(store.setToken("token"))
    var answered: String? = null
    store.holding {
      val asker = thread { answered = store.token() }
      asker.join(5_000)
      assertFalse("the token waited for the store", asker.isAlive)
    }
    assertEquals("token", answered)
  }

  @Test
  fun signingOutSurvivesARelaunchWhenTheAccountAndTokenCannotBeUnlinked() {
    fun undeletable(name: String) = object : File(dir, name) {
      override fun delete() = false
    }
    val metadata = undeletable("account.json").apply { writeText("previous account") }
    val session = undeletable("session.bin")
    val cipher = PlainCipher()
    val store = TokenStore(session, cipher)
    assertTrue(store.setToken("old token"))
    assertTrue(store.beginSignOut())
    assertFalse(metadata.delete())
    assertFalse(store.setToken(null))
    val relaunched = TokenStore(session, cipher)
    assertTrue("continue removing the old listening, even though the old metadata survived", relaunched.signOutPending)
    assertNull(relaunched.token())
    assertFalse("a missing token can still be repaired by its owner", TokenStore(File(dir, "missing"), cipher).signOutPending)
  }

  // fe#459: the sync fails after the file was emptied. The token is gone, so the sign-out stands:
  // reported as failed, the watch would say it is still signed in, with nothing to sign in by.
  @Test
  fun anEmptiedSessionIsSignedOutEvenWhenItsSyncFails() {
    val session = File(dir, "session.bin")
    val cipher = PlainCipher()
    assertTrue(TokenStore(session, cipher).setToken("old token"))
    val store = TokenStore(session, cipher) { throw java.io.SyncFailedException("sync failed") }
    assertTrue(store.beginSignOut())
    assertNull(store.token())
    assertTrue(TokenStore(session, cipher).signOutPending)
    // One that can't even be opened for writing keeps its token, and says so.
    val held = File(dir, "held.bin")
    val kept = TokenStore(held, cipher)
    assertTrue(kept.setToken("token"))
    held.setWritable(false)
    assumeFalse(held.canWrite())
    assertFalse(kept.beginSignOut())
    assertEquals("token", kept.token())
  }

  // fe#459: a signed-out launch writes nothing unless a sign-out was cut short.
  @Test
  fun onlyListeningLeftBehindIsForgottenAtASignedOutLaunch() {
    val files = Files(File(dir, "files").apply { mkdirs() }, File(dir, "nb").apply { mkdirs() })
    fun outbox() = Outbox(files.root, AckStore(null), "watch", sentPlacesFile = files.sentPlaces)
    fun left() = outbox().let { listeningLeft(listOf(files.acks, files.places) + files.spanFiles + it.files, it) }
    assertFalse(left())
    for (f in listOf(files.acks, files.places, files.openSpan, files.openSpanMove, files.syncState, files.sentPlaces,
                     File(files.root, "outbox.json"), File(files.root, "outbox-unread-1.json"))) {
      f.writeText("not json")
      assertTrue(f.name, left())
      files.root.listFiles()!!.forEach { it.delete() }
      f.delete()
      assertFalse(f.name, left())
    }
  }

  @Test
  fun anUnreadSessionWaitsInsteadOfPublishingSetupButAnUnreadServerCacheDoesNot() {
    val owner = JsonLoad.Value(Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH))
    val token = JsonLoad.Value("token")
    val oldServer = JsonLoad.Value(ServerInfo(version = "2.5"))
    assertEquals(AppModel.Phase.StorageUnavailable, restoredPhase(JsonLoad.Unreadable, owner, oldServer))
    // The server cache is checked again online, as when it is missing: it never traps the watch.
    assertEquals(AppModel.Phase.Ready, restoredPhase(token, owner, JsonLoad.Unreadable))
    assertEquals(AppModel.Phase.Ready, restoredPhase(token, owner, JsonLoad.Missing))
    assertEquals(AppModel.Phase.StorageUnavailable, restoredPhase(token, JsonLoad.Unreadable, oldServer))
    assertEquals(AppModel.Phase.TooOld("2.5"), restoredPhase(token, owner, oldServer))
    assertEquals(AppModel.Phase.Setup(AppModel.SetupStatus.Waiting), restoredPhase(JsonLoad.Missing, owner, oldServer))
  }

  // fe#552: an answer an earlier build kept from another server now at the paired URL neither puts
  // up the too-old screen nor decides whose a 401 is after the update; the account's own stays.
  @Test
  fun aKeptAnswerFromAnotherServerCountsAsMissing() {
    val owner = Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH)
    val token = JsonLoad.Value("token")
    val other = JsonLoad.Value(ServerInfo(serverId = "other", version = "2.5"))
    assertEquals(JsonLoad.Missing, keptServerOf(owner, other))
    assertEquals(AppModel.Phase.Ready, restoredPhase(token, JsonLoad.Value(owner), keptServerOf(owner, other)))
    val own = JsonLoad.Value(ServerInfo(serverId = "srv", version = "2.5"))
    assertEquals(own, keptServerOf(owner, own))
    assertEquals(own, keptServerOf(null, own))
  }

  @Test
  fun anUnsearchableSessionFolderDoesNotSignOutOrReplaceTheToken() {
    val folder = File(dir, "nb").apply { mkdir() }
    val file = File(folder, "session.bin")
    val cipher = PlainCipher()
    assertTrue(TokenStore(file, cipher).setToken("original"))
    val store = TokenStore(file, cipher)
    folder.setExecutable(false)
    try {
      assumeFalse(folder.canExecute())
      assertEquals(JsonLoad.Unreadable, store.load())
      assertFalse(store.signOutPending)
      assertFalse(store.setToken(null))
      assertFalse(store.setToken("replacement"))
      assertFalse(store.beginSignOut())
    } finally {
      folder.setExecutable(true)
    }
    assertEquals(JsonLoad.Value("original"), store.load())
  }

  @Test
  fun offlineRevokesSurviveRelaunchAndOnlySendTheFormerTokenToItsOwnServer() = runTest {
    val cipher = PlainCipher()
    val folder = File(dir, "pending")
    val store = PendingRevokes(folder, cipher)
    val server = MockWebServer()
    server.start()
    try {
      val url = server.url("/").toString()
      val account = Account("srv", "Home", 1, "reader", url, signedInAt = Instant.EPOCH)
      assertTrue(store.remember(account, "old token"))
      assertTrue(store.remember(account, "active token"))
      assertFalse(folder.listFiles()!!.any { it.readBytes().decodeToString().contains("token") })
      val again = PendingRevokes(folder, cipher)
      again.retry({ JsonLoad.Unreadable }, probe = { throw AssertionError("session still unread") }) { _, _ -> throw AssertionError("session still unread") }
      again.retry({ JsonLoad.Value("active token") }, probe = { null }) { _, _ -> org.junit.Assert.fail("no server answered") }
      assertTrue(again.contains("old token"))
      server.enqueue(MockResponse().setBody("""{"server_id":"another"}"""))
      again.retry({ JsonLoad.Value("active token") })
      assertNull(checkNotNull(server.takeRequest(2, TimeUnit.SECONDS)).getHeader("Authorization"))
      assertTrue(again.contains("old token"))
      server.enqueue(MockResponse().setBody("""{"server_id":"srv"}"""))
      server.enqueue(MockResponse().setResponseCode(204))
      again.retry({ JsonLoad.Value("active token") })
      assertNull(checkNotNull(server.takeRequest(2, TimeUnit.SECONDS)).getHeader("Authorization"))
      val logout = checkNotNull(server.takeRequest(2, TimeUnit.SECONDS))
      assertEquals("POST", logout.method)
      assertEquals("/api/v1/auth/logout", logout.path)
      assertEquals("Bearer old token", logout.getHeader("Authorization"))
      assertFalse(again.contains("old token"))
      assertTrue(again.contains("active token"))
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun anUnansweredLogoutWaitsUntilTheServerConfirmsTheTokenIsGone() = runTest {
    val store = PendingRevokes(File(dir, "pending"), PlainCipher())
    val account = Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH)
    assertTrue(store.remember(account, "old"))
    store.retry({ JsonLoad.Missing }, { ServerAnswer(it, "srv") }) { _, _ -> throw java.io.IOException("offline") }
    assertTrue(store.contains("old"))
    store.retry({ JsonLoad.Missing }, { ServerAnswer(it, "srv") }) { _, _ -> throw app.audiosilo.wear.core.APIError(401) }
    assertTrue(store.contains("old"))
    store.retry({ JsonLoad.Missing }, { ServerAnswer(it, "srv") }) { _, _ ->
      throw app.audiosilo.wear.core.APIError(401, message = "invalid or expired token")
    }
    assertFalse(store.contains("old"))
  }

  @Test
  fun aRequestNoKeyOpensIsDroppedUnlessItStillMarksTheSessionOnDisk() = runTest {
    val folder = File(dir, "pending")
    val account = Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH)
    val before = PendingRevokes(folder, PlainCipher())
    assertTrue(before.remember(account, "gone"))
    assertTrue(before.remember(account, "current"))
    // The Keystore key went (a new one is made): the sealed requests no longer open.
    val rekeyed = PendingRevokes(folder, PlainCipher())
    rekeyed.silentPass(JsonLoad.Value("current"))
    assertFalse(rekeyed.contains("gone"))
    assertTrue("the session still on disk keeps its departure marker", rekeyed.contains("current"))
  }

  @Test
  fun aRequestOlderThanThirtyDaysIsDroppedUntried() = runTest {
    val folder = File(dir, "pending")
    val now = System.currentTimeMillis()
    val store = PendingRevokes(folder, PlainCipher()) { now }
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://recent.invalid", signedInAt = Instant.EPOCH), "recent"))
    val old = File(folder, "${sha256Hex("old")}.bin")
    val probed = mutableListOf<String>()
    // A day short of the cap: still tried.
    assertTrue(old.setLastModified(now - PendingRevokes.MAX_AGE_MS + 86_400_000))
    store.retry({ JsonLoad.Missing }, { probed += it; null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals(listOf("https://old.invalid", "https://recent.invalid"), probed.sorted())
    assertTrue(store.contains("old"))
    // Past it: removed, with no probe of its addresses and no logout.
    probed.clear()
    assertTrue(old.setLastModified(now - PendingRevokes.MAX_AGE_MS - 1_000))
    store.retry({ JsonLoad.Missing }, { probed += it; null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals(listOf("https://recent.invalid"), probed)
    assertFalse(store.contains("old"))
    assertTrue(store.contains("recent"))
  }

  // fe#540: written while the wall clock was a year behind, set right since. Within the boot that
  // wrote it the request ages by the monotonic clock, and a later boot counts from the write time
  // moved to where the corrected clock puts it.
  @Test
  fun aRequestWrittenWhileTheClockWasBehindIsNotDroppedOnceItIsSetRight() = runTest {
    val folder = File(dir, "pending")
    val hour = 3_600_000L
    var now = System.currentTimeMillis()
    var sinceBoot = 1_000L
    var boot = "7"
    val store = PendingRevokes(folder, PlainCipher(), sinceBootMs = { sinceBoot }, boot = { boot }) { now }
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
    val old = File(folder, "${sha256Hex("old")}.bin")
    assertTrue(old.setLastModified(now - 365L * 24 * hour))
    now += hour
    sinceBoot += hour
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertTrue("an hour old, not a year", store.contains("old"))
    assertEquals((now - hour).toDouble(), old.lastModified().toDouble(), 2_000.0)
    boot = "8"
    sinceBoot = 60_000L
    now += hour
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertTrue("the next boot counts from the corrected write time", store.contains("old"))
  }

  // The other way round: written with the clock right, set forty days back later in that boot. The
  // write time stays where it was (moved on only, never back), so the next boot, its clock right
  // again, does not take the request for forty days old and drop it untried.
  @Test
  fun aClockSetBackInTheWritingBootNeverDropsTheRequestEarlyInALaterBoot() = runTest {
    val folder = File(dir, "pending")
    val hour = 3_600_000L
    val written = System.currentTimeMillis()
    var now = written
    var sinceBoot = 1_000L
    var boot = "7"
    val store = PendingRevokes(folder, PlainCipher(), sinceBootMs = { sinceBoot }, boot = { boot }) { now }
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
    val old = File(folder, "${sha256Hex("old")}.bin")
    val stamped = old.lastModified()
    now = written - 40L * 24 * hour + hour
    sinceBoot += hour
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals("never moved back", stamped, old.lastModified())
    boot = "8"
    sinceBoot = 60_000L
    now = written + 2 * hour
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertTrue("two hours old, not forty days", store.contains("old"))
  }

  // fe#540: carried into a boot whose clock is still behind (the time not given yet). The count
  // starts again from that pass on this boot's monotonic clock, so the clock set right an hour
  // later never ages it by the gap and drops it untried.
  @Test
  fun aRequestCarriedIntoABootWhoseClockIsBehindIsNotDroppedOnceItIsSetRight() = runTest {
    val folder = File(dir, "pending")
    val day = 86_400_000L
    val written = System.currentTimeMillis()
    var now = written
    var sinceBoot = 1_000L
    var boot = "7"
    val store = PendingRevokes(folder, PlainCipher(), sinceBootMs = { sinceBoot }, boot = { boot }) { now }
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
    boot = "8"
    sinceBoot = 5_000L
    now = written - 365 * day
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertTrue(store.contains("old"))
    sinceBoot += 3_600_000L
    now = written + 2 * day
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertTrue("an hour into this boot, not a year", store.contains("old"))
  }

  // fe#555: the receiver is declared in the manifest for the system's clock broadcast, so a clock
  // set right after the writing boot's last pass moves the write time on (the test below), with
  // the app closed too (the module's directory is the unit tests' working directory). Off there:
  // on only while a request waits (the test after it).
  @Test
  fun theClockChangeReceiverIsDeclaredForTheTimeSetBroadcast() {
    val manifest = File("src/main/AndroidManifest.xml").readText()
    val receiver = Regex("<receiver\\b[^>]*ClockChangeReceiver[\\s\\S]*?</receiver>").find(manifest)?.value
    assertNotNull("ClockChangeReceiver is declared", receiver)
    assertTrue(receiver!!.contains("android:name=\"${Intent.ACTION_TIME_CHANGED}\""))
    assertTrue("no other app's broadcast reaches it", receiver.contains("android:exported=\"false\""))
    assertTrue("a watch with no request waiting is not woken", receiver.contains("android:enabled=\"false\""))
  }

  // The receiver is on from before a request is sealed until a pass leaves none.
  @Test
  fun theClockChangeReceiverIsOnOnlyWhileARequestWaits() = runTest {
    val told = mutableListOf<Boolean>()
    val store = PendingRevokes(File(dir, "pending"), PlainCipher(), waiting = { told += it })
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH), "old"))
    assertEquals(listOf(true), told)
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals("still waiting", true, told.last())
    store.retry({ JsonLoad.Missing }, { ServerAnswer(it, "srv") }) { _, _ -> }
    assertFalse(store.contains("old"))
    assertEquals("none waits", false, told.last())
  }

  // A pass asked for while another waits to start is that pass (a cold start's launch, network and
  // clock-set asks come together): the addresses are probed once more, not twice.
  @Test
  fun aPassAskedForWhileOneWaitsIsThatPass() = runTest {
    val store = PendingRevokes(File(dir, "pending"), PlainCipher())
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH), "old"))
    val inFlight = CompletableDeferred<Unit>()
    var probes = 0
    val passes =
      List(3) {
        launch {
          store.retry({ JsonLoad.Missing }, { probes++; inFlight.await(); null }) { _, _ -> throw AssertionError("no server answers") }
        }
      }
    runCurrent()
    assertEquals("the first pass is in flight", 1, probes)
    inFlight.complete(Unit)
    passes.joinAll()
    assertEquals("one more pass, not two", 2, probes)
    assertTrue(store.contains("old"))
    store.retry({ JsonLoad.Missing }, { probes++; null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals("a later ask is a pass of its own", 3, probes)
  }

  // fe#568: a sign-out whose logout failed waited for the app to come forward again. In front it is tried
  // again: one address a try, in turn, backing off.
  @Test
  fun inFrontAWaitingSignOutIsTriedAgain() = runTest {
    val told = mutableListOf<Boolean>()
    val store = PendingRevokes(File(dir, "front"), PlainCipher(), sinceBootMs = { testScheduler.currentTime }, waiting = { told += it })
    val account =
      Account("srv", "Home", 1, "reader", "https://paired.invalid", ServerAddresses("http://home.invalid", "https://away.invalid/"), Instant.EPOCH)
    assertTrue(store.remember(account, "old"))
    assertTrue(store.remember(account, "older"))
    var up: String? = null
    val probed = mutableListOf<Pair<Long, String>>()
    val ended = mutableListOf<Pair<String, String>>()
    val tries =
      launch {
        store.retryInFront({ JsonLoad.Missing }, { true }, { probed += testScheduler.currentTime to it; if (it == up) ServerAnswer(it, "srv") else null }) { base, token ->
          ended += base to token
        }
      }
    advanceTimeBy(106_000)
    assertEquals(
      listOf(15_000L to "http://home.invalid", 45_000L to "https://away.invalid/", 105_000L to "https://paired.invalid"),
      probed,
    )
    assertTrue(ended.isEmpty() && store.contains("old"))
    // The server is back, at the away address: its turn comes, and one answer does for both.
    up = "https://away.invalid/"
    advanceUntilIdle()
    assertEquals(listOf(225_000L to "http://home.invalid", 465_000L to "https://away.invalid/"), probed.drop(3))
    assertEquals(setOf(up to "old", up to "older"), ended.toSet())
    assertTrue("none waits: no more tries", tries.isCompleted)
    assertEquals(465_000L, testScheduler.currentTime)
    assertEquals(false, told.last())
  }

  // Denied: with nothing waiting, no network or another server there, nothing is sent, and it ends.
  @Test
  fun inFrontTheTriesEndAndSendNothingToAnotherServer() = runTest {
    val store = PendingRevokes(File(dir, "front"), PlainCipher(), sinceBootMs = { testScheduler.currentTime })
    suspend fun tries(online: Boolean, session: JsonLoad<String> = JsonLoad.Missing): Int {
      var probes = 0
      store.retryInFront({ session }, { online }, { probes++; ServerAnswer(it, "other") }) { _, _ -> throw AssertionError("another server") }
      return probes
    }
    assertEquals("nothing waits", 0, tries(online = true))
    assertEquals(0L, testScheduler.currentTime)
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH), "old"))
    assertEquals("no network: the radio stays off", 0, tries(online = false))
    assertEquals(6, tries(online = true))
    assertEquals("the session on disk says nothing", 0, tries(online = true, session = JsonLoad.Unreadable))
    assertTrue(store.contains("old"))
    File(File(dir, "front"), "${sha256Hex("old")}.bin").writeBytes(ByteArray(0))
    val now = testScheduler.currentTime
    assertEquals("an emptied mark waits for nothing", 0, tries(online = true))
    assertEquals(now, testScheduler.currentTime)
  }

  // The answer proves its address for 90 s (fe#560): a logout that took longer leaves the rest to the next try.
  @Test
  fun inFrontAnOldAnswerIsNoProofForTheNextSignOut() = runTest {
    var since = 0L
    val store = PendingRevokes(File(dir, "front"), PlainCipher(), sinceBootMs = { since })
    val account = Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH)
    assertTrue(store.remember(account, "a"))
    assertTrue(store.remember(account, "b"))
    var probes = 0
    val sentAfter = mutableListOf<Int>()
    store.retryInFront({ JsonLoad.Missing }, { true }, { probes++; ServerAnswer(it, "srv") }) { _, _ ->
      sentAfter += probes
      since += 90_000
    }
    assertEquals("asked again first", listOf(1, 2), sentAfter)
    assertFalse(store.contains("a") || store.contains("b"))
  }

  // fe#555: what the receiver holds the broadcast for. The clock set right after the writing boot's
  // last pass moves the write time on at once, with no probe or logout (no pass runs here), so the
  // next boot counts from the corrected write time.
  @Test
  fun aClockSetMovesTheWriteTimeOnWithoutAPass() = runTest {
    val folder = File(dir, "pending")
    val hour = 3_600_000L
    var now = System.currentTimeMillis()
    var sinceBoot = 1_000L
    var boot = "7"
    val store = PendingRevokes(folder, PlainCipher(), sinceBootMs = { sinceBoot }, boot = { boot }) { now }
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
    val old = File(folder, "${sha256Hex("old")}.bin")
    assertTrue(old.setLastModified(now - 365L * 24 * hour))
    now += hour
    sinceBoot += hour
    store.reanchor()
    assertEquals((now - hour).toDouble(), old.lastModified().toDouble(), 2_000.0)
    boot = "8"
    sinceBoot = 60_000L
    now += hour
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertTrue("the next boot counts from the corrected write time", store.contains("old"))
  }

  // A request that does not open this time (a Keystore that refuses, a read that fails) is tried
  // again later, and still ages meanwhile: never kept for good.
  @Test
  fun aRequestThatDoesNotOpenStillAgesOut() = runTest {
    val folder = File(dir, "pending")
    val now = System.currentTimeMillis()
    val cipher = RefusingCipher()
    val store = PendingRevokes(folder, cipher) { now }
    val account = Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH)
    assertTrue(store.remember(account, "old"))
    assertTrue(store.remember(account, "recent"))
    assertTrue(File(folder, "${sha256Hex("old")}.bin").setLastModified(now - PendingRevokes.MAX_AGE_MS - 1_000))
    cipher.refuses = true
    store.silentPass(JsonLoad.Missing)
    assertFalse("past thirty days, opened or not", store.contains("old"))
    assertTrue("tried again on the next pass", store.contains("recent"))
  }

  @Test
  fun withinItsBootARequestAgesByTheMonotonicClock() = runTest {
    val folder = File(dir, "pending")
    val now = System.currentTimeMillis()
    var sinceBoot = 5_000L
    val store = PendingRevokes(folder, PlainCipher(), sinceBootMs = { sinceBoot }, boot = { "3" }) { now }
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
    // The wall clock says a moment ago (it was set back since); thirty days have passed since the boot's write.
    sinceBoot += PendingRevokes.MAX_AGE_MS + 1_000
    store.silentPass(JsonLoad.Missing)
    assertFalse(store.contains("old"))
  }

  @Test
  fun aWriteTimeAheadOfTheClockStartsTheCountAgain() = runTest {
    val folder = File(dir, "pending")
    val now = System.currentTimeMillis()
    val store = PendingRevokes(folder, PlainCipher()) { now }
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
    val old = File(folder, "${sha256Hex("old")}.bin")
    // Written under a clock a year ahead, since set back.
    assertTrue(old.setLastModified(now + 365L * 86_400_000))
    store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertTrue(store.contains("old"))
    assertTrue(old.lastModified() <= now)
  }

  /** A pass that finds `session` on disk and must neither probe nor log out. */
  private suspend fun PendingRevokes.silentPass(session: JsonLoad<String>) =
    retry({ session }, { throw AssertionError("no probe") }) { _, _ -> throw AssertionError("no logout") }

  /** A session exchanged but not kept, as `AppModel.signIn` ends one. */
  private suspend fun PendingRevokes.unkept(account: Account, token: String, base: String?, logout: suspend (String, String) -> Unit): Boolean {
    takeExchanged(account, token, base) { SignInEnd.NOT_KEPT }
    return endUnkept(account.serverId, token, base, { ServerAnswer(it, account.serverId) }, logout)
  }

  private fun MockWebServer.assertTokenlessProbe() {
    val probe = checkNotNull(takeRequest(2, TimeUnit.SECONDS))
    assertEquals("GET", probe.method)
    assertEquals("/api/v1/server", probe.path)
    assertNull(probe.getHeader("Authorization"))
  }

  private fun MockWebServer.assertLogout(token: String) {
    val logout = checkNotNull(takeRequest(2, TimeUnit.SECONDS))
    assertEquals("POST", logout.method)
    assertEquals("/api/v1/auth/logout", logout.path)
    assertEquals("Bearer $token", logout.getHeader("Authorization"))
  }

  /** What an address answers the tokenless probe with when it is not the server "srv". */
  private fun notThisServersAnswers() =
    listOf(
      "different server" to MockResponse().setBody("""{"server_id":"SRV"}"""),
      "no answer" to MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE),
      "captive page" to MockResponse().setBody("<html>Sign in</html>"),
      "missing id" to MockResponse().setBody("{}"),
    )

  /** Cut short only where nothing comes: a cold first call must not time out in an answer's place. */
  private fun probeFor(case: String): ServerProbe =
    { ApiClient.probeServer(it, timeout = if (case == "no answer") 0.3 else ApiClient.PROBE_TIMEOUT) }

  @Test
  fun unrecordedSignOutProbesThePickPatientlyAndAttemptsOnlyOneLogout() = runTest {
    val blocked = File(dir, "blocked").apply { writeText("") }
    val store = PendingRevokes(File(blocked, "pending"), PlainCipher())
    MockWebServer().use { home ->
      MockWebServer().use { away ->
        val picked = away.url("/").toString()
        val account = Account("srv", "Home", 1, "reader", picked, ServerAddresses(home.url("/").toString(), picked), Instant.EPOCH)
        assertFalse(store.remember(account, "old"))
        // Even a slow pick gets its chance before home. A failed logout uses up the one try.
        away.enqueue(MockResponse().setHeadersDelay(2800, TimeUnit.MILLISECONDS).setBody("""{"server_id":"srv"}"""))
        away.enqueue(MockResponse().setResponseCode(500))
        store.endUnrecorded(account, "old", picked)
        away.assertTokenlessProbe()
        away.assertLogout("old")
        assertEquals(2, away.requestCount)
        assertEquals(0, home.requestCount)
      }
    }
  }

  @Test
  fun unrecordedSignOutSendsNoTokenWithoutAnExactServerId() = runTest {
    val store = PendingRevokes(File(dir, "pending"), PlainCipher())
    MockWebServer().use { server ->
      val base = server.url("/").toString()
      val account = Account("srv", "Home", 1, "reader", base, signedInAt = Instant.EPOCH)
      for ((case, answer) in notThisServersAnswers()) {
        val before = server.requestCount
        server.enqueue(answer)
        // In use or not, and a trailing slash apart: the one address, asked once.
        store.endUnrecorded(account, "old", base.trimEnd('/').takeUnless { case == "missing id" }, probeFor(case))
        server.assertTokenlessProbe()
        assertEquals(case, before + 1, server.requestCount)
      }

      val before = server.requestCount
      server.enqueue(MockResponse().setBody("""{"server_id":""}"""))
      store.endUnrecorded(account.copy(serverId = ""), "old", inUse = null)
      assertEquals(before, server.requestCount)
    }
  }

  @Test
  fun unrecordedSignOutLogsOutAtAnotherAddressWhenThePickHasChangedServers() = runTest {
    val store = PendingRevokes(File(dir, "pending"), PlainCipher())
    MockWebServer().use { away ->
      MockWebServer().use { home ->
        val picked = away.url("/").toString()
        val other = home.url("/").toString()
        val account = Account("srv", "Home", 1, "reader", other, ServerAddresses(other, picked), Instant.EPOCH)
        away.enqueue(MockResponse().setBody("""{"server_id":"another"}"""))
        home.enqueue(MockResponse().setBody("""{"server_id":"srv"}"""))
        home.enqueue(MockResponse().setResponseCode(204))
        store.endUnrecorded(account, "old", picked)
        away.assertTokenlessProbe()
        assertEquals(1, away.requestCount)
        home.assertTokenlessProbe()
        home.assertLogout("old")
        assertEquals(2, home.requestCount)
      }
    }
  }

  @Test
  fun immediateLogoutEndsTheRecordedSessionAfterASlowTokenlessProbeMatches() = runTest {
    val store = PendingRevokes(File(dir, "pending"), PlainCipher())
    MockWebServer().use { server ->
      val base = server.url("/").toString()
      val account = Account("srv", "Home", 1, "reader", base, signedInAt = Instant.EPOCH)
      store.takeExchanged(account, "issued", base) { SignInEnd.NOT_KEPT }
      assertTrue(store.contains("issued"))
      // A slow link's: it outlasts `PROBE_TIMEOUT`, and there is no other address to try.
      server.enqueue(MockResponse().setHeadersDelay(2800, TimeUnit.MILLISECONDS).setBody("""{"server_id":"srv"}"""))
      server.enqueue(MockResponse().setResponseCode(204))

      assertFalse(store.endUnkept("srv", "issued", base))
      server.assertTokenlessProbe()
      server.assertLogout("issued")
      assertEquals(2, server.requestCount)
      assertFalse(store.contains("issued"))
    }
  }

  @Test
  fun immediateLogoutKeepsTheRecordAndSendsNoTokenWhenTheProbeFails() = runTest {
    val store = PendingRevokes(File(dir, "pending"), PlainCipher())
    MockWebServer().use { server ->
      val base = server.url("/").toString()
      val account = Account("srv", "Home", 1, "reader", base, signedInAt = Instant.EPOCH)
      for ((case, answer) in notThisServersAnswers()) {
        store.takeExchanged(account, case, base) { SignInEnd.NOT_KEPT }
        assertTrue(store.contains(case))
        val before = server.requestCount
        server.enqueue(answer)

        assertTrue(case, store.endUnkept("srv", case, base, probeFor(case)))
        server.assertTokenlessProbe()
        assertEquals(case, before + 1, server.requestCount)
        assertTrue(case, store.contains(case))
      }
    }
  }

  // A stray session's issuer (`AppModel.endStray`) may name no server: no pass could ever send its logout.
  @Test
  fun aRequestThatNamesNoServerIsDroppedUnsent() = runTest {
    val told = mutableListOf<Boolean>()
    val store = PendingRevokes(File(dir, "pending"), PlainCipher(), waiting = { told += it })
    val issuer = Account("", "", 1, "reader", "https://stray.invalid", signedInAt = Instant.EPOCH)
    assertTrue(store.remember(issuer, "stray"))
    // While its session is on disk it still marks the departure.
    store.silentPass(JsonLoad.Value("stray"))
    assertTrue(store.contains("stray"))
    store.silentPass(JsonLoad.Missing)
    assertFalse(store.contains("stray"))
    assertEquals("none waits", false, told.last())
  }

  // fe#540: a session exchanged but not kept was logged out once, unrecorded; a failure left it live.
  @Test
  fun aSessionExchangedButNotKeptIsRecordedUntilItsLogoutLands() = runTest {
    val store = PendingRevokes(File(dir, "pending"), PlainCipher())
    val account = Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH)
    assertTrue(store.unkept(account, "offline", "https://home.invalid") { _, _ -> throw java.io.IOException("offline") })
    assertTrue("left for the retries", store.contains("offline"))
    // The retries try the address that answered the exchange too, first.
    val probed = mutableListOf<String>()
    store.retry({ JsonLoad.Missing }, { probed += it; null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals(listOf("https://home.invalid", "https://away.invalid"), probed)
    // The account's own address spelled with a trailing slash is the same address: probed once.
    val slash = PendingRevokes(File(dir, "slash"), PlainCipher())
    assertTrue(slash.unkept(account, "slash", "https://away.invalid/") { _, _ -> throw java.io.IOException("offline") })
    probed.clear()
    slash.retry({ JsonLoad.Missing }, { probed += it; null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals(listOf("https://away.invalid/"), probed)
    val tried = mutableListOf<Pair<String, String>>()
    assertFalse(store.unkept(account, "ended", "https://home.invalid") { base, token -> tried += base to token })
    assertEquals(listOf("https://home.invalid" to "ended"), tried)
    assertFalse(store.contains("ended"))
    assertFalse(
      store.unkept(account, "gone", "https://home.invalid") { _, _ ->
        throw app.audiosilo.wear.core.APIError(401, message = "invalid or expired token")
      },
    )
    assertFalse(store.contains("gone"))
    // Its sign-in was answered by another server: the retries ask its own addresses.
    assertTrue(store.unkept(account, "elsewhere", null) { _, _ -> throw AssertionError("no address to try") })
    assertTrue(store.contains("elsewhere"))
    // Nowhere to record it (the folder can't be made): the one try, as before.
    val full = PendingRevokes(File(File(dir, "blocked").apply { writeText("") }, "pending"), PlainCipher())
    var tries = 0
    assertFalse(full.unkept(account, "t", "https://home.invalid") { _, _ -> tries++; throw java.io.IOException("offline") })
    assertEquals(1, tries)
    assertFalse(full.endUnkept("srv", "t", "https://home.invalid", { ServerAnswer(it, "another") }) { _, _ -> throw AssertionError("another server") })
    assertFalse(full.endUnkept("", "t", "https://home.invalid", { ServerAnswer(it, "") }) { _, _ -> throw AssertionError("no server named") })
  }

  /** The process dies here: thrown through `decide`, no line after it runs. */
  private class Killed : Error()

  /** One process's view of the files a sign-in writes, over `folder`: a new one is a relaunch. */
  private inner class SignInProcess(
    val folder: File,
    cipher: TokenCipher,
    sessionCipher: TokenCipher = cipher,
    waiting: (Boolean) -> Unit = {},
    nowMs: () -> Long = System::currentTimeMillis,
  ) {
    val account = Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH)
    val session = File(folder, "session.bin")
    val tokens = TokenStore(session, sessionCipher)
    val revokes = PendingRevokes(File(folder, "pending"), cipher, waiting = waiting, nowMs = nowMs)
    val accountFile = JsonFile(File(folder, "account.json"), Account.serializer(), durable = true)

    fun keep() = tokens.startSession(account, accountFile, "new")

    fun take(decide: () -> SignInEnd) = revokes.takeExchanged(account, "new", null, decide = decide)

    /** The same over the session on disk, as `AppModel.signIn` passes it. */
    fun takeOver(decide: () -> SignInEnd): SignInEnd {
      val replaced = replacedSession(AccountChange.SameAccount, tokens.load(), accountFile.load(), "new")
      return revokes.takeExchanged(account, "new", "https://exchange.invalid", replaced, decide)
    }

    /** Signed in as `account` with the token "old". */
    fun signedIn() = also { assertTrue(accountFile.write(account) && tokens.setToken("old")) }

    fun records() = File(folder, "pending").listFiles().orEmpty().map { it.name }

    /** A pass with the server reachable: the tokens it logged out. */
    suspend fun pass(): List<String> {
      val ended = mutableListOf<String>()
      revokes.retry(tokens::load, { ServerAnswer(it, "srv") }) { _, token -> ended += token }
      return ended
    }

    /** A pass during a sign-in: it reads no session (nothing there is its answer yet) and logs nothing out. */
    suspend fun unreadPass() =
      revokes.retry({ throw AssertionError("read before the sign-in ended") }, { ServerAnswer(it, "srv") }) { _, _ -> throw AssertionError("logged out") }

    /** `AppModel.restoreSession`'s rule: a departure mark for the session on disk signs it out. */
    fun launchesSignedOut() = (tokens.load() as? JsonLoad.Value)?.value?.let(revokes::contains) ?: true
  }

  // fe#555: the process killed at each point of a sign-in, over each session the watch had before.
  // The relaunch finds the new session on disk (its record goes, no logout), or logs it out.
  @Test
  fun aSignInKilledAnywhereLeavesItsSessionKeptOrLoggedOut() = runTest {
    val before = mapOf<String, SignInProcess.() -> Unit>(
      "none" to {},
      "another session" to { assertTrue(tokens.setToken("old")) },
      "a sign-out marker" to { session.writeBytes(ByteArray(0)) },
    )
    val kills = mapOf<String, Pair<Boolean, SignInProcess.() -> Unit>>(
      "once recorded" to (false to { take { throw Killed() } }),
      "between the account and the token" to (false to { take { accountFile.write(account); throw Killed() } }),
      "once the token is kept" to (true to { take { assertTrue(keep()); throw Killed() } }),
      "once kept, the record gone" to (true to { assertEquals(SignInEnd.KEPT, take { assertTrue(keep()); SignInEnd.KEPT }); throw Killed() }),
      "once not kept, before its logout" to (false to { take { SignInEnd.NOT_KEPT }; throw Killed() }),
      "the account changed" to (false to { take { SignInEnd.MOVED_ON }; throw Killed() }),
      "not cleared" to (false to { take { SignInEnd.NOT_CLEARED }; throw Killed() }),
    )
    for ((had, prepare) in before) for ((at, kill) in kills) {
      val case = "$had, killed $at"
      val cipher = PlainCipher()
      val folder = NioFiles.createTempDirectory(dir.toPath(), "signin").toFile()
      val (kept, run) = kill
      try {
        SignInProcess(folder, cipher).apply { prepare() }.run()
        throw AssertionError("not killed: $case")
      } catch (_: Killed) {
      }
      val again = SignInProcess(folder, cipher)
      if (kept) {
        assertEquals(case, JsonLoad.Value("new"), again.tokens.load())
        assertFalse("$case: a launch keeps it signed in", again.launchesSignedOut())
      }
      assertEquals(case, if (kept) emptyList() else listOf("new"), again.pass())
      assertEquals(case, emptyList<String>(), again.records())
      if (kept) assertEquals(case, JsonLoad.Value("new"), again.tokens.load())
      if (had == "another session" && !kept) assertEquals(case, JsonLoad.Value("old"), again.tokens.load())
      assertEquals("$case: once only", emptyList<String>(), again.pass())
    }
  }

  // fe#555: a Send again whose GET /me got no word wrote over the old session without ending it. Killed
  // at each point: whichever is on disk stays live, the other ends.
  @Test
  fun aSignInOverASessionKilledAnywhereEndsTheOneNotOnDisk() = runTest {
    val kills = mapOf<String, Triple<String?, List<String>, SignInProcess.() -> Unit>>(
      "once recorded" to Triple("old", listOf("new"), { takeOver { throw Killed() } }),
      "between the account and the token" to Triple("old", listOf("new"), { takeOver { accountFile.write(account); throw Killed() } }),
      "once the token is kept" to Triple("new", listOf("old"), { takeOver { assertTrue(keep()); throw Killed() } }),
      "once kept, its record gone" to Triple("new", listOf("old"), { takeOver { assertTrue(keep()); SignInEnd.KEPT }; throw Killed() }),
      "once not kept" to Triple("old", listOf("new"), { takeOver { SignInEnd.NOT_KEPT }; throw Killed() }),
      "the account changed" to Triple("old", listOf("new"), { takeOver { SignInEnd.MOVED_ON }; throw Killed() }),
      "cleared, then not kept" to
        Triple(null, listOf("new", "old"), { takeOver { assertTrue(tokens.beginSignOut()); SignInEnd.NOT_KEPT }; throw Killed() }),
      "cleared, then kept" to
        Triple("new", listOf("old"), { takeOver { assertTrue(tokens.beginSignOut() && keep()); SignInEnd.KEPT }; throw Killed() }),
    )
    for ((case, kill) in kills) {
      val (live, ended, run) = kill
      val cipher = PlainCipher()
      val folder = NioFiles.createTempDirectory(dir.toPath(), "over").toFile()
      try {
        SignInProcess(folder, cipher).signedIn().run()
        throw AssertionError("not killed: $case")
      } catch (_: Killed) {
      }
      val again = SignInProcess(folder, cipher)
      if (live != null) assertFalse("$case: a launch keeps it signed in", again.launchesSignedOut())
      assertEquals(case, ended, again.pass().sorted())
      assertEquals(case, emptyList<String>(), again.records())
      assertEquals(case, live?.let { JsonLoad.Value(it) } ?: JsonLoad.Missing, again.tokens.load())
      assertEquals("$case: once only", emptyList<String>(), again.pass())
    }
  }

  // A server that moved, recorded with no address that answered (no `first`): what the new sign-in says of its
  // addresses ends the session it wrote over, where the old ones no longer answer. Not another server's.
  @Test
  fun aSessionSignedInOverIsAskedForAtTheNewOnesAddressesToo() = runTest {
    for (sameServer in listOf(true, false)) {
      val p = SignInProcess(File(dir, "moved-$sameServer").apply { mkdirs() }, PlainCipher()).signedIn()
      val moved = p.account.copy(serverId = if (sameServer) "srv" else "other", serverUrl = "https://moved.invalid")
      val replaced = replacedSession(AccountChange.SignIn, p.tokens.load(), p.accountFile.load(), "new")
      p.revokes.takeExchanged(moved, "new", null, replaced) { assertTrue(p.keep()); SignInEnd.KEPT }
      val probed = mutableListOf<String>()
      val ended = mutableListOf<String>()
      val probe: ServerProbe = { url -> probed += url; ServerAnswer(url, "srv").takeIf { url == "https://moved.invalid" } }
      p.revokes.retry(p.tokens::load, probe) { url, token -> ended += "$token $url" }
      assertEquals(if (sameServer) listOf("https://moved.invalid") else listOf("https://away.invalid"), probed)
      assertEquals(if (sameServer) listOf("old https://moved.invalid") else emptyList(), ended)
    }
  }

  // The same with no kill: kept, the old session gets one logout where the exchange was answered, and
  // the retries after it; a pass at any point leaves both alone.
  @Test
  fun aSessionSignedInOverIsLoggedOutOnceTheNewOneIsKept() = runTest {
    val told = mutableListOf<Boolean>()
    val p = SignInProcess(File(dir, "over"), PlainCipher(), waiting = { told += it }).signedIn()
    val both = setOf("${sha256Hex("new")}.exchanged", "${sha256Hex("old")}.exchanged")
    val end =
      p.takeOver {
        runBlocking {
          p.unreadPass()
          assertEquals("both recorded first", both, p.records().toSet())
          assertTrue(p.keep())
          p.unreadPass()
          assertEquals(both, p.records().toSet())
        }
        SignInEnd.KEPT
      }
    assertEquals(SignInEnd.KEPT, end)
    assertEquals(listOf("${sha256Hex("old")}.exchanged"), p.records())
    assertEquals("it waits", true, told.last())
    assertFalse("no departure mark", p.launchesSignedOut())
    assertTrue(p.revokes.endUnkept("srv", "old", "https://exchange.invalid", { ServerAnswer(it, "srv") }) { _, _ -> throw java.io.IOException("offline") })
    val probed = mutableListOf<String>()
    p.revokes.retry(p.tokens::load, { probed += it; null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals(listOf("https://exchange.invalid", "https://away.invalid"), probed)
    val tried = mutableListOf<Pair<String, String>>()
    assertFalse(p.revokes.endUnkept("srv", "old", "https://exchange.invalid", { ServerAnswer(it, "srv") }) { base, token -> tried += base to token })
    assertEquals(listOf("https://exchange.invalid" to "old"), tried)
    assertEquals(emptyList<String>(), p.records())
    assertEquals("none waits", false, told.last())
    assertEquals(JsonLoad.Value("new"), p.tokens.load())
  }

  // A pass that read the session just before a sign-in over it: the record there by then is that sign-in's.
  @Test
  fun aPassThatReadTheSessionBeforeASignInOverItKeepsItsRecord() = runTest {
    val p = SignInProcess(File(dir, "late"), PlainCipher()).signedIn()
    // One left from before, the session it names still on disk.
    p.takeOver { SignInEnd.KEPT }
    val old = listOf("${sha256Hex("old")}.exchanged")
    assertEquals(old, p.records())
    var reads = 0
    p.revokes.retry(
      { p.tokens.load().also { if (reads++ == 0) p.takeOver { assertTrue(p.keep()); SignInEnd.KEPT } } },
      { null },
    ) { _, _ -> throw AssertionError("no server answers") }
    assertEquals(old, p.records())
    assertEquals("its logout is still to come", listOf("old"), p.pass())
  }

  // One already leaving keeps its sign-out's record alone; another server's is not given the exchange's
  // address; and whose session it is comes from the disk, a Replace ending its own.
  @Test
  fun onlyASessionWithNoSignOutOfItsOwnIsReplaced() = runTest {
    val p = SignInProcess(File(dir, "leaving"), PlainCipher()).signedIn()
    assertTrue(p.revokes.remember(p.account, "old"))
    p.takeOver { assertEquals(setOf("${sha256Hex("new")}.exchanged", "${sha256Hex("old")}.bin"), p.records().toSet()); SignInEnd.KEPT }
    val other = SignInProcess(File(dir, "other"), PlainCipher())
    val elsewhere = Account("other", "Home", 1, "reader", "https://other.invalid", signedInAt = Instant.EPOCH)
    other.revokes.takeExchanged(other.account, "new", "https://exchange.invalid", ReplacedSession(elsewhere, "old")) {
      assertTrue(other.keep())
      SignInEnd.KEPT
    }
    val probed = mutableListOf<String>()
    other.revokes.retry(other.tokens::load, { probed += it; ServerAnswer(it, "srv") }) { _, _ -> throw AssertionError("not its server") }
    assertEquals(listOf("https://other.invalid"), probed)
    val session = JsonLoad.Value("old")
    val owner = JsonLoad.Value(p.account)
    assertEquals("old", replacedSession(AccountChange.SameAccount, session, owner, "new")?.token)
    assertEquals("did not open at launch, does now", "old", replacedSession(AccountChange.SignIn, session, owner, "new")?.token)
    assertNull(replacedSession(AccountChange.Replace, session, owner, "new"))
    assertNull("never the token now kept", replacedSession(AccountChange.SameAccount, session, owner, "old"))
    for (none in listOf(JsonLoad.Missing, JsonLoad.Unreadable, JsonLoad.Corrupt)) {
      assertNull(replacedSession(AccountChange.SameAccount, none, owner, "new"))
      assertNull(replacedSession(AccountChange.SameAccount, session, none, "new"))
    }
  }

  // The same with no kill: a pass at any point of the sign-in (a network return, the one Replace's
  // sign-out asks for) never ends the session it is about to keep.
  @Test
  fun aPassDuringASignInLeavesItsSessionAlone() = runTest {
    val told = mutableListOf<Boolean>()
    val p = SignInProcess(File(dir, "live"), PlainCipher(), waiting = { told += it })
    val end =
      p.take {
        runBlocking {
          // Not even read: what it reads here is not yet the sign-in's answer.
          p.unreadPass()
          assertEquals("recorded first", listOf("${sha256Hex("new")}.exchanged"), p.records())
          assertEquals("the clock receiver is on", true, told.last())
          assertTrue(p.keep())
          p.unreadPass()
        }
        SignInEnd.KEPT
      }
    assertEquals(SignInEnd.KEPT, end)
    assertEquals(emptyList<String>(), p.records())
    assertEquals("none waits", false, told.last())
    assertEquals(emptyList<String>(), p.pass())
    assertEquals(JsonLoad.Value("new"), p.tokens.load())
  }

  // A throw (not a kill) inside the sign-in: the process goes on, and its next pass decides by the
  // session on disk.
  @Test
  fun aSignInThatThrowsIsSettledByTheNextPass() = runTest {
    val lost = SignInProcess(File(dir, "lost"), PlainCipher())
    assertTrue(runCatching { lost.take { throw IllegalStateException("not written") } }.isFailure)
    assertEquals(listOf("new"), lost.pass())
    val kept = SignInProcess(File(dir, "kept"), PlainCipher())
    assertTrue(runCatching { kept.take { assertTrue(kept.keep()); throw IllegalStateException("after it") } }.isFailure)
    assertEquals(emptyList<String>(), kept.pass())
    assertEquals(emptyList<String>(), kept.records())
  }

  // The record not deleted when the session was kept: a sign-out soon after still goes, once the
  // session on disk has left, and the kept one's record never signs it out before.
  @Test
  fun aSessionKeptWithItsRecordLeftBehindSignsOutAsUsual() = runTest {
    val cipher = PlainCipher()
    val folder = File(dir, "left")
    val first = SignInProcess(folder, cipher)
    runCatching { first.take { assertTrue(first.keep()); throw Killed() } }
    val p = SignInProcess(folder, cipher)
    assertFalse(p.launchesSignedOut())
    assertTrue(p.revokes.remember(p.account, "new"))
    assertTrue(p.launchesSignedOut())
    assertTrue(p.tokens.beginSignOut())
    assertEquals(setOf("new"), p.pass().toSet())
    assertEquals(emptyList<String>(), p.records())
  }

  // Killed once the session was kept, then session.bin does not read, or reads but does not open (a
  // Keystore that refuses): it may be the live session, so nothing is sent until it opens.
  @Test
  fun anExchangedSessionIsNotLoggedOutWhileTheSessionFileCannotSay() = runTest {
    for (kept in listOf(true, false)) {
      val sessionCipher = RefusingCipher()
      val folder = File(dir, "unsaid-$kept")
      val cipher = PlainCipher()
      val first = SignInProcess(folder, cipher, sessionCipher)
      assertTrue(first.tokens.setToken("old"))
      runCatching { first.take { if (kept) assertTrue(first.keep()); throw Killed() } }
      sessionCipher.refuses = true
      val corrupt = SignInProcess(folder, cipher, sessionCipher)
      assertEquals(JsonLoad.Corrupt, corrupt.tokens.load())
      assertEquals(emptyList<String>(), corrupt.pass())
      assertEquals(1, corrupt.records().size)
      sessionCipher.refuses = false
      val unread = SignInProcess(folder, cipher, sessionCipher)
      unread.revokes.silentPass(JsonLoad.Unreadable)
      assertEquals(1, unread.records().size)
      val again = SignInProcess(folder, cipher, sessionCipher)
      assertEquals(if (kept) emptyList() else listOf("new"), again.pass())
      assertEquals(emptyList<String>(), again.records())
    }
  }

  // Start over moves a session that does not read aside, and back if it reads by then: a pass never
  // finds it gone in between.
  @Test
  fun theSessionIsNotReadWhileStartOverHasItOutOfItsPlace() {
    val cipher = PlainCipher()
    val p = SignInProcess(File(dir, "aside"), cipher)
    assertTrue(p.keep())
    val fresh = TokenStore(p.session, cipher)
    val aside = File(p.folder, "aside")
    var read: JsonLoad<String>? = null
    val pass = Thread { read = fresh.load() }
    fresh.holding {
      assertTrue(p.session.renameTo(aside))
      pass.start()
      val until = System.nanoTime() + 2_000_000_000
      while (pass.state != Thread.State.BLOCKED && pass.isAlive && System.nanoTime() < until) Thread.sleep(1)
      assertEquals("waits", Thread.State.BLOCKED, pass.state)
      assertTrue(aside.renameTo(p.session))
    }
    pass.join(2_000)
    assertEquals(JsonLoad.Value("new"), read)
  }

  // The token opened for this process is not the session's once Start over has moved its file: kept, the
  // watch would read as signed in until its next launch, and a pass would drop the record of a session
  // that is no longer on disk. One whose file stays is kept.
  @Test
  fun aSessionMovedAsideIsGoneForThisProcessToo() = runTest {
    val p = SignInProcess(File(dir, "moved"), PlainCipher())
    runCatching { p.take { assertTrue(p.keep()); throw Killed() } }
    assertEquals(JsonLoad.Value("new"), p.tokens.load())
    p.tokens.holding { p.session.writeText("read once only") }
    assertEquals(JsonLoad.Value("new"), p.tokens.load())
    p.tokens.holding { assertTrue(p.session.renameTo(File(p.folder, "aside"))) }
    assertEquals(JsonLoad.Missing, p.tokens.load())
    assertEquals(listOf("new"), p.pass())
    assertEquals(emptyList<String>(), p.records())
  }

  // A kill inside a record's write leaves its sealed bytes under the temporary name: a session on disk
  // was kept (no logout), any other is logged out, and nothing stays there for good.
  @Test
  fun aRecordAKillCutShortIsSettledByTheNextPass() = runTest {
    for (name in listOf("exchanged", "bin")) for (kept in listOf(true, false)) {
      val case = "$name, kept $kept"
      val p = SignInProcess(File(dir, "cut-$name-$kept"), PlainCipher())
      runCatching { p.take { if (kept) assertTrue(p.keep()); throw Killed() } }
      val record = File(p.folder, "pending/${sha256Hex("new")}.exchanged")
      val tmp = JsonFile.temporary(File(p.folder, "pending/${sha256Hex("new")}.$name"))
      assertTrue(record.renameTo(tmp))
      assertFalse("$case: marks no departure", p.revokes.contains("new"))
      // Not while the session can't say, whichever write it was.
      p.revokes.silentPass(JsonLoad.Unreadable)
      p.revokes.silentPass(JsonLoad.Corrupt)
      assertFalse("$case: marks no departure", p.revokes.contains("new"))
      assertEquals(case, if (kept) emptyList() else listOf("new"), p.pass())
      assertEquals(case, emptyList<String>(), p.records())
    }
    // Beside the request it was to replace (stamped again), or cut short: gone.
    val p = SignInProcess(File(dir, "cut"), PlainCipher())
    assertTrue(p.revokes.remember(p.account, "old"))
    val old = File(p.folder, "pending/${sha256Hex("old")}.bin")
    old.copyTo(JsonFile.temporary(old))
    JsonFile.temporary(File(p.folder, "pending/${sha256Hex("part")}.bin")).writeBytes(old.readBytes().copyOf(60))
    JsonFile.temporary(File(p.folder, "pending/${sha256Hex("none")}.exchanged")).writeBytes(ByteArray(0))
    p.revokes.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") }
    assertEquals(listOf(old.name), p.records())
    assertEquals(listOf("old"), p.pass())
  }

  // One a Keystore refuses waits, and ages like any other.
  @Test
  fun aRecordAKillCutShortAgesWhileTheKeystoreRefusesIt() = runTest {
    val cipher = RefusingCipher()
    val now = System.currentTimeMillis()
    val p = SignInProcess(File(dir, "cut-refused"), cipher, nowMs = { now })
    runCatching { p.take { throw Killed() } }
    val record = File(p.folder, "pending/${sha256Hex("new")}.exchanged")
    assertTrue(record.renameTo(JsonFile.temporary(record)))
    cipher.refuses = true
    p.revokes.silentPass(JsonLoad.Missing)
    assertEquals("waits", 1, p.records().size)
    for (file in File(p.folder, "pending").listFiles()!!) assertTrue(file.setLastModified(now - PendingRevokes.MAX_AGE_MS - 1_000))
    p.revokes.silentPass(JsonLoad.Missing)
    assertEquals(emptyList<String>(), p.records())
  }

  // A full disk refuses the record, then the previous account's files make room: recorded once it is
  // not kept. A record that is only refused (nothing could be written) never holds the sign-in back.
  @Test
  fun aRecordRefusedIsTriedAgainOnceTheSessionIsNotKept() = runTest {
    val folder = File(dir, "full").apply { mkdirs() }
    val pending = File(folder, "pending").apply { writeText("in the way") }
    val p = SignInProcess(folder, PlainCipher())
    assertEquals(SignInEnd.NOT_KEPT, p.take { assertTrue(pending.delete()); SignInEnd.NOT_KEPT })
    assertTrue(p.revokes.contains("new"))
    assertEquals(listOf("new"), p.pass())
    pending.deleteRecursively()
    pending.writeText("in the way")
    assertEquals(SignInEnd.KEPT, p.take { assertTrue(p.keep()); SignInEnd.KEPT })
    assertEquals(JsonLoad.Value("new"), p.tokens.load())
    // The session signed in over too, kept or not: the one on disk lives.
    for (kept in listOf(true, false)) {
      val over = SignInProcess(File(dir, "full-$kept").apply { mkdirs() }, PlainCipher()).signedIn()
      val blocked = File(over.folder, "pending").apply { writeText("in the way") }
      over.takeOver {
        assertTrue(blocked.delete())
        if (kept) assertTrue(over.keep())
        if (kept) SignInEnd.KEPT else SignInEnd.NOT_KEPT
      }
      assertEquals(listOf(if (kept) "old" else "new"), over.pass())
      assertEquals(emptyList<String>(), over.records())
    }
  }

  // The rename to a sign-out's request refused: the record stays as it was made, and is still ended.
  @Test
  fun aRecordThatCannotBecomeASignOutIsStillLoggedOut() = runTest {
    val p = SignInProcess(File(dir, "refused"), PlainCipher())
    val inTheWay = File(p.folder, "pending/${sha256Hex("new")}.bin/kept")
    assertTrue(inTheWay.mkdirs())
    val record = File(p.folder, "pending/${sha256Hex("new")}.exchanged")
    assertTrue(p.revokes.unkept(p.account, "new", "https://home.invalid") { _, _ -> throw java.io.IOException("offline") })
    assertTrue(record.isFile)
    assertFalse("marks no departure", p.revokes.contains("new"))
    assertEquals(listOf("new"), p.pass())
    assertFalse(record.exists())
    assertFalse(p.revokes.unkept(p.account, "new", "https://home.invalid") { _, _ -> })
    assertFalse("ended by its own logout", record.exists())
  }

  // Ended by its own logout, with no pass to say so: the clock receiver goes off.
  @Test
  fun theClockChangeReceiverGoesOffOnceAnUnkeptSessionHasEnded() = runTest {
    val told = mutableListOf<Boolean>()
    val p = SignInProcess(File(dir, "ended"), PlainCipher(), waiting = { told += it })
    assertTrue(p.revokes.unkept(p.account, "new", "https://home.invalid") { _, _ -> throw java.io.IOException("offline") })
    assertEquals("left for the retries", true, told.last())
    assertEquals(listOf("new"), p.pass())
    assertFalse(p.revokes.unkept(p.account, "other", "https://home.invalid") { _, _ -> })
    assertEquals("none waits", false, told.last())
    // Nowhere to record it: its one try failed, and nothing waits for the clock.
    assertTrue(File(p.folder, "pending").deleteRecursively() && File(p.folder, "pending").createNewFile())
    assertFalse(p.revokes.unkept(p.account, "lost", "https://home.invalid") { _, _ -> throw java.io.IOException("offline") })
    assertEquals("none recorded", false, told.last())
  }

  // fe#555: while session.bin does not read nothing is sent, but a request still ages: past thirty
  // days its token goes, and the departure it may mark stays marked.
  @Test
  fun requestsAgeWhileTheSessionCannotBeRead() = runTest {
    val now = System.currentTimeMillis()
    val p = SignInProcess(File(dir, "aged"), PlainCipher(), nowMs = { now })
    assertTrue(p.revokes.remember(p.account, "old"))
    assertTrue(p.revokes.remember(p.account, "recent"))
    runCatching { p.take { throw Killed() } }
    val old = File(p.folder, "pending/${sha256Hex("old")}.bin")
    val exchanged = File(p.folder, "pending/${sha256Hex("new")}.exchanged")
    val past = now - PendingRevokes.MAX_AGE_MS - 1_000
    assertTrue(old.setLastModified(past) && exchanged.setLastModified(past))
    suspend fun unread() = p.revokes.silentPass(JsonLoad.Unreadable)
    unread()
    assertEquals("its token is gone", 0L, old.length())
    assertTrue("still marks the departure", p.revokes.contains("old"))
    assertFalse("marks none", exchanged.exists())
    assertTrue(File(p.folder, "pending/${sha256Hex("recent")}.bin").length() > 0)
    unread()
    // The session it marks reads again: signed out at launch, the mark kept until that session goes.
    assertTrue(p.tokens.setToken("old"))
    assertTrue(p.launchesSignedOut())
    assertEquals(listOf("recent"), p.pass())
    assertTrue(p.revokes.contains("old"))
    assertTrue(p.tokens.beginSignOut())
    assertEquals(emptyList<String>(), p.pass())
    assertEquals(emptyList<String>(), p.records())
  }

  // A session that reads but does not open may be the one a request marks: past thirty days the
  // request is emptied, and the mark goes once that session does.
  @Test
  fun anAgedMarkStaysWhileTheSessionDoesNotOpen() = runTest {
    val now = System.currentTimeMillis()
    val told = mutableListOf<Boolean>()
    val p = SignInProcess(File(dir, "refuses"), PlainCipher(), waiting = { told += it }, nowMs = { now })
    assertTrue(p.revokes.remember(p.account, "old"))
    assertTrue(p.revokes.remember(p.account, "recent"))
    val old = File(p.folder, "pending/${sha256Hex("old")}.bin")
    assertTrue(old.setLastModified(now - PendingRevokes.MAX_AGE_MS - 1_000))
    val ended = mutableListOf<String>()
    p.revokes.retry({ JsonLoad.Corrupt }, { ServerAnswer(it, "srv") }) { _, token -> ended += token }
    assertEquals("a departed session is still logged out", listOf("recent"), ended)
    assertEquals("its token is gone", 0L, old.length())
    assertTrue("still marks the departure", p.revokes.contains("old"))
    p.revokes.silentPass(JsonLoad.Corrupt)
    assertTrue(p.revokes.contains("old"))
    assertEquals("an emptied mark needs no clock", false, told.last())
    p.revokes.silentPass(JsonLoad.Missing)
    assertEquals(emptyList<String>(), p.records())
  }

  // A departure whose logout landed while the session did not open (both local markers had failed): its
  // server has ended it, but the mark stays, so the launch that opens the session finishes the sign-out.
  @Test
  fun aLoggedOutMarkStaysWhileTheSessionDoesNotOpen() = runTest {
    val cipher = RefusingCipher()
    val sessionCipher = RefusingCipher()
    val folder = File(dir, "marked")
    val before = SignInProcess(folder, cipher, sessionCipher)
    assertTrue(before.tokens.setToken("old"))
    assertTrue(before.revokes.remember(before.account, "old"))
    sessionCipher.refuses = true
    val p = SignInProcess(folder, cipher, sessionCipher)
    assertEquals(JsonLoad.Corrupt, p.tokens.load())
    assertEquals(listOf("old"), p.pass())
    assertEquals("once only", emptyList<String>(), p.pass())
    // Nor does a clock behind it fill it again (`restamp`).
    cipher.refuses = true
    val behind = PendingRevokes(File(folder, "pending"), cipher, boot = { "8" }) { System.currentTimeMillis() - PendingRevokes.MAX_AGE_MS }
    behind.silentPass(JsonLoad.Corrupt)
    assertEquals("still empty", 0L, File(folder, "pending/${sha256Hex("old")}.bin").length())
    cipher.refuses = false
    sessionCipher.refuses = false
    assertTrue("signed out at the launch that opens it", p.launchesSignedOut())
    assertTrue(p.tokens.beginSignOut())
    assertEquals(emptyList<String>(), p.pass())
    assertEquals(emptyList<String>(), p.records())
  }

  // A request sealed by a key now gone: nothing to send, but it may mark the unread session.
  @Test
  fun aMarkNoKeyOpensStaysWhileTheSessionCannotBeRead() = runTest {
    val folder = File(dir, "pending")
    val account = Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH)
    assertTrue(PendingRevokes(folder, PlainCipher()).remember(account, "old"))
    val rekeyed = PendingRevokes(folder, PlainCipher())
    rekeyed.silentPass(JsonLoad.Unreadable)
    assertTrue(rekeyed.contains("old"))
    rekeyed.silentPass(JsonLoad.Missing)
    assertFalse(rekeyed.contains("old"))
  }

  // fe#555: written while the clock was a year behind, set right since, and the Keystore refuses the
  // request on the first pass after: aged by its stamp in the clear, within the writing boot only.
  @Test
  fun aRequestTheKeystoreRefusesAgesByItsStampInTheWritingBoot() = runTest {
    for (byPass in listOf(true, false)) {
      val folder = File(dir, "refused-$byPass")
      val hour = 3_600_000L
      val year = 365L * 24 * hour
      var now = System.currentTimeMillis()
      var sinceBoot = 1_000L
      var boot: String? = "7"
      val cipher = RefusingCipher()
      val store = PendingRevokes(folder, cipher, sinceBootMs = { sinceBoot }, boot = { boot }) { now }
      assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
      val old = File(folder, "${sha256Hex("old")}.bin")
      assertFalse(old.readBytes().decodeToString().contains("old"))
      assertTrue(old.setLastModified(now - year))
      now += hour
      sinceBoot += hour
      cipher.refuses = true
      val pass = suspend { store.silentPass(JsonLoad.Missing) }
      if (byPass) pass() else store.reanchor()
      assertTrue("an hour old, not a year", store.contains("old"))
      assertEquals((now - hour).toDouble(), old.lastModified().toDouble(), 2_000.0)
      // Another boot: the stamp says nothing, so it still ages out.
      boot = "8"
      assertTrue(old.setLastModified(now - year))
      pass()
      assertFalse(store.contains("old"))
    }
  }

  // Carried into a boot whose clock is still behind, and the Keystore refuses it on that boot's first
  // pass: stamped into this boot in the clear, so the clock set right an hour later never drops it
  // untried, whether it opens by then or not.
  @Test
  fun aRequestRefusedInABootWhoseClockIsBehindIsNotDroppedOnceItIsSetRight() = runTest {
    for (byPass in listOf(true, false)) for (heals in listOf(true, false)) {
      val case = "by a pass $byPass, opens by then $heals"
      val folder = File(dir, "behind-$byPass-$heals")
      val hour = 3_600_000L
      val written = System.currentTimeMillis()
      var now = written
      var sinceBoot = 1_000L
      var boot: String? = "7"
      val cipher = RefusingCipher()
      val store = PendingRevokes(folder, cipher, sinceBootMs = { sinceBoot }, boot = { boot }) { now }
      assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
      val old = File(folder, "${sha256Hex("old")}.bin")
      val pass = suspend { store.retry({ JsonLoad.Missing }, { null }) { _, _ -> throw AssertionError("no server answers") } }
      boot = "8"
      sinceBoot = 5_000L
      now = written - 365 * 24 * hour
      cipher.refuses = true
      pass()
      // As the watch's file system has it: written by this boot's clock.
      assertTrue(old.setLastModified(now))
      now = written + hour
      sinceBoot += hour
      cipher.refuses = !heals
      if (byPass) pass() else store.reanchor()
      pass()
      assertTrue("$case: an hour into this boot, not a year", store.contains("old"))
      assertEquals(case, (now - hour).toDouble(), old.lastModified().toDouble(), 2_000.0)
      // The next boot counts from there, and drops it past thirty days whether or not it opens.
      boot = "9"
      sinceBoot = 60_000L
      now += hour
      pass()
      assertTrue(case, store.contains("old"))
      now += PendingRevokes.MAX_AGE_MS
      pass()
      assertFalse(case, store.contains("old"))
    }
  }

  // The stamp in the clear never outweighs the sealed one, and a damaged one is no stamp.
  @Test
  fun theClearStampCountsOnlyForARequestThatDoesNotOpen() = runTest {
    val folder = File(dir, "pending")
    val now = System.currentTimeMillis()
    var sinceBoot = 1_000L
    val cipher = RefusingCipher()
    val store = PendingRevokes(folder, cipher, sinceBootMs = { sinceBoot }, boot = { "7" }) { now }
    assertTrue(store.remember(Account("srv", "Home", 1, "reader", "https://old.invalid", signedInAt = Instant.EPOCH), "old"))
    val old = File(folder, "${sha256Hex("old")}.bin")
    val bytes = old.readBytes()
    val head = "audiosilo-boot 1000 7\n".encodeToByteArray()
    assertTrue("the stamp comes first", bytes.copyOf(head.size).contentEquals(head))
    sinceBoot += PendingRevokes.MAX_AGE_MS + 1_000
    // Made to look written a moment ago: the sealed stamp still says thirty days.
    old.writeBytes("audiosilo-boot $sinceBoot 7\n".encodeToByteArray() + bytes.copyOfRange(head.size, bytes.size))
    store.silentPass(JsonLoad.Missing)
    assertFalse(store.contains("old"))
    // One that puts the write before the boot is no stamp: the age would overflow, and a clock set
    // would end the process (`reanchor` has no caller to tell).
    cipher.refuses = true
    old.writeBytes("audiosilo-boot ${Long.MIN_VALUE} 7\n".encodeToByteArray() + bytes.copyOfRange(head.size, bytes.size))
    val written = old.lastModified()
    store.reanchor()
    assertEquals("not moved", written, old.lastModified())
    store.silentPass(JsonLoad.Missing)
    assertTrue("aged by its write time", store.contains("old"))
    cipher.refuses = false
    // One an earlier build wrote has none, and a garbled one is skipped: both still open and are sent.
    for (stamp in listOf("", "audiosilo-boot x\n", "audiosilo-boot \n")) {
      old.writeBytes(stamp.encodeToByteArray() + bytes.copyOfRange(head.size, bytes.size))
      val ended = mutableListOf<String>()
      val reading = PendingRevokes(folder, cipher, boot = { "9" }) { now }
      reading.retry({ JsonLoad.Missing }, { ServerAnswer(it, "srv") }) { _, token -> ended += token }
      assertEquals("stamp '$stamp'", listOf("old"), ended)
    }
  }

  // fe#540: a sign-out whose both local markers failed left its removals queued; a same-account
  // pair must not sign in over the files they will delete.
  @Test
  fun aPairForTheSameAccountWaitsForItsSignOutStillUnderWay() {
    val url = "https://away.invalid"
    val owner = Account("srv", "Home", 1, "reader", url, signedInAt = Instant.EPOCH)
    val pair = PairMessage("srv", "Home", 1, "reader", url, url, ServerAddresses(), "pt", Instant.EPOCH, "Phone")
    assertTrue(signsInOverOwner(owner, pair, signOutPending = false, revokeRecorded = false))
    assertFalse("a logout recorded for the token on disk", signsInOverOwner(owner, pair, signOutPending = false, revokeRecorded = true))
    assertFalse("the emptied session", signsInOverOwner(owner, pair, signOutPending = true, revokeRecorded = false))
    assertFalse("another user", signsInOverOwner(owner, pair.copy(userId = 2), signOutPending = false, revokeRecorded = false))
  }

  @Test
  fun eachSealIsFresh() {
    val c = PlainCipher()
    assertNotEquals(c.seal("same".toByteArray()).toList(), c.seal("same".toByteArray()).toList())
  }

  @Test
  fun aTokenUnderAnotherKeyReadsAsNone() {
    val file = File(dir, "session.bin")
    TokenStore(file, PlainCipher()).setToken("as_tok_1")
    // The Keystore key went (a reset, a restore onto another watch): signed out, not a crash.
    assertNull(TokenStore(file, PlainCipher()).token())
  }

  @Test
  fun aTamperedOrShortFileReadsAsNone() {
    val file = File(dir, "session.bin")
    val cipher = PlainCipher()
    TokenStore(file, cipher).setToken("as_tok_1")
    val bytes = file.readBytes()
    bytes[bytes.size - 1] = (bytes[bytes.size - 1].toInt() xor 1).toByte()
    file.writeBytes(bytes)
    assertNull(TokenStore(file, cipher).token())
    for (length in listOf(5, 13, 27)) {
      file.writeBytes(ByteArray(length))
      assertEquals(JsonLoad.Corrupt, TokenStore(file, cipher).load())
    }
  }

  @Test
  fun aFailedSealKeepsTheOldToken() {
    val file = File(dir, "session.bin")
    val good = PlainCipher(KeyGenerator.getInstance("AES").apply { init(256) }.generateKey())
    TokenStore(file, good).setToken("as_tok_1")
    val failing =
      object : TokenCipher {
        override fun seal(plain: ByteArray): ByteArray = throw IllegalStateException("keystore locked")

        override fun open(sealed: ByteArray) = good.open(sealed)
      }
    assertFalse(TokenStore(file, failing).setToken("as_tok_2"))
    assertEquals("as_tok_1", TokenStore(file, good).token())
  }
}

class DeviceIdentityTest {
  private val dir: File = NioFiles.createTempDirectory("device").toFile()

  @After
  fun tearDown() {
    dir.deleteRecursively()
  }

  @Test
  fun madeOnceAndKept() {
    val file = File(dir, "nb/device-id")
    val id = DeviceIdentity.deviceId(file)
    assertTrue(Regex("^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$").matches(id))
    assertEquals(id, DeviceIdentity.deviceId(file))
    assertEquals(id, file.readText())
  }
}

class FilesTest {
  @Test
  fun safeNamesAreReadableHashedAndDistinct() {
    // printf 'abc' | FNV-1a 64 = e71fa2190541574b
    assertEquals("abc-e71fa2190541574b", Files.safeName("abc"))
    val a = Files.safeName(BookRef(1, "Author/Book: One").key)
    val b = Files.safeName(BookRef(1, "Author/Book; One").key)
    assertNotEquals(a, b)
    assertTrue(Regex("^[A-Za-z0-9_]{0,60}-[0-9a-f]+$").matches(a))
    assertTrue(Files.safeName("x".repeat(100)).startsWith("x".repeat(60) + "-"))
  }

  @Test
  fun theTokenDeviceIdAndSentPlacesHaveNoBackupPaths() {
    val f = Files(File("/data/files"), File("/data/no_backup"))
    assertEquals(File("/data/no_backup/session.bin"), f.session)
    assertEquals(File("/data/no_backup/device-id"), f.deviceIdFile)
    assertEquals(File("/data/no_backup/sent-places.json"), f.sentPlaces)
    assertEquals(File("/data/files/downloads.json"), f.downloadsIndex)
    assertTrue(f.item(BookRef(1, "A/B")).path.startsWith("/data/files/items/"))
  }

  @Test
  fun freeSpaceIsUnknownOnlyWhereTheVolumeCannotBeRead() {
    val dir = NioFiles.createTempDirectory("space").toFile()
    try {
      // A real volume answers a number (0 on a full one, which is known, not unknown).
      assertNotNull(Files(dir, dir).freeBytes())
      assertNull(Files(File(dir, "missing/files"), dir).freeBytes())
    } finally {
      dir.deleteRecursively()
    }
  }
}

class DownloadedPlaceTest {
  @Test
  fun removingThenDownloadingAgainRecoversOnlyTheNewListening() {
    val root = NioFiles.createTempDirectory("wear-download").toFile()
    try {
      val files = Files(File(root, "files"), File(root, "no_backup"))
      val ref = BookRef(1, "Author/Book")
      val now = Instant.parse("2026-11-22T12:00:00Z")
      val acks = AckStore(files.acks)
      fun launch(): Pair<Outbox, PlaceStore> {
        val outbox = Outbox(files.root, acks, "watch", sentPlacesFile = files.sentPlaces)
        val places = PlaceStore(files.places)
        val spans = SpanRecorder(FileSpanStore(files.openSpan, files.openSpanMove), acks, emit = outbox::append)
        outbox.recoverListening("account", places, spans)
        return outbox to places
      }
      val index = DownloadIndex(files.downloadsIndex)
      index.enqueue(ref, "Book", null, now)
      val (outbox, places) = launch()
      val cut = SpanEvent("last", libraryId = ref.libraryId, path = ref.path, fromPos = 10.0, toPos = 25.0,
        startedAt = now.minusSeconds(15).toString(), endedAt = now.toString(), start = ListeningStart.RESUME)
      forgetDownloadedPlace(ref, places, outbox) {
        outbox.append(listOf(cut))
        places.set(ref, LocalPlace(cut.toPos, at = now))
      }
      index.remove(ref)

      val (again, restored) = launch()
      assertNull(restored.place(ref))
      assertEquals(listOf(cut), again.events)
      assertTrue(index.enqueue(ref, "Book", null, now.plusSeconds(1)))
      assertNull(restored.place(ref))
      val replay = cut.copy(id = "replay", fromPos = 0.0, toPos = 8.0, endedAt = now.plusSeconds(9).toString())
      again.append(listOf(replay))
      assertEquals(8.0, launch().second.place(ref)!!.position, 0.0)
    } finally {
      root.deleteRecursively()
    }
  }

  // A Download tapped while the index can't be read queues a record in memory over a copy the index
  // names. Removing that one takes only it: the copy's folder, item and place stay to rejoin, playable.
  @Test
  fun removingABookQueuedWhileTheIndexIsUnreadKeepsTheCopyTheIndexNames() {
    val root = NioFiles.createTempDirectory("wear-unread").toFile()
    try {
      val files = Files(File(root, "files"), File(root, "no_backup"))
      val ref = BookRef(1, "Author/Book")
      val now = Instant.parse("2026-11-22T12:00:00Z")
      val first = DownloadIndex(files.downloadsIndex)
      first.enqueue(ref, "Book", null, now)
      val copy = first.update(ref) { it.copy(state = WatchStateBook.State.READY) }!!
      files.folder(copy).mkdirs()
      files.items.mkdirs()
      files.item(ref).writeText("{}")
      val index = DownloadIndex(files.downloadsIndex.apply { setReadable(false) })
      try {
        assumeFalse(files.downloadsIndex.canRead())
        assertTrue(index.enqueue(ref, "Book", null, now.plusSeconds(5)))
        val queued = index.record(ref)!!
        files.folder(queued).mkdirs()
        var forgot = false
        removeDownload(ref, index, files, cancel = {}) { forgot = true }
        assertFalse("the place is the copy's", forgot)
        assertNull(index.record(ref))
        assertFalse(files.folder(queued).exists())
        assertTrue(files.item(ref).isFile)
      } finally {
        files.downloadsIndex.setReadable(true)
      }
      assertTrue(index.reload())
      assertEquals(copy, index.record(ref))
      assertTrue(files.folder(copy).isDirectory)
      // Read, the same removal takes the copy and all kept under its ref.
      var forgot = false
      removeDownload(ref, index, files, cancel = {}) { forgot = true }
      assertTrue(forgot)
      assertNull(index.record(ref))
      assertFalse(files.folder(copy).exists())
      assertFalse(files.item(ref).exists())
    } finally {
      root.deleteRecursively()
    }
  }

  // A launch that finishes a sign-out deletes the books off the main thread. An index that can't be
  // removed (a folder in its place, for any user) keeps `dropOrphans` from them, but not this: left
  // there, gigabytes would hold the room the sign-out waits for. A book queued since keeps its own.
  @Test
  fun leavingTheAccountTakesEveryBookFolderEvenWhenTheIndexStays() {
    val root = NioFiles.createTempDirectory("wear-leaving").toFile()
    try {
      val files = Files(File(root, "files"), File(root, "no_backup"))
      File(files.downloadsIndex, "kept").apply { parentFile!!.mkdirs() }.writeText("x")
      val left = File(files.books, "folder-left").apply { mkdirs() }
      File(left, "000.m4a").writeText("x")
      val index = DownloadIndex(files.downloadsIndex)
      var folders = emptyList<File>()
      removeDownloads(index, files.books) { folders = it }
      assertFalse("the index is still there", index.saved)
      index.dropOrphans(files.books)
      assertTrue(left.exists())
      val ref = BookRef(1, "Author/Book")
      index.enqueue(ref, "Book", null, Instant.EPOCH)
      val queued = files.folder(index.record(ref)!!).apply { mkdirs() }
      folders.forEach { it.deleteRecursively() }
      assertEquals(listOf(queued), files.books.listFiles()!!.toList())
    } finally {
      root.deleteRecursively()
    }
  }
}

class StorageWaitTest {
  private val root: File = NioFiles.createTempDirectory("wear-wait").toFile()
  private val files = Files(File(root, "files"), File(root, "no_backup"))
  private val account = Account("srv", "Home", 1, "reader", "https://away.invalid", signedInAt = Instant.EPOCH)
  private var clock = 0L

  private fun waitFor() = StorageWait(files.storageGate) { clock }

  /** A path the watch can't read: a folder where the file should be (its read fails, it is there). */
  private fun unreadable(file: File) = file.apply { mkdirs() }.also { File(it, "kept").writeText("x") }

  private fun asides(dir: File) = dir.listFiles()!!.filter { StorageWait.SUFFIX in it.name }.map { it.name }.sorted()

  @After
  fun tearDown() {
    root.deleteRecursively()
  }

  @Test
  fun startOverIsOfferedOnlyAfterThirtySecondsOfWaiting() {
    val wait = waitFor()
    assertFalse(wait.stillWaiting())
    clock = StorageWait.OFFER_AFTER_MS - 1
    assertFalse(wait.stillWaiting())
    clock = StorageWait.OFFER_AFTER_MS
    assertTrue(wait.stillWaiting())
    // Read at last: a later wait counts from its own start.
    wait.ended()
    clock += 5_000
    assertFalse(wait.stillWaiting())
  }

  @Test
  fun startOverSetsTheUnreadableFilesAsideAndReachesSetup() {
    files.root.mkdirs()
    JsonFile(files.account, Account.serializer()).write(account)
    unreadable(files.session)
    unreadable(files.places)
    val tokens = TokenStore(files.session, PlainCipher())
    val accountFile = JsonFile(files.account, Account.serializer())
    assertEquals(AppModel.Phase.StorageUnavailable, restoredPhase(tokens.load(), accountFile.load(), JsonLoad.Missing))
    assertFalse(PlaceStore(files.places).loaded)

    assertEquals(emptyList<File>(), waitFor().setAside(epochMs = 1_764_500_000_000))

    assertEquals(listOf("session.bin.unreadable-1764500000000"), asides(files.noBackup))
    assertEquals(listOf("places.json.unreadable-1764500000000"), asides(files.root))
    // Kept, never deleted.
    assertEquals("x", File(files.noBackup, "session.bin.unreadable-1764500000000/kept").readText())
    assertEquals(account, accountFile.read())
    assertEquals(AppModel.Phase.Setup(AppModel.SetupStatus.Waiting), restoredPhase(tokens.load(), accountFile.load(), JsonLoad.Missing))
    assertTrue(PlaceStore(files.places).loaded)
  }

  @Test
  fun aFreshPairWhileWaitingIsAcceptedOnceTheFilesAreAside() {
    val now = Instant.parse("2026-11-30T12:00:00Z")
    fun pair(expires: Instant, id: String) =
      PhoneMessage.Pair(
        PairMessage("srv", "Home", 1, "reader", "https://away.invalid", "https://away.invalid", ServerAddresses(), "pt", expires, "Phone", pairId = id),
      )
    assertTrue(startsOverWhileWaiting(pair(now.plusSeconds(60), "new"), now, taken = "id:old"))
    assertFalse("expired", startsOverWhileWaiting(pair(now, "new"), now, taken = null))
    assertFalse("the pair taken last", startsOverWhileWaiting(pair(now.plusSeconds(60), "old"), now, taken = "id:old"))

    unreadable(files.session)
    val tokens = TokenStore(files.session, PlainCipher())
    val accountFile = JsonFile(files.account, Account.serializer())
    assertFalse("refused while the session does not read", tokens.startSession(account, accountFile, "new token"))
    assertEquals(emptyList<File>(), waitFor().setAside(epochMs = 1))
    assertTrue(tokens.startSession(account, accountFile, "new token"))
    assertEquals("new token", tokens.token())
    assertEquals(AppModel.Phase.Ready, restoredPhase(tokens.load(), accountFile.load(), JsonLoad.Missing))
  }

  @Test
  fun anEarlierAsideIsNeverWrittenOver() {
    files.root.mkdirs()
    val earlier = File(files.root, "places.json${StorageWait.SUFFIX}1").apply { writeText("earlier") }
    unreadable(files.places)
    val wait = waitFor()
    assertTrue(wait.blocked())
    assertEquals(emptyList<File>(), wait.setAside(epochMs = 1))
    assertEquals("earlier", earlier.readText())
    assertEquals(listOf("places.json.unreadable-1", "places.json.unreadable-2"), asides(files.root))
    assertFalse(wait.blocked())
  }

  // fe#540: the open span, the move a kill cut short and the sent places join the wait. Read as
  // empty, the launch would write over a span or a Removed marker.
  @Test
  fun theSpanAndSentPlacesFilesHoldTheLaunchUntilTheyReadOrGoAside() {
    files.root.mkdirs()
    val acks = AckStore(files.acks)
    val places = PlaceStore(files.places)
    fun read() = listeningRead(files, places, acks, Outbox(files.root, acks, "device", sentPlacesFile = files.sentPlaces))
    assertTrue(read())
    for ((i, file) in listOf(files.openSpan, files.openSpanMove, files.sentPlaces).withIndex()) {
      unreadable(file)
      assertFalse(file.name, read())
      val wait = waitFor()
      assertTrue(file.name, wait.blocked())
      assertEquals(emptyList<File>(), wait.setAside(epochMs = i.toLong()))
      assertTrue(file.name, read())
    }
    assertEquals(listOf("open-span-move.json.unreadable-1", "open-span.json.unreadable-0"), asides(files.root))
    assertEquals(listOf("sent-places.json.unreadable-2"), asides(files.noBackup))
  }

  @Test
  fun aFileThatReadsAgainInTimeIsUsedAndNothingIsSetAside() {
    val ref = BookRef(1, "A/B")
    val place = LocalPlace(42.0, at = Instant.parse("2026-11-30T12:00:00Z"))
    unreadable(files.places)
    val wait = waitFor()
    assertFalse(wait.stillWaiting())
    assertFalse(PlaceStore(files.places).loaded)
    // It reads again before Start over.
    files.places.deleteRecursively()
    PlaceStore(files.places).set(ref, place)
    clock = StorageWait.OFFER_AFTER_MS
    assertEquals(emptyList<File>(), wait.setAside(epochMs = 1))
    assertEquals(emptyList<String>(), asides(files.root))
    assertEquals(place, PlaceStore(files.places).place(ref))
  }
}
