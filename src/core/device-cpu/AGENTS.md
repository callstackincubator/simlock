# Device CPU

Does: reads the host's process list while a simulator or emulator runs and adds up the CPU of its process tree, for the `cpu` figures of `status.get` and `list.get` and the event `device.cpu-measured`.
Flows: [startup](../../../docs/internal/flows/startup.md). Parent: [core](../AGENTS.md).

## Rules

- The driver's optional `cpuRoot` names the device's root process; core names no platform. A driver without it, or one that finds none or more than one candidate, gives no figure (a tenant can start a process by a root's name, ADR 0103 §2).
- One read of the process table at a time, through the `ProcessTable` port, and none while no device runs. A failed read counts as no reading and the loop goes on.
- The sum keeps the largest CPU time seen for each pid (`PeakCpu`), so a process that ends never lowers it; another root pid than before is a reboot, which restarts the sums.
- The first minute is reported once per run of a device, only when its opening reading came shortly after ready and its closing one shortly after the minute: a minute not seen whole gives no figure and no event. The event follows the figure it reports.
- Only reads: nothing is done to a device.

## Known gaps

- **The figure is a lower bound.** Work done outside the root's tree is not counted; emulators share one helper process that no figure includes. A phone and a Windows worker have no figure.
