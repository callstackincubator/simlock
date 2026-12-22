// simlock-usb-capture's source: the screen of one iPhone on USB, through CoreMediaIO, the public path
// QuickTime Player records an iPhone with. simlock's own, MIT-licensed; see NOTICE.md.
import AVFoundation
import CoreMediaIO
import CoreVideo
import Foundation
import SimlockCapture

/// Launch to the first picture, shared by every step. The stream module gives a capture 30 s to write
/// its first frame, so this ends inside that and a viewer reads which step ran out.
private let startDeadlineSeconds: TimeInterval = 27
private let pollSeconds: TimeInterval = 0.2

/// How long a request may bring nothing before it is withdrawn. macOS gives up on its helper after 5 s,
/// and an iPhone that answers shows within 3.
private let answerSeconds: TimeInterval = 5

/// A still iPhone sends no pictures, and a stream that sends nothing looks dead, so the last picture
/// goes out again this often, as the other two sources do.
private let repeatSeconds: TimeInterval = 0.2

/// The model macOS gives a phone's screen, read from an iPhone 8. A phone shown under another model is
/// not counted, which can only refuse a stream.
private let phoneScreenModel = "iOS Device"

private func uptime() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

final class USBScreenSource: NSObject, ScreenSource, @unchecked Sendable {
    private let name: String
    private let namedPhones: [String]
    /// AVFoundation delivers pictures here, and everything below is touched only on it.
    private let queue = DispatchQueue(label: "dev.simlock.usb-capture")
    private var session: AVCaptureSession?
    private var startLock: StartLock?
    private var observers: [NSObjectProtocol] = []
    private var ticker: DispatchSourceTimer?
    private var onFrame: (@Sendable (CVPixelBuffer, UInt64) -> Void)?
    private var onEnd: (@Sendable (String?) -> Void)?
    private var lastPicture: CVPixelBuffer?
    private var lastEmitted: TimeInterval = 0
    private let deadline = uptime() + startDeadlineSeconds
    private var stopping = false

    init(name: String, namedPhones: [String]) {
        self.name = name
        self.namedPhones = namedPhones
    }

    func start(
        deviceID: String,
        onFrame: @escaping @Sendable (CVPixelBuffer, UInt64) -> Void,
        onEnd: @escaping @Sendable (_ reason: String?) -> Void
    ) async throws {
        do {
            let lock = try await takeStartLock()
            queue.sync { startLock = lock }
            let device = try await findDevice(deviceID: deviceID, lock: lock)
            try open(device, onFrame: onFrame, onEnd: onEnd)
        } catch {
            await stop()
            throw error
        }
    }

    func stop() async {
        let running: AVCaptureSession? = queue.sync {
            stopping = true
            onFrame = nil
            onEnd = nil
            ticker?.cancel()
            ticker = nil
            lastPicture = nil
            for observer in observers { NotificationCenter.default.removeObserver(observer) }
            observers = []
            return session
        }
        // Off the queue: `stopRunning` waits for the delegate callback in flight, which runs on it.
        running?.stopRunning()
        // After it: until this session has stopped, another capture that starts would run beside it. The
        // session stays set until then, so a second `stop` waits for it too.
        queue.sync {
            startLock?.release()
            session = nil
        }
    }

    // MARK: - The steps

    private func takeStartLock() async throws -> StartLock {
        while uptime() < deadline {
            try refuseIfStopping()
            if let lock = try StartLock.take() { return lock }
            try await Task.sleep(for: .seconds(pollSeconds))
        }
        throw CaptureError("Another USB capture is still starting on this Mac; ask for the stream again in a few seconds")
    }

