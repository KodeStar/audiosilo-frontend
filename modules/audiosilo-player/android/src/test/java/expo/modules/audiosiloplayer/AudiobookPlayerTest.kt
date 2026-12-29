package expo.modules.audiosiloplayer

import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import java.lang.reflect.Proxy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** fe#157: a failed engine reads as stopped, never as a fatal error, so Android Auto keeps its
 * play button (the device run: the car showed the error with no controls, and only a hardware
 * play key started the book again). */
class AudiobookPlayerTest {
  /** The engine's side of the wrapper: just the state it reports and what was asked of it. */
  private class Engine {
    var state = Player.STATE_READY
    var error: PlaybackException? = null
    var items = 1
    var item = 0
    var positionMs = 100_000L
    /** The lengths the engine has read (null = none yet). */
    var timeline: Timeline? = null
    val calls = ArrayList<String>()
    var refuses = false
    var queue = listOf(MediaItem.Builder().setMediaId("old").build())

    val player: Player = Proxy.newProxyInstance(
      Player::class.java.classLoader,
      arrayOf(Player::class.java),
    ) { _, method, args ->
      when (method.name) {
        "getPlaybackState" -> state
        "getPlayerError" -> error
        "getMediaItemCount" -> items
        "stop" -> {
          calls.add("stop")
          state = Player.STATE_IDLE
          Unit
        }
        "getMediaItemAt" -> queue[args!![0] as Int]
        "setMediaItems" -> {
          if (refuses) throw IllegalStateException("refused")
          calls.add("set")
          queue = (args!![0] as List<*>).filterIsInstance<MediaItem>()
          items = queue.size
          Unit
        }
        "setPlaylistMetadata" -> Unit
        "getCurrentMediaItemIndex" -> item
        "getCurrentPosition" -> positionMs
        "getCurrentTimeline" -> timeline ?: Lengths(*arrayOfNulls(items))
        "seekTo" -> {
          // As ExoPlayer does, the new place reads back at once.
          if (args!!.size == 2) item = args[0] as Int
          positionMs = args.last() as Long
          calls.add("seek $item:$positionMs")
          Unit
        }
        "seekToNext", "seekToPrevious", "seekToNextMediaItem", "seekToPreviousMediaItem" -> {
          calls.add(method.name)
          Unit
        }
        "play", "pause", "seekToDefaultPosition" -> {
          calls.add(method.name)
          Unit
        }
        "prepare" -> {
          calls.add("prepare")
          state = Player.STATE_BUFFERING
          error = null
          Unit
        }
        else -> throw UnsupportedOperationException(method.name)
      }
    } as Player
  }

  private object Hooks : AudiobookPlayerHooks {
    override fun isRemoteRequest() = false
    override fun isHeadphoneRequest() = false
    override fun onRemoteMove() = Unit
    override fun onRemoteRate(rate: Float) = Unit
    override fun onRemotePause() = Unit
    override fun holdsPlayAtEnd() = true
    override fun onPlayAtEnd() = Unit
  }

  /** A PlaybackException without its constructor, which reads Android's clock (not on the JVM). */
  private fun anError(): PlaybackException {
    val unsafeClass = Class.forName("sun.misc.Unsafe")
    val field = unsafeClass.getDeclaredField("theUnsafe").apply { isAccessible = true }
    val allocate = unsafeClass.getMethod("allocateInstance", Class::class.java)
    return allocate.invoke(field.get(null), PlaybackException::class.java) as PlaybackException
  }

  @Test fun aFailedEngineReadsAsReadyWithNoError() {
    val engine = Engine().apply {
      state = Player.STATE_IDLE
      error = anError()
    }
    val player = AudiobookPlayer(engine.player, Hooks)
    assertTrue(player.failed)
    assertEquals(Player.STATE_READY, player.playbackState)
    assertNull(player.playerError)
  }

  @Test fun aPlayPreparesTheFailedEngineAgainFirst() {
    val engine = Engine().apply {
      state = Player.STATE_IDLE
      error = anError()
    }
    val player = AudiobookPlayer(engine.player, Hooks)
    assertTrue(player.prepareIfFailed())
    assertEquals(listOf("prepare"), engine.calls)
    assertFalse(player.failed)
    // Prepared, it reads as the engine does again.
    assertEquals(Player.STATE_BUFFERING, player.playbackState)
  }

