# 0134. A macOS worker may run as a LaunchDaemon under its own user

- **Status:** Proposed
- **Date:** 2026-12-21
- **Issue:** [#2733](https://github.com/callstackincubator/simlock/issues/2733)
- **Narrows:** [ADR 0041](0041-the-daemon-can-run-under-the-users-service-manager.md)
  §1 (a LaunchAgent in `gui/<uid>`), §6 (a start goes through the service),
  §8 (start at login, not at boot) and its rejected alternative "A system
  LaunchDaemon", on macOS only. Keeps [ADR 0112](0112-a-macos-service-runs-node-through-usr-bin-env.md).

## Context

On macOS the worker's service is a LaunchAgent loaded into `gui/<uid>`
(ADR 0041 §1). launchd loads it only while its user is logged in at the
screen, so after a reboot the worker stays down until someone logs in.
`simlock daemon install` prints the fix: turn on automatic login (§8).

macOS turns automatic login off while FileVault is on, and managed Macs
often must keep FileVault on. On such a Mac every reboot (a macOS update,
a power cut, a restart pushed by device management) takes the worker out
of its fleet until someone logs in at the screen. Meanwhile a `simlock`
command over SSH spawns a daemon without the service (§6). That daemon
runs unsupervised, and a later login starts the agent beside it.

ADR 0041 rejected a system LaunchDaemon because "simulators belong to the
user's login session, and a system service runs as root". Both premises
were checked on macOS 26.7.1 with Xcode 27.0 and the iOS 27.0 runtime,
FileVault on and the login window showing (nobody logged in at the
screen):

| Step, from an SSH session of the worker's user | Result |
| --- | --- |
| `simctl create` an iPhone 17 | created |
| `simctl boot`, then `simctl bootstatus -b` | booted, `Finished` after 31 s |
| `simctl io <udid> screenshot` | a full-size PNG of the device |
| `simctl launch <udid> com.apple.Preferences` | launched, with a pid |
| `simctl shutdown`, `simctl delete` | done, nothing left behind |

On the same Mac, a worker (Simlock 0.8.0) run by a LaunchDaemon in
`/Library/LaunchDaemons` with `UserName` set to the worker's user served
an agent-device lease from grant to release, screenshots included, with
nobody logged in at the screen. Android needs no screen: emulators start
without a window by default (#2315). What does need the screen is
`ios.simulator.headless: false`, which shows simulators in DeviceHub or
Simulator.app.

A LaunchDaemon with `UserName` runs as that user, not root. It lives in
launchd's `system` domain, so writing, loading, starting and removing it
needs root.

```mermaid
flowchart LR
  subgraph Today
    R1[reboot] --> W1[login window]
    W1 -- someone logs in --> A1[LaunchAgent starts daemon]
    W1 -- nobody --> D1[worker down]
  end
  subgraph After
    R2[reboot] --> L2[launchd system domain]
    L2 --> S2[daemon as the worker's user]
  end
```

## Decision

1. **`simlock daemon install --at-boot` installs a LaunchDaemon** on
   macOS for the worker role. It is the same plist as the LaunchAgent
   (ADR 0041 §3 and §4, ADR 0112), plus `UserName` and `GroupName` of the
   user who ran the command, and `HOME` and `USER` among its variables.
   It is written to `/Library/LaunchDaemons/<name>.plist`, owned by root,
   mode 0644, and loaded into the `system` domain. The name is the one
   ADR 0041 §2 gives. `--at-boot` with `--gateway`, or on Linux or
   Windows, is a usage error (exit 2).
2. **The operator runs install as themselves, and Simlock asks for root
   only where it needs it.** The steps that need root (write the plist,
   `launchctl bootstrap`, `bootout`, `kickstart`, delete the plist) run
   through `sudo`, which asks for the password on the terminal. Run as
   root, install is a usage error: the service would name root's home
   and environment, not the worker's.
3. **One service per role and home, of either kind.** `install
   --at-boot` removes the role's LaunchAgent if there is one, and plain
   `install` removes the role's LaunchDaemon. Two services for one worker
   would start two daemons that fight over the socket.
4. **A start does not spawn a daemon beside a loaded LaunchDaemon.**
   When the LaunchDaemon is installed and loaded, `daemon start` and every
   auto-start ask launchd to start it, as ADR 0041 §6 does for the agent;
   the kickstart goes through `sudo -n`. If `sudo` would ask for a
   password, the command fails with `SERVICE_FAILED` and prints the
   command to run, instead of spawning an unsupervised daemon.
5. **The state is reported as for the agent.** `daemon status` prints
   `Service: installed (launchd at boot, <name>)`, and the broken check of
   ADR 0041 §9 reads the LaunchDaemon's plist.
6. **A window needs the screen.** With `ios.simulator.headless: false`,
   `install --at-boot` is a usage error that names the setting, and a
   worker's `doctor` reports a finding when both are set.

The shapes, messages and tests belong to the feature (#2733).

## Consequences

- A worker on a Mac with FileVault on comes back after a reboot without
  anyone at the screen, and no setting of the system changes.
- Install, uninstall and a start after `daemon stop` need the user's
  `sudo` password, or a `sudoers` rule the operator writes. Without
  either, a start from an unattended agent fails instead of spawning.
- The plist is root's file: after a Node or Simlock upgrade, running
  install again needs `sudo` too.
- Simulators booted by a daemon at boot never show in DeviceHub or
  Simulator.app. Nothing in a headless worker reads them there.
- The measurements cover `simctl` from a user's SSH session, which runs
  in the user's own launchd domain, and one worker in the `system`
  domain on Simlock 0.8.0. The feature's tests should repeat a full iOS
  and Android lease under the `system` domain on the current version
  before this is accepted.

## Alternatives considered

- **Automatic login, as today.** Rejected: unavailable while FileVault
  is on, and turning FileVault off is not the worker's decision.
- **Install as root (`sudo simlock daemon install --at-boot`).**
  Rejected: `sudo` resets the environment, so `PATH`, `ANDROID_HOME` and
  the other variables ADR 0041 §3 saves would be root's, and
  `SIMLOCK_HOME` would resolve to root's home.
- **A LaunchAgent in `user/<uid>` with `LimitLoadToSessionType`
  `Background`.** Rejected: that domain exists only while the user has a
  session, so it does not start at boot either.
- **Spawn as today when the LaunchDaemon cannot be started.** Rejected:
  that daemon runs unsupervised, and the next start of the LaunchDaemon
  finds it holding the socket and exits, so the fleet has a worker nobody
  supervises. This is the failure the feature exists to remove.
- **Document a hand-written LaunchDaemon instead of a command.**
  Rejected: a hand-written plist drifts from the one install writes
  (`KeepAlive`, `AbandonProcessGroup`, `ExitTimeOut`), and a copy with
  `KeepAlive` true restarts every 10 s beside a spawned daemon.
