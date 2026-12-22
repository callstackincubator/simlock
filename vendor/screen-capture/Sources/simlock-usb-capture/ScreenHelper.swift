// simlock's own, MIT-licensed; see NOTICE.md. When macOS's own helper for iPhone screens can answer.
import Foundation

/// `iOSScreenCaptureAssistant`, which macOS starts for the first process that asks to see iPhones'
/// screens and ends with the last one, as launchd reports it.
///
/// why: launchd starts it at most once every 10 s, while a process that asks gives up after 5 s and
/// leaves its request in the queue. The next start then answers that dead request and ends, so asking
/// at the wrong moment fails this capture and the one after it, and asking again on a clock of our own
/// keeps the queue full for ever. Only launchd knows whether a request is still waiting. Measured on
/// macOS 26.6 with an iPhone 8.
struct ScreenHelper: Equatable {
    enum State: Equatable {
        case running
        /// A request waits for launchd's next start: another capture's, or a dead one's.
        case queued
        case idle
    }

    var state: State
    /// How many times launchd has started it since the Mac did.
    var starts: Int

    /// `launchctl print` needs no rights for this. nil when its text is not what we know, and the
    /// caller then goes by the time alone.
    static func read() -> ScreenHelper? {
        let launchctl = Process()
        launchctl.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        launchctl.arguments = ["print", "system/com.apple.cmio.iOSScreenCaptureAssistant"]
        let output = Pipe()
        launchctl.standardOutput = output
        launchctl.standardError = FileHandle.nullDevice
        launchctl.standardInput = FileHandle.nullDevice
        guard (try? launchctl.run()) != nil else { return nil }
        let text = output.fileHandleForReading.readDataToEndOfFile()
        launchctl.waitUntilExit()
        return ScreenHelper(launchdText: String(decoding: text, as: UTF8.self))
    }

    init(state: State, starts: Int) {
        self.state = state
        self.starts = starts
    }

    init?(launchdText: String) {
        var values: [Substring: Substring] = [:]
        for line in launchdText.split(separator: "\n") {
            // One tab: the job's own values. Deeper ones belong to its parts.
            guard line.hasPrefix("\t"), !line.hasPrefix("\t\t"), let equals = line.range(of: " = ") else { continue }
            values[line[..<equals.lowerBound].dropFirst()] = line[equals.upperBound...]
        }
        guard let state = values["state"], let starts = values["runs"].flatMap({ Int($0) }) else { return nil }
        switch state {
        case "running": self.state = .running
        case "not running": self.state = .idle
        default: self.state = .queued
        }
        self.starts = starts
    }
}

/// Decides when a capture may ask, from what launchd reports each time it is looked at.
struct AskTurn {
    /// launchd's 10 s, and a little for the clock this is measured with.
    static let startInterval: TimeInterval = 10.5
    /// How many looks in a row must find the helper running: one may catch it on its way out, and a
    /// request made then is left in the queue.
    static let steadyLooks = 3

    private var starts: Int?
    private var looksRunning = 0

    /// Whether launchd started the helper since the last look.
    mutating func sawStart(_ helper: ScreenHelper?) -> Bool {
        guard let helper else { return false }
        defer { starts = helper.starts }
        return starts.map { helper.starts != $0 } ?? false
    }

    /// `lastStart` is when the helper last started, as far as any capture on this Mac saw; one in the
    /// future is a clock that moved, and says nothing.
    mutating func mayAsk(_ helper: ScreenHelper?, lastStart: Date, now: Date) -> Bool {
        looksRunning = helper?.state == .running ? looksRunning + 1 : 0
        switch helper?.state {
        case .running: return looksRunning >= Self.steadyLooks
        case .queued: return false
        case .idle, nil:
            let since = now.timeIntervalSince(lastStart)
            return since < 0 || since >= Self.startInterval
        }
    }
}
