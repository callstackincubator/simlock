# 0114. A component is named by its class, and a lease downloads the one its model needs

- **Status:** Proposed
- **Date:** 2026-12-09
- **Issue:** [#2256](https://github.com/callstackincubator/simlock/issues/2256)
  (request [#2195](https://github.com/callstackincubator/simlock/issues/2195));
  shared with [#2255](https://github.com/callstackincubator/simlock/issues/2255)
  (request [#2194](https://github.com/callstackincubator/simlock/issues/2194))
- **Narrows:** [ADR 0010](0010-components-have-one-owner-in-the-core.md):
  a component is no longer one version per platform (§1 here).
  [ADR 0025](0025-simlock-ships-android-profiles-and-a-model-pairs-only-with-images-that-fit.md)
  §4: `google_apis` is no longer the only image Simlock downloads, and a
  TV model is no longer always `downloadable: false` (§3 here).
- **Depends on:** [ADR 0015](0015-a-lease-request-is-a-set-of-constraints.md)
  §3 (a model's class is a catalog fact) and ADR 0025 §3 (one `fits`).

## Context

A component is what Simlock installs so a device can boot: an iOS
simulator runtime or an Android system image. Simlock names one by its
platform and version alone (`simlock component install android 36`), and
its record, its removal, its in-use count and its join key all use that
pair. That was enough while Simlock installed only phone software: one
iOS runtime, one `google_apis` image per level.

Two features now need software for other classes. #2256 leases Wear OS,
TV, Automotive and desktop emulators; #2255 leases tvOS, watchOS and
visionOS simulators. Both break the pair: Android 36 has a phone image and
a TV image, and iOS 18.4 and tvOS 18.4 share a version. Under today's key,
removing the TV image finds the phone image's record, a phone device
blocks removing the TV image, and a TV install joins a phone install.

And no lease can fetch them. The Android driver downloads only
`google_apis`, which fits no watch, TV, car or desktop model, so those
leases always answer `RUNTIME_MISSING` with `downloadable: false`.

```mermaid
flowchart LR
  subgraph Before
    A1["install android 36"] --> B1["(android, 36)"]
    C1["install android 36 (TV, by hand)"] --> B1
  end
  subgraph After
    A2["install android 36"] --> B2["(android, phone, 36)"]
    C2["install android 36 --class tv"] --> D2["(android, tv, 36)"]
  end
```

## Decision

### 1. A component is named by its platform, its class and its version

A component's name has three parts: platform, class and version. The
class is one of ADR 0015's seven and defaults to `phone`, so every name
written before this record means what it meant. Every place that names a
component takes the class: the install, list and remove operations, the
gateway's install on workers, the record Simlock keeps of an install, the
install's join key, the in-use count, the provisioning claim, the
component events and the refusal that asks for a download.

A platform maps classes to its components. Several classes may share one
component: on iOS `phone` and `tablet` both name the iOS runtime, and on
Android `phone` and `tablet` both name the `google_apis` image. A class
with no component on a platform is refused by name (iOS has no `auto`;
Android has no `vision`).

### 2. Each platform says what a class installs

- **iOS** (#2255): `phone` and `tablet` install the iOS runtime, `watch`
  watchOS, `tv` tvOS, `vision` visionOS. #2255 owns the download command
  and the floors.
- **Android** (#2256): a class installs the image of the kind its
  library profiles take, for the host's own CPU: `phone` and `tablet`
  `google_apis`, `watch` Wear OS, `tv` Android TV, `auto` Automotive
  without Play, `desktop` Android desktop. An image tag names another
  image of the same class (`google-tv`, `android-automotive-playstore`,
  `google_apis_playstore`); a tag of another class is refused. Where
  Google publishes a class under more than one tag across levels (Wear OS
  is `android-wear` up to 35 and `android-wear-signed` at 36), the class
  tries its tags in a fixed order and takes the first one Google has.

On Android the class and the tag together name the component, since two
images of one class can sit at one level.

### 3. A lease downloads the component its model fits

A lease whose model, by name or by class, cannot be served from what is
installed, at an exact level, with downloads allowed, installs the
component that fits the model and boots on it. Licence consent, the
download policy, the disk check and the time limit are unchanged. A lease
with an image tag downloads that tag when it fits the model. A request
with no exact level downloads nothing, as today for a phone.

### 4. A device counts against the components of its class

The in-use count and the provisioning claim match a device to a component
by platform, version and the class of the device's model (ADR 0015 §3:
looked up in the catalog, not stored). On Android a device that names an
image tag counts against that tag only; one that names none counts
against every component of its class at its level, so a removal is never
allowed under a device that might use it.

### 5. Old records are phone records

Every record written before this change is of class `phone`: until now
Simlock installed only phone software. The migration says so and changes
nothing else.

## Consequences

- A watch, TV, car, desktop (#2256) or Apple TV, Watch or Vision (#2255)
  lease can run on a fresh worker with downloads on, and an operator can
  prepare one with one command.
- One protocol bump covers the shape change on both platforms; whichever
  feature lands first carries it, and the other adds only its classes.
- The components table's key changes, which is a table rebuild in the
  registry migration.
- `component list` shows a class on every row, so watchOS 11 and iOS 11
  are two rows a reader can tell apart.
- A phone device on a level no longer blocks removing that level's TV
  image, and the reverse.
- The Android class-to-tag table is data that follows Google's naming. A
  tag Google adds or renames is not installed until a release adds it;
  `--image-tag` still reaches it on a lease, and `sdkmanager` by hand
  still works.

## Alternatives considered

- **A tag or family inside the version string** (`36-android-tv`,
  `tvos-18.4`). Rejected: a second grammar to parse and document on each
  platform, and the version field stops meaning a version.
- **`--image-tag` only on Android, a platform word on iOS** (`component
  install tvos 18.4`). Rejected by the maintainer: two shapes for one need,
  and the operator must know Google's tag names.
- **Install by hand, no lease download.** Rejected by the maintainer: a
  lease for any class but phone would keep failing on a fresh worker.
- **Read Google's package listing to pick the Wear OS tag.** Rejected:
  the driver never reads the `sdkmanager` catalog, and a fixed try order
  needs no network read before the install.
