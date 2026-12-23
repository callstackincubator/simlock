// simlock's own, MIT-licensed; see NOTICE.md. The lock file and the rules for opening it are
// agent-device's, so the two tools take turns.
import Foundation
import SimlockCapture

/// The host-wide lock a USB capture holds from looking for its iPhone until its first picture.
///
/// why: two programs that open capture sources at the same moment can each receive the other iPhone's
/// pictures, whichever tool started them. agent-device takes this same file, so its recordings and
/// these streams never start together.
final class StartLock: @unchecked Sendable {
    static let sharedPath = "/private/tmp/agent-device-ios-usb-capture-start.lock"

    private let mutex = NSLock()
    private var descriptor: Int32

    private init(descriptor: Int32) {
        self.descriptor = descriptor
    }

    deinit { release() }

    /// Opens the lock file and tries once: nil while another capture holds it.
    static func take(at path: String = sharedPath) throws -> StartLock? {
        let opened = try openFile(at: path)
        guard flock(opened, LOCK_EX | LOCK_NB) == 0 else {
            close(opened)
            return nil
        }
        return StartLock(descriptor: opened)
    }

    /// When macOS's helper last started, as far as a capture on this Mac saw, kept as the lock file's
    /// modification time: every capture opens this file, and it outlives the daemon and the program.
    var lastHelperStart: Date {
        var status = stat()
        guard fstat(descriptor, &status) == 0 else { return .distantPast }
        let time = status.st_mtimespec
        return Date(timeIntervalSince1970: TimeInterval(time.tv_sec) + TimeInterval(time.tv_nsec) / 1e9)
    }

    /// Best effort: another user's file cannot be stamped, and the next capture then may ask too early.
    func stampHelperStart() {
        futimes(descriptor, nil)
    }

    func release() {
        mutex.lock()
        defer { mutex.unlock() }
        guard descriptor >= 0 else { return }
        close(descriptor)
        descriptor = -1
    }

    /// Read-only is enough for `flock`, and is all another user's file allows. The file is in a folder
    /// anyone can write to, so a link or a second name for someone's file is refused.
    private static func openFile(at path: String) throws -> Int32 {
        let flags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK
        var opened = open(path, flags | O_CREAT | O_EXCL, 0o644)
        if opened >= 0 {
            // why: the umask may have taken away the other users' read, and they share this lock.
            fchmod(opened, 0o644)
            // A new file is not a start: `lastHelperStart` reads this time.
            var never = [timeval(), timeval()]
            futimes(opened, &never)
        } else if errno == EEXIST {
            opened = open(path, flags)
        }
        guard opened >= 0 else {
            throw CaptureError("Could not open the USB capture lock \(path): \(String(cString: strerror(errno)))")
        }
        var status = stat()
        guard fstat(opened, &status) == 0, status.st_mode & S_IFMT == S_IFREG, status.st_nlink == 1 else {
            close(opened)
            throw CaptureError("The USB capture lock \(path) is not a plain file; remove it and try again")
        }
        return opened
    }
}
