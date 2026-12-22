import SimlockCapture
import XCTest

@testable import simlock_usb_capture

final class USBCaptureTests: XCTestCase {
    private var folder = ""

    override func setUpWithError() throws {
        folder = NSTemporaryDirectory() + "usb-capture-" + UUID().uuidString
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: false)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(atPath: folder)
    }

    func testAPhoneIsFoundByItsWholeNameAndTwoOfOneNameAreRefused() throws {
        let find = { (names: [String]) in try matchSource(named: "iPhone", among: names, nameOf: { $0 }) }
        XCTAssertEqual(try find(["iPad", "iPhone"]), "iPhone")
        XCTAssertNil(try find(["iPhone (2)", "iphone"]))
        XCTAssertNil(try find([]))
        XCTAssertThrowsError(try find(["iPhone", "iPad", "iPhone"])) { error in
            XCTAssertTrue("\(error)".hasPrefix("2 connected iPhones are named \"iPhone\""), "\(error)")
        }
    }

    /// Each look is the phones on USB and how many screens show with them; the last one is judged.
    func testANameIsTrustedOnlyWhileNoPhoneSeenOnUSBCanBeAnUnseenNamesake() {
        let sure = { (named: [String], looks: [([String], Int)]) in
            var watch = PhoneWatch(wanted: "00008120-AA", named: named)
            for (phones, _) in looks { watch.look(Set(phones)) }
            return watch.nameIsSure(screens: looks.last?.1 ?? 0)
        }
        let both = ["00008120-AA", "00008120-BB"]
        XCTAssertTrue(sure(both, [(["00008120aa", "00008120bb"], 1)]), "every name was read, and none is a second one")
        XCTAssertFalse(sure(["00008120-AA"], [(["00008120aa", "cc"], 1)]), "the phone nobody named may be the namesake")
        XCTAssertTrue(sure(["00008120-AA"], [(["00008120aa", "cc"], 2)]), "every phone shows, and the match was the only one")
        XCTAssertFalse(sure(both, [(["00008120aa", "cc"], 1)]), "a new phone took the place of one that was named")
        XCTAssertFalse(sure(both, [(["cc"], 1)]), "a new phone took the place of the wanted one")
        XCTAssertFalse(sure(["00008120-AA"], [(["00008120aa", "cc"], 0), (["00008120aa"], 1)]), "a screen may outlast its phone")
    }

    func testOneCaptureStartsAtATimeAndTheNextOneGetsTheLockOnceItIsReleased() throws {
        let path = folder + "/start.lock"
        let first = try XCTUnwrap(StartLock.take(at: path))
        XCTAssertNil(try StartLock.take(at: path))
        first.release()
        XCTAssertNotNil(try StartLock.take(at: path))
    }

    func testANewLockRecordsNoHelperStartAndAStampIsSeenByTheNextCapture() throws {
        let path = folder + "/start.lock"
        let first = try XCTUnwrap(StartLock.take(at: path))
        XCTAssertEqual(first.lastHelperStart, Date(timeIntervalSince1970: 0))
        first.stampHelperStart()
        first.release()
        let next = try XCTUnwrap(StartLock.take(at: path))
        XCTAssertEqual(next.lastHelperStart.timeIntervalSinceNow, 0, accuracy: 5)
    }

    func testALockThatIsALinkOrHasASecondNameIsRefused() throws {
        let target = folder + "/someone-elses-file"
        XCTAssertTrue(FileManager.default.createFile(atPath: target, contents: nil))
        try FileManager.default.createSymbolicLink(atPath: folder + "/link", withDestinationPath: target)
        try FileManager.default.linkItem(atPath: target, toPath: folder + "/second-name")
        XCTAssertThrowsError(try StartLock.take(at: folder + "/link"))
        XCTAssertThrowsError(try StartLock.take(at: folder + "/second-name"))
    }

    /// The files are what `launchctl print` wrote on macOS 26.6 before, during and right after a capture.
    func testLaunchdsTextSaysWhetherTheHelperRunsOrARequestWaits() throws {
        let read = { (state: String) in
            let name = "launchctl-print-screen-helper-\(state)"
            let file = try XCTUnwrap(Bundle.module.url(forResource: name, withExtension: "txt", subdirectory: "Fixtures"))
            return ScreenHelper(launchdText: try String(contentsOf: file, encoding: .utf8))
        }
        XCTAssertEqual(try read("not-running"), ScreenHelper(state: .idle, starts: 125))
        XCTAssertEqual(try read("running"), ScreenHelper(state: .running, starts: 126))
        XCTAssertEqual(try read("spawn-scheduled"), ScreenHelper(state: .queued, starts: 128))
        XCTAssertNil(ScreenHelper(launchdText: "Could not find service"))
    }

    func testACaptureAsksOnlyWhenNoRequestWaitsAndLaunchdWouldStartTheHelper() {
        let now = Date()
        let mayAsk = { (state: ScreenHelper.State?, secondsAgo: TimeInterval) in
            var turn = AskTurn()
            let helper = state.map { ScreenHelper(state: $0, starts: 1) }
            return turn.mayAsk(helper, lastStart: now.addingTimeInterval(-secondsAgo), now: now)
        }
        XCTAssertTrue(mayAsk(.idle, 11))
        XCTAssertFalse(mayAsk(.idle, 9))
        XCTAssertFalse(mayAsk(.queued, 60), "a dead request would take the next start")
        XCTAssertTrue(mayAsk(nil, 11), "launchd's text may change, and time then decides alone")
        XCTAssertFalse(mayAsk(nil, 9))
        XCTAssertTrue(mayAsk(.idle, -3600), "a clock that moved back must not hold a stream")
    }

    func testAHelperMustStayUpToBeJoinedAndEachOfItsStartsIsSeenOnce() {
        var turn = AskTurn()
        let up = ScreenHelper(state: .running, starts: 4)
        let down = ScreenHelper(state: .idle, starts: 4)
        let looks = [up, up, down, up, up, up].map { turn.mayAsk($0, lastStart: Date(), now: Date()) }
        XCTAssertEqual(looks, [false, false, false, false, false, true])

        let starts = [4, 4, 5, 5].map { turn.sawStart(ScreenHelper(state: .queued, starts: $0)) }
        XCTAssertEqual(starts, [false, false, true, false])
    }
}
