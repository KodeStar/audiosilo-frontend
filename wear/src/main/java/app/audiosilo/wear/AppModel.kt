// The Wear app's state, the port of targets/watch/AppModel.swift: one process-wide model the UI,
// the workers, the media service and the Data Layer listener share, with StateFlows to the
// screens. The account (one per watch, decision 3), sign-in from the phone's `pair` (decision 12),
// the server gate (`listening_sync` + the watch rendition, else the too-old screen), the address in
// use, Continue listening, the books on the watch, the books the phone sent that wait (HeldBooks),
// the player and Sync v2.
//
// Sync (decision 9, SyncSchedule): in front, the outbox is sent at launch (after the open span a
// kill left is recovered), on coming to the foreground, after each closed span, every 60 s while
// events wait and when a network comes up; in the background the SyncWorker sends it (expedited on
// a closed span or on going to the background, a 15 minute backstop while events wait). Signing
// out or replacing the account is blocked while events wait unless the listener discards them.
// PhoneLink calls `receive` for each of the phone's items and puts `watch-state` (`onState`).
package app.audiosilo.wear

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Looper
import android.util.Log
import app.audiosilo.wear.core.APIError
import app.audiosilo.wear.core.Account
import app.audiosilo.wear.core.AccountChange
import app.audiosilo.wear.core.AccountRules
import app.audiosilo.wear.core.AckStore
import app.audiosilo.wear.core.AddressPicker
import app.audiosilo.wear.core.AuthSession
import app.audiosilo.wear.core.BookRef
import app.audiosilo.wear.core.ContinueOrder
import app.audiosilo.wear.core.ContinueRow
import app.audiosilo.wear.core.DownloadIndex
import app.audiosilo.wear.core.DownloadRecord
import app.audiosilo.wear.core.DurableWriter
import app.audiosilo.wear.core.ExpediteGate
import app.audiosilo.wear.core.FileSpanStore
import app.audiosilo.wear.core.HeldBook
import app.audiosilo.wear.core.HeldBooks
import app.audiosilo.wear.core.HeldListen
import app.audiosilo.wear.core.JsonFile
import app.audiosilo.wear.core.JsonLoad
import app.audiosilo.wear.core.ListeningStart
import app.audiosilo.wear.core.OfferThrottle
import app.audiosilo.wear.core.LocalPlace
import app.audiosilo.wear.core.Outbox
import app.audiosilo.wear.core.PairMessage
import app.audiosilo.wear.core.PhoneMessage
import app.audiosilo.wear.core.PlaceOffer
import app.audiosilo.wear.core.PlaceStore
import app.audiosilo.wear.core.ProgressRow
import app.audiosilo.wear.core.RemoveTicket
import app.audiosilo.wear.core.Resume
import app.audiosilo.wear.core.ServerInfo
import app.audiosilo.wear.core.SpanRecorder
import app.audiosilo.wear.core.StatePublication
import app.audiosilo.wear.core.SyncSchedule
import app.audiosilo.wear.core.UnauthorizedOrigin
import app.audiosilo.wear.core.WatchState
import app.audiosilo.wear.core.WatchStateBook
import app.audiosilo.wear.core.orNull
import app.audiosilo.wear.net.AddressRouter
import app.audiosilo.wear.net.ApiClient
import app.audiosilo.wear.net.BookWorker
import app.audiosilo.wear.net.ContinueListening
import app.audiosilo.wear.net.NoServer
import app.audiosilo.wear.net.SyncWorker
import app.audiosilo.wear.net.WorkRequests
import app.audiosilo.wear.playback.LoadedBook
import app.audiosilo.wear.playback.PlayerEngine
import app.audiosilo.wear.phone.PhoneLink
import app.audiosilo.wear.storage.ClockChangeReceiver
import app.audiosilo.wear.storage.DeviceIdentity
import app.audiosilo.wear.storage.Files
import app.audiosilo.wear.storage.KeystoreCipher
import app.audiosilo.wear.storage.PendingRevokes
import app.audiosilo.wear.storage.ReplacedSession
import app.audiosilo.wear.storage.SignInEnd
import app.audiosilo.wear.storage.StorageWait
import app.audiosilo.wear.storage.TokenStore
import java.io.File
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Another device's place offered for the loaded book (Jump / Stay). */
data class OfferPrompt(val ref: BookRef, val offer: PlaceOffer, val row: ProgressRow)

/** Stopping can append a final cut and save its place. Both copies must be forgotten afterwards. */
internal fun forgetDownloadedPlace(ref: BookRef, places: PlaceStore, outbox: Outbox, stopIfPlaying: () -> Unit) {
  stopIfPlaying()
  places.remove(ref)
  outbox.forgetPlace(ref)
}

/**
 * Remove a book's record and folder, and with them (`forget`, then its item) what is kept under
 * its ref. Not while the index is unread: that record is in memory alone, queued since, and the
 * item and place under its ref may be the copy the index names, which would rejoin with no item
 * to play. Only the record and its own fresh folder go then.
 */
internal fun removeDownload(ref: BookRef, downloads: DownloadIndex, files: Files, cancel: () -> Unit, forget: () -> Unit) {
  val read = downloads.reload()
  if (read) forget()
  cancel()
  // The record, then its files, under the index's lock: a run still going never makes the
  // folder again after (`DownloadIndex.whileKept`, fe#285).
  downloads.remove(ref) { r ->
    files.folder(r).deleteRecursively()
    if (read) files.item(ref).delete()
  }
}

/**
 * Forget every book (the account was left) and hand their folders to `delete`: all there are, told
 * apart under the index's lock, so none is a later account's however late it goes. An index that
 * can't be removed never keeps them, as it does from `dropOrphans`: their room may be what the
 * sign-out's removals wait for.
 */
internal fun removeDownloads(downloads: DownloadIndex, books: File, delete: (List<File>) -> Unit) {
  downloads.removeAll { delete(books.listFiles().orEmpty().toList()) }
}

/**
 * Whether a signed-out launch finds listening of an account that left: a kill cut its sign-out's
 * removals short (`accountFiles`: the outbox's own too). With none there is nothing to forget, and
 * no writes and no wait for them on the main thread (fe#459).
 */
internal fun listeningLeft(accountFiles: List<File>, outbox: Outbox): Boolean =
  outbox.hasAside || accountFiles.any { !JsonFile.gone(it) }

/**
 * An unread session or account cannot decide whether to show setup or allow this account to play.
 * The server file is only a cache of `GET /server` (`checkServer` writes it again): unread, it
 * counts as missing, so a file that never reads again cannot hold the watch on the waiting screen.
 */
internal fun restoredPhase(token: JsonLoad<String>, owner: JsonLoad<Account>, server: JsonLoad<ServerInfo>): AppModel.Phase {
  if (token == JsonLoad.Unreadable || owner == JsonLoad.Unreadable) return AppModel.Phase.StorageUnavailable
  if (token !is JsonLoad.Value || owner !is JsonLoad.Value) return AppModel.Phase.Setup(AppModel.SetupStatus.Waiting)
  val info = (server as? JsonLoad.Value)?.value
  return if (info != null && !info.supportsWatch) AppModel.Phase.TooOld(info.version) else AppModel.Phase.Ready
}

/**
 * The kept `/server` answer as a launch takes it: one an earlier build kept from another server now
 * at the address is not the account's (fe#552, `checkServer`'s rule), so it counts as missing.
 */
internal fun keptServerOf(owner: Account?, kept: JsonLoad<ServerInfo>): JsonLoad<ServerInfo> =
  if (kept is JsonLoad.Value && owner != null && !AddressPicker.isThisServer(kept.value, owner.serverId)) JsonLoad.Missing else kept

/**
 * Whether the listening a launch recovers from has been read (fe#505, fe#540): the places, acks
 * and sync state, the sent places, and the open span with the move a kill cut short. Until then
 * the launch waits rather than read one as empty and write over it (a lost span, a lost Removed
 * or Finished marker). The span files are read only at launch, by `SpanRecorder.recover`, so
 * their read is the gate's.
 */
internal fun listeningRead(files: Files, places: PlaceStore, acks: AckStore, outbox: Outbox): Boolean =
  places.loaded && acks.loaded && outbox.syncStateLoaded && outbox.sentPlacesLoaded && files.spanFiles.none(StorageWait::unreadable)

/**
 * Whether a phone message ends the wait for the storage (`AppModel.startOver`): a pair not past
 * `expires_at` and not the one taken last (`taken`, its receipt key). Anything else waits.
 */
