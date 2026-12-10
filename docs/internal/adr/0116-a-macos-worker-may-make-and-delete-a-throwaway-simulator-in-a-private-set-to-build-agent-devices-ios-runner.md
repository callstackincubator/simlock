# 0116. A macOS worker may make and delete a throwaway simulator in a private set to build agent-device's iOS runner

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-10
- **Accepted:** by the maintainer on 2026-12-10
- **Issue:** [#2265](https://github.com/callstackincubator/simlock/issues/2265), task [#2268](https://github.com/callstackincubator/simlock/issues/2268)
- **Depends on:** [ADR 0023](0023-agent-device-is-served-by-an-optional-edge-module.md)
  (agent-device is served by an optional edge module) and
  [ADR 0001](0001-simlock-owned-device-roots.md) (a device root Simlock
  created is a proof of ownership)

## Context

The first `open` on an iOS simulator through agent-device waits for
agent-device to build its iOS simulator runner, which takes minutes.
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
   second proof of ownership, as a Simlock root is for ADR 0001: only
   Simlock creates simulators there. It is reachable only from the runner
   build at the worker's start, and it never registers, leases or reaps
   what is in the set.
3. **Architecture rules 2 and 7 gain one exception.** The agent-device
   host may run `xcrun simctl` itself, through its `ProcessRunner`, for
   the runner build only: read the installed runtimes and device types,
   and create and delete in the private set. It imports nothing from
   `drivers/ios`, and no UDID it sees leaves the module.
4. **The exceptions end with the workaround.** When agent-device can build
   its runner without a simulator, the worker switches to that, and the
   PR that does so removes both exceptions from the rule files.

## Consequences

- A crash during a build leaves at most the throwaway in the private set;
  the next start deletes it before making a new one (#2268's B7).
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
