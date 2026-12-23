# 0141. A command run for a remote caller is boxed in to its lease

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-23
- **Issue:** [#2839](https://github.com/callstackincubator/simlock/issues/2839).
  Messages, limits and test cases belong to the feature that follows.
- **Narrows:** [ADR 0005][5] §19a (how a command runs), §19b′ (a build on a
  shared volume or a checkout on the worker) and §19e (no cap per lease);
  [0023][23] §3 (the daemon's environment) and §4 (what the front refuses);
  [0047][47] §1 (no-device subcommands) and §2 ("an accident boundary");
  [0067][67] §4 (no limit on the number of files) and §5 (other paths);
  [0099][99] §1 (the daemon also writes the pinned default's copy) and §5 (one
  more key is changed only on the machine);
  [0103][103] §1 (without the sandbox, `simctl` passes through as before) and
  §5 (its allow-list is for sandboxed workers only); [0132][132] §1 and §2 (a
  migration only renames or removes); [0139][139] §1 and its line on a crash.
- **Leaves as they are:** ADR 0030, 0058, 0098, 0100, 0102 and 0138.

## Context

**Goal: a command an agent runs reads and writes its lease's folder and its
device, not the daemon's own files or another lease's.** On iOS a command box
alone does not reach it: an app or program started in a simulator is outside
the box, and only `ios.sandbox` (ADR 0103) boxes that in.

`device.exec` runs its tools as the daemon's user, as the docs say. Measured on
macOS 26.6.1, Xcode 27.2 and platform-tools 37.0.0, with decoy files, a private
adb server and no device:

| Under a `sandbox-exec` profile | Result |
| --- | --- |
| `adb devices`; home and temp folders closed, only the server's port open | works; the client needs no adb key |
| Another loopback port, the internet, a socket in the data folder | refused |
| A decoy in the data folder or another lease's folder, also by a link or from a child process | refused |
| `adb` with no server running | starts one inside the box; with new processes denied, it cannot |
| `simctl list runtimes`; home, data and temp folders closed | the full list |
| The same with everything closed but a list of paths | 4 of 11 lines missing, exit 0 |
| `simctl --set` with the set's folder closed | fails; works when the folder can be seen but not read |
| Added start time (median of 40) | 6 to 10 ms |

Two facts limit any box. A simulator's processes descend from launchd, not from
`simctl`, so they inherit nothing from it. And the adb server, CoreSimulator
and CoreDevice act for a command in processes of their own.

## Decision

1. **Each command of a remote caller runs in a box of its own.** The box:
   - closes the user's home, the data folder and its sockets, both platforms'
     device roots wherever they are, and the shared temp folders. Open are the
     lease's folder, a temp folder of the lease and the tool; the device set's
     folder can be seen, not read;
   - allows no other write, and no connection but to the adb server the leased
     device is on (none for the Apple tools);
   - leaves the rest of the system readable, because `simctl` hides what it
     cannot read instead of failing.
2. **Remote is every caller but one on the local socket.** HTTP with a token
   is remote, also from the worker itself. A socket caller is the same OS user
   and can read those files without Simlock, so `simlock adb`,
   `simlock simctl` and MCP on one's own Mac keep taking any path.
3. **A command never starts an adb server.** Before each `adb` command, boxed
   or not, Simlock makes sure the device's server answers and starts it itself,
   unboxed, if none does; for a phone, behind the version check it has today.
   The box then denies `adb` new processes, so a client cannot start or replace
   a server, and one that finds none fails.
4. **Argument rules cover what the box cannot**, since the services above are
   outside it. For a boxed command:
   - a path is resolved first and must be in the lease's folder;
   - `simctl` takes the allow-list of ADR 0103 §5 on every worker. Added are
     screenshots, recordings, `push` and `keychain` with files in the lease's
     folder and, without the sandbox, `boot`, `shutdown` and `reboot` of the
     lease's own simulator. `spawn` needs a sandboxed simulator, `install` and
     `launch` do not. Whether new joined workers get `ios.sandbox` is left to a
     second ADR;
   - `adb` gets an allow-list too. Off it are the subcommands that act on no
     device (but `version` and `help`), `emu`, `forward` and `reverse`.
     `devicectl` keeps its own.
5. **No box, no command.** At start the daemon proves the box with a decoy it
   must not be able to read. If that fails, remote commands are refused with an
   error that names `exec.isolation`; none runs unboxed in silence.
6. **`exec.isolation` is `"on"` or `"off"`.** The default is `"on"` where
   Simlock has a box and `"off"`, today's behaviour, on a platform that has
   none yet. Like the keys that name a program, it is changed only on the
   worker itself. `doctor` warns about `"off"` on a joined worker. The release
   that brings a platform its box changes the default there.
7. **An upgrade keeps the old default, in `state.db`.** This is a new kind
   beside the migrations of ADR 0132, the *pinned default*:
   - A `state.db` that existed before the start gets a row with the key's old
     value; a new one gets none. The row is the effective value until an
     operator sets the key, so it holds for a read-only file, a backup put
     back, and a file a tool writes whole.
   - `config.json` gets a visible copy where ADR 0132 §4 to §6 allow it; a
     missing file stays missing.
   - The config loads before `state.db` opens, so the loader only reports the
     key as unset and the daemon fills it in once the database is open, before
     any command runs. Only a key first read after that may be pinned.
     `simlock config get` asks the daemon, so it prints the effective value.
   - A file value other than the pinned one is the operator's and ends the pin.
   - Where the box comes later, the release that brings it pins `"off"` in the
     same way on the workers that exist by then.
   - A later release, announced in the one before it, ends the pins, and those
     workers turn `"on"`. An `"off"` the operator chose stays: one set through
     the daemon, or one in a file where Simlock wrote no copy. Typing `"off"`
     over the copy changes nothing, so the announcement names the command.
8. **A lease's leftover processes end with it**, also when the command that
   started them has exited.
   - *On the worker, boxed.* The box carries a mark that names the lease, and
     every descendant keeps it, even one that left its group and its parent.
     Simlock ends a process only if it may use the lease's name and may not use
     a second name no box allows: of 1051 processes the first test alone
     matched 12, both together only the right one. It does so at the lease end,
     and at a start for leases that are gone.
   - *On the worker, unboxed.* Simlock ends the command's process group, kept on
     record while a member lives. One that left the group is not found.
   - *In a simulator.* Every worker, not only a sandboxed one, ends what still
     runs from the simulator's folder or descends from its `launchd_sim`.
   - *In an emulator or a container* they end with it. *On a phone* they do
     not, which is a limit: the reclaim uninstalls apps and ends nothing else.
9. **agent-device is held by a list, not by this box**: only documented
   commands and parameters pass, none that names a worker path, checked by the
   front and again by the worker for calls a gateway relays. Its daemon gets the
   environment list of `device.exec`, its own keys and any the operator names.
10. **Each lease has caps**, as settings: commands at once, files, viewers.

### Per platform

| | Box | Leftovers | State |
| --- | --- | --- | --- |
| macOS | `sandbox-exec` | the mark | measured, no device |
| Linux (`adb`) | bubblewrap for files, Landlock for ports (kernel 6.7 or later) | a process namespace | documentation only; some distributions restrict user namespaces |
| Windows (`adb`) | AppContainer is the candidate | a job object | documentation only; both need a native helper |

### What it does not protect

- **What runs in a simulator without `ios.sandbox`**: an installed app has the
  reach of a spawned program. With it, the gaps of ADR 0103 §8 stay.
- **Services all leases share**, the Mac's too: only argument rules hold there.
- **The worker's loopback from an emulator**, which has its own way there. A
  phone reaches only the ports of its own `simlock tunnel`.
- **Files outside the closed folders**, agent-device itself, local callers, and
  any worker set to `"off"`.
- It is weaker than a virtual machine. Apple deprecates `sandbox-exec`, and its
  profile language and the call that reads the mark are private. Agents that
  must be fully apart still need a worker each.

**Not measured:** any command on a device; whether `simctl` or its service
opens an install, a screenshot or a recording; `devicectl` in the box; an `adb`
install that needs a helper process; anything on Linux or Windows.

## Who notices

| Who | What changes | Instead |
| --- | --- | --- |
| Existing workers | commands run as before until the announced release, but what they leave running ends with the lease, and the caps apply. A joined one gets a `doctor` warning | set the key |
| New Mac workers, remote callers | a path outside the lease's folder is refused, builds on a shared volume too | upload the file first |
| The same | `simctl spawn`, the documented way to run `defaults`, `log`, `launchctl` and `notifyutil` | none, unless the worker sandboxes its simulators |
| The same | `simctl diagnose`, `logverbose`, `pbsync`, `launch --stdout` and other verbs off the list | `launch --console` for an app's output; else none |
| The same | `adb devices`, `adb emu` (the emulator acts outside the box), `adb forward` and `reverse` | for the last two, `simlock tunnel` |
| One's own machine, CLI or MCP on the local socket | nothing | |
| agent-device | a flag off the list, a variable off the list | the operator can name the variable |

## Order of work

First what helps alone: decisions 3, 8 (unboxed), 9 and 10. Then the macOS box,
proved on devices before its default changes; then Linux, then Windows.

**A second ADR** decides whether new joined workers get `ios.sandbox`, once
its boot time is measured and it supports agent-device installs from an upload.

## Consequences

A tool update may need something the box closes, and `simctl` may then exit 0
with less output: the slow lane compares boxed and unboxed runs. A new verb is
refused to remote callers until it is listed.

## Alternatives

- **A separate OS user for commands.** CoreSimulator runs per user, so its
  `simctl` would not reach the daemon's simulators. It needs root to set up.
- **A virtual machine per lease.** Rejected in ADR 0103: two per Mac.
- **Turn `device.exec` off on joined workers.** Protects more, but takes away
  how remote agents use their device.

[5]: 0005-gateway-and-worker-modes.md
[23]: 0023-agent-device-is-served-by-an-optional-edge-module.md
[47]: 0047-device-exec-fills-in-the-leases-device.md
[67]: 0067-a-lease-has-a-file-folder-on-its-worker-that-http-callers-fill-and-read.md
[99]: 0099-the-daemon-owns-config-json-while-it-runs-and-the-console-edits-settings-through-it.md
[103]: 0103-a-worker-may-sandbox-each-ios-simulator-it-leases.md
[132]: 0132-a-renamed-setting-is-carried-over-by-a-registered-migration-and-the-daemon-rewrites-config-json.md
[139]: 0139-a-command-run-through-device-exec-ends-with-its-lease.md