  @Test fun anEngineThatHasNotFailedReadsAsItIs() {
    val engine = Engine()
    val player = AudiobookPlayer(engine.player, Hooks)
    for (state in listOf(Player.STATE_IDLE, Player.STATE_BUFFERING, Player.STATE_READY, Player.STATE_ENDED)) {
      engine.state = state
      assertFalse(player.failed)
      assertEquals(state, player.playbackState)
      assertFalse(player.prepareIfFailed())
    }
    assertTrue(engine.calls.isEmpty())
  }

  // Idle with nothing loaded is not a book to start again: Media3's resumption answers a play.
  @Test fun anEmptyEngineIsNeverReadAsFailed() {
    val error = anError()
    val engine = Engine().apply {
      state = Player.STATE_IDLE
      this.error = error
      items = 0
    }
    val player = AudiobookPlayer(engine.player, Hooks)
    assertFalse(player.failed)
    assertEquals(Player.STATE_IDLE, player.playbackState)
    assertSame(error, player.playerError)
  }

  @Test fun aCarQueueReleasesTheOldExtractorsBeforeTheSetAndPreparesAgain() {
    val engine = Engine()
    val player = AudiobookPlayer(engine.player, Hooks)
    val next = mutableListOf(MediaItem.Builder().setMediaId("next").build())
    player.setMediaItems(next, 0, 7000L)
    assertEquals(listOf("stop", "set", "prepare"), engine.calls)
    assertEquals(next, engine.queue)
  }

  @Test fun aSetThatThrowsLeavesTheOldQueuePrepared() {
    val engine = Engine().apply { refuses = true }
    val player = AudiobookPlayer(engine.player, Hooks)
    val next = mutableListOf(MediaItem.Builder().setMediaId("next").build())
    assertThrows(IllegalStateException::class.java) { player.setMediaItems(next, 0, 7000L) }
    assertEquals(listOf("stop", "prepare"), engine.calls)
  }

  @Test fun anIdleResumptionNeedsNoStopAndAnAbsorbedSetDoesNothing() {
    val engine = Engine()
    val player = AudiobookPlayer(engine.player, Hooks)
    player.absorbedQueue = engine.queue
    player.setMediaItems(engine.queue.toMutableList(), 0, 0L)
    assertTrue(engine.calls.isEmpty())
    engine.items = 0
    engine.state = Player.STATE_IDLE
    player.absorbedQueue = null
    player.setMediaItems(engine.queue.toMutableList(), 0, 0L)
    assertEquals(listOf("set"), engine.calls)
  }

  // fe#458: Media3 sets the queue a car play was answered with a moment later. The app's load of
  // another book can come first: it goes in, and the older set never puts the old book back.
  @Test fun aLoadBeforeTheAbsorbedSetStands() {
    val engine = Engine()
    val player = AudiobookPlayer(engine.player, Hooks)
    val answered = engine.queue
    player.absorbedQueue = answered
    val next = mutableListOf(MediaItem.Builder().setMediaId("next").build())
    player.setMediaItems(next, 0, 7000L)
    assertEquals(next, engine.queue)
    player.setMediaItems(answered.toMutableList(), 0, 0L)
    assertEquals(next, engine.queue)
  }

  // The same book loaded again has the same ids under a new tag. Skipped, the engine would keep
  // the old tag, and JS would drop every report of it as a superseded load's.
  @Test fun theAppsReloadOfTheSameBookIsNeverAbsorbed() {
    val engine = Engine()
    val reloaded = MediaItem.Builder().setMediaId("old").build()
    val tags = java.util.IdentityHashMap<MediaItem, Double>()
    tags[engine.queue[0]] = 1.0
    tags[reloaded] = 2.0
    val player = AudiobookPlayer(engine.player, Hooks) { tags[it] }
    val answered = engine.queue
    player.absorbedQueue = answered
    player.setMediaItems(mutableListOf(reloaded), 0, 7000L)
    assertSame(reloaded, engine.queue[0])
    player.setMediaItems(answered.toMutableList(), 0, 0L)
    assertSame(reloaded, engine.queue[0])
  }

  // fe#723: the app tells the listener's pause from its own.
  @Test fun aPauseByAnotherControllerIsToldApart() {
    val engine = Engine()
    val lockScreen = Sender()
    AudiobookPlayer(engine.player, lockScreen).pause()
    val app = Sender(remote = false)
    AudiobookPlayer(engine.player, app).pause()
    assertEquals(listOf("pause", "pause"), engine.calls)
    assertEquals(listOf(1, 0), listOf(lockScreen.pauses, app.pauses))
  }

