// Address picking (src/lib/server-address.test.ts, src/lib/url-host.test.ts and
// connect-model.test.ts's pairingFallback), the rendition state machine, the phone-watch
// messages, the client header and the wire shapes.
import XCTest

@testable import WatchCore

/// A probe that records every address it was asked (with no token: it is given only a URL)
/// and answers from `ids`. A pick asks two at once.
final class ProbeLog: @unchecked Sendable {
  var asked: [String] = []
  var ids: [String: String]
  private let lock = NSLock()
  init(_ ids: [String: String] = [:]) { self.ids = ids }
  var probe: ServerProbe {
    { url in
      self.lock.withLock {
        self.asked.append(url)
        return self.ids[url].map { ServerAnswer(base: url, id: $0) }
      }
    }
  }
}

/// A probe that holds each ask until the test answers that address.
@MainActor
final class HeldProbe {
  var asked: [String] = []
  private var waiting: [(url: String, c: CheckedContinuation<String?, Never>)] = []
  var probe: ServerProbe {
    { url in await self.ask(url).map { ServerAnswer(base: url, id: $0) } }
  }

  private func ask(_ url: String) async -> String? {
    asked.append(url)
    return await withCheckedContinuation { waiting.append((url, $0)) }
  }

  func asks(_ count: Int) async {
    for _ in 0..<100_000 where asked.count < count { await Task.yield() }
    if asked.count < count { XCTFail("asked \(asked)") }
  }

  func answer(_ url: String, _ serverId: String?) async {
    while !asked.contains(url) { await Task.yield() }
    while let i = waiting.firstIndex(where: { $0.url == url }) { waiting.remove(at: i).c.resume(returning: serverId) }
  }
}

// fe#519, fe#560: the token waits for an address to answer as the account's server (a launch's
// Refresh, the pull before play, a wake's flush), and goes nowhere while none does.
@MainActor
final class AddressPickTests: XCTestCase {
  let paired = "https://paired.example"
  let away = "https://away.example"
  let lan = "http://192.168.1.10:8080"
  var addrs: ServerAddresses { ServerAddresses(home: nil, away: away) }

