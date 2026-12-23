# Architecture decision records

One file per decision that shapes the system and would be expensive to
reverse. An ADR explains *why* a choice was made, so a later reader (human or
agent) can tell a deliberate constraint from an accident.

Naming: `NNNN-kebab-case-title.md`, numbered in the order decisions are
accepted. Numbers are never reused, and an ADR is never edited to say
something different — a decision that changes gets a new ADR that supersedes
the old one, and the old one's Status is updated to point at it.

Show the decision, not only describe it. Where it helps the reader, add
Mermaid diagrams: a flowchart of the modules or processes involved and how
they depend on each other, before and after the decision; a sequence
diagram of a request or flow the decision changes, failure paths included;
a state diagram when it changes the states a lease, device or worker can
be in. Each diagram has at most about ten boxes, and the text still states
the decision on its own.

Status values:

- **Proposed** — under discussion, not binding.
- **Accepted** — binding. Code that contradicts it is a bug.
- **Accepted — not yet implemented** — binding as a target; the code has not
  caught up. The ADR and the spec of the issue that links it are the
  specification. The PR that implements a change updates the docs it makes
  true. ADRs 0004 and 0005 were accepted with their docs already rewritten to
  the end state; for those two the docs are the specification too, and
  nobody "fixes" them back to match current behaviour.
- **Superseded by NNNN** — no longer binding; read the replacement.

An ADR's status follows the feature that produced it, per
[agent-rules/delivery.md](../agent-rules/delivery.md): it is *Proposed*
while the feature is still `feature:spec`, becomes *Accepted — not yet
implemented* when the feature leaves that state, and becomes *Accepted*
when the feature closes. An ADR that is *Accepted — not yet implemented*
with no open feature behind it is a gap: either the feature is missing or
the status is stale.