internal fun startsOverWhileWaiting(m: PhoneMessage, now: Instant, taken: String?): Boolean =
  m is PhoneMessage.Pair && !m.message.expired(now) && !m.message.wasTaken(taken)

/** This pair is the one taken last (`taken`, the receipt key `signIn` stored). */
internal fun PairMessage.wasTaken(taken: String?): Boolean = receiptKey != null && receiptKey == taken

/**
 * A pair for the account already on disk signs in over it, keeping its listening, unless a
 * sign-out of it is still under way (fe#540): the emptied session (`signOutPending`), or a logout
 * recorded for the token still there, when both local markers failed. That sign-out's removals may
 * still be queued and would land after the new sign-in, deleting it, so the pair goes through
 * `forgetAccount`, which waits for them.
 */
internal fun signsInOverOwner(owner: Account, pair: PairMessage, signOutPending: Boolean, revokeRecorded: Boolean): Boolean =
  !signOutPending && !revokeRecorded && owner.accountId == pair.accountId

/**
 * The session a sign-in is about to write over or empty, recorded so it ends on its server (fe#555): a
 * Send again whose `GET /me` got no word, or one that did not open at launch (setup showed) and does now.
 * `owner`: the account kept on disk, whose session it is. Not a Replace's, which signs that account out
 * itself (`leaveAccount`), and never the token now kept (`issued`).
 */
internal fun replacedSession(change: AccountChange, session: JsonLoad<String>, owner: JsonLoad<Account>, issued: String): ReplacedSession? =
  if (change == AccountChange.Replace || session !is JsonLoad.Value || session.value == issued || owner !is JsonLoad.Value) null
  else ReplacedSession(owner.value, session.value)

class AppModel private constructor(private val context: Context) {
  sealed interface SetupStatus {
    /** Nothing received yet: "Open AudioSilo on your phone". */
    data object Waiting : SetupStatus

    data object SigningIn : SetupStatus

    /** The pairing token was past `expires_at`: "Send again from your phone". */
    data object Expired : SetupStatus

    data class Failed(val message: String) : SetupStatus
  }

  sealed interface Phase {
    data object StorageUnavailable : Phase

    data class Setup(val status: SetupStatus) : Phase

    /** The server lacks `listening_sync` or the watch rendition (needs 2.6 or later, with ffmpeg). */
    data class TooOld(val version: String?) : Phase

    data object Ready : Phase
  }

  /** A pair message for another account, on Home until it is settled (decision 3's sign-out rule). */
  sealed interface PendingReplace {
    /** Listening waited when it came: sync it (or discard it), then switch, or keep this account. */
    data object Waiting : PendingReplace

    /** Signing in to the other account. */
    data object Switching : PendingReplace

    /** It did not happen (an expired sign-in, a refusal, no answer): why, in plain words. */
    data class Failed(val message: String) : PendingReplace
  }

  val files = Files(context)
  private val tokens = TokenStore(files.session, KeystoreCipher())
  private val revokes =
    PendingRevokes(
      files.pendingRevokes,
      KeystoreCipher("audiosilo.revokes"),
      boot = { PendingRevokes.bootId(context) },
      waiting = { ClockChangeReceiver.enable(context, it) },
    )
  val deviceId: String = DeviceIdentity.deviceId(files.deviceIdFile)
  /** Durable: it names whose listening a launch recovers and which token it sends (`startSession`). */
  private val accountFile = JsonFile(files.account, Account.serializer(), durable = true)
  private val serverFile = JsonFile(files.server, ServerInfo.serializer())

  /** The model's own work: the main thread, so the screens' flows change where they read them. */
  val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

  val router = AddressRouter(scope, AddressRouter.SINCE_BOOT, patient = { ApiClient.patientProbe(it) }) { ApiClient.probeServer(it) }
  val downloads = DownloadIndex(files.downloadsIndex)
  val library = ContinueListening(files) { ref, fresh ->
    downloads.update(ref) { it.withTitle(fresh) }?.let(engine::refreshTitle)
  }

  /**
   * The listening's durable files (outbox, open span, places), and the acks and sync state whose
   * order against them matters, are written off the main looper, in order.
   */
  private val durable = DurableWriter()
  val acks = AckStore(files.acks, durable)
  val outbox =
    Outbox(files.root, acks, deviceId, writer = durable, sentPlacesFile = files.sentPlaces)
  private val held = HeldBooks(files.heldBooks) { book ->
    book.accountId == _account.value?.accountId && downloads.record(book.ref)?.state == WatchStateBook.State.READY
  }
  val places = PlaceStore(files.places, durable)

  /** Closed spans go into the outbox, then a send is scheduled (SyncSchedule's SPAN_CLOSED). */
  val spans =
    SpanRecorder(
      FileSpanStore(files.openSpan, files.openSpanMove, durable),
      acks,
      emit = { events ->
        outbox.append(events)
        // Posted, not run inside the recorder's own call (a cut opens the next span after this).
        scope.launch(Dispatchers.Main) { schedule(SyncSchedule.Trigger.SPAN_CLOSED) }
      },
      // The places a close or a move keeps, written in the files' order (fe#285).
      keepPlace = { ref, place -> places.set(ref, place) },
      // Each span knows the resume record it follows (fe#460).
      mark = outbox::mark,
    )
  val engine = PlayerEngine(context, spans, places)
  /** Per account: signing out starts a new one (`forgetAccount`). */
  private var offers = OfferThrottle()

  /** What `watch-state` the phone is owed (PhoneLink puts it). */
  val statePublication = StatePublication()

  /** Told each `watch-state` that is news (PhoneLink puts it). */
  @Volatile var onState: ((WatchState) -> Unit)? = null

  private val _account = MutableStateFlow<Account?>(null)
  val account: StateFlow<Account?> = _account.asStateFlow()

  private val _server = MutableStateFlow<ServerInfo?>(null)
  val server: StateFlow<ServerInfo?> = _server.asStateFlow()

  private val _phase = MutableStateFlow<Phase>(Phase.Setup(SetupStatus.Waiting))
  val phase: StateFlow<Phase> = _phase.asStateFlow()

  private val _pendingReplace = MutableStateFlow<PendingReplace?>(null)
  val pendingReplace: StateFlow<PendingReplace?> = _pendingReplace.asStateFlow()

  /** What `held` holds, for the screens (`publishState` keeps it current). */
  private val _heldBooks = MutableStateFlow<List<HeldBook>>(emptyList())
  val heldBooks: StateFlow<List<HeldBook>> = _heldBooks.asStateFlow()

  /** Bumped whenever the outbox changes (the replace card's count). */
  private val _syncRevision = MutableStateFlow(0)
  val syncRevision: StateFlow<Int> = _syncRevision.asStateFlow()

  private val _unsent = MutableStateFlow(outbox.unsentCount)
  val unsent: StateFlow<Int> = _unsent.asStateFlow()

  /** In front now (written on the main thread; the workers and PhoneLink read the model from theirs). */
  @Volatile private var inForeground = false

  /** A send runs now (Sync now shows it). */
  private val _syncing = MutableStateFlow(false)
  val syncing: StateFlow<Boolean> = _syncing.asStateFlow()

  /** Another device's place to offer for the loaded book. */
  private val _offerPrompt = MutableStateFlow<OfferPrompt?>(null)
  val offerPrompt: StateFlow<OfferPrompt?> = _offerPrompt.asStateFlow()

  /** The newest ask to play: one still pulling its row when another came goes no further. */
  private var playGeneration = 0

  /** Whether the backstop is scheduled, as far as this process knows (null: not asked yet). */
  private var backstopOn: Boolean? = null
  private var storageRetry: Job? = null
  private var frontRevokes: Job? = null

  /** Waiting for the storage to read (fe#505): its count toward Start over, and the retries. */
  private val storageWait = StorageWait(files.storageGate)
  private var storageLoop: Job? = null

  private val _canStartOver = MutableStateFlow(false)
  /** The storage has stayed unreadable long enough for the waiting screen to offer Start over. */
  val canStartOver: StateFlow<Boolean> = _canStartOver.asStateFlow()

  /** Whether an expedite enqueues a worker run (once per run, after any run going, or replacing a failed chain). */
  private val expedites = ExpediteGate()

  /** The pair message a blocked replace waits on. */
  private var pendingPair: PairMessage? = null
  @Volatile private var unsettledPair: PairMessage? = null
  /**
   * A replace the listener confirmed with Discard whose exchange got no answer: the next attempt
   * (PhoneLink reads the item again) keeps that choice instead of asking again.
   */
  @Volatile private var discardingPair: PairMessage? = null

