# 0099. The daemon owns config.json while it runs, and the console edits settings through it

- **Status:** Accepted — not yet implemented
- **Date:** 2026-11-30
- **Feature:** #1151 (request #1130). Shapes, messages, limits and the
  console's words are in the feature's design tables.
- **Depends on:** ADR 0003 (one contract behind every frontend), ADR 0042
  (the updater process), ADR 0044 (events mark the console's reads stale),
  ADR 0065 (a driver owns its config keys). Extends ADR 0037 §3's action
  lists with saving a setting and restarting the daemon.
- **Narrows:** [ADR 0003](0003-one-typed-daemon-contract-behind-every-frontend.md)
  §11's "`config set` stays a file write": while a daemon runs, `config set`
  goes through it (§1); with none running it stays a file write.

## Context

Every setting lives in `config.json`. Only `simlock config set` changes it,
by writing the file itself, beside a running daemon that read it once at
start. Every change waits for a restart, and only a terminal restarts a
daemon. The console's Settings page reads `GET /v1/config` and offers the
CLI command to copy.

An operator token reaches the daemon over the network, with no login to
the machine. Two keys name a program the daemon runs:
`gateway.admission.command` and `capabilities.agent-device.command`.

```mermaid
flowchart LR
  subgraph Today
    C1[simlock config set] -->|writes| F1[config.json]
    F1 -->|read once| D1[Daemon]
  end
  subgraph After
    CO[Console] -->|PATCH /v1/settings| D2[Daemon]
    C2[simlock config set] -->|settings.set| D2
    D2 -->|the one writer| F2[config.json]
    C2 -.->|no daemon: writes it| F2
  end
```

## Decision

### 1. One writer while the daemon runs

While a daemon runs, only it writes its `config.json`, one change at a
time. `simlock config set` sends the change to the running daemon of its
role, and never starts one for it. With no daemon there, it writes the file
itself. A hand edit stays legal: each change reads the file again, changes
the named keys, validates the whole file as a start would, and writes it.

### 2. Settings are read and changed at one resource

`settings.get` (`GET /v1/settings`) answers one row per setting: running,
saved and default value, and how a change applies. `settings.set`
(`PATCH /v1/settings`) takes the dotted keys `config set` takes. A value
replaces its key whole. Over HTTP, `null` removes the key from the file, so
the default holds again. All keys of one call are checked together and
written at once, or none is. `GET /v1/config` is unchanged: it answers the
running config, and a row carries more than a value.

The rows come from the contract's config shape and, for the sections whose
keys a driver or module owns (ADR 0065), from the values: no second list of
keys is kept.

### 3. A closed list of keys applies live

`idle.shutdownAfterMs`, `idle.deleteAfterMs` and
`diskPressure.freeBytesThreshold` apply as they are saved. Their readers
ask on every use, so one holder the daemon changes serves them all. Every
other key waits for a restart. Adding a key is a code change with a test.

### 4. Secrets are write-only

`gateway.token`, `gateway.headers` and `gateway.alerts.destinations`, the
keys `redactConfig` masks, are read as set or not set. No settings answer,
event, log line or error carries a value. The one exception is unchanged:
`config.get` with `showSecrets: true` still returns them to any
`admin` caller, on the local socket or a remote admin session.

### 5. A key that names a program is changed on the machine only

`settings.set` from anything but the daemon's local socket (HTTP, a remote
session, a gateway's uplink) is refused when it would change a key of a
closed list: `gateway.admission.command`,
`capabilities.agent-device.command`. The file before and after is compared,
so a parent key, or a removal, is refused alike. An operator token is power over
devices and the daemon, not a way to run any program as its user.

Two more keys named a program, `drivers.ios.screenCaptureCommand` and
`drivers.ios.deviceCaptureCommand`. They are removed: the packaged programs
are the default and nothing sets either.

### 6. A restart goes through the updater

`daemon.restart` (`POST /v1/restart`, `simlock daemon restart`) launches
the updater in a restart mode: stop, wait, start. No install, no database
copy, no rollback. It refuses first when `config.json` does not load,
because the daemon would stop and not come back. It is not an update: it
shows in no update field and emits no update event. One updater runs at a
time.

```mermaid
sequenceDiagram
  participant C as Console or CLI
  participant D as Daemon
  participant U as Updater, restart mode
  C->>D: daemon.restart
  alt config.json does not load, or an update runs
    D-->>C: refused
  else
    D->>U: launch, detached
    D-->>C: restarting
    U->>D: daemon.stop, wait for the exit
    U->>U: daemon start
    alt does not start
      U->>U: a line in daemon.log, exit 1
    end
  end
```

### 7. The console edits in the Settings page's Daemon card

Edit opens a dialog. A key that can cut the console off asks first:
`http.host`, `http.port`, `http.proxyAuth`, and `http.enabled` only when
the change ends false (a Save, or Use default when its default is false).
Setting `http.enabled` true asks nothing. A setting that waits brings a Restart daemon button. A key of §5 has
no Edit, nor has a worker's key that joins it to a fleet: those are refused
one without another, and a joined worker has no console.

### 8. A gateway edits its own settings only

It lists the keys it reads. A worker's settings through its gateway are
not offered.

### 9. One event

`config.changed` names the keys, how they applied and the caller, never a
value. A file the CLI writes with no daemon running emits nothing.

## Consequences

- `config set` needs the admin token while a daemon runs. A missing one
  fails it, rather than writing behind the daemon.
- A CLI and a daemon of different protocol versions cannot change a
  setting together; the CLI says so, and the file is unchanged.
- A file that still sets a removed capture key loads, and the key does
  nothing.
- A hand edit between a change's read and its write is lost.
- Warm targets saved here wait for a restart. A runtime edit (#1137) can
  narrow this later.
- Turning HTTP off, or moving it, ends the console at its address.

## Alternatives considered

- **Widen `GET /v1/config`'s answer, or `PUT /v1/config/{key}`.** Rejected
  by the maintainer: its answer is the config, and PATCH with a body
  changes several keys in one write.
- **A JSON Merge Patch body.** Rejected: it would mean something else than
  `config set`, and an object value could not be replaced whole.
- **Reload the whole file on a change.** Rejected: most values are copied
  at start, so some keys would silently not apply.
- **Program keys over HTTP behind a confirm.** Rejected: a confirm stops an
  accident, not a leaked token.
- **Ask the service manager to restart.** Rejected: a daemon started by
  hand has none.
