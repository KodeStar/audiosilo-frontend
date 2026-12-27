package expo.modules.audiosiloplayer

import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player

/** What [AudiobookPlayer] asks of its service (the session knows who sent a command). */
interface AudiobookPlayerHooks {
  /** True when the Player call in progress came from a controller other than the app's own
   * (`MediaSession.getControllerForCurrentRequest`, see [AudiosiloPlayerService]). */
  fun isRemoteRequest(): Boolean

  /** True when that controller is the car (Android Auto, Automotive), whose next and previous
   * are chapter buttons whatever the headphone buttons do. */
  fun isCarRequest(): Boolean = false

  /** A remote seek/skip/chapter jump just landed (the player's position is already the new one). */
  fun onRemoteMove()

  /** A remote controller changed the speed; [rate] is already applied. */
  fun onRemoteRate(rate: Float)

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
 *    buttons (and any other controller) honor the Settings value.
 *  - **Next / previous track** from headphones, a keyboard or the lock screen skip by those
 *    intervals too, unless the listener chose chapters (fe#247, [PlayerConfig.trackKeysSkip]):
 *    [seekToNext] and its kin for a transport command, [trackKey] for a key. The car's own
 *    always step by chapter, and so do the app's.
 *  - **Remote moves**: every seek entry point reports, once it landed, a move that a
 *    controller OTHER than the app asked for ([AudiobookPlayerHooks.onRemoteMove]), so JS can
 *    lower its resume floor for a lock-screen scrub. Not reported: the app's own seeks, the
 *    auto-rewind inside [play] ([internal]), Smart speed's silence skips and a file/clip
 *    advancing at its end (neither calls a seek method on this wrapper).
 *  - **Remote speed**: a controller other than the app changing the speed is reported too.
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
  /** An item's load tag ([MediaItems.loadOf]); the JVM tests, whose Bundles are stubs, give their own. */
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

  override fun play() {
    MediaKeyLog.d { "player: play from ${origin()}" }
    val maxMs = PlayerConfig.autoRewindMaxMs
    if (maxMs > 0 && pausedAt > 0L) {
      val rewind = minOf(maxMs, System.currentTimeMillis() - pausedAt)
      // The rewind is ours, not the listener's move: it must never lower JS's resume floor.
      if (rewind > 500) internal { seekBackBy(rewind) }
    }
    pausedAt = 0L
    prepareIfFailed()
    super.play()
  }

  override fun pause() {
    MediaKeyLog.d { "player: pause from ${origin()}" }
    pausedAt = System.currentTimeMillis()
    super.pause()
  }

  // Seek by the user-configured Settings intervals (live from PlayerConfig), clamped
  // within the current item/clip - NOT ExoPlayer's build-time fixed increment, which
  // ignored the Settings value (the lock screen always jumped 30s). The increment
  // getters report the same values so anything displaying them stays truthful.
  override fun getSeekBackIncrement(): Long = PlayerConfig.jumpBackwardMs
  override fun getSeekForwardIncrement(): Long = PlayerConfig.jumpForwardMs

  override fun seekBack() = move { seekBackBy(PlayerConfig.jumpBackwardMs) }

  override fun seekForward() = move {
    val max = if (duration != C.TIME_UNSET) duration else Long.MAX_VALUE
    seekTo(minOf(max, currentPosition + PlayerConfig.jumpForwardMs))
  }

  private fun seekBackBy(ms: Long) = seekTo(maxOf(0L, currentPosition - ms))

  // Every seek entry point a controller can reach. ExoPlayer implements the compound ones
  // (seekToPrevious, seekToNextMediaItem...) internally, so each needs its own wrapper.
  override fun seekTo(positionMs: Long) = move { super.seekTo(positionMs) }
  override fun seekTo(mediaItemIndex: Int, positionMs: Long) = move { super.seekTo(mediaItemIndex, positionMs) }
  override fun seekToDefaultPosition() = move { super.seekToDefaultPosition() }
  override fun seekToDefaultPosition(mediaItemIndex: Int) = move { super.seekToDefaultPosition(mediaItemIndex) }
  override fun seekToPrevious() = if (skipsInstead()) seekBack() else previousChapter()
  override fun seekToPreviousMediaItem() =
    if (skipsInstead()) seekBack() else move { super.seekToPreviousMediaItem() }
  override fun seekToNext() = if (skipsInstead()) seekForward() else nextChapter()
  override fun seekToNextMediaItem() =
    if (skipsInstead()) seekForward() else move { super.seekToNextMediaItem() }

  private fun nextChapter() = move { super.seekToNext() }
  private fun previousChapter() = move { super.seekToPrevious() }

  /** Whether the next / previous in progress is a press that skips: from outside the app and
   * the car, while the listener's choice is to skip. */
  private fun skipsInstead(): Boolean =
    PlayerConfig.trackKeysSkip && isRemote() && !hooks.isCarRequest()

  /**
   * A next ([forward]) or previous track KEY, taken before Media3 sees it: Media3 drops one the
   * player has no next item for (a book of one item, the last chapter) and re-attributes a
   * car's to the notification. False = not taken (chapters are the choice, or nothing is
   * loaded): Media3 handles it as ever.
   */
  fun trackKey(forward: Boolean, fromCar: Boolean): Boolean {
    if (!PlayerConfig.trackKeysSkip || mediaItemCount == 0) return false
    withOrigin(remote = true) {
      if (!fromCar) {
        if (forward) seekForward() else seekBack()
      } else if (mediaItemCount > 1) { // as getAvailableCommands: nothing with a single item
        if (forward) nextChapter() else previousChapter()
      }
    }
    return true
  }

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
   * Release the old extractors first, then restore the prepared state. The app controller
   * already stopped its queue and will prepare it itself. */
  private inline fun replaceQueue(items: List<MediaItem>, setItems: () -> Unit) {
    val prepared = items.isNotEmpty() && mediaItemCount > 0 && super.getPlaybackState() != Player.STATE_IDLE
    pausedAt = 0L
    if (prepared) super.stop()
    setItems()
    updatePlaylistTitle()
    if (prepared) super.prepare()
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
