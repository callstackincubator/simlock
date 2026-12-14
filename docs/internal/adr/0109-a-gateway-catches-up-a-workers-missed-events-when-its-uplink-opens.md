# 0109. A gateway catches up a worker's missed events when its uplink opens

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-07
- **Issue:** [#2186](https://github.com/callstackincubator/simlock/issues/2186) (from bug [#2156](https://github.com/callstackincubator/simlock/issues/2156))
- **Narrows:** [ADR 0005](0005-gateway-and-worker-modes.md) requirement 7
  (the calls a gateway makes on connect) and requirement 22 (a gateway
  relays a worker's events as they happen). Keeps [ADR
  0032](0032-the-event-history-is-a-sqlite-database-with-projections-beside-it.md)
  §6 as written: no message is added between gateway and worker, and a
  worker's chart rows still show a gap while it was disconnected.
  Narrows [ADR 0035](0035-a-gateway-sends-chosen-fleet-events-to-webhook-destinations.md)
  §1, §3 and §4: the alerts module also subscribes to `worker.connected`
  when no destination lists it, and an alert destination is not sent a
  worker event stamped before that worker's latest connect. §3's reason for
  leaving out two startup events (no replay) no longer holds: a worker emits
  them after its convergence, usually after the gateway's `worker.connected`
  and so not reliably covered by §6's skip rule, and the replay relays them.
  An alert never sends them, because they are not in the fixed list.

## Context

A gateway hears a worker's events only through `events.subscribe`, live.
Whatever the worker emits while the uplink is down, while the gateway is
stopped, or while a starting worker has not yet answered its parked
subscription, never reaches the gateway.

The gateway's history counts a lease as held from a relayed
`lease.granted` until a relayed `lease.released` or `lease.expired`. A
lost end leaves the lease counted for good: the console's **Leases held**
chart keeps a floor (17 on one fleet) while every worker holds nothing,
until `metrics.retention` prunes the row 90 days later. A rebuild replays
the same events, so it brings the rows back. The lease index converges
from snapshots, but nothing it does reaches the events table.

Every worker already keeps its events in its own history (7 days or
256 MB by default) and answers `events.replay` in pages, newest first.

```mermaid
sequenceDiagram
  participant W as Worker
  participant G as Gateway
  W->>W: lease ends (uplink down)
  Note over W: lease.released kept in the worker's history
  W->>G: uplink opens, events.subscribe
  Note over G: today: the end is never sent
  G->>W: events.replay pages back to the cursor the gateway kept for W
  W-->>G: the missed events
  G->>G: republish oldest first, then the live pushes held meanwhile
```

## Decision

1. **On every connect, a gateway asks the worker for what it missed.**
   After `events.subscribe` answers, and before the first full read of the
   worker's view, the gateway pages the worker's `events.replay` back to
   that worker's cursor, the newest event it relayed from it, and republishes
   the missed events oldest first, through the same relay as a live one:
   the same names refused, the worker's `id`, `timestamp`, name and
   `module` kept, `workerId` added.
2. **Every missed event, not only lease events.** The relay has one rule
   for which names cross, live or caught up, so the gateway's event log
   and history hold the worker's whole story.
3. **Live pushes wait for the catch-up.** Pushes that arrive from the
   moment the gateway subscribes until the catch-up ends are held and
   republished after it, minus the ids it already republished, so a newer
   fact never lands before an older one, and none moves the cursor past
   the events still missing.
4. **The cursor is kept in `state.db`; no cursor, no catch-up.** Each
   republished event, live or caught up, records its worker's cursor (the
   event's id and timestamp) in the gateway's `state.db`, which no prune
   touches. The row is written only while the gateway's history is
   writing, so a restart after a failed history write fetches what the
   history missed. The event history keeps events for 7 days but held lease rows
   for 90, so a cursor read from the history alone would be lost for a
   worker that relayed nothing for a week, and its stale leases would stay
   counted. Only when `state.db` holds no cursor for the worker (the first
   start after this ships) does the gateway read it from its history. A
   worker with neither (a first join) is relayed live only, as today. A
   gateway never imports a worker's past from before it knew the worker.
5. **Caught-up events end leases at their real time, but count on the
   charts from the reconnect.** The history records each end with the
   worker's timestamp, so held time is exact. A chart level a caught-up
   event sets counts from the moment the worker reconnected, so the
   disconnected stretch still reads as no data (ADR 0032 §6). The rule is
   read from the events alone, so a rebuild gives the same rows.
6. **Alerts skip events from before the reconnect.** An alert destination is not sent a
   relayed event stamped before its worker's latest `worker.connected`, the
   same line the charts draw. A days-old pressure or failure sent as new
   would mislead, and would push real alerts out of a destination's queue.
   The event is still in the history and on the event stream. To draw the
   line, the alerts module subscribes to `worker.connected` whether or not a
   destination lists it, and sends it only when one does.
7. **The catch-up is bounded and never stalls the link.** Each page is
   one bounded call; the number of pages has a cap; a failed page ends
   the catch-up with what it has. Missed events are republished in batches,
   so a long catch-up does not stop the gateway. Limits and messages are in the feature's
   design tables.

Shapes, limits, log lines and state are in the design tables of
[#2186](https://github.com/callstackincubator/simlock/issues/2186).

## Consequences

- The gateway's `held_leases`, request rows and **Leases held** chart
  converge after a worker disconnect, a worker restart or a gateway
  restart, and a rebuild does not bring back ended leases.
- The owner of a gateway lease that ended while its worker was away gets
  its `lease-lost` push late, at reconnect, with the worker's real reason.
  Today they get none. An owner whose lease still stands gets the crash and
  recovery notices it missed the same way; a notice carries no time, so an
  old crash looks new. After a gateway restart no push goes out: the
  gateway's lease index lives in memory, and the owner's session ended
  with the gateway. The figures and the history are still right.
- The gateway writes one `state.db` row for each event it relays. A failed
  write is logged, and the next event writes again.
- A worker whose clock is behind the gateway's can have a real alert
  skipped in the first moments after it connects.
- After a long outage, `simlock events --follow` on the gateway shows a
  burst of older events, each with its real timestamp.
- A catch-up reaches back only as far as the worker's history. A gap
  longer than that, or than the page cap, stays lost, as all of it is
  today, and the gateway logs it.
- Rows that are already stale when this ships stay until
  `metrics.retention` prunes them. The release note gives the workaround.

## Alternatives considered

- **A gateway event when a worker's snapshot no longer lists a lease.**
  Rejected: a new public event; the end time is when the gateway noticed,
  not when the lease ended, so held time is overstated; it carries no
  reason; and the gateway's event log still misses the worker's events.
- **Both a catch-up and that reconcile event as a backstop.** Rejected:
  two mechanisms and a public event, to cover only gaps past the worker's
  retention and rows already stale.
- **Catch up lease events only.** Rejected: a second relay rule to keep,
  and the fleet log keeps its gaps.
- **Fill the chart gap with the caught-up levels.** Rejected: the fleet
  total over that stretch would mix caught-up workers with ones still
  away, and after a gateway restart it would write rows for minutes the
  gateway was down.
- **Read the cursor from the event history only.** Rejected: the history
  forgets a quiet worker's events after 7 days while its held lease rows
  stay for 90, so the catch-up would be skipped for exactly the leases it
  exists to end.
- **Send alerts for caught-up events, each with its real time.** Rejected:
  a destination keeps at most 100 waiting alerts, and a burst of old news
  pushes real ones out.
- **Keep the lease index across a gateway restart, so the push can go
  out.** Rejected: a larger change and more stored state, for an owner
  whose session already ended and whose next command already says no lease
  is held.
- **Clear held leases on `worker.disconnected`.** Rejected: a lease
  survives a disconnect, and the chart must keep counting it.
