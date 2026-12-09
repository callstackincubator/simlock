# 0100. A lease's folder holds folders, and Simlock copies them into and out of an app's container

- **Status:** Accepted — not yet implemented
- **Date:** 2026-11-30
- **Issue:** [#1636](https://github.com/callstackincubator/simlock/issues/1636) (request [#945](https://github.com/callstackincubator/simlock/issues/945))
- **Narrows:** [ADR 0067](0067-a-lease-has-a-file-folder-on-its-worker-that-http-callers-fill-and-read.md)
  §1 ("It holds flat files") and §3 ("The list shows only such files"), and
  its rejected alternative "Unpacking an uploaded archive into folders".
  [ADR 0081](0081-a-remote-caller-speaks-the-daemon-protocol-over-one-websocket-path-with-its-tokens-identity.md)
  §3 ("a folder such as an iOS `.app` is not uploaded here").

## Context

A simulator `.app` is a folder, and a lease's folder takes single files, so
a remote caller cannot install an iOS app it built. Nothing puts fixtures
into an app's data container either: budgie's e2e suite built a helper
simulator app and sends it archives through `device.exec`.

## Decision

1. **A folder travels as one tar stream and is a folder at both ends.** The
   CLI packs it; the worker unpacks it into the lease's folder as the bytes
   arrive, and packs it again for a download. The folder appears under its
   name only when the whole stream has arrived and every entry was accepted.
   It is not an uploaded archive that is unpacked later: no packed copy is
   kept, and a `.tar` put as a file stays a file.
2. **Reading and writing a tree is one port.** Simlock parses the tar
   itself and writes each entry through the `Filesystem` port, so one set
   of rules decides what an entry may be on every OS. An entry that would
   land outside its folder is refused. A link is judged by the shape of its
   target and never by resolving a path, so no filesystem's rule for equal
   names can lead one out: after empty and `.` segments are dropped, a
   target is `..` as many times as the link sits deep in the folder at
   most, then names only. An absolute target, a `\`, a drive prefix, an
   empty target and a `..` after a name are refused, and so are targets
   that would stay inside, such as `a/../b`. An upload writes every file
   and folder first, then makes each link with a plain `symlink` that
   replaces nothing; a link that takes the name of another entry, in the
   volume's own reading of names, is refused. A link that fails the shape,
   and anything that is no file, folder or link, fails an upload and is
   left out of a download, a push and a pull, and a tar holds its links
   after its files and folders: a sender can fix its own folder, a reader
   cannot fix what a command or an app wrote.
3. **Simlock copies between a lease's folder and an app's data
   container.** The driver does it, through one optional driver capability
   beside `deviceTcp`, which takes or gives an archive: one tar file on the
   worker's disk. The iOS driver reads and writes the simulator's container
   on that disk. The Android driver moves the archive with `adb push` and
   `adb pull` through `/data/local/tmp`, and has the device unarchive or
   archive it as the app (`run-as <app> tar`), on an emulator or a phone.
   No file's bytes go through `adb shell`. A real iPhone or iPad is refused.
4. **A copy never changes the device's state.** No `adb root`, no restart
   or termination of the app, no permission change. An Android app that is
   not debuggable is therefore refused by `run-as`, and the caller sees
   that.
5. **The routes are the lease's file routes.** They are relayed through the
   gateway's `files` target, as a file is; no daemon operation is added, so
   the local CLI and MCP gain nothing, as with files.

```mermaid
flowchart LR
  subgraph Before
    A1[CLI] -->|one file| L1[Lease folder: flat files] -->|simctl, adb| D1[Device]
  end
  subgraph After
    A2[CLI] <-->|file, or folder as tar| L2[Lease folder: files and folders]
    L2 -->|simctl, adb| D2[Device]
    L2 <-->|archive, driver| C2[App's data container]
  end
```

```mermaid
sequenceDiagram
  participant C as CLI
  participant G as Gateway
  participant W as Worker
  participant D as Driver
  C->>G: PUT folder (tar stream)
  G->>W: relayed, never stored
  W-->>W: unpack beside, check each entry, rename into place
  alt an entry is refused, or the stream is cut
    W-->>C: refusal, nothing stored
  else
    C->>W: push {app, to}
    W->>W: archive the folder
    W->>D: archive (adb push, or the simulator's disk)
    D-->>W: unarchived into the container, or refused
    W-->>C: done
  end
```

The shapes, limits and messages are in the feature's Interfaces table.

## Consequences

- A remote caller installs its own `.app` with
  `simlock simctl install MyApp.app`, and prepares an app's files with no
  helper app.
- The list of a lease's files shows folders too, those a command wrote
  included.
- Simlock reads archives from the network. The entries are bounded, and a
  caller that holds a lease already runs programs on the worker.
- A push into a running app is the caller's to order: Simlock does not stop
  the app.
- A push or pull needs room for its archive on the worker, and on an
  Android device, until it ends. The Android temporary folder has one fixed
  name per device and copies on a device run one after another, so the next
  copy removes what a killed daemon left.
- A copy into a container that fails part way leaves what was already
  written. Nothing can undo that on a device.

## Alternatives considered

- **The CLI packs an `.ipa` and the worker stays as it is.** `simctl
  install` accepts one (iOS 18.0 to 27.2). It serves the `.app` only, and
  the name the user installs is not the one they sent. The maintainer chose
  folders.
- **A flag that pipes a stored file into a command, and a recipe**
  (`simctl spawn /usr/bin/tar`, `adb shell run-as … tar`). It works on the
  machines tried, but every caller types container paths, and it rests on
  `simctl spawn` running host programs, which a user reports macOS 26
  refusing. The maintainer chose that Simlock writes the files.
- **The worker runs the system's `tar`.** Three different programs on three
  OSes, each with its own answer to a path or a link that leads outside.
- **Piping the tar through `adb shell`.** No temporary file on the device,
  but `adb` changes binary input and output in text mode on Windows, and
  base64 around it costs time on every host.
- **`adb push` of the folder itself.** It drops empty folders and fails on
  a link, and an app cannot create files in `/data/local/tmp`, so the pull
  needs an archive in any case.
- **`adb root` for release apps.** It restarts adb on the device under
  every tunnel, stream and command of the lease.
- **iPhones through `devicectl device copy`.** Another path, only for
  development-signed apps, and every check needs a phone. Can be added in
  the driver later.
