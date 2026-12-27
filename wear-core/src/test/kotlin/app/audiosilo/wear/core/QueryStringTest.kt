// Ported from watch-core/Tests/WatchCoreTests/QueryStringTests.swift: every character but RFC
// 3986's unreserved ones percent-encoded, so Go's query parser reads a book path back exactly (a raw
// `;` drops the pair, a raw `+` is a space). Plus Wear's sync triggers (SyncSchedule).
package app.audiosilo.wear.core

import java.net.URI
import java.net.URLDecoder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QueryStringTest {
  @Test
  fun encodesEverythingButTheUnreservedCharacters() {
    assertEquals("path=Smith%3B%20Jones%2FBook%201.m4b", QueryString.encode(mapOf("path" to "Smith; Jones/Book 1.m4b")))
    assertEquals("path=C%2B%2B%20%26%20Tom%3DJerry", QueryString.encode(mapOf("path" to "C++ & Tom=Jerry")))
    assertEquals("path=100%25%20%231%3F%20a%2Cb", QueryString.encode(mapOf("path" to "100% #1? a,b")))
    assertEquals("path=A-Z_a.z~09", QueryString.encode(mapOf("path" to "A-Z_a.z~09")))
  }

  @Test
  fun encodesNonASCIIAsUTF8() {
    assertEquals(
      "path=Bront%C3%AB%2FJane%20Eyre%20%F0%9F%93%9A.mp3",
      QueryString.encode(mapOf("path" to "Brontë/Jane Eyre 📚.mp3")),
    )
  }

  @Test
  fun sortsByNameAndEncodesNames() {
    assertEquals(
      "download=1&kind=watch&path=a",
      QueryString.encode(mapOf("path" to "a", "kind" to "watch", "download" to "1")),
    )
    assertEquals("a%20b=c", QueryString.encode(mapOf("a b" to "c")))
    assertEquals("", QueryString.encode(emptyMap()))
  }

  @Test
  fun readsBackAsTheValuesSent() {
    val query =
      mapOf("path" to "Smith; Jones/Book +1 & 2=3 %41 #?/Brontë 📚.mp3", "rendition" to "watch", "download" to "1")
    val url = "http://192.168.1.10:8080/api/v1/libraries/3/stream?" + QueryString.encode(query)
    val raw = URI(url).rawQuery
    val read =
      raw.split("&").associate {
        val (k, v) = it.split("=", limit = 2)
        URLDecoder.decode(k, "UTF-8") to URLDecoder.decode(v, "UTF-8")
      }
    assertEquals(query, read)
    assertFalse(url.contains(";"))
  }
}

class SyncScheduleTest {
  private val triggers = SyncSchedule.Trigger.entries

  @Test
  fun nothingWaitingSchedulesNothing() {
    for (t in triggers) {
      for (front in listOf(true, false)) {
        assertEquals(SyncSchedule.Plan(false, false, false), SyncSchedule.plan(t, 0, front))
      }
    }
    assertFalse(SyncSchedule.foregroundTimer(0, true))
  }

  @Test
  fun inFrontTheAppSendsItself() {
    for (t in triggers - SyncSchedule.Trigger.BACKGROUND) {
      assertEquals("$t", SyncSchedule.Plan(flushNow = true, expedite = false, backstop = true), SyncSchedule.plan(t, 3, true))
    }
    assertTrue(SyncSchedule.foregroundTimer(3, true))
  }

  // Decision 9: expedited when a span closes with events unsent or the app backgrounds.
  @Test
  fun inTheBackgroundTheWorkerSendsExpedited() {
    assertEquals(
      SyncSchedule.Plan(flushNow = false, expedite = true, backstop = true),
      SyncSchedule.plan(SyncSchedule.Trigger.BACKGROUND, 3, true),
    )
    for (t in triggers) {
      assertEquals("$t", SyncSchedule.Plan(flushNow = false, expedite = true, backstop = true), SyncSchedule.plan(t, 1, false))
    }
    assertFalse("no 60 s timer in the background", SyncSchedule.foregroundTimer(3, false))
  }

  // fe#285: an expedite while a run is going enqueues one after it (KEEP dropped it, and a span
  // closed after that run's last look waited for the backstop); one still waiting to start is enough.
  @Test
  fun anExpediteFollowsARunGoingOnceAndARunWaitingIsEnough() {
    val gate = ExpediteGate()
    assertEquals("nothing enqueued: enqueue", ExpediteGate.Enqueue.APPEND, gate.ask("a"))
    assertNull("that run has not started: it sends this too", gate.ask("b"))
    gate.started("a")
    assertEquals("a span closed while it runs: one run after it", ExpediteGate.Enqueue.APPEND, gate.ask("c"))
    assertNull(gate.ask("d"))
    gate.started("c")
    gate.started("c")
    assertEquals(ExpediteGate.Enqueue.APPEND, gate.ask("e"))
    gate.cancelled()
    assertEquals("signed out, the runs cancelled: enqueue again", ExpediteGate.Enqueue.APPEND, gate.ask("f"))
  }

