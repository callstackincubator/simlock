# 0105. A slim lease may name the features it needs

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-04
- **Issue:** [#2100](https://github.com/callstackincubator/simlock/issues/2100) (request [#1688](https://github.com/callstackincubator/simlock/issues/1688)). The names, messages, bounds and cases are in the feature's design tables.
- **Narrows:** [ADR 0066](0066-a-slim-lease-may-keep-named-categories-running.md)
  §2 (the services a lease keeps on are its `except` categories' and its
  `needs` features'; a ready device is booted again only when the lease keeps
  on a service the worker turns off) and §3 (the one retry covers a `needs`
  boot too); [ADR 0060](0060-ios-slim-writes-launchd-overrides-while-the-simulator-is-shut-down.md)
  §1 (a needed service is written `false`); [ADR 0083](0083-a-worker-may-turn-single-slim-services-on-or-off-beside-its-categories.md)
  §2 (a needed service wins over `exclude`, as a kept category does) and §3
  (a needed service the worker turns off keeps ADR 0066's stricter readback,
  as `--except` does); [ADR 0060](0060-ios-slim-writes-launchd-overrides-while-the-simulator-is-shut-down.md)
  §2 and [ADR 0007](0007-a-lease-request-chooses-the-device-mode.md) §8 (for
  a needed service the worker turns off, a failed write, an unrunnable
  readback or the service read back disabled fails the boot where they grant
  `slim` or `full`; a met need still grants them).
- **Depends on:** ADR 0007, 0060, 0066, 0083.

## Context

A slim iOS simulator turns off whole categories of system services (ADR
0060). A lease that needs one of them keeps its whole category running with
`except` (ADR 0066): a test that needs push asks `--except store` and so also
keeps the App Store, StoreKit and Wallet services. The caller has to know which
category holds the service it uses.

simslim v0.15.0, which Simlock's service list follows, added a list of 27
*features* (`features.go`): a name a test author knows (`push`, `contacts`,
`storekit`), each mapped to the services it needs. Every one of those services
is already in Simlock's list, and the list itself did not change from v0.14.0.

In Simlock "capability" already means something a worker offers (the
`agent-device` module), which a lease asks for with `requires`, so the new
word is simslim's: a slim feature.

```mermaid
flowchart LR
  subgraph Before["ADR 0066"]
    A1["lease --except store"] --> A2["store's 14 services on"]
  end
  subgraph After["This ADR"]
    B1["lease --needs push"] --> B2["apsd on"]
    B3["lease --needs push --except web"] --> B4["apsd and web's services on"]
  end
```

## Decision

### 1. A lease may name slim features beside `except`

`lease.request` takes an optional `needs`: a list of slim feature names,
from simslim's list. `except` stays as it is. A lease may name both; a
service is kept on when either list asks for it.

The feature names are part of the contract, so an unknown name is refused on
every transport and through a gateway before anything is resolved. The
iOS driver keeps the map from name to services. A test holds the two lists
equal. Re-syncing simslim's list changes the contract, so it moves the
protocol version, and a gateway and its workers always know the same names.

### 2. A need that is already met is granted

A lease with `needs` is never refused because the device it gets already runs
the service: a `full` lease, a worker whose default is `full`, iOS below 18.5,
Android, a physical device, or a slim worker that does not turn the service
off. A full device runs every service. So a suite can send one `needs` list
on every lease, whatever mode or worker it lands on. This is where `needs`
differs from `except`, which refuses the cases where the device is not a slim
one the worker turns services off on (a `full` request or worker, Android, a
physical device) and grants `full` on iOS below 18.5 (ADR 0066 §2).

### 3. A needed service is written on, and one the worker turns off must read back on

On a slim boot the services of every needed feature are written `false`
(running), after the worker's categories, `exclude` and `include` are
applied: a need wins over `exclude`, as a kept category does.

A need whose service the worker's own list would turn off is treated as ADR
0066 §2 treats a kept category's services: a failed write, a readback that
cannot run, or the service read back disabled fails the boot, and ADR 0066
§3's one retry applies. The lease asked for the service, so it must not get
a device that may have it off. A met need adds no such check: its boot is
judged as a plain slim boot is, as §2 and §4 already take it without one.

### 4. A ready device is booted again only when the need changes it

A ready simulator was booted with the worker's own list. A lease whose
`needs` keep on no service that list turns off takes it as it is. A lease
that does keep one on (or that names `except`) has the device shut down,
written and booted again before the grant, as in ADR 0066 §2. The iOS driver
answers which case applies, since only it knows the services.

### 5. The device reports what the lease needed

A virtual device's record keeps the lease's `needs` as the request named it,
written in the grant commit, whatever mode the device has, since each need is
met. The lease reply's device, `list.get` and `status.get` report it beside
`except`. `lease.requested` carries the request's `needs`. A physical device
reports none: its record outlives the lease.

### 6. No routing change

A gateway forwards `needs` and routes no differently. Every worker knows the
same names (§1), and no worker refuses a need it meets (§2), so no worker has
to be left out.

## Consequences

- A test names the services it uses in its own words, and keeps less on
  than a whole category, so a slim simulator saves more.
- A suite's needs show in the lease record and the event history.
- A ready simulator is booted again for a lease whose needs change its
  list: the cost `except` already has (about 9 s on an idle Mac). With the
  warm pool off by default (ADR 0101) most leases boot a new copy anyway.
- Simlock follows a second simslim list, and each sync of it moves the
  protocol version.
- The agent-device front maps a `deviceNeeds` field to `needs`. agent-device
  itself must add the flag before its users can send it.

## Alternatives considered

- **Replace `except` with `needs`.** One word for one job, but a breaking
  change for every caller of `--except`. Rejected by the maintainer.
- **Call them capabilities**, the request's word. It clashes with worker
  capabilities, which a lease already asks for with `requires`.
- **Simlock's own feature list**, to add names such as `location`. A list
  to maintain alone; simslim's already maps every service Simlock turns off.
- **Refuse a met need, as `except` does.** Strict, but a suite would have to
  drop `needs` whenever it asks for `full` or lands on a full worker.
- **Turn more daemons off by default** (`routined`, `geod`, Watch pairing
  and others). Not in Simlock's or simslim's list and untested here; left
  out by the maintainer.
- **Turn a service on in the running simulator when a tool first needs it.**
  The live way ADR 0066 rejected: it missed 10 of 26 services, and load cut
  it short. Left for a later request.
- **Boot every ready device again for any `needs`**, as for `except`.
  Simpler, but a need the worker already meets would cost a boot for nothing.
