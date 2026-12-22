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

    func testANameIsTrustedOnceNoPhoneOnUSBCanBeAnUnseenNamesake() {
        XCTAssertTrue(nameIsSure(listed: 1, onUSB: 3, named: 3), "every name was read, and none is a second one")
        XCTAssertFalse(nameIsSure(listed: 1, onUSB: 2, named: 1), "the phone nobody could name may be the namesake")
        XCTAssertTrue(nameIsSure(listed: 2, onUSB: 2, named: 1), "every phone shows, and the match was the only one")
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

    func testLaunchdsTextSaysWhetherTheHelperRunsOrARequestWaits() {
        let text = { (state: String) in
            """
            system/com.apple.cmio.iOSScreenCaptureAssistant = {
            \tactive count = 0
            \tstate = \(state)
            \truns = 83
            \tendpoints = {
            \t\tstate = active
            \t}
            }
            """
        }
        let read = { (state: String) in ScreenHelper(launchdText: text(state)) }
        XCTAssertEqual(read("running"), ScreenHelper(state: .running, starts: 83))
        XCTAssertEqual(read("not running"), ScreenHelper(state: .idle, starts: 83))
        XCTAssertEqual(read("spawn scheduled"), ScreenHelper(state: .queued, starts: 83))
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
