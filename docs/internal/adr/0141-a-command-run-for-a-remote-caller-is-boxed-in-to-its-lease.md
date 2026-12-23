# 0141. A command run for a remote caller is boxed in to its lease

- **Status:** Proposed
- **Date:** 2026-12-23
- **Issue:** none yet; written for the maintainer's decision. Messages,
  limits and test cases belong to the feature that follows.
- **Narrows:** [ADR 0005](0005-gateway-and-worker-modes.md) §19a (how the
  worker runs a command) and §19e (no cap per lease);
  [ADR 0023](0023-agent-device-is-served-by-an-optional-edge-module.md) §3
  (the daemon's environment) and §4 (what the front refuses);
  [ADR 0047](0047-device-exec-fills-in-the-leases-device.md) §1 (the
  no-device subcommands) and §2 ("an accident boundary");
  [ADR 0067](0067-a-lease-has-a-file-folder-on-its-worker-that-http-callers-fill-and-read.md)
  §4 (a limit on the number of files) and §5 (a command may name other paths);
  [ADR 0103](0103-a-worker-may-sandbox-each-ios-simulator-it-leases.md) §5
  (the `simctl` allow-list is for sandboxed workers only);
  [ADR 0132](0132-a-renamed-setting-is-carried-over-by-a-registered-migration-and-the-daemon-rewrites-config-json.md)
  §1 and §2 (a migration only renames or removes);
  [ADR 0139](0139-a-command-run-through-device-exec-ends-with-its-lease.md) §1
  and its line on a daemon that crashes.
- **Leaves as they are:** ADR 0030 (a module owns its config), 0058 (stdin),
  0098 (a handover credential runs no command), 0100 (Simlock's own copies),
  0102 (one private adb server) and 0138 (the service launcher).

## Context

**Goal: a command an agent runs reads and writes its lease's folder and its
device, not the daemon's own files or another lease's.**

`device.exec` runs `adb`, `simctl` or `devicectl` on the worker as the
daemon's user, as the docs say. ADR 0103 boxes in the simulator, not the
command.

Measured on macOS 26.6.1, Xcode 27.2 and platform-tools 37.0.0, with decoy
files, a private adb server and no device:

| Under a `sandbox-exec` profile | Result |
| --- | --- |
| `adb devices`, only the server's port open, the home closed | works; the client needs no adb key |
| Another loopback port, the internet, a socket in the data folder | refused |
| A decoy in the data folder or another lease's folder, also by a link or from a child process | refused |
| `simctl list runtimes`, home and data folder closed, the rest readable | the full list |
| The same with everything closed but a list of paths | 4 of 11 lines missing, exit 0 |
| `simctl list runtimes`, no CoreSimulator service | an empty list, exit 0 |
| A second `sandbox-exec` inside the first | refused |
| Added start time (median of 40) | 6 to 10 ms |

Two facts limit any box. A process of a simulator descends from launchd, not
from the `simctl` that asked for it, so it inherits nothing from that
`simctl`. And the adb server, CoreSimulator and CoreDevice do work for a
command in processes of their own.

## Decision

```mermaid
flowchart LR
  R[remote caller] --> D[daemon]
  D --> P[argument rules] --> B
  subgraph B [box, one per command]
    T[adb, simctl or devicectl]
  end
  T --> F[lease folder and temp]
  T --> S[adb server, CoreSimulator or CoreDevice] --> V[leased device]
  T -.->|refused| X[data folder, home, other leases, other ports]
```

1. **Each command of a remote caller runs in a box of its own.** Remote means
   HTTP, a session or a gateway. The box:
   - closes the user's home, the data folder and its sockets to reads and
     writes, except the lease's folder, a temp folder of the lease, and the
     tool;
   - allows no other write, and no connection but to the adb server the
     leased device is on (no connection at all for the Apple tools);
   - leaves the rest of the system readable, because `simctl` hides what it
     cannot read instead of failing.
2. **A caller on the local socket is not boxed.** It is the same OS user on
   the same machine and can read those files without Simlock. So
   `simlock adb`, `simlock simctl` and MCP on one's own Mac keep taking any
   path.
3. **Argument rules cover what the box cannot.** A service that acts for the
   command is outside the box. So for a boxed command:
   - `simctl` takes the allow-list of ADR 0103 §5 on every worker, plus a
     screenshot or recording into the lease's folder;
   - `adb` gets an allow-list of subcommands too. Those that act on no device
     go, except `version` and `help`; `forward` and `reverse` take TCP ports;
   - `devicectl` keeps its allow-list;
   - a path is resolved first and must be in the lease's folder.
4. **`simctl spawn` is refused unless the simulator is sandboxed.** Its
   program would run outside the box. `install` and `launch` stay, since a
   lease is of no use without them; the gap that leaves is stated below.
5. **No box, no command.** At start the daemon proves the box with a decoy it
   must not be able to read. If that fails, or the platform has no box, a
   remote command is refused with an error that names `exec.isolation`. It
   never runs unboxed in silence.
6. **`exec.isolation` is `"on"` or `"off"`, `"on"` by default.** `"off"` is
   today's behaviour. `doctor` warns about `"off"` on a joined worker.
7. **An upgrade pins the old default.** This is a new kind of migration
   beside those of ADR 0132, the *pinned default*: a key and the value it had
   before. On a home where a daemon ran before, with the key unset, Simlock
   writes the old value into `config.json`, with the backup and the timing of
   ADR 0132 §4 to §6. `state.db` records each pin as handled, so it is written
   once, and a key the operator later removes takes the new default. A new
   home records all pins as handled and writes none. An older version warns
   about the key and ignores it.
8. **A lease's leftover processes end with it, whether or not the command
   that started them is still running.**
   - The box carries a mark that names the instance and the lease, and every
     descendant keeps it. At the lease end, and at a daemon's start for leases
     that are gone, Simlock ends each process with the mark. Measured: the
     mark is still read on a process that left its group and its parent.
   - Unboxed, Simlock keeps the process group of a command that has exited
     while a member it recorded (pid and start time) lives, and ends it with
     the lease. A process that left the group is not found.
   - What runs in a simulator or an emulator ends with that device.
9. **agent-device is held by its front, not by this box.** One daemon serves
   every lease, so a box around it could not keep leases apart, and it builds
   with Xcode, which may need a sandbox of its own (the nested case above).
   Its front forwards only commands and parameters on a list made from
   agent-device's documented commands, and refuses, by name, an unknown one
   and any that names a worker path. Its daemon gets the environment
   list of `device.exec`, the driver's keys, the `AGENT_DEVICE_*` keys
   Simlock sets, and any key the operator names.
10. **Each lease has caps:** 8 commands at once, 10,000 files, and a number of
    screen viewers. Each is a setting, and its error names it.

### Per platform

| | Box | Leftovers | State |
| --- | --- | --- | --- |
| macOS | `sandbox-exec` | the mark | measured, no device |
| Linux (`adb`) | bubblewrap for files and processes, Landlock for ports (kernel 6.7 or later) | its process namespace ends as one | from the documentation; distributions that restrict user namespaces are open |
| Windows (`adb`) | none yet; AppContainer is the candidate | a job object | from the documentation; both need a native helper |

Until its box is built, a new Linux or Windows worker refuses remote commands
(5) and its operator chooses `"off"`.

### What it does not protect

- **An app in a simulator that is not sandboxed.** It is not in the command's
  box. On iOS the goal is met only with `ios.sandbox.enabled`, and then within
  the gaps ADR 0103 §8 lists.
- **Services all leases share:** the adb server, CoreSimulator, CoreDevice and
  other Mac services. Only the argument rules stand there.
- **The worker's loopback from an emulator**, and the internet from any device.
- **agent-device itself.** A mistake in it is not contained.
- **Local callers, and any worker set to `"off"`.**
- It is weaker than a virtual machine. `sandbox-exec` is deprecated by Apple,
  though present, and its profile language is private. Agents that must be
  fully apart still need a worker each.

## Who notices

| Who | What changes | Carried over |
| --- | --- | --- |
| Existing workers | nothing for commands, until the operator sets `"on"` | yes, pinned `"off"` |
| New worker on a Mac, remote callers | a worker path outside the lease's folder is refused: upload the file first | no, it is the point |
| New worker on Linux or Windows | remote commands refused until its box exists or `"off"` is set | no |
| The same callers | a subcommand off the list is refused, `adb devices` and `simctl spawn` among them | no |
| One developer on their own machine, CLI or MCP | nothing | not needed |
| agent-device users | a flag off the list is refused by name | no; the list covers the documented ones |
| agent-device operators | a variable off the list no longer reaches its daemon | no; they can name it |
| A lease over a cap | an error that names the setting | no; it can be raised |

## Order of work

Each step is useful alone.

1. agent-device's daemon gets the environment list.
2. Leftovers of an unboxed command end with the lease, by process group.
3. The caps.
4. agent-device's front gets its allow-list.
5. The box on macOS with its argument rules and mark, `"off"` by default.
6. The slow lane proves it on iOS and Android. Then pinned defaults, and
   `"on"` for new workers.
7. Linux, then Windows.

**A second ADR** would decide whether `ios.sandbox` is on by default for new
joined workers. It waits for a measured boot time and for agent-device
installs from an upload, which a sandboxed worker does not support today. An
unlisted macOS or Xcode would also leave such a worker with no iOS.

## Consequences

- Every new `adb` or `simctl` verb is refused to remote callers until it is
  reviewed and listed.
- A tool update may need something the box closes, and `simctl` may then exit
  0 with less output, so the slow lane compares boxed and unboxed runs.
- A config file that a deployment tool writes whole drops the pin, and the
  new default applies. The release notes give the line to add.

## Alternatives

- **A separate OS user for commands.** CoreSimulator runs per user, so that
  user's `simctl` would not reach the daemon's simulators. It needs root to
  set up and to switch, and lease folders shared by group. `adb` alone could
  work.
- **A virtual machine per lease.** The strong answer, rejected in ADR 0103:
  Apple allows two macOS guests per Mac.
- **Close everything but a list of paths.** Works for `adb`; for `simctl` it
  gave short lists with no error.
- **Turn `device.exec` off on joined workers.** It protects more, but takes
  away how remote agents use their device. An operator who wants it can hand
  out handover credentials (ADR 0098).
- **Argument rules alone.** They must be complete to hold; the box does not
  depend on that.
- **Box local callers too.** Protects nothing they cannot already read, and
  breaks installs from a project's build folder.