| ADR | Title | Status |
|---|---|---|
| [0001](0001-simlock-owned-device-roots.md) | Simlock-owned device roots | Accepted; ownership proof and the adb server narrowed by 0022 for physical devices; per-home isolation as a user feature superseded by 0034; §1's layout narrowed by 0036 (`state.db`); §1, §2, §3, §5, §6 and §7 narrowed by 0048 for iOS under `deviceSet: "default"`; Consequences' two-instance line narrowed by 0059; §1, §3, §4, §5 and §6 narrowed by 0061; §4's "cannot see" line narrowed by 0064; "Not a security boundary" narrowed by 0103 for a sandboxed worker; §2's root membership and §5 and §6 narrowed by 0102 for Redroid containers; §6's `nuke` over a refused iOS driver narrowed by 0128 |
| [0002](0002-opt-in-slim-ios-simulators.md) | Opt-in slim iOS simulators | Accepted; §2, §3, §5, §8, §9, the overrides' location and the no-enable-pass cost superseded by 0060; §10 narrowed by 0060 |
| [0003](0003-one-typed-daemon-contract-behind-every-frontend.md) | One typed daemon contract behind every frontend | Accepted; §3 and §5 narrowed by 0110 |
| [0004](0004-ttl-first-leases-on-every-transport.md) | TTL-first leases on every transport | Accepted — partly implemented: §2 (the CLI exits when its socket drops instead of keeping its lease); §1 and §3 narrowed by 0094 |
| [0005](0005-gateway-and-worker-modes.md) | Gateway and worker modes | Accepted — partly implemented: §16, §19a', §19c and §27a; requirement 1, the `mode` key and the two-homes setup superseded by 0034; requirement 3's joined-worker HTTP permission superseded by 0039; §19c's piped stdin narrowed by 0058; items 10 and 11, decision 5 and requirements 14 and 30 narrowed by 0074; Non-goals (port forwarding) narrowed by 0054 and 0064; Non-goals (file transfer) and §19b′ narrowed by 0067; requirements 12 and 31, decision 9 and the Users line narrowed by 0097; §19a's text-only output narrowed by 0108; requirements 7 and 22 narrowed by 0109; §31 narrowed by 0126; §34 and its rejected alternative narrowed by 0140 for `doctor.run`; §19a, §19b′ and §19e narrowed by 0141 |
| [0006](0006-events-and-log-are-two-records.md) | Events and the daemon log are two records | Accepted; §2 narrowed by 0032 (the event record is a database) |
| [0007](0007-a-lease-request-chooses-the-device-mode.md) | A lease request chooses the device mode | Accepted; §8 narrowed by 0105 |
| [0008](0008-the-catalog-pairs-models-with-runtimes-and-status-carries-host-facts.md) | The catalog pairs models with runtimes, and status carries host facts | Accepted; §3 narrowed by 0025 on Android, §9 by 0078 |
| [0009](0009-gateway-routing-is-a-list-of-stages.md) | Gateway routing is a list of stages, and a request that cannot be served fails at once | Accepted — partly implemented: §6's `defaultRuntime` rule; §3's download line, §4's row 4 and the walk that rejects there, and its Consequence narrowed by 0115; §2 narrowed by 0121; §5 narrowed by 0126 |
| [0010](0010-components-have-one-owner-in-the-core.md) | Components are installed, recorded and removed through one owner in the core | Accepted; §7's "a gateway has no download policy of its own" and "a gateway never asks for a download" superseded by 0115; §3, §6 and §9 narrowed by 0115; §1, §2, §3 and §8 narrowed by 0102; §2 narrowed by 0148 |
| [0011](0011-the-console-is-a-built-app-the-daemon-serves.md) | The console is a built app the daemon serves at `/` | Accepted; §6 narrowed by 0110 |
| [0012](0012-a-worker-answers-the-fleet-operations-as-a-fleet-of-one.md) | A worker answers the fleet operations as a fleet of one | Accepted |
| [0013](0013-the-console-reads-routes-and-follows-the-event-stream.md) | The console reads the routes and follows the event stream | Accepted; §3 superseded by 0044 |
| [0014](0014-an-event-has-one-id-minted-where-the-fact-happened.md) | An event has one id, minted where the fact happened | Accepted; §6 narrowed by 0021 |
| [0015](0015-a-lease-request-is-a-set-of-constraints.md) | A lease request is a set of constraints, and the catalog says which class each model is | Accepted; §3 narrowed by 0022 for physical devices; §3–5 narrowed by 0025 on Android; §4, §5 and §8 narrowed by 0118 |
| [0016](0016-usage-figures-are-derived-on-read-from-the-event-history.md) | Usage figures are derived on read from the event history | Accepted — partly implemented: the event and retention parts are built, the reader (§1, §5–§8) is not; §6's fleet join and a Consequence superseded by 0021; §1 and §4 superseded by 0032 |
| [0017](0017-the-warm-pool-is-a-module-beside-the-lease-transaction.md) | The warm pool is a module beside the lease transaction, not a step in it | Accepted — partly implemented: §3 (the release path still calls into the pool); §2, §4, §5 and §8 narrowed by 0038; §5 step 3 narrowed by 0051; binds only a worker that turns the pool on, per 0101 |
| [0018](0018-leasing-is-one-module-and-every-module-is-entered-through-its-index.md) | Leasing is one module, and every module is entered through its index | Accepted — partly implemented: §3 and §4's warm-pool name rule; §4's path rules superseded by 0027; §1's one-write wording narrowed by 0036 |
| [0019](0019-startup-ends-every-lease-whose-device-is-not-running.md) | Startup ends every lease whose device is not running | Accepted; §1–2 narrowed by 0022 for physical devices; §4 narrowed by 0036 (a replay reads the current device); §2 narrowed by 0102 (a backend not running is unreadable) |
| [0020](0020-a-requester-may-choose-its-lease-id.md) | A requester may choose its lease id, and the gateway passes it through bare | Accepted; §1 superseded in part by 0074 |
| [0021](0021-a-gateway-dispatch-is-a-probe-and-names-its-fleet-request.md) | A gateway dispatch is a probe, and the gateway records every fleet request's outcome | Accepted — partly implemented: §5 (usage figures) is not built; §5's `requests` and requester-row bullets narrowed by 0135 |
| [0022](0022-a-physical-device-is-a-second-device-type-the-core-knows.md) | A physical device is a second device type the core knows | Accepted; amends 0001 §3 and §5, 0015 §3 and 0019 §1–2 for physical devices; §3, §5 and §6 narrowed by 0073; §6 and §7 narrowed by 0080 |
| [0023](0023-agent-device-is-served-by-an-optional-edge-module.md) | agent-device is served by an optional edge module, and the simlock lease is the only clock | Accepted; §1 narrowed by 0026 for gateway mode; §3 narrowed by 0030 (no reap while turned off); §3–4 superseded in part by 0043; §1, §3–4 narrowed by 0046; §2 and §4 narrowed by 0070; §3 narrowed by 0116; §3 superseded in part by 0071; §3 and §4 narrowed by 0141 |
| [0024](0024-leasing-calls-lease-end-participants-before-reclaim.md) | Leasing calls lease-end participants before it reclaims a device | Accepted |
| [0025](0025-simlock-ships-android-profiles-and-a-model-pairs-only-with-images-that-fit.md) | Simlock ships Android device profiles, and a model pairs only with images that fit it | Accepted; §4 narrowed by 0078; §4 and §7 narrowed by 0118 |
| [0026](0026-agent-device-through-a-gateway-relays-over-the-uplink.md) | agent-device through a gateway: workers advertise capabilities, and the host link relays over the uplink | Accepted; §2 narrowed by 0028 for relayed bodies; §3's in-process link narrowed by 0043; §1 narrowed by 0067 (a core relay target) and 0091 (a tag is a capability) |
| [0027](0027-dependency-cruiser-checks-every-component-boundary.md) | dependency-cruiser checks every component's boundary and the module graph | Accepted; §1's "every rule about which path a file may import" and the rejection of a test of our own that walks the imports narrowed by 0106, for the §2 count and the §3 share |
| [0028](0028-the-uplink-carries-byte-channels-and-small-messages-go-first.md) | The uplink carries byte channels beside its messages, and small messages go first | Accepted; §4 narrowed by 0049 and, for a file PUT's deadline, 0067 |
| [0029](0029-host-load-is-an-optional-module-whose-readings-ride-on-status.md) | Host load is an optional module whose readings ride on status | Accepted; Context's "nothing acts on them", §1's "nothing that decides reads the readings" and §7 narrowed by 0068 |
| [0030](0030-optional-modules-share-one-contract-and-load-only-when-turned-on.md) | Optional modules share one contract and load only when turned on | Accepted; §2 narrowed by 0046 and 0088; §3 narrowed by 0049 and 0088; §7 narrowed by 0088; §5 narrowed by 0091 |
| [0031](0031-a-physical-iphone-streams-through-coredevice-behind-a-screen-source-seam.md) | A physical iPhone streams through CoreDevice's media stream, behind a screen-source seam | Accepted; Consequences' unchanged-stream line narrowed by 0075; §1 and §3 narrowed by 0136 |
| [0032](0032-the-event-history-is-a-sqlite-database-with-projections-beside-it.md) | The event history is a SQLite database, with projections beside it | Accepted; §1 narrowed by 0036 |
| [0033](0033-a-sign-in-proxy-is-a-second-way-to-sign-in-and-auth-is-one-module.md) | A sign-in proxy is a second way to sign in, and auth is one module | Accepted; §2 and §4 narrowed by 0110; §6 narrowed by 0146 |
| [0034](0034-one-worker-per-user-and-the-folder-says-what-a-daemon-is.md) | One worker per user, and the folder says what a daemon is | Accepted; §1's "no new lock" narrowed by 0059 |
| [0035](0035-a-gateway-sends-chosen-fleet-events-to-webhook-destinations.md) | A gateway sends chosen fleet events to webhook destinations | Accepted; §1, §3 and §4 narrowed by 0109 |
| [0036](0036-daemon-state-is-a-sqlite-database-whose-tables-each-owner-keeps.md) | Daemon state is a SQLite database, and each owner keeps its own tables | Accepted |
| [0037](0037-the-console-acts-through-the-http-routes-on-base-ui.md) | The console acts through the HTTP routes, on Base UI | Accepted; §3 extended and narrowed by 0095 |
| [0038](0038-the-warm-pool-learns-its-kinds-from-leases-and-boots-for-every-queued-request.md) | The warm pool learns its kinds from leases, and boots for every queued request | Accepted; §3, §8 and an alternative narrowed by 0051; §4 narrowed by 0050 (proposed); §1, §4, §5 and §8 narrowed by 0062; §2 and §3 narrowed by 0069; §1 and §6 narrowed by 0101; §7 and the burst line of Consequences narrowed by 0117 for iOS simulator boots; the rest binds only a worker that turns the pool on, per 0101 |
| [0039](0039-joined-workers-refuse-their-own-http-listener.md) | Joined workers refuse their own HTTP listener | Accepted; narrowed by 0046 |
| [0040](0040-every-http-route-is-declared-once-and-the-openapi-document-is-built-from-the-declarations.md) | Every HTTP route is declared once, and the OpenAPI document is built from the declarations | Accepted; its stream-route example stale since 0045; §2 narrowed by 0146 |
| [0041](0041-the-daemon-can-run-under-the-users-service-manager.md) | The daemon can run under the user's service manager | Accepted; §3 narrowed by 0112 on macOS; §1, §2, §6, §7, §8 and an alternative narrowed by 0134 on macOS; §3 and §9 narrowed by 0138 on macOS |
| [0042](0042-simlock-updates-itself-through-a-frozen-call-and-a-detached-updater.md) | Simlock updates itself through a frozen call and a detached updater | Accepted; narrows 0009's `takes-requests` stage; §5, §7, §8 and §10 narrowed by 0147 |
| [0043](0043-physical-devices-reach-agent-device-through-a-second-daemon.md) | Physical devices reach agent-device through a second daemon on the worker | Accepted; supersedes 0023 §3–4 in part; §4 narrowed by 0046; §1 narrowed by 0116 |
| [0044](0044-the-console-reads-what-its-page-shows-and-events-mark-it-stale.md) | The console reads what its page shows, and events mark it stale | Accepted; supersedes 0013 §3 |
| [0045](0045-a-devices-screen-streams-to-operators-not-a-leases.md) | A device's screen streams to operators, not a lease's | Accepted; §2 narrowed by 0049 and 0110, §5 by 0079 |
| [0046](0046-a-standalone-worker-serves-agent-device-by-default-with-a-private-profile.md) | A standalone worker serves agent-device by default and hands local agents a private profile | Accepted; narrows 0023 §1, §3–4, 0030 §2, 0039 and 0043 §4; §1 narrowed by 0088 |
| [0047](0047-device-exec-fills-in-the-leases-device.md) | `device.exec` fills in the lease's device, and refuses another | Accepted; extends 0005 §19a; narrows 0003 §11 for one MCP tool; §6 narrowed by 0139; §1 and §2 narrowed by 0141 |
| [0048](0048-an-ios-worker-may-keep-its-simulators-in-xcodes-device-set.md) | An iOS worker may keep its simulators in Xcode's device set | Accepted; narrows 0001 §1, §2, §3, §5, §6 and §7 for iOS under `deviceSet: "default"`; §1 and "an accident boundary" narrowed by 0103 for a sandboxed worker; §3 narrowed by 0128 |
| [0049](0049-a-lease-holder-watches-and-drives-its-devices-screen.md) | A lease holder watches and drives its device's screen | Accepted; §3 narrowed by 0052; §4 narrowed by 0085 |
| [0050](0050-an-operator-can-forget-a-learned-warm-kind.md) | An operator can forget a learned warm kind | Accepted; how `warm forget` matches a baseline kind narrowed by 0062; binds only a worker that turns the pool on, per 0101 |
| [0051](0051-configured-warm-targets-come-first-and-learning-can-be-turned-off.md) | Configured warm targets come first, and learning can be turned off | Accepted; binds only a worker that turns the pool on, per 0101 |
| [0052](0052-an-ios-simulator-takes-serve-sims-rotation.md) | An iOS simulator takes serve-sim's rotation | Accepted; narrows 0049 §3 on iOS simulators; §4 narrowed by 0075 |
| [0053](0053-the-daemon-owns-each-leases-device-input.md) | The daemon owns each lease's device input, and `device.rotate` uses it | Accepted; narrows 0049 §4 and 0052 §1 |
| [0054](0054-a-lease-holder-tunnels-device-ports-to-its-own-machine.md) | A lease holder tunnels device ports to its own machine | Accepted; narrows 0005 Non-goals (port forwarding); §2, §5 and §6 and the iOS Consequence narrowed by 0064 |
| [0058](0058-through-a-gateway-simlock-adb-and-simctl-send-stdin-only-with-stdin.md) | Through a gateway, `simlock adb` and `simlock simctl` send stdin only with `--stdin` | Accepted; narrows 0005 §19c |
| [0059](0059-a-worker-with-real-drivers-holds-a-per-user-lock.md) | A worker with real drivers holds a per-user lock | Accepted; narrows 0034 §1 |
| [0060](0060-ios-slim-writes-launchd-overrides-while-the-simulator-is-shut-down.md) | iOS slim writes launchd overrides while the simulator is shut down | Accepted; supersedes 0002 §2, §3, §5, §8, §9; §1 and §2 narrowed by 0083; §1 and §2 narrowed by 0105 |
| [0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md) | Every virtual device is a copy of a source, and a baseline is a named source | Accepted; narrows 0001 §1, §3, §4, §5, §6, 0007 §6, 0009 §2, §4, §6, 0015 §6–7, 0038 §5 and 0060 §4; §5 narrowed by 0062; §1 and §2 narrowed by 0090, 0102 and 0104; §3 narrowed by 0120 |
| [0062](0062-the-warm-pool-learns-a-baseline-after-repeated-leases-and-follows-its-newest-version.md) | The warm pool learns a baseline after repeated leases, and follows its newest version | Accepted; binds only a worker that turns the pool on, per 0101; narrows 0038 §1, §4, §5, §8, 0050 and 0061 §5 |
| [0063](0063-a-big-module-is-one-composition-root-over-parts-that-own-their-state.md) | A big module is one composition root over parts that own their state | Accepted |
| [0064](0064-a-tunnel-reaches-an-ios-simulators-ports-and-an-emulators-adb-port.md) | A tunnel reaches an iOS simulator's ports and an emulator's adb port | Accepted; narrows 0054 §2, §5, §6, 0001 §4 and 0005 Non-goals; §2 and §3 narrowed by 0103 for a sandboxed worker |
| [0065](0065-a-driver-owns-its-config-keys-and-a-module-takes-the-sections-it-reads.md) | A driver owns its config keys, and a module takes the config sections it reads | Accepted |
| [0066](0066-a-slim-lease-may-keep-named-categories-running.md) | A slim lease may keep named categories running | Accepted; narrows 0007 §8, §9, 0008 §4, §9, 0009 §2, §4 and 0060 §1, §2, §6; §2 narrowed by 0083; §2 and §3 narrowed by 0105 |
| [0067](0067-a-lease-has-a-file-folder-on-its-worker-that-http-callers-fill-and-read.md) | A lease has a file folder on its worker that HTTP callers fill and read | Accepted; narrows 0005 Non-goals (file transfer) and §19b′, 0026 §1 (a core relay target) and 0028 §4 (a file PUT's deadline); §4 and §5 narrowed by 0141 |
| [0068](0068-a-worker-pauses-warming-and-new-devices-under-host-memory-pressure.md) | A worker pauses warming and new devices under host memory pressure | Accepted; narrows 0029, adds a rank stage to 0009 |
| [0069](0069-a-learned-kind-keeps-one-ready-copy-while-its-copies-are-leased.md) | A learned kind keeps one ready copy while its copies are leased | Accepted; binds only a worker that turns the pool on, per 0101; narrows 0038 §2 and §3 |
| [0070](0070-test-runners-drive-a-lease-through-the-agent-device-front.md) | Test runners drive a lease through the agent-device front: boot is answered, a close may keep the lease, and each lease is its own tenant | Accepted; narrows 0023 §2 and §4; §2 narrowed by 0071 |
| [0071](0071-a-restart-re-allocates-a-live-agent-device-lease.md) | A restart re-allocates a live agent-device lease on its device | Accepted; supersedes 0023 §3 in part; narrows 0070 §2 |
| [0073](0073-a-worker-may-enrol-the-phones-plugged-into-it.md) | A worker may enrol the phones plugged into it | Accepted; narrows 0022 §3, §5 and §6; §2 and §5 narrowed by 0080, §5 by 0095 |
| [0074](0074-an-admission-command-ranks-or-refuses-a-gateway-request-and-an-ended-chosen-lease-id-is-remembered.md) | An admission command ranks or refuses a gateway request, and an ended chosen lease id is remembered | Accepted; narrows 0005 items 10 and 11, decision 5 and requirements 14 and 30; supersedes 0020 §1 in part |
| [0075](0075-a-foldable-simulator-streams-the-panel-in-use-and-a-stream-may-change-size.md) | A foldable simulator streams the panel in use, and a stream may change size while it runs | Accepted; narrows 0031's Consequences and 0052 §4 |
| [0076](0076-an-ios-clone-names-only-its-own-folders-before-its-first-boot.md) | An iOS clone names only its own folders before its first boot | Accepted; narrows 0061 §1, §2 and §4; §1 and §2 narrowed by 0090; §3 narrowed by 0104 |
| [0077](0077-the-repository-is-a-workspace-and-its-packages-release-together-under-one-version.md) | The repository is a workspace, and its packages release together under one version | Accepted |
| [0078](0078-an-android-worker-tries-its-default-image-tag-first-and-falls-back-to-none.md) | An Android worker tries its default image tag first, and a lease falls back to none | Accepted; §2 narrowed by 0102; §3 narrowed by 0118 |
| [0079](0079-one-capture-per-device-is-shared-by-every-viewer-and-every-capture-sends-a-key-frame-every-5-s.md) | One capture per device is shared by every viewer, and every capture sends a key frame at least every 5 s | Accepted; narrows 0045 §5 |
| [0080](0080-an-android-worker-may-enrol-phones-reached-over-the-network.md) | An Android worker may enrol phones reached over the network | Accepted; narrows 0022 §6 and §7, and 0073 §2 and §5 |
| [0081](0081-a-remote-caller-speaks-the-daemon-protocol-over-one-websocket-path-with-its-tokens-identity.md) | A remote caller speaks the daemon protocol over one WebSocket path, with its token's identity | Accepted; narrows 0003 §4, §5 and §10, and 0005 §19c; §1 and §2 narrowed by 0146 |
| [0082](0082-a-worker-may-serve-only-some-ios-device-modes.md) | A worker may serve only some iOS device modes | Accepted; narrows 0007 §1, §3 and §4, 0008 §1 and §9, 0009 §2, §3, §4 and §5 |
| [0083](0083-a-worker-may-turn-single-slim-services-on-or-off-beside-its-categories.md) | A worker may turn single slim services on or off beside its categories | Accepted; narrows 0060 §1, §2 and 0066 §2; §2 and §3 narrowed by 0105 |
| [0084](0084-a-worker-may-serve-a-platforms-enrolled-phones-only.md) | A worker may serve a platform's enrolled phones only | Accepted; narrows 0022 and 0009 §4; §1 and the Consequences' whole-SDK line narrowed by 0102 |
| [0085](0085-an-ios-simulator-takes-keys-on-every-runtime-and-the-app-switcher-and-lock.md) | An iOS simulator takes keys on every runtime, and the app switcher and Lock | Accepted; narrows 0049 §4 |
| [0086](0086-on-windows-the-daemon-service-is-a-logon-task-that-runs-a-simlock-supervisor.md) | On Windows the daemon service is a logon task that runs a Simlock supervisor | Accepted; narrows 0041 §1, §3, §4, §5 and §8 |
| [0087](0087-the-unit-tests-run-on-windows-in-ci-and-a-list-of-files-still-failing-there-only-shrinks.md) | The unit tests run on Windows in CI, and a list of files still failing there only shrinks | Accepted; narrows testing rule 5; §1 narrowed by 0096 and 0127 |
| [0088](0088-a-macos-worker-checks-fseventsd-when-doctor-runs.md) | A macOS worker checks fseventsd's memory when doctor runs, and an optional module may be on by default on a macOS worker | Accepted; narrows 0030 §2, §3 and §7, and 0046 §1 |
| [0089](0089-an-android-streams-scrcpy-command-line-stays-under-256-bytes.md) | An Android stream's scrcpy command line stays under 256 bytes | Accepted |
| [0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md) | A seed is settled in the background and replaced by its settled copy | Accepted; narrows 0061 §1 and §2 and 0076 §1 and §2; §3 narrowed by 0104; §2 and §3 narrowed by 0107; §2 and a Consequence narrowed by 0119; §2 narrowed by 0123 |
| [0091](0091-an-operator-names-a-workers-tags-and-a-lease-may-require-them.md) | An operator names a worker's tags, and a lease may require them | Accepted; narrows 0026 §1 and 0030 §5; §2 narrowed by 0102 |
| [0092](0092-an-enrolled-device-and-a-platforms-virtual-devices-carry-tags-a-lease-may-require.md) | An enrolled device and a platform's virtual devices carry tags a lease may require | Accepted; §2 and §3 narrowed by 0102 |
| [0093](0093-an-agent-or-operator-token-may-carry-an-expiry.md) | An agent or operator token may carry an expiry | Accepted; narrows 0081 §2; §1 extended by 0110 |
| [0094](0094-a-worker-ends-a-lease-whose-device-goes-unused.md) | A worker ends a lease whose device goes unused | Accepted; narrows 0004 §1 and §3 |
| [0095](0095-the-console-offers-phone-actions-on-a-worker-and-a-worker-lists-the-phones-it-could-enrol.md) | The console offers phone actions on a worker, and a worker lists the phones it could enrol | Accepted; extends 0037 §3 and narrows it for the Inbox, and narrows 0073 §5 |
| [0096](0096-the-windows-unit-tests-run-in-three-shards-and-only-when-a-change-can-differ-on-windows.md) | The Windows unit tests run in three shards, and on a pull request only when its change can give another result on Windows | Accepted; narrows 0087 §1; §1 narrowed by 0127 |
| [0097](0097-a-joined-worker-may-refuse-local-leases.md) | A joined worker may refuse local leases | Accepted; narrows 0005 requirement 12 and decision 9 |
| [0098](0098-a-lease-owner-hands-one-lease-to-an-agent-with-a-credential-that-dies-with-it.md) | A lease owner hands one lease to an agent with a credential that dies with it | Accepted; narrows 0023 §2 and §4, 0026 §5, 0033 §2 and §4, 0070 §3, 0071 §4 and 0081 §2 |
| [0099](0099-the-daemon-owns-config-json-while-it-runs-and-the-console-edits-settings-through-it.md) | The daemon owns config.json while it runs, and the console edits settings through it | Accepted; extends 0037 §3; narrows 0003 §11; §1 narrowed by 0132; §5 narrowed by 0147 |
| [0099](0099-the-daemon-owns-config-json-while-it-runs-and-the-console-edits-settings-through-it.md) | The daemon owns config.json while it runs, and the console edits settings through it | Accepted; extends 0037 §3; narrows 0003 §11; §1 narrowed by 0132; §1 and §5 narrowed by 0141 |
| [0100](0100-a-lease-folder-holds-folders-and-simlock-copies-them-into-and-out-of-an-apps-container.md) | A lease's folder holds folders, and Simlock copies them into and out of an app's container | Accepted; narrows 0067 §1 and §3 and 0081 §3 |
| [0101](0101-the-warm-pool-is-off-by-default-and-deprecated-and-leasing-serves-every-waiting-request.md) | The warm pool is off by default and deprecated, and leasing serves every waiting request | Accepted; narrows 0038 §1 and §6; Consequences' burst line narrowed by 0117 for iOS simulator boots |
| [0102](0102-an-android-worker-may-run-several-device-backends-and-redroid-is-one.md) | An Android worker may run several device backends, and Redroid is one | Accepted; narrows 0001 §2, §5 and §6, 0010 §1, §2, §3 and §8, 0019 §2, 0061 §1 and §2, 0078 §2, 0084 §1 and its whole-SDK line, 0091 §2 and 0092 §2 and §3 |
| [0103](0103-a-worker-may-sandbox-each-ios-simulator-it-leases.md) | A worker may sandbox each iOS simulator it leases | Accepted; narrows 0001 "Not a security boundary", 0048 §1 and 0064 §2 and §3 for a sandboxed worker; §1 and §5 narrowed by 0141 |
| [0104](0104-an-ios-copy-keeps-its-app-database-and-its-data-is-cloned-in-one-call.md) | An iOS copy keeps its app database, and its data is cloned in one call | Accepted; narrows 0061 §1 and §2, 0076 §3 and 0090 §3 |
| [0105](0105-a-slim-lease-may-name-the-features-it-needs.md) | A slim lease may name the features it needs | Accepted; narrows 0066 §2 and §3, 0060 §1 and §2, 0007 §8, 0083 §2 and §3 |
| [0106](0106-a-widely-imported-index-stays-narrow-and-the-share-of-tests-a-change-reruns-may-not-rise.md) | A widely imported index stays narrow, and the share of tests a change reruns may not rise | Accepted; §3 and §5 narrowed by 0111 |
| [0107](0107-a-seed-settle-waits-for-signals-not-fixed-times.md) | A seed settle waits for signals, not fixed times | Accepted; narrows 0090 §2 and §3; §1, the 15-minute cap and a Consequence narrowed by 0119 |
| [0108](0108-a-remote-command-may-ask-for-its-output-as-bytes.md) | A remote command may ask for its output as bytes | Accepted; narrows 0005 §19a |
| [0109](0109-a-gateway-catches-up-a-workers-missed-events-when-its-uplink-opens.md) | A gateway catches up a worker's missed events when its uplink opens | Accepted |
| [0110](0110-a-viewer-role-reads-the-fleet-without-changing-it.md) | A viewer role reads the fleet without changing it | Accepted; narrows 0003 §3 and §5, 0011 §6, 0033 §2 and §4, and 0045 §2; extends 0093 §1 |
| [0111](0111-a-shared-components-index-loads-only-what-is-listed-and-the-reach-figure-moves-in-fifths-of-a-point.md) | A shared component's index loads only what is listed, and the reach figure moves in fifths of a point | Accepted; narrows 0106 §3 and §5 |
| [0112](0112-a-macos-service-runs-node-through-usr-bin-env.md) | A macOS service runs Node through `/usr/bin/env` | Superseded by 0138, except for a build without the launcher; narrows 0041 §3 on macOS |
| [0115](0115-a-gateway-may-install-a-missing-runtime-for-a-lease-request-before-routing-it.md) | A gateway may install a missing runtime for a lease request before routing it | Accepted; supersedes part of 0010 §7, narrows 0010 §3, §6, §9 and 0009 §3, §4 |
| [0116](0116-a-macos-worker-may-make-and-delete-a-throwaway-simulator-in-a-private-set-to-build-agent-devices-ios-runner.md) | A macOS worker may make and delete a throwaway simulator in a private set to build agent-device's iOS runner | Accepted; §1–4 ended as §6 decides (#2373: agent-device 0.22.4 builds the runner without a simulator), and §5's daemon runs that build instead of `doctor` and is given no simulator set |
| [0117](0117-the-ios-driver-boots-its-simulators-one-at-a-time-first-come-first-served.md) | The iOS driver boots its simulators one at a time, first come first served | Accepted; narrows 0101's Consequences and 0038 §7 for iOS simulator boots |
| [0118](0118-an-android-lease-that-names-no-image-tag-never-gets-an-automated-test-device-image.md) | An Android lease that names no image tag never gets an automated test device image | Accepted; narrows 0015 §4, §5, §8, 0025 §4, §7 and 0078 §3 |
| [0119](0119-an-android-quick-seed-is-settled-after-its-first-lease-not-when-the-worker-is-quiet.md) | An Android quick seed is settled after its first lease, not when the worker is quiet | Accepted; narrows 0090 §2, 0107 §1 and its 15-minute cap |
| [0120](0120-an-android-source-keeps-the-graphics-it-was-made-under-and-the-host-gpu-is-the-default-where-a-trial-boot-finds-it.md) | An Android source keeps the graphics it was made under, and the host GPU is the default where a trial boot finds it | Accepted; narrows 0061 §3 |
| [0121](0121-a-gateway-ranks-workers-by-boots-under-way-before-free-slots.md) | A gateway ranks workers by boots under way, before free slots | Accepted; narrows 0009 §2 |
| [0123](0123-a-lease-that-makes-a-new-seed-stops-a-running-background-settle.md) | A lease that makes a new seed stops a running background settle | Accepted; narrows 0090 §2 |
| [0126](0126-a-gateway-serves-workers-one-release-older.md) | A gateway serves workers one release older | Accepted; narrows 0005 §31 and 0009 §5 |
| [0127](0127-a-pull-request-runs-the-unit-tests-in-more-shards-and-leaves-out-those-its-change-cannot-affect.md) | A pull request runs the unit tests in more shards, and leaves out those its change cannot affect | Accepted; narrows 0087 §1 and 0096 §1 |
| [0128](0128-nuke-deletes-this-instance-s-leftovers-in-the-sets-of-default-while-ios-is-refused-after-a-switch-to-simlock.md) | Nuke deletes this instance's leftovers in the sets of `default` while iOS is refused after a switch to `simlock` | Accepted; narrows 0048 §3 |
| [0132](0132-a-renamed-setting-is-carried-over-by-a-registered-migration-and-the-daemon-rewrites-config-json.md) | A renamed setting is carried over by a registered migration, and the daemon rewrites config.json | Accepted; narrows 0099 §1; extends 0065 §2; §1 and §2 narrowed by 0141 |
| [0134](0134-a-macos-worker-may-run-as-a-launchdaemon-under-its-own-user.md) | A macOS worker may run as a LaunchDaemon under its own user | Accepted — not yet implemented; narrows 0041 §1, §2, §6, §7, §8 and an alternative, on macOS |
| [0135](0135-a-gateway-request-a-worker-granted-counts-as-one-of-its-requests.md) | A gateway request a worker granted counts as one of its requests | Accepted; narrows 0021 §5 |
| [0136](0136-a-physical-iphone-coredevice-cannot-serve-streams-over-usb-through-coremediaio.md) | A physical iPhone CoreDevice cannot serve streams over USB, through CoreMediaIO | Accepted; narrows 0031 §1 and §3 |
| [0138](0138-a-macos-service-runs-a-signed-simlock-launcher-that-starts-the-installed-node.md) | A macOS service runs a signed Simlock launcher that starts the installed Node | Accepted; supersedes 0112; narrows 0041 §3 and §9 on macOS |
| [0139](0139-a-command-run-through-device-exec-ends-with-its-lease.md) | A command run through device.exec ends with its lease | Accepted; narrows 0047 §6; §1 and the consequence on a crash narrowed by 0141 |
| [0140](0140-doctor-on-a-gateway-checks-the-gateway-itself.md) | Doctor on a gateway checks the gateway itself | Accepted; narrows 0005 §34 |
| [0146](0146-the-http-listener-has-limits-and-an-address-other-machines-reach-is-a-warning-not-a-refusal.md) | The HTTP listener has limits, and an address other machines reach is a warning, not a refusal | Accepted — not yet implemented; narrows 0033 §6, 0040 §2 and 0081 §1 and §2 |
| [0147](0147-an-update-installs-only-a-release-it-has-checked-and-an-older-one-only-when-asked.md) | An update installs only a release it has checked, and an older one only when asked | Accepted — not yet implemented; narrows 0042 §5, §7, §8 and §10 and 0099 §5; extends 0126 §3 and 0140 §1 |
| [0141](0141-a-command-run-for-a-remote-caller-is-boxed-in-to-its-lease.md) | A command run for a remote caller is boxed in to its lease | Accepted — not yet implemented; narrows 0005 §19a, §19b′ and §19e, 0023 §3 and §4, 0047 §1 and §2, 0067 §4 and §5, 0099 §1 and §5, 0103 §1 and §5, 0132 §1 and §2 and 0139 §1 |
| [0148](0148-a-worker-reads-what-apple-and-google-publish-to-know-a-components-size-and-what-can-be-installed.md) | A worker reads what Apple and Google publish to know a component's size and what can be installed | Accepted — not yet implemented; narrows 0010 §2 |
