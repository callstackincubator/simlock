# 0134. A macOS worker may run as a LaunchDaemon under its own user

- **Status:** Accepted
- **Date:** 2026-12-21
- **Accepted:** by the maintainer on 2026-12-22, as revised that day
- **Issue:** [#2733](https://github.com/callstackincubator/simlock/issues/2733)
- **Narrows:** [ADR 0041](0041-the-daemon-can-run-under-the-users-service-manager.md)
  §1 (a LaunchAgent in `gui/<uid>`), §2 (the service's name, at boot only),
  §6 (a start goes through the service), §7 (install always writes the
  service file), §8 (start at login, not at boot) and its rejected
  alternative "A system LaunchDaemon", on macOS only.
- **Depends on:** [ADR 0138](0138-a-macos-service-runs-a-signed-simlock-launcher-that-starts-the-installed-node.md),
  the program the LaunchDaemon runs.

## Context

On macOS the worker's service is a LaunchAgent loaded into `gui/<uid>`
(ADR 0041 §1). launchd loads it only while its user is logged in at the
screen, so after a reboot the worker stays down until someone logs in.
`simlock daemon install` prints the fix: turn on automatic login (§8).

macOS turns automatic login off while FileVault is on, and managed Macs
often must keep FileVault on. On such a Mac every reboot takes the worker
out of its fleet until someone logs in at the screen. Meanwhile a `simlock`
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
launchd's `system` domain. Measured on macOS 27.0.1 with a throwaway
LaunchDaemon whose `UserName` is the user running the command:

| Step, as that user, without root | Result |
| --- | --- |
| `launchctl bootstrap system <plist>`, `launchctl bootout` | refused |
| `launchctl kickstart` of the stopped job | started, as the user |
| `launchctl kickstart` of the running job | exit 0, does nothing |
| `launchctl kickstart -k` | refused |
| SIGTERM to the job's process | delivered |

So root is needed to put the service in place and to remove it, and not to
start or stop the daemon.

FileVault still guards a cold start. Until someone unlocks the disk the
data volume is not mounted, and `/Library/LaunchDaemons` and the worker's
home are on it, so no LaunchDaemon runs. Three ways lead past that with
nobody at the screen: FileVault is off; the operator restarts with
`fdesetup authrestart`, which unlocks the next boot; or, on Apple silicon
with macOS 26 or later and Remote Login on, someone unlocks the disk over
SSH.

```mermaid
flowchart LR
  subgraph Today
    R1[reboot] --> W1[login window]
    W1 -- someone logs in --> A1[LaunchAgent starts daemon]
    W1 -- nobody --> D1[worker down]
  end
  subgraph After
    R2[reboot] --> U2[disk unlocked: no FileVault, authrestart or SSH]
    U2 --> L2[launchd system domain]
    L2 --> S2[daemon as the worker's user]
  end
```

## Decision

1. **`simlock daemon install --at-boot` installs a LaunchDaemon** on
   macOS for the worker role. It is the same plist as the LaunchAgent
   (ADR 0041 §4, ADR 0138), plus `UserName` and `GroupName` of the user who
   ran the command, and `HOME` and `USER` among its variables. It is
   written to `/Library/LaunchDaemons/<name>.plist`, owned by root, mode
   0644, and loaded into the `system` domain. The name is the one ADR 0041
   §2 gives, then `.u` and the user's uid: all users share the `system`
   domain, and two of them may each run a worker (ADR 0034). `--at-boot`
   with `--gateway`, or on Linux or Windows, is a usage error (exit 2).
2. **Root is for install, a change of kind and uninstall only.** The
   operator runs the command as themselves. The steps that need root (write
   or delete the plist, `launchctl bootstrap`, `bootout`) run through
   `sudo`, which asks for the password on the terminal before anything is
   stopped or changed; a refusal leaves the daemon and its service as they
   were. A `sudo` that keeps no approval counts as a refusal, because the
   later steps could not ask again. Run as root, install is a usage error:
   the service would name root's home and environment, not the worker's.
3. **One service per role and home, and install keeps its kind.**
   `--at-boot` removes the role's LaunchAgent and `--at-login` its
   LaunchDaemon: two services for one worker would start two daemons that
   fight over the socket. `install` with neither flag keeps the kind that is
   installed, and is `--at-login` when none is. So the one repair every
   message names, `simlock daemon install`, never moves a worker back to
   starting at login. An install that would write the same plist writes
   none and asks for no password.
4. **A start needs no root and never spawns beside a loaded
   LaunchDaemon.** `daemon start` and every auto-start run `launchctl
   kickstart` as the user, as ADR 0041 §6 does for the agent. A kickstart
   that fails is `SERVICE_FAILED`, not an unsupervised daemon. A LaunchDaemon
   whose Node or `main.js` is gone is the exception: it can run no daemon to
   collide with, so a start spawns one and says so, as ADR 0041 §6 does for
   any broken service, and no command waits on a `sudo` password.
5. **The state is reported as for the agent.** `daemon status` prints
   `Service: installed (launchd at boot, <name>)`, and the broken check of
   ADR 0041 §9 covers the LaunchDaemon.
6. **A window needs the screen.** With `ios.simulator.headless: false` or
   `android.emulator.headless: false`, `install --at-boot` is a usage error
   that names the setting, and a worker's `doctor` reports a finding when
   the setting is changed later. Whether a windowed emulator starts without
   a screen was not measured; its window could show nowhere either way.

7. **An install that cannot load changes nothing.** With nobody logged in
   at the screen there is no `gui/<uid>` domain, so a login service cannot
   load. Install checks that before it stops the daemon, and its error names
   `--at-boot`.

The shapes, messages and tests belong to the feature (#2733).

## Consequences

- Once the disk is unlocked, a worker comes back after a reboot without
  anyone logging in at the screen, and no setting of the system changes.
- After a power cut on a Mac with FileVault on, the worker stays down until
  someone unlocks the disk. The docs say so and name the ways that were
  seen to work.
- Install, a change of kind and uninstall need the user's `sudo` password.
  Starts, stops, restarts and updates do not, so an unattended agent or a
  gateway's update brings the worker back.
- Simulators booted by a daemon at boot never show in DeviceHub or
  Simulator.app. Nothing in a headless worker reads them there.
- Measured on a macOS 26.4 virtual machine with FileVault off, rebooted
  with nobody logged in: the worker answered within half a minute of boot,
  stops, starts and restarts needed no password, and an iOS lease was granted
  and drew an app's screen.
- Measured on a macOS 26.6.1 Mac with FileVault on (#2789): after
  `fdesetup authrestart`, with nobody logged in, the worker answered within
  about 32 s, granted an iOS and an Android lease, and finished a gateway's
  update. After an ordinary restart it stayed down until someone unlocked
  the disk at the screen, then started by itself.
- Not measured: a macOS older than 26.4, the unlock over SSH, and what needs
  the login keychain, such as signing for a physical iPhone.
- A Mac whose `sudo` keeps no approval (`timestamp_timeout=0`) cannot
  install the service, because §2 takes several steps after one password
  (#2848).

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
- **Start through `sudo -n launchctl kickstart`.** Rejected: a start needs
  no root, and on a Mac without a `sudoers` rule it would leave the worker
  down after every remote restart and update.
- **Start by a file launchd watches (`KeepAlive` with `PathState`).** It
  works without root too. Rejected: `kickstart` does the same without a
  second place that says whether the daemon should run, and launchd's
  manual calls file watching race-prone.
- **Spawn as today when the LaunchDaemon cannot be started.** Rejected:
  that daemon runs unsupervised, and the next start of the LaunchDaemon
  finds it holding the socket and exits, so the fleet has a worker nobody
  supervises. This is the failure the feature exists to remove.
- **Document a hand-written LaunchDaemon instead of a command.**
  Rejected: a hand-written plist drifts from the one install writes
  (`KeepAlive`, `AbandonProcessGroup`, `ExitTimeOut`), and a copy with
  `KeepAlive` true restarts every 10 s beside a spawned daemon.