  // fe#411: the backstop's run (no ask) starting while an expedited run waits does not open the
  // gate, nor does a retry of a run that already started: either would append a second run behind
  // the one still waiting.
  @Test
  fun onlyTheWaitingAsksRunOpensTheGate() {
    val gate = ExpediteGate()
    assertEquals(ExpediteGate.Enqueue.APPEND, gate.ask("a"))
    gate.started(null)
    assertNull("the backstop ran: the expedited run still waits", gate.ask("b"))
    gate.started("a")
    assertEquals(ExpediteGate.Enqueue.APPEND, gate.ask("c"))
    gate.started("a")
    assertNull("a's retry started: c still waits", gate.ask("d"))
    gate.started("c")
    assertEquals(ExpediteGate.Enqueue.APPEND, gate.ask("e"))
  }

  // fe#414: a run that throws fails every run appended after it, even one appended before
  // WorkManager records the failure. The next ask replaces the chain, once; the backstop's run is
  // a chain of its own and changes nothing.
  @Test
  fun aFailedRunsChainIsReplacedNeverAppendedTo() {
    val gate = ExpediteGate()
    assertEquals(ExpediteGate.Enqueue.APPEND, gate.ask("a"))
    gate.started("a")
    assertEquals("a span closed while a runs: b after it", ExpediteGate.Enqueue.APPEND, gate.ask("b"))
    assertTrue("a threw: its chain (b too) fails", gate.failed("a"))
    assertEquals("a new chain, not one appended to the failing run", ExpediteGate.Enqueue.REPLACE, gate.ask("c"))
    assertNull("c waits: it sends this too", gate.ask("d"))
    gate.started("c")
    assertEquals("c's chain is sound: after it", ExpediteGate.Enqueue.APPEND, gate.ask("e"))

    val backstop = ExpediteGate()
    assertEquals(ExpediteGate.Enqueue.APPEND, backstop.ask("a"))
    assertFalse("the backstop's run threw", backstop.failed(null))
    assertNull("the expedited run still waits", backstop.ask("b"))
    backstop.started("a")
    assertEquals(ExpediteGate.Enqueue.APPEND, backstop.ask("c"))

    val signedOut = ExpediteGate()
    assertTrue(signedOut.failed("a"))
    signedOut.cancelled()
    assertEquals("cancelled after: enqueue afresh", ExpediteGate.Enqueue.APPEND, signedOut.ask("b"))
  }

  // fe#459: an ask let go because its enqueue may not have been made (a full disk) takes the place of
  // the one still waiting for room, so it must replace the failed chain too.
  @Test
  fun anAskLetGoBeforeItReplacedTheFailedChainLeavesThatToTheNext() {
    val gate = ExpediteGate()
    assertEquals(ExpediteGate.Enqueue.APPEND, gate.ask("a"))
    gate.unscheduled()
    assertEquals("nothing failed: appended", ExpediteGate.Enqueue.APPEND, gate.ask("b"))
    assertTrue(gate.failed("b"))
    gate.unscheduled()
    assertEquals("no ask since b threw", ExpediteGate.Enqueue.REPLACE, gate.ask("c"))
    gate.unscheduled()
    assertEquals("c's replacement may not have been enqueued", ExpediteGate.Enqueue.REPLACE, gate.ask("d"))
    gate.started("d")
    gate.unscheduled()
    assertEquals("d started the new chain", ExpediteGate.Enqueue.APPEND, gate.ask("e"))
  }

  // A run that will never start (behind an older build's run, which carries no ask, that threw) no
  // longer holds every expedite back once WorkManager holds no run still to finish; a newer ask stays.
  @Test
  fun anAskWhoseRunWillNeverStartIsLetGo() {
    val gate = ExpediteGate()
    assertEquals(ExpediteGate.Enqueue.APPEND, gate.ask("a"))
    assertEquals("a", gate.waitingAsk())
    assertFalse("the older build's run threw: the gate never hears of a", gate.failed(null))
    assertNull("a still waits, to the gate", gate.ask("b"))
    gate.lost("a")
    assertNull(gate.waitingAsk())
    assertEquals(ExpediteGate.Enqueue.APPEND, gate.ask("c"))
    gate.lost("a")
    assertEquals("a newer ask stays", "c", gate.waitingAsk())
    assertNull(gate.ask("d"))
  }

  @Test
  fun aFailedRunIsReplacedWhileEventsWaitAFewTimesInARow() {
    assertTrue(SyncSchedule.replaceFailed(0, 1))
    assertFalse("nothing waits", SyncSchedule.replaceFailed(0, 0))
    assertTrue(SyncSchedule.replaceFailed(SyncSchedule.MAX_REPLACEMENTS - 1, 1))
    assertFalse("throws each time: left to the next trigger or the backstop", SyncSchedule.replaceFailed(SyncSchedule.MAX_REPLACEMENTS, 1))
  }
}
