// simlock's own, MIT-licensed; see NOTICE.md.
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
            "\(matches.count) iPhones on USB are named \"\(name)\", and macOS tells them apart by name only. Rename one in Settings > General > About, or unplug it."
        )
    }
    return matches.first
}
