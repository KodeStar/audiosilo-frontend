package expo.modules.audiosiloplayer

import expo.modules.kotlin.Promise
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** fe#458: a load or a move with no controller to take it is refused, never told as landed. */
class ConnectedOrRefuseTest {
  private class Answers : Promise {
    val told = ArrayList<String>()

    override fun resolve(value: Any?) {
      told.add("resolved")
    }

    override fun reject(code: String?, message: String?, cause: Throwable?) {
      told.add("rejected $code")
    }
  }

  @Test fun noControllerRejects() {
    val promise = Answers()
    assertNull(connectedOrRefuse<Any>(null, promise))
    assertEquals(listOf("rejected ERR_NO_CONTROLLER"), promise.told)
  }

  @Test fun aControllerIsGivenAndThePromiseLeftToTheCall() {
    val promise = Answers()
    val controller = Any()
    assertSame(controller, connectedOrRefuse(controller, promise))
    assertTrue(promise.told.isEmpty())
  }
}
