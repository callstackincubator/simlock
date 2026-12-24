# device.exec

Modules: [daemon](../../../src/daemon/AGENTS.md), [gateway](../../../src/gateway/AGENTS.md).
Contract: `src/contract/operations/operations-leases.ts` `deviceExec` — role `agent`, effect `write`.
Input (strict): `{ leaseId, tool, args, stdin?, stdinFile?, output?, requesterId? }`. Output: `{ exitCode }`.
`output` is `"text"` (the default) or `"bytes"` (ADR 0108): see "Output as text or bytes".
Runs the command on the machine that owns the device and streams its output back.

## Callers

- `simlock/client` `exec` over the socket. `simlock simctl|adb` uses it only when
  the daemon is a gateway or the CLI runs against a farm URL, on `--lease <id>` or the
  caller's one lease, and always with `output: "bytes"`. Against a local worker the CLI
  asks `driver.passthrough` for the command and spawns it itself, with its own terminal.
- The MCP tool `run_on_device` ([mcp](../../../src/mcp/AGENTS.md)): the same `exec` on the
  session's held lease, which the caller never names.
- HTTP `POST /v1/leases/{id}/exec` → SSE: `output`, then `exit` or `error`.
  The requester is the token's; only an `operator` token may send `requesterId`.
  Every failure before the process exists is a plain JSON error with its status;
  after it, the stream is committed (`200`) and a timeout arrives as `error`.

## On a worker

1. Pipeline — `runDispatch` (`src/dispatch/dispatch.ts`): parse → role → `authorize`
   → park on readiness → handler.
2. Authorize — once, at the start:
   - `agent` session: `requesterId` present → `FORBIDDEN`; principal must equal
     the lease's `ownerId`.
   - `admin` session: no bypass. `requesterId ?? principal` must equal the
     lease's `requesterId`.
   - An unknown lease passes; the handler answers `UNKNOWN_LEASE`.
3. Lease and device from the `Registry` snapshot (`Dispatcher` `device.exec`).
4. Resolve — `DriverCatalog.passthrough(tool, device, args, { hasTerminal: false, leaseFolder, platform })`,
   the lease's folder (`LeaseFiles.folderOf`) resolved first. On a sandboxed iOS worker the driver
   grants the simulator read access to it before `simctl install` and `addmedia`, once per boot
   (ADR 0103 §7).
   The first driver whose `passthroughTools` lists the tool answers; none →
   `UNKNOWN_PASSTHROUGH_TOOL`. A refusal → `PASSTHROUGH_REFUSED`.
   The driver resolves or checks the device operand under ADR 0047.
   See "Resolution per platform".
5. Env — `execBaseEnvironment(process.env)` (`src/daemon/exec-env.ts`, the allowlisted
   keys, read once at start) + the command's `env`, minus its `unsetEnv`.
6. Spawn — `ProcessRunner.spawnStreaming`, pipes only, with the lease's folder
   (resolved in step 4) as `cwd`. `stdin` (at most 8 MiB of characters, refused
   `BAD_REQUEST` by the contract before any dispatcher forwards or spawns) is written
   once, then closed. `stdinFile` instead names a file of that folder, opened first
   (`UNKNOWN_FILE`, or `NOT_A_FILE` for a folder, before anything starts) and piped as `inputStream`; both together
   are `BAD_REQUEST`, checked by the worker's dispatcher. A read failure rejects the
   handle's `inputFailed`: the command is stopped as a timeout stops it and the
   stream ends with `STDIN_FILE_FAILED`. A gateway forwards `stdinFile` unchanged.
7. `started` push the moment the process exists, then one `output` push per chunk
   (`{ requestId, stream, chunk, encoding? }`). The push write is awaited before the child is
   read again: a slow reader slows the command. Nothing is buffered; no size cap.
8. Wait, raced against `exec.timeoutMs` (10 min). Exit first → `{ exitCode }`.
   Timeout first → SIGTERM, SIGKILL after 10 s, answer `EXEC_TIMEOUT`.
   Lease end first → see "When the lease ends".

### Resolution per platform

| Tool | Device | Command | Refused |
|---|---|---|---|
| `simctl` | iOS simulator | `xcrun simctl --set <device root> <args>` (no `--set` under `drivers.ios.deviceSet: default`). The fill lists and the explicit device operand rules live in `src/drivers/ios/backends/simctl/simctl-device.ts`. | Device selector refusals in `src/drivers/ios/backends/simctl/simctl-device.ts`, command refusals in `src/drivers/ios/backends/simctl/passthrough-rules.ts`, and the allow-list in `src/drivers/ios/backends/simctl/sandbox-simctl.ts` when `ios.sandbox.enabled` is set. |
| `devicectl` | iOS physical | `xcrun devicectl <cmd> --device <udid> <rest>`; `--device` added unless the args name one; a `--device` / `-d` that is not the lease's UDID is refused | a command not on the allowed list (`src/drivers/ios/backends/devicectl/devicectl-exec.ts`), an option off it, host-path options (`--json-output`, `--log-output`, `--destination`, `--file`, `--filter`), a simulator |
| `adb` | Android emulator | `adb -P <simlock port> -s <serial> <args>`, `ANDROID_ADB_SERVER_PORT` set; no `-s` for a no-device subcommand (`devices`, `version`, `forward --list`, …) or an empty address | `-s` other than the lease's serial, `-t` whatever it names, `-e`, `-d`, `adb` on a non-Android lease, bare `adb shell`, `kill-server`, `disconnect`, `emu kill`, `emu avd stop`, every `emu avd snapshot` except `list`, globals other than `-s`/`-t`/`-d`/`-e` |
| `adb` | Android physical | `adb -P <default port> -s <serial> <args>`; strips `ANDROID_ADB_SERVER_ADDRESS`, `ADB_SERVER_SOCKET`, `ANDROID_SERIAL` | bare `adb shell`, any leading flag, server and transport verbs (`kill-server`, `connect`, `tcpip`, `usb`, …), `reboot bootloader`/`sideload`, a closed default-server gate |

