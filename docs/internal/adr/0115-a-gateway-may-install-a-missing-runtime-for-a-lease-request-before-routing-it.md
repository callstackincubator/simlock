# 0115. A gateway may install a missing runtime for a lease request before routing it

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-10
- **Accepted:** by the maintainer on 2026-12-10, in the #2262 spec session
- **Issue:** #2262 (request #2072). Shapes, messages, limits and state are in the feature's design tables, not here.
- **Supersedes:** [ADR 0010](0010-components-have-one-owner-in-the-core.md) §7's "A gateway has no download policy of its own" and "A gateway never asks for a download".
- **Narrows:** [ADR 0010](0010-components-have-one-owner-in-the-core.md) §3 (a call that names a `model` checks that the model can run the version before it joins the queue), §6 (`component.install`'s input, `{platform, version}`, gains `requesterId` and `model`) and §9 ("an optional field" moves no protocol: these fields do, see Consequences).
- **Narrows:** [ADR 0009](0009-gateway-routing-is-a-list-of-stages.md) §3 ("The gateway sends `allowDownload: false` to every worker" stays true, but a request no longer fails for a runtime the gateway may install), §4's row 4 (`RUNTIME_MISSING` at once) and the walk that rejects waiting requests there (neither applies to a request the gateway installs for), and its Consequence that `--allow-download` does nothing through a gateway.
- **Depends on:** ADR 0009 (routing and `assess`), ADR 0010 (one installer, consent, `worker.install-component`), ADR 0015 (the OS grammar), ADR 0021 (a dispatch is a probe).

## Context

Through a gateway, a lease can only get an OS version some worker has
already installed. The gateway drops `allowDownload`, `assess` answers
`RUNTIME_MISSING` with `downloadable: false` from the workers' installed
lists, and the only way to install is the admin-only
`worker.install-component`. Agents usually run when no operator is around,
and nobody can install every runtime on every worker ahead of time (about
8 GiB per runtime per worker).

A worker already installs on a lease request: its resolver calls the one
installer when the spec is missing, downloadable and `allowDownload` is
set. Forwarding `allowDownload: true` to a worker would reuse that, but the
worker would hold the request while it downloads, against the rule that no
gateway request waits in a worker. A device freed during the download
could go to another request, and a request granted before the download
would have to be voided when it fails. That makes leasing harder on both
ends.

## Decision

### 1. The gateway installs first, then routes an ordinary request

When `assess` would reject a request as `RUNTIME_MISSING`, the gateway
asks its own policy (§2). If the policy allows it, the gateway does not
reject the request. It picks one worker (§3), asks it to install that exact
component with the worker's own `component.install` over the uplink, the
call `worker.install-component` already makes, and keeps the request in
its own queue meanwhile. The caller sees the `downloading` stage.

When the install ends with the component installed, the request is an
ordinary queued request: routing reads the refreshed view and picks a
worker as for any other. Nothing is reserved while the install runs, so
nothing is lost or voided: if another request takes that worker's capacity
meanwhile, this one waits in the gateway queue as any waiting request does.
When the install fails or is refused, the request ends with
`RUNTIME_MISSING`.

```mermaid
sequenceDiagram
  participant A as Agent
  participant G as Gateway
  participant W as Worker
  A->>G: lease.request (exact version, allowDownload)
  G->>G: assess: RUNTIME_MISSING; policy and limit allow
  G->>W: component.install (for the agent's requester)
  Note over A,G: request queued in the gateway, stage downloading
  alt installed
    W-->>G: installed; view refreshed
    G->>W: lease.request (allowDownload false, noWait), as today
    W-->>G: grant
    G-->>A: lease
  else failed or refused
    W-->>G: failed
    G-->>A: RUNTIME_MISSING
  end
```

The install names the model the request asked for. The worker checks
that the model can run that version, as its own lease does, before it
downloads anything: the gateway's catalog lists installed pairs only, not
each model's range, so only the worker can refuse an out-of-range version
before paying for the download. Such a refusal ends the request at once.

The gateway still forwards `allowDownload: false` and `noWait: true` on
every `lease.request`: a worker never downloads for a gateway's lease
request, and no gateway request waits in a worker.

### 2. The gateway's policy narrows the workers' own

The gateway gets a download policy for lease requests, off by default. It
can only narrow what each worker allows, never widen it. A worker's
`downloads.policy: "never"` stays absolute (ADR 0010 §4): the worker
refuses the install, as it refuses an operator's. The policy says:
never; only versions inside an operator's OS constraint per platform,
written in the one OS grammar (ADR 0015 §2); or whatever the workers allow.

The gateway never installs for a request that does not name one exact
version: a version range, an iOS version without a minor, a class request, an
image tag, a baseline, a physical request, and a request with no version.
The install names one exact version, and none of these has one. A worker
does not download for the range, class, tag, baseline and physical cases
either; for a request with no version a worker may download when its own
policy allows, but the gateway does not start that.

### 3. One worker per request, one finished install per request

A request asks one worker at a time, from the workers that are connected,
compatible and undrained, have the platform, serve the requested mode, list
the model, meet `requires`, keep `except` and report a `downloads.timeoutMs`:
the checks routing makes with the runtime match left out. Health, free-slot
and idle-queue filters do not apply, because an install needs no free
device. Among them a worker already installing that component comes first, so
two requests for one version share one download, then the one with the most
free disk, as its view reports, then the worker id. A worker that refuses,
fails or does not answer is not asked again for that request; the next one
is, and when none is left the request ends with `RUNTIME_MISSING`.

A request gets at most one finished install. After it, the gateway asks that
worker's view for a refresh with its catalog and walks the request again.
While that catalog does not list the installed version, the request keeps
waiting, bounded by its own `timeoutMs`, and is walked on each later view
change. Once it lists the version and the request is still
`RUNTIME_MISSING`, the request ends with reason `not-served` rather than
install again.

No limit of the gateway's own bounds a requester: a requester already has
at most one waiting request per platform (`requesterLimitDecision`, the rule `lease.maxPerRequester` configures), so at most one install
per platform. A `noWait` request never starts an install: it must answer at
once, and no `noWait` request waits in the gateway.

### 4. The requester is recorded on the worker

The worker's `component.install` takes the requester id from its
gateway's uplink, as `lease.request` takes `owner`, and from no other
session. The worker's `component.*` events name that requester, so an
operator can see who caused which download.

### 5. A refusal keeps its code

A refused request still ends with `RUNTIME_MISSING` and `downloadable:
false`, so clients that handle it keep working. A reason tells the
gateway's policy, a `noWait` request, a failed install and an install that
still did not serve the request apart, and the
message names the exact version an operator would install.

## Consequences

- `--allow-download` means "install if needed" through a gateway too,
  within the gateway's policy. The docs that say it does nothing through a
  gateway change with the feature.
- `worker.install-component` stays admin-only and unchanged.
- The gateway's fleet request gains a step before routing. It lives in
  memory like the rest of the request: a gateway restart loses it, and the
  worker's install carries on (ADR 0010 §7: the worker's result is in its
  events and its next view).
