package expo.modules.audiosiloplayer

import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import java.lang.reflect.Proxy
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
}
