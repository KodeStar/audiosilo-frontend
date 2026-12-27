package expo.modules.audiosiloplayer

import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import java.lang.reflect.Proxy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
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
    val calls = ArrayList<String>()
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
          calls.add("set")
          queue = (args!![0] as List<*>).filterIsInstance<MediaItem>()
          items = queue.size
          Unit
        }
        "setPlaylistMetadata" -> Unit
        "getCurrentPosition" -> 100_000L
        "getDuration" -> 600_000L
        "seekTo" -> {
          calls.add("seek ${args!!.last()}")
          Unit
        }
        "seekToNext", "seekToPrevious", "seekToNextMediaItem", "seekToPreviousMediaItem" -> {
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
    override fun onRemoteMove() = Unit
    override fun onRemoteRate(rate: Float) = Unit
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

  // ---- Next / previous track (fe#247) ----------------------------------------------------

  /** Who sends the command: a headset or the lock screen by default. */
  private class Sender(val remote: Boolean = true, val car: Boolean = false) : AudiobookPlayerHooks {
    var moves = 0
    override fun isRemoteRequest() = remote
    override fun isCarRequest() = car
    override fun onRemoteMove() {
      moves++
    }
    override fun onRemoteRate(rate: Float) = Unit
  }

  private fun configure(trackKeysSkip: Boolean) =
    PlayerConfig.update(null, 0L, jumpForwardMs = 30_000, jumpBackwardMs = 15_000, trackKeysSkip = trackKeysSkip)

  @After fun resetConfig() = configure(trackKeysSkip = true)

  /** The engine's calls for each transport command, sent by [sender] with [items] chapters. */
  private fun commands(sender: AudiobookPlayerHooks, items: Int = 3): List<String> {
    val engine = Engine().apply { this.items = items }
    val player = AudiobookPlayer(engine.player, sender)
    player.seekToNext()
    player.seekToPrevious()
    player.seekToNextMediaItem()
    player.seekToPreviousMediaItem()
    return engine.calls
  }

  private val skips = listOf("seek 130000", "seek 85000")
  private val chapters = listOf("seekToNext", "seekToPrevious", "seekToNextMediaItem", "seekToPreviousMediaItem")

  @Test fun aHeadsetsNextAndPreviousSkipByDefault() {
    configure(trackKeysSkip = true)
    val headset = Sender()
    assertEquals(skips + skips, commands(headset))
    // Each the listener's own move, told once.
    assertEquals(4, headset.moves)
  }

  @Test fun aHeadsetsNextAndPreviousStepByChapterWhereChosen() {
    configure(trackKeysSkip = false)
    assertEquals(chapters, commands(Sender()))
  }

  @Test fun theCarsAndTheAppsStayChapters() {
    configure(trackKeysSkip = true)
    assertEquals(chapters, commands(Sender(car = true)))
    assertEquals(chapters, commands(Sender(remote = false)))
  }

  /** Whether each of a next and a previous key was taken, and the engine's calls. */
  private fun keys(fromCar: Boolean, items: Int, sender: AudiobookPlayerHooks = Sender(remote = false)): Pair<List<Boolean>, List<String>> {
    val engine = Engine().apply { this.items = items }
    val player = AudiobookPlayer(engine.player, sender)
    val taken = listOf(player.trackKey(true, fromCar), player.trackKey(false, fromCar))
    return Pair(taken, engine.calls)
  }

  @Test fun aTrackKeySkipsEvenInABookOfOneItem() {
    configure(trackKeysSkip = true)
    // No request is in progress for a key, and it still counts as the listener's.
    val none = Sender(remote = false)
    assertEquals(Pair(listOf(true, true), skips), keys(fromCar = false, items = 1, sender = none))
    assertEquals(2, none.moves)
    assertEquals(Pair(listOf(true, true), skips), keys(fromCar = false, items = 3))
  }

  @Test fun aCarsTrackKeyStepsByChapterAndDoesNothingWithoutOne() {
    configure(trackKeysSkip = true)
    assertEquals(Pair(listOf(true, true), chapters.take(2)), keys(fromCar = true, items = 3))
    assertEquals(Pair(listOf(true, true), emptyList<String>()), keys(fromCar = true, items = 1))
  }

  @Test fun aTrackKeyIsMedia3sWhereChaptersAreChosenOrNothingIsLoaded() {
    configure(trackKeysSkip = false)
    assertEquals(Pair(listOf(false, false), emptyList<String>()), keys(fromCar = false, items = 3))
    configure(trackKeysSkip = true)
    assertEquals(Pair(listOf(false, false), emptyList<String>()), keys(fromCar = false, items = 0))
  }
}
