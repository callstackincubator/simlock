# 0118. An Android lease that names no image tag never gets an automated test device image

- **Status:** Proposed
- **Date:** 2026-12-13
- **Issue:** [#2305](https://github.com/callstackincubator/simlock/issues/2305)
  (request [#2298](https://github.com/callstackincubator/simlock/issues/2298))
- **Narrows:** [ADR 0025](0025-simlock-ships-android-profiles-and-a-model-pairs-only-with-images-that-fit.md)
  §4: with no `--image-tag`, an automated test device image neither sets
  the level nor is picked within it.
- **Depends on:** [ADR 0078](0078-an-android-worker-tries-its-default-image-tag-first-and-falls-back-to-none.md)
  (a worker's default tag is tried first, as if the lease named it), and
  [ADR 0114](0114-a-component-is-named-by-its-class-and-a-lease-downloads-the-one-its-model-needs.md)
  §2 (with no tag named, only a class's default tags count as installed).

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

### 2. The same rule wherever an untagged request is matched

The driver resolves the spec and picks the image. Leasing picks a level
for a class or a range from the catalog, and a gateway routes on the
catalog. All three apply §1, so a gateway does not send a lease to a
worker that would refuse it. A catalog entry that lists no images (an
older worker, iOS) is read as before.

### 3. A level with only ATD images is missing for an untagged lease

At an exact level that has only ATD images, an untagged lease is refused
as a missing runtime and may download the level's `google_apis` image
under the usual download rules. That needs ADR 0114 §2, which stops the
installer from taking an ATD image for the level's component. With no
exact level, the lease gets the newest level that has an image for it, or
is refused.

## Consequences

- Installing an ATD image no longer changes what untagged leases get.
- A worker with only ATD images serves only leases that name the tag, or
  every lease when its default tag is the ATD tag.
- The catalog's default Android runtime is the newest level an untagged
  lease can get, so it can be older than the newest level listed.
- An idle device made from an ATD image under the old rule, with no tag,
  can still be granted to an untagged lease until it is gone. The seed it
  came from is judged stale at the next provision, because the image the
  spec picks is now another, and made again.

## Alternatives considered

- **Keep today's rule and document it.** Rejected by the maintainer: an
  agent that asked for a phone gets one with a black screen because
  someone installed a test image.
- **Prefer ATD whenever it is installed.** Rejected by the maintainer:
  it silently changes every untagged lease on such a worker, and
  `android.defaultImageTag` already lets an operator choose this.
- **A fixed list of ATD tags.** Rejected: Google adds tag variants (`google_apis_playstore_ps16k`
  beside `google_apis_playstore`), and a list would let a new ATD tag in
  by accident.

Shapes, messages and the rows that build this are in
[#2305](https://github.com/callstackincubator/simlock/issues/2305).
