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
  [ADR 0102](0102-an-android-worker-may-run-several-device-backends-and-redroid-is-one.md):
  a component names a class too, and an emulator image its tag, besides
  the backend and the API level it serves (§1 here).
- **Depends on:** [ADR 0015](0015-a-lease-request-is-a-set-of-constraints.md)
  §3 (a model's class is a catalog fact; a profile tag it does not know
  still has no class), ADR 0025 §3 (one `fits`), ADR 0102 (backends;
  Redroid images are the components `redroid-<API level>`), ADR 0115 §1
  (a gateway's install names the model) and ADR 0118 (an automated test
  device image is only for a lease that names its tag).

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

A component's name has three parts: platform, class and version, and on
Android an emulator image adds its image tag (§2). The version keeps the
form its backend gives it (`36` for an emulator image, `redroid-36` for a
Redroid image, ADR 0102). The class is one of ADR 0015's seven and
defaults to `phone`, so every name written before this record means what
it meant. Every place that names a
component takes the class: the install, list and remove operations, the
gateway's install on workers, the record Simlock keeps of an install, the
install's join key, the driver's lookup of what is installed, the
component events and the refusal that asks for a download. The in-use
count and the provisioning claim do not (§4).

A platform maps classes to its components. Several classes may share one
component: on iOS `phone` and `tablet` both name the iOS runtime, and on
Android `phone` and `tablet` both name the `google_apis` image. A class
with no component on a platform is refused by name (iOS has no `auto`;
Android has no `vision`).

### 2. Each platform says what a class installs

- **iOS** (#2255): `phone` and `tablet` install the iOS runtime, `watch`
  watchOS, `tv` tvOS, `vision` visionOS. #2255 owns the download command
  and the floors.
- **Android** (#2256): an image tag's class comes from its name, by
  prefix: Wear OS, TV (Android TV and Google TV), Automotive and desktop
  tags each name their class, a few name none (XR, glasses, ChromeOS),
  and every other tag is a phone tag, so a phone tag Google adds needs no
  release. A class with no tag installs its default tag for the host's
  own CPU: `google_apis` for `phone` and `tablet`, Android TV for `tv`,
  Automotive without Play for `auto`, Android desktop for `desktop`.
  Where Google publishes a class under more than one tag across levels
  (Wear OS is `android-wear` up to 35 and `android-wear-signed` at 36),
  the class tries its tags in a fixed order and takes the first one
  Google has. A named tag must be of the class asked. With no tag named,
  only the class's default tags count as installed, so a Play image never
  stands in for the plain image a model needs. An automated test device
  tag (`aosp_atd`) is a phone tag like any other; ADR 0118 still keeps
  its images from every lease that does not name it. A Redroid image
  serves `phone` and `tablet` only and has no tag: any other class, or
  a tag, with a `redroid-` version is refused.

On Android the class and the tag together name the component, since two
images of one class can sit at one level. The record keeps the tag the
install put on disk.

### 3. A lease downloads the component its model needs, by model or by class

A lease at an exact level, with downloads allowed, whose model cannot be
served from what is installed installs the component that fits the model
and boots on it. A lease that names a class and finds no model of it
with an installed runtime takes the class's first default model and goes
on the same way. This holds on both platforms and for every class,
phones included. A lease with an image tag downloads that tag when it
fits the model. A lease with no exact level downloads nothing, as today.
Licence consent, the download policy, the disk check and the time limit
are unchanged.

A worker asked to install a version for a model (ADR 0115 §1, the
gateway's install before routing) installs the component that model
needs, not the phone component of that version, so a gateway's install
for a TV model brings the TV image. A gateway still installs nothing for
a class or an image tag lease (ADR 0115 §2).

### 4. A device still counts against every component of its version

The in-use count, the provisioning claim and the removal mark stay by
platform, backend and API level (ADR 0102): a device's class is a catalog
read, which is driver I/O, and these run inside the decision lock. So a
phone emulator on Android 36 blocks removing the TV image of 36, and the
reverse. That is the safe
side: a removal is never allowed under a device that might use it.

### 5. Old records are phone records

Every record written before this change is of class `phone`. An Android
emulator image's record is of tag `google_apis`, as until now Simlock
installed no other; a Redroid image's has no tag.
The migration says so and changes nothing else.

## Consequences

- A watch, TV, car, desktop (#2256) or Apple TV, Watch or Vision (#2255)
  lease can run on a fresh worker with downloads on, and an operator can
  prepare one with one command.
- One protocol bump covers the shape change on both platforms; whichever
  feature lands first carries it, and the other adds only its classes.
- The components table's key changes, which is a table rebuild in the
  registry migration.
- `component list` shows a class on every row whose image serves one, so
  watchOS 11 and iOS 11 are two rows a reader can tell apart.
- A lease by class with an exact `--os` and downloads allowed now
  downloads on a worker that lacks the level, phones and iOS included,
  where it used to be refused at once.
- The Android default tags follow Google's naming. A class whose tag
  Google renames is not installed by `--class` alone until a release adds
  the name; `--image-tag` reaches it when the new name keeps its class's
  prefix, and `sdkmanager` by hand still works.

## Alternatives considered

- **A tag or family inside the version string** (`36-android-tv`,
  `tvos-18.4`). Rejected: a second grammar to parse and document on each
  platform, and the version field stops meaning a version. Redroid's
  `redroid-<API level>` (ADR 0102) keeps its prefix: it picks the engine
  that holds the image, not a kind of image, and a class names neither.
- **`--image-tag` only on Android, a platform word on iOS** (`component
  install tvos 18.4`). Rejected by the maintainer: two shapes for one need,
  and the operator must know Google's tag names.
- **Install by hand, no lease download.** Rejected by the maintainer: a
  lease for any class but phone would keep failing on a fresh worker.
- **Download for model leases only.** Rejected by the maintainer: most
  agents ask by class, and they would keep failing on a fresh worker.
- **Count a component's devices by class.** Rejected: the class of a
  device's model is a catalog read, and the count runs under the decision
  lock, where no driver I/O may run.
- **A fixed list of tags per class.** Rejected: Google adds phone tags
  and renames others, and each would need a release.
- **Read Google's package listing to pick the Wear OS tag.** Rejected:
  the driver never reads the `sdkmanager` catalog, and a fixed try order
  needs no network read before the install.
