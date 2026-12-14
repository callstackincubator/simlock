# 0116. A macOS worker may make and delete a throwaway simulator in a private set to build agent-device's iOS runner

- **Status:** Accepted; §1–4 ended as §6 decides (#2373: agent-device 0.22.4 builds the runner without a simulator), and §5's daemon runs that build instead of `doctor` and is given no simulator set
- **Date:** 2026-12-10
- **Accepted:** by the maintainer on 2026-12-10
- **Issue:** [#2265](https://github.com/callstackincubator/simlock/issues/2265), task [#2268](https://github.com/callstackincubator/simlock/issues/2268)
- **Narrows:** [ADR 0023](0023-agent-device-is-served-by-an-optional-edge-module.md)
  §3 and [ADR 0043](0043-physical-devices-reach-agent-device-through-a-second-daemon.md)
  §1 (the worker's agent-device daemons are the simulator daemon and the
  phone daemon; §5 below adds a third, short-lived one)
- **Depends on:** [ADR 0023](0023-agent-device-is-served-by-an-optional-edge-module.md)
  (agent-device is served by an optional edge module) and
  [ADR 0001](0001-simlock-owned-device-roots.md) (a device root Simlock
  created is a proof of ownership)

## Context

The first `open` on an iOS simulator through agent-device waits for
agent-device to build its iOS simulator runner, which took 18-30 s on an M3 Pro and is longer on an Intel Mac VM.
Feature #2265 moves that build to the worker's start. agent-device can
build the runner only against a simulator today
(callstack/agent-device#5510), so the maintainer decided the worker makes
a never-booted throwaway simulator, runs `agent-device doctor --platform
ios` against it until the runner is cached, and deletes it.

Two binding rules forbid that as written:

- Safety rule 1 (`docs/internal/agent-rules/safety.md`): Simlock destroys
  only devices in its registry, with a closed list of exceptions. The
  throwaway has no registry record.
- Architecture rule 2 (`docs/internal/agent-rules/architecture.md`):
  nothing outside `drivers/ios` references simctl concepts, and rule 7:
  every destructive operation goes through a driver verb. The throwaway is
  made and deleted by the agent-device module.

## Decision

1. **A private set holds the throwaway.** The agent-device module keeps
   its throwaway simulators in `<data folder>/agent-device-runner-build/set`,
   a device set nothing else writes. Every `simctl` call that creates or
   deletes one names that set with `--set`. Nothing it runs creates,
   boots or deletes a simulator in Xcode's set, Simlock's lease set or a
   driver's sources set.
2. **Safety rule 1 gains a third exception.** The agent-device module may
   delete any simulator in that private set, `simctl --set <set> delete
   all` included, before a build and after it. The set's path is the
   second proof of ownership, as a Simlock root is for ADR 0001, and only
   when the module has checked it first (§4). It is reachable only from the runner
   build at the worker's start, and it never registers, leases or reaps
   what is in the set.
3. **Architecture rules 2 and 7 gain one exception.** The agent-device
   host may run `xcrun simctl` itself, through its `ProcessRunner`, for
   the runner build only: read the installed runtimes and device types,
   and create and delete in the private set. It imports nothing from
   `drivers/ios`, and no UDID it sees leaves the module.
4. **The private folder is a marked root.** The module creates
   `<data folder>/agent-device-runner-build/` with mode `0o700` and writes
   `.simlock-owned.json` in it with this instance's id, as ADR 0001 §2 does for a
   device root. Before any `simctl --set <set> delete all`, and before it makes the
   throwaway, the module checks that the folder, `set` and marker are real directories or
   files (not symlinks) owned by the current user, that the folder and `set` are
   not writable by group or other and the marker is `0o600` or tighter, and that
   the marker names this instance.
   When any check fails, it deletes nothing, builds nothing, and logs a warning
   (safety rules 8 and 9). It never adopts an existing unmarked folder.
5. **The throwaway's agent-device daemon is a third daemon, outside the
   supervisor.** `agent-device doctor --platform ios` against the throwaway
   starts an agent-device daemon in a private state folder, with no lease
   environment and no policy file. Its iOS device set is the private set, so no
   lease's simulator is visible to it; it is not given an Android device set, so
   its adb server stays at the host default, and the worker asks it for the iOS
   throwaway only.
   The supervisor of ADR 0023 §3 and ADR 0043 §1 never starts, watches, restarts
   or reaps it, and no lease can reach it. It exits by itself after
   `AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS=60000` with no request, and Simlock never
   signals it.
6. **The exceptions end with the workaround.** When agent-device can build
   its runner without a simulator, the worker switches to that, and the
   PR that does so removes both exceptions from the rule files.

## Consequences

- A crash during a build leaves the throwaway in the private set and may leave
  the throwaway's agent-device daemon and a running runner build, which exit on
  their own (the daemon after 60 s idle). The next start deletes the throwaway
  before making a new one (#2268's B7); a build still running then keeps its cache
  lock, which a new build waits on.
- The ios driver and the reaper never see the throwaway, so no lease,
  cleanup rule or `doctor` check counts it.
- A reviewer reading `simctl` in `src/agent-device/` checks it against §3
  instead of the driver boundary.

## Alternatives

- **Move the throwaway into `drivers/ios` behind a new driver verb.**
  Keeps the rules unchanged, but adds a driver interface and a registry
  record for a device that lives a few minutes and serves one module, and
  the maintainer decided the module runs `simctl` itself (#2265,
  Decisions). Rejected.
- **Delete only by a stored UDID**, as ADR 0076 §1 does for a seed's
  throwaway. A crash between `create` and storing the UDID would leave an
  orphan nobody deletes. The private set already proves ownership, so
  deleting all of it is no wider. Rejected.
- **Let agent-device make its own simulator.** It would pick or create one
  in Xcode's set, which Simlock may not write. Rejected.
