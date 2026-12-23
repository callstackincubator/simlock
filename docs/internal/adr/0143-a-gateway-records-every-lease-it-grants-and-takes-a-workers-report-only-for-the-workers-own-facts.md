# 0143. A gateway records every lease it grants, and takes a worker's report only for the worker's own facts

- **Status:** Proposed
- **Date:** 2026-12-23
- **Issue:** none yet. Messages, limits and test cases belong to the feature that follows.
- **Narrows:** [ADR 0005][5] §6 (which leases keep a view), §14 and §30 (the index is rebuilt
  from reports, nothing about a lease is stored), §22 (which events are republished), §27a
  (the owner comes back from the worker) and decision 5 ("Leases need no gateway state");
  [0014][14] §2 (a relayed event keeps the worker's `timestamp`), §6 (`workerId` is the only
  mark) and its Consequence that a gateway does not correct a clock; [0020][20] §2 (the
  routing table is only a cache) and its Consequence that the first reported id wins;
  [0021][21] §5 and [0032][32] §2 (held time by the worker's clock); [0074][74] §4 (live
  chosen ids are not stored, and an end missed while the gateway is down is not recorded);
  [0098][98] §3 (the index is empty until workers report); [0109][109] §1, §2 (every missed
  event) and §4 (the time in a cursor).