  /**
   * The pairing token whose POST lost its answer at some address (`AddressPicker.postMaybeUsed`): the
   * server may have used it, so no later attempt with it (the retained pair read again) falls back to
   * the http home.
   */
  @Volatile private var maybeUsedToken: String? = null
  /** The events waiting when that Discard was chosen (`AccountRules.keepsDiscard`). */
  @Volatile private var discardingEvents: Set<String> = emptySet()
  private val receipts = context.getSharedPreferences("audiosilo.watch.pairReceipts", Context.MODE_PRIVATE)

  private fun settlePair(pair: PairMessage, refused: Boolean) {
    unsettledPair = null
    if (discardingPair == pair) discardingPair = null
    val key = pair.receiptKey ?: return
    val receipt = receipts.edit().putString("taken", key).putString("received_pair_id", pair.pairId)
    if (refused && pair.pairId != null) receipt.putString("rejected_pair_id", pair.pairId)
    receipt.apply()
    publishState()
  }

  /** The phone's messages, handled one at a time in the order they came (`receive`). */
  private val inbox = Channel<suspend () -> Unit>(Channel.UNLIMITED)
  private var retryTimer: Job? = null

  init {
    // A fresh proof after Continue listening got no answer: read again while the app is in front
    // (`ContinueListening.reachedServer`), so its rows and note say what the server holds now. Posted,
    // after the pick moves so the read uses its proven base. Later proofs respect a failed read's backoff.
    router.onProof = {
      scope.launch(Dispatchers.Main) {
        val a = _account.value ?: return@launch
        val base = router.tokenBase(a) ?: return@launch
        if (inForeground && _phase.value == Phase.Ready && library.reachedServer()) {
          library.refresh(afterProof = true) { tokenClient(a, base) }
        }
      }
    }
    outbox.onChange = {
      // Read and set under one lock: a worker's answer and a span closed on the main thread can
      // both call this, and a stale count written last would leave the sign-out wait stuck.
      synchronized(_unsent) { _unsent.value = outbox.unsentCount }
      _syncRevision.value += 1
      publishState()
    }
    outbox.onAnswer = { rows, held -> scope.launch { checkOffer(rows, held) } }
    outbox.takesStay = { takesStay }
    // A refused `stay` went again as a `jump`: the flag the watch kept is asked again.
    outbox.onStayRefused = { scope.launch { checkServer() } }
    engine.reachable = { !outbox.lastFlushFailed }
    engine.onPickedUp = { scope.launch { reconcileLoaded() } }
    scope.launch {
      for (work in inbox) {
        // A turn that throws (`replace` queues its own, outside `serially`) must not end the
        // inbox: every later pair, book and remove would wait on it for good.
        try {
          work()
        } catch (e: CancellationException) {
          throw e
        } catch (e: Exception) {
          Log.w("AudioSiloInbox", "phone message turn failed", e)
        }
      }
    }
    if (!restoreSession()) {
      storageWait.stillWaiting()
      storageLoop =
        scope.launch {
          while (true) {
            delay(5_000)
            if (restoreSession()) break
            // Only while a file does not read: a wait on a sign-out's removals has nothing to move.
            _canStartOver.value = storageWait.stillWaiting() && storageWait.blocked()
          }
          storageRead()
        }
    }
    retryRevokes()
    watchNetwork()
    // Held across a kill: aged, and queued if a sign-in finished just before it.
    releaseHeld()
    dropOrphans()
    // The launch's publish (the flow's first value), then each move of a book's stage, or of
    // whether the index was saved: news for the phone (its Preparing and Downloading rows),
    // whoever moved it, a BookWorker run with the app closed too, as this model is the process's.
    scope.launch {
      downloads.news.collectLatest {
        publishState()
        var failures = 0
        while (downloads.loaded && !downloads.saved) {
          delay(DurableWriter.retryDelayMs(++failures))
          withContext(Dispatchers.IO) { downloads.retrySave() }
        }
      }
    }
  }

  /** False while the storage waits (`Phase.StorageUnavailable`): the launch's loop reads again. */
  private fun restoreSession(): Boolean {
    val session = tokens.load()
    val token = (session as? JsonLoad.Value)?.value
    val storedAccount = accountFile.load()
    val owner = (storedAccount as? JsonLoad.Value)?.value
    val account = owner.takeIf { token != null }
    val keptServer = keptServerOf(owner, serverFile.load())
    val revokeRecorded = revokeRecorded(session)
    val leaving = tokens.signOutPending || revokeRecorded || (token != null && storedAccount == JsonLoad.Missing)
    val phase = restoredPhase(session, storedAccount, keptServer)
    // Don't resume at zero, repeat an answered offer or recover a span against unknown listening.
    if (phase == Phase.StorageUnavailable || (!leaving && owner != null && !listeningRead(files, places, acks, outbox))) {
      _phase.value = Phase.StorageUnavailable
      return false
    }
    _account.value = account
    _server.value = (keptServer as? JsonLoad.Value)?.value
    _phase.value = if (leaving) Phase.StorageUnavailable else phase
    // A span a kill left open goes into the outbox before anything else (sent at launch, or by the
    // worker when this start is a background one), and its place, newer than the saved one when the
    // kill came between two saves (the 5 s tick keeps the place in memory only), becomes the book's
    // before the span leaves its file. Its own event, when the last process kept it, ends it.
    if (leaving) {
      forgetAccount(revokeRecorded, launching = true)
      _phase.value = if (_account.value == null) Phase.Setup(SetupStatus.Waiting) else Phase.StorageUnavailable
    } else if (owner != null) {
      outbox.recoverListening(owner.accountId, places, spans)
    } else if (storedAccount == JsonLoad.Missing) {
      // A kill can interrupt sign-out's removals. Nobody owns this listening any more.
      if (listeningLeft(accountFiles(), outbox)) forgetListening()
    }
    return _phase.value != Phase.StorageUnavailable
  }

  /** The storage read at last (or was set aside): what the launch skipped while it waited. */
  private fun storageRead() {
    storageWait.ended()
    _canStartOver.value = false
    releaseHeld()
    dropOrphans()
    publishState()
    PhoneLink.refresh(context)
    if (inForeground) becameActive() else retryRevokes()
  }

  /**
   * The waiting screen's Start over, and a fresh pair while it waits: the files that still do not
   * read are moved aside (`StorageWait`, never deleted) and the watch goes on as if they were
   * missing (setup, or the pair's sign-in). True once the wait is over. A file that reads again
   * meanwhile is used.
   */
  fun startOver(): Boolean {
    if (_phase.value != Phase.StorageUnavailable) return true
    // Held from a pending sign-outs pass: the session file can be out of its place for a moment.
    tokens.holding { storageWait.setAside() }
    if (!restoreSession()) return false
    storageLoop?.cancel()
    storageLoop = null
    storageRead()
    return true
  }

  /** A logout is recorded for the session's token: its sign-out is under way (`restoreSession`'s `leaving`). */
  private fun revokeRecorded(session: JsonLoad<String>): Boolean = (session as? JsonLoad.Value)?.value?.let(revokes::contains) == true

  /**
   * A pass over the pending sign-outs: at launch, on coming to the foreground, on a network, after a
   * sign-out, and when the wall clock is set ([clockSet]). In front, what it leaves is tried again from
   * the first wait on (`PendingRevokes.retryInFront`).
   */
  private fun retryRevokes() {
    scope.launch(Dispatchers.IO) { revokes.retry(tokens::load) }
    frontRevokes?.cancel()
    frontRevokes = if (inForeground) scope.launch(Dispatchers.IO) { revokes.retryInFront(tokens::load, ::online) } else null
  }

  private fun online(): Boolean = context.getSystemService(ConnectivityManager::class.java)?.activeNetwork != null

  /**
   * The wall clock was set (`ClockChangeReceiver`, fe#555): the pending sign-outs' write times move
   * on to it at once (`PendingRevokes.reanchor`, the job returned, which needs no network), then a
   * pass as on a network, which may take its probes' time and is not waited for.
   */
  internal fun clockSet(): Job {
    val moved = scope.launch(Dispatchers.IO) { revokes.reanchor() }
    retryRevokes()
    return moved
  }

  /** The session token, null when signed out (or it no longer opens). */
  fun token(): String? = tokens.token()

  /**
   * The client for the account's address, with its token, after waiting for the pick when no address
   * is proven for the token yet: each is asked first with no token, so a Refresh, a pull before play,
   * a flush or a sign-in's `GET /me` never sends it to an address that does not answer as this server
   * (fe#519, fe#560). Null when none does (as offline), and when signed out or switched meanwhile.
   */
  suspend fun provenClient(): ApiClient? {
    val a = _account.value ?: return null
    val base = router.proven(a) { inForeground } ?: return null
    return if (isSession(a)) tokenClient(a, base) else null
  }

