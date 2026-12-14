# Agent rules: safety invariants

These invariants protect the user's machine. They are enforced centrally in
the cleanup reconciliation loop and the lease path — never bypass them, and
never enforce them only inside an individual rule or driver.

1. **Registry-only destruction.** Simlock only shuts down, erases, or deletes
   devices, AVDs, snapshots, and runtimes that exist in its own registry
   (i.e. that simlock created). Everything else on the machine is strictly
   read-only. This includes `doctor --fix` and `nuke`.

   A driver may also destroy its own sources (ADR 0061 §1): the seeds and
   baselines it keeps in its sources set, by an id its source table holds.
   `doctor --purge-orphans` may also delete a simulator in the sources set
   that no table row names. Nothing outside the sources set is reached this way.
   An iOS seed's throwaway simulator, which sits in the device set the copies
   live in, may be deleted too, only by the UDID its source's `making` row
   stores ([ADR 0076](../adr/0076-an-ios-clone-names-only-its-own-folders-before-its-first-boot.md) §1).

   A Redroid container (the Android driver's `redroid` backend, [ADR
   0102](../adr/0102-an-android-worker-may-run-several-device-backends-and-redroid-is-one.md))
   is destroyed by the lease that holds it, through the record the registry
   holds. `doctor --purge-orphans` may also remove a container on the
   operator's engine that carries this instance's label and
   `simlock.backend=redroid` and that no table row names. A container of
   another instance, or with none of these labels, is never reached.

   A physical device is the one kind of registry device Simlock did not
   create. It is Simlock's to act on only through its enrollment record,
   and the only destructive act that record allows is uninstalling a
   user-installed app that is not on its enrollment app list. Simlock never
   erases, reboots, shuts down or unpairs a physical device, and never runs
   a command on one that is not enrolled, except `device add`'s read-only
   inspection, which a worker with `devices.autoEnroll` runs on a phone plugged in
   by USB ([ADR 0073](../adr/0073-a-worker-may-enrol-the-phones-plugged-into-it.md) §5), or under
   `android.networkDevices` one reached over the network ([ADR 0080](../adr/0080-an-android-worker-may-enrol-phones-reached-over-the-network.md) §4),
   and, under `android.networkDevices`, `adb connect` for an enrolled
   address and the read-only inspection and hardware-serial read that may
   reach a phone answering at an enrolled address that is not the enrolled
   one ([ADR 0080](../adr/0080-an-android-worker-may-enrol-phones-reached-over-the-network.md) §5)
   ([ADR 0022](../adr/0022-a-physical-device-is-a-second-device-type-the-core-knows.md) §3).

   A component (an iOS simulator runtime or an Android system image) is
   removed only through its record: `ComponentInstaller.remove`, from an
   admin's explicit `component.remove`, and only when a component record's
   receipt equals the receipt of what is installed now
   ([ADR 0010](../adr/0010-components-have-one-owner-in-the-core.md) §5, §8).
   It is never removed while any device uses it: Simlock's own in any state
   but `deleted`, or a foreign one the driver counts as a user, running or
   not. On iOS a foreign user is a simulator that has been used at least
   once, because macOS creates unused ones by itself for every installed
   runtime; on Android every AVD in the user's AVD home is one. Unused
   simulators are left in place, and the removal reports them. Nothing
   removes a component on its own — no cleanup rule, idle tier or
   disk-pressure reaction. To count foreign devices a driver may read the
   platform's default device locations (the machine's default simulator set,
   the user's own AVD home), and never writes there. Simlock never deletes a file in the macOS asset store: it
   asks `simctl` to delete the runtime and reports what `simctl` left.

   There are exactly three exceptions; the first two are opt-in. The first,
   `doctor --purge-orphans`, may destroy a device that sits inside a *validly-marked Simlock device root*
   but has no registry record (see
   [ADR 0001](../adr/0001-simlock-owned-device-roots.md)). Root membership is a
   second, independent proof of ownership — nothing outside Simlock can put a
   device in that root, and Simlock never adopts a root it did not create
   empty. The exception is deliberately narrow: it is reachable only from that
   explicit command, never from the reaper, a cleanup rule, an idle tier, or
   `doctor --fix`. The reason is structural, not stylistic — every central
   safety filter in the reaper is written over registry records, and an orphan
   has none, so an orphan proposal would bypass the entire safety net rather
   than be checked by it. Keep marker validation off every unattended
   destruction path. The second, `nuke --delete-devices` over the set of an iOS
   driver that refused to start (`device-set-changed`, `invalid-device-set`),
   destroys what that driver's own Simlock set lists, after `revalidateRoot` has
   proved the root ours again before each destroy; it never touches Xcode's set
   (ADR 0001 §6, #2118).
   Under iOS `drivers.ios.deviceSet: "default"` there is no Simlock root: the
   second proof is a device's durable mark naming this instance, and only such
   a device is an orphan ([ADR 0048](../adr/0048-an-ios-worker-may-keep-its-simulators-in-xcodes-device-set.md)
   §2). The same narrowness applies to it. The third, on a macOS worker,
   is the agent-device module's runner build at start: it may delete any
   simulator in its private set, `<data folder>/agent-device-runner-build/set`,
   and only there; the path is the second proof, and the set is never
   registered, leased or reaped
   ([ADR 0116](../adr/0116-a-macos-worker-may-make-and-delete-a-throwaway-simulator-in-a-private-set-to-build-agent-devices-ios-runner.md) §2).
2. **Never touch a leased device.** No cleanup rule, reclaim, or reconcile
   action may target a device in `leased` state. The reaper filters this
   centrally; rules must not rely on their own checks. There is exactly one
   deliberate exception: crash recovery, in
   `ManagedDeviceLifecycle.recoverLeased`. The guard there is *inverted*, not
   removed — every other operation's target check requires "no lease
   references this device"; recovery's requires "a lease references this
   device, and its id is exactly the one recovery was authorised for". Any
   other lease, no lease, or a lease that has moved on all fail the check the
   same as before. The exception is also narrow in what it may do: it only
   ever reboots (`makeReady`) an already-provisioned device, never erases,
   destroys, or re-provisions one — recovering a crashed process is not the
   same privilege as recovering a lost device, and this rule does not grant
   the latter. No cleanup rule, reclaim path, or reconcile action gains any
   version of this ability; it lives nowhere but this one lease-scoped guard.
3. **Cleanup rules propose, the reaper disposes.** Rules are pure functions
   over a read-only registry view returning proposed actions. A rule that
   executes side effects directly is a bug regardless of what it does.
4. **No implicit multi-GB downloads.** A download starts only with explicit
   consent, and one function, `effectiveAllowDownload(policy, requested)`,
   decides whether it has it. A lease request for a missing runtime / system
   image passes its own `--allow-download` (or MCP's `allowDownload`); an
   admin's `component install` passes `true`, because the command itself is
   the consent. Under `downloads.policy: "on-request"` that is all it takes;
   `"always"` consents for every lease request too; `"never"` refuses every
   download, the explicit install included -- no role and no operation
   overrides it. Warm-pool provisioning and startup convergence never
   trigger a download under any policy: re-readiness and startup reuse specs
   already committed to the registry, and a warm target resolves its spec with
   downloads off, so a runtime that is missing leaves it short.
5. **Destructive CLI commands confirm or require `--yes`**
   (`release --all`, `nuke`). `cleanup` must always support `--dry-run`.
6. **Every destructive action is attributable.** Log/emit which rule or
   command caused it, on what target, and why (e.g. "idle 47m > T2=30m").
7. **Reconcile before trusting state.** On daemon startup (and in `doctor`),
   compare the registry against `simctl`/`adb` reality before acting on it;
   registry entries whose device vanished are marked, not silently recreated
   or re-deleted. "Reality" means the contents of Simlock's own device roots,
   scoped by `simctl --set` and `ANDROID_AVD_HOME` — never the machine's
   default device locations. For a Redroid device it is the containers the
   operator's engine lists under this instance's label (`docker ps -a`). (Under iOS `deviceSet: "default"`, reality is Xcode's set read through
   devices whose durable mark names this instance, ADR 0048 §2.) For a physical device, reality is the platform
   tool's list of USB devices (under `android.networkDevices`, network phones too), read only for enrolled IDs. The one read made beyond
   enrolled IDs is the host-level USB list, `listAttachedPhysical()` (ADR 0073 §5); under
   `android.networkDevices` it also lists network transports, never an emulator (ADR 0080 §5).
8. **Ownership is proven, never inferred.** A device is Simlock's because it
   lives inside a validly-marked Simlock root, not because of what it is
   called. `Driver.listManaged()` must answer from root membership; the
   `simlock-` / `simlock_` naming is a cosmetic label with no authority behind
   it. Never treat a name, a prefix, or a serial-to-name attribution as
   evidence of ownership — a user can create a device with any name. A Redroid
   container is Simlock's because it carries this instance's `simlock.instance`
   label, never because of its name ([ADR 0102](../adr/0102-an-android-worker-may-run-several-device-backends-and-redroid-is-one.md) §6). Under iOS
   `deviceSet: "default"` the proof is the device's durable mark naming this
   instance, not root membership (ADR 0048 §2). A
   physical device is Simlock's because an admin enrolled it, or the worker did under
   `devices.autoEnroll`;
   `listPresentPhysical()` answers only for enrolled IDs; `listAttachedPhysical()`
   is the exception, a host-level list that names no phone and sends nothing to one;
   under `android.networkDevices` it also lists network transports (ADR 0080 §5).
9. **Root validation fails closed.** If a device root is missing its marker,
   carries another instance's marker, is a symlink, or has the wrong owner or
   permissions, that platform's driver does not start and Simlock reports why. Under iOS
   `deviceSet: "default"` there is no root to validate; the driver instead
   refuses to start while devices remain in the other setting's location (ADR
   0048 §3).
   After a failed root validation, never fall back to the default device
   location, and never adopt or mark a
   root Simlock did not create empty itself. The same applies to Simlock's adb
   server port: if it is occupied, the Android driver fails rather than
   attaching to whatever server is already listening there. Physical Android
   devices are the one exception, and they never use Simlock's server: they
   are reached through the host's default adb server, which Simlock never
   stops. Right before each physical command, Simlock checks that server's
   adb protocol version, and sends nothing when it differs or the server
   does not answer.
10. **Anything that arrives over the wire is a claim, not a fact.** A peer's
    stated identity, an echoed owner, a lease id, a tool name, a command's
    arguments: validate shape and bounds *before* authenticating on them,
    and never store one unbounded or unsanitized. Match structured input by
    structure — parse it, compare by position or field — never by substring
    or prefix, which accepts everything the author forgot to think of.
    Input that does not match something known is refused, not passed
    through: unknown fails closed. This is rule 8 ("ownership is proven,
    never inferred") applied to the network rather than to devices, and it
    binds a gateway relaying a worker's answer exactly as much as it binds a
    daemon reading a client's request.