- The protocol moves three times, once for each wire change: `component.install` gains
  an uplink-only requester field and an optional model, `RUNTIME_MISSING`'s
  details gain a reason, and a waiting request gains the stage `installing`.
- The gateway reads a worker's free disk for the first time; a view
  without it ranks last.

## Alternatives considered

- **Forward `allowDownload: true` to the picked worker.** Reuses the
  worker's own lease download, but the request waits inside the worker, a
  freed device can go to another request meanwhile, and a failed download
  must void a request the gateway already counted as dispatched. Rejected
  by the maintainer as too much change to leasing.
- **Grant the lease first, install during the lease, void it on failure.**
  Rejected for the same reason: a lease that exists before its device can.
- **An agent-role `worker.install-component`.** No change to the queue,
  but the agent makes two calls and `--allow-download` keeps doing nothing
  through a gateway. Rejected.
- **Keep ADR 0010 §7 and fix only the docs.** Leaves agents unable to test
  a version nobody planned for. Rejected.
- **A new error code for a refused install.** Easier to tell apart, but
  every client that handles `RUNTIME_MISSING` would need a change.
  Rejected.
- **A limit on installs per requester, or across the fleet.** Rejected by
  the maintainer: one waiting request per requester per platform already
  bounds it, and each worker's installer runs one download per platform at
  a time.
- **Install for a `noWait` request, then answer.** Rejected by the
  maintainer: the request would have to be held outside the queue for
  the whole download, with its own cancel and timeout.
