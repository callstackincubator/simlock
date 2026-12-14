# 0118. An Android lease that names no image tag never gets an automated test device image

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-13
- **Issue:** [#2305](https://github.com/callstackincubator/simlock/issues/2305)
  (request [#2298](https://github.com/callstackincubator/simlock/issues/2298))
- **Narrows:** [ADR 0015](0015-a-lease-request-is-a-set-of-constraints.md)
  §4, §5 and §8: for an untagged Android lease, the levels only an
  automated test device image serves do not count when a class default,
  a level or a worker match is chosen.
  [ADR 0025](0025-simlock-ships-android-profiles-and-a-model-pairs-only-with-images-that-fit.md)
  §4: with no `--image-tag`, an automated test device image neither sets
  the level nor is picked within it, nor counts as the level's component;
  §7: the newest runtime a worker pairs with a model, for a request that
  names no OS, is the newest an untagged lease can use.
  [ADR 0078](0078-an-android-worker-tries-its-default-image-tag-first-and-falls-back-to-none.md)
  §3: a worker's default tag can now decide whether it can serve an
  untagged lease, when only an ATD image would.
- **Depends on:** ADR 0078 §2 (a worker's default tag is tried first, as if
  the lease named it). ADR 0114 (proposed) §2 states §3 here for every
  tag that is not a class's default.

## Context

Google ships automated test device (ATD) system images, tagged `aosp_atd`
and `google_atd`. They leave out the launcher, the status bar, the
Settings app and the browser, and they turn off hardware rendering, so a
lease's screenshots are black ([Google's page](https://developer.android.com/studio/test/managed-devices);
tried in #2305). In exchange an emulator uses about half the CPU and
1 GB less memory (#2298). A test that needs none of what they leave out
should use them, and asks for one with `--image-tag aosp_atd`.

A lease that names no tag gets the newest API level with any image that
fits the model. Within that level it gets a `google_apis` image for the
host's CPU, else any image for the host's CPU (ADR 0025 §4). An ATD image
counts as any image. So when an operator installs `aosp_atd` at a level
that has no `google_apis` image, every untagged lease at that level, and
every untagged lease with no `--os` when the level is the newest, gets a
device with no launcher and no usable screen. Nothing in the request
asked for that.

```mermaid
flowchart LR
  subgraph Before
    R1["lease Pixel 9, no tag"] --> L1["newest level with any fitting image: 36"]
    L1 --> I1["36 has only aosp_atd: ATD device"]
  end
  subgraph After
    R2["lease Pixel 9, no tag"] --> L2["newest level with a fitting image that is not ATD: 35"]
    L2 --> I2["google_apis 35"]
  end
```

## Decision

### 1. An ATD image is only for a lease that names its tag

An image is an ATD image when its tag, split on `_`, holds the word
`atd`: `aosp_atd`, `google_atd`, and a later tag such as
`google_atd_ps16k`. For a virtual Android lease that names no image tag
and no baseline, an ATD image does not exist. It does not set the level,
it is not picked within the level, and it does not make the level count
as installed for that lease. A lease that names the tag, and a worker
whose `android.defaultImageTag` names it (ADR 0078 tries it as if the
lease named it), gets an ATD image as before.

### 2. The driver says which levels need a tag, and everyone else reads it

Only the Android driver knows which images are ATD and which models an
image fits. Its catalog entry says, per model, which levels only an ATD
image serves. Leasing picks a level for a class or a range without those
levels, the catalog's class defaults and the warm pool's learned kinds
skip them, and a gateway does not route an untagged lease to a worker for
them. Nobody but the driver reads the word `atd`. A catalog that does not
carry the list (an older worker, iOS) is read as before.

A gateway first matches an untagged lease as it came, then as if it named
the worker's default tag. Without the second step, a worker with only ATD
images and an ATD default tag would serve every untagged lease itself and
get none from its gateway.

### 3. A level with only ATD images is missing for an untagged lease

At an exact level that has only ATD images, an untagged lease is refused
as a missing runtime, and may download the level's `google_apis` image
under the usual download rules. So the installer does not count an ATD
image as the level's component: `simlock component install android 36`
installs `google_apis` beside it. With no exact level, the lease gets the
newest level that has an image for it, or is refused. A refusal that only
an ATD image would have met says to name the tag. On a worker whose
operator puts another backend (Redroid) first, ADR 0102 §5's walk decides
whose refusal answers, and this decision does not change it: a backend
that serves the lease takes it; else the first failure a download could
fix answers, which is `avd`'s when it is missing a component; else the
first backend's failure answers, and that is its plain `Runtime missing`.

## Consequences

- Installing an ATD image no longer changes what untagged leases get.
- A worker with only ATD images serves only leases that name the tag, or
  every lease when its default tag is the ATD tag.
- The catalog's default Android runtime stays the newest level installed,
  so it can be newer than the level an untagged lease gets. It already
  ignores the worker's default tag.
- One new catalog field: the protocol is bumped.
- On a worker that runs Redroid before `avd`, an untagged lease that only
  an ATD image could serve and no backend serves is refused with
  `avd`'s error, which names the tag, when `avd`'s failure is one a
  download could fix. When it is not, the first backend's error answers,
  and it may not name the tag. `simlock catalog` still lists the tag-only
  levels.
- An idle device made from an ATD image under the old rule, with no tag,
  can still be granted to an untagged lease until it is gone. Seeds are
  kept by image, so the seed it came from stays and serves tagged leases.

## Alternatives considered

- **Keep today's rule and document it.** Rejected by the maintainer: an
  agent that asked for a phone gets one with a black screen because
  someone installed a test image.
- **Prefer ATD whenever it is installed.** Rejected by the maintainer:
  it silently changes every untagged lease on such a worker, and
  `android.defaultImageTag` already lets an operator choose this.
- **Leasing and the gateway work it out from the catalog's image list.**
  Rejected: the list does not say which model an image fits. A level with
  an ATD and a Play Store image looks served to a model that takes no
  Play Store image, and the driver would then refuse the lease.
- **The catalog's default runtime becomes what an untagged lease gets.**
  Rejected by the maintainer: it is documented as the newest installed.
- **A fixed list of ATD tags.** Rejected: Google adds tag variants (`google_apis_playstore_ps16k`
  beside `google_apis_playstore`), and a list would let a new ATD tag in
  by accident.

Shapes, messages and the rows that build this are in
[#2305](https://github.com/callstackincubator/simlock/issues/2305).
