# 0139. A command run through device.exec ends with its lease

- **Status:** Accepted
- **Date:** 2026-12-22
- **Issue:** none; direct work the maintainer asked for and accepted in the
  session.
- **Narrows:** [ADR 0047](0047-device-exec-fills-in-the-leases-device.md)
  §6: a release or a session's end during a command still goes ahead, but
  the command no longer runs on to its exit or `exec.timeoutMs`. That
  `run_on_device` does not queue stands.
- **Depends on:** [ADR 0024](0024-leasing-calls-lease-end-participants-before-reclaim.md)
  (the lease-end port) and [ADR 0005](0005-gateway-and-worker-modes.md)
  §19e (the time limit, unchanged).

## Context

`device.exec` checks its caller once, when the command starts. A lease that
ended while the command ran left it running for up to `exec.timeoutMs`, ten
minutes by default. A virtual device is deleted at the end of its lease, so
the command failed late and without a reason. A physical device is granted
again, so the command could go on acting on the next holder's phone.

The screen stream, the input sockets and the tunnels of a lease already end
with it, through the lease-end port. A command was the one use of a device
that did not.

## Decision

1. **The end of a lease stops its commands.** The daemon keeps every running
   `device.exec` and takes part in the lease end. Whatever the reason, each
   command of that lease gets SIGTERM, and SIGKILL after the ten seconds a
   timed-out command gets. The signal goes to the command's process group,
   and what a stopped command leaves of its group is killed when it exits.
   A command still being resolved never starts.
2. **The reclaim waits for them**, for those ten seconds and the few more a
   killed process may take to be collected, and no longer.
3. **`nuke` and a daemon's stop stop commands too, faster.** They do not
   wait for participants (ADR 0024 §2), so the SIGKILL follows after one
   second. A stop ends no lease, but it stops the commands of every lease
   and waits for them: a command that outlived its daemon would have nobody
   left to end it with its lease.
4. **The caller is told.** The command ends with `EXEC_LEASE_ENDED`, which
   names the lease and why it ended. A command that ended before its lease
   keeps its exit code, and one its time limit already stopped keeps
   `EXEC_TIMEOUT`. A gateway relays the code and puts its own lease id in.
   At a daemon's stop only a caller on the local socket is answered,
   `DAEMON_STOPPING`: an HTTP or session caller's connection is closed
   first, and a gateway's caller gets `WORKER_UNREACHABLE`.
5. **A dropped connection still stops nothing.** A CI client may lose its
   connection while the command should finish.

```mermaid
sequenceDiagram
  participant C as caller
  participant D as daemon
  participant P as command
  participant L as leasing
  C->>D: device.exec
  D->>P: start
  L->>L: commit: lease ended, device reclaiming
  L->>D: lease ended (reason)
  D->>P: SIGTERM
  alt exits in time
    P-->>D: exit
  else still running after 10 s
    D->>P: SIGKILL
  end
  D-->>C: EXEC_LEASE_ENDED
  D-->>L: done
  L->>L: reclaim the device
```

## Consequences

- A long command needs a lease that lives as long: renew it while the
  command runs.
- A new error code changes the contract, so the protocol version moves. A
  gateway serves workers one release older (ADR 0126); such a worker still
  lets a command run on.
- `simlock simctl` and `simlock adb` on the worker's own machine run in the
  caller's process, not the daemon's, and are not stopped.
- A daemon that crashes stops nothing: its commands run on to their own end.

## Alternatives

- **Check the lease again on each chunk of output.** Rejected: a silent
  command is never checked.
- **Stop the command when its caller disconnects.** Rejected: it ends work
  that should finish, and a caller that stays connected past its lease is
  still not covered.
- **Let the command finish and hold the device until then**, as agent-device
  does (ADR 0024). Rejected: a holder could keep a device for ten minutes
  past its lease, and the next one waits.
- **SIGKILL at once.** Rejected: `simctl io recordVideo` and tools like it
  need a moment to clean up.
