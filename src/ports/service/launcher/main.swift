// why: `simlock-daemon`, the program a macOS service runs (ADR 0138). It starts the installed Node
// as its child and ends with it. It never restarts Node, launchd does, and it knows nothing of
// devices or leases.
//
// What it reads and what it promises, for the code that installs it and for the daemon:
//
// - It takes no arguments. `service.json` is in the folder that holds Simlock.app, every key is
//   required, and an unknown one is ignored:
//     node         absolute path of the Node to run
//     main         absolute path of the script Node runs
//     args         the script's arguments, [] for none
//     environment  variables set on top of the launcher's own
//     stopLimitMs  how long a stop may take, above 0
// - It keeps `service-node.pid` beside that file, mode 0600: its Node's pid and start time. Holding
//   a lock on it is what makes a second launcher of the same folder end at once. Nobody removes or
//   replaces it while a launcher runs: the lock is on the file, so a new file allows a second Node.
// - Node gets stdin, stdout, stderr and one more descriptor, whose number is in
//   SIMLOCK_LAUNCHER_FD: the read end of a pipe the launcher never writes to. End of file means the
//   launcher is gone, and the daemon stops as on SIGTERM. The daemon takes the variable out of its
//   environment, because a process it starts has no such descriptor. It reads through `net.Socket`:
//   a pending `fs.read` keeps `process.exit` from ending the process.
// - The first SIGTERM is passed on, and later ones are not, so asking twice does not end a Node that
//   is stopping. A Node still there `stopLimitMs` later is killed, so launchd's own
//   ExitTimeOut has to be longer, or launchd kills the launcher first and leaves a hung Node.
// - Exit code: Node's own; 128 and the signal's number when a signal ended Node; 0 for a SIGTERM
//   before Node was started; 1 when it could not start Node, with the reason on stderr.
import Darwin
import Foundation

struct ServiceFile: Decodable {
  let node: String
  let main: String
  let args: [String]
  let environment: [String: String]
  let stopLimitMs: UInt32
}

struct StartedNode: Equatable {
  let pid: pid_t
  let startTime: String
}

// why: a failed write is ignored, because under launchd stderr is `daemon.log` and a full disk must not
// keep the launcher from ending a hung Node. `FileHandle.write` ends the process on such a failure.
func say(_ message: String) {
  let bytes = Array("simlock-daemon: \(message)\n".utf8)
  _ = write(STDERR_FILENO, bytes, bytes.count)
}

func fail(_ message: String) -> Never {
  say(message)
  exit(1)
}

// why: without a readable service file the launcher cannot tell a gateway from a worker, and the
// worker's command would leave a gateway broken, so it names both.
func failInstall(_ message: String) -> Never {
  fail(
    "\(message). Run `simlock daemon install` (`simlock --gateway daemon install` for a gateway) to set the service up again."
  )
}

func errorText(_ code: Int32 = errno) -> String {
  String(cString: strerror(code))
}

func readServiceFile(_ url: URL) -> ServiceFile {
  let data: Data
  do {
    data = try Data(contentsOf: url)
  } catch {
    failInstall("cannot read \(url.path): \(error.localizedDescription)")
  }
  guard let service = try? JSONDecoder().decode(ServiceFile.self, from: data),
    service.node.hasPrefix("/"), service.main.hasPrefix("/"), service.stopLimitMs > 0
  else {
    failInstall("\(url.path) is not a valid service file")
  }
  return service
}

