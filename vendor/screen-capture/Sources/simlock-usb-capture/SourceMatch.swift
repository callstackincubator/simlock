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

/// Which iPhones, iPads and iPods were on USB while one of them was looked for, and whether its name says
/// which screen is its own.
///
/// why: macOS lists the screens one by one, so the first with that name may be another iPhone's while
/// the wanted one has not shown yet. The driver read the names of the `named` phones and found no
/// second one, so only another phone can be a namesake. It may be plugged in after the driver looked,
/// and take the place of a phone it did name, so phones are told apart by UDID and never counted
/// against the driver's; and one that was here stays counted, because its screen can outlast it.
struct PhoneWatch {
    private let wanted: String
    private let named: Set<String>
    private var here: Set<String> = []
    private var seen: Set<String> = []

    init(wanted: String, named: [String]) {
        self.wanted = usbSerial(ofUDID: wanted)
        self.named = Set(named.map(usbSerial(ofUDID:)))
    }

    mutating func look(_ onUSB: Set<String>) {
        here = onUSB
        seen.formUnion(onUSB)
    }

    var wantedIsHere: Bool { here.contains(wanted) }

    /// `screens` is how many iPhones, iPads and iPods show. With a phone nobody named, every phone has to.
    func nameIsSure(screens: Int) -> Bool {
        wantedIsHere && (seen.isSubset(of: named) || screens >= seen.count)
    }
}

/// An iPhone's USB serial number is its UDID, without the dash newer ones are written with.
func usbSerial(ofUDID udid: String) -> String {
    udid.replacingOccurrences(of: "-", with: "").lowercased()
}

/// The USB serial numbers of the iPhones, iPads and iPods plugged in, whether or not their screens show.
func applePhonesOnUSB() -> Set<String> {
    var iterator: io_iterator_t = 0
    let matching = IOServiceMatching("IOUSBHostDevice")
    guard IOServiceGetMatchingServices(kIOMainPortDefault, matching, &iterator) == KERN_SUCCESS else { return [] }
    defer { IOObjectRelease(iterator) }
    var phones: Set<String> = []
    while case let device = IOIteratorNext(iterator), device != 0 {
        defer { IOObjectRelease(device) }
        let read = { (key: String) in
            IORegistryEntryCreateCFProperty(device, key as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? String
        }
        guard ["iPhone", "iPad", "iPod"].contains(read("USB Product Name")) else { continue }
        var id: UInt64 = 0
        IORegistryEntryGetRegistryEntryID(device, &id)
        // A phone without a serial number still counts, as one nobody named.
        phones.insert(read("USB Serial Number").map(usbSerial(ofUDID:)) ?? "unread \(id)")
    }
    return phones
}
