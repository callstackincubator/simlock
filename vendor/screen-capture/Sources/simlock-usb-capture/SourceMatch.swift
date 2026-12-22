// simlock's own, MIT-licensed; see NOTICE.md.
import Foundation
import IOKit
import SimlockCapture

/// Finds an iPhone among the capture sources macOS lists.
///
/// why: a source carries the iPhone's name and an id of its own, never the UDID, so the name is all
/// there is to match. Two iPhones with one name are refused, because a guess could show a viewer the
/// screen of a phone they did not lease.
func matchSource<Source>(
    named name: String,
    among sources: [Source],
    nameOf: (Source) -> String
) throws -> Source? {
    let matches = sources.filter { nameOf($0) == name }
    guard matches.count < 2 else {
        throw CaptureError(
            "\(matches.count) connected iPhones are named \"\(name)\". macOS identifies an iPhone's USB screen by its name only, so Simlock cannot tell whose screen it would show. Rename one in Settings > General > About > Name, or unplug it, then open the stream again."
        )
    }
    return matches.first
}

/// Whether the one screen with the wanted name is the wanted iPhone's.
///
/// why: macOS lists the screens one by one, so the first with that name may be another iPhone's while
/// the wanted one has not shown yet. The driver has read the names of `named` phones and found no
/// second one, so only a phone on USB beyond those can be a namesake, and then every phone has to show
/// before the name is trusted.
func nameIsSure(listed: Int, onUSB: Int, named: Int) -> Bool {
    onUSB <= named || listed >= onUSB
}

/// How many iPhones and iPads are on USB, whether or not macOS shows their screens yet.
///
/// why: see `nameIsSure`.
func applePhonesOnUSB() -> Int {
    var iterator: io_iterator_t = 0
    let matching = IOServiceMatching("IOUSBHostDevice")
    guard IOServiceGetMatchingServices(kIOMainPortDefault, matching, &iterator) == KERN_SUCCESS else { return 0 }
    defer { IOObjectRelease(iterator) }
    var count = 0
    while case let device = IOIteratorNext(iterator), device != 0 {
        defer { IOObjectRelease(device) }
        let name = IORegistryEntryCreateCFProperty(device, "USB Product Name" as CFString, kCFAllocatorDefault, 0)
        if ["iPhone", "iPad"].contains(name?.takeRetainedValue() as? String) { count += 1 }
    }
    return count
}