  func testATokenAtALaunchWaitsForThePickInFlight() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: addrs), "not before the paired URL was asked")
    XCTAssertEqual(pick.base(serverURL: paired, addresses: addrs), paired, "what carries no token still asks it")
    let launch = Task { await pick.repick(serverURL: paired, addresses: addrs, serverId: "srv") }
    let refresh = Task { await pick.proven(serverURL: paired, addresses: addrs, serverId: "srv") }
    await held.answer(paired, nil)  // a captive page or a gateway error
    await held.answer(away, "srv")
    let url = await refresh.value
    await launch.value
    XCTAssertEqual(url, away)
    XCTAssertEqual(held.asked, [paired, away], "the launch's probe is joined, not asked again")
  }

  // Allowed: the only address, once it answered as this server.
  func testTheOnlyAddressIsAskedBeforeTheTokenGoesThere() async {
    let log = ProbeLog([paired: "srv"])
    let pick = AddressPick(probe: log.probe)
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: nil))
    let url = await pick.proven(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertEqual(url, paired)
    XCTAssertEqual(pick.current, paired)
    let again = await pick.proven(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertEqual(again, paired)
    XCTAssertEqual(log.asked, [paired], "remembered as long as the pick")
  }

  // The watch slept, or was carried away from the paired URL's network: an old answer is no proof.
  func testAnOldAnswerIsNoProof() async {
    let log = ProbeLog([paired: "srv"])
    var now = ContinuousClock.now
    let pick = AddressPick(probe: log.probe, now: { now })
    await pick.repick(serverURL: paired, addresses: nil, serverId: "srv")
    now += .seconds(89)
    XCTAssertEqual(pick.tokenBase(serverURL: paired, addresses: nil), paired)
    now += .seconds(1)
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: nil))
    XCTAssertEqual(pick.base(serverURL: paired, addresses: nil), paired, "still the one shown")
    let again = await pick.proven(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertEqual(again, paired, "asked again, with no token")
    XCTAssertEqual(log.asked, [paired, paired])
    now += .seconds(60)
    XCTAssertEqual(pick.tokenBase(serverURL: paired, addresses: nil), paired, "proven afresh")
    now += .seconds(3600)
    log.ids = [paired: "other"]
    let elsewhere = await pick.proven(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertNil(elsewhere, "another box holds the address on this network")
    let upload = await pick.provenBase(paired, serverURL: paired, addresses: nil, serverId: "srv") != nil
    XCTAssertFalse(upload)
  }

  // Suspended with a probe in flight: its answer, read much later, may be another network's.
  func testAnAnswerReadLateIsNoProof() async {
    let held = HeldProbe()
    var now = ContinuousClock.now
    let pick = AddressPick(probe: held.probe, now: { now })
    let wake = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv", home: { false }) }
    await held.asks(1)
    now += .seconds(3600)
    await held.answer(paired, "srv")
    let url = await wake.value
    XCTAssertNil(url)
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: nil))
    let upload = Task { await pick.provenBase(paired, serverURL: paired, addresses: nil, serverId: "srv") != nil }
    await held.asks(2)
    now += .seconds(90)
    await held.answer(paired, "srv")
    let proven = await upload.value
    XCTAssertFalse(proven)
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: nil))
  }

  // In front at home, the 90 s recheck: the pick does not leave for away while home is asked again.
  func testAnAgedHomeIsAskedAgainOnItsOwn() async {
    let held = HeldProbe()
    var now = ContinuousClock.now
    let pick = AddressPick(probe: held.probe, now: { now })
    let both = ServerAddresses(home: lan, away: away)
    pick.start(at: lan)
    now += .seconds(90)
    let recheck = Task { await pick.repick(serverURL: lan, addresses: both, serverId: "srv") }
    let refresh = Task { await pick.proven(serverURL: lan, addresses: both, serverId: "srv") }
    await held.answer(lan, "srv")
    let url = await refresh.value
    await recheck.value
    XCTAssertEqual(url, lan)
    XCTAssertEqual(pick.current, lan)
    XCTAssertEqual(held.asked, [lan])
  }

  // Away from home past the 90 s: home's recheck is in flight, and nobody waits it out, also when
  // the timer fired just before the proof ran out.
  func testAnAgedAwayIsAskedBesideHomeAgain() async {
    for age in [89, 90] {
      let held = HeldProbe()
      var now = ContinuousClock.now
      let pick = AddressPick(probe: held.probe, now: { now })
      let both = ServerAddresses(home: lan, away: away)
      pick.start(at: away)
      now += .seconds(age)
      let recheck = Task { await pick.repick(serverURL: lan, addresses: both, serverId: "srv") }
      await held.asks(2)
      now += .seconds(1)
      let refresh = Task { await pick.proven(serverURL: lan, addresses: both, serverId: "srv") }
      for _ in 0..<10 { await Task.yield() }
      await held.answer(away, "srv")
      let url = await refresh.value
      XCTAssertEqual(url, away, "home not heard from yet")
      XCTAssertTrue(pick.holds(away))
      await held.answer(lan, nil)
      await recheck.value
      XCTAssertEqual(pick.current, away)
      XCTAssertEqual(held.asked.count, 2, "away asked once")
    }
  }

  // A fresh away pick is not asked again while home is (the first recheck of a new proof).
  func testAFreshAwayIsAskedOnlyAfterHome() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let both = ServerAddresses(home: lan, away: away)
    pick.start(at: away)
    let recheck = Task { await pick.repick(serverURL: lan, addresses: both, serverId: "srv") }
    await held.answer(lan, "srv")
    await recheck.value
    XCTAssertEqual(held.asked, [lan])
    XCTAssertEqual(pick.current, lan)
  }

  // A client made while its address was proven asks before each request (a suspension between two
  // of them, a second chunk of listening).
  func testAClientStopsWithItsAddressesProof() async {
    let log = ProbeLog([lan: "srv", away: "srv"])
    var now = ContinuousClock.now
    let pick = AddressPick(probe: log.probe, now: { now })
    let both = ServerAddresses(home: lan, away: away)
    XCTAssertFalse(pick.holds(lan))
    await pick.repick(serverURL: lan, addresses: both, serverId: "srv")
    XCTAssertTrue(pick.holds(lan + "/"))
    now += .seconds(90)
    XCTAssertFalse(pick.holds(lan), "too old")
    await pick.repick(serverURL: lan, addresses: both, serverId: "srv")
    XCTAssertTrue(pick.holds(lan))
    pick.leaveHome(serverURL: lan, addresses: both)
    XCTAssertFalse(pick.holds(lan), "left home")
    _ = await pick.proven(serverURL: lan, addresses: both, serverId: "srv", home: { false })
    XCTAssertTrue(pick.holds(away))
    pick.disproved(away)
    XCTAssertFalse(pick.holds(away), "another server there")
    await pick.repick(serverURL: lan, addresses: both, serverId: "srv")
    XCTAssertTrue(pick.holds(lan))
    log.ids = [away: "srv"]
    await pick.repick(serverURL: lan, addresses: both, serverId: "srv")
    XCTAssertFalse(pick.holds(lan), "home did not answer")
    XCTAssertTrue(pick.holds(away))
    pick.reset()
    XCTAssertFalse(pick.holds(away), "signed out")
    // A home-only server in the background: never the pick, but the flush that asked may use it.
    log.ids = [lan: "srv"]
    let only = ServerAddresses(home: lan, away: nil)
    _ = await pick.proven(serverURL: lan, addresses: only, serverId: "srv", home: { false })
    XCTAssertNil(pick.current)
    XCTAssertTrue(pick.holds(lan))
    // An upload's address beside the pick.
    log.ids = [paired: "srv", away: "srv"]
    await pick.repick(serverURL: paired, addresses: addrs, serverId: "srv")
    _ = await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv")
    XCTAssertEqual(pick.current, paired)
    XCTAssertTrue(pick.holds(away))
  }

  // The exchange's answer read after a suspension: as old as the ask.
  func testASignInsProofIsAsOldAsItsExchange() {
    let now = ContinuousClock.now
    let pick = AddressPick(probe: ProbeLog().probe, now: { now })
    pick.start(at: paired, asked: now - .seconds(89))
    XCTAssertEqual(pick.tokenBase(serverURL: paired, addresses: nil), paired)
    pick.start(at: paired, asked: now - .seconds(90))
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: nil))
    XCTAssertFalse(AddressPick.isProof(asked: now - .seconds(90), now: now))
  }

  // A pick in flight asked an address before it was disproved: that answer makes it the pick no more.
  func testAnAnswerFromBeforeADisproofIsNone() async {
    let held = HeldProbe()
    var now = ContinuousClock.now
    let pick = AddressPick(probe: held.probe, now: { now })
    let both = ServerAddresses(home: lan, away: away)
    let launch = Task { await pick.repick(serverURL: lan, addresses: both, serverId: "srv") }
    await held.answer(away, "srv")
    while pick.current == nil { await Task.yield() }
    now += .seconds(1)
    pick.disproved(away)
    await held.answer(lan, nil)
    await launch.value
    guard pick.current == nil else { return XCTFail("disproved since") }
    XCTAssertNil(pick.tokenBase(serverURL: lan, addresses: both))
    now += .seconds(1)
    let again = Task { await pick.proven(serverURL: lan, addresses: both, serverId: "srv") }
    await held.asks(4)
    await held.answer(away, "srv")
    let url = await again.value
    XCTAssertEqual(url, away, "asked since")
    await held.answer(lan, nil)
    // And an upload's own ask.
    let upload = Task { await pick.provenBase(paired, serverURL: paired, addresses: addrs, serverId: "srv") != nil }
    await held.asks(5)
    now += .seconds(1)
    pick.disproved(paired)
    await held.answer(paired, "srv")
    let proven = await upload.value
    XCTAssertFalse(proven)
  }

  // Denied: another server there, or nothing.
  func testTheOnlyAddressGetsNoTokenWhileAnotherServerHoldsIt() async {
    let log = ProbeLog([paired: "other"])
    let pick = AddressPick(probe: log.probe)
    let url = await pick.proven(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertNil(url)
    XCTAssertNil(pick.current)
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: nil))
    log.ids = [:]
    let offline = await pick.proven(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertNil(offline)
    log.ids = [paired: "srv"]
    let back = await pick.proven(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertEqual(back, paired, "asked again by the next request")
  }

  func testAPickThatNoLongerAnswersHoldsNoToken() async {
    let log = ProbeLog([paired: "srv"])
    let pick = AddressPick(probe: log.probe)
    await pick.repick(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertEqual(pick.current, paired)
    log.ids = [paired: "other"]
    await pick.repick(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertNil(pick.current)
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: nil))
  }

  // Offline the pull before play must not wait for a second round of probes.
  func testAWaiterTakesAPickThatProvedNothingForItsAnswer() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let launch = Task { await pick.repick(serverURL: paired, addresses: nil, serverId: "srv") }
    let pull = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv") }
    await held.answer(paired, nil)
    let url = await pull.value
    await launch.value
    XCTAssertNil(url)
    XCTAssertEqual(held.asked, [paired], "no pick of its own after it")
  }

  func testASignInDuringThePickIsWhereTheTokenGoes() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let launch = Task { await pick.repick(serverURL: paired, addresses: addrs, serverId: "srv") }
    let refresh = Task { await pick.proven(serverURL: paired, addresses: addrs, serverId: "srv") }
    await held.asks(1)
    pick.start(at: away)
    await held.answer(paired, "srv")
    let url = await refresh.value
    await launch.value
    XCTAssertEqual(url, away, "the probe's older answer is dropped")
    XCTAssertEqual(pick.current, away)
  }

  func testASignOutDuringThePickSendsNothing() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let launch = Task { await pick.repick(serverURL: paired, addresses: addrs, serverId: "srv") }
    let refresh = Task { await pick.proven(serverURL: paired, addresses: addrs, serverId: "srv") }
    await held.asks(1)
    for _ in 0..<10 { await Task.yield() }
    pick.reset()
    let url = await refresh.value
    XCTAssertNil(url)
    await held.answer(paired, "srv")
    await launch.value
    XCTAssertNil(pick.current)
    XCTAssertEqual(held.asked, [paired], "no pick made for a signed-out account")
  }

  func testAWaiterGivenUpOnReturnsAtOnceAndMakesNoPickOfItsOwn() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let launch = Task { await pick.repick(serverURL: paired, addresses: addrs, serverId: "srv") }
    let pull = Task { await pick.proven(serverURL: paired, addresses: addrs, serverId: "srv") }
    await held.asks(1)
    for _ in 0..<10 { await Task.yield() }
    pull.cancel()  // the pull before play's timeout
    let url = await pull.value  // with the probe still held
    XCTAssertNil(url)
    await held.answer(paired, "srv")
    await launch.value
    XCTAssertEqual(pick.current, paired, "the launch's pick still lands")
    XCTAssertEqual(held.asked, [paired], "no probe of its own once given up on")
  }

  // Away from home: the away address is asked beside home, so the token never waits out home's probe.
  func testWithAHomeAddressAwayIsTheTokensAsSoonAsItAnswers() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let both = ServerAddresses(home: lan, away: away)
    XCTAssertNil(pick.tokenBase(serverURL: lan, addresses: both), "away needs proof too")
    let launch = Task { await pick.repick(serverURL: lan, addresses: both, serverId: "srv") }
    let refresh = Task { await pick.proven(serverURL: lan, addresses: both, serverId: "srv") }
    await held.answer(away, "srv")
    let url = await refresh.value
    XCTAssertEqual(url, away, "home not heard from yet")
    await held.answer(lan, "srv")
    await launch.value
    XCTAssertEqual(pick.current, lan, "home once it answered")
    XCTAssertEqual(held.asked.sorted(), [lan, away].sorted(), "each asked once")
  }

  func testWithAHomeAddressNothingGoesToAnAwayAnotherServerHolds() async {
    let log = ProbeLog([away: "other"])
    let pick = AddressPick(probe: log.probe)
    let both = ServerAddresses(home: lan, away: away)
    let url = await pick.proven(serverURL: lan, addresses: both, serverId: "srv")
    XCTAssertNil(url)
    XCTAssertNil(pick.current)
  }

  // Background: the home pick goes, and nothing takes its place unasked.
  func testLeavingHomeLeavesNoAddressForTheTokenUntilOneAnswers() async {
    let log = ProbeLog([lan: "srv", away: "srv"])
    let pick = AddressPick(probe: log.probe)
    let both = ServerAddresses(home: lan, away: away)
    await pick.repick(serverURL: lan, addresses: both, serverId: "srv")
    XCTAssertEqual(pick.current, lan)
    pick.leaveHome(serverURL: lan, addresses: both)
    XCTAssertNil(pick.tokenBase(serverURL: lan, addresses: both))
    log.asked = []
    let wake = await pick.proven(serverURL: lan, addresses: both, serverId: "srv", home: { false })
    XCTAssertEqual(wake, away)
    XCTAssertEqual(log.asked, [away], "never home from a wake while another is known")
    pick.leaveHome(serverURL: lan, addresses: both)
    XCTAssertEqual(pick.current, away, "an away pick stays")
  }

  // Dropped as the app went to the background: the pick made instead is a background one.
  func testAWaiterWhosePickWasDroppedOnLeavingAsksNoHomeAgain() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let both = ServerAddresses(home: lan, away: away)
    var inFront = true
    let refresh = Task { await pick.proven(serverURL: lan, addresses: both, serverId: "srv") { inFront } }
    await held.asks(2)
    inFront = false
    pick.leaveHome(serverURL: lan, addresses: both)
    await held.asks(3)
    XCTAssertEqual(held.asked.last, away, "its own pick dropped: asked once more")
    await held.answer(away, "srv")
    let url = await refresh.value
    XCTAssertEqual(url, away)
    pick.disproved(away)
    let launch = Task { await pick.repick(serverURL: lan, addresses: both, serverId: "srv") }
    await held.asks(5)
    let joined = Task { await pick.proven(serverURL: lan, addresses: both, serverId: "srv") { inFront } }
    for _ in 0..<10 { await Task.yield() }
    pick.leaveHome(serverURL: lan, addresses: both)
    await held.asks(6)
    XCTAssertEqual(held.asked.last, away)
    await held.answer(away, "srv")
    let got = await joined.value
    XCTAssertEqual(got, away)
    await held.answer(lan, "srv")
    await launch.value
    XCTAssertEqual(pick.current, away)
    XCTAssertEqual(held.asked.filter { $0 == lan }.count, 2, "home only by the two foreground picks")
  }

  // fe#552: the wrist drops during a Send again's own pick. Nil was no word from the server, so the
  // watch exchanged again for a session it had.
  func testAWaiterWhoseOwnPickWasDroppedOnLeavingAsksOnceMore() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let again = Task { await pick.proven(serverURL: paired, addresses: addrs, serverId: "srv") { false } }
    await held.asks(1)
    pick.leaveHome(serverURL: paired, addresses: addrs)
    await held.asks(2)
    await held.answer(paired, nil)
    await held.asks(4)  // the dropped pick's away too: its answer is no pick
    XCTAssertEqual(held.asked, [paired, paired, away, away])
    await held.answer(away, "srv")
    let url = await again.value
    XCTAssertEqual(url, away)
    XCTAssertEqual(pick.current, away)
  }

  // Denied: another server there by then gets no token, and nothing is asked a third time.
  func testAWaiterWhosePickWasDroppedGetsNoAddressUnasked() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let stranger = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv") { false } }
    await held.asks(1)
    pick.leaveHome(serverURL: paired, addresses: nil)
    await held.asks(2)
    await held.answer(paired, "other")
    var url = await stranger.value
    XCTAssertNil(url)
    XCTAssertNil(pick.current)
    let twice = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv") { false } }
    await held.asks(3)
    pick.leaveHome(serverURL: paired, addresses: nil)
    await held.asks(4)
    pick.leaveHome(serverURL: paired, addresses: nil)
    url = await twice.value
    XCTAssertNil(url)
    XCTAssertEqual(held.asked.count, 4)
    await held.answer(paired, "srv")
    for _ in 0..<10 { await Task.yield() }
    XCTAssertNil(pick.current, "a dropped pick's answer")
  }

  // Home answered, and the app left before the waiter heard: that address is not handed out.
  func testAWaiterWhosePickLandedHomeAsTheAppLeftAsksAgainAway() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let both = ServerAddresses(home: lan, away: away)
    var inFront = true
    pick.changed = { [self] url in
      guard url == lan else { return }
      inFront = false
      pick.leaveHome(serverURL: lan, addresses: both)
    }
    let again = Task { await pick.proven(serverURL: lan, addresses: both, serverId: "srv") { inFront } }
    await held.asks(2)
    await held.answer(lan, "srv")
    await held.asks(3)
    XCTAssertEqual(held.asked.last, away)
    await held.answer(away, "srv")
    let url = await again.value
    XCTAssertEqual(url, away)
    XCTAssertEqual(held.asked.filter { $0 == lan }.count, 1)
  }

  // Only leaving home: a newer pick that took its own's place is its answer, also when it proved
  // nothing, and after a sign-in its addresses are the ones before.
  func testAWaiterWhosePickWasDroppedOtherwiseAsksNothingMore() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let own = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv") }
    await held.asks(1)
    let newer = Task { await pick.repick(serverURL: paired, addresses: nil, serverId: "srv") }
    await held.asks(2)
    await held.answer(paired, nil)
    await newer.value
    for _ in 0..<10 { await Task.yield() }
    XCTAssertEqual(held.asked, [paired, paired])
    var url = await own.value
    XCTAssertNil(url)
    let before = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv") }
    await held.asks(3)
    pick.start(at: away)
    for _ in 0..<10 { await Task.yield() }
    XCTAssertEqual(held.asked.count, 3)
    url = await before.value
    XCTAssertNil(url)
    await held.answer(paired, "srv")
    for _ in 0..<10 { await Task.yield() }
    XCTAssertEqual(pick.current, away)
    // Nor one that only joined the pick.
    let launch = Task { await pick.repick(serverURL: paired, addresses: nil, serverId: "srv") }
    await held.asks(4)
    let joined = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv") }
    for _ in 0..<10 { await Task.yield() }
    pick.start(at: away)
    url = await joined.value
    XCTAssertNil(url)
    await held.answer(paired, "srv")
    await launch.value
    XCTAssertEqual(held.asked.count, 4)
    XCTAssertEqual(pick.current, away)
  }

  // A home-only server: asked again for this request, the pick never staying on home.
  func testAWaiterWhosePickWasDroppedNeverKeepsHome() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let only = ServerAddresses(home: lan, away: nil)
    let again = Task { await pick.proven(serverURL: lan, addresses: only, serverId: "srv") { false } }
    await held.asks(1)
    pick.leaveHome(serverURL: lan, addresses: only)
    await held.asks(2)
    await held.answer(lan, "srv")
    let url = await again.value
    XCTAssertEqual(url, lan)
    XCTAssertNil(pick.current)
  }

  // A home-only server: a background flush asks it each time, and the pick never stays on it.
  func testABackgroundPickNeverStaysOnHome() async {
    let log = ProbeLog([lan: "srv"])
    let pick = AddressPick(probe: log.probe)
    let only = ServerAddresses(home: lan, away: nil)
    let url = await pick.proven(serverURL: lan, addresses: only, serverId: "srv", home: { false })
    XCTAssertEqual(url, lan)
    XCTAssertNil(pick.current)
    log.ids = [lan: "other-box"]
    let next = await pick.proven(serverURL: lan, addresses: only, serverId: "srv", home: { false })
    XCTAssertNil(next)
  }

  // A background upload's address (decision 10): away, also while the pick is another one.
  func testAnUploadsAddressIsAskedUnlessItIsThePick() async {
    let log = ProbeLog([paired: "srv", away: "srv"])
    let pick = AddressPick(probe: log.probe)
    await pick.repick(serverURL: paired, addresses: addrs, serverId: "srv")
    log.asked = []
    let other = await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv") != nil
    XCTAssertTrue(other)
    XCTAssertEqual(log.asked, [away])
    XCTAssertEqual(pick.current, paired, "the pick stands")
    let same = await pick.provenBase(paired, serverURL: paired, addresses: addrs, serverId: "srv") != nil
    XCTAssertTrue(same)
    XCTAssertEqual(log.asked, [away], "the pick is proof")
    log.ids = [away: "other"]
    let stranger = await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv") != nil
    XCTAssertFalse(stranger)
  }

  // A wake that ran out during its flush still hands over to the pick, but asks nothing more.
  func testACancelledUploadTakesThePickOnly() async {
    let log = ProbeLog([paired: "srv", away: "srv"])
    let pick = AddressPick(probe: log.probe)
    await pick.repick(serverURL: paired, addresses: addrs, serverId: "srv")
    log.asked = []
    let wake = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      let same = await pick.provenBase(paired, serverURL: paired, addresses: addrs, serverId: "srv") != nil
      let other = await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv") != nil
      return (same, other)
    }
    let (same, other) = await wake.value
    XCTAssertTrue(same)
    XCTAssertFalse(other)
    XCTAssertEqual(log.asked, [])
  }

  func testAnUploadsAddressAnsweringAfterASignOutProvesNothing() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let upload = Task { await pick.provenBase(paired, serverURL: paired, addresses: nil, serverId: "srv") != nil }
    await held.asks(1)
    pick.reset()
    await held.answer(paired, "srv")
    let proven = await upload.value
    XCTAssertFalse(proven)
    XCTAssertNil(pick.current)
  }

  // A slow link: the last address to try gets the longer wait, the ones before it don't.
  func testOnlyTheLastAddressIsWaitedForLonger() async {
    let quick = ProbeLog()
    let patient = ProbeLog([away: "srv"])
    let pick = AddressPick(probe: quick.probe, patient: patient.probe)
    let url = await pick.proven(serverURL: paired, addresses: addrs, serverId: "srv")
    XCTAssertEqual(url, away)
    XCTAssertEqual(quick.asked, [paired])
    XCTAssertEqual(patient.asked, [away])
    let both = ServerAddresses(home: lan, away: away)
    pick.reset()
    let beside = await pick.proven(serverURL: lan, addresses: both, serverId: "srv")
    XCTAssertEqual(beside, away)
    XCTAssertEqual(patient.asked, [away, away], "once, also when asked beside home")
    pick.reset()
    let only = await pick.proven(serverURL: lan, addresses: ServerAddresses(home: lan), serverId: "srv")
    XCTAssertNil(only)
    XCTAssertEqual(patient.asked.last, lan, "a home address that is the only one")
  }

  // Going to the background with a flush's pick in flight: one ask, whoever needs it.
  func testAnUploadJoinsThePickInFlight() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let flush = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv") }
    await held.asks(1)
    let upload = Task { await pick.provenBase(paired, serverURL: paired, addresses: nil, serverId: "srv") != nil }
    for _ in 0..<10 { await Task.yield() }
    await held.answer(paired, "srv")
    _ = await flush.value
    let proven = await upload.value
    XCTAssertTrue(proven)
    XCTAssertEqual(held.asked, [paired])
    pick.reset()
    let again = Task { await pick.proven(serverURL: paired, addresses: nil, serverId: "srv") }
    await held.asks(2)
    let denied = Task { await pick.provenBase(paired, serverURL: paired, addresses: nil, serverId: "srv") != nil }
    for _ in 0..<10 { await Task.yield() }
    await held.answer(paired, "other")
    _ = await again.value
    let refused = await denied.value
    XCTAssertFalse(refused)
    XCTAssertEqual(held.asked, [paired, paired], "the pick's answer is the upload's")
  }

  // It is the pick only while nothing else is, and never over a newer one.
  func testAnUploadsAddressIsThePickOnlyWhileThereIsNone() async {
    let held = HeldProbe()
    let pick = AddressPick(probe: held.probe)
    let first = Task { await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv") != nil }
    await held.answer(away, "srv")
    _ = await first.value
    XCTAssertEqual(pick.current, away)
    pick.disproved(away)
    let second = Task { await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv") != nil }
    await held.asks(2)
    pick.start(at: paired)
    await held.answer(away, "srv")
    let proven = await second.value
    XCTAssertTrue(proven)
    XCTAssertEqual(pick.current, paired)
  }

  func testAnAddressAnotherServerAnswersAtIsNoLongerThePick() async {
    let pick = AddressPick(probe: ProbeLog().probe)
    pick.start(at: paired)
    pick.disproved(away)
    XCTAssertEqual(pick.current, paired)
    pick.disproved(paired + "/")
    XCTAssertNil(pick.current)
  }
}

// Where the background upload may be handed over with nothing proven now (offline).
@MainActor
final class ProvenAddressesTests: XCTestCase {
  private let paired = "https://paired.example"
  private var file = URL(fileURLWithPath: "/")

  override func setUp() async throws {
    file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".json")
  }

  override func tearDown() async throws {
    try? FileManager.default.removeItem(at: file)
  }

  private func proven(_ signIn: String? = "srv.1@1") -> ProvenAddresses {
    let p = ProvenAddresses(url: file)
    p.signIn = { signIn }
    return p
  }

  // Allowed and denied, each also after a relaunch. Wear reads the same cases: it hands nothing over.
  func testTheSharedUnattendedUploadCases() async throws {
    struct Vector: Decodable {
      var name: String
      var serverURL: String
      var addresses: ServerAddresses?
      var events: [String]
      var handOver: String?
      enum CodingKeys: String, CodingKey {
        case name, addresses, events
        case serverURL = "server_url"
        case handOver = "hand_over"
      }
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "unattended-upload", withExtension: "json"))
    let vectors = try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url))
    XCTAssertTrue(vectors.contains { $0.handOver != nil } && vectors.contains { $0.handOver == nil })
    for v in vectors {
      try? FileManager.default.removeItem(at: file)
      let log = ProbeLog()
      var now = ContinuousClock.now
      var signIn = "srv.1@1"
      let kept = proven()
      kept.signIn = { signIn }
      let pick = AddressPick(probe: log.probe, kept: kept, now: { now })
      for event in v.events {
        let part = event.split(separator: " ", maxSplits: 1).map(String.init)
        // Nothing proven before this stands now.
        now += .seconds(100)
        switch (part[0], part.count > 1 ? part[1] : nil) {
        case ("proved", let at?), ("another", let at?), ("silent", let at?), ("page", let at?):
          log.ids[at] = ["proved": "srv", "another": "other", "page": ""][part[0]]
          let proves = await pick.provenBase(at, serverURL: v.serverURL, addresses: v.addresses, serverId: "srv") != nil
          XCTAssertEqual(proves, part[0] == "proved", v.name)
        case ("disproved", let at?): pick.disproved(at)
        case ("sign_out", nil): pick.reset()
        case ("sign_in", let at): pick.start(at: at, asked: now)
        case ("sent_again", nil): pick.sentAgain(from: v.serverURL, to: v.serverURL, addresses: v.addresses)
        case ("away_moved", nil):
          pick.moved(from: ServerAddresses(home: v.addresses?.home, away: "https://old.example"), to: v.addresses, serverURL: v.serverURL)
        case ("home_moved", let home?): pick.moved(from: ServerAddresses(home: home), to: v.addresses, serverURL: v.serverURL)
        case ("other_sign_in", nil): signIn = "srv.1@2"
        default: XCTFail(event)
        }
      }
      now += .seconds(100)
      XCTAssertNil(pick.tokenBase(serverURL: v.serverURL, addresses: v.addresses), "\(v.name): nothing is proven now")
      XCTAssertEqual(pick.remembered(serverURL: v.serverURL, addresses: v.addresses), v.handOver, v.name)
      let relaunched = AddressPick(probe: ProbeLog().probe, kept: proven(signIn), now: { now })
      XCTAssertEqual(relaunched.remembered(serverURL: v.serverURL, addresses: v.addresses), v.handOver, "\(v.name), relaunched")
      XCTAssertNil(relaunched.tokenBase(serverURL: v.serverURL, addresses: v.addresses), v.name)
      XCTAssertFalse(relaunched.holds(v.serverURL), "\(v.name): never for the app's own requests")
    }
  }

  // The pick itself writes it, each address it heard; a pick that hears another server takes it back.
  func testAPickRemembersWhatItProvedUntilItHearsAnotherServer() async {
    let log = ProbeLog([paired: "srv"])
    var now = ContinuousClock.now
    let pick = AddressPick(probe: log.probe, kept: proven(), now: { now })
    await pick.repick(serverURL: paired, addresses: nil, serverId: "srv")
    log.ids = [:]
    now += .seconds(100)
    await pick.repick(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertNil(pick.current)
    XCTAssertEqual(pick.remembered(serverURL: paired, addresses: nil), paired, "offline")
    log.ids = [paired: "other"]
    await pick.repick(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertNil(pick.remembered(serverURL: paired, addresses: nil))
    let away = "https://away.example"
    let both = ServerAddresses(home: "http://192.168.1.10:8080", away: away)
    log.ids = [away: "srv"]
    await pick.repick(serverURL: paired, addresses: both, serverId: "srv")
    XCTAssertEqual(pick.remembered(serverURL: paired, addresses: both), away, "asked beside home")
    log.ids = [away: "other"]
    now += .seconds(100)
    await pick.repick(serverURL: paired, addresses: both, serverId: "srv")
    XCTAssertNil(pick.remembered(serverURL: paired, addresses: both))
    // Also at an address with another left to try.
    log.ids = [paired: "srv"]
    await pick.repick(serverURL: paired, addresses: ServerAddresses(away: away), serverId: "srv")
    XCTAssertEqual(pick.remembered(serverURL: paired, addresses: nil), paired)
    log.ids = [paired: "other"]
    await pick.repick(serverURL: paired, addresses: ServerAddresses(away: away), serverId: "srv")
    XCTAssertNil(pick.remembered(serverURL: paired, addresses: nil))
  }

  // An answer asked for before the pair was sent again, or before its address was disproved, and one
  // read only after a suspension.
  func testAnAnswerFromBeforeIsNotRemembered() async {
    for before in ["sent again", "moved", "signed out", "disproved", "suspended"] {
      let held = HeldProbe()
      var now = ContinuousClock.now
      let pick = AddressPick(probe: held.probe, kept: proven(), now: { now })
      let ask = Task { await pick.repick(serverURL: paired, addresses: nil, serverId: "srv") }
      await held.asks(1)
      now += .seconds(1)
      switch before {
      case "sent again": pick.sentAgain(from: paired, to: paired, addresses: nil)
      case "moved": pick.moved(from: ServerAddresses(away: "https://old.example"), to: nil, serverURL: paired)
      case "signed out": pick.reset()
      case "disproved": pick.disproved(paired)
      default: now += .seconds(90)
      }
      await held.answer(paired, "srv")
      await ask.value
      XCTAssertNil(pick.remembered(serverURL: paired, addresses: nil), before)
    }
  }

  // Two asks at once: the later one's other answer stands over the earlier one's.
  func testAnAnswerAskedBeforeAnotherServersIsNotRemembered() {
    let p = proven()
    let t = ContinuousClock.now
    p.disprove(paired + "/", at: t + .seconds(1))
    p.note(paired, asked: t)
    XCTAssertEqual(p.urls, [])
    p.note("https://away.example", asked: t)
    p.note(paired, asked: t + .seconds(2))
    XCTAssertEqual(p.urls, ["https://away.example", paired])
    p.disprove(paired, at: t + .seconds(3))
    XCTAssertEqual(p.urls, ["https://away.example"])
  }

  // An upload handed over there goes with it (the router's `SyncUploader.cancel`).
  func testADisprovedAddressIsToldOf() async {
    let away = "https://away.example"
    let p = proven()
    var told: [String?] = []
    p.forgot = { told.append($0) }
    let pick = AddressPick(probe: ProbeLog([paired: "other"]).probe, kept: p)
    await pick.repick(serverURL: paired, addresses: nil, serverId: "srv")
    pick.disproved(away + "/")
    pick.moved(from: ServerAddresses(away: away), to: nil, serverURL: paired)
    XCTAssertEqual(told, [paired, away, away])
    pick.sentAgain(from: paired, to: paired, addresses: nil)
    pick.moved(from: nil, to: ServerAddresses(away: away), serverURL: paired)
    XCTAssertEqual(told.count, 3, "the same address, the same session")
    pick.sentAgain(from: paired, to: away, addresses: nil)
    XCTAssertEqual(told.last, .some(paired), "another paired URL")
    XCTAssertEqual(told.count, 4)
  }

  // A Send again that exchanged: what was handed over carries the token replaced, so it goes wherever
  // it was handed over to, the address the exchange answered at too. A sign-out's goes the same way.
  func testASignInAndASignOutTakeBackEveryUpload() {
    for (next, what) in [(paired, "the same address"), ("https://next.example", "another"), (nil, "a redirect's")] {
      let p = proven()
      p.note(paired, asked: .now)
      var told: [String?] = []
      p.forgot = { told.append($0) }
      let pick = AddressPick(probe: ProbeLog().probe, kept: p)
      pick.start(at: next)
      XCTAssertEqual(told, [nil], what)
      XCTAssertEqual(p.urls, [next].compactMap { $0 }, what)
      pick.reset()
      XCTAssertEqual(told, [nil, nil], "signed out")
    }
  }

  // Asked again with no token after an answer to the upload that is not the batch's.
  func testWhatAnUploadsRefusalLeavesOfItsAddress() {
    func error(_ body: String) -> APIError {
      APIError(status: 401, body: Data(body.utf8), retryAfterHeader: nil, markHeader: nil, marksUnauthorized: nil)
    }
    let servers = error(#"{"error":"unauthorized"}"#)
    let proxys = error("<html>")
    for (answered, unauthorized, stands) in [
      ("srv", servers, true), ("srv", proxys, true), ("srv", nil, true),
      ("other", servers, false), ("other", proxys, false), ("other", nil, false),
      ("", servers, false), ("", proxys, false), ("", nil, false),
      (nil, servers, false), (nil, proxys, true), (nil, nil, true),
    ] as [(String?, APIError?, Bool)] {
      XCTAssertEqual(BackgroundSync.addressStands(answered: answered, unauthorized: unauthorized, serverId: "srv"), stands,
                     "\(answered ?? "no answer"), 401: \(unauthorized.map { $0.fromProxy ? "a proxy's" : "a server's" } ?? "no")")
    }
  }

  func testADisprovedAddressIsForgottenHoweverSpelledAndWhenItCannotBeRead() throws {
    let p = proven()
    p.note(paired, asked: .now)
    p.disprove("HTTPS://Paired.example:443/", at: .now)
    XCTAssertEqual(p.urls, [])
    p.note(paired, asked: .now)
    let path = file.path
    try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: path)
    XCTAssertEqual(p.urls, [])
    p.disprove(paired, at: .now)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
    XCTAssertEqual(p.urls, [])
  }

  func testNothingIsRememberedWithNobodySignedInOrBeforeItReads() {
    let nobody = proven(nil)
    nobody.note(paired, asked: .now)
    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    let p = proven()
    p.note(paired, asked: .now)
    XCTAssertEqual(p.urls, [paired])
    XCTAssertEqual(nobody.urls, [])
  }

  // The account is written and read back between the two, and a date may move by less than it shows.
  func testASignInIsNamedTheSameAfterARelaunch() throws {
    let at = Date(timeIntervalSince1970: 1_796_083_200.123)
    let account = JSONFile<Date>(url: file)
    let name = ProvenAddresses.signIn(accountId: "srv.1", at: at)
    account.write(at)
    XCTAssertEqual(ProvenAddresses.signIn(accountId: "srv.1", at: try XCTUnwrap(account.read())), name)
    XCTAssertEqual(ProvenAddresses.signIn(accountId: "srv.1", at: at.addingTimeInterval(0.000_001)), name)
    XCTAssertNotEqual(ProvenAddresses.signIn(accountId: "srv.2", at: at), name)
    XCTAssertNotEqual(ProvenAddresses.signIn(accountId: "srv.1", at: at.addingTimeInterval(1)), name)
  }
}

final class URLEndpointTests: XCTestCase {
  func testReadsSchemeHostAndPortWithTheSchemesDefault() {
    XCTAssertEqual(URLEndpoint("HTTPS://Books.Example.com:8443/api"), URLEndpoint(scheme: "https", host: "books.example.com", port: "8443"))
    XCTAssertEqual(URLEndpoint("https://books.example.com"), URLEndpoint(scheme: "https", host: "books.example.com", port: "443"))
    XCTAssertEqual(URLEndpoint("http://192.168.0.5"), URLEndpoint(scheme: "http", host: "192.168.0.5", port: "80"))
    XCTAssertEqual(URLEndpoint("http://[::1]:80")?.host, "::1")
    XCTAssertEqual(URLEndpoint("https://user@books.example.com")?.host, "books.example.com")
    XCTAssertNil(URLEndpoint("nope"))
    XCTAssertNil(URLEndpoint("http://host:x"))
  }
}

extension URLEndpoint {
  init(scheme: String, host: String, port: String) {
    self = URLEndpoint("\(scheme)://\(host):\(port)")!
  }
}

final class AddressPickerTests: XCTestCase {
  let addrs = ServerAddresses(home: "http://192.168.0.5:8080", away: "https://books.example.com")

  // No pick yet (a launch, before the probe): what carries no token asks another address than home
  // while one is known.
  func testWithNoPickHomeIsNotAskedWhileAnotherIsKnown() {
    let lan = "http://192.168.1.10:8080"
    let away = "https://books.example"
    XCTAssertEqual(AddressPicker.unproven(serverURL: lan, addresses: ServerAddresses(home: lan, away: away)), away)
    XCTAssertEqual(AddressPicker.unproven(serverURL: away, addresses: ServerAddresses(home: lan, away: nil)), away)
    // Nothing else is known: the phone's rule, the paired URL.
    XCTAssertEqual(AddressPicker.unproven(serverURL: lan, addresses: ServerAddresses(home: lan, away: nil)), lan)
    XCTAssertEqual(AddressPicker.unproven(serverURL: away, addresses: nil), away)
  }

  // The system may send it from another network, where the same private address can be another
  // box: never to a home address.
  func testASendTheSystemMakesLaterNeverGoesHome() {
    let lan = "http://192.168.1.10:8080"
    let away = "https://books.example"
    XCTAssertEqual(AddressPicker.unattended(serverURL: lan, addresses: ServerAddresses(home: lan, away: away)), away)
    XCTAssertEqual(AddressPicker.unattended(serverURL: away, addresses: ServerAddresses(home: lan, away: nil)), away)
    XCTAssertEqual(AddressPicker.unattended(serverURL: away, addresses: nil), away)
    XCTAssertNil(AddressPicker.unattended(serverURL: lan, addresses: ServerAddresses(home: lan, away: nil)))
    XCTAssertNil(AddressPicker.unattended(serverURL: lan + "/", addresses: ServerAddresses(home: lan, away: nil)))
  }

  // fe#519: a sign-in through away (the paired URL gave a captive page or a gateway error) stays
  // there until the paired URL answers as this server again. fe#560: no address, the only one
  // included, is picked before it answered. Wear reads the same cases.
  func testTheSharedPickCases() async throws {
    struct Vector: Decodable {
      var name: String
      var serverURL: String
      var addresses: ServerAddresses?
      var answers: [String: String]
      var current: String?
      var pick: String?
      var asked: [String]
      var rechecks: Bool
      var backgroundPick: String?
      enum CodingKeys: String, CodingKey {
        case name, addresses, answers, current, pick, asked, rechecks
        case serverURL = "server_url"
        case backgroundPick = "background_pick"
      }
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "address-pick", withExtension: "json"))
    // Not `Wire.decoder`: its snake_case conversion would rewrite the answers' URL keys.
    for v in try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url)) {
      let log = ProbeLog(v.answers)
      let picked = await AddressPicker.pick(serverURL: v.serverURL, addresses: v.addresses, serverId: "srv", probe: log.probe)
      XCTAssertEqual(picked, v.pick, v.name)
      XCTAssertEqual(log.asked, v.asked, v.name)
      XCTAssertEqual(AddressPicker.rechecks(current: v.current, serverURL: v.serverURL, addresses: v.addresses), v.rechecks, v.name)
      let inBackground = await AddressPicker.pick(
        serverURL: v.serverURL, addresses: v.addresses, serverId: "srv", home: false, probe: ProbeLog(v.answers).probe)
      XCTAssertEqual(inBackground, v.backgroundPick, v.name)
      XCTAssertEqual(AddressPicker.tokenBase(current: v.pick, serverURL: v.serverURL, addresses: v.addresses), v.pick, v.name)
    }
  }

  // What a server's answer leaves of the kept addresses: the phone's `mergeAddresses`, which reads
  // the same cases, as does Wear. The server's `away` is its configuration (absent = none): a
  // retired public address is never used again, while an answer that says nothing keeps them.
  func testTheSharedMergeCases() throws {
    struct Vector: Decodable {
      var name: String
      var prior: ServerAddresses?
      var fresh: ServerAddresses?
      var merged: ServerAddresses?
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "address-merge", withExtension: "json"))
    for v in try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url)) {
      XCTAssertEqual(AddressPicker.merge(prior: v.prior, fresh: v.fresh), v.merged, v.name)
    }
  }

  // fe#552: a `/server` answer is kept only from the account's own server, so another server now at
  // the paired URL never leaves its `unauthorized_mark` to decide whose a 401 is. Wear reads the
  // same cases, each answer through the real wire decoder.
  func testTheSharedServerCheckCases() throws {
    struct Vector: Decodable {
      var name: String
      var answer: ServerInfo
      var thisServer: Bool
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "server-check", withExtension: "json"))
    let vectors = try Wire.decoder.decode([Vector].self, from: Data(contentsOf: url))
    XCTAssertFalse(vectors.isEmpty)
    for v in vectors {
      XCTAssertEqual(AddressPicker.isThisServer(v.answer, serverId: "srv"), v.thisServer, v.name)
    }
  }

  // fe#560: an address proves itself, not another one it redirects to. Wear reads the same cases.
  func testTheSharedRedirectCases() throws {
    struct Vector: Decodable {
      var name: String
      var asked: String
      var answered: String
      var itself: Bool
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "redirected-answer", withExtension: "json"))
    let vectors = try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url))
    XCTAssertFalse(vectors.isEmpty)
    for v in vectors {
      XCTAssertEqual(AddressPicker.answersItself(asked: v.asked, answered: v.answered), v.itself, v.name)
    }
    XCTAssertFalse(AddressPicker.answersItself(asked: vectors[0].asked, answered: nil))
  }

  // fe#568: a tokenless probe follows only its own address or the same host's https. Wear reads the same cases.
  func testTheSharedProbeRedirectRule() throws {
    struct Vector: Decodable {
      var name: String
      var from: String
      var to: String
      var followed: Bool
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "probe-redirect", withExtension: "json"))
    let vectors = try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url))
    XCTAssertFalse(vectors.isEmpty)
    for v in vectors {
      XCTAssertEqual(AddressPicker.probeRedirect(from: URL(string: v.from), to: URL(string: v.to)), v.followed, v.name)
    }
  }

  // fe#568: what a POST carries stays at its own address. Wear reads the same cases.
  func testTheSharedRedirectRule() throws {
    struct Vector: Decodable {
      var name: String
      var method: String
      var asked: String
      var nextMethod: String
      var next: String
      var followed: Bool
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "redirect-followed", withExtension: "json"))
    let vectors = try Wire.decoder.decode([Vector].self, from: Data(contentsOf: url))
    XCTAssertFalse(vectors.isEmpty)
    for v in vectors {
      XCTAssertEqual(AddressPicker.followsRedirect(method: v.method, asked: v.asked, nextMethod: v.nextMethod, next: v.next),
                     v.followed, v.name)
    }
    XCTAssertFalse(AddressPicker.followsRedirect(method: "POST", asked: vectors[0].asked, nextMethod: "POST", next: nil))
  }

  func testOwnAddresses() {
    XCTAssertTrue(AddressPicker.isOwn("http://192.168.0.5:8080/", serverURL: "https://paired", addresses: addrs))
    XCTAssertTrue(AddressPicker.isOwn("https://paired", serverURL: "https://paired/", addresses: nil))
    XCTAssertFalse(AddressPicker.isOwn("http://evil", serverURL: "https://paired", addresses: addrs))
  }

  // mergeAddresses (src/lib/server-address.test.ts).
  func testMergeKeepsWhatItKnewWhenNothingWasSaid() {
    XCTAssertEqual(AddressPicker.merge(prior: ServerAddresses(home: addrs.home), fresh: nil), ServerAddresses(home: addrs.home))
    XCTAssertNil(AddressPicker.merge(prior: nil, fresh: nil))
  }

  func testMergeTakesANewHomeAndAway() {
    XCTAssertEqual(AddressPicker.merge(prior: ServerAddresses(home: "http://10.0.0.2"), fresh: addrs), addrs)
  }

  func testMergeKeepsTheKnownHomeWhenTheAnswerLacksOne() {
    // An exchange read through the away address (or a reverse proxy): the server cannot derive home.
    XCTAssertEqual(AddressPicker.merge(prior: addrs, fresh: ServerAddresses(away: addrs.away)), addrs)
  }

  func testMergeDropsAnAwayAddressTheServerNoLongerHas() {
    XCTAssertEqual(AddressPicker.merge(prior: addrs, fresh: ServerAddresses()), ServerAddresses(home: addrs.home))
    XCTAssertNil(AddressPicker.merge(prior: ServerAddresses(away: addrs.away), fresh: ServerAddresses()))
  }

  func testMergeDropsAKeptHomeThatBecameTheAwayAddress() {
    XCTAssertEqual(AddressPicker.merge(prior: ServerAddresses(home: addrs.away), fresh: ServerAddresses(away: addrs.away)),
                   ServerAddresses(away: addrs.away))
    XCTAssertEqual(AddressPicker.merge(prior: nil, fresh: ServerAddresses(home: "https://books.example.com/", away: addrs.away)),
                   ServerAddresses(away: addrs.away))
  }

  func testMergeTreatsAnEmptyAddressAsAbsent() {
    XCTAssertEqual(AddressPicker.merge(prior: addrs, fresh: ServerAddresses(home: "", away: addrs.away)), ServerAddresses(away: addrs.away))
    XCTAssertNil(AddressPicker.merge(prior: nil, fresh: ServerAddresses(home: "", away: "")))
  }

  // pairingFallback's rule.
  let base = "https://192.168.0.5:8443"
  let home = "http://192.168.0.5:8443"

  func testFallbackToHomeHttpOnTheSameHostAndPortWhenTheProbeMatches() async {
    let log = ProbeLog([home: "srv"])
    let got = await AddressPicker.pairingFallback(base: base, home: home, serverId: "srv", tokenMaybeUsed: false, probe: log.probe)
    XCTAssertEqual(got, home)
  }

  func testNoFallbackOnATimeoutAnotherHostOrPortAnHttpsHomeOrAnotherServer() async {
    let log = ProbeLog([home: "srv", "http://192.168.0.6:8443": "srv", "http://192.168.0.5:80": "srv"])
    let p = log.probe
    let timeout = await AddressPicker.pairingFallback(base: base, home: home, serverId: "srv", tokenMaybeUsed: true, probe: p)
    let otherHost = await AddressPicker.pairingFallback(base: base, home: "http://192.168.0.6:8443", serverId: "srv", tokenMaybeUsed: false, probe: p)
    let otherPort = await AddressPicker.pairingFallback(base: base, home: "http://192.168.0.5:80", serverId: "srv", tokenMaybeUsed: false, probe: p)
    let httpBase = await AddressPicker.pairingFallback(base: "http://192.168.0.5:8443", home: home, serverId: "srv", tokenMaybeUsed: false, probe: p)
    let noId = await AddressPicker.pairingFallback(base: base, home: home, serverId: nil, tokenMaybeUsed: false, probe: p)
    XCTAssertNil(timeout)
    XCTAssertNil(otherHost)
    XCTAssertNil(otherPort)
    XCTAssertNil(httpBase)
    XCTAssertNil(noId)
    XCTAssertEqual(log.asked, [], "never asked: nothing qualified")
    let wrong = ProbeLog([home: "someone-else"])
    let mismatch = await AddressPicker.pairingFallback(base: base, home: home, serverId: "srv", tokenMaybeUsed: false, probe: wrong.probe)
    XCTAssertNil(mismatch)
  }

  func testExchangeTriesBaseThenAwayThenHomeAndNeverSendsTheTokenHomeBeforeTheProbe() async throws {
    var tried: [String] = []
    let log = ProbeLog([home: "srv"])
    let result = try await AddressPicker.exchange(
      base: base, addresses: ServerAddresses(home: home, away: "https://books.example.com"), serverId: "srv",
      attempt: { url -> String in
        tried.append(url)
        if url == self.home {
          XCTAssertEqual(log.asked, [self.home], "home was probed (tokenless) before the token went there")
          return "session"
        }
        throw URLError(.secureConnectionFailed)
      },
      probe: log.probe)
    XCTAssertEqual(tried, [base, "https://books.example.com", home])
    XCTAssertEqual(result.candidate, home)
  }

  func testAnAnswerFromTheSecondAddressEndsRedelivery() async {
    struct WrongAccount: Error {}
    do {
      _ = try await AddressPicker.exchange(base: base, addresses: addrs, serverId: "srv", attempt: { url -> String in
        if url == self.base { throw URLError(.notConnectedToInternet) }
        throw WrongAccount()
      }, probe: { _ in XCTFail("definitive answer"); return nil })
      XCTFail("exchange succeeded")
    } catch { XCTAssertTrue(error is WrongAccount) }
  }

  func testExchangeStopsAtAServersOwnAnswer() async {
    var tried: [String] = []
    let log = ProbeLog([home: "srv"])
    do {
      _ = try await AddressPicker.exchange(
        base: base, addresses: ServerAddresses(home: home, away: "https://away"), serverId: "srv",
        attempt: { url -> String in
          tried.append(url)
          throw APIError(status: 401, message: "invalid pairing token")
        }, probe: log.probe)
      XCTFail("should throw")
    } catch let e as APIError {
      XCTAssertEqual(e.status, 401)
    } catch { XCTFail("\(error)") }
    XCTAssertEqual(tried, [base])
    XCTAssertEqual(log.asked, [])
  }

  // fe#499: a sign-in proxy's 401 never reached the server, so the pairing token is unused: the
  // other addresses are tried, and with none answering the proxy's refusal stands.
  func testAProxys401AtTheBaseTriesTheOtherAddresses() async throws {
    let proxy = APIError(status: 401, fromProxy: true)
    XCTAssertTrue(AddressPicker.tokenUnused(proxy))
    XCTAssertFalse(AddressPicker.tokenUnused(APIError(status: 401)), "the server's own 401 used the token")
    var tried: [String] = []
    let result = try await AddressPicker.exchange(
      base: base, addresses: ServerAddresses(away: "https://away"), serverId: "srv",
      attempt: { url -> String in
        tried.append(url)
        if url == self.base { throw proxy }
        return "session"
      }, probe: { _ in nil })
    XCTAssertEqual(tried, [base, "https://away"])
    XCTAssertEqual(result.candidate, "https://away")
    do {
      _ = try await AddressPicker.exchange(
        base: base, addresses: ServerAddresses(away: "https://away"), serverId: "srv",
        attempt: { _ -> String in throw proxy }, probe: { _ in nil })
      XCTFail("exchange succeeded")
    } catch let e as APIError {
      XCTAssertTrue(e.fromProxy)
    }
  }

  func testExchangeAfterATimeoutNeverTriesHome() async {
    var tried: [String] = []
    let log = ProbeLog([home: "srv"])
    do {
      _ = try await AddressPicker.exchange(
        base: base, addresses: ServerAddresses(home: home), serverId: "srv",
        attempt: { url -> String in
          tried.append(url)
          throw URLError(.timedOut)
        }, probe: log.probe)
      XCTFail("should throw")
    } catch {
      XCTAssertEqual((error as? URLError)?.code, .timedOut, "the base's own error is reported")
    }
    XCTAssertEqual(tried, [base])
  }

  // A POST that timed out may have used the token: the caller is told, and home never gets it.
  // No word from the tokenless check is no POST: nothing is told, and a proven home still gets it.
  func testATimedOutPostIsToldAndKeepsTheTokenFromHome() async throws {
    var told = 0
    var tried: [String] = []
    let log = ProbeLog([home: "srv"])
    do {
      _ = try await AddressPicker.exchange(
        base: base, addresses: ServerAddresses(home: home, away: "https://away"), serverId: "srv",
        postMaybeUsed: { told += 1 },
        attempt: { url -> String in
          tried.append(url)
          if url == self.base { throw URLError(.timedOut) }
          throw URLError(.cannotConnectToHost)
        }, probe: log.probe)
      XCTFail("should throw")
    } catch { XCTAssertEqual((error as? URLError)?.code, .timedOut, "the base's own error is reported") }
    XCTAssertEqual(told, 1)
    XCTAssertEqual(tried, [base, "https://away"], "away is https: it still gets the token")
    XCTAssertEqual(log.asked, [])

    told = 0
    do {
      _ = try await AddressPicker.exchange(
        base: base, addresses: ServerAddresses(home: home, away: "https://away"), serverId: "srv",
        postMaybeUsed: { told += 1 },
        attempt: { url -> String in
          if url == self.base { throw AddressPicker.ProbeNoWord() }
          throw APIError(status: 504)
        }, probe: log.probe)
      XCTFail("should throw")
    } catch { XCTAssertEqual((error as? APIError)?.status, 504, "away's gateway timeout ends it") }
    XCTAssertEqual(told, 1)
    XCTAssertEqual(log.asked, [])

    told = 0
    tried = []
    let result = try await AddressPicker.exchange(
      base: base, addresses: ServerAddresses(home: home), serverId: "srv",
      postMaybeUsed: { told += 1 },
      attempt: { url -> String in
        tried.append(url)
        if url == self.base { throw AddressPicker.ProbeNoWord() }
        return "session"
      }, probe: log.probe)
    XCTAssertEqual(result.candidate, home)
    XCTAssertEqual(told, 0)
    XCTAssertEqual(tried, [base, home])
  }

  // A POST whose answer was lost after the token went (a dropped connection, an answer that could not
  // be read) may have used it, as a timed-out one may: the caller is told, and home never gets it.
  func testALostPostAnswerIsToldAndKeepsTheTokenFromHome() async {
    struct Unreadable: Error {}
    let losses: [Error] = [URLError(.networkConnectionLost), Unreadable()]
    for lost in losses {
      var told = 0
      var tried: [String] = []
      let log = ProbeLog([home: "srv"])
      do {
        _ = try await AddressPicker.exchange(
          base: base, addresses: ServerAddresses(home: home, away: "https://away"), serverId: "srv",
          postMaybeUsed: { told += 1 },
          attempt: { url -> String in
            tried.append(url)
            if url == self.base { throw lost }
            throw URLError(.cannotConnectToHost)
          }, probe: log.probe)
        XCTFail("should throw")
      } catch {}
      XCTAssertEqual(told, 1, "\(lost)")
      XCTAssertEqual(tried, [base, "https://away"], "away is https: it still gets the token")
      XCTAssertEqual(log.asked, [], "\(lost)")
    }
  }

  // A base whose check refused or named another server is not the way in: with no word from away, the
  // pair waits for it (no answer) rather than ending on the base's refusal. Home stays ruled out.
  func testARefusedBaseCheckWaitsForAnAwayWithNoWord() async {
    let refusals: [Error] = [AddressPicker.ProbeRefusal(response: APIError(status: 403)), AddressPicker.WrongServer(tokenSent: false)]
    for refused in refusals {
      let log = ProbeLog([home: "srv"])
      do {
        _ = try await AddressPicker.exchange(
          base: base, addresses: ServerAddresses(home: home, away: "https://away"), serverId: "srv",
          attempt: { url -> String in
            if url == self.base { throw refused }
            throw AddressPicker.ProbeNoWord()
          }, probe: log.probe)
        XCTFail("should throw")
      } catch {
        XCTAssertTrue(error is AddressPicker.ProbeNoWord, "\(refused): \(error)")
        XCTAssertTrue(AddressPicker.noAnswer(error), "the pair waits")
      }
      XCTAssertEqual(log.asked, [], "\(refused)")
      do {
        _ = try await AddressPicker.exchange(
          base: base, addresses: ServerAddresses(home: home, away: "https://away"), serverId: "srv",
          attempt: { url -> String in
            if url == self.base { throw refused }
            throw AddressPicker.WrongServer(tokenSent: false)
          }, probe: log.probe)
        XCTFail("should throw")
      } catch {
        XCTAssertFalse(AddressPicker.noAnswer(error), "away answered too: the base's error stands")
      }
    }
  }

  func testAnUnreadableAnswerAtTheBaseStillTriesTheOtherAddresses() async throws {
    struct CaptivePage: Error {}
    var tried: [String] = []
    let result = try await AddressPicker.exchange(
      base: base, addresses: ServerAddresses(home: home, away: "https://away"), serverId: "srv",
      attempt: { url -> String in
        tried.append(url)
        if url == self.base { throw CaptivePage() }
        return "session"
      }, probe: { _ in XCTFail("away answered first"); return nil })
    XCTAssertEqual(tried, [base, "https://away"])
    XCTAssertEqual(result.candidate, "https://away")
  }

  func testAnUnreadableAnswerAtTheBaseIsReportedWhenNoOtherAddressAnswers() async {
    struct CaptivePage: Error {}
    do {
      _ = try await AddressPicker.exchange(
        base: base, addresses: ServerAddresses(away: "https://away"), serverId: "srv",
        attempt: { url -> String in
          if url == self.base { throw CaptivePage() }
          throw URLError(.notConnectedToInternet)
        }, probe: { _ in nil })
      XCTFail("exchange succeeded")
    } catch { XCTAssertTrue(error is CaptivePage, "\(error)") }
  }

  func testAGatewayErrorIsNoAnswerAndTriesTheOtherAddresses() async throws {
    struct Other: Error {}
    for status in [502, 503, 504] { XCTAssertTrue(AddressPicker.noAnswer(APIError(status: status)), "\(status)") }
    for status in [400, 401, 404, 500, 501] { XCTAssertFalse(AddressPicker.noAnswer(APIError(status: status)), "\(status)") }
    XCTAssertTrue(AddressPicker.noAnswer(URLError(.timedOut)))
    XCTAssertFalse(AddressPicker.noAnswer(Other()))
    var tried: [String] = []
    let result = try await AddressPicker.exchange(
      base: base, addresses: ServerAddresses(away: "https://away"), serverId: "srv",
      attempt: { url -> String in
        tried.append(url)
        if url == self.base { throw APIError(status: 502) }
        return "session"
      }, probe: { _ in nil })
    XCTAssertEqual(tried, [base, "https://away"])
    XCTAssertEqual(result.candidate, "https://away")
    do {
      _ = try await AddressPicker.exchange(
        base: base, addresses: ServerAddresses(away: "https://away"), serverId: "srv",
        attempt: { url -> String in
          if url == self.base { throw URLError(.cannotConnectToHost) }
          throw APIError(status: 503)
        }, probe: { _ in nil })
      XCTFail("exchange succeeded")
    } catch {
      XCTAssertTrue(error is URLError, "a gateway at an alternate is no answer: the base's error stands")
    }
  }

  func testAGatewayTimeoutAtTheBaseNeverTriesHome() async {
    var tried: [String] = []
    let log = ProbeLog([home: "srv"])
    do {
      _ = try await AddressPicker.exchange(
        base: base, addresses: ServerAddresses(home: home), serverId: "srv",
        attempt: { url -> String in
          tried.append(url)
          throw APIError(status: 504)
        }, probe: log.probe)
      XCTFail("should throw")
    } catch {
      XCTAssertEqual((error as? APIError)?.status, 504)
    }
    XCTAssertEqual(tried, [base])
    XCTAssertEqual(log.asked, [])
  }
}

