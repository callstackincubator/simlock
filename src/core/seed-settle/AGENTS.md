# Seed settle

Does: settles quick seeds in the background, one at a time, when the worker is quiet, or for Android soon after a first lease (ADR 0090, 0107, 0119). Drivers' `settleSeed` and `ensureSeed` do the work.
Flows: [startup](../../../docs/internal/flows/startup.md). Parent: [core](../AGENTS.md).

## Rules

- A settle holds a creation reservation (`tryReserveProvisioning`) and a `provision` component claim, both taken in `decisions.run`. The driver call runs outside it.
- An abort gives no warning and no failure delay: `memory-pressure` (at `new-devices-paused`), `daemon-stopping`, `nuke`, `seed-make` (a lease that would make a seed; never an operator's call).
- Nuke runs inside `holdWhile`: it aborts a running settle of its platform (any, with no `--platform`) and waits for it. A settle of the other platform goes on, with its reservation. The settler starts nothing until the work is done.
- `beginStop` at stop start only makes the settler start nothing and refuse new operator calls; `stop` rejects the queued ones, aborts the running settle and waits for it. Both come before the drivers are disposed.
- Events are emitted only when the driver's `settleSeed` is called: nothing for an operator call on a seed that is already settled.
- `setDrained` (ADR 0122) is told by the worker's gateway and kept in memory only: while true, `nextSettle` waits with `drained` after an operator's call and before `busy`, so a check starts no background settle and lists no seeds. The gate is read again under the lock where a background settle takes its reservation. A running settle and an operator's call go on; `false` asks for a check at once. The settler names no gateway.
- An operator call waits 60 minutes from its arrival, then fails `timed-out`; a settle it started goes on.
