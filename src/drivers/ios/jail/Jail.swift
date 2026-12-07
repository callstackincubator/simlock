// why: this library is loaded into `launchd_sim` (DYLD_INSERT_LIBRARIES on `simctl boot`) and, with
// the environment `launchd_sim` passes on, into every process of that simulator.
import Darwin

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
