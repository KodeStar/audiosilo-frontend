package expo.modules.audiosiloplayer

import org.junit.Assert.assertEquals
import org.junit.Test

/** fe#723: JS's limits with the screen off. */
class OneTickTest {
  private val pending = LinkedHashMap<Runnable, Long>()
  private val awake = ArrayList<Long>()
  private var ticks = 0
  private val one = OneTick(
    schedule = { r, ms -> pending[r] = ms },
    cancel = { pending.remove(it) },
    keepAwake = { awake.add(it) },
    tick = { ticks++ },
  )

  @Test fun ticksOnceAtTheTimeAskedLast() {
    one.askIn(10_000)
    one.askIn(3_000)
    assertEquals(listOf(3_000L), pending.values.toList())
    pending.keys.first().run()
    assertEquals(1, ticks)
  }

  @Test fun keepsThePhoneAwakeUntilTheTickAndLetsGoWithNone() {
    one.askIn(10_000)
    one.askIn(0)
    assertEquals(listOf(10_000 + OneTick.GRACE_MS, 0L), awake)
    assertEquals(emptyMap<Runnable, Long>(), pending)
  }

  @Test fun neverKeepsItAwakeForALongWait() {
    one.askIn(OneTick.MAX_AWAKE_MS + 1)
    assertEquals(listOf(0L), awake)
    assertEquals(1, pending.size)
  }
}
