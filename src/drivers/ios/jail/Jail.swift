// why: this library is loaded into `launchd_sim` (DYLD_INSERT_LIBRARIES on `simctl boot`) and, with
// the environment `launchd_sim` passes on, into every process of that simulator.
import Darwin
import MachO
import ObjectiveC

// why: the library is loaded with two keys only, `SIMLOCK_JAIL_DIR` (the worker's folder of
// simulator jails) and the `SIMULATOR_UDID` CoreSimulator sets itself; the simulator's profile and
// token are the files of its own folder there, so one environment serves every simulator and a
// boot that drops a key (a `bootstatus -b`) cannot hand one simulator another's profile.
func jailFolder() -> String? {
  guard let directory = getenv("SIMLOCK_JAIL_DIR"), let udid = getenv("SIMULATOR_UDID") else {
    return nil
  }
  return String(cString: directory) + "/" + String(cString: udid)
}

func readFile(_ path: String, limit: Int) -> [UInt8]? {
  let file = open(path, O_RDONLY)
  guard file >= 0 else { return nil }
  defer { close(file) }
  var bytes = [UInt8](repeating: 0, count: limit)
  let count = read(file, &bytes, limit)
  guard count > 0 else { return nil }
  return Array(bytes[0..<count])
}

// why: a stock simulator has no sandbox, so there every advisory check answers "allowed" and "is
// this process sandboxed?" answers no. iOS daemons ask before they talk to each other (SpringBoard
// stops when a lookup check says no) and `log` refuses to run sandboxed, so they get the stock
// answer. Only honest processes are helped: the kernel and the host's launchd still refuse.
@_cdecl("simlock_jail_allowed") func jailAllowed() -> Int32 { 0 }

// why: the token file is closed to a sandboxed process (the profile opens `grants` and `ack`
// only), so `enterJail` reads it into this before the sandbox is applied and `jailMkdtemp`, which
// runs after, uses the copy.
var jailToken: [UInt8]?

// why: `launchd_sim` makes its socket folders in /private/var/tmp, which every simulator of the
// worker shares. A per-simulator token in the name lets a profile allow this simulator's folders
// and no other's. The name keeps its length, because the caller owns the buffer.
@_cdecl("simlock_jail_mkdtemp")
func jailMkdtemp(_ template: UnsafeMutablePointer<CChar>?) -> UnsafeMutablePointer<CChar>? {
  let prefix = "/private/var/tmp/com.apple.launchd."
  let length = prefix.utf8.count
  if let template, let token = jailToken,
    token.count == 6, strncmp(template, prefix, length) == 0,
    strcmp(template + length, "XXXXXXXXXX") == 0
  {
    memcpy(template + length, token, 6)
  }
  return mkdtemp(template)
}

// why: the installer helper stages every install in /private/var/tmp/com.apple.appinstall.temp,
// which every simulator of the worker shares, so a profile that allowed it would open one lease's
// installs to another (ADR 0103 §7). The helper builds that folder from one constant string of its
// own, `+[NSURL fileURLWithPath:@"/private/var/tmp" isDirectory:relativeToURL:]`, and hands what it
// makes there to installd and CoreSimulatorBridge as a path, so that one call is given this
// simulator's `staging` folder instead and every process then uses the path it is handed. The
// constant is matched by its address, so every other call passes through as it came. The constant
// lives in read-only memory, which is why the call is redirected rather than the string.
let stagingHelper = "com.apple.MobileInstallationHelperService"
let sharedStagingParent = "/private/var/tmp"

typealias FileURL = @convention(c) (
  UnsafeRawPointer?, Selector, UnsafeRawPointer?, Bool, UnsafeRawPointer?
) -> UnsafeRawPointer?
typealias MakeCFString = @convention(c) (
  UnsafeRawPointer?, UnsafePointer<CChar>, UInt32
) -> UnsafeRawPointer?

var sharedStagingConstant: UnsafeRawPointer?
var ownStagingPath: UnsafeMutablePointer<CChar>?
var makeString: MakeCFString?
var ownStagingParent: UnsafeRawPointer?
var originalFileURL: FileURL?

// why: the string is made at the first call, not when the library starts: the library's start runs
// before the helper's frameworks start, and CoreFoundation used then recurses in malloc until the
// stack runs out. A second string made by a racing thread is only leaked.
let jailFileURL: FileURL = { receiver, selector, path, directory, base in
  guard path != nil, path == sharedStagingConstant, let ownStagingPath, let makeString else {
    return originalFileURL!(receiver, selector, path, directory, base)
  }
  if ownStagingParent == nil { ownStagingParent = makeString(nil, ownStagingPath, 0x0800_0100) }
  return originalFileURL!(receiver, selector, ownStagingParent ?? path, directory, base)
}

// why: a constant string is four words (class, flags, bytes, length); the one wanted is the main
// executable's own, which under the simulator's dyld is not image 0.
func findSharedStagingConstant() -> UnsafeRawPointer? {
  for index in 0..<_dyld_image_count() {
    guard let header = _dyld_get_image_header(index), header.pointee.filetype == MH_EXECUTE else {
      continue
    }
    var size: UInt = 0
    let section = header.withMemoryRebound(to: mach_header_64.self, capacity: 1) {
      getsectiondata($0, "__DATA_CONST", "__cfstring", &size)
    }
    guard let section else { return nil }
    let length = sharedStagingParent.utf8.count
    for offset in stride(from: 0, to: Int(size) - 31, by: 32) {
      let entry = UnsafeRawPointer(section + offset)
      if entry.load(fromByteOffset: 24, as: Int.self) == length,
        let bytes = entry.load(fromByteOffset: 16, as: UnsafePointer<CChar>?.self),
        strncmp(bytes, sharedStagingParent, length) == 0
      {
        return entry
      }
    }
    return nil
  }
  return nil
}