- **Leaves as they are:** ADR 0016, 0035, 0036, 0126 and 0135, and the proposed 0122 (PR #2384).
- **Builds on:** [0021][21] §1 (a dispatch carries the gateway's request id), and the proposed
  0142 (PR #2815), which proves who is speaking. Without 0142 the join token names the worker.

## Context

**Goal: the lease index holds only leases the gateway granted, and the fleet's history holds
only events a worker can author, at times that make sense.**

ADR 0005 §14 kept lease state off the gateway: it finds its leases in each worker's list by
the requester prefix `gw:<instance id>:`. Since then the gateway got a `state.db` (ADR 0036),
and it already sends its own request id with every dispatch. The worker names that id in
`lease.granted` and `lease.declined`, release 0.12.0 included.

Measured with Node 24 on an M3 Pro, in a temp folder: the three record writes of one lease take
0.03 ms, reading 1,000 records at a start 0.5 ms. A page of 500 events (161 kB) takes 0.31 ms to
parse and check as an envelope; checking the names adds 0.005 ms, payload schemas 0.07 ms.

## Decision

1. **The gateway writes a record before it asks a worker for a lease.** It lives in the
   gateway's `state.db` and holds the request id, worker, owner, requester, run id, platform
   and chosen lease id. The grant adds the worker's lease id, the grant time and the deadline.
   A refusal deletes the record. If a write fails, the gateway logs an error and goes on with
   the record in memory; such a lease is unverified after a restart.
2. **A lost answer is found again by the request id.** If the link drops or the gateway stops
   before the answer, the record stays open. The worker's `lease.granted` with that request id
   completes it, live or in the catch-up of ADR 0109. Only the worker that was asked can
   complete it, once, and only with the chosen id if there was one. A record nobody completes
   goes a day after the TTL asked for has passed.
3. **A reported lease counts only if a record names that worker and that lease id.** Owner,
   requester, run id, platform and chosen id then come from the record. The device, last use
   and a renewed deadline (taken as at most `lease.maxTtlMs` away) come from the worker.
4. **A lease that carries the gateway's prefix but has no record is unverified.** Operators and
   viewers see it with its worker, marked `unverified`, and the gateway logs it once. It counts
   for no requester, is in no agent's list, holds no chosen id, and is not renewed, released
   or routed to. It still takes up its device. It ends at its TTL, or by `simlock release` on
   the worker.
5. **A record ends with its lease**: a relayed end, a release, an `UNKNOWN_LEASE` from its
   worker, or two full reports without it, as today. It outlives a disconnect and a removed
   view, so a worker that comes back finds its leases known. It goes once its last deadline
   has passed and its worker's view is gone.
6. **A worker may author the names on a list**: the event catalog, 68 names now, minus the
   eight only a gateway authors, plus any name the last release still used (ADR 0126). Any
   other is dropped, with one log line per worker and name, and a count on the worker in
   `worker list` and the console. From now on a new name moves the protocol version. A worker
   with a newer protocol than its gateway sends it no events anyway (ADR 0005 §31), so the
   list costs such a fleet nothing.
7. **A payload is not checked as a whole.** Each reader checks the fields it uses, as usage
   figures do, and an alert prints `unknown` for a field it cannot use.
8. **An event is stored at most one minute ahead of the gateway's clock.** A later time becomes
   that limit, and the payload gets `workerTimestamp` with the worker's own time. An older time
   is never changed: a catch-up brings events that are days old. The cursor keeps the limited
   time. After a limited event, a catch-up looks by time and skips ids the history holds.

### What a worker reports, and what the gateway goes by

| Report | Goes by |
| --- | --- |
| That a lease exists; its owner, requester, run id, chosen id | The record |
| That its own lease ended or was renewed | The worker, for its own leases only |
| Devices, capacity, load, catalog, components, tags, baselines, health | The worker. Fields have size limits; a wrong figure draws requests to that worker or keeps them away |
| The relayed refusal of a call | The worker, for that call. A lease request goes to another worker or ends with that answer |
| Event names, times and cursors | The list, the limit and the gateway's own cursor. The worker's id is always added by the gateway |
| Requests, waits and requesters in usage figures | The gateway's own events, as today |
| Held time, device use, boots and incidents in usage figures; `device.*` alerts | The worker, under its name and in the fleet's total |

### Restarts, losses and moves

| What happens | Records (this ADR) | A signature carried by the lease |
| --- | --- | --- |
| Gateway restart | Known at once, a handover credential included | Known when the worker reports |
| A grant whose answer was lost | Found by request id | Known when the worker reports |
| `state.db` lost | All unverified. Its tokens are lost with it, so only people behind a sign-in proxy could still use theirs | Same, if the key was in it |
| `state.db` restored | Leases granted since are unverified and end within their TTL. A record whose lease has ended goes after two reports | All known |
| Gateway put back to an older release | It refuses the newer `state.db`, as today. With an older copy it runs as before, and the next upgrade runs the exception below again | Same |
| Worker removed from the list, then back | Known until its leases' deadlines | Known |
| Worker moved to another gateway | There its leases carry another gateway's prefix: they show as the worker's own, as today | Same |
| Two workers with one chosen id | The recorded one | Needs a rule |
| A lease handed over | Same owner, same record | Same |
| `release-all`, `release-run` | Exactly the recorded leases, each on its worker | The reported ones |
| A worker one release older | Works | The older worker refuses the new field, so records are needed as well |

### The upgrade

Each renew sets a new deadline, at most `lease.maxTtlMs` (4 hours by default) away, and a lease
may be renewed for ever. So waiting for the old ones to end has no end. Each is recorded once:

- At its first start on this release, the gateway writes down which workers have joined it.
- From each of them it records the prefixed leases in the first full report, once. From then on
  they are ordinary records.
- The exception ends for all after 24 hours, or `lease.maxTtlMs` if that is longer. A worker
  away for that long had nobody renewing its leases through the gateway, so they have ended.
  A worker that joins later gets no exception.

A 0.12.0 worker needs no change. The new table comes with a new version of one the gateway has,
so an older release refuses the file instead of running beside records it does not know.

### What it does not protect

- **What a worker says about itself.** It can misstate its devices, capacity, health, held time
  and incidents, or whether a lease it was given still runs. The gateway cannot look. This
  reaches its own leases, its figures and the requests sent to it; `worker drain` stops those.
- **A listed event with wrong content or a time in the past**, stored under the worker's name,
  and a gateway whose own clock is wrong.
- **The one report at the upgrade**, which is taken as the worker gives it.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| Agents | After a gateway restart the requester limit holds at once, and a chosen id answers `WORKER_UNREACHABLE`, not `UNKNOWN_LEASE`, until its worker reports. After a restored `state.db`, a lease granted since the backup answers `UNKNOWN_LEASE`: ask for a new one | Yes; leases live on through the upgrade |
| Operators and viewers | `unverified` on a lease, a count of dropped events on a worker. A chosen id whose lease ended while the gateway was down is refused there too | Yes, added fields |
| Who restores a gateway backup | Leases granted since stay on their devices until their TTL | No: wait, or release them on the worker |
| Who reads events or the console's event list | A name not on the list does not arrive. An event over a minute ahead has another `timestamp` than on its worker, the same `id`, and `workerTimestamp`. `events --since` finds it by the new time | Stored events are not rewritten |
| Webhook receivers | The same limited time. Slack messages print `unknown` for a missing field | Yes |
| Who reads usage reports | On a worker more than a minute ahead, a catch-up can shorten held times. Nothing else moves | Past figures stay |
| Agents on a worker's own machine | Nothing: neither their leases nor the worker's own events change | |

## Order of work

First the records, with the exception for older leases. Then the unverified mark, the event
list and the time limit, whose added fields share one protocol change with ADR 0142.

## Consequences

A caller whose answer was lost still gets `WORKER_UNREACHABLE`; the lease is found as theirs. If
the worker's history lacks the grant, it is unverified until it ends. **Not proven:** the flow
end to end, and clock drift in real fleets. We expect synced clocks to differ by under a second,
and one that never syncs by a few seconds a day.

## Alternatives

- **A signature on each lease, reported back.** Better only after a restored `state.db`. It needs
  a key, a new field, a rule for ended leases, and records anyway for older workers. **Both**
  costs both and adds only that one case.
- **Record only at the grant.** One write less, but a lost answer has no record.
- **Old leases only if the gateway's history shows the grant.** History keeps 7 days and no
  owner, so a long-renewed lease would be cut off.
- **Forward unknown names, marked.** Every reader must know the mark.
- **A schema for every payload.** Quick to run, but 60 to keep; a wrong one drops real events.
- **Limit times both ways, by 5 minutes.** In a trial it moved 114 of 120 events of a two-hour
  catch-up that were stamped correctly. **Setting late times to "now"** put events out of order.
- **Keep the worker's time and add the gateway's to every event.** ADR 0014 rejected it: every
  reader has to choose one. Order, `--since` and retention would each need the second.

[5]: 0005-gateway-and-worker-modes.md
[14]: 0014-an-event-has-one-id-minted-where-the-fact-happened.md
[20]: 0020-a-requester-may-choose-its-lease-id.md
[21]: 0021-a-gateway-dispatch-is-a-probe-and-names-its-fleet-request.md
[32]: 0032-the-event-history-is-a-sqlite-database-with-projections-beside-it.md
[74]: 0074-an-admission-command-ranks-or-refuses-a-gateway-request-and-an-ended-chosen-lease-id-is-remembered.md
[98]: 0098-a-lease-owner-hands-one-lease-to-an-agent-with-a-credential-that-dies-with-it.md
[109]: 0109-a-gateway-catches-up-a-workers-missed-events-when-its-uplink-opens.md
