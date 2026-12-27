# Device selection

Modules: contract, daemon, [leasing](../../../src/leasing/AGENTS.md), [core](../../../src/core/AGENTS.md),
[drivers](../../../src/drivers/AGENTS.md) ([Android](../../../src/drivers/android/AGENTS.md),
[iOS](../../../src/drivers/ios/AGENTS.md)).

How one lease request becomes one concrete device, virtual or physical.

## Sources

| Source | Where | Read when |
|---|---|---|
| Request: `model` or `class`, `osVersion` (exact or range), `mode`, `imageTag`, `physical`, `allowDownload`, `noWait` | `contract/operations/operations.ts` → `DeviceRequest` | Per request |
| Download permission | `downloads.policy` (`on-request`), `daemon/dispatcher-leases.ts` | Per request, before leasing |
| Default mode | `ios.defaultMode` (`full`, or the only mode `ios.modes` lists); Android always `full` | Per request with no `mode` |
| Served modes | `ios.modes` (both), without `slim` while simslim cannot run (`daemon/ios-slimming.ts`, ADR 0133 §4) | A worker refuses a lease, target or learned kind of an iOS mode it does not serve, `MODE_UNAVAILABLE` |
| Operator preference lists | `ios.defaultModels`, `android.defaultModels` | Merged once at start |
| Built-in preference lists | `Driver.defaultModels` of each driver | Merged once at start, after the operator's |
| Catalog | `DriverCatalog.listCatalog` → `Driver.listCatalog` | Per class or range request, and for an exact model after a `ModeUnavailableError`; iOS keeps its `simctl list` read for 60 s, until an install or removal through Simlock or a `findComponent` that finds a runtime, and a request about to be refused, or refused for its mode, lists again with `fresh` (`drivers/ios/backends/simctl/catalog.ts`, `leasing/acquisition-spec-resolver.ts`); Android keeps only its `avdmanager list device` answer, below |
| Android profile library (16) | `drivers/android/profiles/` | Static |
| Android SDK profiles | `avdmanager list device`, kept in `AvdmanagerDeviceList` | Asked by each catalog, each resolve of a model the library lacks, each library provision (seed); run again only when the sdklib jar, the tools' `source.properties`, the user's devices.xml, an image's or add-on's devices.xml, or an `extras/<vendor>/<item>` extra's devices.xml or `source.properties` changed size or modified time, appeared or went, or an image was installed or removed; 30 s limit |
| Android devices.xml | `$ANDROID_USER_HOME/devices.xml`, else `.android/devices.xml` | Each catalog; a resolve no earlier source answered |
| Android system images | `<sdk>/system-images/android-*/<tag>/<abi>` holding a `package.xml` or a `source.properties` (a folder with neither, as an interrupted download leaves, is no image); one built for another CPU is read but never leased or in the catalog (`shared/android-abi` `runsAbi`) | Each resolve, catalog, provision |
| Android fit rule | `drivers/android/image-fit.ts` `fits` | With every image read |
| iOS device types and runtimes | `simctl list -j devicetypes runtimes` | Each resolve, catalog, unless kept (Catalog row) |
| Existing devices | registry snapshot | Each plan |
| Enrolled physical devices | registry snapshot; presence from `Driver.listPresentPhysical` | Each physical plan; presence before each grant |
| Warm targets | `warmPool.targets` (`core/warm-pool/config.ts`), and the kinds the pool learned from leases (`core/warm-pool/learned.ts`, `state.db`) | Every warm-pool pass, downloads off |

Never read: the sdkmanager catalog. A preference list is merged in `daemon/worker-composition.ts`
`modelPreferenceWiring`; nothing else builds it.

## Virtual: request → spec

In `AcquisitionSpecResolver` (`leasing/acquisition-spec-resolver.ts`), a part of `LeaseAcquisitionCoordinator`, no lock held. A `virtualDevices: false` platform is refused first (`VirtualDevicesOffError`), before any catalog read or download:

1. `physical: true` → skip to the physical branch.
   A virtual Android request with no `imageTag` on a worker with `android.defaultImageTag` is tried first as if it named that tag, with downloads off and `defaultTag` set, by which Redroid refuses it as a missing runtime; a `RuntimeMissingError` runs steps 2 to 9 again on the request as it came (ADR 0078).
2. Mode = request's, else the platform default. An iOS mode the worker does not serve is refused (`ModeUnavailableError`; the message names simslim when that is why) here, before step 3 reads or downloads anything; a baseline's mode is checked the same way, and the slim-to-full fallback of step 8 is checked once more (ADR 0082). Any `ModeUnavailableError` except a baseline's runs steps 2 to 9 once more with fresh listings; a mode the worker does not serve is refused again at step 2, before a listing.
3. Shape of the request:
   - exact model, no range → used as is; no catalog read, except that the retry after a `ModeUnavailableError` (step 2) lists `fresh` first, so the driver resolves its OS from a current listing (`leasing/acquisition-spec-resolver.ts`).
   - no model, no range → class (none named = `phone`).
   - range → with a model, the model must be listed in the catalog; without, class.
4. Class → `classCandidates` (`contract/catalog/catalog-match.ts`): each preference name the catalog lists
   (names and aliases, ignoring case) and classes as that class, in list order. First one with
   a paired runtime the request accepts wins. None listed → `UnknownModelError`; none paired → `RuntimeMissingError`.
5. Range → newest paired runtime in range, passed on as an exact version. A range never installs.
6. Image tag → only runtimes whose catalog `images` carry the tag count.
   No image tag → `untaggedRuntimes`: the catalog's `tagOnlyRuntimes` (levels only an ATD image serves) do not count, in steps 4 and 5 and in a gateway's `matchRequest`; when only they match, the refusal names `--image-tag` (ADR 0118).