A bare `adb shell` is refused only here (`hasTerminal: false`); the local
`simlock adb shell` stays interactive. For `simctl` and `adb` the daemon parses
no argument beyond these lists; the driver (not the daemon) fills in and checks the device.

## Through a gateway

1. Pipeline — `GatewayDispatcher` runs the same `runDispatch`; `authorize`
   reads `FleetLeaseIndex` instead of a registry. Nothing parks.
2. `FleetLeaseCoordinator.exec`: unknown gateway lease → `UNKNOWN_LEASE`;
   worker not connected → `WORKER_UNREACHABLE`.
3. Forward over the uplink with the worker's lease id and
   `requesterId: gw:<gateway instance id>:<lease's requester>`. The worker checks it
   again as an `admin` session (worker step 2). Two hops, two checks.
4. Relay the worker's `started` and `output` pushes unchanged: `output` goes to the
   worker as the caller sent it, and a bytes chunk is relayed as the same bytes, never
   decoded to text. The gateway parses nothing about the command.
5. Backstop: `gateway.execTimeoutMs` (11 min) → `EXEC_TIMEOUT` naming the worker.
   It fires only when the worker never answers; the worker's own 10 min fires
   first. After it, late chunks are dropped; the worker's command is not cancelled.

## Detach

A closed connection only stops the pushes (`DaemonServer`). The command runs on
to its exit, its timeout or its lease's end; the exit code is lost with the connection. A
gateway that gives up the same way leaves the worker's command running.

## When the lease ends

ADR 0139. `ExecRuns` (`src/daemon/exec-runs.ts`) holds every command from the read of its
lease to its answer, and is a lease-end participant ([leasing](../../../src/leasing/AGENTS.md)).

| What ends | Signals | Answer |
|---|---|---|
| The lease: release, expiry, `baseline save`, device lost | SIGTERM, SIGKILL after 10 s | `EXEC_LEASE_ENDED`; the reclaim waits, at most 15 s |
| The lease, by `nuke`, or a daemon stop during the wait | SIGTERM, SIGKILL after 1 s | `EXEC_LEASE_ENDED`; `nuke` does not wait, the stop does |
| The daemon: stop, restart, update | SIGTERM, SIGKILL after 1 s | By caller, below; the stop waits, at most 6 s |

- A daemon's stop closes HTTP and the uplink before it stops the commands. A caller on the
  local socket gets `DAEMON_STOPPING`, an HTTP or session caller a dropped connection, and a
  gateway's caller `WORKER_UNREACHABLE`.
- A running command is use, so its lease does not go idle under it (ADR 0094).
- The signal goes to the process group. What is left of a stopped command's group is
  killed when the command itself exits.
- A command still being resolved starts no process: a plain `409` over HTTP.
- An exit before the lease's end keeps its exit code, also while its last output is still on the way; a timeout before it keeps `EXEC_TIMEOUT`.
- Through a gateway the worker does this; the gateway puts its own lease id in the error.

## Known gaps

- **A crashed daemon stops nothing.** Its commands run on to their own end.
- **On Windows only a batch file's whole tree is killed**, any other command alone.
- **An `agent` token on a worker is a host-level credential.** Commands run as the
  daemon's uid (`simctl spawn` runs any program on the host); `adb pull <device path>
  <host path>` writes any path the daemon can. Arguments are an accident boundary, not
  a security boundary. Only the env is trimmed to the allowlist. On a worker with `ios.sandbox`
  (ADR 0103) an iOS app is boxed in, but the token is still shell access through other tools.
- **No files.** Paths resolve on the worker: `simctl install /tmp/App.app` fails
  with the tool's own "no such file". Ship artifacts out of band; `device.upload`
  is an idea, not built.
- **No pseudo-terminal.** Line-oriented commands work; full-screen or prompting
  ones hang until `exec.timeoutMs`, then `EXEC_TIMEOUT`. Only bare `adb shell`
  is refused up front. Locally, `simlock adb shell` keeps its terminal.

## Output as text or bytes

- `"text"` (absent means this): the runner decodes both pipes as UTF-8, so a byte
  that is not valid UTF-8 becomes U+FFFD. An `output` push has no `encoding`.
- `"bytes"`: the runner sets no encoding and hands each pipe read on as a
  `Uint8Array`. Inside a process a bytes chunk stays a `Uint8Array`; the socket
  push and the HTTP SSE event carry it as base64 with `encoding: "base64"`, and
  `simlock/client` decodes it again. A base64 chunk that is not valid base64 is
  dropped by the reader. Backpressure is the same as for text.
- Any other value is `BAD_REQUEST` from the contract parse. MCP `run_on_device`
  never sends `output`, so it stays text.
