package expo.modules.audiosiloplayer

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.ViewConfiguration
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaConstants
import androidx.media3.session.MediaLibraryService.LibraryParams
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSession.MediaItemsWithStartPosition
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

// Custom session commands. The skips must be CUSTOM actions (not the standard
// COMMAND_SEEK_BACK/FORWARD, which map to legacy ACTION_REWIND/FAST_FORWARD that the modern
// Android media UI does NOT render) so the buttons actually appear.
internal const val CMD_SEEK_BACK = "audiosilo.SEEK_BACK"
internal const val CMD_SEEK_FORWARD = "audiosilo.SEEK_FORWARD"
/** The bookmark button (notification overflow, Android Auto's custom action). */
internal const val CMD_BOOKMARK = "audiosilo.BOOKMARK"
/** The module's `setConfig` -> Smart Speed / Voice Boost (extras `smartSpeed`, `voiceBoost`). */
internal const val CMD_SET_EFFECTS = "audiosilo.SET_EFFECTS"

/**
 * The session callback: commands, connections, the Android Auto browse tree and playing from
 * the car. Runs on the main thread (the player's application looper).
 */
@androidx.annotation.OptIn(UnstableApi::class)
internal class LibraryCallback(private val service: AudiosiloPlayerService) : MediaLibrarySession.Callback {
  private val main = Handler(Looper.getMainLooper())
  private val toggleOver = Runnable { service.endKeys.toggleOver() }

  /**
   * Grants the custom commands (so the skip and bookmark buttons are enabled) to every
   * controller; SET_EFFECTS only to the app's own controller. Notes an Android Auto controller.
   *
   * Search is NOT granted: the session has no `onSearch`/`onGetSearchResult` (car search is
   * deliberately not built), and a legacy browser's root hints say
   * `BROWSER_SERVICE_EXTRAS_KEY_SEARCH_SUPPORTED` exactly when the controller holds
   * `COMMAND_CODE_LIBRARY_SEARCH` (MediaLibraryServiceLegacyStub.onGetRoot), so granting it
   * (the default command set does) showed Android Auto a search button that found nothing.
   */
  override fun onConnect(
    session: MediaSession,
    controller: MediaSession.ControllerInfo,
  ): MediaSession.ConnectionResult {
    val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
      .remove(SessionCommand.COMMAND_CODE_LIBRARY_SEARCH)
      .remove(SessionCommand.COMMAND_CODE_LIBRARY_GET_SEARCH_RESULT)
      .add(SessionCommand(CMD_SEEK_BACK, Bundle.EMPTY))
      .add(SessionCommand(CMD_SEEK_FORWARD, Bundle.EMPTY))
      .add(SessionCommand(CMD_BOOKMARK, Bundle.EMPTY))
      .apply { if (PlayerBridge.isAppController(controller)) add(SessionCommand(CMD_SET_EFFECTS, Bundle.EMPTY)) }
      .build()
    service.onControllerConnected(controller)
    MediaKeyLog.d { "connect: ${service.describe(controller)}" }
    return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
      .setAvailableSessionCommands(commands)
      .build()
  }

  override fun onDisconnected(session: MediaSession, controller: MediaSession.ControllerInfo) {
    service.onControllerDisconnected(controller)
  }

  /**
   * Logged ([MediaKeyLog], fe#301). A next / previous track key from headphones or a keyboard
   * ([TrackKeys]) is ours while the listener's choice is to skip (fe#247,
   * [AudiobookPlayer.trackKey]): its first press down, its repeats and its release taken with
   * it. The rest is left to Media3 (false), but for the pause below: the key reaches the player
   * through the media notification controller (or, with none connected, the legacy session's own
   * handling), and a play/pause waits out Media3's double-tap window first. A double tap is a next,
   * marked as the headset's for as long as this message runs
   * ([AudiobookPlayer.playPauseKeyInProgress]).
   *
   * At the end of a partial download the app plays on from, a pause Media3 would lose is taken here
   * and a play/pause is noted, as Media3 makes it a play ([EndKeys]).
   */
  override fun onMediaButtonEvent(
    session: MediaSession,
    controllerInfo: MediaSession.ControllerInfo,
    intent: Intent,
  ): Boolean {
    MediaKeyLog.d {
      val p = service.player
      val commands = p?.availableCommands
      "key: ${MediaKeyLog.describe(intent)} from ${service.describe(controllerInfo)}; " +
        "notification controller=${session.mediaNotificationControllerInfo != null}, " +
        "items=${p?.mediaItemCount}, playWhenReady=${p?.playWhenReady}, state=${p?.playbackState}, " +
        "next=${commands?.contains(Player.COMMAND_SEEK_TO_NEXT)}, " +
        "previous=${commands?.contains(Player.COMMAND_SEEK_TO_PREVIOUS)}"
    }
    val key = MediaKeyLog.keyOf(intent) ?: return false
    // Media3's own intents carry the session's uri (the notification's buttons, below Android 13
    // the lock screen's too); a key from a headset or keyboard has none.
    val press = TrackKeys.press(key.keyCode, service.isCarController(controllerInfo), drawn = intent.data != null)
    val firstDown = key.action == KeyEvent.ACTION_DOWN && key.repeatCount == 0
    val player = service.player
    if (player != null && service.endKeys.takesPause(
        key.keyCode,
        firstDown,
        atHeldEnd = player.endIsTheApps,
        notificationController = session.mediaNotificationControllerInfo != null,
      )
    ) {
      player.withOrigin(remote = true) { player.pause() }
      return true
    }
    if (press == null) return false
    if (press == TrackKeys.Press.PLAY_PAUSE) {
      if (firstDown && player != null) {
        player.playPauseKeyInProgress = true
        service.endKeys.toggleDown()
        main.postAtFrontOfQueue {
          player.playPauseKeyInProgress = false
          // Media3 set its own wait for a second one in the message before: this one ends after it.
          main.removeCallbacks(toggleOver)
          main.postDelayed(toggleOver, ViewConfiguration.getDoubleTapTimeout().toLong())
        }
      }
      return false
    }
    if (player == null || !player.takesTrackKeys) return false
    if (firstDown) player.trackKey(forward = press == TrackKeys.Press.NEXT)
    return true
  }

