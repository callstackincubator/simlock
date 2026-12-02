# 0101. A worker may sandbox each iOS simulator it leases

- **Status:** Proposed
- **Date:** 2026-12-02
- **Issue:** [#1648](https://github.com/callstackincubator/simlock/issues/1648). The keys, the event, the error, the messages and the profile's parameters are in the feature's design tables.
- **Narrows:** [ADR 0001](0001-simlock-owned-device-roots.md) "Not a security
  boundary" and [ADR 0048](0048-an-ios-worker-may-keep-its-simulators-in-xcodes-device-set.md)
  ("an accident boundary, not a security boundary") for the iOS simulators of a
  worker that turns the sandbox on, and the `device.exec` known gap "an `agent`
  token on a worker is a host-level credential" for `simctl` on such a worker.
  Android and physical devices are unchanged.

## Context

Every process of an iOS simulator runs as the worker's user, with no sandbox.
Measured on macOS 26.6, Xcode 27.2 and the iOS 27.2 runtime, an app in one
simulator read and changed another simulator's app data, read and wrote the
worker's home folder, reached any loopback port, started the Mac's own
programs, and looked up the Mac's services through the host bootstrap port
CoreSimulator hands each simulator. So one worker cannot serve two clients who
do not trust each other: a device farm. No vendor documents simulator-level
isolation; the usual answer is a macOS VM per job (two per Mac) or a Mac per
client.

A prototype (draft PR #1649) boxes a simulator in. A library loaded into the
simulator's `launchd_sim` at boot applies a default-deny macOS sandbox profile,
and every process of the simulator inherits it. Safari, Settings, an XCTest run
and an agent-device session still worked under it.

A spike on 2026-12-02 showed the sandbox can be widened while the simulator
runs: a sandbox extension the worker issues, bound to `launchd_sim`'s pid and
consumed there, opens one loopback port for every process of that simulator
(apps already running included), and releasing it closes the port again. A
token for another simulator or another port does nothing. With the
prototype's profile a jailed process could issue the token to itself; one
`deny generic-issue-extension` rule stopped it.

All of it rests on private Apple interfaces: the profile language, the layout
`__sandbox_ms` takes, the `SIMCTL_CHILD_` environment of `simctl boot`, and
the extension calls.

## Decision

1. **Per worker, off by default.** The operator turns the sandbox on for a
   worker (`ios.sandbox.enabled`). A worker without it boots, passes through
   and tunnels exactly as before.
2. **Every lease boot is sandboxed.** On such a worker every boot the driver
   makes for a simulator that can be leased (preparation, recovery, the
   reboot before a grant, the clipboard refresh) compiles that simulator's
   profile and boots it with the jail library. Seed throwaways and settle
   copies are not: no client code runs in them, and their clones boot under
   their own profile.
3. **Fail closed.** After each such boot the driver checks that `launchd_sim`
   and every process under it are sandboxed. A simulator whose profile did not
   compile or whose check fails is a failed boot: it is destroyed and never
   leased.
4. **Only checked platforms.** A Simlock release lists the macOS and Xcode
   majors the sandbox was checked on, on Apple silicon. On any other, and when
   the jail's files were not built or `ios.simulator.headless` is `false`
   (DeviceHub or Simulator.app could boot a simulator without the sandbox),
   the iOS driver does not start, with an event and a doctor finding naming
   the reason. A new major is added by a release after the check
   `toolchain.md` describes.
5. **`simctl` passthrough is an allow-list** on such a worker, as `devicectl`
   is: only reviewed verbs pass, never `boot` or `shutdown` (a shutdown and a
   boot by hand would bring the simulator back unsandboxed), and never an
   option that names a path on the worker. `install` and `addmedia` stay:
   their source is read inside the simulator, so the sandbox decides.
6. **Loopback ports by grant.** The profile names a bounded list of ports a
   lease may `reverse` (a default list of common dev-server ports, which the
   operator may replace, at most 200), each denied unless the simulator holds
   that port's grant. A `reverse` on a listed port issues the grant when it
   opens and releases it when it closes; any other port is refused. The worker
   writes grants to a file the simulator can read but not write, and the jail
   library in `launchd_sim` consumes and releases them. A tenant who reads a
   token cannot use it: it works only in `launchd_sim`. The listener also
   accepts a connection only from a process under that lease's `launchd_sim`,
   found by its parent chain, never by its environment.
7. **Install inputs by grant.** A `simctl install` or `addmedia` through
   `device.exec` reads from the lease's folder: the driver grants the
   simulator read access to that folder before the command. The grant dies
   with the simulator at the lease end.
8. **What it does not cover, said in the docs.** The Mac services CoreSimulator
   forwards into every simulator stay shared; POSIX shared-memory names stay
   global; every terminal of the worker's user can be opened (XCTest needs
   one whose name is not known before boot), so a sandboxed worker runs as its
   own macOS user with nobody logged in on a terminal; Android's `adb`
   passthrough still reaches the worker's files; an agent-device install from
   an upload is not supported. The docs call it weaker than a VM, and make no
   claim about the shared services before a probe has tested them.

```mermaid
sequenceDiagram
  participant W as Worker (driver)
  participant S as simctl / CoreSimulator
  participant L as launchd_sim + jail library
  W->>W: compile profile (UDID, folders, listed ports)
  W->>S: simctl boot, SIMCTL_CHILD_ jail env
  S->>L: start; library applies the profile
  W->>W: simlock-jail check launchd_sim and children
  alt not sandboxed
    W->>S: shutdown, destroy (never leased)
  end
  Note over W,L: lease granted
  W->>W: reverse 8081: issue grant bound to launchd_sim
  W-->>L: grants file (read-only to the simulator)
  L->>L: consume: port open for the whole simulator
  W->>W: reverse closed: release
```

```mermaid
flowchart LR
  subgraph Before
    A1[app in simulator A] --> H1[worker home, loopback, Mac services]
    A1 --> B1[simulator B data]
  end
  subgraph After
    A2[app in sandboxed A] -->|refused| H2[worker home, other ports, Mac programs]
    A2 -->|refused| B2[simulator B data]
    A2 -->|granted only| P2[its reverse ports, its lease folder]
  end
```

## Consequences

- A farm operator can serve iOS leases to clients who do not trust each other
  on one Mac, with a boundary weaker than a VM and said to be.
- Every macOS or Xcode major blocks sandboxed iOS on that worker until a
  Simlock release lists it. Workers without the sandbox are not affected.
- A client on a sandboxed worker loses `simctl` verbs off the allow-list,
  `reverse` on unlisted ports, installs from a path outside the lease's
  folder, and agent-device installs from an upload.
- The build ships three more files (`dist/jail/`), built on a Mac with Xcode,
  and the release requires them.

## Alternatives considered

- **A macOS VM per lease.** The strong answer, but Apple allows two macOS
  guests per Mac, so a farm Mac serves two leases instead of ten.
- **Per lease instead of per worker.** A sandboxed and an unsandboxed lease on
  one worker leaves the unsandboxed one able to reach the other's simulator;
  the guarantee is the worker's.
- **Sandbox the simulator only, keep passthrough as is.** A holder could
  reboot their simulator unsandboxed or write the worker's files through
  `simctl`: the farm outcome is not met.
- **Turn Android off on a sandboxed worker.** Simple and strong, but mixed
  farms lose Android; the maintainer chose to keep it and say so.
- **Reboot the simulator with a new profile for each new `reverse` port.**
  Works for any port but loses the app's state; the grant does not.
- **Any loopback port by grant.** The profile must name each port; compiling
  1000 ports took 15 s in the spike, so the list is bounded.
- **A shared, unlisted upload folder for agent-device installs.** Left out:
  the maintainer chose to leave agent-device uploads a known gap.
