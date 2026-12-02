# 0101. The warm pool is off by default and deprecated, and leasing serves every waiting request

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-02
- **Issue:** [#2033](https://github.com/callstackincubator/simlock/issues/2033). The warning text, the cases and the code paths are in the feature's design tables.
- **Narrows:** [ADR 0038](0038-the-warm-pool-learns-its-kinds-from-leases-and-boots-for-every-queued-request.md)
  §1 ("with no configuration, a worker learns": now only a worker that sets
  `warmPool.enabled: true` learns) and §6 (with the pool off, leasing serves
  the whole line; with it on, the pool still does).
  [ADR 0017](0017-the-warm-pool-is-a-module-beside-the-lease-transaction.md),
  [0050](0050-an-operator-can-forget-a-learned-warm-kind.md),
  [0051](0051-configured-warm-targets-come-first-and-learning-can-be-turned-off.md),
  [0062](0062-the-warm-pool-learns-a-baseline-after-repeated-leases-and-follows-its-newest-version.md),
  [0069](0069-a-learned-kind-keeps-one-ready-copy-while-its-copies-are-leased.md)
  and the rest of 0038 bind only a worker that turns the pool on, until the
  release that removes it. [ADR 0068](0068-a-worker-pauses-warming-and-new-devices-under-host-memory-pressure.md)
  is unchanged: its `warming-paused` step also holds back a seed settle, so
  it keeps a job with the pool off.
- **Depends on:** [ADR 0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md),
  [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md):
  a cold lease is a copy of a settled seed.

## Context

ADR 0038 turned the pool on for every worker when a cold lease paid a
factory first boot of 40 to 60 s. Since every virtual device is a copy of a
settled seed, a cold lease takes about 8 s on Android and about 28 s on iOS.
The measurements, taken 2026-12-02 at `af8054f53`, are in the issue.

The pool now costs more than it saves. It boots devices nobody asked for,
which confuses people watching a worker and loads the machine. In the same
runs, 7 leases caused 18 boots with the pool on. A spare is ready 1.5 to
2 minutes after a grant, so leases closer together than that are cold
anyway. Under memory pressure the pool shut a learned kind down and booted
it again, four times in 8 minutes. And it is about 2,500 source lines and
5,800 test lines, with 7 ADRs and 4 e2e files to keep true.

The pool does one job besides warming: serving the waiting line. Only the
first waiting virtual request plans its own device in leasing. The pool
creates or boots devices for the requests behind it (0038 §6). With the pool
off, waiting requests are served one at a time, and each waits for the one
ahead of it to be granted, a full cold boot on iOS.

```mermaid
flowchart LR
  subgraph Today
    Q1[3 requests waiting] --> H1[first: leasing plans]
    Q1 --> P1[2nd, 3rd: the pool creates]
    P1 -. pool off .-> S1[2nd, 3rd: wait for the first's grant]
  end
  subgraph After
    Q2[3 requests waiting] --> H2[each plans in line order,<br/>as capacity allows]
  end
```

## Decision

### 1. The pool is off unless a worker turns it on

`warmPool.enabled` defaults to `false`. A worker that sets it `true` keeps
today's pool, learned kinds and configured targets included, unchanged,
until the release that removes it.

A worker whose config sets `warmPool.targets` and does not set
`warmPool.enabled` logs one warning at start that the targets are ignored
and how to keep them. That is the only runtime signal. Every other change
is announced in the changelog and on the website.

### 2. The whole pool is deprecated, for removal one release later

The pool, its config keys (all of `warmPool.*` but `warmPool.quarantine`), `simlock warm forget`, `status.get`'s
`warmPool` block, `warm-pool.target-missed`, the doctor's
`warm-pool-target-unreachable` finding and the console's Warm pool tab are
deprecated in the release that ships this. They are removed in the release
after it, by a feature of its own.

These stay, because they are not the pool's:

- `warmPool.quarantine.*`: the retry rule of every quarantined device,
  physical included.
- `memoryPressure.pauseWarming` and its `warming-paused` step: a seed
  settle waits at that step too.
- The `warm` and `booted` lease sources: `warm` is a grant of a device that
  was already booted, every physical lease included.
- The gateway's `warm-hit` rank: the one rank a physical request goes
  through.

### 3. Leasing serves every waiting request, in line order

With the pool off, every waiting virtual request plans its own device, oldest first, each one
under the lock and against the capacity left by the ones before it. A
request that capacity refuses waits with its own reason. One behind it that
fits may be served first: a slim or Android request behind an iOS one
waiting for RAM, for example. That is what the pool does for waiting
requests today. A `noWait` request is still refused
`behind-earlier-request` while any virtual request waits, so a gateway's
dispatch does not overtake a worker's local line. Physical requests are
unchanged.

A request that arrives while others wait plans at once against the
capacity left, and joins the back of the line only when refused.

With the pool turned on, leasing keeps today's rule: only the first
waiting request plans, and the pool serves the rest (ADR 0038 §6). The pool
reserves capacity for a waiting request and registers its device only once
the copy is made, so a request that planned beside it would get a second
device. The removal of the pool removes this case.

## Consequences

- A worker boots only what was asked for, plus a seed settle. A lease of a
  kind used a minute ago pays a cold boot: about 8 s on Android and about
  28 s on iOS.
- A burst of waiting requests starts as many creations at once as capacity
  allows. Today's pool limited them with `warmPool.maxConcurrentBoots`,
  and a request that arrives while nothing waits was never limited. Leasing
  adds no limit of its own.
- A waiting request lists its own capacity reason instead of "Behind an
  earlier request".
- A worker that set only `warmPool.targets` stops keeping spares after the
  upgrade. The start warning says so.
- With the pool turned on, the boot and shutdown loop under memory
  pressure stays. It is a known gap of a deprecated module.
- The open work that builds on the pool (#1137, #1143 to #1146, #1555 and
  the ADR PR #1139) is closed.

## Alternatives rejected

- **Remove the pool now.** A worker that turns it on would lose it with no
  release in between to notice.
- **Warn at start for every `warmPool.*` key, with a doctor finding and a
  console notice.** The maintainer chose the changelog and the website,
  plus the one warning that keeps a targets-only config from losing its
  spares without a word.
- **Setting `warmPool.targets` turns the pool on.** One more case to load
  and to take out again at removal.
- **Leave the waiting line to the head.** Waiting requests would be served
  one cold boot at a time.
- **Serve the line strictly in order: a request plans only when every one
  ahead of it is already being served.** Fairer to a large request, but an
  iOS request would wait behind an Android one for capacity it does not
  need, which the pool does not make it do today.