// why: CoreFoundation is looked up in the helper, which has it loaded, so the library does not
// load it into `launchd_sim` and every other process. A helper without the constant (another iOS)
// keeps the shared folder, which the profile refuses.
func redirectStaging() {
  guard strcmp(getprogname(), stagingHelper) == 0, let folder = jailFolder(),
    let constant = findSharedStagingConstant(),
    let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CFStringCreateWithCString"),
    let url = objc_lookUpClass("NSURL"),
    let method = class_getClassMethod(url, sel_registerName("fileURLWithPath:isDirectory:relativeToURL:"))
  else { return }
  let staging = folder + "/staging"
  sharedStagingConstant = constant
  ownStagingPath = realpath(staging, nil) ?? strdup(staging)
  makeString = unsafeBitCast(symbol, to: MakeCFString.self)
  originalFileURL = unsafeBitCast(
    method_setImplementation(method, unsafeBitCast(jailFileURL, to: IMP.self)), to: FileURL.self)
}

// why: the worker appends `<n> grant <class> <token>` and `<n> release <class>` lines to the
// simulator's `grants` file and reads `ack` to learn how far this library got. Only the root
// `launchd_sim` can use a token (it is bound to that process), so only it runs this. Every line is
// consumed whatever its result, so a line that fails (a token bound to an older `launchd_sim`)
// stops nothing after it; a boot simlock did not make keeps the file, so its old lines are
// consumed again here.
func applyGrants(_ text: String, applied: inout Int, handles: inout [String: Int64]) -> Bool {
  var progressed = false
  for line in text.split(separator: "\n") {
    let parts = line.split(separator: " ", maxSplits: 3)
    guard parts.count >= 3, let number = Int(parts[0]), number > applied else { continue }
    let name = String(parts[2])
    if let old = handles.removeValue(forKey: name) { _ = sandbox_extension_release(old) }
    if parts[1] == "grant", parts.count == 4 {
      let handle = sandbox_extension_consume(String(parts[3]))
      if handle > 0 { handles[name] = handle }
    }
    applied = number
    progressed = true
  }
  return progressed
}

// why: a link planted at `ack` is not followed, so this library never writes where the link points.
func acknowledge(_ folder: String, _ number: Int) {
  let file = open(folder + "/ack", O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o644)
  guard file >= 0 else { return }
  let bytes = Array("\(number)\n".utf8)
  _ = write(file, bytes, bytes.count)
  close(file)
}

var grantsFolder = ""

func watchGrants() {
  var applied = 0
  var handles: [String: Int64] = [:]
  while true {
    if let bytes = readFile(grantsFolder + "/grants", limit: 1 << 20),
      applyGrants(String(decoding: bytes, as: UTF8.self), applied: &applied, handles: &handles)
    {
      acknowledge(grantsFolder, applied)
    }
    usleep(100_000)
  }
}

func startGrantsWatcher(_ folder: String) {
  grantsFolder = folder
  var thread: pthread_t?
  let created = pthread_create(&thread, nil, { _ in
    watchGrants()
    return nil
  }, nil)
  if created == 0, let thread { pthread_detach(thread) }
}

typealias Check = @convention(c) () -> Int32
typealias SelfCheck = @convention(c) (pid_t, UnsafePointer<CChar>?, Int32) -> Int32
typealias MakeTemp = @convention(c) (UnsafeMutablePointer<CChar>?) -> UnsafeMutablePointer<CChar>?

// why: dyld reads this section as (replacement, original) pairs and redirects every other image's
// calls; calls made from this library still reach the original.
@used @section("__DATA,__interpose")
let interposeCheck: (Check, SelfCheck) = (jailAllowed, sandbox_check)
@used @section("__DATA,__interpose")
let interposeCheckByToken: (Check, Check) = (jailAllowed, sandbox_check_by_audit_token)
@used @section("__DATA,__interpose")
let interposeCheckById: (Check, Check) = (jailAllowed, sandbox_check_by_uniqueid)
@used @section("__DATA,__interpose")
let interposeMakeTemp: (MakeTemp, MakeTemp) = (jailMkdtemp, mkdtemp)

// why: dyld runs this before the process's own code. `launchd_sim` is not sandboxed yet, so it
// applies the compiled profile there; the kernel gives the same sandbox to every child, which is
// why a process that is already sandboxed does nothing. A simulator that cannot be jailed must not
// run, so every failure ends the process.
@used @section("__DATA,__mod_init_func")
let enterJail: @convention(c) () -> Void = {
  guard getenv("SIMLOCK_JAIL_DIR") != nil else { return }
  redirectStaging()
  if sandbox_check(getpid(), nil, 0) == 1 { return }
  guard let folder = jailFolder() else { _exit(78) }
  jailToken = readFile(folder + "/token", limit: 6)
  guard let bytes = readFile(folder + "/profile", limit: 1 << 20) else { _exit(78) }
  let count = bytes.count
  let applied = bytes.withUnsafeBufferPointer { buffer in
    var profile = simlock_jail_profile(
      data: buffer.baseAddress, size: count, container: nil, container_len: 0)
    return __sandbox_ms("Sandbox", 0, &profile)
  }
  guard applied == 0 else { _exit(78) }
  _sandbox_enter_notify_libxpc()
  startGrantsWatcher(folder)
}