final class RenditionPlanTests: XCTestCase {
  func f(_ path: String, _ state: String, bytes: Int64? = nil, retry: Double? = nil) -> RenditionFile {
    RenditionFile(path: path, state: state, bytes: bytes, retryAfterSeconds: retry)
  }

  func testAllReadyIsDone() {
    let s = RenditionPlan.step(RenditionsAnswer(kind: "watch", files: [f("a", "ready", bytes: 10), f("b", "ready", bytes: 20)]))
    XCTAssertEqual(s.action, .done)
    XCTAssertEqual(s.ready.map(\.path), ["a", "b"])
  }

  func testPendingPollsAndHandsOverTheReadyOnes() {
    let s = RenditionPlan.step(RenditionsAnswer(kind: "watch", files: [f("a", "ready", bytes: 10), f("b", "pending")]))
    XCTAssertEqual(s.action, .poll(after: RenditionPlan.DEFAULT_POLL))
    XCTAssertEqual(s.ready.map(\.path), ["a"])
  }

  func testMissingPreparesAgain() {
    XCTAssertEqual(RenditionPlan.step(RenditionsAnswer(kind: "watch", files: [f("a", "missing"), f("b", "pending")])).action,
                   .prepareAgain(after: RenditionPlan.DEFAULT_POLL))
  }