// why: the start time tells a Node from a later process that was given its pid.
func process(_ pid: pid_t) -> StartedNode? {
  var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
  var info = kinfo_proc()
  var size = MemoryLayout<kinfo_proc>.stride
  guard sysctl(&name, UInt32(name.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
  let start = info.kp_proc.p_un.__p_starttime
  return StartedNode(pid: pid, startTime: "\(start.tv_sec).\(start.tv_usec)")
}

func isRunning(_ node: StartedNode) -> Bool {
  process(node.pid) == node
}

func openRecord(_ path: String) -> Int32 {
  let record = open(path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
  guard record >= 0 else { fail("cannot open \(path): \(errorText())") }
  if flock(record, LOCK_EX | LOCK_NB) == 0 { return record }
  if errno == EWOULDBLOCK { fail("another simlock-daemon already runs this service") }
  fail("cannot lock \(path): \(errorText())")
}

func readRecord(_ record: Int32) -> StartedNode? {
  var bytes = [UInt8](repeating: 0, count: 128)
  let count = pread(record, &bytes, bytes.count, 0)
  // why: one line is read, because a launcher killed between the two steps of `writeRecord` leaves the end of a longer record behind it.
  let line = String(decoding: bytes.prefix(max(count, 0)), as: UTF8.self).split(separator: "\n").first
  let fields = line?.split(separator: " ") ?? []
  guard fields.count == 2, let pid = pid_t(fields[0]), pid > 1 else { return nil }
  return StartedNode(pid: pid, startTime: String(fields[1]))
}

func writeRecord(_ record: Int32, _ node: StartedNode) {
  let bytes = Array("\(node.pid) \(node.startTime)\n".utf8)
  if pwrite(record, bytes, bytes.count, 0) != bytes.count || ftruncate(record, off_t(bytes.count)) != 0 {
    say("cannot record Node's pid, so a later start cannot end it if it hangs: \(errorText())")
  }
}

func waitUntilGone(_ node: StartedNode, ms: UInt32) -> Bool {
  let deadline = DispatchTime.now() + .milliseconds(Int(ms))
  while isRunning(node) {
    if DispatchTime.now() >= deadline { return false }
    usleep(20_000)
  }
  return true
}

// why: the Node of a launcher that was killed saw its pipe close and is stopping, so it gets the time a stop may take. Two Nodes never run at once, so one that outlives even SIGKILL fails this start.
func endPreviousNode(_ previous: StartedNode, stopLimitMs: UInt32) {
  guard isRunning(previous) else { return }
  say("waiting for the previous Node (pid \(previous.pid)) to stop")
  if waitUntilGone(previous, ms: stopLimitMs) { return }
  kill(previous.pid, SIGKILL)
  say("the previous Node (pid \(previous.pid)) did not stop; killing it")
  if !waitUntilGone(previous, ms: 10_000) {
    fail("the previous Node (pid \(previous.pid)) is still running")
  }
}

func isPending(_ signalNumber: Int32) -> Bool {
  var pending = sigset_t()
  sigpending(&pending)
  return sigismember(&pending, signalNumber) == 1
}

func startNode(_ service: ServiceFile) -> pid_t {
  // why: the write end stays open here and nowhere else until this process ends, however it ends.
  var pipeEnds: [Int32] = [0, 0]
  guard pipe(&pipeEnds) == 0 else { fail("cannot make a pipe: \(errorText())") }
  for (name, value) in service.environment { setenv(name, value, 1) }
  setenv("SIMLOCK_LAUNCHER_FD", String(pipeEnds[0]), 1)

  var files: posix_spawn_file_actions_t?
  posix_spawn_file_actions_init(&files)
  for descriptor in [0, 1, 2, pipeEnds[0]] {
    posix_spawn_file_actions_addinherit_np(&files, descriptor)
  }
  var attributes: posix_spawnattr_t?
  posix_spawnattr_init(&attributes)
  var noSignals = sigset_t()
  sigemptyset(&noSignals)
  posix_spawnattr_setsigmask(&attributes, &noSignals)
  var defaults = sigset_t()
  sigemptyset(&defaults)
  sigaddset(&defaults, SIGPIPE)
  posix_spawnattr_setsigdefault(&attributes, &defaults)
  // why: CLOEXEC_DEFAULT keeps every other descriptor from Node, those launchd or a shell left open here included.
  posix_spawnattr_setflags(
    &attributes,
    Int16(POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_CLOEXEC_DEFAULT))

  var arguments = ([service.node, service.main] + service.args).map { strdup($0) } + [nil]
  var pid: pid_t = 0
  let refused = posix_spawn(&pid, service.node, &files, &attributes, &arguments, environ)
  guard refused == 0 else {
    failInstall("cannot start Node at \(service.node): \(errorText(refused))")
  }
  close(pipeEnds[0])
  return pid
}

func exitCode(_ status: Int32) -> Int32 {
  let signalNumber = status & 0x7f
  return signalNumber == 0 ? (status >> 8) & 0xff : 128 + signalNumber
}

// why: blocked before anything else, so a SIGTERM that comes before Node runs waits instead of ending this process. macOS drops a blocked signal whose action is to ignore it, SIGCHLD's default and what a parent may have left for the others, so each gets a handler that never runs.
var handled = sigset_t()
sigemptyset(&handled)
let waitedFor = [SIGTERM, SIGCHLD, SIGALRM]
for signalNumber in waitedFor { sigaddset(&handled, signalNumber) }
sigprocmask(SIG_BLOCK, &handled, nil)
for signalNumber in waitedFor { signal(signalNumber) { _ in } }
// why: a log pipe nobody reads must fail the write, not end this process.
signal(SIGPIPE, SIG_IGN)

// why: with one of these closed, the pipe or the record would take its number and Node would write its log there.
while true {
  let descriptor = open("/dev/null", O_RDWR | O_CLOEXEC)
  if descriptor > 2 || descriptor < 0 {
    close(descriptor)
    break
  }
}

guard CommandLine.arguments.count == 1 else {
  fail("takes no arguments; it reads service.json beside Simlock.app")
}
let folder = Bundle.main.bundleURL.deletingLastPathComponent()
let service = readServiceFile(folder.appendingPathComponent("service.json"))
let record = openRecord(folder.appendingPathComponent("service-node.pid").path)
if let previous = readRecord(record) { endPreviousNode(previous, stopLimitMs: service.stopLimitMs) }
if isPending(SIGTERM) { exit(0) }
guard access(service.main, R_OK) == 0 else {
  failInstall("cannot read \(service.main): \(errorText())")
}

// why: a launcher killed between these two lines leaves a Node nobody recorded; its pipe is closed, so it stops by itself.
let node = startNode(service)
if let started = process(node) { writeRecord(record, started) }

var stopping = false
while true {
  var received: Int32 = 0
  sigwait(&handled, &received)
  switch received {
  case SIGTERM:
    if stopping { continue }
    stopping = true
    kill(node, SIGTERM)
    let limit = timeval(
      tv_sec: Int(service.stopLimitMs / 1000), tv_usec: Int32(service.stopLimitMs % 1000) * 1000)
    var timer = itimerval(it_interval: timeval(), it_value: limit)
    setitimer(ITIMER_REAL, &timer, nil)
  case SIGALRM:
    kill(node, SIGKILL)
    say("Node (pid \(node)) did not stop; killing it")
  default:
    var status: Int32 = 0
    if waitpid(node, &status, WNOHANG) == node { exit(exitCode(status)) }
  }
}