    /// macOS hides an iPhone's screen from every process that has not asked to see such sources. The
    /// call blocks for up to 5 s while macOS starts its helper.
    private func showScreens(_ show: Bool) throws {
        var address = CMIOObjectPropertyAddress(
            mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
            mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
            mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain)
        )
        var value: UInt32 = show ? 1 : 0
        let status = CMIOObjectSetPropertyData(
            CMIOObjectID(kCMIOObjectSystemObject), &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value
        )
        guard status == noErr else {
            throw CaptureError("macOS refused to list iPhone screens on USB (OSStatus \(status))")
        }
    }

    /// Asks macOS for iPhones' screens when its helper can answer (`AskTurn`), and reads the list until
    /// this iPhone shows.
    ///
    /// why: the helper sometimes connects to the iPhone and never switches it to its screen mode, and
    /// does not try again by itself. So a request that brought nothing is withdrawn after a few
    /// seconds, and made again on the same terms as the first.
    private func findDevice(deviceID: String, lock: StartLock) async throws -> AVCaptureDevice {
        var turn = AskTurn()
        var askedAt: TimeInterval?
        var helper: ScreenHelper?
        var watch = PhoneWatch(wanted: deviceID, named: namedPhones)
        var unsure = false
        while uptime() < deadline {
            try refuseIfStopping()
            helper = ScreenHelper.read()
            if turn.sawStart(helper) { lock.stampHelperStart() }
            unsure = false
            // The screens first: a phone plugged in between the two looks is then counted, not missed.
            var found: AVCaptureDevice?
            var screens = 0
            if askedAt != nil {
                let listed = AVCaptureDevice.DiscoverySession(
                    deviceTypes: [.external], mediaType: .muxed, position: .unspecified
                ).devices
                found = try matchSource(named: name, among: listed, nameOf: \.localizedName)
                screens = listed.count { $0.modelID == phoneScreenModel }
            }
            watch.look(applePhonesOnUSB())
            if let found, watch.wantedIsHere {
                if watch.nameIsSure(screens: screens) { return found }
                unsure = true
            }
            if let asked = askedAt {
                if uptime() - asked >= answerSeconds, !unsure {
                    log("macOS listed no iPhone screen; asking again when it can answer")
                    try showScreens(false)
                    askedAt = nil
                    turn = AskTurn()
                    _ = turn.sawStart(helper)
                }
            } else if turn.mayAsk(helper, lastStart: lock.lastHelperStart, now: Date()) {
                // Only a helper that was not running starts now; one that runs keeps its own time.
                if helper?.state != .running { lock.stampHelperStart() }
                askedAt = uptime()
                try showScreens(true)
            }
            try await Task.sleep(for: .seconds(pollSeconds))
        }
        if unsure {
            throw CaptureError(
                "Simlock could not read the name of another iPhone or iPad on USB, so it cannot be sure that \"\(name)\" names one iPhone only. Unlock it and trust this Mac, or unplug it, then open the stream again."
            )
        }
        guard askedAt != nil, helper?.state != .queued else {
            throw CaptureError("macOS is still ending an earlier USB capture; ask for the stream again in a few seconds")
        }
        throw CaptureError(
            "macOS shows no screen for iPhone \(deviceID) (\"\(name)\") on USB. Check the cable, unlock the iPhone and trust this Mac."
        )
    }

    private func open(
        _ device: AVCaptureDevice,
        onFrame: @escaping @Sendable (CVPixelBuffer, UInt64) -> Void,
        onEnd: @escaping @Sendable (String?) -> Void
    ) throws {
        let session = AVCaptureSession()
        let input: AVCaptureDeviceInput
        do {
            input = try AVCaptureDeviceInput(device: device)
        } catch {
            throw CaptureError("Could not open the iPhone's screen on USB: \(error.localizedDescription)")
        }
        let output = AVCaptureVideoDataOutput()
        output.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        ]
        output.setSampleBufferDelegate(self, queue: queue)
        guard session.canAddInput(input), session.canAddOutput(output) else {
            throw CaptureError("macOS refused the iPhone's screen as a capture source")
        }
        session.addInput(input)
        session.addOutput(output)

        try queue.sync {
            if stopping { throw StoppedBeforeStart() }
            self.session = session
            self.onFrame = onFrame
            self.onEnd = onEnd
            observers = [
                observe(AVCaptureDevice.wasDisconnectedNotification, of: device) { _ in
                    "The iPhone was disconnected"
                },
                observe(AVCaptureSession.runtimeErrorNotification, of: session) { notification in
                    let error = notification.userInfo?[AVCaptureSessionErrorKey] as? NSError
                    return "The USB capture failed: \(error?.localizedDescription ?? "unknown error")"
                },
            ]
            let ticker = DispatchSource.makeTimerSource(queue: queue)
            ticker.schedule(deadline: .now() + repeatSeconds, repeating: repeatSeconds / 4)
            ticker.setEventHandler { [weak self] in self?.tick() }
            ticker.resume()
            self.ticker = ticker
        }
        session.startRunning()
    }

    private func observe(
        _ name: Notification.Name,
        of object: AnyObject,
        reason: @escaping @Sendable (Notification) -> String
    ) -> NSObjectProtocol {
        NotificationCenter.default.addObserver(forName: name, object: object, queue: nil) { [weak self] notification in
            let text = reason(notification)
            self?.queue.async { self?.onEnd?(text) }
        }
    }

    private func tick() {
        guard let lastPicture else {
            if uptime() >= deadline {
                onEnd?("The iPhone sent no picture; wake and unlock it, and ask for the stream again")
            }
            return
        }
        if uptime() - lastEmitted >= repeatSeconds { emit(lastPicture) }
    }

    private func emit(_ picture: CVPixelBuffer) {
        lastEmitted = uptime()
        onFrame?(picture, DispatchTime.now().uptimeNanoseconds)
    }

    private func refuseIfStopping() throws {
        if queue.sync(execute: { stopping }) { throw StoppedBeforeStart() }
    }
}

extension USBScreenSource: AVCaptureVideoDataOutputSampleBufferDelegate {
    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard !stopping, let picture = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        if lastPicture == nil {
            log("first picture \(CVPixelBufferGetWidth(picture))x\(CVPixelBufferGetHeight(picture))")
            startLock?.release()
        }
        lastPicture = picture
        emit(picture)
    }
}
