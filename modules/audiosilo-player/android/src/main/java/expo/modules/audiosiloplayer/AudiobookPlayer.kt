package expo.modules.audiosiloplayer

import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.Timeline

/** What [AudiobookPlayer] asks of its service (the session knows who sent a command). */
interface AudiobookPlayerHooks {
  /** True when the Player call in progress came from a controller other than the app's own
   * (`MediaSession.getControllerForCurrentRequest`, see [AudiosiloPlayerService]). */
  fun isRemoteRequest(): Boolean

  /** True when the Player call in progress is a press on headphones ([TrackKeys.fromHeadphones]). */
  fun isHeadphoneRequest(): Boolean

  /** A remote seek/skip/chapter jump just landed (the player's position is already the new one). */
  fun onRemoteMove()

  /** A remote controller changed the speed; [rate] is already applied. */
  fun onRemoteRate(rate: Float)

  /** A remote controller paused the player. */
  fun onRemotePause()

  /** Whether the app plays on itself from the end of the queue: it says so
   * ([PlayerBridge.holdsPlayAtEnd]), or the queue ends before its book does and the app has yet to
   * take it over ([MediaItems.KEY_ENDS_EARLY]). */
  fun holdsPlayAtEnd(): Boolean

  /** A remote controller pressed play there; the player was asked for nothing. */
  fun onPlayAtEnd()

  /** Who sent the Player call in progress, for [MediaKeyLog] only (null when unknown). */
  fun requester(): String? = null
}

/**
 * Wraps the ExoPlayer so audiobook behavior applies no matter where a command
 * originates (lock screen, notification, headset, Android Auto or the JS bridge - all route
 * through the session's player):
 *  - **Auto-rewind on resume** lives in [play] (not the JS bridge), so resuming from the
 *    lock screen rewinds too. [prepare] and every new queue reset the baseline so a freshly
 *    loaded book never inherits the previous one's pause time.
 *  - **Prev/next** are exposed only when there's more than one item (chapter clips or a
 *    multi-file book) -> the lock screen gets prev/next-chapter buttons. With a single
 *    item (a chapterless single-file book) they're hidden so a tap can't "restart the
 *    only book".
 *  - **Configurable skips**: [seekBack]/[seekForward] seek by the live [PlayerConfig]
 *    intervals instead of ExoPlayer's build-time increments, so the lock-screen skip
 *    buttons (and any other controller) honor the Settings value. They cross into the item
 *    before or after ([SkipPlace]), as the app's own skip does.
 *  - **Next / previous track** from headphones or a keyboard skip by those intervals too,
 *    unless the listener chose chapters (fe#247, [PlayerConfig.trackKeysSkip], [trackKey]). A
 *    transport command (the buttons System UI draws, the car, the app) always steps by chapter,
 *    but for the ones that are a press on headphones ([commandSkips]).
 *  - **Remote moves**: every seek entry point reports, once it landed, a move that a
 *    controller OTHER than the app asked for ([AudiobookPlayerHooks.onRemoteMove]), so JS can
 *    lower its resume floor for a lock-screen scrub. Not reported: the app's own seeks, the
 *    auto-rewind inside [play] ([internal]), Smart speed's silence skips and a file/clip
 *    advancing at its end (neither calls a seek method on this wrapper).
 *  - **Remote speed**: a controller other than the app changing the speed is reported too.
 *  - **Remote pause**: so is one that pauses, so the app can tell the listener's pause from its
 *    own (fe#723: a play the app is about to make must not sound over it).
 *  - **Remote play at the end of a partial download** is the app's to make ([playIsTheApps]).
 *  - **A failed engine reads as stopped** (fe#157): idle with an error, its getters read ready
 *    with no error ([failed], [getPlaybackState], [getPlayerError]), and the service clears
 *    its playWhenReady, so the platform session (built from the getters) says paused with
 *    play available (Media3 controllers hear the engine's own idle, as the session copies a
 *    state change's argument, with no error, and paused). A fatal error on the platform
 *    session (Android's error state) made Android Auto drop its controls: only a hardware
 *    play key could start the book again. A play prepares the failed engine again first ([prepareIfFailed]): the session, shown a ready player, never
 *    does. The service tells the app (`PlayerEventSink.playerFailed`) and the car (a
 *    non-fatal session error, in the listener's language) itself.
 */