7. `driver.resolveSpec(exact)`. `RuntimeMissingError` with `downloadable` and `component`, and
   `allowDownload` → `ComponentInstaller` installs, then resolve once more.
8. `checkedSpec`: tag must equal the request's; a non-slim request gets `fullSpec`.
9. Requirement: class or model target, OS (`range`, `exact`, or `installed` for a class with no
   OS), image tag. An exact model gets `exactRequirement(spec)`.

Warm targets go through the same steps (`resolve`) with `allowDownload: false`; a target names no class. A learned kind is already a resolved spec and is kept ready like a target.

## Android `resolveSpec`

1. `DeviceProfileRegistry.resolve(model)`: library → SDK → devices.xml; first name match,
   ignoring case, wins. No match → `UnknownModelError`.
2. Scan installed images, and keep those this machine can run: its own ABI, on x86_64 also 32-bit `x86` (#2916).
3. With `imageTag`: images of that tag (at the requested level); none → `RuntimeMissingError`,
   never downloadable. Level = requested, else newest that fits. A bare requested level no image spells literally (`37`) takes its `.0` spelling (`37.0`), never a minor (`37.1`) (`drivers/android/backends/avd/system-images.ts`, `zeroMinorFallback`).
4. Without: fitting API levels, automated test device (ATD) images left out; level = requested
   (a bare one no fitting image spells literally takes its `.0` spelling, `drivers/android/backends/avd/system-images.ts` `zeroMinorFallback`), else newest. No fit → `RuntimeMissingError`; downloadable only for an exact level with no
   image this machine can run but ATD ones and a `google_apis` image that would fit. When only ATD images fit, the
   reason says so and names `--image-tag` (ADR 0118).
5. The profile is cached for `provision`. `mode` is ignored: the spec is full.

## iOS `resolveSpec`

1. `imageTag` → `UnsupportedRequestOptionError`.
2. Device type by name, ignoring case. No match → `UnknownModelError`.
3. No OS → newest installed runtime that lists the type and sits inside its min/max range.
4. Exact OS → out of range refused; installed and paired → spec; installed, unpaired refused; not installed → downloadable
   (`component` = the version; below iOS 16 not downloadable).
5. Slim spec only for a slim request on iOS 18.5+. Device type and runtime cached for `provision`.

## Spec → device

`AcquisitionPlanner.plan` (`leasing/acquisition-planner.ts`), under the lock. A device serves
when `mayBeGranted`, same pool mode, and `fits(requirement, spec, classOf)` (`core/domain/domain.ts`):
same platform, same image tag, model equal or `classOf(model)` equal to the class, OS satisfied.
`classOf` reads the catalog entry read during resolution; a device record stores no class.

1. A `ready`, unclaimed device that serves → grant, unless `except` or a need the worker turns off (`slimTurnsOff`, ADR 0105 §4). That reboot waits under memory pressure, or returns `NO_CAPACITY` if the request cannot wait. A driver with `confirmReadyBeforeGrant` (Android) has the device confirmed running under a `boot` claim first, with no shutdown and no wait at `new-devices-paused`; one that does not answer is destroyed and the request plans again. A labelled request on a driver with `nameForLease` (iOS) has the device named under a `boot` claim first (plan `name-ready`), with no boot; the grant stays `warm`, a failed rename is only logged, and a device no longer `ready` at the claim sends the request to plan again.
2. Unless `noWait`: one the warm pool is booting or creating under an ownerless claim (for a target or learned kind, a released device or a request queued behind) → wait.
3. A `shutdown` device that serves → boot it.
4. Else provision the spec, evict an idle device, wait, or `NO_CAPACITY`.

Which waiting requests plan (ADR 0101 §3): with the warm pool off, every queued virtual request plans, oldest first in the order they were admitted, each against the capacity the earlier ones left, and a new request plans at once and joins the back only when refused. With the pool on, only the head of the virtual line plans. A `noWait` request is refused `behind-earlier-request` while a virtual request waits, either way. Every physical waiter plans.

Existing devices are never re-checked against the Android fit rule: an older device serves a
class or range request whenever its OS satisfies it.

## Provision: image and profile

Android `provision`:
1. Profile from the `resolveSpec` cache, else resolved again.
2. Image: installed, fitting, runnable on this machine, at the spec's level. Order host-ABI `google_apis` → host ABI →
   `google_apis` → any (the last two: 32-bit `x86` on x86_64), over images that are not ATD. With a tag: that tag only, host ABI first.
3. `avdmanager create avd -d <seed>`: an SDK profile's own id, else the first
   `avdmanager list device` entry. Then devices.xml `hw.*` keys, or the library profile's
   keys and `boot.prop`, are written over it.

iOS `provision`: `simctl create` with the cached device type and runtime.

## Through a gateway

The gateway reads no catalog entry but the worker's own: a request whose mode is named, or a baseline's, goes only to a worker whose iOS entry does not list `modes` without it, and fails `MODE_UNAVAILABLE` when none does (ADR 0082 §4).

## Physical branch

1. The coordinator: no enrolled, non-deleted device fits (`fitsPhysical`: platform, model
   ignoring case or class, OS exact or range) → `unresolvable-spec`.
2. `planPhysical`: first `ready`, present, unclaimed fitting device no older physical waiter fits.
3. Presence is read outside the lock and checked again inside it before the grant.

Enrolled facts come from `inspectPhysical` at `simlock device add`:
Android model `ro.product.model`, OS = API level, class `phone`;
iOS model `marketingName` (else `productType`), OS `osVersionNumber`, iPad `tablet` else `phone`.