  // fe#729: Media3 answers a play on an ended player with these two calls.
  @Test fun aRemotePlayAtTheEndOfAPartialDownloadIsTheApps() {
    fun pressPlay(hooks: Sender, state: Int): List<String> {
      val engine = Engine().apply { this.state = state }
      val player = AudiobookPlayer(engine.player, hooks)
      player.seekToDefaultPosition()
      player.play()
      return engine.calls
    }
    val headset = Sender().apply { held = true }
    assertEquals(emptyList<String>(), pressPlay(headset, Player.STATE_ENDED))
    assertEquals(listOf(1, 0), listOf(headset.playsAtEnd, headset.moves))
    // The engine's own anywhere else: paused, at the end of a whole book, asked by the app.
    val itself = listOf("seekToDefaultPosition", "play")
    assertEquals(itself, pressPlay(headset, Player.STATE_READY))
    assertEquals(itself, pressPlay(Sender(), Player.STATE_ENDED))
    assertEquals(itself, pressPlay(Sender(remote = false).apply { held = true }, Player.STATE_ENDED))
    assertEquals(1, headset.playsAtEnd)
  }

  // fe#748: however often it is pressed, the last file never starts over.
  @Test fun everyPlayAtAHeldEndLeavesThePlaceThere() {
    val headset = Sender().apply { held = true }
    val engine = Engine().apply { state = Player.STATE_ENDED }
    val player = AudiobookPlayer(engine.player, headset)
    repeat(4) {
      player.seekToDefaultPosition()
      player.play()
    }
    assertEquals(emptyList<String>(), engine.calls)
    assertEquals(100_000L, engine.positionMs)
    assertEquals(listOf(4, 0), listOf(headset.playsAtEnd, headset.moves))
  }

  // ---- Next / previous track (fe#247) ----------------------------------------------------

  /** Who sends the command: anyone but the app by default. */
  private class Sender(val remote: Boolean = true, val headphones: Boolean = false) : AudiobookPlayerHooks {
    var moves = 0
    var pauses = 0
    override fun isRemoteRequest() = remote
    override fun isHeadphoneRequest() = headphones
    override fun onRemoteMove() {
      moves++
    }
    override fun onRemoteRate(rate: Float) = Unit
    override fun onRemotePause() {
      pauses++
    }
    var held = false
    var playsAtEnd = 0
    override fun holdsPlayAtEnd() = held
    override fun onPlayAtEnd() {
      playsAtEnd++
    }
  }

  private fun configure(trackKeysSkip: Boolean) =
    PlayerConfig.update(null, 0L, jumpForwardMs = 30_000, jumpBackwardMs = 15_000, trackKeysSkip = trackKeysSkip)

  @After fun resetConfig() = configure(trackKeysSkip = true)

  private val skips = listOf("seek 0:130000", "seek 0:115000")

  @Test fun aTransportCommandStepsByChapterWhateverTheKeysDo() {
    for (skip in listOf(true, false)) {
      configure(trackKeysSkip = skip)
      val engine = Engine().apply { items = 3 }
      val systemUi = Sender()
      val player = AudiobookPlayer(engine.player, systemUi)
      player.seekToNext()
      player.seekToPrevious()
      player.seekToNextMediaItem()
      player.seekToPreviousMediaItem()
      assertEquals(
        listOf("seekToNext", "seekToPrevious", "seekToNextMediaItem", "seekToPreviousMediaItem"),
        engine.calls,
      )
      assertEquals(4, systemUi.moves)
    }
  }

  @Test fun anLeAudioHeadsetsCommandsFollowTheChoice() {
    for ((skip, expected) in listOf(true to skips, false to listOf("seekToNext", "seekToPrevious"))) {
      configure(trackKeysSkip = skip)
      val engine = Engine().apply { items = 3 }
      val headset = Sender(headphones = true)
      val player = AudiobookPlayer(engine.player, headset)
      player.seekToNext()
      player.seekToPrevious()
      assertEquals(expected, engine.calls)
      assertEquals(2, headset.moves)
    }
  }

  /** Whether a book of this many items takes track keys. */
  private fun takesKeys(items: Int) =
    AudiobookPlayer(Engine().apply { this.items = items }.player, Hooks).takesTrackKeys

  @Test fun aTrackKeySkipsEvenInABookOfOneItem() {
    configure(trackKeysSkip = true)
    // No request is in progress for a key, and it still counts as the listener's, once each.
    val none = Sender(remote = false)
    val engine = Engine().apply { items = 1 }
    val player = AudiobookPlayer(engine.player, none)
    assertTrue(player.takesTrackKeys)
    player.trackKey(forward = true)
    player.trackKey(forward = false)
    assertEquals(skips, engine.calls)
    assertEquals(2, none.moves)
  }

