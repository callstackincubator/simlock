# 0138. A macOS service runs a signed Simlock launcher that starts the installed Node

- **Status:** Accepted
- **Date:** 2026-12-22
- **Accepted:** by the maintainer on 2026-12-22
- **Issue:** [#2733](https://github.com/callstackincubator/simlock/issues/2733),
  and [#2679](https://github.com/callstackincubator/simlock/issues/2679)
- **Supersedes:** [ADR 0112](0112-a-macos-service-runs-node-through-usr-bin-env.md)
  once implemented.
- **Narrows:** [ADR 0041](0041-the-daemon-can-run-under-the-users-service-manager.md)
  §3 (the service file holds the Node path and the variables) and §9 (the
  broken check reads the paths from the service file), on macOS only.
- **Depends on:** the signing step of [#2763](https://github.com/callstackincubator/simlock/pull/2763).

## Context

The macOS service runs `/usr/bin/env <node> <main.js>` (ADR 0112). Three
things follow:

- Login Items lists it as `env`, and Activity Monitor shows `node`. Nothing
  names Simlock.
- The plist holds the Node path. A Node upgrade means a new plist, and a
  LaunchDaemon's plist belongs to root (ADR 0134), so each upgrade would ask
  for the `sudo` password.
- Nothing says that the service's Node is older than the one in use (#2679).

ADR 0112 rejected a signed helper because it needed a Developer ID. There
is one now, and #2763 signs a program with it at release time.

A Swift prototype of the launcher was run under launchd on macOS 27.0.1
with a stand-in daemon, and an earlier one in C as a LaunchDaemon too:

| Case | Result |
| --- | --- |
| Names | the launcher is `simlock-daemon`, its child `node` |
| The process macOS holds responsible for `node` | `simlock-daemon` |
| SIGKILL to Node | the launcher exits non-zero, launchd starts a new pair |
| SIGKILL to the launcher | Node stops cleanly, then a new pair starts |
| The same with a hung Node | the new launcher kills it, then starts |
| SIGKILL to the launcher, with no pipe between the two | Node runs on; the next one finds the socket held and exits 0, and launchd supervises nothing |
| SIGTERM to the launcher | Node drains, both exit, the service stays stopped |
| Another Node path | taken at the next start, same plist |

```mermaid
flowchart LR
  subgraph Before
    L1[launchd] --> N1["env, then node main.js"]
  end
  subgraph After
    L2[launchd] --> S2["simlock-daemon (Simlock.app)"]
    F2[service.json] --> S2
    S2 -- child, and a pipe --> N2["node main.js"]
  end
```

## Decision

1. **On macOS the service runs `simlock-daemon`, a launcher written in
   Swift**, for both roles and both kinds of service (ADR 0134). It is the
   executable of a small background-only `Simlock.app`, built universal and
   shipped in the package. Install copies the app to a fixed place in the
   role's data directory, because the package's own path changes with the
   Node version under fnm or nvm. The plist names that copy and never
   changes with Node. Install registers the copy with Launch Services, and
   the plist links the service to it with `AssociatedBundleIdentifiers`, so
   that Login Items groups the service under Simlock.
2. **`service.json`, beside the app, says what to start**: the absolute path
   of the Node that ran `simlock daemon install`, the absolute `main.js`
   path and the variables ADR 0041 §3 saves. It belongs to the user, mode
   0600. Running install again replaces it, and that is how a service moves
   to another Node; there is no other command. The broken check of ADR 0041
   §9 reads the Node and `main.js` paths from this file, and counts a
   missing or unreadable one, or a missing app, as broken. A service still on
   the plist of ADR 0112 is checked as before.
3. **Node runs as the launcher's child.** The launcher passes SIGTERM on,
   waits for Node, and exits with Node's code, or non-zero when a signal
   ended it. launchd alone restarts (ADR 0041 §4); the launcher never
   does.
4. **Neither process outlives the other as a daemon.** The launcher holds
   one end of a pipe whose other end the daemon watches: when it closes, the
   daemon stops as on SIGTERM. A new launcher waits for the Node of the one
   before it, known by pid and start time, for as long as a stop may take
   (300 s, ADR 0041 §4), then kills it and starts its own.
5. **A start waits for a launcher that is ending.** A kickstart of a running
   job does nothing, so a start asked for during a stop first waits for the
   old launcher to exit.
6. **A release signs the app with the Developer ID**, through the step and
   the variable #2763 adds, under the identifier `dev.simlock.daemon`. For
   this program a release without the certificate fails: an ad hoc
   signature is another identity each time the program changes, which is
   the alert ADR 0112 removed. No hardened runtime and no notarization, as
   for the other programs. A local build signs ad hoc.
7. **Where the launcher was not built** (a checkout on a Mac without Xcode),
   install writes the plist of ADR 0112. A package from npm always has the
   launcher.
8. **An installed plist is not rewritten.** The service keeps working as it
   is, and moves to the launcher the next time the operator runs install,
   which gives one new background item, once. A start replaces the app copy
   when the package holds another one.
9. **The service's Node is reported.** `daemon status` names its version.
   `daemon status` and `doctor` warn when the CLI runs on a newer version of
   the same major, and name `simlock daemon install`. A service on another
   major is a pin and gets no warning. The CLI compares, so the protocol
   does not change.

The shapes, messages and tests belong to the feature (#2733).

## Consequences

- Activity Monitor and `ps` show `simlock-daemon` with a `node` child; CPU
  and memory of the work stay under `node`.
- A Node upgrade needs `simlock daemon install` and no password, for a
  LaunchDaemon too.
- Two processes run per role instead of one. The launcher holds no daemon
  state and makes no decision about devices or leases.
- A Node that was removed no longer fails in `env`: the launcher writes a
  line to `daemon.log` that names the install command.
- Releases depend on the certificate and stop when it is missing or expired.
- Measured on macOS 27.0.1 with LaunchAgents signed with a Developer ID,
  in the list macOS keeps for Login Items (`sfltool dumpbtm`):

  | Launcher | Item | Grouped under |
  | --- | --- | --- |
  | bare program | `simlock-daemon` | the certificate's holder |
  | in `Simlock.app` | Simlock | the certificate's holder |
  | in `Simlock.app`, linked by `AssociatedBundleIdentifiers` | Simlock | Simlock |

  The app was registered with Launch Services first. The holder's name stays
  readable in the signature and in the item's developer field.
  A LaunchDaemon, measured with the shipped service, is grouped under
  Simlock too. In `/private/tmp` macOS does not find the app, and groups
  both kinds under the certificate's holder.
- Not measured: what the settings window draws from that list.

## Alternatives considered

- **The launcher replaces itself with Node (`exec`).** One process and no
  pipe. Rejected: the process is then `node` everywhere but Login Items.
- **A copy of Node named `simlock-daemon`.** One process under the right
  name. Rejected: the copy goes stale without a sign, npm is looked up beside
  it, and a Node that loads libraries from its own folder may not run from a
  copy.
- **A single executable made with Node or Bun.** Rejected: 60 to 100 MB for
  each platform and a release for every runtime fix, while npm and
  agent-device still need an installed Node.
- **`process.title`.** Rejected: it changes what `ps` prints as the command,
  not the process's name.
- **The launcher restarts Node itself, as the Windows supervisor does (ADR
  0086).** Rejected: launchd already restarts, and two restart rules could
  disagree.