class AudiobookPlayer(
  player: Player,
  private val hooks: AudiobookPlayerHooks,
  /** What an item says of its file ([MediaItems.entryOf]) and its load tag ([MediaItems.loadOf]);
   * the JVM tests, whose Bundles are stubs, give their own. */
  private val entryOf: (MediaItem) -> TimelineMap.Entry? = MediaItems::entryOf,
  private val loadOf: (MediaItem) -> Double? = MediaItems::loadOf,
) : ForwardingPlayer(player) {
  private var pausedAt: Long = 0L

  /** Nesting depth of seek calls (seekForward calls seekTo): only the outermost reports. */
  private var moveDepth = 0

  /** >0 while the service or this wrapper moves the player on its own behalf. */
  private var internalDepth = 0

  /** Overrides the session's origin for commands the session does not attribute (custom
   * session commands run in `onCustomCommand`, where `getControllerForCurrentRequest` is null). */
  private var forcedRemote: Boolean? = null

  /**
   * The queue the service is about to answer a car play (or a resumption) with: the one the
   * player holds. Media3 then sets that same queue again, which would rebuild the playlist and
   * rebuffer from scratch, so a set of it is skipped while this stands. Told by this queue,
   * never by what the player holds when the set comes: a load of the app's in between (another
   * book, or this one again, which carries a new load tag) goes in, and Media3's older set never
   * replaces it.
   */
  var absorbedQueue: List<MediaItem>? = null

  /** The engine failed: idle with an error and a queue still loaded. Shown to controllers as
   * stopped, ready to play again (see the class doc). */
  val failed: Boolean
    get() = super.getPlaybackState() == Player.STATE_IDLE && super.getPlayerError() != null && mediaItemCount > 0

  override fun getPlaybackState(): Int = if (failed) Player.STATE_READY else super.getPlaybackState()

  override fun getPlayerError(): PlaybackException? = if (failed) null else super.getPlayerError()

  /** Prepares a [failed] engine again (at its place), so the play that follows plays. True
   * when it did. */
  fun prepareIfFailed(): Boolean {
    if (!failed) return false
    super.prepare()
    return true
  }

  override fun getAvailableCommands(): Player.Commands {
    val base = super.getAvailableCommands()
    if (mediaItemCount > 1) return base
    return base.buildUpon()
      .removeAll(
        Player.COMMAND_SEEK_TO_NEXT,
        Player.COMMAND_SEEK_TO_PREVIOUS,
        Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
        Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
      )
      .build()
  }

  override fun prepare() {
    pausedAt = 0L // a new load: don't rewind against the previous book's pause
    super.prepare()
  }

  /** The player is at the end of a queue the app plays on from itself. */
  val endIsTheApps: Boolean
    get() = super.getPlaybackState() == Player.STATE_ENDED && hooks.holdsPlayAtEnd()

  /** A remote play there (fe#729). Media3 answers a play on an ended player with a seek to the
   * item's start, then the play (`Util.handlePlayButtonAction`), so both ask: the seek does
   * nothing, the play is told. */
  private fun playIsTheApps(): Boolean = isRemote() && endIsTheApps

  override fun play() {
    MediaKeyLog.d { "player: play from ${origin()}" }
    if (playIsTheApps()) {
      hooks.onPlayAtEnd()
      return
    }
    val maxMs = PlayerConfig.autoRewindMaxMs
    if (maxMs > 0 && pausedAt > 0L) {
      val rewind = minOf(maxMs, System.currentTimeMillis() - pausedAt)
      // The rewind is ours, not the listener's move: it must never lower JS's resume floor. It
      // stays in the item.
      if (rewind > 500) internal { seekTo(maxOf(0L, currentPosition - rewind)) }
    }
    pausedAt = 0L
    prepareIfFailed()
    super.play()
  }

  override fun pause() {
    MediaKeyLog.d { "player: pause from ${origin()}" }
    pausedAt = System.currentTimeMillis()
    val remote = isRemote()
    super.pause()
    if (remote) hooks.onRemotePause()
  }

  // Seek by the user-configured Settings intervals (live from PlayerConfig) - NOT ExoPlayer's
  // build-time fixed increment, which ignored the Settings value (the lock screen always
  // jumped 30s) and stops at the item's ends. The increment getters report the same values so
  // anything displaying them stays truthful.
  override fun getSeekBackIncrement(): Long = PlayerConfig.jumpBackwardMs
  override fun getSeekForwardIncrement(): Long = PlayerConfig.jumpForwardMs

  override fun seekBack() = skipBy(-PlayerConfig.jumpBackwardMs)

  override fun seekForward() = skipBy(PlayerConfig.jumpForwardMs)

  /** One seek straight to where the skip lands, so one move is reported. The player masks a seek
   * at once, so a second quick press counts on from the first's place. */
  private fun skipBy(deltaMs: Long) = move {
    val to = SkipPlace.of(currentMediaItemIndex, currentPosition, deltaMs, mediaItemCount, ::itemLengthMs)
    seekTo(to.item, to.positionMs)
  }

  /** An item's length: the engine's own reading once it has opened the item, else what the item
   * says ([TimelineMap.Entry.lengthMs]). */
  private fun itemLengthMs(index: Int): Long? {
    val window = currentTimeline.getWindow(index, Timeline.Window())
    return if (window.durationMs != C.TIME_UNSET) window.durationMs else entryOf(window.mediaItem)?.lengthMs
  }

  // Every seek entry point a controller can reach. ExoPlayer implements the compound ones
  // (seekToPrevious, seekToNextMediaItem...) internally, so each needs its own wrapper.
  override fun seekTo(positionMs: Long) = move { super.seekTo(positionMs) }
  override fun seekTo(mediaItemIndex: Int, positionMs: Long) = move { super.seekTo(mediaItemIndex, positionMs) }
  override fun seekToDefaultPosition() {
    if (!playIsTheApps()) move { super.seekToDefaultPosition() }
  }
  override fun seekToDefaultPosition(mediaItemIndex: Int) = move { super.seekToDefaultPosition(mediaItemIndex) }
  override fun seekToPrevious() = if (commandSkips()) seekBack() else move { super.seekToPrevious() }
  override fun seekToPreviousMediaItem() = move { super.seekToPreviousMediaItem() }
  override fun seekToNext() = if (commandSkips()) seekForward() else move { super.seekToNext() }
  override fun seekToNextMediaItem() = move { super.seekToNextMediaItem() }

  /**
   * True while a headset's play/pause key is being handled ([LibraryCallback.onMediaButtonEvent]).
   * Media3 turns the second of two quick ones into a next, within the same main thread message
   * and as the same controller as System UI's drawn button, so only this tells them apart.
   */
  var playPauseKeyInProgress = false

  /** Whether the next / previous command in progress skips: a headset's double tap or an LE Audio
   * headset's own command, while that is the listener's choice. */
  private fun commandSkips(): Boolean =
    PlayerConfig.trackKeysSkip && (playPauseKeyInProgress || hooks.isHeadphoneRequest())

  /**
   * Whether a next / previous track KEY from headphones or a keyboard is taken before Media3 sees
   * it ([trackKey]): Media3 drops one the player has no next item for (a book of one item, the
   * last chapter). False (chapters are the choice, or nothing is loaded) = Media3's, as ever.
   */
  val takesTrackKeys: Boolean
    get() = PlayerConfig.trackKeysSkip && mediaItemCount > 0

  /** Such a key's press: a skip, [forward] or back. */
  fun trackKey(forward: Boolean) = withOrigin(remote = true) { if (forward) seekForward() else seekBack() }

  override fun setPlaybackParameters(playbackParameters: PlaybackParameters) {
    val remote = isRemote()
    super.setPlaybackParameters(playbackParameters)
    if (remote) hooks.onRemoteRate(playbackParameters.speed)
  }

  override fun setPlaybackSpeed(speed: Float) {
    val remote = isRemote()
    super.setPlaybackSpeed(speed)
    if (remote) hooks.onRemoteRate(speed)
  }

  override fun setMediaItems(mediaItems: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long) {
    if (absorbedQueue?.let { sameQueue(it, mediaItems) } == true) return
    replaceQueue(mediaItems) { super.setMediaItems(mediaItems, startIndex, startPositionMs) }
  }

  override fun setMediaItems(mediaItems: MutableList<MediaItem>, resetPosition: Boolean) {
    replaceQueue(mediaItems) { super.setMediaItems(mediaItems, resetPosition) }
  }

  override fun setMediaItems(mediaItems: MutableList<MediaItem>) {
    replaceQueue(mediaItems) { super.setMediaItems(mediaItems) }
  }

  /** Car and resumption loads can replace a prepared queue directly through Media3.
   * Release the old extractors first, then restore the prepared state, also when the set throws
   * (fe#468: the queue it held is then still there, and stayed stopped). The app controller
   * already stopped its queue and will prepare it itself. */
  private inline fun replaceQueue(items: List<MediaItem>, setItems: () -> Unit) {
    val prepared = items.isNotEmpty() && mediaItemCount > 0 && super.getPlaybackState() != Player.STATE_IDLE
    pausedAt = 0L
    if (prepared) super.stop()
    try {
      setItems()
      updatePlaylistTitle()
    } finally {
      if (prepared) super.prepare()
    }
  }

  /** Run [block] as the service's own move: it is never reported as a remote move or rate. */
  fun <T> internal(block: () -> T): T {
    internalDepth++
    try {
      return block()
    } finally {
      internalDepth--
    }
  }

  /** Run [block] attributed to a known origin (custom session commands, which the session does
   * not attribute through `getControllerForCurrentRequest`). */
  fun <T> withOrigin(remote: Boolean, block: () -> T): T {
    val previous = forcedRemote
    forcedRemote = remote
    try {
      return block()
    } finally {
      forcedRemote = previous
    }
  }

  private fun isRemote(): Boolean = internalDepth == 0 && (forcedRemote ?: hooks.isRemoteRequest())

  /** The call's origin as [MediaKeyLog] shows it. */
  private fun origin(): String =
    if (internalDepth > 0) "the service" else "${hooks.requester() ?: "?"} remote=${isRemote()}"

  private inline fun move(block: () -> Unit) {
    val outermost = moveDepth == 0
    val remote = outermost && isRemote()
    if (outermost) MediaKeyLog.d { "player: move from ${origin()} (items=$mediaItemCount)" }
    moveDepth++
    try {
      block()
    } finally {
      moveDepth--
    }
    if (remote) hooks.onRemoteMove()
  }

  /** The same items of the same load: a book loaded again has the same ids, under a new tag. */
  private fun sameQueue(a: List<MediaItem>, b: List<MediaItem>): Boolean =
    a.size == b.size &&
      a.indices.all { a[it].mediaId == b[it].mediaId && loadOf(a[it]) == loadOf(b[it]) }

  /** The playlist (queue) title the car shows above the chapter list: the book's title. */
  private fun updatePlaylistTitle() {
    val title = if (mediaItemCount > 0) MediaItems.bookTitleOf(getMediaItemAt(0)) else null
    super.setPlaylistMetadata(MediaMetadata.Builder().setTitle(title).build())
  }
}
