# 0126. A gateway serves workers one release older

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-15
- **Issue:** [#2433](https://github.com/callstackincubator/simlock/issues/2433)
- **Supersedes:** nothing. Narrows [ADR 0005](0005-gateway-and-worker-modes.md)
  §31 (a worker of the previous release is not `incompatible`), [ADR
  0009](0009-gateway-routing-is-a-list-of-stages.md) §5 (a request that
  holds a "cannot serve" refusal and has no worker left to try is
  rejected with it; requirement 4 below makes it wait instead, for a
  refusal by a worker on an older negotiated version, except a `noWait`
  request, which ends with that refusal) and the
  contract's rule that every bump moves `min` (a gateway keeps one
  release's range open towards its workers). Keeps [ADR
  0003](0003-one-typed-daemon-contract-behind-every-frontend.md) §6:
  the range widens only because a compatibility path is kept, and a CI
  lane proves it.

## Context

A gateway and a worker talk only when their protocol ranges overlap. Every
release so far moved `min` with `max` (0.10.0 speaks 116, 0.11.0 121), so
a worker one release behind its gateway is `incompatible` and gets no
leases. A fleet can only be updated all at once.

Systems that update fleets safely allow a bounded mix: Kubernetes lets a
kubelet trail its API server, never lead it; Elasticsearch runs two
versions side by side during a rolling upgrade. The coordinator goes
first and carries the compatibility.

What breaks, read from the last eight bumps: most add an optional output
field, which a newer gateway reads from an older worker without harm. The
risk is the other direction: a newer gateway sending an input field an
older worker refuses (`.strict()` inputs), or reading an answer that lacks
a field it now requires.

```mermaid
flowchart LR
  subgraph Today
    G1[gateway 0.12] -. incompatible .- W1[worker 0.11]
  end
  subgraph After
    G2[gateway 0.12] -->|speaks 0.11's protocol| W2[worker 0.11]
    G2 --> W3[worker 0.12]
  end
```

## Decision

1. **One release back, gateway side only.** A gateway's hello to its
   workers offers its own range widened down to the last release's
   range. A worker keeps its own range, so a worker never serves a
   gateway older than itself, and a gateway's own clients still meet its
   own range.
2. **The last release is recorded in the repository.** After each
   release is tagged, the release workflow commits that release's version
   and range to main, with the oldest release that speaks the same range:
   a release that keeps the range keeps the oldest. The release itself is
   built with the record of the release before it.
3. **The package says which workers it serves.** Each release publishes
   the oldest worker release its gateway serves in `package.json`, so a
   gateway, or the automatic update of #2430, can tell before installing
   whether its workers will keep serving.
4. **An older worker's refusal means "too old", not "bad request".** A
   request the gateway accepted, refused as bad by a worker on an older
   negotiated version, is a request that worker cannot serve: it goes to
   another worker. When no other worker is left, it stays queued, not
   rejected with that refusal as ADR 0009 §5 has it, until a worker on
   the gateway's version is connected; where none is connected and a
   missing runtime would end it, the request ends as today. A `noWait`
   request never waits: with no other worker left, it ends with the
   worker's refusal, `BAD_REQUEST`, as today (the design of #2433, B2 and
   I3), and the `NO_CAPACITY` of ADR 0009 §5 stays for a worker's refusal
   for capacity.
5. **A CI lane proves it on every pull request.** A gateway built from
   the branch and a worker built from the oldest recorded release's tag,
   both with fake drivers, run one scenario: join, status, lease, exec,
   release, update query. The lane is a required check.
6. **A deliberate break is allowed and never silent.** A change that
   cannot keep the previous worker working carries
   `Fleet-window: broken (<reason>)` and closes the window in the
   record; the lane then skips until the next release, and that release
   publishes that it serves only workers of its own release.

Shapes, messages and the lane's steps are in the feature's design
([#2433](https://github.com/callstackincubator/simlock/issues/2433)).

```mermaid
sequenceDiagram
  participant R as release workflow
  participant M as main
  participant G as gateway 0.12
  participant W as worker 0.11
  R->>M: tag v0.11.0, then record 0.11.0 and its range
  Note over M: 0.12 is built with the 0.11 record
  W->>G: dial
  G->>W: hello, range 0.11 min .. 0.12 max
  W-->>G: negotiated: 0.11's version
  G->>W: lease.request with a 0.12-only field
  W-->>G: BAD_REQUEST
  Note over G: worker-too-old: try another worker, or wait; noWait ends BAD_REQUEST
```

## Alternatives rejected

- **Both sides widen.** A worker would also serve an older gateway, so
  every change would need two compatibility paths. Kubernetes allows only
  the trailing direction; so does this.
- **Snapshot the previous contract and translate.** Exact, but it adds a
  second copy of every schema to keep in step. The lane catches the same
  breaks for the cost of one scenario.
- **A full gateway suite nightly against the old worker.** It finds a
  break after it is on main; the per-PR scenario finds it on the pull
  request that causes it.
- **Never break: every incompatible change in two releases.** Safer,
  but it makes some changes take two releases; the trailer keeps that a
  choice.

## Consequences

- A change to a call the gateway sends to workers must work against the
  previous release's worker, or carry the trailer.
- Every pull request pays for a second build, of the last release tag.
- The record starts closed, because main's gateway already cannot speak
  the releases before it, and the lane skips while it is closed. The
  window opens with the first release cut after the release recording
  lands, so the first release that keeps an older worker serving is the
  second one after this lands.