  /**
   * [provenClient], or why there is none: a sign-in proxy that turns even the tokenless ask away says
   * so (fe#499), anything else is no answer. Null once signed out.
   */
  suspend fun serverClient(): ApiClient? {
    val a = _account.value ?: return null
    provenClient()?.let { return it }
    // Signed in again meanwhile: that session's answer.
    if (!isSession(a)) return serverClient()
    throw ApiClient.whyNoAnswer(router.base(a), _server.value?.marksUnauthorized)
  }

  /** A background sync picks its own address. */
  private suspend fun tokenlessPick(a: Account): String? =
    AddressPicker.pick(a.serverUrl, a.addresses, a.serverId, patient = { ApiClient.patientProbe(it) }) { ApiClient.probeServer(it) }

  /** Whether `a` is still the session signed in (not signed out, switched or signed in again). */
  fun isSession(a: Account): Boolean = _account.value?.sameSignIn(a) == true

  /**
   * The kept session's client; `base` has answered as `a`'s server, and sends while `holds` (the router's
   * proof of it, asked and told on the main thread, which its pick lives on) and `a` is signed in.
   */
  private fun tokenClient(a: Account, base: String, holds: () -> Boolean = { router.holds(base) }): ApiClient? {
    val token = tokens.token() ?: return null
    return ApiClient(
      base,
      token,
      marksUnauthorized = _server.value?.marksUnauthorized,
      serverId = a.serverId,
      holds = { withContext(Dispatchers.Main.immediate) { holds() } },
      signedIn = { isSession(a) },
    ) {
      withContext(Dispatchers.Main.immediate) { router.disproved(it) }
    }
  }

  // Life cycle

  /** Launch and every return to the foreground. */
  fun becameActive() {
    inForeground = true
    if (_phase.value == Phase.StorageUnavailable) return
    retryRevokes()
    downloads.reload()
    releaseHeld()
    val a = _account.value ?: return
    router.startRechecks { _account.value }
    retryTimer?.cancel()
    retryTimer =
      scope.launch {
        while (isActive) {
          delay(RETRY_INTERVAL_MS)
          if (SyncSchedule.foregroundTimer(outbox.unsentCount, inForeground) && !_syncing.value) flush()
        }
      }
    scope.launch {
      router.repick(a)
      checkServer()
      refreshAddresses(a)
      // Before the gate: a server without the watch rendition still takes the listening.
      flush()
      if (_phase.value != Phase.Ready) return@launch
      // Books that stopped short (a worker given up, a reboot) carry on.
      for (r in downloads.records.value) {
        if (r.state != WatchStateBook.State.READY && r.state != WatchStateBook.State.FAILED) BookWorker.enqueue(context, r.ref)
      }
      // A book loaded and not playing: another device may have moved it on (an offer only).
      if (inForeground && !engine.isPlaying) reconcileLoaded()
      if (isSession(a)) library.refresh { serverClient() }
    }
  }

  /** Wait for the regular recheck when one is due. Only the paired-only pick needs renewal on demand. */
  suspend fun retryContinue() {
    val a = _account.value ?: return
    ContinueOrder.retry(needed = { inForeground && isSession(a) && library.problem.value == ContinueOrder.CANT_REACH }) {
      // The account as it is now: its addresses may have moved since the wait began (`keep`).
      val now = _account.value
      if (!library.loading.value && now != null && router.canRetryContinue(now)) {
        library.refresh(afterProof = true) { provenClient() }
      }
    }
  }

  fun wentToBackground() {
    inForeground = false
    router.stopRechecks()
    retryTimer?.cancel()
    retryTimer = null
    frontRevokes?.cancel()
    _account.value?.let { router.leaveHome(it) }
    // Sync v2: the playing span is cut, then the SyncWorker takes what waits.
    engine.cutForBackground()
    schedule(SyncSchedule.Trigger.BACKGROUND)
  }

