// simlock-usb-capture — streams one iPhone's screen on stdout, over its USB cable, through CoreMediaIO.
//
// Usage:
//   simlock-usb-capture <UDID> --device-name NAME [--codec avcc] [--fps N] [--bitrate BPS]
//                       [--max-dimension PX] [--duration SEC]
//   simlock-usb-capture --camera-status    prints authorized, denied, restricted or not-determined
//   simlock-usb-capture --camera-ask       asks for the Camera permission, then prints the same
//
// The wire, the lifecycle and the encoder are SimlockCapture's, as for the other two programs. It needs
// no Xcode and no particular iOS, which is what it is for; it needs the Camera permission, which is
// this program's own (`becomeOwnIdentity`). Exit codes: 0, 1 and 64 as the others, and 70 without
// the Camera permission.
import Foundation
import SimlockCapture

becomeOwnIdentity()

var arguments = Array(CommandLine.arguments.dropFirst())
switch arguments {
case ["--camera-status"]:
    print(CameraAccess.current.rawValue)
    exit(0)
case ["--camera-ask"]:
    print(await CameraAccess.ask().rawValue)
    exit(0)
default:
    break
}

// Claims the bitstream before anything can print: AVFoundation logs too.
Wire.claimStdout()

/// `--device-name` is this program's alone, so it is taken out before the shared parser reads the rest.
func takeDeviceName() -> String? {
    guard let flag = arguments.firstIndex(of: "--device-name"), flag + 1 < arguments.count else { return nil }
    let name = arguments[flag + 1]
    arguments.removeSubrange(flag...(flag + 1))
    return name.isEmpty ? nil : name
}

guard let deviceName = takeDeviceName(), let options = parseOptions(arguments) else {
    log("usage: simlock-usb-capture <UDID> --device-name NAME [--codec avcc|mjpeg] [--fps N] [--bitrate BPS] [--max-dimension PX] [--duration SEC]")
    exit(64)
}

guard CameraAccess.current == .authorized else {
    fail(70, "Streaming an iPhone over USB needs the Camera permission on this Mac. Run `simlock device allow-camera` at the Mac.")
}

await runCapture(options: options, source: USBScreenSource(name: deviceName))