  func testAFailedFileFailsWithItsRetryAfter() {
    let s = RenditionPlan.step(RenditionsAnswer(kind: "watch", files: [f("a", "ready"), f("b", "failed", retry: 3600), f("c", "failed")]))
    XCTAssertEqual(s.action, .failed(retryAfter: 3600))
  }

  func testRefusals() {
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 503, code: "rendition_pending", retryAfter: 15)), .retry(after: 15))
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 503, code: "rendition_error", retryAfter: 60)), .retry(after: 60))
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 503, code: "rendition_pending", retryAfter: 0)), .retry(after: RenditionPlan.MIN_POLL))
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 422, code: "rendition_failed", retryAfter: 1200)), .failed(retryAfter: 1200))
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 404, code: "rendition_unavailable")), .unavailable)
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 400, code: "bad_rendition")), .unavailable)
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 404)), .gone)
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 401)), .signedOut)
    XCTAssertEqual(RenditionPlan.refusal(APIError(status: 401, fromProxy: true)), .proxy)
  }

  // fe#499, allowed: the server's own 401 (its mark, or its JSON body while the mark is not known)
  // signs the watch out. Denied: a proxy's 401 never does, also in the server's exact body once
  // the server is known to mark its 401s.
  func testOnlyTheServersOwn401SignsOut() {
    let serverBody = Data(#"{"error":"invalid or expired token"}"#.utf8)
    let marked = APIError(status: 401, body: Data("<html>".utf8), retryAfterHeader: nil, markHeader: "unauthorized",
                          marksUnauthorized: true)
    XCTAssertEqual(RenditionPlan.refusal(marked), .signedOut)
    let older = APIError(status: 401, body: serverBody, retryAfterHeader: nil)
    XCTAssertEqual(RenditionPlan.refusal(older), .signedOut)
    XCTAssertTrue(RenditionPlan.resumesWithNewToken(RenditionPlan.message(RenditionPlan.refusal(older))))

    let page = APIError(status: 401, body: Data("<html>Sign in</html>".utf8), retryAfterHeader: nil)
    XCTAssertEqual(RenditionPlan.refusal(page), .proxy)
    let lookalike = APIError(status: 401, body: serverBody, retryAfterHeader: nil, markHeader: nil, marksUnauthorized: true)
    XCTAssertEqual(RenditionPlan.refusal(lookalike), .proxy)
    XCTAssertEqual(RenditionPlan.message(.proxy), UnauthorizedOrigin.REFUSED)
    XCTAssertFalse(RenditionPlan.resumesWithNewToken(RenditionPlan.message(.proxy)))
    XCTAssertFalse(RenditionPlan.meansNoChapters(lookalike), "a proxy's refusal is no word on the chapters")
    // Only a 401: a proxy's page on another status keeps that status's rule.
    XCTAssertFalse(APIError(status: 403, body: Data("<html>".utf8), retryAfterHeader: nil).fromProxy)
  }

  func testTheSharedUnauthorizedOriginCases() throws {
    struct Vector: Decodable {
      var name: String
      var mark: String?
      var body: String
      var marks: Bool?
      var servers: Bool
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "unauthorized-origin", withExtension: "json"))
    for v in try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url)) {
      XCTAssertEqual(UnauthorizedOrigin.isServers(mark: UnauthorizedOrigin.mark(v.mark), body: Data(v.body.utf8), marks: v.marks),
                     v.servers, v.name)
      let e = APIError(status: 401, body: Data(v.body.utf8), retryAfterHeader: nil, markHeader: v.mark, marksUnauthorized: v.marks)
      XCTAssertEqual(RenditionPlan.refusal(e), v.servers ? .signedOut : .proxy, v.name)
    }
  }

  // fe#560: the address may be another server's since it proved itself. Wear reads the same cases.
  func testTheSharedUnauthorizedServerCases() throws {
    struct Vector: Decodable {
      var name: String
      var fromProxy: Bool
      var answered: String?
      var stands: Bool
    }
    let url = try XCTUnwrap(Bundle.module.url(forResource: "unauthorized-server", withExtension: "json"))
    let vectors = try Wire.decoder.decode([Vector].self, from: Data(contentsOf: url))
    XCTAssertFalse(vectors.isEmpty)
    for v in vectors {
      XCTAssertEqual(UnauthorizedOrigin.stands(fromProxy: v.fromProxy, answered: v.answered, serverId: "srv"), v.stands, v.name)
    }
  }

  // A download's 401, 403 or 404 changes its book only as the account's server's; another's, or one
  // with no answer, is a broken transfer (fe#560, fe#568).
  func testADownloadsRefusalFromAnotherServerIsABrokenTransfer() {
    // What disproves the address the refusal came from: another box's answer, not silence.
    XCTAssertFalse(ServerAnswer.disproves(nil, serverId: "srv"), "no answer")
    XCTAssertFalse(ServerAnswer.disproves(ServerAnswer(base: "https://paired", id: "srv"), serverId: "srv"))
    XCTAssertFalse(ServerAnswer.disproves(ServerAnswer(base: "https://paired:8443", id: "srv"), serverId: "srv"), "its own https")
    XCTAssertTrue(ServerAnswer.disproves(ServerAnswer(base: "https://paired", id: "other"), serverId: "srv"))
    XCTAssertTrue(ServerAnswer.disproves(ServerAnswer(base: "https://paired", id: ""), serverId: "srv"), "a page")
    XCTAssertTrue(ServerAnswer.disproves(ServerAnswer(base: "https://paired", id: "srv"), serverId: nil), "no account read")

    let tag = DownloadTaskTag(book: "b", path: "p")
    let signedOut = DownloadEvent.refused(tag, APIError(status: 401), authorization: "Bearer t", base: "https://paired")
    guard case .refused = signedOut.settled(answered: "srv", serverId: "srv") else { return XCTFail("the server's own") }
    for answered in ["other", nil] {
      guard case .failed(_, nil, "Bearer t") = signedOut.settled(answered: answered, serverId: "srv") else {
        return XCTFail("\(answered ?? "no answer")")
      }
    }
    guard case .failed = signedOut.settled(answered: "srv", serverId: nil) else { return XCTFail("no account read") }
    // Any refusal that fails a book or drops its files (a 422 or 410 too), not only a 403 or 404.
    for status in [403, 404, 400, 410, 422] {
      let gone = DownloadEvent.refused(tag, APIError(status: status), authorization: "Bearer t", base: "https://paired")
      guard case .refused = gone.settled(answered: "srv", serverId: "srv") else { return XCTFail("\(status): the server's own") }
      for answered in ["other", nil] {
        guard case .failed(_, nil, "Bearer t") = gone.settled(answered: answered, serverId: "srv") else {
          return XCTFail("\(status): \(answered ?? "no answer")")
        }
      }
    }
    // Only tried again (`RenditionPlan.refusal`): nothing to ask.
    for status in [500, 503, 408, 429] {
      let busy = DownloadEvent.refused(tag, APIError(status: status), authorization: "Bearer t", base: "https://paired")
      guard case .refused = busy.settled(answered: nil, serverId: "srv") else { return XCTFail("a \(status) is not asked about") }
    }
  }

  func testADownloadsUnreadBodyIsTheServersUnlessItMarks() {
    // Before the first unlock the kept body can't be read: an older server's 401 still signs out,
    // so the book takes up again with the next token.
    let unread = APIError.downloadRefused(status: 401, body: nil, retryAfterHeader: nil, markHeader: nil, marksUnauthorized: nil)
    XCTAssertEqual(RenditionPlan.refusal(unread), .signedOut)
    XCTAssertTrue(RenditionPlan.resumesWithNewToken(RenditionPlan.message(RenditionPlan.refusal(unread))))
    XCTAssertFalse(APIError.downloadRefused(status: 401, body: nil, retryAfterHeader: nil, markHeader: nil,
                                            marksUnauthorized: false).fromProxy)
    // A server that marks its 401s: an unmarked one is a proxy's, read or not.
    XCTAssertTrue(APIError.downloadRefused(status: 401, body: nil, retryAfterHeader: nil, markHeader: nil,
                                           marksUnauthorized: true).fromProxy)
    // A body that was read keeps the shared rule: an empty one is a proxy's.
    XCTAssertTrue(APIError.downloadRefused(status: 401, body: Data(), retryAfterHeader: nil, markHeader: nil,
                                           marksUnauthorized: nil).fromProxy)
  }

  func testARefusalReadsFromItsBodyAndRetryAfter() {
    let e = APIError(status: 503, body: Data(#"{"error":"not yet","code":"rendition_pending"}"#.utf8), retryAfterHeader: "15")
    XCTAssertEqual(e, APIError(status: 503, code: "rendition_pending", message: "not yet", retryAfter: 15))
    XCTAssertEqual(APIError(status: 500, body: Data("<html>".utf8), retryAfterHeader: "soon"), APIError(status: 500))
    XCTAssertNil(RenditionPlan.message(.retry(after: 5)))
    XCTAssertEqual(RenditionPlan.message(.unavailable), "This server can't make books for the watch now.")
  }

  func testAnAnswerTheWatchCantReadFailsTheBookInsteadOfWaitingOnTheConnection() {
    // A 200 renditions answer in a shape this build can't decode (fe#320): the server answered, so
    // it is no wait on the connection that would POST again every minute for good.
    let garbled = Data(#"{"kind":"watch","files":"soon"}"#.utf8)
    do {
      _ = try Wire.decoder.decode(RenditionsAnswer.self, from: garbled)
      XCTFail("it does not decode")
    } catch {
      XCTAssertEqual(RenditionPlan.trouble(error), .unreadable)
    }
    XCTAssertEqual(RenditionPlan.UNREADABLE, "Your server sent something this watch can't read.")
    XCTAssertEqual(RenditionPlan.trouble(URLError(.timedOut)), .noAnswer, "no answer still waits")
    XCTAssertEqual(RenditionPlan.trouble(URLError(.cannotParseResponse)), .noAnswer)
    XCTAssertEqual(RenditionPlan.trouble(APIError(status: 503, code: "rendition_pending", retryAfter: 15)),
                   .refused(.retry(after: 15)))
    XCTAssertEqual(RenditionPlan.trouble(APIError(status: 401)), .refused(.signedOut))
  }

  func testOnlyABookFailedAsSignedOutResumesWithANewToken() {
    XCTAssertTrue(RenditionPlan.resumesWithNewToken(RenditionPlan.message(.signedOut)))
    for r: RenditionPlan.Refusal in [.failed(retryAfter: nil), .unavailable, .gone] {
      XCTAssertFalse(RenditionPlan.resumesWithNewToken(RenditionPlan.message(r)), "\(r)")
    }
    XCTAssertFalse(RenditionPlan.resumesWithNewToken(RenditionPlan.UNREADABLE))
    XCTAssertFalse(RenditionPlan.resumesWithNewToken(nil))
  }

  func testAnAnswerMustHoldEveryFileTheTimelinePlays() {
    func files(_ paths: String...) -> RenditionsAnswer {
      RenditionsAnswer(kind: "watch", files: paths.map { RenditionFile(path: $0, state: "ready") })
    }
    XCTAssertTrue(RenditionPlan.covers(files("a", "b"), wanted: ["a", "b"]))
    XCTAssertTrue(RenditionPlan.covers(files("b", "a", "extra"), wanted: ["a", "b"]))
    XCTAssertFalse(RenditionPlan.covers(files(), wanted: ["a"]))
    XCTAssertFalse(RenditionPlan.covers(files("a"), wanted: ["a", "b"]))
    XCTAssertFalse(RenditionPlan.covers(files("other"), wanted: ["a"]))
    XCTAssertFalse(RenditionPlan.covers(files("a"), wanted: []))
  }

  func testOnlyARealRefusalMeansNoChapters() {
    XCTAssertTrue(RenditionPlan.meansNoChapters(APIError(status: 404)))
    XCTAssertTrue(RenditionPlan.meansNoChapters(APIError(status: 403)))
    XCTAssertTrue(RenditionPlan.meansNoChapters(APIError(status: 400)))
    XCTAssertFalse(RenditionPlan.meansNoChapters(APIError(status: 503)))
    XCTAssertFalse(RenditionPlan.meansNoChapters(APIError(status: 500)))
    XCTAssertFalse(RenditionPlan.meansNoChapters(APIError(status: 429)))
    XCTAssertFalse(RenditionPlan.meansNoChapters(APIError(status: 408)))
    XCTAssertFalse(RenditionPlan.meansNoChapters(APIError(status: 401)))
  }

  func testATransferInFlightGoesOnUnlessItWouldKeepSendingTheTokenHome() {
    let home = "http://192.168.1.10:8080"
    let away = "https://books.example"
    func file(_ base: String) -> String { base + "/api/v1/libraries/1/stream?path=a" }
    func keeps(_ from: String, _ to: String, auth: String = "t", wanted: String = "t", first: String? = home) -> Bool {
      RenditionPlan.keepsTransfer(url: file(from), authorization: auth, wantedURL: file(to), wantedAuthorization: wanted, first: first)
    }
    XCTAssertTrue(keeps(away, away))
    XCTAssertTrue(keeps(away, home), "the pick came home: away goes on working")
    XCTAssertTrue(keeps(home, home))
    XCTAssertFalse(keeps(home, away), "the pick left home")
    XCTAssertFalse(keeps(away, away, auth: "old"), "signed in again since")
    XCTAssertTrue(keeps(home, away, first: nil), "no account read")
    // With no home address the paired URL is the first (fe#560): left for away, it did not answer
    // as this server.
    let paired = "https://paired.example"
    XCTAssertFalse(keeps(paired, away, first: paired))
    XCTAssertTrue(keeps(away, paired, first: paired), "the paired URL is back: away goes on working")
    XCTAssertFalse(RenditionPlan.keepsTransfer(url: file(home), authorization: nil, wantedURL: file(home),
                                               wantedAuthorization: "t", first: home))
  }

  func testADownloadSucceedsOnlyOn200Or206() {
    XCTAssertTrue(RenditionPlan.downloadSucceeded(status: 200))
    XCTAssertTrue(RenditionPlan.downloadSucceeded(status: 206))
    XCTAssertFalse(RenditionPlan.downloadSucceeded(status: 503))
    XCTAssertFalse(RenditionPlan.downloadSucceeded(status: 422))
  }

  func testStorageNeedsTheBytesPlusHeadroom() {
    let files = [f("a", "ready", bytes: 50_000_000), f("b", "pending")]
    let needed = RenditionPlan.neededBytes(files, durations: ["b": 3600])
    XCTAssertEqual(needed, 50_000_000 + 22_000_000)
    XCTAssertTrue(RenditionPlan.fits(needed: needed, free: needed + RenditionPlan.HEADROOM_BYTES))
    XCTAssertFalse(RenditionPlan.fits(needed: needed, free: needed + RenditionPlan.HEADROOM_BYTES - 1))
  }
}

final class PhoneMessagesTests: XCTestCase {
  let pair: [String: Any] = [
    "v": 1, "type": "pair", "server_id": "srv", "server_name": "Home", "user_id": 7, "user_name": "chris",
    "base_url": "https://books.example.com", "server_url": "https://books.example.com",
    "addresses": ["home": "http://192.168.0.5:8080", "away": "https://books.example.com"],
    "pairing_token": "tok", "expires_at": "2026-11-04T12:10:00Z", "phone_name": "Chris's iPhone",
  ]

  func testDecodesAPairMessage() {
    guard case .pair(let p) = PhoneMessages.decode(pair) else { return XCTFail("not a pair") }
    XCTAssertEqual(p.accountId, "srv.7")
    XCTAssertEqual(p.addresses.home, "http://192.168.0.5:8080")
    XCTAssertEqual(p.pairingToken, "tok")
    XCTAssertTrue(p.expired(now: ISOTime.parse("2026-11-04T12:10:00Z")!))
    XCTAssertFalse(p.expired(now: ISOTime.parse("2026-11-04T12:09:59Z")!))
  }

  func testKeepsThePhonesDisambiguatedDisplayNameSeparateFromAccountIdentity() {
    for name in ["Home", "Home (books.example.com)", "Home (\(String(repeating: "a", count: 63)).books.example.com:8443)"] {
      var message = pair
      message["server_name"] = name
      guard case .pair(let p) = PhoneMessages.decode(message) else { return XCTFail("not a pair") }
      XCTAssertEqual(p.serverName, name)
      XCTAssertEqual(p.accountId, "srv.7")
      XCTAssertEqual(p.serverURL, "https://books.example.com")
    }
  }

  func testDecodesARemoveMessage() {
    let remove: [String: Any] = ["v": 1, "type": "remove", "server_id": "srv", "user_id": 7, "library_id": 3, "path": "A/B"]
    XCTAssertEqual(
      PhoneMessages.decode(remove),
      .remove(RemoveMessage(serverId: "srv", userId: 7, ref: BookRef(libraryId: 3, path: "A/B"))))
    guard case .remove(let r) = PhoneMessages.decode(remove) else { return XCTFail("not a remove") }
    XCTAssertEqual(r.accountId, "srv.7")
    var newer = remove
    newer["v"] = 2
    XCTAssertNil(PhoneMessages.decode(newer))
    for key in ["server_id", "user_id", "library_id", "path"] {
      var broken = remove
      broken.removeValue(forKey: key)
      XCTAssertNil(PhoneMessages.decode(broken), key)
    }
  }

  func testIgnoresANewerVersionAnUnknownTypeAndAMalformedOne() {
    var newer = pair
    newer["v"] = 2
    XCTAssertNil(PhoneMessages.decode(newer))
    var unknown = pair
    unknown["type"] = "hello"
    XCTAssertNil(PhoneMessages.decode(unknown))
    for key in ["server_id", "user_id", "base_url", "pairing_token", "expires_at"] {
      var broken = pair
      broken.removeValue(forKey: key)
      XCTAssertNil(PhoneMessages.decode(broken), key)
    }
    var notHTTP = pair
    notHTTP["base_url"] = "audiosilo://pair"
    XCTAssertNil(PhoneMessages.decode(notHTTP))
    var badHome = pair
    badHome["addresses"] = ["home": "ftp://x"]
    guard case .pair(let p) = PhoneMessages.decode(badHome) else { return XCTFail() }
    XCTAssertNil(p.addresses.home)
  }

  func testPairHandoffAndReleaseForOldNewAndUnknownWatches() throws {
    var message = pair
    message["pair_id"] = "attempt"
    let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-11-04T12:00:00Z"))
    let state: [String: Any] = ["v": 1, "type": "watch-state", "received_pair_id": "old"]
    for old in [nil, ["v": 1, "type": "watch-state"]] as [[String: Any]?] {
      let fallback = try XCTUnwrap(PairDelivery.transfer(message, contextSent: true, state: old))
      XCTAssertFalse(PairDelivery.takesTransfer(fallback))
      XCTAssertEqual(fallback["pairing_token"] as? String, message["pairing_token"] as? String)
    }
    XCTAssertNil(PairDelivery.transfer(message, contextSent: true, state: state))
    XCTAssertTrue(PairDelivery.takesTransfer(try XCTUnwrap(PairDelivery.transfer(message, contextSent: false, state: state))))
    let until = try XCTUnwrap(PairDelivery.deadline(pair: message, state: state, allowed: nil, now: now))
    XCTAssertNil(PairDelivery.deadline(pair: message, state: state, allowed: nil, now: until))
    XCTAssertNil(PairDelivery.deadline(pair: message, state: state, allowed: [], now: now))
    XCTAssertEqual(PairDelivery.deadline(pair: message, state: state, allowed: ["attempt"], now: now), until)
    XCTAssertNil(PairDelivery.deadline(pair: message, state: state.merging(["received_pair_id": "attempt"]) { _, n in n },
                                       allowed: nil, now: now))
  }

  func testRefusedContextClearRetriesTheOldPairByItsDeadline() throws {
    var cleanup = PairContextCleanup()
    let now = Date()
    let until = now.addingTimeInterval(10)
    let refused = NSError(domain: "WatchConnectivity", code: 1)
    let first = cleanup.nextCheck(id: "old", deadline: until, superseded: true, now: now) { throw refused }
    XCTAssertEqual(first, until)
    // The timer fired but the session still refuses. Its next attempt must wait.
    let retry = try XCTUnwrap(cleanup.nextCheck(id: "old", deadline: nil, superseded: false, now: until) { throw refused })
    XCTAssertGreaterThan(retry, until)
    var cleared = false
    XCTAssertNil(cleanup.nextCheck(id: "old", deadline: nil, superseded: false, now: retry) { cleared = true })
    XCTAssertTrue(cleared)
  }

  func testRefusedContextClearTargetsOnlyTheSupersededAttempt() throws {
    var cleanup = PairContextCleanup()
    let now = Date()
    let until = now.addingTimeInterval(600)
    let refused = NSError(domain: "WatchConnectivity", code: 1)
    let retry = try XCTUnwrap(cleanup.nextCheck(id: "old", deadline: until, superseded: true, now: now) { throw refused })
    XCTAssertLessThan(retry, until)
    var attempts = 0
    _ = cleanup.nextCheck(id: "old", deadline: until, superseded: false, now: retry) {
      attempts += 1
      throw refused
    }
    XCTAssertEqual(attempts, 1)
    // Another pair has since reached the context. A callback for the old one reads the new ID.
    XCTAssertEqual(cleanup.nextCheck(id: "new", deadline: until, superseded: false, now: retry) {
      XCTFail("cleared the new pair")
    }, until)
  }

  func testAPairWithoutAnIdWaitsForItsDeadlineUntilItsClearIsRefused() throws {
    var cleanup = PairContextCleanup()
    let now = Date()
    let until = now.addingTimeInterval(600)
    // A context written before pair ids existed is kept to its deadline, not cleared at once.
    XCTAssertEqual(cleanup.nextCheck(id: nil, deadline: until, superseded: false, now: now) {
      XCTFail("cleared a live pair")
    }, until)
    let refused = NSError(domain: "WatchConnectivity", code: 1)
    let retry = try XCTUnwrap(cleanup.nextCheck(id: nil, deadline: until, superseded: true, now: now) { throw refused })
    var cleared = false
    XCTAssertNil(cleanup.nextCheck(id: nil, deadline: until, superseded: false, now: retry) { cleared = true })
    XCTAssertTrue(cleared)
  }

  func testReceiptAndWifiWireVector() throws {
    let url = try XCTUnwrap(Bundle.module.url(forResource: "phone-messages", withExtension: "json"))
    let vector = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: [String: Any]])
    guard case .pair(var p) = PhoneMessages.decode(try XCTUnwrap(vector["pair"])) else { return XCTFail() }
    XCTAssertTrue(p.canHandle(receivedId: nil, currentContextId: nil))
    p.fromContext = true
    XCTAssertTrue(p.canHandle(receivedId: "previous", currentContextId: "attempt"))
    XCTAssertFalse(p.canHandle(receivedId: "attempt", currentContextId: "attempt"))
    XCTAssertFalse(p.canHandle(receivedId: nil, currentContextId: "new"))
    XCTAssertFalse(p.canHandle(receivedId: nil, currentContextId: nil))
    let row = WatchStateBook(ref: BookRef(libraryId: 3, path: "A"), title: "Book", state: .queued, waiting: .wifi)
    let state = WatchState(signedIn: true, serverId: p.serverId, userId: p.userId, appVersion: "2.7", books: [row],
                           unsentEvents: 0, couldntSync: 0, receivedPairId: p.pairId,
                           rejectedPairId: "previous", passwordEpoch: p.passwordEpoch)
    var appleState = try XCTUnwrap(vector["state"])
    appleState["original_downloads"] = true
    XCTAssertEqual(PhoneMessages.encode(state) as NSDictionary, appleState as NSDictionary)
    let original = try XCTUnwrap(vector["original_book"])
    guard case .book(let book) = PhoneMessages.decode(original) else { return XCTFail() }
    XCTAssertEqual(book.originalFilesSha256, original["original_files_sha256"] as? String)
    XCTAssertEqual(try JSONDecoder().decode(BookMessage.self, from: JSONEncoder().encode(book)), book)
    guard case .book(let ordinary) = PhoneMessages.decode(original.filter { $0.key != "original_files_sha256" }) else { return XCTFail() }
    XCTAssertNil(ordinary.originalFilesSha256)
    XCTAssertEqual(PhoneMessages.encode(WatchState(signedIn: false, appVersion: "2.7", books: [],
        unsentEvents: 0, couldntSync: 0))["received_pair_id"] as? String, "")
  }

  /// The vector wear-core's `staleRequest` reads too: both watches skip the same old requests.
  func testAWeekOldRequestIsNotActedOnSharedVector() throws {
    let url = try XCTUnwrap(Bundle.module.url(forResource: "phone-messages", withExtension: "json"))
    let vector = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    let stale = try XCTUnwrap(vector["stale_requests"] as? [String: Any])
    let now = try XCTUnwrap(ISOTime.parse(try XCTUnwrap(stale["now"] as? String)))
    let cases = try XCTUnwrap(stale["cases"] as? [[String: Any]])
    XCTAssertEqual(cases.count, 7)
    for c in cases {
      let message = try XCTUnwrap(c["message"] as? [String: Any])
      XCTAssertNotNil(PhoneMessages.decode(message), "\(c["name"] ?? "")")
      XCTAssertEqual(PhoneMessages.staleRequest(message, now: now), c["stale"] as? Bool, "\(c["name"] ?? "")")
    }
  }

  /// fe#412: ids are numbers only, a string of digits none. The vector wear-core and the phone's
  /// watch-model.test.ts read too, so the three sides take the same representation.
  func testIdsAreNumbersOnlySharedVector() throws {
    let url = try XCTUnwrap(Bundle.module.url(forResource: "phone-messages", withExtension: "json"))
    let vector = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    let book = try XCTUnwrap(vector["original_book"] as? [String: Any])
    let pair = try XCTUnwrap(vector["pair"] as? [String: Any])
    let cases = try XCTUnwrap((vector["numeric_ids"] as? [String: Any])?["cases"] as? [[String: Any]])
    XCTAssertEqual(cases.count, 5)
    for c in cases {
      let name = "\(c["name"] ?? "")"
      var m = book
      m["user_id"] = c["user_id"]
      m["library_id"] = c["library_id"]
      if case .book(let b) = PhoneMessages.decode(m) {
        XCTAssertEqual(c["taken"] as? Bool, true, name)
        XCTAssertEqual(b.userId, 7, name)
        XCTAssertEqual(b.ref.libraryId, 3, name)
      } else {
        XCTAssertEqual(c["taken"] as? Bool, false, name)
      }
      // A pair carries no library: its user id alone decides.
      var p = pair
      p["user_id"] = c["user_id"]
      XCTAssertEqual(PhoneMessages.decode(p) != nil, PhoneMessages.int(c["user_id"]) != nil, name)
    }
    var v = book
    v["v"] = "1"
    XCTAssertNil(PhoneMessages.decode(v), "a version as a string of digits")
    XCTAssertNil(PhoneMessages.int("1"))
    XCTAssertEqual(PhoneMessages.int(7), 7)
  }

  func testPairRefusalAndPasswordChangeUseOnlyNonSecretIdentifiers() throws {
    var message = pair
    message["pair_id"] = "attempt"
    message["password_epoch"] = "change"
    guard case .pair(let p) = PhoneMessages.decode(message) else { return XCTFail("missing pair") }
    XCTAssertEqual(p.pairId, "attempt")
    XCTAssertEqual(p.passwordEpoch, "change")
    var s = WatchState(signedIn: true, appVersion: "2.7", books: [], unsentEvents: 0, couldntSync: 0,
                       rejectedPairId: p.pairId, passwordEpoch: p.passwordEpoch)
    let context = PhoneMessages.encode(s)
    XCTAssertEqual(context["rejected_pair_id"] as? String, "attempt")
    XCTAssertEqual(context["password_epoch"] as? String, "change")
    XCTAssertNil(context["pairing_token"])
    s.passwordEpoch = nil
    XCTAssertEqual(PhoneMessages.encode(s)["password_epoch"] as? String, "")
    s.signedIn = false
    XCTAssertNil(PhoneMessages.encode(s)["password_epoch"])
    guard case .pair(let old) = PhoneMessages.decode(pair) else { return XCTFail("legacy pair") }
    XCTAssertNil(old.pairId)
    XCTAssertNil(old.passwordEpoch)
  }

  func testDecodesABookMessage() {
    let m: [String: Any] = ["v": 1, "type": "book", "server_id": "srv", "user_id": 7, "library_id": 2, "path": "A/Book", "title": "Book"]
    guard case .book(let b) = PhoneMessages.decode(m) else { return XCTFail() }
    XCTAssertEqual(b.ref, BookRef(libraryId: 2, path: "A/Book"))
    XCTAssertEqual(b.accountId, "srv.7")
    XCTAssertNil(b.author)
    var noPath = m
    noPath["path"] = ""
    XCTAssertNil(PhoneMessages.decode(noPath))
  }

  /// The phone stamps every message with `sent_at` (src/watch/watch-model.ts): Wear OS reads it,
  /// this watch does not, and a message carrying it reads as the same message without it.
  func testReadsAMessageTheSameWithThePhonesSentAt() {
    let book: [String: Any] = ["v": 1, "type": "book", "server_id": "srv", "user_id": 7, "library_id": 2, "path": "A/Book", "title": "Book"]
    var remove = book
    remove["type"] = "remove"
    for message in [pair, book, remove] {
      var stamped = message
      stamped["sent_at"] = "2026-11-12T10:00:00.000Z"
      XCTAssertNotNil(PhoneMessages.decode(stamped), "\(message["type"] ?? "")")
      XCTAssertEqual(PhoneMessages.decode(stamped), PhoneMessages.decode(message), "\(message["type"] ?? "")")
    }
  }

  // fe#219: when the listener asked, optional on both (an older phone sends neither).
  func testReadsWhenABookAndARemoveWereAskedFor() {
    let book: [String: Any] = ["v": 1, "type": "book", "server_id": "srv", "user_id": 7, "library_id": 2, "path": "A/Book",
                               "title": "Book", "asked_at": "2026-11-12T10:00:00.250Z"]
    guard case .book(let b) = PhoneMessages.decode(book) else { return XCTFail("not a book") }
    XCTAssertEqual(b.askedAt, ISOTime.parse("2026-11-12T10:00:00.250Z"))
    var remove = book
    remove["type"] = "remove"
    guard case .remove(let r) = PhoneMessages.decode(remove) else { return XCTFail("not a remove") }
    XCTAssertEqual(r.askedAt, b.askedAt)
    var unreadable = book
    unreadable["asked_at"] = "yesterday"
    guard case .book(let u) = PhoneMessages.decode(unreadable) else { return XCTFail("the book still reads") }
    XCTAssertNil(u.askedAt)
  }

  func testARemoveTakesOnlyACopyAddedNoLaterThanItWasAsked() {
    let t = Date(timeIntervalSince1970: 1_800_000_000)
    var remove = RemoveMessage(serverId: "srv", userId: 7, ref: BookRef(libraryId: 1, path: "A"), askedAt: t)
    XCTAssertTrue(remove.covers(addedAt: t.addingTimeInterval(-60)))
    XCTAssertTrue(remove.covers(addedAt: t))
    XCTAssertFalse(remove.covers(addedAt: t.addingTimeInterval(0.001)), "a copy that came back since stays")
    XCTAssertTrue(remove.covers(addedAt: nil))
    remove.askedAt = nil
    XCTAssertTrue(remove.covers(addedAt: t.addingTimeInterval(60)), "an older phone's remove: as before")
  }

  func testEncodesWhenEachCopyWasAdded() throws {
    let added = try XCTUnwrap(ISOTime.parse("2026-11-12T10:00:00.250Z"))
    let s = WatchState(signedIn: true, serverId: "srv", userId: 7, appVersion: "2.7.0",
                       books: [WatchStateBook(ref: BookRef(libraryId: 2, path: "A/Book"), title: "Book", state: .ready,
                                              addedAt: added),
                               WatchStateBook(ref: BookRef(libraryId: 2, path: "A/Other"), title: "Other", state: .ready)],
                       unsentEvents: 0, couldntSync: 0)
    let d = PhoneMessages.encode(s)
    XCTAssertTrue(PropertyListSerialization.propertyList(d, isValidFor: .binary))
    let books = try XCTUnwrap(d["books"] as? [[String: Any]])
    XCTAssertEqual(books[0]["added_at"] as? String, "2026-11-12T10:00:00.250Z")
    XCTAssertNil(books[1]["added_at"])
  }

  // A phone app installed again has lost what it held; an identical context is never delivered.
  func testEncodesTheLaunchIdWhenThereIsOne() throws {
    var s = WatchState(signedIn: false, appVersion: "2.7.0", books: [], unsentEvents: 0, couldntSync: 0)
    XCTAssertNil(PhoneMessages.encode(s)["launch_id"])
    s.launchId = "8F0C3C1A-1111-4E2B-9D2F-0123456789AB"
    let d = PhoneMessages.encode(s)
    XCTAssertTrue(PropertyListSerialization.propertyList(d, isValidFor: .binary))
    XCTAssertEqual(d["launch_id"] as? String, "8F0C3C1A-1111-4E2B-9D2F-0123456789AB")
    XCTAssertEqual(d["v"] as? Int, 1, "optional: the version stays")
  }

  func testEncodesWatchStateAsAPropertyList() throws {
    let s = WatchState(signedIn: true, serverId: "srv", userId: 7, appVersion: "2.6.0",
                       books: [WatchStateBook(ref: BookRef(libraryId: 2, path: "A/Book"), title: "Book", state: .downloading, bytes: 10)],
                       unsentEvents: 3, couldntSync: 1, lastSyncAt: ISOTime.parse("2026-11-04T12:00:00Z"))
    let d = PhoneMessages.encode(s)
    XCTAssertTrue(PropertyListSerialization.propertyList(d, isValidFor: .binary))
    XCTAssertEqual(d["type"] as? String, "watch-state")
    XCTAssertEqual(d["v"] as? Int, 1)
    XCTAssertEqual(d["last_sync_at"] as? String, "2026-11-04T12:00:00.000Z")
    XCTAssertEqual((d["books"] as? [[String: Any]])?.first?["state"] as? String, "downloading")
    let signedOut = PhoneMessages.encode(WatchState(signedIn: false, appVersion: "2.6.0", books: [], unsentEvents: 0, couldntSync: 0))
    XCTAssertNil(signedOut["server_id"])
    XCTAssertTrue(PropertyListSerialization.propertyList(signedOut, isValidFor: .binary))
  }

  func testEncodesHowFarABookOnItsWayHasCome() throws {
    let ref = BookRef(libraryId: 2, path: "A/Book")
    var downloading = WatchStateBook(ref: ref, title: "Book", state: .downloading)
    downloading.progress = 45
    downloading.filesReady = 3
    downloading.filesTotal = 10
    downloading.waiting = .connection
    var preparing = WatchStateBook(ref: ref, title: "Book", state: .preparing)
    preparing.filesReady = 0
    preparing.filesTotal = 4
    preparing.waiting = .server
    let s = WatchState(signedIn: true, serverId: "srv", userId: 7, appVersion: "2.7.0",
                       books: [downloading, preparing, WatchStateBook(ref: ref, title: "Book", state: .ready, bytes: 10)],
                       unsentEvents: 0, couldntSync: 0)
    let d = PhoneMessages.encode(s)
    XCTAssertTrue(PropertyListSerialization.propertyList(d, isValidFor: .binary))
    XCTAssertEqual(d["v"] as? Int, 1, "the fields are optional: the version stays")
    let books = try XCTUnwrap(d["books"] as? [[String: Any]])
    XCTAssertEqual(books[0]["progress"] as? Int, 45)
    XCTAssertEqual(books[0]["files_ready"] as? Int, 3)
    XCTAssertEqual(books[0]["files_total"] as? Int, 10)
    XCTAssertEqual(books[0]["waiting"] as? String, "connection")
    XCTAssertNil(books[1]["progress"])
    XCTAssertEqual(books[1]["files_ready"] as? Int, 0)
    XCTAssertEqual(books[1]["waiting"] as? String, "server")
    // A book with none of them says none of them (no nils in a property list).
    XCTAssertEqual(Set(books[2].keys), ["library_id", "path", "title", "state", "bytes"])
  }
}