  /** Connectivity can return after sign-out, including while this process is in the background. */
  private fun watchNetwork() {
    val cm = context.getSystemService(ConnectivityManager::class.java) ?: return
    val cb =
      object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
          scope.launch {
            retryRevokes()
            if (inForeground) schedule(SyncSchedule.Trigger.NETWORK)
          }
        }
      }
    try {
      cm.registerDefaultNetworkCallback(cb)
    } catch (_: Exception) {}
  }

  /** Ask the server whether it can serve the watch (kept for offline launches). */
  suspend fun checkServer() {
    val a = _account.value ?: return
    val base = router.base(a)
    val asked = AddressRouter.SINCE_BOOT()
    val (info, answered) = orNull { ApiClient(base, null).serverAnswer() } ?: return
    if (!isSession(a) || !router.acceptsServerInfo(info, a.serverId, base, answered, asked)) return
    _server.value = info
    serverFile.write(info)
    _phase.value = if (info.supportsWatch) Phase.Ready else Phase.TooOld(info.version)
    // A server that was too old may serve the watch now.
    releaseHeld()
  }

  /**
   * Keep what the server says its addresses are now (the phone's `refreshAddresses`): one moved
   * since the pairing would otherwise go on failing here. Quiet on any failure.
   */
  private suspend fun refreshAddresses(a: Account) {
    if (_server.value?.capabilities?.addresses != true) return
    // Where the pick that came first proved an address (nothing answered: not asked again for this).
    val base = router.tokenBase(a) ?: return
    val api = tokenClient(a, base) ?: return
    val fresh = orNull { api.addresses() } ?: return
    keep(a) { it.copy(addresses = AddressPicker.merge(it.addresses, fresh)) }
  }

  /** One change to the kept account at a time (`keep`): each starts from what the last one left. */
  private val keeping = Mutex()

  /**
   * Change the signed-in account, while it is still the sign-in [session]: saved only on a change, and
   * off the main thread (its write is synced). New addresses (or a new paired URL, a Send again's) are
   * picked among at once, but not in the background: leaving home dropped the home pick, and no probe
   * runs there. False when it was not kept (no room, or signed out meanwhile).
   */
  private suspend fun keep(session: Account, change: (Account) -> Account): Boolean =
    keeping.withLock {
      val old = _account.value?.takeIf { isSession(session) } ?: return false
      val next = change(old)
      if (next == old) return true
      if (!withContext(Dispatchers.IO) { tokens.keepAccount(next, accountFile) }) return false
      if (!isSession(session)) return false
      _account.value = next
      if (inForeground && (next.addresses != old.addresses || next.serverUrl != old.serverUrl)) router.repick(next)
      true
    }

  /**
   * Whether what waits can be sent. The listening needs only Sync v2: a server without the watch
   * rendition still takes it, so it is not held until it is discarded.
   */
  private val canSync: Boolean
    get() = _account.value != null && (_phase.value == Phase.Ready || _server.value?.capabilities?.listeningSync == true)

  /** What one trigger does (SyncSchedule): send from the app, or hand it to the worker, and the backstop. */
  private fun schedule(trigger: SyncSchedule.Trigger) {
    if (!canSync) return
    val plan = SyncSchedule.plan(trigger, outbox.unsentCount, inForeground)
    if (plan.flushNow) scope.launch { flush() }
    if (plan.expedite) expedite()
    setBackstop(plan.backstop)
  }

  /** Enqueue the expedited worker unless a run waiting to start sends this too (`ExpediteGate`). */
  private fun expedite(replaced: Int = 0) {
    val ask = UUID.randomUUID().toString()
    val how = expedites.ask(ask) ?: return
    SyncWorker.expedite(context, ask, how, replaced)
  }

  private fun setBackstop(on: Boolean) {
    if (backstopOn == on) return
    backstopOn = on
    SyncWorker.backstop(context, on)
  }

  /** Send what waits from the app (the foreground's triggers and Sync now). */
  suspend fun flush() {
    if (!canSync || outbox.unsentCount == 0) return
    // Syncing from the wait for a launch's pick on: Sync now says so, and the retry timer waits.
    _syncing.value = true
    try {
      val a = _account.value ?: return
      val api = provenClient()
      if (!isSession(a)) return
      // No address answered as the account's server: a failed attempt, as offline.
      outbox.flush(api ?: NoServer)
    } finally {
      _syncing.value = false
    }
    setBackstop(outbox.unsentCount > 0)
    publishState()
  }

  /**
   * The SyncWorker's run (decision 9): its own address pick, the tokenless probe allowed (so home
   * works in the background too), then the outbox, whose body is built now with a fresh `sent_at`.
   * Flushed again while spans close meanwhile, a few rounds at most.
   */
  suspend fun syncInBackground(ask: String?): SyncSchedule.Outcome {
    // From here this run reads the outbox: a span closed later enqueues a run after it. Only for
    // the run the gate waits on: the backstop's (no ask) or a retry's would let a second one be
    // appended behind the one still waiting (fe#411).
    expedites.started(ask)
    if (_phase.value == Phase.StorageUnavailable) return SyncSchedule.Outcome.RETRY
    val a = _account.value
    if (!canSync || a == null || tokens.token() == null) {
      setBackstop(false)
      return SyncSchedule.outcome(false, outbox.unsentCount, outbox.lastFlushFailed)
    }
    if (outbox.unsentCount > 0) {
      // In the foreground, the app's pick (waited for while it asks who answers).
      val inApp = inForeground
      val asked = AddressRouter.SINCE_BOOT()
      val base = if (inApp) router.proven(a) { inForeground } else tokenlessPick(a)
      // Signed out or switched while it picked: this account's token goes nowhere now.
      if (_account.value?.accountId != a.accountId) return SyncSchedule.Outcome.DONE
      // Signed in again while it picked: with the new token, from the start. A flush here would end as
      // offline, and end one the app makes meanwhile (`Outbox.flush` goes on with the last call's server).
      if (!isSession(a)) return SyncSchedule.Outcome.RETRY
      // No address answered as this server: a failed attempt, as offline. The next run picks.
      val api = base?.let { tokenClient(a, it) { if (inApp) router.holds(it) else !AddressRouter.aged(asked) } } ?: NoServer
      _syncing.value = true
      try {
        for (round in 1..SyncSchedule.WORKER_ROUNDS) {
          if (!isSession(a)) break
          outbox.flush(api)
          if (outbox.unsentCount == 0 || outbox.lastFlushFailed) break
        }
      } finally {
        _syncing.value = false
      }
    }
    setBackstop(outbox.unsentCount > 0)
    publishState()
    return SyncSchedule.outcome(canSync, outbox.unsentCount, outbox.lastFlushFailed)
  }

  /**
   * A SyncWorker run threw (`ask` its ask, null for the backstop's; `replaced` how many replacements
   * in a row it was): the runs appended after it fail with it, so while events wait a new chain
   * takes their place now, not one appended to the failing chain (fe#414).
   */
  fun syncRunFailed(ask: String?, replaced: Int) {
    if (!expedites.failed(ask)) return
    if (canSync && SyncSchedule.replaceFailed(replaced, outbox.unsentCount)) expedite(replaced + 1)
  }

  /** The ask whose expedited run waits to start (`ExpediteGate`), null when none does. */
  fun waitingSyncAsk(): String? = expedites.waitingAsk()

  /** WorkManager holds no expedited run still to finish: `ask`'s will never start (`ExpediteGate.lost`). */
  fun syncAskLost(ask: String) = expedites.lost(ask)

  /**
   * A WorkManager task failed outside our enqueue, or it refused a sync request for good (fe#459):
   * neither the gate's ask nor the backstop can be taken as scheduled. Check what the current
   * account still needs, a little later.
   */
  internal fun askSyncAgain() {
    if (storageRetry?.isActive == true) return
    storageRetry = scope.launch {
      delay(WorkRequests.RETRY_MS)
      expedites.unscheduled()
      backstopOn = null
      schedule(SyncSchedule.Trigger.TIMER)
    }
  }

  // Playing

  /**
   * Play a book on the watch: pull its row first (a few seconds at most), resume by the Core rule,
   * and offer another device's place when that rule keeps this one. With no answer, the server's
   * place kept for it stands in (Continue listening's last read, or the one read when its download
   * started), so an in-progress book never opens at 0 offline.
   */
  suspend fun play(record: DownloadRecord) {
    if (record.state != WatchStateBook.State.READY || _pendingReplace.value == PendingReplace.Switching) return
    val who = _account.value?.accountId ?: return
    playGeneration += 1
    val mine = playGeneration
    if (engine.loadedBook == record.ref) {
      engine.play()
      return
    }
    val cache = files.loadItem(record.ref) ?: return
    val timeline = cache.timeline
    val byPath = record.files.associateBy { it.path }
    val local = timeline.files.mapNotNull { f -> byPath[f.path]?.let { File(files.folder(record), it.local) } }
    if (local.isEmpty() || local.size != timeline.files.size) return
    // Null once this play no longer stands: asked to play something else (or the same book again), a
    // switch or a sign-out, or the book removed meanwhile.
    fun standing(): DownloadRecord? =
      downloads.record(record.ref)?.takeIf {
        mine == playGeneration &&
          _account.value?.accountId == who &&
          _pendingReplace.value != PendingReplace.Switching &&
          it.state == WatchStateBook.State.READY
      }
    val pulled = pull(record.ref)
    val current = standing() ?: return
    val row =
      when (pulled) {
        is Pulled.Answered -> pulled.row
        Pulled.NoAnswer -> listOfNotNull(library.keptPlace(record.ref), cache.serverPlace).maxByOrNull { it.version }
      }
    val kept = places.place(record.ref)
    val skew = outbox.state.clockSkewMs ?: 0.0
    val plan =
      Resume.plan(
        kept,
        row,
        deviceId,
        acks.ackVersion(record.ref),
        timeline,
        waiting = outbox.events.filter { it.ref == record.ref },
        clockSkewMs = skew,
      )
    if (plan.tookRow && row != null) {
      if (row.finished) {
        // On the disk before the acknowledgement below, without holding the screen for it (fe#459).
        outbox.forgetPlaceOffMain(record.ref)
        if (standing() == null) return
      } else if (row.deviceId == deviceId) {
        LocalPlace.taken(row, skew, Instant.now())?.let { places.set(record.ref, it) }
      }
      acks.ackResume(row)
    }
    engine.load(LoadedBook(record.ref, current.title, current.author, timeline, local), plan, Resume.savedSpeed(plan, kept, row))
    // Offered only from the server's answer, never from a kept place; as this play's (it is asked
    // just below), so its own held spans do not offer the place again (the phone asks the play first).
    if (!plan.tookRow && pulled is Pulled.Answered && pulled.row != null) checkOffer(listOf(pulled.row), playAsked = true)
    engine.play()
  }

  /** Start `play` in the model's scope (a screen left meanwhile does not cut it short). */
  fun startPlay(record: DownloadRecord): Job = scope.launch { play(record) }

  /** What the pull before play got: the server's answer (maybe no row at all), or none. */
  private sealed interface Pulled {
    data class Answered(val row: ProgressRow?) : Pulled

    data object NoAnswer : Pulled
  }

  private suspend fun pull(ref: BookRef): Pulled {
    if (_account.value == null) return Pulled.NoAnswer
    return withTimeoutOrNull(PULL_TIMEOUT_MS) {
      // The wait for a launch's pick counts against the timeout too.
      val api = provenClient() ?: return@withTimeoutOrNull Pulled.NoAnswer
      orNull { Pulled.Answered(api.progress(ref)) }
    } ?: Pulled.NoAnswer
  }

  /**
   * Ask the server about the loaded book, which plays from the engine's place with no pull of its
   * own: on coming to the foreground while it is not playing, and when it plays again after a long
   * pause. Offers only, never moves it.
   */
  private suspend fun reconcileLoaded() {
    val ref = engine.loadedBook ?: return
    val pulled = pull(ref)
    if (pulled is Pulled.Answered && pulled.row != null && engine.loadedBook == ref) checkOffer(listOf(pulled.row))
  }

  /**
   * Offer another device's place for the loaded book (Offers.offerOf + the throttles,
   * `OfferThrottle.offer`): again after a new play or move when the answer held this watch's listen
   * on it, at once when it held this watch's Stay (`held`); not over the speaker question.
   * `playAsked`: a play is asked for right after (the pull before play), counted as this offer's,
   * so only a later play or move offers it again.
   */
  private fun checkOffer(rows: List<ProgressRow>, held: Map<BookRef, HeldListen> = emptyMap(), playAsked: Boolean = false) {
    val ref = engine.loadedBook ?: return
    if (_offerPrompt.value != null || engine.state.value.speakerPrompt) return
    val row = rows.firstOrNull { it.ref == ref } ?: return
    val local = if (playAsked) engine.localMoves.askingPlay() else engine.localMoves
    val offer =
      offers.offer(row, ref, deviceId, acks.ackVersion(ref), engine.currentPosition, acks.answered(ref), acks.ignored(ref),
                   held[ref], local, Instant.now()) ?: return
    _offerPrompt.value = OfferPrompt(ref, offer, row)
  }

  /**
   * Jump: move to the offered place (acknowledging the row). Acknowledged in memory once the span
   * the move ends is closed, on the version it was heard on, and before the move's own (on the
   * row's: `SpanRecorder.move`'s `acknowledge`), and written after the move (fe#285): a kill
   * between the two leaves the move without its acknowledgement (the watch is at the offered place,
   * or is offered it again), never the acknowledgement without the move (the old place resumed on
   * the other device's version, which sends that place back).
   */
  fun jump(p: OfferPrompt) {
    _offerPrompt.value = null
    if (engine.loadedBook != p.ref) {
      acks.answerOffer(p.ref, p.row, p.offer.key)
      return
    }
    engine.seek(p.offer.position, ListeningStart.JUMP) { acks.answerOffer(p.ref, p.row, p.offer.key, save = false) }
    acks.save()
  }

  /**
   * Stay: this place stands (acknowledged), sent at once as a Stay span (`stay` on a
   * `listening_stay` server, else `jump`).
   */
  fun stay(p: OfferPrompt) {
    acks.answerOffer(p.ref, p.row, p.offer.key)
    offers.stayed(p.offer, p.ref, engine.localMoves)
    _offerPrompt.value = null
    if (engine.loadedBook == p.ref) engine.stay(takesStay)
  }

  /** Whether the server takes a `stay` span (`listening_stay`; unknown: no). */
  private val takesStay: Boolean
    get() = _server.value?.capabilities?.listeningStay == true

  /** The offer closed with neither (swiped away): not offered again, nothing acknowledged. */
  fun ignore(p: OfferPrompt) {
    acks.ignoreOffer(p.ref, p.offer.key)
    _offerPrompt.value = null
  }

  // Books

  /** The Download button (and Try again): queue the book and start its worker. */
  fun download(row: ContinueRow) {
    queue(row.ref, row.title, row.author, sentAt = null)
  }

  /** Queue a book's record and start its worker; `sentAt` is the phone's, for a book it sent. */
  private fun queue(ref: BookRef, title: String, author: String?, sentAt: Instant?) {
    if (downloads.enqueue(ref, title, author, Instant.now(), sentAt)) BookWorker.enqueue(context, ref)
  }

  /** Q3: the listener chose the phone's connection (slow) for this book. */
  fun useSlowConnection(ref: BookRef) {
    downloads.update(ref) { it.copy(slow = true, waitingForWifi = false, message = null) } ?: return
    BookWorker.enqueue(context, ref, restart = true)
  }

  /** Remove a book from the watch: its work, its files, its item and its record. */
  fun removeBook(ref: BookRef) {
    downloads.record(ref) ?: return
    removeDownload(ref, downloads, files, cancel = { BookWorker.cancel(context, ref) }) {
      // Removing the playing book stops it and closes its span first (decision 3).
      forgetDownloadedPlace(ref, places, outbox) { if (engine.loadedBook == ref) engine.stop() }
      if (_offerPrompt.value?.ref == ref) _offerPrompt.value = null
    }
  }

  /**
   * Remove every book (the account was left). No per-book cleanup: `forgetAccount` has stopped
   * the player and clears the places and the offer, so a durable write per book would only lengthen
   * the sign-out's drain on the main thread. The files go at once, as the removals and the next
   * sign-in need their room on a full disk; at a launch that finishes a sign-out (`launching`) they
   * go off the main thread: here gigabytes would hold the first frame (fe#459).
   */
  private fun removeAllBooks(launching: Boolean) {
    BookWorker.cancelAll(context)
    removeDownloads(downloads, files.books) { folders ->
      if (launching) scope.launch(Dispatchers.IO) { folders.forEach { it.deleteRecursively() } }
      else folders.forEach { it.deleteRecursively() }
    }
  }

  /** Book folders no record names go, off the main thread (a kill inside a removal left them). */
  private fun dropOrphans() {
    scope.launch(Dispatchers.IO) { downloads.dropOrphans(files.books) }
  }

  // Messages from the phone

  /**
   * One of the phone's messages (PhoneLink's entry point), handled one at a time in
   * the order they came: a `book` that follows its `pair` is handled once that sign-in is done.
   * Returns true when the caller can acknowledge the item. A Remove against an unread index or
   * held-books file stays in the Data Layer for the next sweep.
   */
  suspend fun receive(m: PhoneMessage): Boolean {
    if (_phase.value == Phase.StorageUnavailable) {
      // A fresh pair is the listener asking to sign in: the files that do not read go aside.
      if (!(startsOverWhileWaiting(m, Instant.now(), receipts.getString("taken", null)) && serially { startOver() })) return false
    }
    when (m) {
      is PhoneMessage.Pair -> return serially { signIn(m.message) }
      is PhoneMessage.Book -> {
        // On disk now, not when its turn comes: a sign-in ahead of it can take a while, and the
        // phone has said "Sent", so a kill meanwhile must not lose it.
        held.hold(m.message, Instant.now())
        publishState()
        serially { releaseHeld() }
      }
      is PhoneMessage.Remove -> {
        // Its held row must be in memory: one read later would bring the book back.
        if (!downloads.reload() || !held.reload()) return false
        val ticket = held.noteRemove(m.message)
        serially { remove(ticket) }
      }
    }
    return true
  }

  /** Give `work` its turn in the inbox and wait until that turn is over. */
  private suspend fun <T> serially(work: suspend () -> T): T {
    val done = CompletableDeferred<T>()
    inbox.send {
      // Every failure reaches the caller, which would otherwise wait forever, and the inbox goes on.
      try {
        done.complete(work())
      } catch (e: Throwable) {
        done.completeExceptionally(e)
      }
    }
    return done.await()
  }

  /**
   * A `remove`'s turn: the same path as removing by hand. Refused for any account but this one
   * (`finishRemove`). A copy asked for after the Remove stays.
   */
  private fun remove(ticket: RemoveTicket) {
    held.finishRemove(ticket, _account.value?.accountId, Instant.now()) {
      val r = downloads.record(ticket.message.ref)
      if (r != null && ticket.takes(r)) removeBook(r.ref)
    }
    publishState()
  }

  /**
   * Queue what waits for the account, if it is ready, and age the rest. Ready needs the server's
   * own word: a sign-in sets Ready before `checkServer` has asked, and a server too old for the
   * watch would turn a held book into a failed download. `checkServer` releases them once it has
   * answered.
   */
  private fun releaseHeld() {
    if (_phase.value == Phase.StorageUnavailable) return
    // A held-books file that could not be read at launch is tried again (a no-op once read).
    val wasRead = held.loaded
    held.reload()
    if (held.books.isEmpty()) {
      // `watch-state` waited for this read (publishState): tell the phone now.
      if (!wasRead && held.loaded) publishState()
      return
    }
    val ready = _phase.value == Phase.Ready && _server.value?.supportsWatch == true
    for (b in held.due(_account.value?.accountId, ready, Instant.now())) queue(b.ref, b.title, b.author, b.orderedAt)
    publishState()
  }

  /**
   * Sign in from a `pair` message (decision 12): exchange its token at `base_url`, then away, then
   * home http under pairingFallback's rule; keep the token sealed; then gate on the server. Past
   * `expires_at` it is never tried. `discard`: the listener chose to drop what waits to replace
   * the account.
   */
  private suspend fun signIn(p: PairMessage, discard: Boolean = false, deciding: Boolean = false): Boolean {
    if (p.wasTaken(receipts.getString("taken", null))) return true
    unsettledPair = p
    val current = _account.value
    val another = current != null && current.accountId != p.accountId
    if (p.expired(Instant.now())) {
      if (current == null) {
        _phase.value = Phase.Setup(SetupStatus.Expired)
      } else if (another) {
        _pendingReplace.value = PendingReplace.Failed(EXPIRED)
        pendingPair = null
      }
      settlePair(p, refused = true)
      return true
    }
    if (!deciding && pendingPair == p) return false
    // The open span goes into the outbox before the rule is asked.
    if (another) engine.stop()
    // A Discard chosen for this pair's earlier try, unless listening was recorded since.
    val dropListening =
      discard || (p == discardingPair && AccountRules.keepsDiscard(discardingEvents, outbox.events.map { it.id }))
    val change = AccountRules.change(current?.accountId, p.accountId, outbox.unsentCount, dropListening)
    if (change is AccountChange.Blocked) {
      _pendingReplace.value = PendingReplace.Waiting
      pendingPair = p
      return false
    }
    pendingPair = null
    _pendingReplace.value = if (change == AccountChange.Replace) PendingReplace.Switching else null
    if (current != null && change == AccountChange.SameAccount) {
      // A launch picked no address yet: the token goes only where the pick allows.
      val api = provenClient()
      // Anything but its answer (a refusal, an unreadable body, no answer) is no word on the token.
      val meUserId =
        try {
          api?.me()
        } catch (e: CancellationException) {
          throw e
        } catch (_: Exception) {
          null
        }
      // Signed out or switched while it was asked: this pair is not for the watch as it is now.
      // The account as it is now, not as it was: an address refresh may have landed meanwhile.
      val now = _account.value
      if (now == null || now.accountId != current.accountId) {
        settlePair(p, refused = true)
        return true
      }
      if (AccountRules.keepsToken(meUserId, p.userId)) {
        if (!keepSignIn(now, p)) return false
        settlePair(p, refused = false)
        return true
      }
    }
    if (current == null) _phase.value = Phase.Setup(SetupStatus.SigningIn)

    fun failed(message: String, definitive: Boolean = true): Boolean {
      if (definitive) {
        settlePair(p, refused = true)
      } else {
        discardingPair = p.takeIf { dropListening }
        discardingEvents = if (dropListening) outbox.events.map { it.id }.toSet() else emptySet()
      }
      if (_account.value == null) {
        _phase.value = Phase.Setup(SetupStatus.Failed(message))
      } else if (change == AccountChange.Replace) {
        _pendingReplace.value = PendingReplace.Failed(message)
      }
      return definitive
    }

    val deviceName = DeviceIdentity.deviceName(context)
    // Whose a 401 is (fe#499): known only for the server this watch already reads.
    val marks = _server.value?.takeIf { it.serverId == p.serverId }?.marksUnauthorized
    val exchanged =
      try {
        AddressPicker.exchange(
          p.baseUrl,
          p.addresses,
          p.serverId,
          attempt = { url ->
            val asked = AddressRouter.SINCE_BOOT()
            val at = ApiClient(url, null, marksUnauthorized = marks).pairingBase(p.serverId)
            val s = ApiClient(at, null, marksUnauthorized = marks).exchange(p.pairingToken, deviceName)
            if (s.serverId != p.serverId || s.user.id != p.userId) {
              endStray(s, at)
              throw AddressPicker.WrongServer()
            }
            Triple(s, at, asked)
          },
          answerLost = ApiClient::answerLost,
          probe = { ApiClient.probeServer(it) },
          tokenMaybeUsed = maybeUsedToken == p.pairingToken,
          onPostMaybeUsed = { maybeUsedToken = p.pairingToken },
        )
      } catch (e: CancellationException) {
        throw e
      } catch (e: Exception) {
        // No answer, a gateway's 502/503/504 or no word from the tokenless check (`AddressPicker.noAnswer`):
        // the token may be unused.
        return when {
          AddressPicker.noAnswer(e) -> failed("Waiting for your server to sign in.", definitive = false)
          // A sign-in proxy's 401 at every address: the sign-in never reached the server (fe#499).
          e is APIError && e.fromProxy -> failed(UnauthorizedOrigin.SIGN_IN_REFUSED)
          e is APIError ->
            failed(if (e.status == 401 || e.status == 404) EXPIRED else "Your server refused the sign-in (${e.status}).")
          e is AddressPicker.ProbeRefusal ->
            failed(if (e.response.fromProxy) UnauthorizedOrigin.SIGN_IN_REFUSED else "Your server refused the sign-in check (${e.response.status}).")
          e is AddressPicker.WrongServer -> failed("Another server answered. Send again from your phone.")
          else -> failed("The sign-in answer could not be read. Send again from your phone.")
        }
      }
    val (session, at, asked) = exchanged.answer
    val a =
      Account(
        serverId = p.serverId,
        serverName = p.serverName,
        userId = p.userId,
        userName = p.userName.ifEmpty { session.user.username },
        serverUrl = p.serverUrl,
        addresses = AddressPicker.merge(p.addresses, session.addresses),
        signedInAt = Instant.now(),
        passwordEpoch = p.passwordEpoch,
      )
    val replaced = replacedSession(change, tokens.load(), accountFile.load(), session.token)
    // Recorded before the watch keeps its token or not, and before the phone is told (fe#555). Each address
    // is asked again before the token goes there, so the base is recorded however old its answer is.
    val end =
      revokes.takeExchanged(a, session.token, at, replaced) {
        when {
          // Signed out or switched while it was exchanged: not for the watch as it is now.
          _account.value?.accountId != current?.accountId -> SignInEnd.MOVED_ON
          !clearFor(p, change) -> SignInEnd.NOT_CLEARED
          // The token was not kept (`setToken` moves it in whole or not at all).
          !tokens.startSession(a, accountFile, session.token) -> SignInEnd.NOT_KEPT
          else -> SignInEnd.KEPT
        }
      }
    if (end != SignInEnd.KEPT) {
      endUnkept(a.serverId, session.token, at)
      if (replaced != null) retryRevokes()
    }
    when (end) {
      SignInEnd.KEPT -> Unit
      SignInEnd.MOVED_ON -> {
        settlePair(p, refused = true)
        return true
      }
      SignInEnd.NOT_CLEARED ->
        return failed("The watch could not remove the previous account's listening. Free some space and send again from your phone.")
      SignInEnd.NOT_KEPT -> return failed("The watch could not keep its sign-in.")
    }
    _account.value = a
    outbox.recoverListening(a.accountId, places, spans)
    // Where the exchange proved the server; null once its answer is too old (a freeze: fe#560).
    val source = listOf(exchanged.candidate, at).firstOrNull { AddressPicker.isOwn(it, a.serverUrl, a.addresses) }
    router.start(at.takeIf { source != null && !AddressRouter.aged(asked) }, asked, source)
    _phase.value = Phase.Ready
    _pendingReplace.value = null
    settlePair(p, refused = false)
    publishState()
    // Once it is no session of this account any more: what still runs with it ends as offline (`isSession`).
    replaced?.let { endUnkept(it.account.serverId, it.token, it.at(a, at)) }
    if (inForeground) {
      becameActive()
    } else {
      // Delivered in the background (a Data Layer wake): no foreground timers and no home pick;
      // the gate, then the books that waited for it.
      router.leaveHome(a)
      checkServer()
    }
    return true
  }

  /**
   * A session the watch does not keep (any more) ends on its server too, as Sign out ends one
   * (`leaveAccount`): a logout that gets no answer is tried again (fe#540).
   */
  private fun endUnkept(serverId: String, token: String, base: String?) {
    scope.launch {
      if (withContext(Dispatchers.IO) { revokes.endUnkept(serverId, token, base) }) retryRevokes()
    }
  }

  /**
   * A session issued as another server or user than the pair names (`WrongServer`, fe#555): never the
   * watch's, so it is recorded and ended at `url`, the address that issued it.
   */
  private fun endStray(s: AuthSession, url: String) {
    val user = s.user
    val issuer = Account(s.serverId, "", user.id, user.username, serverUrl = url, signedInAt = Instant.now())
    revokes.takeExchanged(issuer, s.token, null) { SignInEnd.MOVED_ON }
    endUnkept(s.serverId, s.token, url)
  }

  /** Whether the previous account's files are out of the way of the one `p` signs in to. */
  private fun clearFor(p: PairMessage, change: AccountChange): Boolean =
    when {
      change == AccountChange.Replace -> leaveAccount()
      change == AccountChange.SignIn -> when (val owner = accountFile.load()) {
        JsonLoad.Unreadable -> false
        is JsonLoad.Value -> {
          // A logout recorded for the token there marks that sign-out, as at launch (`restoreSession`).
          val recorded = revokeRecorded(tokens.load())
          signsInOverOwner(owner.value, p, tokens.signOutPending, recorded) || forgetAccount(revokeRecorded = recorded)
        }
        else -> forgetAccount()
      }
      else -> true
    }

  /**
   * A `pair` for this account while its token still signs in as that user (D6): no exchange, so no
   * new session on the server, and the phone's pairing token runs out unused. What the phone now
   * says of the account (its label, the user's name, the addresses) is taken, as a sign-in would.
   */
  private suspend fun keepSignIn(current: Account, p: PairMessage): Boolean {
    val kept =
      keep(current) {
        it.copy(
          serverName = p.serverName,
          userName = p.userName.ifEmpty { it.userName },
          serverUrl = p.serverUrl,
          addresses = AddressPicker.merge(it.addresses, p.addresses),
          passwordEpoch = p.passwordEpoch ?: it.passwordEpoch,
        )
      }
    if (!kept) return false
    // The gate is asked again, as a sign-in asks it, unless it stands: a server that was too old
    // may serve the watch now, and a book behind this pair waits for that word (`releaseHeld`).
    if (_phase.value != Phase.Ready || _server.value?.supportsWatch != true) checkServer()
    publishState()
    return true
  }

  /**
   * Switch to the account the blocked pair message is for: `discard` drops the listening that
   * waits (an explicit choice); without it, the switch is blocked again if listening waits.
   */
  fun replace(discard: Boolean) {
    inbox.trySend {
      val p = pendingPair ?: return@trySend
      signIn(p, discard, deciding = true)
      PhoneLink.refresh(context)
    }
  }

  /** The phone may have pruned the pair while this watch was asleep or awaiting a decision. */
  suspend fun finishExpiredPair() {
    // Most sweeps have no pair waiting: they need not queue behind the inbox's work.
    if (unsettledPair?.expired(Instant.now()) != true) return
    serially {
      val p = unsettledPair
      if (p != null && p.expired(Instant.now())) signIn(p)
    }
  }

  /**
   * The debug sign-in's word on a bad extra, on the setup screen (signed out only). Not while the
   * storage waits: no account is known yet, and the waiting screen stays.
   */
  fun showSetupProblem(message: String) {
    if (_account.value == null && _phase.value != Phase.StorageUnavailable) _phase.value = Phase.Setup(SetupStatus.Failed(message))
  }

  /** Keep this account: the blocked pair message is dropped, and its books can't come now. */
  fun keepAccount() {
    pendingPair?.let {
      held.forget(it.accountId, Instant.now())
      settlePair(it, refused = true)
    }
    pendingPair = null
    _pendingReplace.value = null
    publishState()
    PhoneLink.refresh(context)
  }

  /**
   * Sign out (decision 3): the player stops first (its span closes), then what waits is sent and
   * the sign-out waits for it to go, unless `discard`. False when the watch could not record the
   * sign-out at all (the account stays).
   */
  suspend fun signOut(discard: Boolean): Boolean {
    val mine = ++playGeneration
    engine.stop()
    // The send runs in the model's scope: leaving the screen cancels the wait, never a flush that
    // other callers (a worker run) may be waiting on.
    AccountRules.awaitSignOut(unsent, discard, stands = { mine == playGeneration }) { scope.launch { flush() } }
    // Playback started again, or another sign-out or account switch won while the final send ran.
    if (mine != playGeneration || (!discard && outbox.unsentCount > 0)) return true
    val pair = unsettledPair
    leaveAccount()
    if (_account.value != null) return false
    pair?.let { settlePair(it, refused = true) }
    _phase.value = Phase.Setup(SetupStatus.Waiting)
    publishState()
    // As Keep this account: the withheld receipt goes now, not at the next sweep.
    if (pair != null) PhoneLink.refresh(context)
    return true
  }

  /**
   * Record the logout before removing the local session. A launch between those writes
   * finishes the sign-out, and a network return retries the old account's logout. A request that
   * can't be recorded (a full disk) never holds the sign-out back: it is tried again with the
   * account's files gone, and not recorded then either, its logout is tried once (fe#422).
   */
  private fun leaveAccount(): Boolean {
    val account = _account.value
    val session = tokens.load()
    if (account != null && session == JsonLoad.Unreadable) return false
    val token = (session as? JsonLoad.Value)?.value
    val recorded = account != null && token != null && revokes.remember(account, token)
    // The address in use, before forgetAccount resets the router. However old its proof: it is asked again.
    val inUse = account?.let { router.base(it) }
    val cleared = forgetAccount(revokeRecorded = recorded)
    if (_account.value == null) {
      // Recorded now, if the account's files made room.
      if (account != null && token != null && !recorded && !revokes.remember(account, token)) {
        scope.launch(Dispatchers.IO) { revokes.endUnrecorded(account, token, inUse) }
      }
      retryRevokes()
    }
    return cleared
  }

  /** The account's files on the `durable` writer. */
  private fun accountFiles(): List<File> = listOf(files.acks, files.places) + files.spanFiles + outbox.files

  private fun forgetListening() {
    durable.forget(accountFiles().map { JsonFile.writerKey(it) })
    spans.forgetAccount()
    outbox.discardAll()
    acks.clear()
    places.clear()
  }

  /** Drop this account. A new account may take its place once its files have gone. */
  private fun forgetAccount(revokeRecorded: Boolean = false, launching: Boolean = false): Boolean {
    playGeneration++
    engine.stop()
    val previousOwner = _account.value?.accountId ?: accountFile.read()?.accountId
    // A kill during removal must relaunch signed out. The empty session file distinguishes
    // explicit sign-out from a lost token whose owner can still re-pair and recover listening.
    if (!tokens.beginSignOut() && !tokens.dropAccount(accountFile) && !revokeRecorded) return false
    // Definitely gone now (a blocked or failed replace never gets here): no titles of it stay.
    held.forget(previousOwner, Instant.now())
    removeAllBooks(launching)
    library.clear(durable)
    files.clearItems()
    // The account's listening writes still queued go, its files removed next: one a full disk
    // still refuses neither holds the removals back nor keeps the main looper on its tries.
    forgetListening()
    SyncWorker.cancelAll(context)
    expedites.cancelled()
    backstopOn = false
    _offerPrompt.value = null
    offers = OfferThrottle()
    router.reset()
    durable.submit(JsonFile.writerKey(files.server)) { serverFile.write(null) }
    _server.value = null
    _pendingReplace.value = null
    pendingPair = null
    // A failed removal keeps retrying after sign-out. A replacement token waits for the drain,
    // and a signed-out launch asks for the removals again before it can recover listening.
    if (!downloads.saved) {
      durable.submit(JsonFile.writerKey(files.downloadsIndex)) {
        downloads.removeAll()
        downloads.saved
      }
    }
    durable.submit(JsonFile.writerKey(files.account)) { tokens.dropAccount(accountFile) }
    durable.submit(JsonFile.writerKey(files.session)) { tokens.setToken(null) }
    _account.value = null
    return durable.drain()
  }

  // The phone's view of the watch

  /**
   * Work out `watch-state` now and hand it on when it is news (PhoneLink puts it). Always on the
   * main thread, one whole reading at a time: a book's worker and PhoneLink call it from their
   * own threads, and an older reading landing after a newer one would leave the phone with the
   * older state. Posted rather than locked: `HeldBooks.finishRemove` publishes while it holds its
   * own lock, which a lock here would deadlock against.
   */
  fun publishState() {
    if (!Looper.getMainLooper().isCurrentThread) {
      scope.launch { publishState() }
      return
    }
    // Held books not read yet would leave out rows the phone shows as Sent. Tried again here (a
    // no-op once read), so a background run's news reads them once they open.
    if (_phase.value == Phase.StorageUnavailable || !downloads.loaded || !held.reload()) return
    val who = _account.value?.accountId
    // A row goes only for a record a kill can't lose (a full disk keeps it in memory alone), and
    // not for a failed one: sent again, that book still wants the retry `enqueue` gives it.
    val records = downloads.records.value
    val onWatch = records.filter { it.state != WatchStateBook.State.FAILED }.map { it.ref }
    held.settle(who, onWatch, Instant.now(), saved = downloads.saved) { b -> downloads.noteAsked(b.ref, b.orderedAt) }
    if (_heldBooks.value != held.books) _heldBooks.value = held.books
    val books = held.stateBooks(who, downloads.records.value)
    val a = _account.value
    val state =
      WatchState(
        signedIn = a != null,
        serverId = a?.serverId,
        userId = a?.userId,
        appVersion = ApiClient.APP_VERSION,
        books = books,
        unsentEvents = outbox.unsentCount,
        couldntSync = outbox.couldNotSync().size,
        lastSyncAt = outbox.state.lastSyncAt,
        receivedPairId = receipts.getString("received_pair_id", null),
        rejectedPairId = receipts.getString("rejected_pair_id", null),
        passwordEpoch = a?.passwordEpoch,
      )
    if (statePublication.update(state)) onState?.invoke(state)
  }

  companion object {
    /** How often the foreground tries again while events wait (SyncSchedule.FOREGROUND_RETRY). */
    private const val RETRY_INTERVAL_MS = (SyncSchedule.FOREGROUND_RETRY * 1000).toLong()

    /** How long the pull before play waits for the server. */
    private const val PULL_TIMEOUT_MS = 5_000L

    const val EXPIRED = "That sign-in has expired. Send again from your phone."

    @Volatile private var instance: AppModel? = null

    fun get(context: Context): AppModel =
      instance ?: synchronized(this) { instance ?: AppModel(context.applicationContext).also { instance = it } }
  }
}
