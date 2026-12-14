# 0122. A gateway tells a worker it is drained, and a drained worker starts no background seed settle

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-14
- **Issue:** [#2383](https://github.com/callstackincubator/simlock/issues/2383) (request [#2283](https://github.com/callstackincubator/simlock/issues/2283))
- **Narrows:** [ADR 0012](0012-a-worker-answers-the-fleet-operations-as-a-fleet-of-one.md)
  §2 (a worker refuses `worker.drain` and `worker.undrain`);
  [ADR 0005](0005-gateway-and-worker-modes.md) requirement 9 (a drain only
  keeps new dispatches away);
  [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md)
  §2 and
  [ADR 0119](0119-an-android-quick-seed-is-settled-after-its-first-lease-not-when-the-worker-is-quiet.md)
  §1 (when a background settle may start).

## Context

A drain lives on the gateway alone (ADR 0005 requirements 8a and 9). The
gateway sends the worker no new leases, and the worker never learns why. A
worker with no leases looks quiet, so it starts background seed settles: it
boots a copy of a quick seed, waits for it to go idle and saves it. That
takes minutes of CPU and a device slot, on a machine an operator has just
taken out of service. A restart starts it again (#2283).

The maintainer decided that draining a worker also stops its background
seed work, and that an operator can still make a seed by hand.

The worker holds an admin session for its gateway over the uplink. It can
tell that session from every other caller by how the connection was
accepted, not by a role (ADR 0005 §27a).

## Decision

### 1. The gateway tells the worker, over the uplink, with the calls that exist

The gateway calls `worker.drain` or `worker.undrain` on the worker itself
each time the worker connects, whichever of the two is true, and each time
the operator changes it. There is no new message.

A worker accepts the two calls only from its gateway's uplink session.
Every other caller, an admin or an operator token included, still gets
`UNSUPPORTED_IN_WORKER_MODE`.

The record stays the gateway's. The worker keeps a copy in memory, never on
disk, and `worker.list` on a worker still answers `drained: false`
(ADR 0012 §1).

### 2. A drained worker starts no background seed settle

The drain is one more gate in front of a background settle, on both
platforms. A settle that is already running when the drain arrives
finishes. `simlock seed` skips the gate, as it skips the quiet rule
(ADR 0090 §4). An undrain asks for a check at once.

Nothing else on the worker reads the copy. Warm devices and agent-device's
runner build go on as before.

### 3. The operator's command waits for the worker, for a short time

`worker drain` and `worker undrain` answer once the worker has answered, so
no new background settle starts after a `worker drain` that the worker
answered. A worker that is away, refuses or is slow never fails the command:
the drain holds on the gateway first, and the worker is told later.

```mermaid
sequenceDiagram
  participant O as Operator
  participant G as Gateway
  participant W as Worker
  O->>G: worker drain
  G->>G: store the drain, send no new leases
  G->>W: worker.drain (uplink)
  alt the worker answers
    W->>W: start no background settle
    W-->>G: drained
  else away, slow or an older version
    Note over G: goes on without it
  end
  G-->>O: drained
  Note over W: restart, the copy is gone
  W->>G: connect
  G->>W: worker.drain, again
```

The limits, shapes and cases are in #2383's design tables.

## Consequences

- A drained worker that can reach its gateway starts no background settle,
  and after a restart none once the gateway has told it again.
- A worker that restarts while its gateway is away settles in the
  background until the gateway is back. So can one whose first check after
  a restart comes before the gateway's call.
- Seeds that local agents make on a drained worker stay quick until the
  undrain, so local leases of those kinds do more first-boot work.
- A worker older than this change refuses the call and settles as before.
  So does an `incompatible` worker, which is never asked.
- `worker drain` can take a few seconds when the worker does not answer.

## Alternatives considered

- **A new message, or a `drained` field on an existing one.** Rejected: it
  changes the protocol to say what `worker.drain` already says.
- **The worker stores the drain.** Rejected: two records of one fact. A
  worker that leaves its gateway, or whose gateway forgot it, would stay
  drained with nobody able to undrain it.
- **A joined worker settles nothing until its gateway has spoken.**
  Rejected: with the gateway away it would never settle, and ADR 0005 has a
  worker serve its local agents without one.
- **The gateway does not wait for the worker's answer.** Rejected: in a
  trial, a check that ran right after `worker drain` answered still started
  a settle.
- **Abort a running settle at the drain.** Rejected: it ends by itself
  within minutes, an abort throws its work away, and the undrain would start
  it again.
- **A drain stops all background device work.** Rejected by the maintainer
  for this change: a drain leaves local leases running, and warm devices
  serve them; the runner build runs once per start, and is wanted by the
  time of the undrain.
- **A configuration switch for background settles.** Rejected here: it does
  not follow a drain. It needs a request of its own.
