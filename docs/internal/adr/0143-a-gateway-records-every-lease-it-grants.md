# 0143. A gateway records every lease it grants

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-23
- **Issue:** [#2840](https://github.com/callstackincubator/simlock/issues/2840). Messages, limits
  and test cases belong to its feature.
- **Narrows:** [ADR 0005][5] §6 (which leases keep a view), §8 (`worker remove` for a worker not
  seen since the start), §8a (the registry is the only state that survives a restart), §14, §30
  and decision 5 (nothing about a lease is stored, the index is rebuilt from reports), §16 (a
  generated id routes without gateway state), §22 (which events are republished), §27a (where a
  rebuilt lease's owner is read), §29 (a lost answer and the retry) and §34 (`release-all` finds
  its leases by the prefix); [0020][20] §2 (the routing table is only a cache) and its Consequence
  on two workers with one id; [0026][26] §5 (the index is empty after a gateway restart, so a
  lease it lacks is unreachable for 60 seconds, then unknown); [0074][74] §4 (live chosen ids are
  not stored, and an end missed while the gateway is down is not recorded); [0098][98] §3 (the
  index is empty until workers report); [0109][109] §1 and §2 (every missed event, and their
  order), §4 (what a cursor holds), its Consequence that no `lease-lost` goes out after a gateway
  restart, and its rejected alternative of keeping the index across one.
- **Leaves as they are:** ADR 0014, 0016, 0021, 0032, 0035, 0036, 0126 and 0135, and the
  proposed 0122 (PR #2384).
- **Builds on:** [0021][21] §1 (a dispatch carries the gateway's request id), and
  [0142][142], which proves who is speaking. Without 0142 the join token names the worker.

## Context

**Goal: a gateway knows its own leases at once after a restart, finds a lease whose answer was
lost, and holds a requester to its limit from the first request.**

ADR 0005 §14 kept lease state off the gateway: it reads its leases from each worker's list, by
the requester prefix `gw:<instance id>:`. Since then it got a `state.db` (ADR 0036), and it sends
its own request id with every dispatch. Workers name that id in `lease.granted` and
`lease.declined`, 0.12.0 included. Three record writes for a lease took 0.03 ms on an M3 Pro.

## Decision

1. **The gateway writes a record before it asks a worker for a lease.** Its key is the request
   and the worker. It holds the owner, requester, run id, platform and chosen lease id. The grant
   adds the worker's lease id, grant time and deadline, and each renew a new deadline, from the
   answer or a relayed `lease.renewed`. If a write fails, the gateway logs an error and goes on
   with the record in memory.
2. **A lost answer is found by the request id.** If the link drops or the gateway stops first,
   the record stays open. The worker's `lease.granted` with that request id, live or in the
   catch-up of ADR 0109, completes it: once, only from the worker that was asked, and before the
   relay cursor moves past the event. That event has no grant time or deadline, so both come
   from the worker's next report, and a handover waits for them.
3. **An open record holds nothing**, so the caller can ask again at once. A found lease belongs to
   its owner, as after a lost answer today. But if the requester got another lease meanwhile that
   leaves no room, or the chosen id is in use, the newer lease stays. The gateway releases the
   found one, and does not note its chosen id as ended.
4. **A reported lease is the gateway's if a record names that worker and lease id.** Who it
   belongs to is read from the record; its device, last use and deadline from the worker.
5. **Any other lease with the gateway's prefix is `unverified`.** Operators and viewers see it
   marked so, and the gateway logs it once. It is not managed through the gateway: it ends at its
   TTL, by `simlock release` on the worker, or is recorded with the command in 8. The mark waits
   for two full reports in a row. It is not set while an open record has the same worker and
   requester, or for a lease the gateway just saw end.
6. **A record ends** when the worker refuses the request, when the gateway gives a grant back
   (another id than asked for, or an id already taken), and with its lease: a relayed end, a
   release, `UNKNOWN_LEASE`, or two full reports without it. A passed deadline alone ends nothing,
   since a renew may have been missed. If the worker stays away, its records go 24 hours after
   the last of their deadline, the gateway's start and the worker's last report. An open record
   goes 24 hours after the TTL asked for.
7. **A worker that is away stops blocking its requesters** at the deadline, or when an operator
   removes it:

| Worker | Counts toward `lease.maxPerRequester`, and holds its chosen id | In its owner's list |
| --- | --- | --- |
| Connected, has reported | Yes | Yes |
| Disconnected | Until its last known deadline | Yes, as today |
| Not seen since the gateway started | Until its last known deadline | Once it reports; until then calls on it answer `WORKER_UNREACHABLE` |
| Removed with `worker remove`, also one not seen since the start | No, at once | No |

   If a removed worker comes back, its records count again. Where a newer lease took the chosen
   id meanwhile, the newer one keeps it and the gateway releases the older.
8. **Leases without a record are recorded once, on two occasions.** At its first start on this
   release the gateway notes which workers have joined it, and each joined worker's leases are
   recorded once, from its first full report. After a restored or lost `state.db`, an operator
   asks for the same with `simlock worker record-leases <worker>`. A worker's turn is used up in
   the same commit as its records. At the upgrade a turn not used within 24 hours, or
   `lease.maxTtlMs` if longer, lapses: nobody could renew through the gateway for that long.
9. **A relayed event's name must be on a list**: the names in the event catalog that a worker can
   emit, 60 of 68 now, and any the last release still used. The list is data beside the catalog. A
   new event is added to it in the same change, and a repository test holds the two together. The
   protocol version does not move for it. Another name is dropped, logged once per worker, and
   counted in `worker list` and the console. Payloads are not checked as a whole: each reader
   checks the fields it uses, and an alert prints `unknown` for one it cannot use.
10. **An event keeps its worker's time**, as ADR 0014 §2 says. Three things limit what a
    wrong clock does to the catch-up, and make it easy to find:
    - A cursor's time is never later than the gateway's clock when it was written. If the event
      was stamped later than that, the next catch-up reads back to the cursor's time, not to the
      event's id, and skips the ids the history holds.
    - Missed events from one run of a worker go out by their `seq`, not by time.
    - If live events arrive stamped more than a minute off, the gateway logs it once, and
      `worker list` and the console show the difference.

### Restarts, losses and moves

| What happens | Records (this ADR) | Rejected: a signature stored with the lease |
| --- | --- | --- |
| Gateway restart | Known at once | Known when the worker reports |
| A grant whose answer was lost | Found by request id | Known when the worker reports |
| `state.db` restored | Leases from before the backup are known, also if renewed since: their worker reports them before their records can go. Later ones are unverified until the command in 8 | All known, nothing to do |
| `state.db` lost | All unverified until that command. Token owners are gone with their tokens; callers on the gateway's own socket and people behind a sign-in proxy are not | The same if the key was in it; all known if the key was kept elsewhere |
| Gateway put back to an older release | It refuses the newer `state.db`, as today. With an older copy it runs as before, and the next upgrade records leases once again | It ignores the signatures |
| Two workers with one chosen id | The newer record | Needs a rule |
| `release-all`, `release-run` | The recorded leases, each on its worker | The leases with a valid signature |
| A 0.12.0 worker | Works | Works if the signature travels inside `owner`, which such a worker stores as sent; a field of its own would be refused |

The new table comes with a new version of one the gateway has, so an older release refuses the
file instead of running beside records it does not know.

### What it does not protect

- **What a worker says about itself**: its devices, capacity, health, held times and incidents,
  whether its lease still runs, and the content and time of its events. A gateway cannot check
  these. They stand under the worker's name and touch only its own leases, its figures and the
  requests sent to it. `worker drain` stops those requests.
- **The one recording of 8**, which takes the worker's report as it is.
- **A clock set back to before the cursor's time.** Events stamped earlier are not caught up.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| Agents | After a gateway restart the requester limit holds at once, for a worker that is still away until the lease's deadline. A call with a chosen id answers `WORKER_UNREACHABLE`, not `UNKNOWN_LEASE`, until the worker is back. Who is connected again gets `lease-lost` for a lease that ended meanwhile. A found lease is released if its caller got another meanwhile that leaves no room for it, or that has its chosen id | Yes; leases live on through the upgrade |
| Operators and viewers | `unverified` on a lease; dropped events and a clock difference on a worker; `worker remove` also works for a worker not seen since the start | Yes, added fields |
| Who restores a gateway backup | Leases granted since are unverified: their agents get `UNKNOWN_LEASE`, and `release-all` skips them. Run `worker record-leases` for each worker first. Without it, a retry with the same chosen id can answer `LEASE_ID_TAKEN` until that lease ends | No, the command |
| Who reads events | A new event name from a worker newer than its gateway, at the same protocol, does not arrive until the gateway is updated. After a clock was wrong, missed events do arrive, with their own times | Yes |
| Webhook receivers | Which events are sent stays the same: a destination takes only the listed alert events. Slack messages print `unknown` for a missing field | Yes |
| Who reads usage reports | Nothing in how figures are computed. Ends that a wrong clock hid are counted | Past figures stay |
| Agents on a worker's own machine | Nothing | |

## Order of work

First the records, with 7 and 8. Then the mark, the event list and the catch-up; the added fields
and the command share one protocol change with [ADR 0142][142], which updates the gateway first.

## Consequences

If a worker's history lacks a grant whose answer was lost, that lease is unverified until it
ends. **Not proven:** the flow end to end.

## Alternatives

- **A signature stored with the lease.** Better after a restored `state.db`, where it needs no
  command. But it knows nothing until a worker reports, so the limit does not hold at once. It
  needs a key to keep and a rule for ended leases. **Both** adds that one case for a second mechanism.
- **Record only at the grant.** One write less, but a lost answer has no record.
- **An open record counts toward the limit.** A worker that stops during a request would then keep
  its requester from asking again for up to a TTL.
- **Forward unknown names, marked.** Every reader must know the mark.
- **A schema for every payload.** 60 to keep, and a wrong one drops real events.
- **Limit an event to a minute ahead of the gateway.** Lists stay in order, but with a worker 10
  minutes ahead and a catch-up in between, a lease held for 30 minutes counts as 39, and one of 8
  as 1. A gateway whose own clock is behind would change the times of every worker.
- **Both times on every event.** ADR 0014 rejected it: every reader has to choose one.

[5]: 0005-gateway-and-worker-modes.md
[20]: 0020-a-requester-may-choose-its-lease-id.md
[21]: 0021-a-gateway-dispatch-is-a-probe-and-names-its-fleet-request.md
[26]: 0026-agent-device-through-a-gateway-relays-over-the-uplink.md
[74]: 0074-an-admission-command-ranks-or-refuses-a-gateway-request-and-an-ended-chosen-lease-id-is-remembered.md
[98]: 0098-a-lease-owner-hands-one-lease-to-an-agent-with-a-credential-that-dies-with-it.md
[109]: 0109-a-gateway-catches-up-a-workers-missed-events-when-its-uplink-opens.md
[142]: 0142-a-worker-and-its-gateway-prove-who-they-are-with-keys-on-every-connect.md
