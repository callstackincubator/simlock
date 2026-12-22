// simlock's own, MIT-licensed; see NOTICE.md. The Camera permission: whose it is, what it says, and
// the one place it is asked for.
import AVFoundation
import Foundation
import SimlockCapture

/// Set for the re-launched program, so it does not re-launch itself again. The driver strips it.
let ownIdentityVariable = "SIMLOCK_USB_CAPTURE_OWN_IDENTITY"

/// Replaces this process with itself as its own responsible process.
///
/// why: macOS charges a permission to the process responsible for the one that asks, which for a
/// program the daemon starts is the terminal app, or `node` under launchd. Those have no Camera
/// permission, and giving it to `node` gives it to every script on the Mac. The "disclaim" attribute
/// makes the program responsible for itself. It is a private libSystem call, so it is looked up at
/// run time: without it the program goes on under its parent's permission. `SETEXEC` replaces the
/// process instead of starting a child, so the driver's stdin, stdout, signals and exit code stay the
/// ones of the process it started.
func becomeOwnIdentity() {
    guard getenv(ownIdentityVariable) == nil else {
        unsetenv(ownIdentityVariable)
        return
    }
    typealias SetDisclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    let anyImage = UnsafeMutableRawPointer(bitPattern: -2)  // RTLD_DEFAULT
    guard let symbol = dlsym(anyImage, "responsibility_spawnattrs_setdisclaim"),
          let executable = Bundle.main.executablePath
    else {
        log("macOS has no disclaim call; the Camera permission is the parent program's")
        return
    }
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETEXEC))
    guard unsafeBitCast(symbol, to: SetDisclaim.self)(&attributes, 1) == 0 else {
        log("macOS refused the disclaim call; the Camera permission is the parent program's")
        return
    }
    setenv(ownIdentityVariable, "1", 1)
    var arguments: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
    // On success this never returns.
    let status = posix_spawn(nil, executable, nil, &attributes, &arguments, environ)
    unsetenv(ownIdentityVariable)
    log("could not re-launch as its own program: \(String(cString: strerror(status)))")
}

enum CameraAccess: String {
    case authorized
    case denied
    case restricted
    case notDetermined = "not-determined"

    static var current: CameraAccess {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: .authorized
        case .restricted: .restricted
        case .notDetermined: .notDetermined
        default: .denied
        }
    }

    /// Shows macOS's dialog when the permission was never decided, and waits for the person's answer.
    /// Only `--camera-ask` calls it: a stream is opened by a viewer who may be far from this Mac.
    static func ask() async -> CameraAccess {
        if current == .notDetermined { _ = await AVCaptureDevice.requestAccess(for: .video) }
        return current
    }
}
