# 0149. The box lets `simctl` make its console pipe in the lease's own simulator

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-24
- **Issue:** [#2856](https://github.com/callstackincubator/simlock/issues/2856), which
  builds ADR 0141. Messages and test cases are there.
- **Narrows:** [ADR 0141][141] §1 (the box closes the device roots and allows no write
  but to the lease's folder and its temp folder).

## Context

ADR 0141 §1 closes the device roots to a remote command. Under "Who notices" it names
`simctl launch --console` as the way to an app's output that is left.

Measured in such a box on macOS 26.6.1 with Xcode 27.2 and an iOS 27.2 simulator:
`simctl` makes a named pipe, `data/tmp/launch_console-<number>-<number>`, in the
simulator's own folder. The box refuses it, and the command fails with
`Unable to establish FIFO`. So both parts of ADR 0141 cannot hold.

## Decision

1. **The box opens one more place, for `simctl` only:** files named `launch_console-*`
   directly in `data/tmp` of the lease's own simulator. The command may make, read,
   write and remove them.
2. **Everything else of ADR 0141 §1 stays closed:** the rest of that simulator's folder,
   every other simulator's, and the same names anywhere else.

```mermaid
flowchart LR
  S[boxed simctl] -->|read, write| L[lease's folder and temp folder]
  S -->|launch_console-* only| P[data/tmp of the lease's simulator]
  S -.->|refused| R[the rest of the device set, home, data folder]
```

## Consequences

- A remote caller can read an app's output on a new Mac worker.
- The box's rules name the lease's simulator, so they are made for each lease.
- An app in that simulator can reach the same files. It belongs to the same lease, so
  no other lease's data is opened.
- The name is Apple's and undocumented. If an Xcode changes it, `launch --console` fails
  in the box and nothing more is opened. The slow lane runs it.
- `launch --console-pty` gets nothing: it needs a terminal of the Mac's user.
- With the opening in place it is not measured yet. #2902 proves it on a device.

## Alternatives

- **Refuse `launch --console` too.** The box stays as ADR 0141 §1 says, but a remote
  caller has no way to an app's output through `simctl launch`.
- **Open the simulator's whole folder, or all of `data/tmp`.** It is the lease's own
  device, but the command needs one kind of file there.

[141]: 0141-a-command-run-for-a-remote-caller-is-boxed-in-to-its-lease.md
