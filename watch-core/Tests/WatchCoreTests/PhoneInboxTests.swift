import XCTest
@testable import WatchCore

@MainActor
final class PhoneInboxTests: XCTestCase {
  func testDeliveryCountsBeforeMainCanDecodeAndUntilTheBookTakesItsTurn() async {
    let inbox = PhoneInbox()
    var handled = false
    inbox.deliver {
      inbox.enqueue { handled = true }
    }
    // Still in the same main-actor turn as deliver: its main-queue handoff cannot have run.
    XCTAssertFalse(handled)
    XCTAssertTrue(inbox.hasPendingWork)
    let complete = await inbox.wait(until: .now.advanced(by: .seconds(5)))
    XCTAssertTrue(complete)
    XCTAssertTrue(handled)
  }

  func testExpiredWakeLeavesTheBlockedTurnAndTheFollowingBookInOrder() async {
    let inbox = PhoneInbox()
    let exchange = AsyncStream<Void>.makeStream()
    let expired = expectation(description: "connectivity wake ends before exchange")
    var handled: [String] = []
    inbox.enqueue {
      for await _ in exchange.stream {}
      handled.append("pair")
    }
    inbox.enqueue { handled.append("book") }
    let wake = Task {
      let complete = await inbox.wait(until: .now.advanced(by: .milliseconds(50)))
      XCTAssertFalse(complete)
      expired.fulfill()
    }
    await fulfillment(of: [expired], timeout: 5)
    XCTAssertTrue(handled.isEmpty)
    exchange.continuation.finish()
    await wake.value
    await inbox.wait()
    XCTAssertEqual(handled, ["pair", "book"])
  }

  func testServerCheckLetsLaterMessagesRunAndCanReleaseTheBookInTheSameWake() async {
    let inbox = PhoneInbox()
    let response = AsyncStream<Void>.makeStream()
    let removed = expectation(description: "remove handled while /server is waiting")
    var handled: [String] = []
    inbox.enqueue {
      inbox.checkServer {
        for await _ in response.stream {}
        handled.append("server")
      }
    }
    inbox.enqueue { handled.append("book") }
    inbox.enqueue {
      handled.append("remove")
      removed.fulfill()
    }
    await fulfillment(of: [removed], timeout: 5)
    XCTAssertEqual(handled, ["book", "remove"])
    XCTAssertTrue(inbox.hasPendingWork)
    response.continuation.finish()
    let complete = await inbox.wait(until: .now.advanced(by: .seconds(5)))
    XCTAssertTrue(complete)
    XCTAssertEqual(handled, ["book", "remove", "server"])
  }

  func testReplacementWaitsOnlyForItsOwnServerCheck() async {
    let inbox = PhoneInbox()
    let first = AsyncStream<Void>.makeStream()
    let second = AsyncStream<Void>.makeStream()
    let began = expectation(description: "first account checks the server")
    inbox.checkServer {
      began.fulfill()
      for await _ in first.stream {}
    }
    await fulfillment(of: [began], timeout: 5)
    inbox.checkServer { for await _ in second.stream {} }
    first.continuation.finish()
    let complete = await inbox.wait(until: .now.advanced(by: .milliseconds(50)))
    XCTAssertFalse(complete)
    second.continuation.finish()
    await inbox.wait()
    XCTAssertFalse(inbox.hasPendingWork)
  }
}
