# 0130. A worker's catalog carries what each Android backend has, can run and can install, so its gateway gives no advice that cannot work

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-21
- **Issue:** [#2693](https://github.com/callstackincubator/simlock/issues/2693) (request [#2565](https://github.com/callstackincubator/simlock/issues/2565); it groups #2514, #2529 and #2601). Field shapes, messages, limits and the cases are in the feature's design tables, not here.
- **Narrows:** [ADR 0115](0115-a-gateway-may-install-a-missing-runtime-for-a-lease-request-before-routing-it.md)
  §1: "the gateway's catalog lists installed pairs only, not each model's
  range, so only the worker can refuse an out-of-range version" and "Such
  a refusal ends the request at once" no longer hold for Android; §3: a
  worker known to be unable to supply the version is not asked.
- **Narrows:** [ADR 0008](0008-the-catalog-pairs-models-with-runtimes-and-status-carries-host-facts.md)
  §2 ("A runtime or image the worker could download is not listed"): on
  Android it is, in a field of its own that never counts as installed.
- **Depends on:** ADR 0102 §3 (the platform's catalog is every running
  backend's in union: it stays, and this adds who each part came from),
  ADR 0126 (a gateway serves workers one release older).

## Context

When no installed Android image fits a request, Simlock tells the caller
what to install. That advice is often wrong:

- A worker names any version it was asked for, 99 included. It learns that
  the SDK has no such image only when an install fails.
- The SDK spells Android 37 as `37.0`. Installing `37`, the command
  Simlock prints, fails.
- A gateway knows the installed pairs of each worker and nothing else. It
  advises installing Android 34 for a Pixel 9, which needs 35.
- The catalog joins the emulator's and Redroid's images, so nobody can see
  which of the two has a version.

The worker has, or can read, each missing fact. `sdkmanager --list` names
every image the SDK offers in about a second (measured on #2693).

ADR 0115 §1 left the range check to the worker, because it ran only before
an install. A refusal that starts no install never reaches a worker, so the
gateway has nothing to correct its advice with.

## Decision

### 1. A worker reads what its Android SDK offers

The worker runs `sdkmanager --list` when a refusal is about to be shown, when
a lease is about to install, or when its catalog is asked for, and keeps the
result in memory for a bounded time. A lease that some backend can serve never
waits for it, and a warm-pool pass never starts it.

The answer has three values: **offered**, **not offered** and **unknown**.
It is unknown when there is no current result and the list cannot be read
in full. `sdkmanager` exits 0 with no network, so the exit code alone does
not make a list read. An install has the same trap: with no network,
`sdkmanager --install` says a package that exists was not found. That answer
counts only when the SDK could be read; otherwise the download failed.

An unknown answer changes no permission: a lease that may download still
tries the install. When one worker runs several backends, a lease installs on
the first the list does not rule out, and a refusal names the first that is
sure to work. An unknown answer never produces an install command, and never a claim
that the image does not exist.

The list decides advice and whether a lease starts an install, on the worker
or through a gateway, whose install for a lease names the lease's model. The
operator's `component install` names no model and never consults the list: it
asks `sdkmanager` directly, so a stale list cannot block an operator.

### 2. Installing a whole-number version falls back to its zero minor

Installing `37` asks the SDK for `37`. When the SDK has no such package,
it asks for `37.0`, and for no other minor. The result and the ownership
record say `37.0`. This needs no list, so it works when §1's answer is
unknown.

### 3. The worker's catalog says, per backend, what it has, can run and can install

An Android catalog entry gains one optional part, keyed by backend (`avd`,
`redroid`): the installed versions, per model the versions that pair with
it, the range it runs and whether the worker tries it for a request that
names only a class, and the versions the backend can install. The
existing lists keep their content and meaning, and routing still reads only
those. What a backend can install is never in an installed list.

The worker sends it to its gateway in the catalog the gateway already
reads. A missing part, as from a worker one release older, or a missing
list of offers, means unknown.

### 4. The gateway judges one worker's one backend at a time

For an exact Android version no worker has, the gateway asks of each
worker, and of each backend the request allows: does the model run this
version there, and can that backend install it? It never joins one worker's
image with another's model range.

```mermaid
flowchart TD
  M[No worker has the version] --> Q{Any worker and backend<br/>that can supply it?}
  Q -->|yes, reported| C[Refuse or install as ADR 0115 §2 says;<br/>the command names that worker and backend]
  Q -->|none reported, some unknown| U[Install if allowed;<br/>a refusal gives no command]
  Q -->|every one ruled out| N[Refuse at once with the reason;<br/>no command, no install]
```

A worker that does not run a backend the request requires is ruled out too.
An install skips the workers that are ruled out. A worker that refuses the
install as unable to run it no longer ends the request: ranges and SDKs
differ between workers, so the next one is asked. For iOS it still does.

### 5. The merged catalog shows backends only when every worker reports them

The gateway's own catalog carries, per backend, the installed versions in
union. If one connected worker makes Android virtual devices and does not
report backends, the merged entry has none: a partial answer would read as
"only on the emulator". Ranges and offers stay in each worker's view.

## Consequences

- The gateway answers an impossible request at once instead of after a
  worker's refusal.
- A worker with a gateway runs `sdkmanager --list` about once an hour, in
  the background, and after failures at growing intervals up to an hour; a standalone worker only when somebody asks. The first
  refusal for a missing version may take as long as that read.
- An image Google publishes can be unknown to a lease until the kept list
  runs out. `simlock component install` finds it at once.
- With older workers connected, a gateway gives fewer commands than today,
  because it no longer guesses.
- The protocol moves by one. The part is an added output field, so workers
  of the previous release keep working (ADR 0126).
- iOS is unchanged: Xcode has no such list, and its ranges stay on the worker.

## Alternatives considered

- **The gateway asks a worker for every refusal.** Always fresh, but each
  refusal waits on a network call, and a disconnected worker cannot answer.
- **The gateway forwards the request to a worker to be refused there.** The
  message would be the worker's own, but one worker's limit says nothing
  about the others.
- **The gateway carries the profile ranges itself.** Library profiles are
  the same everywhere, but an operator's own profiles are not, and the
  gateway may import no driver.
- **Put the offers in `runtimes`, marked.** Every older reader of `runtimes`
  would take them as installed.
- **Block until the list is read, and refuse when it cannot be.** A worker
  with a slow network would lose installs that work today.
- **Pick the newest minor for `37`.** A test would run on a version nobody
  asked for. Rejected by the maintainer (#2514, #2693).