  override fun onCustomCommand(
    session: MediaSession,
    controller: MediaSession.ControllerInfo,
    customCommand: SessionCommand,
    args: Bundle,
  ): ListenableFuture<SessionResult> {
    val remote = !PlayerBridge.isAppController(controller)
    when (customCommand.customAction) {
      // AudiobookPlayer overrides these to seek by the live user-configured intervals. The
      // session doesn't attribute custom commands to a controller, so pass the origin along.
      CMD_SEEK_BACK -> service.player?.withOrigin(remote) { service.player?.seekBack() }
      CMD_SEEK_FORWARD -> service.player?.withOrigin(remote) { service.player?.seekForward() }
      CMD_BOOKMARK -> service.onBookmarkPressed()
      CMD_SET_EFFECTS -> service.applyEffects(args.getBoolean("smartSpeed"), args.getBoolean("voiceBoost"))
    }
    return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
  }

  override fun onGetLibraryRoot(
    session: MediaLibrarySession,
    browser: MediaSession.ControllerInfo,
    params: LibraryParams?,
  ): ListenableFuture<LibraryResult<MediaItem>> {
    // Recent media (a resumption UI): CarBrowseTree.RECENT_ROOT, and no root at all when
    // nothing is resumable (the platform's contract: the browser then offers no resumption).
    if (params?.isRecent == true) {
      if (!CarBrowseTree.hasRecent(service.resumable())) {
        return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_NOT_SUPPORTED))
      }
      return Futures.immediateFuture(
        LibraryResult.ofItem(CarBrowseTree.recentRootItem(), LibraryParams.Builder().setRecent(true).build()),
      )
    }
    val rootParams = LibraryParams.Builder().setExtras(CarBrowseTree.rootExtras()).build()
    return Futures.immediateFuture(LibraryResult.ofItem(CarBrowseTree.rootItem(), rootParams))
  }

  override fun onGetChildren(
    session: MediaLibrarySession,
    browser: MediaSession.ControllerInfo,
    parentId: String,
    page: Int,
    pageSize: Int,
    params: LibraryParams?,
  ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
    // Recent media: no JS boot (a resumption UI asks with none running), paged as the rest.
    val all = if (parentId == CarBrowseTree.RECENT_ROOT) {
      service.recentItems(browser.packageName)
    } else {
      browseChildren(browser, parentId, params)
        ?: return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE, params))
    }
    val from = page.toLong() * pageSize
    val pageItems = if (from >= all.size) emptyList() else all.subList(from.toInt(), minOf(all.size, from.toInt() + pageSize))
    return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(pageItems), params))
  }

  /** The car tree's children of [parentId], from the snapshot; null for an unknown parent. */
  private fun browseChildren(browser: MediaSession.ControllerInfo, parentId: String, params: LibraryParams?): List<MediaItem>? {
    val snapshot = service.snapshot()
    if (snapshot == null) service.needJs() // JS writes the first snapshot; notifyChildrenChanged follows
    return if (parentId == CarBrowseTree.ROOT) {
      val limit = params?.extras?.getInt(MediaConstants.EXTRAS_KEY_ROOT_CHILDREN_LIMIT, 0) ?: 0
      CarBrowseTree.rootChildren(snapshot, limit)
    } else {
      CarBrowseTree.children(ArtworkProvider.authority(service), snapshot, parentId) { service.grantArtwork(browser, it) }
    }
  }

  override fun onGetItem(
    session: MediaLibrarySession,
    browser: MediaSession.ControllerInfo,
    mediaId: String,
  ): ListenableFuture<LibraryResult<MediaItem>> {
    val item = CarBrowseTree.item(ArtworkProvider.authority(service), service.snapshot(), mediaId) { service.grantArtwork(browser, it) }
      ?: return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE))
    return Futures.immediateFuture(LibraryResult.ofItem(item, null))
  }

  /** Accept every subscription (also before the first snapshot exists, so the browser hears
   * `notifyChildrenChanged` when it arrives). */
  override fun onSubscribe(
    session: MediaLibrarySession,
    browser: MediaSession.ControllerInfo,
    parentId: String,
    params: LibraryParams?,
  ): ListenableFuture<LibraryResult<Void>> = Futures.immediateFuture(LibraryResult.ofVoid(params))

  /**
   * The app's own `load` passes straight through (its items carry their URIs). A car's request
   * is an id-only item naming a snapshot book: the service resolves it (at once for a
   * downloaded book when no JS runs, else through JS).
   */
  override fun onSetMediaItems(
    mediaSession: MediaSession,
    controller: MediaSession.ControllerInfo,
    mediaItems: MutableList<MediaItem>,
    startIndex: Int,
    startPositionMs: Long,
  ): ListenableFuture<MediaItemsWithStartPosition> {
    if (PlayerBridge.isAppController(controller)) {
      service.onAppLoad(MediaItems.bookOf(mediaItems.firstOrNull()))
      return Futures.immediateFuture(MediaItemsWithStartPosition(mediaItems, startIndex, startPositionMs))
    }
    val single = mediaItems.singleOrNull()
    if (single != null && single.localConfiguration == null) {
      // No id: a voice or search play (Media3's onPlayFromSearch item carries only the query).
      if (single.mediaId.isEmpty()) return service.playFromSearch(single.requestMetadata.searchQuery)
      return service.playFromCar(service.snapshot()?.find(single.mediaId), requirePlaySpec = false)
    }
    // Never another app's playable URI (see onAddMediaItems).
    return Futures.immediateFailedFuture(UnsupportedOperationException("Only car items play here"))
  }

  /**
   * Only the app's own controller adds playable items. Media3's default accepts any item that
   * carries a URI, and the player fetches it with the session's auth header: any installed app
   * could have the user's (non-expiring) token sent to its own server. Other controllers play
   * by car item id ([onSetMediaItems]) or resume ([onPlaybackResumption]).
   */
  override fun onAddMediaItems(
    mediaSession: MediaSession,
    controller: MediaSession.ControllerInfo,
    mediaItems: MutableList<MediaItem>,
  ): ListenableFuture<MutableList<MediaItem>> {
    if (!PlayerBridge.isAppController(controller)) {
      return Futures.immediateFailedFuture(UnsupportedOperationException("Only the app adds items"))
    }
    return super.onAddMediaItems(mediaSession, controller, mediaItems)
  }

  /**
   * A play with an empty player (Bluetooth, the car's play button, the system's resumption
   * card): the book the engine was last heard on, at that place, else the one the snapshot
   * names for it ([CarSnapshot.resumable]: never a stopped or finished one), when it is
   * downloaded (has a play spec). Media3 asks
   * with [isForPlayback] true only for a play command, so merely connecting Auto never plays.
   * With false (System UI's resumption card after a reboot, through Media3's recent root) it
   * only wants the item to show: the book's playable browse item
   * ([AudiosiloPlayerService.recentItems], why there: [CarBrowseTree.recentChildren]), with no
   * side effect (no JS boot, no car request). A play from the card asks again, with true. A failed play resumption releases a foreground start
   * ([AudiosiloPlayerService.watchResumption]).
   */
  override fun onPlaybackResumption(
    mediaSession: MediaSession,
    controller: MediaSession.ControllerInfo,
    isForPlayback: Boolean,
  ): ListenableFuture<MediaItemsWithStartPosition> {
    val item = service.resumable()
    MediaKeyLog.d {
      "resumption from ${service.describe(controller)}: forPlayback=$isForPlayback, item=${MediaKeyLog.ref(item?.id)}"
    }
    if (!isForPlayback) {
      val card = service.recentItems(controller.packageName, item)
      if (card.isEmpty()) return nothingToResume()
      return Futures.immediateFuture(MediaItemsWithStartPosition(card, 0, C.TIME_UNSET))
    }
    return service.watchResumption(
      item?.let { service.playFromCar(it, requirePlaySpec = true) } ?: nothingToResume(),
    )
  }

  private fun nothingToResume(): ListenableFuture<MediaItemsWithStartPosition> =
    Futures.immediateFailedFuture(UnsupportedOperationException("Nothing to resume"))
}
