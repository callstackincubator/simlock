# Seed settle

Does: settles quick seeds in the background, one at a time, when the worker is quiet (ADR 0090, its quiet rule narrowed by ADR 0107), or soon after a first lease for a driver with `settlesSeedsEarly` (ADR 0119). The drivers' `settleSeed` and `ensureSeed` do the work; this decides when.
Flows: [startup](../../../docs/internal/flows/startup.md). Parent: [core](../AGENTS.md).

## Rules

- A settle holds a creation reservation (`tryReserveProvisioning`) and a `provision` component claim, both taken in `decisions.run`. The driver call runs outside it.
- An abort gives no warning and no failure delay: `memory-pressure` (at `new-devices-paused`), `daemon-stopping`, `nuke`.
- Nuke runs inside `holdWhile`: it aborts a running settle of its platform (any, with no `--platform`) and waits for it. A settle of the other platform goes on, with its reservation. The settler starts nothing until the work is done.
- `beginStop` at stop start only makes the settler start nothing and refuse new operator calls; `stop` rejects the queued ones, aborts the running settle and waits for it. Both come before the drivers are disposed.
- Events are emitted only when the driver's `settleSeed` is called: nothing for an operator call on a seed that is already settled.
- A background settle starts only when no lease request for a virtual device is open; it is checked again under the lock where the reservation is taken (ADR 0119 §2). An operator's call skips this.
- While the worker is not quiet, only a driver with `settlesSeedsEarly` is listed, on the first check, after a new device, a settle's or a nuke's end, or 5 minutes after the last listing; between listings the last early candidates are decided on. Such a settle gets `capAfterReadyMs` of 5 minutes (ADR 0119 §3), and no other settle gets a limit.
- An operator call waits 60 minutes from its arrival, then fails `timed-out`; a settle it started goes on.