final class ClientHeaderAndWireTests: XCTestCase {
  func testTheIdentityHeader() {
    XCTAssertEqual(ClientHeader.name, "X-AudioSilo-Client")
    XCTAssertEqual(ClientHeader.value(version: "2.6.0"), "audiosilo-watch/2.6.0 (watchos)")
    XCTAssertEqual(ClientHeader.value(version: nil), "audiosilo-watch/0 (watchos)")
    XCTAssertEqual(ClientHeader.value(version: "2.6 beta!"), "audiosilo-watch/2.6beta (watchos)")
  }

  func testTheServerGate() throws {
    let new = try Wire.decoder.decode(ServerInfo.self, from: Data(#"{"name":"S","server_id":"srv","version":"2.6.0","capabilities":{"listening_sync":true,"renditions":true},"renditions":["watch"]}"#.utf8))
    XCTAssertTrue(new.supportsWatch)
    let noRenditions = try Wire.decoder.decode(ServerInfo.self, from: Data(#"{"version":"2.5.1","capabilities":{"listening_sync":true}}"#.utf8))
    XCTAssertFalse(noRenditions.supportsWatch)
    let off = try Wire.decoder.decode(ServerInfo.self, from: Data(#"{"capabilities":{"listening_sync":true,"renditions":false},"renditions":[]}"#.utf8))
    XCTAssertFalse(off.supportsWatch)
    let noSync = try Wire.decoder.decode(ServerInfo.self, from: Data(#"{"capabilities":{},"renditions":["watch"]}"#.utf8))
    XCTAssertFalse(noSync.supportsWatch)
    // Stay wins (row 9c-2): the flag a Stay is sent as `stay` on; absent on an older server.
    XCTAssertNil(new.capabilities?.listeningStay)
    let stay = try Wire.decoder.decode(ServerInfo.self, from: Data(#"{"capabilities":{"listening_stay":true}}"#.utf8))
    XCTAssertEqual(stay.capabilities?.listeningStay, true)
  }

  func testDecodesASyncAnswerAndAProgressRowWithOtherPlace() throws {
    let json = #"""
    {"server_time":"2026-10-25T07:41:03.480123Z","results":[{"id":"a","status":"diverged","kept":"stored",
    "other_place":{"position":900,"device_id":"watch","device_name":"W","updated_at":"2026-10-08T11:00:00Z"}}],
    "progress":[{"library_id":3,"path":"Author/Book","position":16800,"duration":61200,"finished":false,
    "playback_speed":1.2,"version":42,"device_id":"d","updated_at":"2026-10-25T07:33:30Z","device_name":"Phone",
    "other_place":{"position":900,"device_id":"watch","device_name":"W","updated_at":"2026-10-08T11:00:00Z"}}]}
    """#
    let a = try Wire.decoder.decode(SyncResponse.self, from: Data(json.utf8))
    XCTAssertEqual(a.results?.first?.otherPlace?.position, 900)
    XCTAssertEqual(a.progress?.first?.version, 42)
    XCTAssertEqual(a.progress?.first?.otherPlace?.deviceId, "watch")
    XCTAssertNotNil(ISOTime.parse(a.serverTime!))
    let none = try Wire.decoder.decode(SyncResponse.self, from: Data(#"{"server_time":"x","results":[],"progress":null}"#.utf8))
    XCTAssertNil(none.progress)
  }

  func testAFinishEventRoundTrips() throws {
    let e = ListeningEvent.finish(FinishEvent(id: "f", kind: "unfinish", libraryId: 2, path: "p", at: "2026-10-25T08:00:00.000Z", baseVersion: 3))
    let data = try Wire.encoder.encode(e)
    let json = try JSONSerialization.jsonObject(with: data) as! [String: Any]
    XCTAssertEqual(json as NSDictionary, ["id": "f", "kind": "unfinish", "library_id": 2, "path": "p", "at": "2026-10-25T08:00:00.000Z", "base_version": 3] as NSDictionary)
    XCTAssertEqual(try Wire.decoder.decode(ListeningEvent.self, from: data), e)
  }

  func testDecodesABookAndARenditionsAnswer() throws {
    let book = try Wire.decoder.decode(Book.self, from: Data(#"{"id":1,"library_id":2,"rel_path":"A/Book","title":"Book","author":"A","duration":160,"size":15,"files":[{"rel_path":"A/Book/01.mp3","seq":1,"duration":60,"format":"mp3","size":5}],"chapters":[{"index":0,"title":"One","file_index":0,"file_path":"A/Book/01.mp3","start":0,"end":60,"book_offset":0}]}"#.utf8))
    XCTAssertEqual(book.files?.first?.relPath, "A/Book/01.mp3")
    XCTAssertEqual(book.chapters?.first?.filePath, "A/Book/01.mp3")
    let r = try Wire.decoder.decode(RenditionsAnswer.self, from: Data(#"{"kind":"watch","files":[{"path":"A/Book/01.mp3","state":"failed","retry_after_seconds":3600},{"path":"b","state":"ready","bytes":123}]}"#.utf8))
    XCTAssertEqual(r.files[0].retryAfterSeconds, 3600)
    XCTAssertEqual(r.files[1].bytes, 123)
  }
}

final class ContinueOrderTests: XCTestCase {
  func testStartedAndNotFinishedNewestFirstCapped() {
    func r(_ path: String, _ pos: Double, finished: Bool = false, at: String) -> ProgressRow {
      ProgressRow(libraryId: 1, path: path, position: pos, duration: 100, finished: finished, playbackSpeed: 1, version: 1,
                  deviceId: "d", updatedAt: at)
    }
    let rows = [
      r("old", 5, at: "2026-10-01T00:00:00Z"), r("new", 5, at: "2026-10-03T00:00:00.5Z"), r("unstarted", 0, at: "2026-10-04T00:00:00Z"),
      r("done", 100, finished: true, at: "2026-10-05T00:00:00Z"), r("mid", 5, at: "2026-10-02T00:00:00Z"),
    ]
    XCTAssertEqual(ContinueOrder.inProgress(rows, limit: 10).map(\.path), ["new", "mid", "old"])
    XCTAssertEqual(ContinueOrder.inProgress(rows, limit: 2).map(\.path), ["new", "mid"])
  }
}

final class BackgroundWakeTests: XCTestCase {
  func testAWaitResolvesWhenTheEventsArrive() async {
    let wake = BackgroundWake()
    let waiting = Task { await wake.wait(timeout: 30) }
    // Delivered only after the wait is in place, or it would be the early path.
    try? await Task.sleep(nanoseconds: 50_000_000)
    let began = Date()
    wake.finished()
    await waiting.value
    XCTAssertLessThan(Date().timeIntervalSince(began), 5)
  }

  func testAWaitWhoseEventsNeverComeGivesUp() async {
    let wake = BackgroundWake()
    let began = Date()
    await wake.wait(timeout: 0.05)
    XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(began), 0.05)
  }

  func testEventsJustBeforeAWaitCountOlderOnesDoNot() async {
    let clock = Clock()
    let wake = BackgroundWake(clock: { clock.now })
    wake.finished()
    var began = Date()
    await wake.wait(timeout: 30)
    XCTAssertLessThan(Date().timeIntervalSince(began), 5, "a cold launch delivers them before the wait")

    wake.finished()
    clock.advance(BackgroundWake.EARLY_WINDOW + 1)
    began = Date()
    await wake.wait(timeout: 0.05)
    XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(began), 0.05, "an earlier wake's events")
  }

  func testEveryWakeWaitingResolves() async {
    let wake = BackgroundWake()
    let first = Task { await wake.wait(timeout: 30) }
    let second = Task { await wake.wait(timeout: 30) }
    try? await Task.sleep(nanoseconds: 50_000_000)
    wake.finished()
    await first.value
    await second.value
  }
}

@MainActor
final class PhoneBookWakeTests: XCTestCase {
  private func answer(_ states: String...) -> RenditionsAnswer {
    RenditionsAnswer(kind: "watch", files: states.enumerated().map { RenditionFile(path: "\($0.offset)", state: $0.element) })
  }

  func testWakeReportsWhatTheServerActuallyQueued() {
    XCTAssertEqual(PhoneBookWake.state(after: answer()), .queued)
    XCTAssertEqual(PhoneBookWake.state(after: answer("missing")), .queued)
    XCTAssertEqual(PhoneBookWake.state(after: answer("pending", "missing")), .preparing)
    XCTAssertEqual(PhoneBookWake.state(after: answer("ready")), .preparing)
    XCTAssertEqual(PhoneBookWake.state(after: answer("ready", "failed")), .failed)
  }

  func testOnlyAcceptedCopiesStillQueuedArePublishedAsPreparing() async {
    var queued = Set([1, 2, 3])
    var requests: [Int] = []
    var preparing: [Int] = []
    await PhoneBookWake.prepare([1, 2, 3, 4], until: .now.advanced(by: .seconds(10)),
      isQueued: { queued.contains($0) }, request: { copy in
        requests.append(copy)
        if copy == 1 { throw URLError(.notConnectedToInternet) }
        if copy == 2 { queued.remove(copy) }
        return self.answer("pending")
      }, received: { copy, state in
        XCTAssertEqual(state, .preparing)
        preparing.append(copy)
      })
    XCTAssertEqual(requests, [1, 2, 3])
    XCTAssertEqual(preparing, [3])
  }

  func testExpiredWakeDoesNotStartOrPublishWork() async {
    await PhoneBookWake.prepare([1], until: .now, isQueued: { _ in true },
      request: { _ in XCTFail("expired"); return self.answer() }, received: { _, _ in XCTFail("never accepted") })
  }

  // The address asked first, within the same wake.
  func testExpirationCancelsWhatIsAskedBefore() async {
    let answered = await PhoneBookWake.within(.now.advanced(by: .seconds(10))) { 1 }
    XCTAssertEqual(answered, 1)
    let none = await PhoneBookWake.within(.now.advanced(by: .seconds(10))) { nil as Int? }
    XCTAssertNil(none)
    let start = ContinuousClock.now
    let late = await PhoneBookWake.within(start.advanced(by: .milliseconds(100))) {
      try? await Task.sleep(for: .seconds(30))
      return Task.isCancelled ? nil : 1
    }
    XCTAssertNil(late)
    XCTAssertLessThan(start.duration(to: .now), .seconds(10))
  }

  func testExpirationCancelsAnOutstandingPrepareAndLeavesTheRestQueued() async {
    var requests: [Int] = []
    await PhoneBookWake.prepare([1, 2], until: .now.advanced(by: .milliseconds(100)),
      isQueued: { _ in true }, request: { copy in
        requests.append(copy)
        try await Task.sleep(for: .seconds(30))
        return self.answer("pending")
      }, received: { _, _ in XCTFail("cancelled") })
    XCTAssertEqual(requests, [1])
  }
}
