# Seed settle

Does: settles quick seeds in the background, one at a time, when the worker is quiet, or for Android soon after a first lease (ADR 0090, 0107, 0119). Drivers' `settleSeed` and `ensureSeed` do the work.
Flows: [startup](../../../docs/internal/flows/startup.md). Parent: [core](../AGENTS.md).

## Rules

- A settle holds a creation reservation (`tryReserveProvisioning`) and a `provision` component claim, both taken in `decisions.run`. The driver call runs outside it.
- An abort gives no warning and no failure delay: `memory-pressure` (at `new-devices-paused`), `daemon-stopping`, `nuke`, `seed-make`.
- `leaseNeedsDevice` (ADR 0123) is told under the decision lock by leasing's planner for every request that goes on to a new device, and does no I/O before it returns. It asks the spec's driver `needsSeedMake` once per kind and settle, in the background, and aborts a background settle on a yes. It stops nothing when an operator's settle runs, an operator's call is in line or being admitted, the spec has a baseline, the driver has no verb, or the answer fails or takes 60 s (one warning; the next need asks again). The settle and the calls are read again after the answer.
- A settle's end calls `notifyAvailability` after its reservation is released, whatever the outcome, so a lease that waited for its slot plans again.
- Nuke runs inside `holdWhile`: it aborts a running settle of its platform (any, with no `--platform`) and waits for it. A settle of the other platform goes on, with its reservation. The settler starts nothing until the work is done.
- `beginStop` at stop start only makes the settler start nothing and refuse new operator calls; `stop` rejects the queued ones, aborts the running settle and waits for it. Both come before the drivers are disposed.
- Events are emitted only when the driver's `settleSeed` is called: nothing for an operator call on a seed that is already settled.
- An operator call waits 60 minutes from its arrival, then fails `timed-out`; a settle it started goes on.