  @Test fun aTrackKeyIsMedia3sWhereChaptersAreChosenOrNothingIsLoaded() {
    configure(trackKeysSkip = false)
    assertFalse(takesKeys(items = 3))
    configure(trackKeysSkip = true)
    assertTrue(takesKeys(items = 3))
    assertFalse(takesKeys(items = 0))
  }

  @Test fun aHeadsetsDoubleTapFollowsTheChoiceAndTheNextCommandAfterItDoesNot() {
    fun doubleTapThenCommand(): List<String> {
      val engine = Engine().apply { items = 3 }
      val sender = Sender()
      val player = AudiobookPlayer(engine.player, sender)
      player.playPauseKeyInProgress = true
      player.seekToNext()
      player.playPauseKeyInProgress = false
      player.seekToNext()
      assertEquals(2, sender.moves)
      return engine.calls
    }
    configure(trackKeysSkip = true)
    assertEquals(listOf("seek 0:130000", "seekToNext"), doubleTapThenCommand())
    configure(trackKeysSkip = false)
    assertEquals(listOf("seekToNext", "seekToNext"), doubleTapThenCommand())
  }

  // ---- Skips across chapters and files (fe#247; the arithmetic: SkipPlaceTest) ------------

  /** The third of four chapters, 3 s in. A play or a pause would show in its calls. */
  private fun inChapterThree() = Engine().apply {
    items = 4
    item = 2
    positionMs = 3_000L
  }

  /** The player over [engine], each item [seconds] long as the server has it (0 = unknown). */
  private fun playerOf(engine: Engine, hooks: AudiobookPlayerHooks, seconds: Double = 600.0) =
    AudiobookPlayer(engine.player, hooks, entryOf = { TimelineMap.Entry(0, 0.0, 0.0, seconds, clip = false) })

  @Test fun aSkipBackPastAChaptersStartIsOneMoveToThePlaceItself() {
    val engine = inChapterThree()
    val headset = Sender()
    playerOf(engine, headset).trackKey(forward = false)
    assertEquals(listOf("seek 1:588000"), engine.calls)
    assertEquals(1, headset.moves)
  }

  @Test fun quickPressesAddUp() {
    val engine = inChapterThree().apply { positionMs = 20_000L }
    val headset = Sender()
    val player = playerOf(engine, headset)
    repeat(3) { player.seekBack() }
    repeat(2) { player.seekForward() }
    assertEquals(
      listOf("seek 2:5000", "seek 1:590000", "seek 1:575000", "seek 2:5000", "seek 2:35000"),
      engine.calls,
    )
    assertEquals(5, headset.moves)
  }

  @Test fun aChapterOfUnknownLengthIsNeverAPlaceToStick() {
    val engine = inChapterThree()
    val player = playerOf(engine, Hooks, seconds = 0.0)
    repeat(2) { player.seekBack() }
    assertEquals(listOf("seek 2:0", "seek 1:0"), engine.calls)
  }

  @Test fun theEnginesOwnReadingOfALengthComesFirst() {
    val engine = inChapterThree().apply { timeline = Lengths(null, 500_000L, null, null) }
    playerOf(engine, Hooks).seekBack()
    assertEquals(listOf("seek 1:488000"), engine.calls)
  }

  /** A queue the engine has read these lengths of (ms, null = not opened yet). */
  private class Lengths(private vararg val ms: Long?) : Timeline() {
    override fun getWindowCount() = ms.size
    override fun getWindow(index: Int, window: Window, projectionUs: Long) = window.apply {
      durationUs = ms[index]?.times(1000) ?: androidx.media3.common.C.TIME_UNSET
    }
    override fun getPeriodCount() = ms.size
    override fun getPeriod(index: Int, period: Period, setIds: Boolean) = period
    override fun getIndexOfPeriod(uid: Any) = -1
    override fun getUidOfPeriod(index: Int): Any = index
  }

  @Test fun theResumeRewindStaysInItsChapterAndIsNoMove() {
    PlayerConfig.update(null, 30_000L, jumpForwardMs = 30_000, jumpBackwardMs = 15_000, trackKeysSkip = true)
    val engine = inChapterThree().apply { positionMs = 100L }
    val headset = Sender()
    val player = playerOf(engine, headset)
    player.pause()
    Thread.sleep(600)
    player.play()
    assertEquals(listOf("pause", "seek 2:0", "play"), engine.calls)
    assertEquals(0, headset.moves)
  }
}
