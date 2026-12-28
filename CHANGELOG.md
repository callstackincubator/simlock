# Changelog

## [0.13.0](https://github.com/callstackincubator/simlock/compare/v0.12.0...v0.13.0) (2026-12-28)

Slim iOS simulators are now made by [simslim](https://github.com/MobAI-App/simslim) 0.19.0, which comes with Simlock. With the default settings it turns off the same services as Simlock 0.12.0. Three things differ:

- A category you leave on now keeps all its services, even one that another category also has. A worker that leaves `store` on, for example, now keeps `passd` running too.
- `com.apple.linkd` now also belongs to `widgets`, so `--needs widgets` and `--except widgets` keep it running.
- `ios.slim.exclude` no longer turns off `assistantd`, `gamed` and `sharingd`. `simlock doctor` names an entry that has no effect.

The slim settings have new names: `ios.slim.categories`, the categories to turn off, is now `ios.slim.except`, the categories to leave on, and `ios.slim.include` is now `ios.slim.keep`. The update carries your settings over.

You can [go back](https://incubator.callstack.com/simlock/docs/worker/daemon#go-back-to-an-older-version) to Simlock 0.12.0 and keep your devices, leases, saved baselines, enrolled phones and HTTP tokens. Simlock 0.11.0 and older cannot read the worker's `state.db`.

The `device.slimmed` event no longer has `labelCount`, `signature` and `unknownLabels`, and now has `simslimVersion`. Events stored before the update keep their old fields.

### What's Changed

- chore(agents): route T3 delivery and verify user journeys, docs and integrated features by @V3RON in https://github.com/callstackincubator/simlock/pull/2646
- chore(agents): a delivery moves between providers, and each specialist is told its exact verdicts by @V3RON in https://github.com/callstackincubator/simlock/pull/2676
- fix(usage): a request refused at admission counts as a request by @V3RON in https://github.com/callstackincubator/simlock/pull/2644
- fix(seed-settle): a settled Android seed answers a call naming no image tag at once (#2606) by @V3RON in https://github.com/callstackincubator/simlock/pull/2641
- fix(ios-driver): the catalog lists an iOS version once when two runtimes of it are installed by @V3RON in https://github.com/callstackincubator/simlock/pull/2656
- fix(stream): a viewer that leaves before the picture starts is refused STREAM_UNAVAILABLE by @V3RON in https://github.com/callstackincubator/simlock/pull/2663
- chore(agents): add antigravity routing profile by @V3RON in https://github.com/callstackincubator/simlock/pull/2677
- chore(agents): accept Antigravity <model>-<thought_level> executedModel by @V3RON in https://github.com/callstackincubator/simlock/pull/2680
- chore(agents): route antigravity economy and advanced tiers to Pi Apex by @V3RON in https://github.com/callstackincubator/simlock/pull/2682
- chore(agents): review lenses have no output word cap, three skill descriptions name intents, and the slow-lane poll prints status by @V3RON in https://github.com/callstackincubator/simlock/pull/2683
- chore(agents): a tier routes to a family of models, and a machine switches provider in a local file by @V3RON in https://github.com/callstackincubator/simlock/pull/2684
- docs(events): the website no longer lists device initiators and EVENTS.md lists them all by @V3RON in https://github.com/callstackincubator/simlock/pull/2691
- chore(agents): shorten routine T3 deliveries and capture worker handoffs by @V3RON in https://github.com/callstackincubator/simlock/pull/2692
- chore(agents): a pending attempt retires whatever its State hash, and a fenced JSON reply is read by @V3RON in https://github.com/callstackincubator/simlock/pull/2696
- chore(agents): verify delivery handoffs and recover work across provider changes by @V3RON in https://github.com/callstackincubator/simlock/pull/2698
- fix(instructions): the agent instructions tell an agent to name its simulator, never booted (#2542) by @V3RON in https://github.com/callstackincubator/simlock/pull/2699
- docs(node-client): the reference names every client call (#2535) by @V3RON in https://github.com/callstackincubator/simlock/pull/2707
- chore(agents): simplify specification reviews and trim workflow tests by @V3RON in https://github.com/callstackincubator/simlock/pull/2720
- chore(agents): audits probe by risk, workers keep their context, and a delivery step reads GitHub once by @V3RON in https://github.com/callstackincubator/simlock/pull/2729
- test: the suites take half the time, and keep one test per promise by @V3RON in https://github.com/callstackincubator/simlock/pull/2730
- chore(agents): a strict area needs a test only where losing the path does harm by @V3RON in https://github.com/callstackincubator/simlock/pull/2732
- chore(agents): focus repeat checks on fixes and advance ready feature stacks by @V3RON in https://github.com/callstackincubator/simlock/pull/2741
- fix(cli): daemon stop, status, install and uninstall report a connect failure that is not an absent daemon by @V3RON in https://github.com/callstackincubator/simlock/pull/2744
- fix(cli): daemon restart and config set say the daemon closed the connection when it dropped it by @V3RON in https://github.com/callstackincubator/simlock/pull/2747
- fix(console): a watched Screens tile stays until Stop watching and says why its lease ended by @V3RON in https://github.com/callstackincubator/simlock/pull/2745
- chore(agents): a change to the website's documentation pages takes no review by @V3RON in https://github.com/callstackincubator/simlock/pull/2751
- test(release): the config limits brief lowers the request retention before the deleted retention by @V3RON in https://github.com/callstackincubator/simlock/pull/2755
- docs: the deleted-device retention has a floor, and a lease whose agent-device session is lost can be released by @V3RON in https://github.com/callstackincubator/simlock/pull/2757
- fix(client): simlock/admin exports the types of every input and answer its client takes by @V3RON in https://github.com/callstackincubator/simlock/pull/2754
- fix(cli): events --since reads local history only when no daemon is running by @V3RON in https://github.com/callstackincubator/simlock/pull/2752
- fix(console): the Usage page shows the declined and probes counts simlock stats prints by @V3RON in https://github.com/callstackincubator/simlock/pull/2756
- fix(android): an API 26 seed or baseline save survives adb exiting 255 when the emulator powers off by @V3RON in https://github.com/callstackincubator/simlock/pull/2753
- docs(adr): 0132, a renamed setting is carried over by a registered migration by @V3RON in https://github.com/callstackincubator/simlock/pull/2716
- feat(config): registered migrations carry old setting names over, and a settings change writes the new ones with a backup by @V3RON in https://github.com/callstackincubator/simlock/pull/2721
- feat(daemon): rewrite config.json with the new setting names once the daemon runs by @V3RON in https://github.com/callstackincubator/simlock/pull/2743
- fix(usage): a gateway request a worker granted counts as one of its requests by @V3RON in https://github.com/callstackincubator/simlock/pull/2748
- fix(agent-device): a command lets go of its request once it has answered by @V3RON in https://github.com/callstackincubator/simlock/pull/2760
- test(daemon): a call that has ended leaves no memory behind, for every route by @V3RON in https://github.com/callstackincubator/simlock/pull/2761
- fix(lease-files): an upload still in its disk checks when its lease ends is stopped at once (#2759) by @V3RON in https://github.com/callstackincubator/simlock/pull/2766
- test(daemon): each virtual-tag worker is tested on its own daemon and time limit (#2413) by @V3RON in https://github.com/callstackincubator/simlock/pull/2765
- fix(gateway): a worker's RUNTIME_MISSING install command through a gateway names the gateway and the worker by @V3RON in https://github.com/callstackincubator/simlock/pull/2632
- fix(doctor): one full stop where a message joins its advice (#2537) by @V3RON in https://github.com/callstackincubator/simlock/pull/2622
- fix(ios): simctl refuses verbs that reach every booted or another agent's simulator by @V3RON in https://github.com/callstackincubator/simlock/pull/2668
- fix(gateway): a ready device is a warm hit only on the backend the lease requires (#2599) by @V3RON in https://github.com/callstackincubator/simlock/pull/2769
- fix(cli): worker update --detach through --gateway follows with --gateway worker list by @V3RON in https://github.com/callstackincubator/simlock/pull/2659
- fix(cli): follow-up advice repeats the --gateway, --local or --url the command ran with by @V3RON in https://github.com/callstackincubator/simlock/pull/2772
- fix(docs): the monitoring page's stats sample counts a wait for every request that ended by @V3RON in https://github.com/callstackincubator/simlock/pull/2665
- fix(cli): --gateway daemon stop, restart and status answer not running when no gateway exists by @V3RON in https://github.com/callstackincubator/simlock/pull/2617
- fix(doctor): a missing iOS warm-pool target below 16.0 names Xcode, not component install by @V3RON in https://github.com/callstackincubator/simlock/pull/2648
- fix(driver-api): under downloads.policy never a refusal names no install command by @V3RON in https://github.com/callstackincubator/simlock/pull/2647
- docs(security): a security policy and a security model page say what each credential reaches by @V3RON in https://github.com/callstackincubator/simlock/pull/2783
- fix(nuke): recover from iOS device-set leftovers by @V3RON in https://github.com/callstackincubator/simlock/pull/2675
- build(deps): the production tree has no high advisory and CI fails on a new one by @V3RON in https://github.com/callstackincubator/simlock/pull/2784
- docs(adr): 0134, a macOS worker may start at boot as its own user; 0138, a signed launcher starts the installed Node by @artus9033 in https://github.com/callstackincubator/simlock/pull/2734
- fix(http): revoking a token closes its streams and sockets by @V3RON in https://github.com/callstackincubator/simlock/pull/2793
- feat(service): a macOS worker can start at boot, before anyone logs in by @artus9033 in https://github.com/callstackincubator/simlock/pull/2737
- feat(ios): an iPhone CoreDevice cannot serve streams over USB by @V3RON in https://github.com/callstackincubator/simlock/pull/2763
- fix(gateway): relayed answers keep an allowlist of headers, and /v1 answers carry nosniff and a sandbox CSP by @V3RON in https://github.com/callstackincubator/simlock/pull/2797
- fix(ios): a refused iPhone stream names no other connected phone by @V3RON in https://github.com/callstackincubator/simlock/pull/2799
- fix(android): a ready emulator's erasable mark is synced to the guest's disk before the grant by @V3RON in https://github.com/callstackincubator/simlock/pull/2791
- build(deps): pnpm 12.10.1, which fixes a critical path traversal by @V3RON in https://github.com/callstackincubator/simlock/pull/2804
- test(e2e): the fleet-window lane builds an old release with this branch's pnpm by @V3RON in https://github.com/callstackincubator/simlock/pull/2805
- feat(cli): daemon status and doctor say when the macOS service runs an older Node by @V3RON in https://github.com/callstackincubator/simlock/pull/2800
- feat(daemon): a command run through device.exec ends with its lease by @V3RON in https://github.com/callstackincubator/simlock/pull/2803
- feat(service): the package holds simlock-daemon, a signed launcher that starts the installed Node by @V3RON in https://github.com/callstackincubator/simlock/pull/2802
- feat(daemon): making or revoking a token and handing a lease over each leave an event by @V3RON in https://github.com/callstackincubator/simlock/pull/2807
- fix(android): a baseline save waits for Android to write a setting or app state changed just before it by @V3RON in https://github.com/callstackincubator/simlock/pull/2795
- feat(doctor): doctor warns about unsafe settings and tokens, and works on a gateway by @V3RON in https://github.com/callstackincubator/simlock/pull/2808
- feat(cli): a command takes its token from a file with --token-file, or from stdin with --token - by @V3RON in https://github.com/callstackincubator/simlock/pull/2809
- fix(http): a large upload answered early resumes through a gateway by @V3RON in https://github.com/callstackincubator/simlock/pull/2811
- fix(updater): a daemon stopped after a raced restart stays stopped by @V3RON in https://github.com/callstackincubator/simlock/pull/2812
- fix(lease-files): an upload's bytes leave the worker's memory once they are on disk by @V3RON in https://github.com/callstackincubator/simlock/pull/2813
- feat(service): a macOS service starts through simlock-daemon and records its Node (#2787) by @V3RON in https://github.com/callstackincubator/simlock/pull/2806
- fix(updater): an update finishes when the daemon is stopped during its install by @V3RON in https://github.com/callstackincubator/simlock/pull/2826
- feat(daemon): a worker says whether it is connected to its gateway (#2821) by @V3RON in https://github.com/callstackincubator/simlock/pull/2833
- fix(cli): daemon restart returns when the new daemon runs and its helper has ended by @V3RON in https://github.com/callstackincubator/simlock/pull/2832
- feat(cli): setup takes a worker from nothing to ready, asked or by flags (#2822) by @V3RON in https://github.com/callstackincubator/simlock/pull/2835
- docs(adr): 0041 a failed change puts the previous service back (#2822) by @V3RON in https://github.com/callstackincubator/simlock/pull/2837
- feat(components): an install checks the disk against what the component really needs by @V3RON in https://github.com/callstackincubator/simlock/pull/2834
- docs(adr): 0141, a command run for a remote caller is boxed in to its lease by @V3RON in https://github.com/callstackincubator/simlock/pull/2814
- docs(adr): 0146, the HTTP listener has limits and an open address is a warning; 0147, an update installs only a release it has checked by @V3RON in https://github.com/callstackincubator/simlock/pull/2818
- docs(adr): 0144, a new token expires after 90 days unless asked not to; 0145, a sign-in proxy gives a role only to people the settings name by @V3RON in https://github.com/callstackincubator/simlock/pull/2817
- docs(adr): 0142, a worker and its gateway prove who they are with keys on every connect by @V3RON in https://github.com/callstackincubator/simlock/pull/2815
- docs(adr): 0143, a gateway records every lease it grants by @V3RON in https://github.com/callstackincubator/simlock/pull/2816
- docs(worker): the boot service guide names only the FileVault unlocks seen to work by @V3RON in https://github.com/callstackincubator/simlock/pull/2847
- docs(worker): the login service guide points a FileVault Mac at the boot service by @artus9033 in https://github.com/callstackincubator/simlock/pull/2735
- feat(doctor): doctor says when a boot worker is set to show devices in a window (#2792) by @V3RON in https://github.com/callstackincubator/simlock/pull/2857
- feat(cli): setup joins a worker to a gateway and checks the connection (#2823) by @V3RON in https://github.com/callstackincubator/simlock/pull/2849
- feat(release): hold a release that has update.auto and no update.verify by @V3RON in https://github.com/callstackincubator/simlock/pull/2906
- fix(baselines): a baseline save ends its lease when asked for, so waiting for another save cannot lose its device by @V3RON in https://github.com/callstackincubator/simlock/pull/2810
- fix(android): adb refusals see the command behind a wait-for prefix by @V3RON in https://github.com/callstackincubator/simlock/pull/2920
- feat(cli): setup sets up a gateway, alone or with this machine as its worker (#2824) by @V3RON in https://github.com/callstackincubator/simlock/pull/2913
- feat(cli): simlock setup opens with the Fleet animation (#2831) by @V3RON in https://github.com/callstackincubator/simlock/pull/2912
- feat(cli): npx simlock installs Simlock and opens setup (#2825) by @V3RON in https://github.com/callstackincubator/simlock/pull/2923
- docs(adr): 0131 every backend of a platform is one module behind one contract, phones included by @V3RON in https://github.com/callstackincubator/simlock/pull/2701
- feat(drivers): the backend contract and one platform driver, with Android on it (#2708) by @V3RON in https://github.com/callstackincubator/simlock/pull/2717
- feat(ios): every device names its backend, and iOS runs on the platform driver by @V3RON in https://github.com/callstackincubator/simlock/pull/2758
- refactor(android): each backend is a module in its own folder, phones included by @V3RON in https://github.com/callstackincubator/simlock/pull/2794
- refactor(ios): each backend is a module in its own folder, iPhones included (#2713) by @V3RON in https://github.com/callstackincubator/simlock/pull/2796
- docs(drivers): one guide adds a backend, and no code outside its folder names one (#2715) by @V3RON in https://github.com/callstackincubator/simlock/pull/2798
- docs(adr): 0133, simslim slims the iOS simulators and ships inside Simlock by @V3RON in https://github.com/callstackincubator/simlock/pull/2722
- feat(vendor): the package ships simslim 0.18.0 with on --no-boot for Apple silicon and Intel by @V3RON in https://github.com/callstackincubator/simlock/pull/2738
- feat(ios): the slim settings have simslim's names, and an update carries the old ones over by @V3RON in https://github.com/callstackincubator/simlock/pull/2909
- feat(ios): simslim does the slimming, and a worker without it refuses slim leases by @V3RON in https://github.com/callstackincubator/simlock/pull/2910
- feat(vendor): the package ships simslim's own 0.19.0 release, with no patch (#2727) by @V3RON in https://github.com/callstackincubator/simlock/pull/2922
- feat(cli): component list --available shows what a worker can install and the sizes (#2829) by @V3RON in https://github.com/callstackincubator/simlock/pull/2914
- feat(cli): simlock setup installs iOS and Android versions (#2830) by @V3RON in https://github.com/callstackincubator/simlock/pull/2928
- docs(adr): propose 0125, a daemon may update itself and a gateway rolls its fleet by @V3RON in https://github.com/callstackincubator/simlock/pull/2432
- feat(daemon): a lone worker updates itself when idle, in its window (update.auto) by @V3RON in https://github.com/callstackincubator/simlock/pull/2482
- feat(gateway): a gateway rolls its fleet, canary first by @V3RON in https://github.com/callstackincubator/simlock/pull/2487
- feat(gateway): a gateway and its worker on one Mac update together by @V3RON in https://github.com/callstackincubator/simlock/pull/2488
- feat(update): update status, pause, resume and now; the console and alerts show automatic updates by @V3RON in https://github.com/callstackincubator/simlock/pull/2505
- feat(updater): an update and a rollback run no install script (#2888) by @V3RON in https://github.com/callstackincubator/simlock/pull/2930
- feat(update): an older version is installed only with --allow-downgrade, and by a gateway only if the worker allows it (#2889) by @V3RON in https://github.com/callstackincubator/simlock/pull/2931
- feat(update): an update to a release that cannot read this daemon's databases is refused at once (#2890) by @V3RON in https://github.com/callstackincubator/simlock/pull/2933
- feat(updater): an update is downloaded aside before anything is switched, with the user's own npm settings (#2892) by @V3RON in https://github.com/callstackincubator/simlock/pull/2935
- feat(doctor): doctor warns when the daemon's Node lacks security fixes, and a weekly check says when the list is old (#2891) by @V3RON in https://github.com/callstackincubator/simlock/pull/2934
- feat(update): an update installs only a release that Simlock's own workflow built (#2893) by @V3RON in https://github.com/callstackincubator/simlock/pull/2936
- fix(setup): setup keeps a working join token when the link to its own gateway has just died (#2921) by @V3RON in https://github.com/callstackincubator/simlock/pull/2937
- fix(history): the hourly prune lets the event loop run between small steps (#2917) by @V3RON in https://github.com/callstackincubator/simlock/pull/2938
- fix(cli): a stop ends setup in bounded time when the worker never answers by @V3RON in https://github.com/callstackincubator/simlock/pull/2939
- feat(ui): the Baselines page shows each baseline's version, mode and note by @V3RON in https://github.com/callstackincubator/simlock/pull/2943
- fix(cli): setup --as says how far it got when it is stopped at a daemon that never answers (#2940) by @V3RON in https://github.com/callstackincubator/simlock/pull/2942
- docs(daemon): going back to an older version says what to do with a newer state.db by @V3RON in https://github.com/callstackincubator/simlock/pull/2941
- test(release): scenarios for setup's dead links, automatic updates and the history prune by @V3RON in https://github.com/callstackincubator/simlock/pull/2944
- fix(uplink): a stopped worker's process ends within 2 s when its open gateway link is dead (#2945) by @V3RON in https://github.com/callstackincubator/simlock/pull/2946
- fix(drivers): one slow read of the process table no longer fails a lease (#2925) by @V3RON in https://github.com/callstackincubator/simlock/pull/2950
- fix(events): an unread event stream or a long since range no longer fills the daemon's memory (#1409) by @V3RON in https://github.com/callstackincubator/simlock/pull/2952
- fix(android): a lease never takes a system image built for another CPU (#2916) by @V3RON in https://github.com/callstackincubator/simlock/pull/2949
- fix(state): a worker can go back to 0.12.0 with its devices, leases, baselines and tokens by @V3RON in https://github.com/callstackincubator/simlock/pull/2957
- test(release): scenarios for another CPU's Android image, a long event history and a stalled reader by @V3RON in https://github.com/callstackincubator/simlock/pull/2956
- fix(ios): a simulator on a worker with ios.simulator.audio false stays silent (#2685) by @V3RON in https://github.com/callstackincubator/simlock/pull/2958

### New Contributors

- @artus9033 made their first contribution in https://github.com/callstackincubator/simlock/pull/2734

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.12.0...v0.13.0

## [0.12.0](https://github.com/callstackincubator/simlock/compare/v0.11.0...v0.12.0) (2026-12-17)

### What's Changed

- docs(adr): 0100 a lease's folder holds folders, and Simlock copies them into and out of an app's container (#1636) by @V3RON in https://github.com/callstackincubator/simlock/pull/1999
- feat(lease-files): put a folder into a lease's folder, list it and remove it by @V3RON in https://github.com/callstackincubator/simlock/pull/2063
- feat(lease-files): get a folder back (#2005) by @V3RON in https://github.com/callstackincubator/simlock/pull/2246
- feat(lease-files): files push copies a stored file or folder into an app's container by @V3RON in https://github.com/callstackincubator/simlock/pull/2247
- feat(files): simlock files pull copies an app's file or folder into the lease's folder by @V3RON in https://github.com/callstackincubator/simlock/pull/2251
- docs(adr): 0116 a macOS worker may make and delete a throwaway simulator in a private set to build agent-device's iOS runner by @V3RON in https://github.com/callstackincubator/simlock/pull/2271
- feat(agent-device): a worker builds the iOS simulator runner in the background at start by @V3RON in https://github.com/callstackincubator/simlock/pull/2269
- docs(adr): 0115 a gateway may install a missing runtime for a lease request before routing it (#2262) by @V3RON in https://github.com/callstackincubator/simlock/pull/2264
- feat(gateway): a download policy refuses --allow-download leases with a reason and the install command (#2266) by @V3RON in https://github.com/callstackincubator/simlock/pull/2270
- feat(gateway): install a missing runtime on one worker, then route the waiting lease by @V3RON in https://github.com/callstackincubator/simlock/pull/2274
- feat(agent-device): iosRunnerIdleStopMs sets how long an idle simulator runner is kept by @V3RON in https://github.com/callstackincubator/simlock/pull/2277
- fix(agent-device): a lease end closes its sessions unless agent-device confirms it released the lease (#2200) by @thymikee in https://github.com/callstackincubator/simlock/pull/2201
- docs(adr): 0112 a macOS service runs Node through /usr/bin/env (#2015) by @V3RON in https://github.com/callstackincubator/simlock/pull/2257
- feat(service): the macOS plist runs Node through /usr/bin/env by @V3RON in https://github.com/callstackincubator/simlock/pull/2280
- fix(lease-policy): the slim hint reads only the iOS catalog by @V3RON in https://github.com/callstackincubator/simlock/pull/2327
- fix(android): the emulator's version is run once per launcher file (#2293) by @V3RON in https://github.com/callstackincubator/simlock/pull/2330
- feat(instructions): lease from a baseline that holds the app in a burst by @V3RON in https://github.com/callstackincubator/simlock/pull/2325
- fix(android): snapshot-cold-boot is reported from the emulator's log, not the boot's duration by @V3RON in https://github.com/callstackincubator/simlock/pull/2328
- fix(android): probe boot readiness sooner (#2287) by @V3RON in https://github.com/callstackincubator/simlock/pull/2324
- docs(adr): 0117 the iOS driver boots its simulators one at a time, first come first served (#2304) by @V3RON in https://github.com/callstackincubator/simlock/pull/2310
- feat(ios): simulators boot one at a time, with a setting for how many by @V3RON in https://github.com/callstackincubator/simlock/pull/2323
- fix(ios): keep the catalog answer for 60 s and rename a simulator only to a name it lacks by @V3RON in https://github.com/callstackincubator/simlock/pull/2329
- fix(review): a bug's Decision comments reach the reviewers in triage.md by @V3RON in https://github.com/callstackincubator/simlock/pull/2339
- fix(service): the macOS service runs at launchd's Interactive process type by @V3RON in https://github.com/callstackincubator/simlock/pull/2337
- chore(agents): work is sorted into a lane, a small change needs no spec, and a bug waits only for a serious consequence by @V3RON in https://github.com/callstackincubator/simlock/pull/2343
- fix(leasing): name what a device failed at when its destroy fails (#2350) by @V3RON in https://github.com/callstackincubator/simlock/pull/2353
- fix(leasing): confirming a ready Android device reports no booting stage by @V3RON in https://github.com/callstackincubator/simlock/pull/2352
- fix(ios): destroy removes the simulator's CoreSimulator log folder by @V3RON in https://github.com/callstackincubator/simlock/pull/2303
- docs(adr): 0121 a gateway ranks workers by boots under way, before free slots (#2344) by @V3RON in https://github.com/callstackincubator/simlock/pull/2345
- feat(gateway): a lease request goes to the worker starting the fewest devices by @V3RON in https://github.com/callstackincubator/simlock/pull/2355
- fix(android): a save after a restart copies the device only once its emulator has exited by @V3RON in https://github.com/callstackincubator/simlock/pull/2362
- test(e2e): the settled iOS copy is judged on minutes 4 and 5 (#2335) by @V3RON in https://github.com/callstackincubator/simlock/pull/2364
- fix(android): the first device listing after the reattach waits for an offline serial to settle by @V3RON in https://github.com/callstackincubator/simlock/pull/2367
- fix(android): a send bounds its connect on its own and rejects when it is not open by @V3RON in https://github.com/callstackincubator/simlock/pull/2368
- fix(android): a delete after a restart waits for the emulator's process (#2359) by @V3RON in https://github.com/callstackincubator/simlock/pull/2370
- fix(e2e): a driver script is replaced by rename, never seen half-written by @V3RON in https://github.com/callstackincubator/simlock/pull/2371
- docs(adr): 0119 an Android quick seed is settled after its first lease, not when the worker is quiet (#2307) by @V3RON in https://github.com/callstackincubator/simlock/pull/2311
- feat(seed-settle): an Android quick seed settles soon after its first lease by @V3RON in https://github.com/callstackincubator/simlock/pull/2326
- fix(leasing): a warm device that fails its confirmation is logged as a confirmation by @V3RON in https://github.com/callstackincubator/simlock/pull/2351
- ci: a pull request skips the Swift and timing tests its changes cannot affect by @V3RON in https://github.com/callstackincubator/simlock/pull/2377
- docs(adr): 0109 a gateway catches up a worker's missed events when its uplink opens (#2186) by @V3RON in https://github.com/callstackincubator/simlock/pull/2189
- feat(gateway): a gateway catches up on a worker's missed events at reconnect by @V3RON in https://github.com/callstackincubator/simlock/pull/2378
- chore(agents): a delivery writes only relative paths into its pull request by @V3RON in https://github.com/callstackincubator/simlock/pull/2374
- fix(ports): simlock update on Linux no longer leaves the daemon stopped by @V3RON in https://github.com/callstackincubator/simlock/pull/2389
- fix(supervision): a Windows command-line read waits 15 s for PowerShell (#2342) by @V3RON in https://github.com/callstackincubator/simlock/pull/2390
- test(review-inputs): the findings-file test runs the script twice, not four times by @V3RON in https://github.com/callstackincubator/simlock/pull/2391
- fix(seed-settle): a quiet worker lists its seeds once per change or 5 minutes, not at every memory reading by @V3RON in https://github.com/callstackincubator/simlock/pull/2393
- fix(agent-device): artifact downloads work with 0.22, and an agent gets its device back after a restart by @V3RON in https://github.com/callstackincubator/simlock/pull/2381
- docs(adr): 0102 several Android device backends, Redroid one (#2041) by @V3RON in https://github.com/callstackincubator/simlock/pull/2042
- feat(core): Android devices and baselines name their backend by @V3RON in https://github.com/callstackincubator/simlock/pull/2340
- feat(android): one Android driver runs several backends, picked by tags and the operator's order by @V3RON in https://github.com/callstackincubator/simlock/pull/2346
- feat(android): Redroid devices in Docker or Colima by @V3RON in https://github.com/callstackincubator/simlock/pull/2365
- feat(android): Redroid images as components, doctor checks and the setup guide by @V3RON in https://github.com/callstackincubator/simlock/pull/2372
- fix(e2e): cliBackground timeouts name the command and what it had printed by @V3RON in https://github.com/callstackincubator/simlock/pull/2401
- feat(agent-device): the worker builds the iOS runner with agent-device's own command, without a throwaway simulator by @V3RON in https://github.com/callstackincubator/simlock/pull/2395
- fix(e2e): cli() timeout message ends with the output so far by @V3RON in https://github.com/callstackincubator/simlock/pull/2397
- docs(redroid): the setup guide says the worker needs adb by @V3RON in https://github.com/callstackincubator/simlock/pull/2404
- fix(android): re-list a leased device's tunnel rules when the start sweep could not (#2360) by @V3RON in https://github.com/callstackincubator/simlock/pull/2408
- docs(adr): 0120 an Android source keeps its graphics; host GPU by default where a trial boot finds it (#2309) by @V3RON in https://github.com/callstackincubator/simlock/pull/2314
- feat(android): seeds and baselines keep the window and GPU settings they were made under by @V3RON in https://github.com/callstackincubator/simlock/pull/2382
- feat(android): emulators draw on the host GPU by default where it works (android.emulator.gpu: host-if-usable) by @V3RON in https://github.com/callstackincubator/simlock/pull/2388
- fix(doctor): a worker that lists no avd is asked for adb alone, not the Android SDK by @V3RON in https://github.com/callstackincubator/simlock/pull/2416
- docs(adr): 0123 a lease that makes a new seed stops a running background settle (#2403) by @V3RON in https://github.com/callstackincubator/simlock/pull/2407
- feat(seed-settle): a lease that makes a new seed stops a running background settle by @V3RON in https://github.com/callstackincubator/simlock/pull/2418
- chore(agents): the maintainer can exempt one session from the budget guard's session limits by @V3RON in https://github.com/callstackincubator/simlock/pull/2421
- fix(tool-guard): the allowed draft PR case runs in a repository of its own by @V3RON in https://github.com/callstackincubator/simlock/pull/2405
- docs(adr): 0118 an Android lease that names no image tag never gets an automated test device image (#2305) by @V3RON in https://github.com/callstackincubator/simlock/pull/2313
- feat(android): an untagged lease never gets an automated test device image by @V3RON in https://github.com/callstackincubator/simlock/pull/2411
- fix(e2e): wait helpers' timeout messages name what they received or last read by @V3RON in https://github.com/callstackincubator/simlock/pull/2410
- feat(android): add a dnsServer option for emulators by @cdanielraducu in https://github.com/callstackincubator/simlock/pull/2250
- chore(agents): cap the review at three checks and a close-out, read CodeRabbit's findings, lint spec evidence, drop the standing coordinator by @V3RON in https://github.com/callstackincubator/simlock/pull/2422
- fix(slow-lane): a run given --commit starts only at that commit; the verifier reports it by @V3RON in https://github.com/callstackincubator/simlock/pull/2417
- fix(android): the platform driver settles seeds early when its avd backend runs by @V3RON in https://github.com/callstackincubator/simlock/pull/2414
- feat(gateway): a drained worker starts no background seed settle by @V3RON in https://github.com/callstackincubator/simlock/pull/2428
- chore(deps): bump @readme/openapi-parser from 10.0.0 to 11.0.0 by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/2110
- feat(core): status, the console and one event show each simulator's and emulator's CPU by @V3RON in https://github.com/callstackincubator/simlock/pull/2424
- chore(agents): the main checkout takes no edit and no commit, and a handed-back worktree is installed into by @V3RON in https://github.com/callstackincubator/simlock/pull/2435
- chore(agents): an hourly dispatch on every machine starts work on the least loaded one, each thread on its own worktree by @V3RON in https://github.com/callstackincubator/simlock/pull/2436
- chore(agents): work that waits on the maintainer waits as an Ask, and the hourly post is the open Asks by @V3RON in https://github.com/callstackincubator/simlock/pull/2437
- chore(agents): an outside pull request runs on no machine until the maintainer calls its commit safe by @V3RON in https://github.com/callstackincubator/simlock/pull/2438
- chore(agents): a Codex session meets the main checkout guard, the rules of a path and the module manuals by @V3RON in https://github.com/callstackincubator/simlock/pull/2439
- chore(agents): the Monday post counts the week's Asks and how they were answered by @V3RON in https://github.com/callstackincubator/simlock/pull/2440
- chore(agents): the stage agents exist on Codex, start with no forked conversation, and meet the report guard by @V3RON in https://github.com/callstackincubator/simlock/pull/2442
- chore(agents): the budget guard and the usage counts read a Codex session's rollouts by @V3RON in https://github.com/callstackincubator/simlock/pull/2443
- chore(agents): the hourly dispatch runs on one machine, pulls its checkout first, and names the model of the threads it starts by @V3RON in https://github.com/callstackincubator/simlock/pull/2444
- docs(adr): nine ADRs of closed features read Accepted by @V3RON in https://github.com/callstackincubator/simlock/pull/2452
- feat(android)!: emulators start without a window by default; set android.emulator.headless false to keep it by @V3RON in https://github.com/callstackincubator/simlock/pull/2423
- fix(e2e): a failed daemon start keeps the test's pages open by @V3RON in https://github.com/callstackincubator/simlock/pull/2455
- chore(agents): an Antigravity session meets the main checkout guard, the tool guard, the rules of a path and the module manuals by @V3RON in https://github.com/callstackincubator/simlock/pull/2456
- chore(agents): the stage agents exist on Antigravity, start with their prompts checked and briefed, and meet the report guard by @V3RON in https://github.com/callstackincubator/simlock/pull/2457
- chore(agents): the budget guard and the usage counts read an Antigravity session's conversations by @V3RON in https://github.com/callstackincubator/simlock/pull/2458
- chore(agents): the gh shim posts a maintainer's answer, which ends with its own line and not the agent footer by @V3RON in https://github.com/callstackincubator/simlock/pull/2453
- fix(redroid): a close during a Redroid image removal ends its docker calls and starts no docker image rm by @V3RON in https://github.com/callstackincubator/simlock/pull/2454
- fix(agents): the manual hook reads a path written with Windows' backslashes by @V3RON in https://github.com/callstackincubator/simlock/pull/2470
- docs(adr): propose 0126, a gateway serves workers one release older by @V3RON in https://github.com/callstackincubator/simlock/pull/2434
- feat(gateway): a gateway offers its workers the last release's range, and a too-old refusal waits by @V3RON in https://github.com/callstackincubator/simlock/pull/2460
- ci: every pull request proves a gateway still serves the last release's worker; a break needs a trailer by @V3RON in https://github.com/callstackincubator/simlock/pull/2462
- feat(release): the release workflow records each release and the package names the oldest worker by @V3RON in https://github.com/callstackincubator/simlock/pull/2463
- fix(agent-device): pass AGENT_DEVICE_HOME through to supervised daemon by @V3RON in https://github.com/callstackincubator/simlock/pull/2469
- docs(website): show the lease key simlock files push prints by @V3RON in https://github.com/callstackincubator/simlock/pull/2500
- fix(android): an uninstalled level the model's range excludes is refused with the range by @V3RON in https://github.com/callstackincubator/simlock/pull/2501
- fix(docs): accepted Android SDK licences are enough to download an image by @V3RON in https://github.com/callstackincubator/simlock/pull/2498
- fix(leasing): a missing Redroid image's RUNTIME_MISSING names the component to install by @V3RON in https://github.com/callstackincubator/simlock/pull/2504
- fix(seed): report the resolved Android image tag in operator settle events by @V3RON in https://github.com/callstackincubator/simlock/pull/2506
- fix(cli): config get names a key with no value as not set or not a config key by @V3RON in https://github.com/callstackincubator/simlock/pull/2507
- fix(docs): a lease without --device never downloads, whatever --allow-download says by @V3RON in https://github.com/callstackincubator/simlock/pull/2508
- fix(redroid): a Docker context docker cannot find is reported as a stopped engine by @V3RON in https://github.com/callstackincubator/simlock/pull/2503
- fix(usage): the read thread runs from source on a Node that strips types only by @V3RON in https://github.com/callstackincubator/simlock/pull/2512
- fix(leasing): a bare Android level selects its installed zero-minor image by @V3RON in https://github.com/callstackincubator/simlock/pull/2509
- fix(cli): doctor ends a prerequisite message with a period before its remedy by @V3RON in https://github.com/callstackincubator/simlock/pull/2510
- ci: a pull request runs the unit tests in more shards and leaves out those its change cannot affect by @V3RON in https://github.com/callstackincubator/simlock/pull/2513
- chore(agents): a triage lists its cases and every site of the cause, and a fix is checked where the bug was seen by @V3RON in https://github.com/callstackincubator/simlock/pull/2524
- docs: a lease with no --os skips an Android level that has only automated test device images by @V3RON in https://github.com/callstackincubator/simlock/pull/2533
- docs(capacity): a settle already saving its seed finishes when a lease stops it by @V3RON in https://github.com/callstackincubator/simlock/pull/2531
- build(release): a release moves the changelog's Unreleased text into its own section, and the stale one is gone by @V3RON in https://github.com/callstackincubator/simlock/pull/2560
- docs: worker list shows a module's state among the others, and an agent-device lease keeps the TTL agent-device asks for by @V3RON in https://github.com/callstackincubator/simlock/pull/2567
- fix(docs): the console reference quotes the sentence a cleared Inbox item's page shows by @V3RON in https://github.com/callstackincubator/simlock/pull/2573
- docs(worker): the nuke and device remove checks expect deleted devices in status for an hour by @V3RON in https://github.com/callstackincubator/simlock/pull/2544
- docs: the daemon, capacity, gateway and console pages say what the commands and the console show today by @V3RON in https://github.com/callstackincubator/simlock/pull/2587
- fix(leasing): a class lease at an uninstalled level asks each candidate model for the component to install by @V3RON in https://github.com/callstackincubator/simlock/pull/2595
- docs(gateway): worker list docs name an incompatible worker's protocol ranges by @V3RON in https://github.com/callstackincubator/simlock/pull/2609
- fix(daemon): device.slimmed and the bridged driver logs name a device by Simlock's id by @V3RON in https://github.com/callstackincubator/simlock/pull/2604
- fix(cli): worker list sets an incompatible worker's protocol range apart with -- by @V3RON in https://github.com/callstackincubator/simlock/pull/2608
- fix(alerts): a Slack install-failed or stranded message adds a period only when the error has no stop by @V3RON in https://github.com/callstackincubator/simlock/pull/2600
- test(daemon): the RUNTIME_MISSING table's gateway rows read the worker's answer, not the test double's (#2572) by @V3RON in https://github.com/callstackincubator/simlock/pull/2603
- fix(driver-api): an install command follows a refusal's earlier remedy with ", or" by @V3RON in https://github.com/callstackincubator/simlock/pull/2602
- fix(gateway): an iOS version below 16.0 is refused with the worker's floor message by @V3RON in https://github.com/callstackincubator/simlock/pull/2610
- fix(seed-settle): a seed settle names the image its seed was made from (#2516) by @V3RON in https://github.com/callstackincubator/simlock/pull/2564
- docs: add write-user-docs skill and trim reference pages by @V3RON in https://github.com/callstackincubator/simlock/pull/2658
- fix(leasing): a lease naming no OS version is refused without the version "default" by @V3RON in https://github.com/callstackincubator/simlock/pull/2627
- fix(agent-device): a close, disconnect or session after a restart no longer answers Lease is not active by @V3RON in https://github.com/callstackincubator/simlock/pull/2643
- fix(daemon): a cancelled waiting lease request is answered CANCELLED by @V3RON in https://github.com/callstackincubator/simlock/pull/2638
- fix(docs): the configuration reference names every key the config accepts again by @V3RON in https://github.com/callstackincubator/simlock/pull/2670
- fix(drivers): a worker refuses simctl shutdown booted and reboot booted by @V3RON in https://github.com/callstackincubator/simlock/pull/2637
- fix(http): a thrown non-Error answers INTERNAL and is logged by @V3RON in https://github.com/callstackincubator/simlock/pull/2661
- fix(gateway): a lease-file request whose caller left mid-relay is answered 499 by @V3RON in https://github.com/callstackincubator/simlock/pull/2664
- fix(cli): daemon logs with no daemon.log yet prints nothing and exits 0 by @V3RON in https://github.com/callstackincubator/simlock/pull/2626
- fix(android-driver): an unoffered Android level and a broken download get their own refusals (#2515) by @V3RON in https://github.com/callstackincubator/simlock/pull/2645
- fix(redroid): a model lease with no level and no image names the image to install by @V3RON in https://github.com/callstackincubator/simlock/pull/2634
- fix(cli): the catalog text view names each virtual device tag by @V3RON in https://github.com/callstackincubator/simlock/pull/2563
- fix(gateway): a refused runtime says why nothing installs and names the Redroid image (#2517) by @V3RON in https://github.com/callstackincubator/simlock/pull/2651
- fix(nuke): nuke clears an iOS device-set switch's leftovers without a switch back by @V3RON in https://github.com/callstackincubator/simlock/pull/2635
- fix(warm-pool): a copy of a removed or replaced baseline is deleted (#2607, #2611) by @V3RON in https://github.com/callstackincubator/simlock/pull/2642
- fix(cli): status lists each waiting request, its place and why it waits by @V3RON in https://github.com/callstackincubator/simlock/pull/2669
- fix(console): a page open on a row that ends says why before its gone words by @V3RON in https://github.com/callstackincubator/simlock/pull/2649
- fix(core): device add answers an unreadable phone as DEVICE_NOT_ENROLLABLE, not INTERNAL by @V3RON in https://github.com/callstackincubator/simlock/pull/2667
- Revert "fix(nuke): nuke clears an iOS device-set switch's leftovers without a switch back (#2635)" by @V3RON in https://github.com/callstackincubator/simlock/pull/2671

### New Contributors

- @cdanielraducu made their first contribution in https://github.com/callstackincubator/simlock/pull/2250

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.11.0...v0.12.0

## [0.11.0](https://github.com/callstackincubator/simlock/compare/v0.10.0...v0.11.0) (2026-12-09)

### What's Changed

- fix(seed-settle): a nuke scoped to one platform leaves the other platform's settle running by @V3RON in https://github.com/callstackincubator/simlock/pull/2177
- fix(instructions): name the agent-device session before connect proxy by @V3RON in https://github.com/callstackincubator/simlock/pull/2176
- fix(nuke): nuke prints the seeds it deleted as deletedSeeds, and the docs name every field (#2120) by @V3RON in https://github.com/callstackincubator/simlock/pull/2182
- test(agent-device): the owner's release of a handed-over lease is proved to wait for lease.endWaitMs (#2165) by @V3RON in https://github.com/callstackincubator/simlock/pull/2184
- fix(docs): agent-device page names the session before connect by @V3RON in https://github.com/callstackincubator/simlock/pull/2125
- fix(ios): a destroy of a simulator simctl no longer knows succeeds by @V3RON in https://github.com/callstackincubator/simlock/pull/2179
- fix(leasing): a warm Android grant confirms its emulator is alive first by @V3RON in https://github.com/callstackincubator/simlock/pull/2180
- fix(nuke): nuke deletes the iOS set's seeds and simulators while the driver is refused (#2118) by @V3RON in https://github.com/callstackincubator/simlock/pull/2181
- docs(website): warn that remote simlock adb and simctl corrupt binary stdout by @V3RON in https://github.com/callstackincubator/simlock/pull/2193
- fix(agent-device): an open reply reaches the lease holder without the worker's session paths by @V3RON in https://github.com/callstackincubator/simlock/pull/2192
- fix(android): a boot timeout's error carries the emulator log's tail by @V3RON in https://github.com/callstackincubator/simlock/pull/2191
- chore(agents): a milestone is one planned feature release, and its description names the sprint it reports in by @V3RON in https://github.com/callstackincubator/simlock/pull/2196
- chore(deps): bump @testing-library/jest-dom from 7.0.1 to 8.0.0 by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/2111
- feat(auth): add read-only viewer role for fleet inspection and console by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1809
- docs(adr): 0108 a remote command may ask for its output as bytes (#2178) by @V3RON in https://github.com/callstackincubator/simlock/pull/2183
- feat(exec): remote simlock adb and simctl, simlock/client and HTTP exec carry a command's output as bytes by @V3RON in https://github.com/callstackincubator/simlock/pull/2202
- test(structure): a shared component's index loads only what is listed, and reach moves in fifths of a point by @V3RON in https://github.com/callstackincubator/simlock/pull/2214
- fix(scripts): push-hook scripts read nested contract folders by @V3RON in https://github.com/callstackincubator/simlock/pull/2223
- refactor(dispatch): move the dispatch kernel out of the daemon into src/dispatch by @V3RON in https://github.com/callstackincubator/simlock/pull/2224
- refactor(agent-device): the front reaches its host only through MountDeps by @V3RON in https://github.com/callstackincubator/simlock/pull/2225
- refactor(filesystem): NodeFilesystem takes its process runner from the composition root by @V3RON in https://github.com/callstackincubator/simlock/pull/2226
- docs(adr): 0103 a worker may sandbox each iOS simulator it leases (#1648) by @V3RON in https://github.com/callstackincubator/simlock/pull/2036
- feat(build): the Mac build makes the simulator jail's files and the release requires them by @V3RON in https://github.com/callstackincubator/simlock/pull/2055
- feat(ios): a worker setting boots every leased simulator sandboxed and checked by @V3RON in https://github.com/callstackincubator/simlock/pull/2058
- feat(ios): simctl passthrough is an allow-list on a sandboxed worker by @V3RON in https://github.com/callstackincubator/simlock/pull/2062
- feat(ios): a reverse tunnel opens its port to the lease's own simulator on a sandboxed worker by @V3RON in https://github.com/callstackincubator/simlock/pull/2197
- feat(ios): installs read the lease's folder through a sandbox grant by @V3RON in https://github.com/callstackincubator/simlock/pull/2199
- docs(ios-sandbox): prove the sandbox on two leases and document what it covers by @V3RON in https://github.com/callstackincubator/simlock/pull/2213
- refactor(mcp): take the requester id from the CLI by @V3RON in https://github.com/callstackincubator/simlock/pull/2227
- refactor(ports): split ports/net into the tcp, http and websocket families by @V3RON in https://github.com/callstackincubator/simlock/pull/2229
- refactor(ports): ScriptedProcessRunner gets its own testing entry by @V3RON in https://github.com/callstackincubator/simlock/pull/2230
- refactor(contract): split the contract into operations, protocol and catalog families by @V3RON in https://github.com/callstackincubator/simlock/pull/2228
- feat(ios): a warm simulator is leased without a restart and named by the lease's label by @V3RON in https://github.com/callstackincubator/simlock/pull/2231
- refactor(gateway): import at most 6 modules by @V3RON in https://github.com/callstackincubator/simlock/pull/2232
- refactor(contract): grammar, leaf families and errors become families by @V3RON in https://github.com/callstackincubator/simlock/pull/2233
- refactor(structure): move the driver model out of core into src/driver-api (#2211) by @V3RON in https://github.com/callstackincubator/simlock/pull/2234
- refactor(structure): take core off the wide-index list (#2212) by @V3RON in https://github.com/callstackincubator/simlock/pull/2237
- refactor(driver-api): io becomes three families, input, screen and tcp by @V3RON in https://github.com/callstackincubator/simlock/pull/2238
- refactor(structure): config reads light descriptors, not module and auth implementations by @V3RON in https://github.com/callstackincubator/simlock/pull/2241
- docs(adr): 0105 a slim lease may name the features it needs (#2100) by @V3RON in https://github.com/callstackincubator/simlock/pull/2101
- feat(ios): slim features boot with a lease's needs on by @V3RON in https://github.com/callstackincubator/simlock/pull/2235
- feat(leasing): a lease names the slim features it needs by @V3RON in https://github.com/callstackincubator/simlock/pull/2239
- feat(agent-device): the front maps deviceNeeds to needs by @V3RON in https://github.com/callstackincubator/simlock/pull/2242
- refactor(shared): split into five families with no index above them by @V3RON in https://github.com/callstackincubator/simlock/pull/2240
- refactor(core): split domain, config, errors and presence into child components (#2216) by @V3RON in https://github.com/callstackincubator/simlock/pull/2243
- fix(ios): an interrupted simctl boot is run again within the boot deadline by @V3RON in https://github.com/callstackincubator/simlock/pull/2244
- fix(test): the gh-shim main-session call drops the runner's sub-agent mark by @V3RON in https://github.com/callstackincubator/simlock/pull/2249
- fix(docs): show simctl spawn with a simulator program, and list takes a viewer token by @V3RON in https://github.com/callstackincubator/simlock/pull/2253

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.10.0...v0.11.0

## [0.10.0](https://github.com/callstackincubator/simlock/compare/v0.9.0...v0.10.0) (2026-12-07)

### What's Changed

- chore(agents): remove the worktrees of merged work when a delivery starts by @V3RON in https://github.com/callstackincubator/simlock/pull/1853
- chore(agents): a recurring finding gets a check or nothing, and stats read every handoff's blocker by @V3RON in https://github.com/callstackincubator/simlock/pull/1856
- chore(agents): a slow-lane failure is checked against the base, the load and the spec before another fix by @V3RON in https://github.com/callstackincubator/simlock/pull/1861
- fix(ios): doctor warns while Simulator.app syncs the clipboard under deviceSet default by @V3RON in https://github.com/callstackincubator/simlock/pull/1896
- fix(ios): a dead capture program ends through stop and leaves no frame callbacks by @V3RON in https://github.com/callstackincubator/simlock/pull/1893
- chore(agents): a bug run is held only by a live claim, and every triage report gets the fast-track entry check by @V3RON in https://github.com/callstackincubator/simlock/pull/1917
- chore(agents): review changes get a proof set of real escaped bugs, and a finding's class is one rule by @V3RON in https://github.com/callstackincubator/simlock/pull/1918
- chore(agents): sub-agents start with the tools and instructions their role uses by @V3RON in https://github.com/callstackincubator/simlock/pull/1921
- chore(ci): the Windows unit tests run in three shards, and only when a pull request changes what they read by @V3RON in https://github.com/callstackincubator/simlock/pull/1910
- chore(agents): the tool guard repairs a call whose fix is known, refuses a push to main and adds the rule sections agents open by @V3RON in https://github.com/callstackincubator/simlock/pull/1923
- chore(agents): one command prints what delivery costs per merged PR by @V3RON in https://github.com/callstackincubator/simlock/pull/1919
- chore(agents): the review cap extends once, each fix-check names its trigger, and ADRs flip by script by @V3RON in https://github.com/callstackincubator/simlock/pull/1924
- fix(e2e): the console fixture turns memory pressure off on its workers by @V3RON in https://github.com/callstackincubator/simlock/pull/1930
- fix(e2e): a worker the e2e helpers seed has memory pressure turned off by @V3RON in https://github.com/callstackincubator/simlock/pull/1929
- fix(agent-device): the worker test rig starts its daemons without the host's real directory-access reader by @V3RON in https://github.com/callstackincubator/simlock/pull/1933
- chore(agents): the slow lane installs its own agent-device, and a slow test's time bound grows with host load by @V3RON in https://github.com/callstackincubator/simlock/pull/1916
- feat(catalog): stable model ids and tool-sourced legacy flags in modelDetails by @thymikee in https://github.com/callstackincubator/simlock/pull/1942
- chore(agents): task skeletons are generated, spec questions go on the issue, and the old spec format is removed by @V3RON in https://github.com/callstackincubator/simlock/pull/1948
- chore(agents): release scenarios live in the repo, and a bug seen only on hardware lands a hardware or recorded test by @V3RON in https://github.com/callstackincubator/simlock/pull/1949
- test(drivers): one contract suite holds both fake drivers to the real ones, and driver tests replay recorded tool output by @V3RON in https://github.com/callstackincubator/simlock/pull/1947
- chore(agents): ready work starts by webhook, one morning digest replaces push, and CI flake rate is reported weekly by @V3RON in https://github.com/callstackincubator/simlock/pull/1943
- chore(agents): one command decides the next delivery stage and prints its prompt by @V3RON in https://github.com/callstackincubator/simlock/pull/1946
- test(core): random interleavings of lease requests are checked against the queue's invariants by @V3RON in https://github.com/callstackincubator/simlock/pull/1945
- fix(mutate): a Stryker mutant run runs only the tests its filter names by @V3RON in https://github.com/callstackincubator/simlock/pull/1954
- chore(agents): a slow-lane failure is sorted before any fix run, and the whole lane runs nightly on main by @V3RON in https://github.com/callstackincubator/simlock/pull/1951
- test: slow tests that read no device move to the fast lanes, and E2E tests with a proven unit twin are deleted by @V3RON in https://github.com/callstackincubator/simlock/pull/1952
- chore(agents): bodies are checked when posted, a review round with no lens is sent back, and script tests are linted for Windows traps by @V3RON in https://github.com/callstackincubator/simlock/pull/1950
- chore(agents): an outsider's bug never merges alone, one switch pauses unattended work, and a red main gets a triage by @V3RON in https://github.com/callstackincubator/simlock/pull/1944
- fix(test): every daemon a test starts passes a fake directory-access reader by @V3RON in https://github.com/callstackincubator/simlock/pull/1935
- fix(e2e): the clipboard check proves host-to-device sync only at the host-again step by @V3RON in https://github.com/callstackincubator/simlock/pull/1931
- test(audit): 22 weak tests fixed, 6 fewer tests, since cd1c463 by @V3RON in https://github.com/callstackincubator/simlock/pull/1846
- fix(test): the mutation config runs the console's DOM tests with their DOM by @V3RON in https://github.com/callstackincubator/simlock/pull/1961
- fix(history): a rebuild takes an optional batch size so the usage rebuild tests stop timing out on Windows by @V3RON in https://github.com/callstackincubator/simlock/pull/1960
- test(ios): format the driver test so main passes its format check by @V3RON in https://github.com/callstackincubator/simlock/pull/1963
- fix(leases): expose emulator startup failure details by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1956
- docs(adr): 0092 an enrolled device and a platform's virtual devices carry tags a lease may require by @V3RON in https://github.com/callstackincubator/simlock/pull/1897
- feat(daemon): virtual tags per platform a lease can require by @V3RON in https://github.com/callstackincubator/simlock/pull/1957
- feat(devices): operator tags on enrolled phones a lease can require by @V3RON in https://github.com/callstackincubator/simlock/pull/1962
- fix(daemon): test rigs start daemons whose version check asks no npm registry by @V3RON in https://github.com/callstackincubator/simlock/pull/1889
- docs(adr): 0097 a joined worker may refuse local leases by @V3RON in https://github.com/callstackincubator/simlock/pull/1967
- feat(daemon): a joined worker can refuse local leases, so the fleet has one line by @V3RON in https://github.com/callstackincubator/simlock/pull/1977
- docs(adr): 0095 the console offers phone actions on a worker, and a worker lists the phones it could enrol (#1131) by @V3RON in https://github.com/callstackincubator/simlock/pull/1903
- feat(devices): device attached lists the phones plugged into a worker that have no record by @V3RON in https://github.com/callstackincubator/simlock/pull/1971
- feat(ui): enrol a phone from the plugged-in list or by id, and remove an enrolled one by @V3RON in https://github.com/callstackincubator/simlock/pull/1975
- fix(ports): the key-set abort test waits for the request, not 50 ms by @V3RON in https://github.com/callstackincubator/simlock/pull/1983
- fix(test): process-runner streaming tests wait for the child's output by @V3RON in https://github.com/callstackincubator/simlock/pull/1987
- feat(warm-pool): a daemon stop cancels the Android seed the warm pool is making by @V3RON in https://github.com/callstackincubator/simlock/pull/1970
- fix(test): passthrough signal tests wait for the tool's ready file by @V3RON in https://github.com/callstackincubator/simlock/pull/1997
- fix(test): the SIGKILL escalation test no longer passes without SIGKILL by @V3RON in https://github.com/callstackincubator/simlock/pull/1995
- feat(e2e): a setup function runs once on every leased device by @V3RON in https://github.com/callstackincubator/simlock/pull/1993
- fix(test): the EXEC_TIMEOUT-over-stalled-delivery test waits for the child's chunk by @V3RON in https://github.com/callstackincubator/simlock/pull/2002
- fix(test): the stalled-delivery exec test no longer passes when its child starts late (#1996) by @V3RON in https://github.com/callstackincubator/simlock/pull/2001
- chore(agents): deliveries stop for a person only when a person is needed, and a design is proven and read afresh before its tasks by @V3RON in https://github.com/callstackincubator/simlock/pull/2017
- fix(agents): a fix-check that changed code runs a code lens, and a build that counts no cycles can be stuck by @V3RON in https://github.com/callstackincubator/simlock/pull/2018
- fix(agents): a reviewer never moves the checkout its session works in by @V3RON in https://github.com/callstackincubator/simlock/pull/2021
- fix(agents): a later review check gets only the code changed since the last one by @V3RON in https://github.com/callstackincubator/simlock/pull/2022
- chore(ci): bump actions/setup-python from 6.2.0 to 7.1.0 in the github-actions group by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/1925
- chore(deps): bump the npm-minor-and-patch group across 1 directory with 22 updates by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/1955
- docs(agent-device): say what the local profile needs when the worker listens on one network address by @thymikee in https://github.com/callstackincubator/simlock/pull/1936
- fix(android): an image folder an interrupted download left is not installed by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/2011
- fix(ios): a simctl command that ignores SIGTERM at its limit is sent SIGKILL by @V3RON in https://github.com/callstackincubator/simlock/pull/2024
- fix(test): process-runner exit-grace tests run the grace on a fake clock by @V3RON in https://github.com/callstackincubator/simlock/pull/1992
- fix(agents): the PR body check passes a PR Dependabot opened by @V3RON in https://github.com/callstackincubator/simlock/pull/2025
- fix(test): the progress reporter prints the test file relative to the project as vitest spells it by @V3RON in https://github.com/callstackincubator/simlock/pull/2032
- fix(ports): a file-logged child under conhost --headless gets an open stdin by @V3RON in https://github.com/callstackincubator/simlock/pull/1958
- fix(ports): spawn's options take no timeoutMs, so iOS tests prove a command's limit by the clock by @V3RON in https://github.com/callstackincubator/simlock/pull/2026
- fix(e2e): a url's username and password stay out of errors and the daemon address (#2019, #2020) by @V3RON in https://github.com/callstackincubator/simlock/pull/2031
- fix(test): process-runner timing bounds start once the child has started by @V3RON in https://github.com/callstackincubator/simlock/pull/2030
- fix(ports): the supervisor's Windows tree kill runs under a 10 s limit by @V3RON in https://github.com/callstackincubator/simlock/pull/2053
- docs(adr): 0099 the daemon owns config.json while it runs, and the console edits settings through it (#1151) by @V3RON in https://github.com/callstackincubator/simlock/pull/1989
- feat(settings): read every setting through GET /v1/settings by @V3RON in https://github.com/callstackincubator/simlock/pull/2012
- feat(settings): change settings through the daemon with PATCH /v1/settings by @V3RON in https://github.com/callstackincubator/simlock/pull/2016
- feat(daemon): restart the daemon with POST /v1/restart and simlock daemon restart by @V3RON in https://github.com/callstackincubator/simlock/pull/2028
- feat(console): edit settings and restart the daemon from the Settings page by @V3RON in https://github.com/callstackincubator/simlock/pull/2035
- fix(e2e): give each fake driver instance its own device ids by @V3RON in https://github.com/callstackincubator/simlock/pull/2061
- test(audit): 23 weak tests fixed, 7 fewer tests, since c68b5e4e by @V3RON in https://github.com/callstackincubator/simlock/pull/2023
- docs(adr): 0098 lease handover credential, 0093 token expiry (#1895) by @V3RON in https://github.com/callstackincubator/simlock/pull/1898
- feat(auth): an agent or operator token may carry an expiry by @V3RON in https://github.com/callstackincubator/simlock/pull/1972
- feat(auth): a lease owner hands one lease to an agent with a scoped credential by @V3RON in https://github.com/callstackincubator/simlock/pull/1976
- feat(agent-device): agent-device opens on a handed-over lease by @V3RON in https://github.com/callstackincubator/simlock/pull/1988
- fix(e2e): runtimeRootProcesses reports only the leased simulator's daemon by @V3RON in https://github.com/callstackincubator/simlock/pull/2069
- fix(e2e): the slim file's cases skip when the runtime is missing by @V3RON in https://github.com/callstackincubator/simlock/pull/2071
- fix(ios): warn and continue when DeviceHub preferences cannot be written by @V3RON in https://github.com/callstackincubator/simlock/pull/2066
- docs(adr): 0094 a worker ends a lease whose device goes unused by @V3RON in https://github.com/callstackincubator/simlock/pull/1902
- feat(leasing): a worker ends a lease whose device goes unused by @V3RON in https://github.com/callstackincubator/simlock/pull/2076
- feat(console): status, MCP and the console show last use and the idle end (#1909) by @V3RON in https://github.com/callstackincubator/simlock/pull/2082
- feat(agent-device): agent-device commands count as use and get the idle message by @V3RON in https://github.com/callstackincubator/simlock/pull/2083
- docs(adr): propose 0101, the warm pool is off by default and deprecated (#2033) by @V3RON in https://github.com/callstackincubator/simlock/pull/2034
- feat(leasing): with the pool off every waiting request plans (#2037) by @V3RON in https://github.com/callstackincubator/simlock/pull/2054
- feat!: the warm pool is off by default and deprecated by @V3RON in https://github.com/callstackincubator/simlock/pull/2059
- fix(agent-device): lease calls write to the lease's own tenant folder (#2003) by @V3RON in https://github.com/callstackincubator/simlock/pull/2087
- fix(e2e): selectedInDeviceHub refuses a DeviceHub domain it cannot read by @V3RON in https://github.com/callstackincubator/simlock/pull/2089
- fix(android): boot dotted API images with older SDK tools by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1927
- fix(e2e): slow-ios-window quits DeviceHub after nuke by @V3RON in https://github.com/callstackincubator/simlock/pull/2092
- fix(e2e): the clipboard check writes the device side with an app's copy (#2080) by @V3RON in https://github.com/callstackincubator/simlock/pull/2091
- fix(e2e): release manual clipboard check copies with the touch probe by @V3RON in https://github.com/callstackincubator/simlock/pull/2098
- fix(test): gateway rig setUp redials a worker whose first dial failed by @V3RON in https://github.com/callstackincubator/simlock/pull/2099
- docs(adr): 0104 an iOS copy keeps its app database, and its data is cloned in one call (#2070) by @V3RON in https://github.com/callstackincubator/simlock/pull/2074
- feat(ios): a copy keeps its app database at its own UDID by @V3RON in https://github.com/callstackincubator/simlock/pull/2084
- feat(ios): copy with simctl create and one clone of the source's data by @V3RON in https://github.com/callstackincubator/simlock/pull/2090
- feat(ios): a seed's make waits for the first boot's language settings by @V3RON in https://github.com/callstackincubator/simlock/pull/2114
- fix(ios): a settled seed's row is keyed by device type and runtime ids (#2102) by @V3RON in https://github.com/callstackincubator/simlock/pull/2115
- fix(docs): website pages send each credential where the product reads it by @V3RON in https://github.com/callstackincubator/simlock/pull/2123
- fix(docs): the nuke reset sections name seeds by @V3RON in https://github.com/callstackincubator/simlock/pull/2126
- fix(daemon): a local passthrough counts as use of an --agent-id lease; a process-requester lease says it will not (#2116) by @V3RON in https://github.com/callstackincubator/simlock/pull/2128
- feat(core): the idle limit is off unless lease.idleAfterMs is set by @V3RON in https://github.com/callstackincubator/simlock/pull/2129
- fix(docs): the handed-over lease section quotes agent-device's client refusals by @V3RON in https://github.com/callstackincubator/simlock/pull/2131
- chore(agents): the steps of a task are a skill, and AGENTS.md routes to none by @V3RON in https://github.com/callstackincubator/simlock/pull/2132
- chore(agents): every skill description reaches the list whole, and the implementer starts with the test skill loaded by @V3RON in https://github.com/callstackincubator/simlock/pull/2133
- chore(agents): an edit brings the skill for its path and the always-in-scope rules, and skill loads are counted by @V3RON in https://github.com/callstackincubator/simlock/pull/2134
- chore(agents): console design, brand visuals, vendored code, exploring and ADRs are skills, not rows of the root guide by @V3RON in https://github.com/callstackincubator/simlock/pull/2135
- chore(agents): what a session learns is a note in the repository, and Claude's own memory is off by @V3RON in https://github.com/callstackincubator/simlock/pull/2136
- chore(agents): the agent kit, a red CI run, a real device and the open work each have a skill, and a new module is one command by @V3RON in https://github.com/callstackincubator/simlock/pull/2137
- chore(agents): the root guide and four skills say which tests to run and which checks are the hooks' by @V3RON in https://github.com/callstackincubator/simlock/pull/2139
- fix(e2e): the exec error test's secret no hex lease id or port can spell by @V3RON in https://github.com/callstackincubator/simlock/pull/2146
- fix(agent-device): the gateway rig's advance waits for worker refreshes in flight by @V3RON in https://github.com/callstackincubator/simlock/pull/2145
- fix(agent-device): the fake keeps a hung request alive until its caller aborts by @V3RON in https://github.com/callstackincubator/simlock/pull/2167
- test(bus): a test builds an event's payload from one typed table of defaults (#2158) by @V3RON in https://github.com/callstackincubator/simlock/pull/2160
- chore(agents): pnpm test:changed queues behind another run on the machine (#2149) by @V3RON in https://github.com/callstackincubator/simlock/pull/2151
- test: the test configs start from testConfig and name only what they change (#2158) by @V3RON in https://github.com/callstackincubator/simlock/pull/2162
- docs(adr): 0106 a widely imported index stays narrow, and the share of tests a change reruns may not rise (#2147) by @V3RON in https://github.com/callstackincubator/simlock/pull/2148
- test(structure): a repository test holds the three structure limits by @V3RON in https://github.com/callstackincubator/simlock/pull/2159
- refactor(ports): one directory per family, each behind its index (#2154) by @V3RON in https://github.com/callstackincubator/simlock/pull/2168
- refactor(ports): every importer names its ports family and the old ports index is removed by @V3RON in https://github.com/callstackincubator/simlock/pull/2170
- chore(agents): four flake shapes in tests are lint rules, and advanceUntil steps a fake clock only once real work has finished (#2150) by @V3RON in https://github.com/callstackincubator/simlock/pull/2152
- test(daemon): a daemon a test starts reads nothing of the host, and a real process started by accident fails its test (#2141) by @V3RON in https://github.com/callstackincubator/simlock/pull/2142
- chore(test): the unit lane shares workers between files, except the files that mock a module (#2157) by @V3RON in https://github.com/callstackincubator/simlock/pull/2164
- fix(agent-device): the production upstream keeps a request until it settles, so a garbage collection cannot drop its caller's abort by @V3RON in https://github.com/callstackincubator/simlock/pull/2171
- fix(ports): a Windows kill waits up to 30 s for PowerShell before it ends the process Node holds alone by @V3RON in https://github.com/callstackincubator/simlock/pull/2172
- fix(seed-settle): a seed settles when the copy's own work ends, not after fixed waits by @V3RON in https://github.com/callstackincubator/simlock/pull/2174

### New Contributors

- @thymikee made their first contribution in https://github.com/callstackincubator/simlock/pull/1942

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.9.0...v0.10.0

## [0.9.0](https://github.com/callstackincubator/simlock/compare/v0.8.0...v0.9.0) (2026-11-26)

### What's Changed

- docs(adr): propose 0084, a worker may serve a platform's enrolled phones only (#1588) by @V3RON in https://github.com/callstackincubator/simlock/pull/1592
- feat(leasing): a worker serves only enrolled devices on a platform whose virtualDevices is false by @V3RON in https://github.com/callstackincubator/simlock/pull/1623
- feat(gateway): a phones-only platform through a gateway by @V3RON in https://github.com/callstackincubator/simlock/pull/1657
- docs(adr): propose 0083, a worker may turn single slim services on or off beside its categories (#1644) by @V3RON in https://github.com/callstackincubator/simlock/pull/1646
- feat(ios): slim worker include and exclude lists of single services by @V3RON in https://github.com/callstackincubator/simlock/pull/1655
- fix(android): empty the emulator log in place (#1662) by @V3RON in https://github.com/callstackincubator/simlock/pull/1669
- docs: manuals drop the Windows lines that restate code; the website names the Windows SDK default by @V3RON in https://github.com/callstackincubator/simlock/pull/1671
- test(e2e): find the Android SDK on Windows in the slow Android tests by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1128
- test: pin four Windows paths a post-merge review found untested by @V3RON in https://github.com/callstackincubator/simlock/pull/1670
- fix(android): stop the emulator's qemu child too when killing it on Windows by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1129
- fix(ports): the daemon launch works when SIMLOCK_HOME sits under a drive root by @V3RON in https://github.com/callstackincubator/simlock/pull/1672
- fix(ports): npm runs from node_modules beside Node when the installer has no npm symlink by @V3RON in https://github.com/callstackincubator/simlock/pull/1673
- docs(adr): 0085, an iOS simulator takes keys on every runtime and the app switcher and Lock (#1024) by @V3RON in https://github.com/callstackincubator/simlock/pull/1658
- feat(ios): iOS simulator input takes keys on every runtime, the app switcher and Lock by @V3RON in https://github.com/callstackincubator/simlock/pull/1660
- chore(hooks): the push hook runs CI's Fallow command and the tests of the repository's own files by @V3RON in https://github.com/callstackincubator/simlock/pull/1675
- chore(guard): the guard reads a literal variable and lets stash reads and the typecheck through; the lane check leaves a running lane alone by @V3RON in https://github.com/callstackincubator/simlock/pull/1676
- chore(agents): the reviewer's report template shows the lines the hook accepts; review calibration goes by @V3RON in https://github.com/callstackincubator/simlock/pull/1677
- chore(agents): a hook adds briefs and the review protocol to stage prompts, and the agent docs shrink by @V3RON in https://github.com/callstackincubator/simlock/pull/1681
- fix(daemon): on Windows the data directory warning reads the folder's ACL by @V3RON in https://github.com/callstackincubator/simlock/pull/1674
- docs(adr): 0081 a remote caller speaks the daemon protocol over one WebSocket path, with its token's identity by @V3RON in https://github.com/callstackincubator/simlock/pull/1638
- feat(daemon): a remote caller speaks the daemon protocol over a WebSocket session path by @V3RON in https://github.com/callstackincubator/simlock/pull/1679
- feat(client): connectSimlock and connectSimlockAdmin reach a farm by URL and token by @V3RON in https://github.com/callstackincubator/simlock/pull/1682
- feat(cli): every simlock command runs against a remote farm with --url or SIMLOCK_URL and a token by @V3RON in https://github.com/callstackincubator/simlock/pull/1683
- feat(cli): a held remote lease and simlock mcp ride out a network drop by @V3RON in https://github.com/callstackincubator/simlock/pull/1685
- feat(cli): simlock files moves files to and from a lease's folder, and a remote simctl or adb hints at a path on this machine by @V3RON in https://github.com/callstackincubator/simlock/pull/1684
- fix(core): a platform the host cannot run has no capacity, warm reserve or share of the global limit by @V3RON in https://github.com/callstackincubator/simlock/pull/1695
- docs(adr): propose 0082, a worker may serve only some iOS device modes (#1645) by @V3RON in https://github.com/callstackincubator/simlock/pull/1647
- feat(leasing): a worker refuses the iOS modes it does not serve (ios.modes, MODE_UNAVAILABLE) by @V3RON in https://github.com/callstackincubator/simlock/pull/1697
- feat(gateway): an iOS lease is routed by the modes each worker serves by @V3RON in https://github.com/callstackincubator/simlock/pull/1702
- docs(website): a Windows worker page, and every platform line names Windows by @V3RON in https://github.com/callstackincubator/simlock/pull/1711
- test(e2e): the agent-device daemon kill leaves the agent's lease in place (#1577) by @V3RON in https://github.com/callstackincubator/simlock/pull/1579
- fix(ports): stopping one emulator leaves the host's netsimd running by @V3RON in https://github.com/callstackincubator/simlock/pull/1694
- feat(leasing): a lease and its request carry a run id (#1666) by @V3RON in https://github.com/callstackincubator/simlock/pull/1704
- feat: simlock release --run frees a run's leases and waiting requests by @V3RON in https://github.com/callstackincubator/simlock/pull/1713
- feat(agent-device): an e2e run's run id reaches the simlock lease (#1668) by @V3RON in https://github.com/callstackincubator/simlock/pull/1716
- fix(capture): a source of at least --fps is written at --fps by @V3RON in https://github.com/callstackincubator/simlock/pull/1718
- feat(agents): inbox.mjs lists what waits on the maintainer, and what is new since the last run by @V3RON in https://github.com/callstackincubator/simlock/pull/1725
- fix(agent-device): a foldable iPhone Duo's orientation goes to agent-device by @V3RON in https://github.com/callstackincubator/simlock/pull/1730
- docs(adr): 0088 a macOS worker checks fseventsd when doctor runs (#1733) by @V3RON in https://github.com/callstackincubator/simlock/pull/1734
- feat(fseventsd): doctor warns when fseventsd uses over 2 GB on a macOS worker by @V3RON in https://github.com/callstackincubator/simlock/pull/1738
- feat(console): watch running device screens side by side by @arekkubaczkowski in https://github.com/callstackincubator/simlock/pull/1256
- docs(adr): 0086 on Windows the daemon service is a logon task that runs a Simlock supervisor by @V3RON in https://github.com/callstackincubator/simlock/pull/1696
- feat(ports): Windows daemon install runs the daemon from a logon task with a Simlock supervisor by @V3RON in https://github.com/callstackincubator/simlock/pull/1721
- fix(android-screen): an Android stream's scrcpy command line stays under 256 bytes by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1742
- fix(cli): daemon install checks the config before it registers a service by @V3RON in https://github.com/callstackincubator/simlock/pull/1763
- fix(android): every emulator gets its own Wi-Fi router (#1586) by @V3RON in https://github.com/callstackincubator/simlock/pull/1764
- feat(android): android.emulator.cores sets the CPU cores of new emulators by @V3RON in https://github.com/callstackincubator/simlock/pull/1767
- fix(ports): a child that logs to a file is detached on Windows too by @V3RON in https://github.com/callstackincubator/simlock/pull/1766
- fix(ios): a copy reads its seed's recorded files inside the seed's turn by @V3RON in https://github.com/callstackincubator/simlock/pull/1781
- test(e2e): the simlock daemon restart leaves the agent's lease in place (#1578) by @V3RON in https://github.com/callstackincubator/simlock/pull/1782
- feat(screen-capture): the simulator capture decides on the 60 fps grid before it copies by @V3RON in https://github.com/callstackincubator/simlock/pull/1769
- refactor(screen-capture): the simulator capture's seed skip moves into SeedGate (#1753) by @V3RON in https://github.com/callstackincubator/simlock/pull/1771
- feat(screen-capture): the simulator capture copies only composites that carry a new app frame by @V3RON in https://github.com/callstackincubator/simlock/pull/1773
- fix(e2e): the first snapshot gets a 150 s agent-device request budget by @V3RON in https://github.com/callstackincubator/simlock/pull/1783
- feat(leasing): an agent names its lease with a label by @V3RON in https://github.com/callstackincubator/simlock/pull/1768
- feat(console): the Leases page and search show a lease's label by @V3RON in https://github.com/callstackincubator/simlock/pull/1775
- feat(ios): a simulator booted for a labelled lease takes the label as its name by @V3RON in https://github.com/callstackincubator/simlock/pull/1776
- fix(ios): a baseline save skips files that vanish from its clone by @V3RON in https://github.com/callstackincubator/simlock/pull/1786
- fix(capture): a simulator's frame callbacks hop onto the capture actor by @luixiao0 in https://github.com/callstackincubator/simlock/pull/1778
- fix(gateway): a request waits while a connected worker's catalog is not read yet by @V3RON in https://github.com/callstackincubator/simlock/pull/1788
- feat(console): offer proxy SSO sign-in alongside operator tokens by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1632
- fix(ports): run() always ends its child at a deadline, and Android boot probes get what is left of the boot deadline by @miospotdevteam in https://github.com/callstackincubator/simlock/pull/1584
- fix(website): serve canonical URLs from incubator.callstack.com and build page lists from the docs by @V3RON in https://github.com/callstackincubator/simlock/pull/1789
- Revert "test: reproduce #1790" pushed to main by mistake by @V3RON in https://github.com/callstackincubator/simlock/pull/1791
- fix(ios): a copy skips recorded files its source no longer has (#1790) by @V3RON in https://github.com/callstackincubator/simlock/pull/1793
- fix(history): hold the history rebuild in the usage-projection e2e instead of racing it by @V3RON in https://github.com/callstackincubator/simlock/pull/1792
- fix(android): a seed make's boot timeout names the seed and which boot ran out by @V3RON in https://github.com/callstackincubator/simlock/pull/1795
- fix(android): refuse a seed copy that does not fit in the device root's free space by @V3RON in https://github.com/callstackincubator/simlock/pull/1794
- docs(website): task and concept pages, one install page per OS by @V3RON in https://github.com/callstackincubator/simlock/pull/1796
- fix(ios): destroy goes on to simctl delete after a shutdown that times out by @V3RON in https://github.com/callstackincubator/simlock/pull/1814
- fix(ios): deleting a baseline's simulator removes its launchd overrides folder by @V3RON in https://github.com/callstackincubator/simlock/pull/1813
- fix(deps): move the @hono/node-server override to 2.1.6 with the dependency by @V3RON in https://github.com/callstackincubator/simlock/pull/1818
- docs(rules): a bug/<n> PR may close more bugs the maintainer bundles with it by @V3RON in https://github.com/callstackincubator/simlock/pull/1820
- fix(ios): log the clone a failed provision, baseline save or seed make could not delete by @V3RON in https://github.com/callstackincubator/simlock/pull/1816
- fix(hooks): the push hook skips the repo tests on a triage branch by @V3RON in https://github.com/callstackincubator/simlock/pull/1821
- docs(adr): propose 0087, the unit tests run on Windows in CI and a list of files still failing there only shrinks (#1693) by @V3RON in https://github.com/callstackincubator/simlock/pull/1703
- ci: the unit tests run on Windows, with a list of files still failing there by @V3RON in https://github.com/callstackincubator/simlock/pull/1722
- fix(android): the driver's Windows SDK fixtures and device paths follow the host by @V3RON in https://github.com/callstackincubator/simlock/pull/1727
- fix(test): the daemon tests use the Windows endpoint and skip POSIX-only facts by @V3RON in https://github.com/callstackincubator/simlock/pull/1728
- test(drivers): the iOS driver's and core's unit tests pass on Windows by @V3RON in https://github.com/callstackincubator/simlock/pull/1726
- test: the CLI, updater, agent-device, instructions and UI tests pass on Windows by @V3RON in https://github.com/callstackincubator/simlock/pull/1729
- test(tooling): the repository's tooling and its tests run on Windows from Git Bash by @V3RON in https://github.com/callstackincubator/simlock/pull/1736
- chore(tooling): the Windows job runs every unit test file (#1712) by @V3RON in https://github.com/callstackincubator/simlock/pull/1758
- fix(android): a failed seed make reports its own error when its folder cannot be removed by @V3RON in https://github.com/callstackincubator/simlock/pull/1779
- fix(test): the push-hook and baseline-overrides tests pass on Windows by @V3RON in https://github.com/callstackincubator/simlock/pull/1824
- test(e2e): the device.exec fleet no longer depends on host free disk by @V3RON in https://github.com/callstackincubator/simlock/pull/1825
- fix(agent-device): accept the leased device's own model as --device by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1807
- fix(test): the lease-files test rigs no longer depend on the host's free disk by @V3RON in https://github.com/callstackincubator/simlock/pull/1826
- fix(test): the quarantined-device retry test no longer races its retry window by @V3RON in https://github.com/callstackincubator/simlock/pull/1827
- fix(android): a still screen's reset video waits for its key frame (#1762) by @V3RON in https://github.com/callstackincubator/simlock/pull/1828
- fix(ios): refuse a boot whose DeviceHub pasteboard-sync write did not persist by @V3RON in https://github.com/callstackincubator/simlock/pull/1829
- refactor(shared): one errorMessage helper in a new shared module by @V3RON in https://github.com/callstackincubator/simlock/pull/1849
- refactor(daemon): the socket's pass-through operations sit in one set by @V3RON in https://github.com/callstackincubator/simlock/pull/1851
- feat(cli): plain http to a remote farm by explicit opt-in by @V3RON in https://github.com/callstackincubator/simlock/pull/1850
- feat(warm-pool): wait refillDelayMs after a lease grant before refilling by @V3RON in https://github.com/callstackincubator/simlock/pull/1848
- feat(cli): slim lease hint line in simlock lease and lease_simulator by @V3RON in https://github.com/callstackincubator/simlock/pull/1847
- docs(adr): 0090 a seed is settled in the background and replaced by its settled copy by @V3RON in https://github.com/callstackincubator/simlock/pull/1743
- feat(core): core settles quick seeds in the background, one at a time, when the worker is quiet by @V3RON in https://github.com/callstackincubator/simlock/pull/1770
- feat(ios): an iOS worker settles its quick seeds in the background by @V3RON in https://github.com/callstackincubator/simlock/pull/1784
- feat(android): a quick seed is replaced by its settled copy, and copies and deletions take turns by @V3RON in https://github.com/callstackincubator/simlock/pull/1830
- feat(seed): simlock seed makes and settles a kind's seed by @V3RON in https://github.com/callstackincubator/simlock/pull/1837
- feat(http): a refused request's log line names its error code by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1812
- feat(nuke): simlock nuke --platform resets one platform by @V3RON in https://github.com/callstackincubator/simlock/pull/1854
- docs(adr): 0091 an operator names a worker's tags, and a lease may require them by @V3RON in https://github.com/callstackincubator/simlock/pull/1841
- feat(daemon): tags on a worker, matched by requires, and requires with an idempotency key by @V3RON in https://github.com/callstackincubator/simlock/pull/1858
- feat(cli): simlock lease --requires and MCP lease_simulator requires by @V3RON in https://github.com/callstackincubator/simlock/pull/1862
- fix(http): cut a connection whose request body is still arriving 2 s after its answer (#1810) by @kamal in https://github.com/callstackincubator/simlock/pull/1811
- docs(agents): adopt ast-grep for code search by @V3RON in https://github.com/callstackincubator/simlock/pull/1859
- fix(ui): judge the proxy-session test's page when the reload is asked for by @V3RON in https://github.com/callstackincubator/simlock/pull/1869
- chore(comments): core comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1871
- chore(comments): gateway (second half) comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1870
- chore(comments): gateway (first half) comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1873
- chore(comments): e2e (second half) comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1879
- docs(agent-device): agent-device 0.21.40 and later are not supported yet by @V3RON in https://github.com/callstackincubator/simlock/pull/1865
- chore(comments): contract, cli, configs and small modules comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1881
- chore(comments): simlock-client and mcp comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1876
- chore(comments): lease-policy and daemon comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1880
- chore(comments): e2e (first half) comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1882
- chore(comments): drivers comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1875
- chore(comments): leasing comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1877
- chore(comments): core/warm-pool and core/capacity comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1872
- chore(comments): ports and http comments say why or go by @V3RON in https://github.com/callstackincubator/simlock/pull/1878
- fix(agent-device): test rigs start their daemons without the host's real load probe by @V3RON in https://github.com/callstackincubator/simlock/pull/1868
- fix(agent-device): speak agent-device RPC protocol 3 by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1808
- test(daemon): await cancellation before advancing the queue clock by @bheemreddy-samsara in https://github.com/callstackincubator/simlock/pull/1883
- fix(daemon): stopping a daemon ends its version check's npm view by @V3RON in https://github.com/callstackincubator/simlock/pull/1886
- fix(daemon): test daemons start without the host's real load probe by @V3RON in https://github.com/callstackincubator/simlock/pull/1887
- fix(ios): close capture stdin before stdout on stream cancel by @V3RON in https://github.com/callstackincubator/simlock/pull/1890

### New Contributors

- @arekkubaczkowski made their first contribution in https://github.com/callstackincubator/simlock/pull/1256
- @bheemreddy-samsara made their first contribution in https://github.com/callstackincubator/simlock/pull/1742
- @luixiao0 made their first contribution in https://github.com/callstackincubator/simlock/pull/1778
- @miospotdevteam made their first contribution in https://github.com/callstackincubator/simlock/pull/1584
- @kamal made their first contribution in https://github.com/callstackincubator/simlock/pull/1811

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.8.0...v0.9.0

## [0.8.0](https://github.com/callstackincubator/simlock/compare/v0.7.0...v0.8.0) (2026-11-17)

### What's Changed

- fix(daemon): the test dispatcher stores failures as production does by @V3RON in https://github.com/callstackincubator/simlock/pull/1504
- fix(lint): in a merge the commit hook judges only the lines the merge adds by @V3RON in https://github.com/callstackincubator/simlock/pull/1506
- fix(core): nuke --delete-devices destroys an unclaimed provisioning device by @V3RON in https://github.com/callstackincubator/simlock/pull/1518
- feat(config): the worker sends gateway.headers on its uplink dial by @V3RON in https://github.com/callstackincubator/simlock/pull/1515
- docs(adr): 0073 a worker may enrol the phones plugged into it by @V3RON in https://github.com/callstackincubator/simlock/pull/1505
- feat(drivers): drivers list the phones on USB, enrolled or not by @V3RON in https://github.com/callstackincubator/simlock/pull/1511
- feat(core): a worker enrols the phones plugged into it under devices.autoEnroll by @V3RON in https://github.com/callstackincubator/simlock/pull/1514
- chore(agents): a spec session writes the design once, checks it against the code, then writes thin tasks by @V3RON in https://github.com/callstackincubator/simlock/pull/1521
- fix(gateway): a generated lease id answers WORKER_UNREACHABLE until its worker reports after a restart by @V3RON in https://github.com/callstackincubator/simlock/pull/1530
- fix(daemon): a relay lets go of its target Request once it answers by @V3RON in https://github.com/callstackincubator/simlock/pull/1533
- docs(adr): propose 0074, an admission command ranks or refuses a gateway request (#1516) by @V3RON in https://github.com/callstackincubator/simlock/pull/1519
- feat(leasing): a chosen lease id is refused with LEASE_ENDED after its lease ended by @V3RON in https://github.com/callstackincubator/simlock/pull/1526
- feat(gateway): an admission command ranks or refuses each new request by @V3RON in https://github.com/callstackincubator/simlock/pull/1528
- feat(gateway): a lease request's metadata reaches the admission command by @V3RON in https://github.com/callstackincubator/simlock/pull/1529
- fix(core): nuke --delete-devices deletes quarantined virtual devices by @V3RON in https://github.com/callstackincubator/simlock/pull/1520
- chore(deps): bump the npm-minor-and-patch group across 1 directory with 16 updates by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/1460
- docs(adr): propose 0075, a foldable simulator streams the panel in use (#1531) by @V3RON in https://github.com/callstackincubator/simlock/pull/1532
- feat(capture): a foldable simulator's stream shows the panel in use and switches on a fold by @V3RON in https://github.com/callstackincubator/simlock/pull/1536
- feat(ios): taps land on the panel of a foldable that is in use by @V3RON in https://github.com/callstackincubator/simlock/pull/1559
- chore(deps): bump the npm-minor-and-patch group with 10 updates by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/1543
- chore(deps): bump pixelmatch from 7.1.0 to 8.0.0 by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/1544
- fix(ios): a simulator's clone or create waits ios.simulator.createTimeoutMs and a late copy is deleted by @V3RON in https://github.com/callstackincubator/simlock/pull/1563
- fix(ios): ios.*.bootTimeoutMs is one deadline taken before simctl boot by @V3RON in https://github.com/callstackincubator/simlock/pull/1575
- chore(delivery): an upstream label and a weekly check-upstream routine by @V3RON in https://github.com/callstackincubator/simlock/pull/1576
- docs(adr): propose 0077, the repository is a workspace and its packages release together (#1562) by @V3RON in https://github.com/callstackincubator/simlock/pull/1565
- feat(e2e): the repository builds, checks and releases @simlock/e2e with option checking by @V3RON in https://github.com/callstackincubator/simlock/pull/1568
- feat(e2e): the device provider leases, installs, renews and releases, with a Run tests from CI page by @V3RON in https://github.com/callstackincubator/simlock/pull/1572
- refactor: split every file over 1,000 lines into topic files by @V3RON in https://github.com/callstackincubator/simlock/pull/1582
- fix(delivery): review-inputs.sh resolves feature/<N>-adr to the feature by @V3RON in https://github.com/callstackincubator/simlock/pull/1611
- docs(adr): propose 0078, an Android worker tries its default image tag first and falls back to none (#1590) by @V3RON in https://github.com/callstackincubator/simlock/pull/1591
- feat(leasing): an Android worker tries its default image tag first (#1595) by @V3RON in https://github.com/callstackincubator/simlock/pull/1609
- feat(android): doctor warns when no installed image has the default image tag by @V3RON in https://github.com/callstackincubator/simlock/pull/1616
- feat(catalog): a worker's catalog names its default image tag and a gateway ranks by it by @V3RON in https://github.com/callstackincubator/simlock/pull/1615
- docs(adr): propose 0079, one capture per device is shared and every capture sends a key frame every 5 s (#602) by @V3RON in https://github.com/callstackincubator/simlock/pull/1593
- feat(screen-capture): iOS screen streams send a key frame at least every 5 s by @V3RON in https://github.com/callstackincubator/simlock/pull/1606
- feat(android-screen): Android streams send a key frame at least every 5 s through scrcpy's reset video by @V3RON in https://github.com/callstackincubator/simlock/pull/1610
- feat(stream): viewers of one device on a worker share one capture by @V3RON in https://github.com/callstackincubator/simlock/pull/1614
- feat(stream): viewers through a gateway share one relay by @V3RON in https://github.com/callstackincubator/simlock/pull/1617
- docs(adr): 0076 an iOS clone names only its own folders before its first boot by @V3RON in https://github.com/callstackincubator/simlock/pull/1564
- feat(ios): a seed is copied unbooted from a throwaway simulator that is then deleted by @V3RON in https://github.com/callstackincubator/simlock/pull/1620
- feat(ios): a leased simulator swaps its lineage's UDIDs for its own before its first boot by @V3RON in https://github.com/callstackincubator/simlock/pull/1626
- fix(test): the drain-and-restart wait covers the restarted worker's catalog by @V3RON in https://github.com/callstackincubator/simlock/pull/1630
- docs(adr): propose 0079, an Android worker may enrol phones reached over the network (#1589) by @V3RON in https://github.com/callstackincubator/simlock/pull/1594
- feat(core): a phone's hardware serial is kept on its record, and one phone keeps one record by @V3RON in https://github.com/callstackincubator/simlock/pull/1622
- feat(android): network phones under android.networkDevices by @V3RON in https://github.com/callstackincubator/simlock/pull/1627

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.7.0...v0.8.0

## [0.7.0](https://github.com/callstackincubator/simlock/compare/v0.6.0...v0.7.0) (2026-11-10)

### What's Changed

- fix(cli): daemon stop with no daemon running exits 0 and says so by @V3RON in https://github.com/callstackincubator/simlock/pull/1313
- fix(cli): a held lease cancels its waiting request on a signal or the bound process's exit by @V3RON in https://github.com/callstackincubator/simlock/pull/1316
- fix(contract): config.get answers the drivers section by @V3RON in https://github.com/callstackincubator/simlock/pull/1314
- chore(agents): an easy bug goes from its triage report to main through a fast track by @V3RON in https://github.com/callstackincubator/simlock/pull/1322
- feat(agent-device): the front leases from a named baseline by @V3RON in https://github.com/callstackincubator/simlock/pull/1319
- fix(contract): device.exec refuses a stdin over 8 MiB with BAD_REQUEST by @V3RON in https://github.com/callstackincubator/simlock/pull/1318
- fix(agent-device): an allocate's device mode reaches the lease request (#1223) by @vitalyiegorov in https://github.com/callstackincubator/simlock/pull/1225
- feat(capture): the simulator screen program ships universal, so Intel workers stream by @AndrewBeniston in https://github.com/callstackincubator/simlock/pull/1185
- test: cut the slowest CI tests, from 11.6 min a PR run to about 5 by @V3RON in https://github.com/callstackincubator/simlock/pull/1325
- refactor(config): a driver owns its config keys, and a module takes the config sections it reads by @V3RON in https://github.com/callstackincubator/simlock/pull/1324
- feat(config): configurable boot deadlines for full iOS simulators and Android emulators by @V3RON in https://github.com/callstackincubator/simlock/pull/1321
- fix(daemon): stop waits for lease requests still booting before it disposes the drivers by @V3RON in https://github.com/callstackincubator/simlock/pull/1317
- feat(agent-device): the allocate reply reports the granted device mode by @vitalyiegorov in https://github.com/callstackincubator/simlock/pull/1254
- docs(adr): propose 0062, the warm pool learns a baseline after repeated leases (#1257) by @V3RON in https://github.com/callstackincubator/simlock/pull/1260
- feat(warm-pool): a baseline kind is learned on its Nth lease in 24 h and warms its newest version by @V3RON in https://github.com/callstackincubator/simlock/pull/1335
- refactor(agent-device): split edge.test.ts into parts (ADR 0063) by @V3RON in https://github.com/callstackincubator/simlock/pull/1339
- refactor(daemon): split server.ts into parts (ADR 0063) by @V3RON in https://github.com/callstackincubator/simlock/pull/1341
- refactor(core): split doctor.test.ts and registry.test.ts into parts (ADR 0063) by @V3RON in https://github.com/callstackincubator/simlock/pull/1340
- refactor(gateway): split fleet-coordinator.ts into parts (ADR 0063) by @V3RON in https://github.com/callstackincubator/simlock/pull/1342
- refactor(leasing): split lease-acquisition-coordinator.test.ts into parts (ADR 0063) by @V3RON in https://github.com/callstackincubator/simlock/pull/1344
- refactor(http): split app.test.ts into parts (ADR 0063) by @V3RON in https://github.com/callstackincubator/simlock/pull/1343
- refactor(contract): split schemas.ts into parts (ADR 0063) by @V3RON in https://github.com/callstackincubator/simlock/pull/1345
- refactor(daemon): split main.ts into parts (ADR 0063) by @V3RON in https://github.com/callstackincubator/simlock/pull/1347
- docs(adr): propose 0064, a tunnel reaches an iOS simulator's ports and an emulator's adb port (#1282) by @V3RON in https://github.com/callstackincubator/simlock/pull/1287
- feat(tunnel): iOS simulator tunnels, forward to the lease's simulator, reverse on the exact port by @V3RON in https://github.com/callstackincubator/simlock/pull/1336
- feat(tunnel): simlock tunnel emulator adb, the caller's own adb sees the remote emulator by @V3RON in https://github.com/callstackincubator/simlock/pull/1346
- chore(agents): sub-agents compact at 300k tokens, the Haiku explorer at 100k by @V3RON in https://github.com/callstackincubator/simlock/pull/1350
- fix(agent-device): devices through a gateway no longer collides on request id by @V3RON in https://github.com/callstackincubator/simlock/pull/1352
- chore(docs): a manual holds only what the code cannot say by @V3RON in https://github.com/callstackincubator/simlock/pull/1353
- test(e2e): the slow lane keeps its seeds and runs leasing cases on one platform by @V3RON in https://github.com/callstackincubator/simlock/pull/1366
- docs(adr): propose 0066, a slim lease may keep named categories running (#1326) by @V3RON in https://github.com/callstackincubator/simlock/pull/1327
- feat(ios): slim labels match simslim v0.14.0, with the mdm category by @V3RON in https://github.com/callstackincubator/simlock/pull/1333
- feat(ios): the iOS driver boots a slim simulator with a lease's except list by @V3RON in https://github.com/callstackincubator/simlock/pull/1348
- feat(leasing): a slim lease keeps named categories running (--except) by @V3RON in https://github.com/callstackincubator/simlock/pull/1349
- feat(gateway): route an except lease by each worker's slim set and default mode by @V3RON in https://github.com/callstackincubator/simlock/pull/1360
- feat(agent-device): the front maps deviceExcept to the lease's except by @V3RON in https://github.com/callstackincubator/simlock/pull/1368
- fix(docs): warmPool.enabled no longer claims released devices stay booted by @V3RON in https://github.com/callstackincubator/simlock/pull/1377
- docs(android): fix reattachRunningEmulators comment on what outlives a stop by @V3RON in https://github.com/callstackincubator/simlock/pull/1380
- fix(daemon): the test helpers give a gateway a free HTTP port by @V3RON in https://github.com/callstackincubator/simlock/pull/1383
- fix(android): saving a device reads a config.ini with spaces around = by @V3RON in https://github.com/callstackincubator/simlock/pull/1379
- fix(gateway): lease.list lists a lease as soon as lease.request answers by @V3RON in https://github.com/callstackincubator/simlock/pull/1376
- fix(drivers): build the seed tables' one-ready-seed index in a version 2 step by @V3RON in https://github.com/callstackincubator/simlock/pull/1384
- fix(updater): empty update-backup before taking a backup by @V3RON in https://github.com/callstackincubator/simlock/pull/1389
- docs(adr): propose 0067, a lease has a file folder on its worker that HTTP callers fill and read (#1351) by @V3RON in https://github.com/callstackincubator/simlock/pull/1354
- feat(lease-files): a lease holder uploads, downloads, lists and deletes its lease's files on a worker by @V3RON in https://github.com/callstackincubator/simlock/pull/1390
- feat(exec): exec reads a lease file on stdin and runs in the lease folder by @V3RON in https://github.com/callstackincubator/simlock/pull/1393
- feat(lease-files): a gateway relays the file routes to the lease's worker by @V3RON in https://github.com/callstackincubator/simlock/pull/1392
- fix(test): startFleet's gatewayUrl hook runs after the gateway listens by @V3RON in https://github.com/callstackincubator/simlock/pull/1396
- docs(adr): propose 0068, a worker pauses warming and new devices under host memory pressure (#1355) by @V3RON in https://github.com/callstackincubator/simlock/pull/1359
- feat(host-load): a worker works out its memory pressure step and reports it by @V3RON in https://github.com/callstackincubator/simlock/pull/1398
- feat(capacity): at new-devices-paused a worker creates and boots no device for a lease by @V3RON in https://github.com/callstackincubator/simlock/pull/1401
- feat(warm-pool): the warm pool starts nothing and sheds a device at warming-paused by @V3RON in https://github.com/callstackincubator/simlock/pull/1400
- feat(gateway): a gateway ranks a memory-paused worker last and worker list shows the step by @V3RON in https://github.com/callstackincubator/simlock/pull/1402
- feat(ui): the console shows a worker's memory-pressure step by @V3RON in https://github.com/callstackincubator/simlock/pull/1403
- fix(test-support): daemon test rigs start on another port when their picked port is taken by @V3RON in https://github.com/callstackincubator/simlock/pull/1405
- docs(adr): accept 0069, a learned kind keeps one ready copy while its copies are leased (#1374) by @V3RON in https://github.com/callstackincubator/simlock/pull/1378
- feat(warm-pool): keep a spare copy of a learned kind while its copies are leased by @V3RON in https://github.com/callstackincubator/simlock/pull/1387
- fix(test): rotate test workers serve no HTTP unless a test asks for a port by @V3RON in https://github.com/callstackincubator/simlock/pull/1418
- fix(test): a gateway file test waits for the upload to reach the worker before probing its name by @V3RON in https://github.com/callstackincubator/simlock/pull/1416
- fix(core): a deleted device record expires after devices.deletedRetentionMs by @V3RON in https://github.com/callstackincubator/simlock/pull/1415
- fix(agent-device): session folders are removed at lease end and at daemon start by @V3RON in https://github.com/callstackincubator/simlock/pull/1413
- chore(comments): delete comments that say what, not why, since ded53744 by @V3RON in https://github.com/callstackincubator/simlock/pull/1440
- docs(delivery): refactor issues run without a spec, and a routine may start them (rule 18) by @V3RON in https://github.com/callstackincubator/simlock/pull/1443
- fix(daemon): test fixtures keep role defaults when overrides are given by @V3RON in https://github.com/callstackincubator/simlock/pull/1444
- fix(cli): local passthrough forwards termination signals to its tool by @V3RON in https://github.com/callstackincubator/simlock/pull/1445
- docs(adr): accept 0070, test runners drive a lease through the agent-device front (#1419) by @V3RON in https://github.com/callstackincubator/simlock/pull/1420
- feat(agent-device): label front errors with retry guidance by @V3RON in https://github.com/callstackincubator/simlock/pull/1437
- feat(agent-device): retain leases through close by @V3RON in https://github.com/callstackincubator/simlock/pull/1436
- feat(agent-device): answer boot on the leased device by @V3RON in https://github.com/callstackincubator/simlock/pull/1439
- feat(agent-device): each lease is its own agent-device tenant by @V3RON in https://github.com/callstackincubator/simlock/pull/1453
- fix(ios): isolate simulator clipboards from the Mac by @V3RON in https://github.com/callstackincubator/simlock/pull/1446
- feat(console): establish redesign foundation by @V3RON in https://github.com/callstackincubator/simlock/pull/1435
- feat(console): the redesign's pages together, with breakpoints and a light theme (#1434) by @V3RON in https://github.com/callstackincubator/simlock/pull/1454
- fix(ui): stop the toast test's 5.5 s check landing at 6 s by @V3RON in https://github.com/callstackincubator/simlock/pull/1470
- docs(adr): propose 0071, a restart re-allocates a live agent-device lease (#1461) by @V3RON in https://github.com/callstackincubator/simlock/pull/1462
- feat(agent-device): a heartbeat re-allocates a live agent-device lease after a restart by @V3RON in https://github.com/callstackincubator/simlock/pull/1466
- feat(agent-device): a standalone worker adopts its leases after a restart by @V3RON in https://github.com/callstackincubator/simlock/pull/1468
- fix(core): a deleted device record leaves the snapshot past devices.deletedRetentionMs by @V3RON in https://github.com/callstackincubator/simlock/pull/1483
- fix(cli): a signal during connect sends no lease request by @V3RON in https://github.com/callstackincubator/simlock/pull/1482
- fix(daemon): an abort before the daemon admits a lease request cancels it (#1479) by @V3RON in https://github.com/callstackincubator/simlock/pull/1485
- fix(agent-device): a re-allocate after a restart names the lease's backend by @V3RON in https://github.com/callstackincubator/simlock/pull/1484
- docs(cli): a refused simctl or adb command prints USAGE (exit 2) by @V3RON in https://github.com/callstackincubator/simlock/pull/1488
- fix(ios): an iOS seed boot timeout answers PROVISION_FAILED with reason boot-timeout by @V3RON in https://github.com/callstackincubator/simlock/pull/1491
- fix(gateway): a lease.cancel right after its lease.request cancels the fleet request by @V3RON in https://github.com/callstackincubator/simlock/pull/1493
- fix(agent-device): devices with requestProgress is forwarded, docs open an app before snapshot by @V3RON in https://github.com/callstackincubator/simlock/pull/1489
- fix(core): baseline remove while a copy is reclaiming answers DEVICE_BUSY by @V3RON in https://github.com/callstackincubator/simlock/pull/1490
- docs(agent-device): the guide names the iOS errors after a restart and says to open again by @V3RON in https://github.com/callstackincubator/simlock/pull/1496
- fix(config): config get answers a drivers key at its default by @V3RON in https://github.com/callstackincubator/simlock/pull/1494
- fix(agent-device): close after a restart ends the lease by @V3RON in https://github.com/callstackincubator/simlock/pull/1495

### New Contributors

- @vitalyiegorov made their first contribution in https://github.com/callstackincubator/simlock/pull/1225
- @AndrewBeniston made their first contribution in https://github.com/callstackincubator/simlock/pull/1185

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.6.0...v0.7.0

## [0.6.0](https://github.com/callstackincubator/simlock/compare/v0.5.0...v0.6.0) (2026-11-05)

### What's Changed

- docs(adr): 0059 a worker with real drivers holds a per-user lock (#1189) by @V3RON in https://github.com/callstackincubator/simlock/pull/1190
- feat(daemon): a worker with real drivers holds a per-user lock by @V3RON in https://github.com/callstackincubator/simlock/pull/1193
- docs(adr): 0060 iOS slim writes launchd overrides while the simulator is shut down by @V3RON in https://github.com/callstackincubator/simlock/pull/1194
- feat(ios): slim writes launchd overrides before one boot, reads them back by @V3RON in https://github.com/callstackincubator/simlock/pull/1197
- fix(auth): refuse unsafe worker ids at join by @V3RON in https://github.com/callstackincubator/simlock/pull/1214
- fix(gateway): drop the proxy auth header and cookie before relaying to a worker by @V3RON in https://github.com/callstackincubator/simlock/pull/1213
- fix: owner-only SIMLOCK_HOME and per-request waiting-row ownership by @V3RON in https://github.com/callstackincubator/simlock/pull/1217
- fix(cli): escape control characters in remote text and restrict requesterId by @V3RON in https://github.com/callstackincubator/simlock/pull/1218
- fix(gateway): a worker cannot crash, stall or corrupt its gateway by @V3RON in https://github.com/callstackincubator/simlock/pull/1215
- fix(limits): bound input sizes and make their parsing linear by @V3RON in https://github.com/callstackincubator/simlock/pull/1216
- fix(android): passthrough refuses emu avd snapshot except list by @V3RON in https://github.com/callstackincubator/simlock/pull/1221
- fix(input): ignore messages after a lease's input is released by @V3RON in https://github.com/callstackincubator/simlock/pull/1226
- fix(cli): tunnel drops a connection once both halves ended by @V3RON in https://github.com/callstackincubator/simlock/pull/1227
- fix(android): bound the emulator mark read in time and size by @V3RON in https://github.com/callstackincubator/simlock/pull/1224
- fix(e2e): capture stand-in logs closed when its stdout fails by @V3RON in https://github.com/callstackincubator/simlock/pull/1230
- fix(e2e): a held loopback port never stalls its release by @V3RON in https://github.com/callstackincubator/simlock/pull/1231
- fix(stream): a screen stream ends at the identity's expiresAt by @V3RON in https://github.com/callstackincubator/simlock/pull/1228
- fix(android): fail the boot when the emulator exits, quoting its error (#1199) by @V3RON in https://github.com/callstackincubator/simlock/pull/1232
- feat(mcp): list_devices lists enrolled phones by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1120
- chore(agents): manuals reach agents, retired words, fresh checkouts, inline test commands by @V3RON in https://github.com/callstackincubator/simlock/pull/1252
- docs(adr): 0061 every virtual device is a copy of a source, and a baseline is a named source by @V3RON in https://github.com/callstackincubator/simlock/pull/1201
- feat(ios): every simulator is a copy of a seed, and every virtual device serves one lease by @V3RON in https://github.com/callstackincubator/simlock/pull/1210
- feat(android): every emulator is a copy of a seed, booted from its boot snapshot by @V3RON in https://github.com/callstackincubator/simlock/pull/1222
- feat(baselines): save, list and remove baselines from held leases by @V3RON in https://github.com/callstackincubator/simlock/pull/1235
- feat(leasing): a lease names a baseline and gets a copy of it by @V3RON in https://github.com/callstackincubator/simlock/pull/1236
- feat(gateway): route baseline lease requests to a worker that holds the baseline by @V3RON in https://github.com/callstackincubator/simlock/pull/1241
- feat(ui): a Baselines page and a device's baseline by @V3RON in https://github.com/callstackincubator/simlock/pull/1245
- feat(ios): ios.simulator.audio keeps every simulator silent by @V3RON in https://github.com/callstackincubator/simlock/pull/1258
- docs(adr): propose 0063, a big module is one composition root over parts that own their state (#1259) by @V3RON in https://github.com/callstackincubator/simlock/pull/1262
- test(hygiene): size test, a code file stays at 1,400 lines and a test file at 2,500 by @V3RON in https://github.com/callstackincubator/simlock/pull/1274
- refactor(android): adb-tools.ts, the leaf part for env, commands and device folders by @V3RON in https://github.com/callstackincubator/simlock/pull/1276
- refactor(android): ownership.ts, the one check before a stop, load or destroy by @V3RON in https://github.com/callstackincubator/simlock/pull/1277
- refactor(android): console-ports.ts owns the console port reservations by @V3RON in https://github.com/callstackincubator/simlock/pull/1278
- refactor(android): passthrough-rules.ts holds the adb refusal rules by @V3RON in https://github.com/callstackincubator/simlock/pull/1279
- refactor(android): avd-config.ts owns config.ini, the config hash and the marks by @V3RON in https://github.com/callstackincubator/simlock/pull/1280
- refactor(android): emulator.ts starts, readies and stops an emulator by @V3RON in https://github.com/callstackincubator/simlock/pull/1281
- refactor(android): system-images.ts owns system images and components by @V3RON in https://github.com/callstackincubator/simlock/pull/1283
- refactor(android): catalog.ts is a part of the Android driver by @V3RON in https://github.com/callstackincubator/simlock/pull/1284
- refactor(android): device-table.ts owns the device states, locks, listManaged and pre-root devices by @V3RON in https://github.com/callstackincubator/simlock/pull/1285
- refactor(android): seeds.ts is a part of the Android driver by @V3RON in https://github.com/callstackincubator/simlock/pull/1286
- feat(ios): ios.simulator.headless false shows each simulator in a window by @V3RON in https://github.com/callstackincubator/simlock/pull/1290
- docs(website): rewrite the user docs in plain, task-first English by @V3RON in https://github.com/callstackincubator/simlock/pull/1291
- fix(ui): the lease drawer shows the baseline the lease was made from by @V3RON in https://github.com/callstackincubator/simlock/pull/1306
- fix(android): pass -crash-report-mode only to an emulator that lists it by @V3RON in https://github.com/callstackincubator/simlock/pull/1304
- fix(daemon): a stopping daemon answers new connections with DAEMON_STOPPING by @V3RON in https://github.com/callstackincubator/simlock/pull/1302
- fix(ios): a seed simctl no longer knows counts as deleted (#1296) by @V3RON in https://github.com/callstackincubator/simlock/pull/1303
- fix(cli): daemon stop waits until the daemon has exited by @V3RON in https://github.com/callstackincubator/simlock/pull/1305
- test: raise five shrink-only line limits in source hygiene by @V3RON in https://github.com/callstackincubator/simlock/pull/1307

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.5.0...v0.6.0

## [0.5.0](https://github.com/callstackincubator/simlock/compare/v0.4.2...v0.5.0) (2026-11-01)

### What's Changed

- chore(release): format the 0.4.2 changelog entry so Format passes by @V3RON in https://github.com/callstackincubator/simlock/pull/1163
- fix(release): collapse blank-line runs in the changelog notes by @V3RON in https://github.com/callstackincubator/simlock/pull/1165
- feat(daemon): device.rotate rotates a leased iOS simulator by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1122
- feat(cli): simlock rotate and MCP rotate_device by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1123
- feat(agent-device): the front answers orientation on an iOS simulator through device.rotate by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1124
- docs(adr): 0053 the daemon owns each lease's device input, and device.rotate uses it by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1106
- fix(http): SSE streams write an opening comment at once by @V3RON in https://github.com/callstackincubator/simlock/pull/1170
- fix(android): write the adb server's output to logs/adb-server.log by @V3RON in https://github.com/callstackincubator/simlock/pull/1171
- fix(http): /v1 JSON answers carry Cache-Control: no-store by @V3RON in https://github.com/callstackincubator/simlock/pull/1173
- docs(adr): 0058 through a gateway, simlock adb and simctl send stdin only with --stdin by @V3RON in https://github.com/callstackincubator/simlock/pull/1175
- feat(cli)!: through a gateway, simlock adb and simctl send stdin only with --stdin by @V3RON in https://github.com/callstackincubator/simlock/pull/1178
- fix(android): refuse simlock adb disconnect by @V3RON in https://github.com/callstackincubator/simlock/pull/1180
- feat(tunnel): reverse a leased Android device's port over a lease WebSocket on a worker by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1121
- feat(tunnel): the gateway relays the tunnel socket to the lease's worker by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1125
- feat(tunnel): simlock tunnel reverses a leased device's port to the caller (#1114) by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1126
- feat(tunnel): simlock tunnel forward reaches a leased device's port from the caller's machine by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1127
- docs(adr): 0054 a lease holder tunnels device ports to its own machine by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1111
- fix(android): start the emulator with -crash-report-mode never by @V3RON in https://github.com/callstackincubator/simlock/pull/1186

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.4.2...v0.5.0

## [0.4.2](https://github.com/callstackincubator/simlock/compare/v0.4.1...v0.4.2) (2026-10-31)

### What's Changed

- fix(e2e): slow-ios-smoke comment names the real reason the simulator stays Booted by @V3RON in https://github.com/callstackincubator/simlock/pull/1136
- fix(agents): pr-body-check ignores an indented line after a non-checklist line by @V3RON in https://github.com/callstackincubator/simlock/pull/1142
- fix(ios): read the version from a device-specific runtime id by @V3RON in https://github.com/callstackincubator/simlock/pull/1141
- fix(android): leave hw.device.hash2 out of the config hash by @V3RON in https://github.com/callstackincubator/simlock/pull/1147
- fix(ports): survive a client reset during uplink authenticate by @V3RON in https://github.com/callstackincubator/simlock/pull/1140
- fix(android): bound the clean-baseline snapshot load at 60 s by @V3RON in https://github.com/callstackincubator/simlock/pull/1149
- fix(cli): report an invalid config.json as USAGE, exit 2 by @V3RON in https://github.com/callstackincubator/simlock/pull/1148
- fix(daemon): daemon stop shuts down idle devices (#1056) by @V3RON in https://github.com/callstackincubator/simlock/pull/1150
- fix(config): config.get redacts secrets unless showSecrets is asked by @V3RON in https://github.com/callstackincubator/simlock/pull/1157
- fix(android): give emulator console snapshot save, snapshot list and emu kill a deadline by @V3RON in https://github.com/callstackincubator/simlock/pull/1159
- fix(e2e): warmUp releases its warm-up leases when a later one fails by @V3RON in https://github.com/callstackincubator/simlock/pull/1160
- fix(e2e): keep each daemon's log when teardown deletes its home by @V3RON in https://github.com/callstackincubator/simlock/pull/1161

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.4.1...v0.4.2

## [0.4.1](https://github.com/callstackincubator/simlock/compare/v0.4.0...v0.4.1) (2026-10-31)

### What's Changed

- ci(release): read the npm version from npm, not process.versions by @V3RON in https://github.com/callstackincubator/simlock/pull/1073
- fix(release): keep capture programs executable; follow pnpm launchers to agent-device by @V3RON in https://github.com/callstackincubator/simlock/pull/1075
- test(audit): 13 fewer tests in cli, daemon, edge and five more files, since 19a11eb by @V3RON in https://github.com/callstackincubator/simlock/pull/1039
- test(audit): 9 fewer tests in ios, leasing, dispatcher and http, since 19a11eb by @V3RON in https://github.com/callstackincubator/simlock/pull/1086
- feat(input): rotate a leased iOS simulator with 0x07 by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1081
- fix(android): start emulators with an authenticated gRPC endpoint by @joelfickson in https://github.com/callstackincubator/simlock/pull/1083
- fix(ports): the daemon listens on a named pipe on Windows by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1052
- fix(drivers,ports,core): Android on Windows by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1053
- fix(ports): read a pid's command line on Windows, so a crashed daemon's children are reaped by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1078
- fix(daemon): a start that fails at the socket claim exits by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1077
- chore(deps): bump the npm-minor-and-patch group across 1 directory with 25 updates by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/1050
- fix(ports): the daemon's children open no console window on Windows by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1076
- chore(deps): bump vitest from 4.1.10 to 5.0.5 by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/1022
- perf(android): keep the avdmanager list device answer while its inputs are unchanged by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1079
- feat(ports): read CPU, memory and swap on Windows by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1054
- fix(agent-device): find an npm-installed agent-device on Windows by @leonardoxr in https://github.com/callstackincubator/simlock/pull/1055
- feat(agent-identity): read pi's PI_SESSION_ID as pi:<id> by @tobimori in https://github.com/callstackincubator/simlock/pull/1046
- chore(deps): bump @agent-device/proxy to 0.21.35 by @V3RON in https://github.com/callstackincubator/simlock/pull/1094
- fix(e2e): keep the Android smoke lease from teaching the warm pool by @V3RON in https://github.com/callstackincubator/simlock/pull/1096
- fix(capture): a software H.264 encoder holds no frame back (#1090) by @TUNA-NOPE in https://github.com/callstackincubator/simlock/pull/1092
- fix(android): readiness waits for the package manager (#1089) by @TUNA-NOPE in https://github.com/callstackincubator/simlock/pull/1093

### New Contributors

- @leonardoxr made their first contribution in https://github.com/callstackincubator/simlock/pull/1081
- @joelfickson made their first contribution in https://github.com/callstackincubator/simlock/pull/1083
- @tobimori made their first contribution in https://github.com/callstackincubator/simlock/pull/1046
- @TUNA-NOPE made their first contribution in https://github.com/callstackincubator/simlock/pull/1092

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.4.0...v0.4.1

## [0.4.0](https://github.com/callstackincubator/simlock/compare/v0.2.0...v0.4.0) (2026-10-30)

### What's Changed

- feat(http): expose the control plane over HTTP by @V3RON in https://github.com/callstackincubator/simlock/pull/68
- feat: on-demand component installation for iOS runtimes and Android system images by @V3RON in https://github.com/callstackincubator/simlock/pull/69
- feat(ios): opt-in slim simulators (closes #87) by @V3RON in https://github.com/callstackincubator/simlock/pull/89
- fix(daemon): let the daemon exit while a detached lease is outstanding by @V3RON in https://github.com/callstackincubator/simlock/pull/90
- docs(adr): 0003 — one typed daemon contract behind every frontend by @V3RON in https://github.com/callstackincubator/simlock/pull/92
- feat(contract): declare every daemon operation once, negotiate protocol ranges by @V3RON in https://github.com/callstackincubator/simlock/pull/93
- feat(daemon): one dispatcher for every transport, roles, ownership, admin credential by @V3RON in https://github.com/callstackincubator/simlock/pull/94
- feat(client): a typed, single-connection daemon client by @V3RON in https://github.com/callstackincubator/simlock/pull/95
- feat(cli): render the contract; move token operations into the daemon by @V3RON in https://github.com/callstackincubator/simlock/pull/96
- feat(mcp): derive tool schemas from the contract, delete the session cache by @V3RON in https://github.com/callstackincubator/simlock/pull/97
- fix(contract): a lease grant returns a device projection, not the whole record by @V3RON in https://github.com/callstackincubator/simlock/pull/98
- docs: document the contract, the client, the security model, and 0.3.0's breaks by @V3RON in https://github.com/callstackincubator/simlock/pull/99
- fix(client): make abort actually cancel, and keep the mismatch escape hatch alive by @V3RON in https://github.com/callstackincubator/simlock/pull/100
- fix(daemon,http): one error table for both transports; fail a bind failure loudly by @V3RON in https://github.com/callstackincubator/simlock/pull/102
- fix(mcp,contract): scope lease_status to this session; restore the §1 boundary test by @V3RON in https://github.com/callstackincubator/simlock/pull/103
- fix(client): stop swallowing a second crash on the same lease by @V3RON in https://github.com/callstackincubator/simlock/pull/104
- fix(contract,daemon): narrow status.get, close the stop-during-start window by @V3RON in https://github.com/callstackincubator/simlock/pull/105
- fix(http,mcp,docs): one answer per operation across transports by @V3RON in https://github.com/callstackincubator/simlock/pull/106
- test(cli): restore coverage deleted under a false justification by @V3RON in https://github.com/callstackincubator/simlock/pull/107
- fix(daemon): reject instead of hanging when the socket claim loses the race by @V3RON in https://github.com/callstackincubator/simlock/pull/108
- feat(devices): Simlock-owned device roots for iOS and Android by @V3RON in https://github.com/callstackincubator/simlock/pull/111
- fix: resolve hardware verification findings B2, D1, D2, D3 by @V3RON in https://github.com/callstackincubator/simlock/pull/113
- docs(adr): 0004 TTL-first leases, 0005 gateway and worker modes by @V3RON in https://github.com/callstackincubator/simlock/pull/121
- docs: describe TTL-first leases end state, accept ADR 0004 (PR C) by @V3RON in https://github.com/callstackincubator/simlock/pull/122
- chore: ignore agent worktrees under .claude/worktrees/ by @V3RON in https://github.com/callstackincubator/simlock/pull/133
- docs: describe gateway and worker modes end state, accept ADR 0005 (#120) by @V3RON in https://github.com/callstackincubator/simlock/pull/127
- feat(cli,mcp)!: clients renew their own leases (ADR 0004, PR A) by @V3RON in https://github.com/callstackincubator/simlock/pull/124
- feat!(daemon,contract): one TTL-first lease on every transport (ADR 0004, PR B) by @V3RON in https://github.com/callstackincubator/simlock/pull/125
- feat(contract,daemon,http,cli): device.exec runs simctl/adb on the worker and streams output (ADR 0005, #116) by @V3RON in https://github.com/callstackincubator/simlock/pull/128
- feat(gateway,ports,http,cli): gateway skeleton — config.mode, uplink, worker views, worker.* (ADR 0005, #117) by @V3RON in https://github.com/callstackincubator/simlock/pull/129
- feat(gateway,core,contract,daemon): fleet queue, routing, and lease + exec forwarding (ADR 0005, #118) by @V3RON in https://github.com/callstackincubator/simlock/pull/130
- test(gateway,e2e): prove drain, WORKER_UNREACHABLE and reconnect rebuild end to end (ADR 0005, #119) by @V3RON in https://github.com/callstackincubator/simlock/pull/131
- test(e2e): prove the gateway happy path over the CLI and HTTP (ADR 0005) by @V3RON in https://github.com/callstackincubator/simlock/pull/132
- fix(lefthook): exclude docs/** from the format pre-commit job by @V3RON in https://github.com/callstackincubator/simlock/pull/135
- docs: split end-user docs from maintainer/agent docs by @V3RON in https://github.com/callstackincubator/simlock/pull/134
- docs(delivery): GitHub Issues as spec and queue — kind:state labels, issue forms, spec templates by @V3RON in https://github.com/callstackincubator/simlock/pull/136
- chore(skills): spec-session, triage-bug, and deliver skills for the delivery rule by @V3RON in https://github.com/callstackincubator/simlock/pull/137
- ci(issues): enforce the delivery label rules with one issue-state workflow by @V3RON in https://github.com/callstackincubator/simlock/pull/138
- docs(delivery),chore(skills): plain-language rule and triage fixes from the first live triage by @V3RON in https://github.com/callstackincubator/simlock/pull/140
- docs(delivery),chore(skills),ci(issues): blocked state, task demotion, request close, claim release by @V3RON in https://github.com/callstackincubator/simlock/pull/142
- fix(ios): write the download-lock separator as \0 instead of a raw NUL byte by @V3RON in https://github.com/callstackincubator/simlock/pull/143
- feat(core): create a new device identity for each lease under lease.identity fresh by @V3RON in https://github.com/callstackincubator/simlock/pull/145
- docs(delivery),chore(skills): two blind reviews before every PR — rule 14 and the review skill by @V3RON in https://github.com/callstackincubator/simlock/pull/146
- feat(cli,mcp): take the requester id from the agent session by @V3RON in https://github.com/callstackincubator/simlock/pull/165
- fix(ios): report downloaded runtimes whose disk nothing can reclaim by @V3RON in https://github.com/callstackincubator/simlock/pull/144
- feat(config,android): configure emulator launch options from the config file (#148) by @V3RON in https://github.com/callstackincubator/simlock/pull/149
- docs(adr): 0006 — events and the daemon log are two records; docs follow the implementing PR by @V3RON in https://github.com/callstackincubator/simlock/pull/175
- test(e2e): stop gateway and restart tests from sitting out 30s waits by @V3RON in https://github.com/callstackincubator/simlock/pull/176
- docs(adr): 0007 — a lease request chooses the device mode by @V3RON in https://github.com/callstackincubator/simlock/pull/182
- docs(adr): 0008 — the catalog pairs models with runtimes, and status carries host facts by @V3RON in https://github.com/callstackincubator/simlock/pull/183
- feat(core,http): store lease requests and replay them by idempotency key by @V3RON in https://github.com/callstackincubator/simlock/pull/185
- feat(bus,cli,config): keep business events on disk so the history survives a restart by @V3RON in https://github.com/callstackincubator/simlock/pull/184
- feat(daemon,cli): daemon log records every request and background failure; daemon logs --follow by @V3RON in https://github.com/callstackincubator/simlock/pull/187
- docs(adr): 0009 — gateway routing is a list of stages, and a request that cannot be served fails at once by @V3RON in https://github.com/callstackincubator/simlock/pull/196
- refactor(gateway): routing is an ordered list of stages by @V3RON in https://github.com/callstackincubator/simlock/pull/197
- feat(catalog,gateway,cli): the catalog pairs each model with its installed runtimes by @V3RON in https://github.com/callstackincubator/simlock/pull/198
- feat(contract,core,http,cli): report the device mode as mode on every surface by @V3RON in https://github.com/callstackincubator/simlock/pull/199
- test(e2e): read the nested lease grant in the slow lanes by @V3RON in https://github.com/callstackincubator/simlock/pull/200
- feat(gateway): a worker that answers NO_CAPACITY is asked once per change of its state by @V3RON in https://github.com/callstackincubator/simlock/pull/201
- feat(daemon,gateway,cli): status and the worker list report host facts by @V3RON in https://github.com/callstackincubator/simlock/pull/203
- feat(catalog,gateway,cli): the catalog lists every accepted Android name and every installed image by @V3RON in https://github.com/callstackincubator/simlock/pull/202
- feat(contract,core,ios,cli,http,gateway): a lease request chooses slim or full; ios.defaultMode sets the default by @V3RON in https://github.com/callstackincubator/simlock/pull/204
- feat(gateway): a worker is sent only requests its catalog says it can serve by @V3RON in https://github.com/callstackincubator/simlock/pull/207
- docs(adr): 0010 — components are installed, recorded and removed through one owner in the core by @V3RON in https://github.com/callstackincubator/simlock/pull/222
- feat(core,contract,daemon,gateway,cli): count each device against the RAM budget by its mode, and report the budget in status by @V3RON in https://github.com/callstackincubator/simlock/pull/223
- test(e2e): the slim lane reaches Simlock's device set, and the suite keeps one test per claim by @V3RON in https://github.com/callstackincubator/simlock/pull/205
- fix(ios,docs): stop saying iOS runtimes cannot be downloaded by @V3RON in https://github.com/callstackincubator/simlock/pull/224
- feat(core,ios,android,daemon): lease-triggered downloads go through one installer in the core by @V3RON in https://github.com/callstackincubator/simlock/pull/225
- feat(core,contract,daemon,gateway,cli): status lists the installs in progress by @V3RON in https://github.com/callstackincubator/simlock/pull/227
- feat(contract,daemon,http,cli,client): simlock component install installs a component from the CLI, the client and HTTP by @V3RON in https://github.com/callstackincubator/simlock/pull/228
- feat(core,ios,android,contract,daemon,cli,client,http): simlock component list shows every installed component, its size, and who installed it by @V3RON in https://github.com/callstackincubator/simlock/pull/229
- feat(android,contract,gateway,cli): mark custom Android models in the catalog, and document where models come from by @V3RON in https://github.com/callstackincubator/simlock/pull/230
- feat(core,drivers,daemon,cli,contract): doctor names each missing prerequisite and how to install it by @V3RON in https://github.com/callstackincubator/simlock/pull/231
- feat(contract,gateway,daemon,http,cli,client): simlock component install installs on a gateway's workers by @V3RON in https://github.com/callstackincubator/simlock/pull/232
- feat(core,contract,http,mcp): a lease request reports the downloading stage while it waits on a download by @V3RON in https://github.com/callstackincubator/simlock/pull/233
- feat(core,ios,android,contract,daemon,cli,client,http,gateway): simlock component remove removes a component Simlock installed by @V3RON in https://github.com/callstackincubator/simlock/pull/234
- feat(core,contract,drivers,gateway,cli,http,mcp): a lease request names the Android image tag by @V3RON in https://github.com/callstackincubator/simlock/pull/235
- docs(cli): a gateway routes a request that uses a model's other name by @V3RON in https://github.com/callstackincubator/simlock/pull/244
- fix(drivers): a devices.xml that cannot be checked is unreadable, not a catalog failure by @V3RON in https://github.com/callstackincubator/simlock/pull/245
- fix(core): one driver's failing catalog no longer fails catalog.get for every platform by @V3RON in https://github.com/callstackincubator/simlock/pull/246
- fix(core): wake the lease queue after every handoff grant by @V3RON in https://github.com/callstackincubator/simlock/pull/247
- feat(ios,core,docs): component remove removes an iOS runtime whose only other simulators were never used by @V3RON in https://github.com/callstackincubator/simlock/pull/249
- fix(android): cancel the shutdown wait's timer so a stopped daemon exits by @V3RON in https://github.com/callstackincubator/simlock/pull/250
- fix(android): list a devices.xml profile avdmanager also prints in customModels by @V3RON in https://github.com/callstackincubator/simlock/pull/248
- fix(ports,drivers): read an installer's progress at each carriage return by @V3RON in https://github.com/callstackincubator/simlock/pull/251
- fix(android): read devices.xml RAM from <d:ram unit>, the shape Android Studio writes by @V3RON in https://github.com/callstackincubator/simlock/pull/262
- fix(drivers): read an installer's percentage written with a decimal comma by @V3RON in https://github.com/callstackincubator/simlock/pull/265
- fix(core): a removal of a recorded version that is no longer installed says none is installed by @V3RON in https://github.com/callstackincubator/simlock/pull/267
- fix(ios): wait while simctl lists a removed runtime as deleting before verifying the removal by @V3RON in https://github.com/callstackincubator/simlock/pull/268
- docs(adr): 0010 is Accepted by @V3RON in https://github.com/callstackincubator/simlock/pull/281
- fix(core,daemon): redact gateway.token in the start log line and daemon.started by @V3RON in https://github.com/callstackincubator/simlock/pull/279
- fix(docs): move loop.md to docs/internal/ and drop HTTP-API.md's internal-doc pointer by @V3RON in https://github.com/callstackincubator/simlock/pull/278
- fix(android): refuse to ready a device another emulator answers for by @V3RON in https://github.com/callstackincubator/simlock/pull/282
- fix(android): skip a console port another instance's emulator is listening on by @V3RON in https://github.com/callstackincubator/simlock/pull/269
- test(android): the two-instance fake answers emu avd path by @V3RON in https://github.com/callstackincubator/simlock/pull/287
- fix(cli): write config.json owner-only from config set by @V3RON in https://github.com/callstackincubator/simlock/pull/266
- fix(android): reserve a console port per daemon process, not per device by @V3RON in https://github.com/callstackincubator/simlock/pull/283
- fix(http,gateway): serve GET /v1/leases/{id} on a gateway and name the worker on its leases by @V3RON in https://github.com/callstackincubator/simlock/pull/285
- fix(ios,core,daemon): state the leftover download's measured size, round progress fractions, and end a successful install at 100% by @V3RON in https://github.com/callstackincubator/simlock/pull/290
- docs(adr): 0011–0013 — the web console by @V3RON in https://github.com/callstackincubator/simlock/pull/277
- feat(contract,daemon,http,docs): a worker answers the fleet operations as a fleet of one by @V3RON in https://github.com/callstackincubator/simlock/pull/288
- feat(ui,http,cli,docs): the daemon serves a web console at / with operator sign-in by @V3RON in https://github.com/callstackincubator/simlock/pull/289
- feat(ui,docs): live data and the workers views in the console by @V3RON in https://github.com/callstackincubator/simlock/pull/291
- feat(console,cli,http): waiting requests view and simlock list --requests by @V3RON in https://github.com/callstackincubator/simlock/pull/296
- feat(ui,core,daemon,cli): attention view and stalled devices by @V3RON in https://github.com/callstackincubator/simlock/pull/295
- feat(ui,http,docs): leases view, lease details and holder labels in the console by @V3RON in https://github.com/callstackincubator/simlock/pull/293
- feat(ui,docs): the events view in the console by @V3RON in https://github.com/callstackincubator/simlock/pull/294
- feat(ui): the Apex look in the console by @V3RON in https://github.com/callstackincubator/simlock/pull/298
- feat(ui,docs,e2e): page every console table and draw only the events in view by @V3RON in https://github.com/callstackincubator/simlock/pull/300
- test: close audit gaps — cleanup --rule, per-boot address, one admission check, boundary scans, timeout tests by @V3RON in https://github.com/callstackincubator/simlock/pull/303
- refactor: delete production code only tests kept alive (audit step 2) by @V3RON in https://github.com/callstackincubator/simlock/pull/304
- refactor(gateway): retire the legacy routing policy only tests ran (audit step 3) by @V3RON in https://github.com/callstackincubator/simlock/pull/306
- test: delete tests a stronger keeper already proves (audit step 4) by @V3RON in https://github.com/callstackincubator/simlock/pull/308
- fix(core): a daemon that loses the identity race reads the winner's id, not an empty file by @V3RON in https://github.com/callstackincubator/simlock/pull/302
- chore(agents): unattended delivery — orchestrator, forked stages, merge gate, mutation testing by @V3RON in https://github.com/callstackincubator/simlock/pull/301
- chore(agents): weekly delivery stats, tests-after-red for the spec review, releases from a workflow by @V3RON in https://github.com/callstackincubator/simlock/pull/313
- feat(gateway): a request no worker can serve fails at once by @V3RON in https://github.com/callstackincubator/simlock/pull/310
- feat(bus): every event carries an id that survives a restart by @V3RON in https://github.com/callstackincubator/simlock/pull/322
- feat(gateway): retry a worker's cannot-serve refusal on another worker by @V3RON in https://github.com/callstackincubator/simlock/pull/315
- feat(bus): a relayed event keeps the worker's id and timestamp by @V3RON in https://github.com/callstackincubator/simlock/pull/323
- feat(gateway): the pick accounts for health, the worker's queue, and its RAM budget by @V3RON in https://github.com/callstackincubator/simlock/pull/321
- docs(adr): 0014 — an event has one id, minted where the fact happened by @V3RON in https://github.com/callstackincubator/simlock/pull/311
- docs(adr): 0015 — a lease request is a set of constraints, and the catalog says which class each model is by @V3RON in https://github.com/callstackincubator/simlock/pull/330
- chore(agents): severity-gated reviews, review inputs script, spec check before ready, assumptions by @V3RON in https://github.com/callstackincubator/simlock/pull/331
- chore(agents): pin model and effort for every delivery stage, reviewers as agent definitions by @V3RON in https://github.com/callstackincubator/simlock/pull/338
- chore(agents): delivery stats read GitHub through repo-scoped endpoints only by @V3RON in https://github.com/callstackincubator/simlock/pull/339
- feat(catalog): the catalog names each model's class by @V3RON in https://github.com/callstackincubator/simlock/pull/340
- feat(catalog): the catalog shows the default model per class (#333) by @V3RON in https://github.com/callstackincubator/simlock/pull/342
- docs(adr): 0016 — usage figures are derived on read from the event history by @V3RON in https://github.com/callstackincubator/simlock/pull/344
- feat(lease): a request names a class or nothing, and is served by a fitting idle device first by @V3RON in https://github.com/callstackincubator/simlock/pull/343
- feat(events): events carry the grant facts; capacity and queue depth become events by @V3RON in https://github.com/callstackincubator/simlock/pull/351
- feat(events): the event log keeps a window of time, bounded by size by @V3RON in https://github.com/callstackincubator/simlock/pull/353
- feat(lease): --os accepts a version range by @V3RON in https://github.com/callstackincubator/simlock/pull/352
- chore(agents): faster delivery runs and specs a person can follow by @V3RON in https://github.com/callstackincubator/simlock/pull/355
- feat(gateway): warm hits respect the request's mode and the runtime the worker would pick by @V3RON in https://github.com/callstackincubator/simlock/pull/325
- feat(gateway): a class or range request is served by a worker that fits by @V3RON in https://github.com/callstackincubator/simlock/pull/357
- docs(adr): 0017 — the warm pool is a module beside the lease transaction, not a step in it by @V3RON in https://github.com/callstackincubator/simlock/pull/361
- docs(adr): 0017 is accepted, not yet implemented by @V3RON in https://github.com/callstackincubator/simlock/pull/367
- docs(adr): 0018–0019 — leasing is one module, and startup ends every lease whose device is not running by @V3RON in https://github.com/callstackincubator/simlock/pull/360
- chore(agents): run delivery stages as background custom agents by @V3RON in https://github.com/callstackincubator/simlock/pull/376
- chore(agents): implementer audits its diff before reporting by @V3RON in https://github.com/callstackincubator/simlock/pull/377
- chore(agents): session titles and status lines show delivery progress by @V3RON in https://github.com/callstackincubator/simlock/pull/378
- feat(lint): imports past a module's index into core or gateway fail lint by @V3RON in https://github.com/callstackincubator/simlock/pull/374
- chore(agents): agents run only the tests their change reaches; hooks run the other checks by @V3RON in https://github.com/callstackincubator/simlock/pull/379
- chore(test): run fast e2e files four at a time by @V3RON in https://github.com/callstackincubator/simlock/pull/380
- chore(agents): a session stops itself when it passes a token or time budget by @V3RON in https://github.com/callstackincubator/simlock/pull/384
- chore(agents): implementer never runs hook checks by hand, never waits on CI, never stashes by @V3RON in https://github.com/callstackincubator/simlock/pull/385
- refactor(core): reclaim is its own coordinator and commits what the driver returns by @V3RON in https://github.com/callstackincubator/simlock/pull/375
- feat(core): the warm pool module: one budget, a keep rule that fits, and an off switch by @V3RON in https://github.com/callstackincubator/simlock/pull/386
- chore(agents): agents and skills take every command from toolchain.md, and say it in fewer words by @V3RON in https://github.com/callstackincubator/simlock/pull/390
- chore(agents): review converges: a claims review, two code-review lenses, later rounds review only the fix by @V3RON in https://github.com/callstackincubator/simlock/pull/391
- chore(agents): the spec check plans, runs a pre-mortem and gives every category a status by @V3RON in https://github.com/callstackincubator/simlock/pull/392
- refactor(leasing): leasing is its own module, entered through src/leasing/index.ts by @V3RON in https://github.com/callstackincubator/simlock/pull/383
- fix(leasing): a grant and its request's result are one write by @V3RON in https://github.com/callstackincubator/simlock/pull/397
- feat(core): a reserve of running slots, and a request waits for a device on its way by @V3RON in https://github.com/callstackincubator/simlock/pull/394
- feat(contract): status answers only health and host while the daemon is starting by @V3RON in https://github.com/callstackincubator/simlock/pull/398
- feat(core): warm targets boot or create devices ahead of demand by @V3RON in https://github.com/callstackincubator/simlock/pull/408
- feat(leasing): startup ends every lease whose device is not running by @V3RON in https://github.com/callstackincubator/simlock/pull/409
- chore(ci): the console lane runs on a PR only when it changes what the lane exercises, in Chromium only by @V3RON in https://github.com/callstackincubator/simlock/pull/413
- chore(agents): review rounds run while they converge, every stage is a new agent, and a spec fix is checked closed by @V3RON in https://github.com/callstackincubator/simlock/pull/415
- chore(agents): the gate re-runs CI once for a missing runner or a known flaky test, and the budget guard counts only active time by @V3RON in https://github.com/callstackincubator/simlock/pull/416
- feat(core): the warm pool in status, doctor, one event and the console by @V3RON in https://github.com/callstackincubator/simlock/pull/411
- docs(adr): a requester may choose its lease id (ADR 0020) by @V3RON in https://github.com/callstackincubator/simlock/pull/418
- fix(leasing): wake the queue after a failed boot whose destroy also fails by @V3RON in https://github.com/callstackincubator/simlock/pull/426
- fix(daemon): dial the gateway uplink from onSocketClaimed by @V3RON in https://github.com/callstackincubator/simlock/pull/427
- feat(leasing): let requesters choose the lease ID by @V3RON in https://github.com/callstackincubator/simlock/pull/423
- fix(gateway): a worker that was starting when first read gets its full view once its startup ends by @V3RON in https://github.com/callstackincubator/simlock/pull/421
- fix(leasing): free the waiter's running slot when a failed boot's device is claimed before the destroy by @V3RON in https://github.com/callstackincubator/simlock/pull/425
- docs(adr): a gateway dispatch is a probe, and the gateway records every fleet request's outcome (ADR 0021) by @V3RON in https://github.com/callstackincubator/simlock/pull/432
- feat(leasing): a gateway dispatch is a probe; workers record lease.declined, the gateway records every fleet outcome by @V3RON in https://github.com/callstackincubator/simlock/pull/433
- test(e2e): slow lane: a target boots a real simulator and emulator, and off shuts both down by @V3RON in https://github.com/callstackincubator/simlock/pull/419
- docs(adr): a physical device is a second device type the core knows (ADR 0022) by @V3RON in https://github.com/callstackincubator/simlock/pull/435
- docs(adr): ADR 0022 amendments from the #428 spec check by @V3RON in https://github.com/callstackincubator/simlock/pull/443
- chore(agents): comments say why or go; a Haiku comment review; incremental mutation testing by @V3RON in https://github.com/callstackincubator/simlock/pull/446
- chore(agents): implementer in phases, restricted tools, raw hand-offs, coding.md by @V3RON in https://github.com/callstackincubator/simlock/pull/447
- feat(core): core knows physical devices: the device union, its state machine, and virtual-only paths leave them alone by @V3RON in https://github.com/callstackincubator/simlock/pull/444
- chore(agents): CI failures reach fix runs; audit runs the comment review; fewer pushes; Stryker failures say why by @V3RON in https://github.com/callstackincubator/simlock/pull/452
- feat(enrollment): simlock device add / remove enroll and unenroll physical devices by @V3RON in https://github.com/callstackincubator/simlock/pull/449
- fix(core): doctor and the lease health monitor make their registry writes in the decision section by @V3RON in https://github.com/callstackincubator/simlock/pull/454
- test(daemon): wait for leasing's held startup write, not 25 ms of real time by @V3RON in https://github.com/callstackincubator/simlock/pull/453
- fix(daemon): a frame for a peer that hung up is dropped, not an unhandled rejection that kills the daemon by @V3RON in https://github.com/callstackincubator/simlock/pull/457
- fix(e2e): withDaemon waits for admin.token before handing the daemon over by @V3RON in https://github.com/callstackincubator/simlock/pull/455
- feat(leasing): lease --physical grants, queues and reclaims enrolled physical devices by @V3RON in https://github.com/callstackincubator/simlock/pull/456
- chore(agents): faster delivery: no Stryker on push, foreground helpers, report and budget guards, reviews sized to the diff by @V3RON in https://github.com/callstackincubator/simlock/pull/459
- chore(agents): comment lint, two review rounds, briefs, agent caps and delivery measurement by @V3RON in https://github.com/callstackincubator/simlock/pull/460
- feat(leasing): physical devices that go missing become absent, end their lease device-lost, and come back reclaimed by @V3RON in https://github.com/callstackincubator/simlock/pull/458
- feat(ios): iOS physical devices through devicectl by @V3RON in https://github.com/callstackincubator/simlock/pull/461
- feat(android): physical Android devices through the host's default adb server by @V3RON in https://github.com/callstackincubator/simlock/pull/462
- feat(gateway): remote agents lease and reach physical devices on workers by @V3RON in https://github.com/callstackincubator/simlock/pull/463
- docs(adr): agent-device edge module and lease-end port (ADRs 0023, 0024) by @V3RON in https://github.com/callstackincubator/simlock/pull/467
- feat(leasing): an agent id may hold more than one lease, up to lease.maxPerRequester by @V3RON in https://github.com/callstackincubator/simlock/pull/468
- docs(adr): ADR 0023 amendments from the #466 spec check by @V3RON in https://github.com/callstackincubator/simlock/pull/478
- docs(events): list lease-engine among device.deleted initiators by @V3RON in https://github.com/callstackincubator/simlock/pull/479
- docs(console): show simlock status's real output by @V3RON in https://github.com/callstackincubator/simlock/pull/480
- fix(events): list cleanup-reaper and nuke as device.deleted initiators by @V3RON in https://github.com/callstackincubator/simlock/pull/482
- docs(adr): 0025 — Simlock ships Android device profiles, and a model pairs only with images that fit it by @V3RON in https://github.com/callstackincubator/simlock/pull/486
- docs(adr): 0025 amendments from the #485 spec check by @V3RON in https://github.com/callstackincubator/simlock/pull/492
- test(e2e): commit prebuilt Appduct playground apps as fixtures by @V3RON in https://github.com/callstackincubator/simlock/pull/493
- feat(leasing): call lease-end participants before reclaiming a device by @V3RON in https://github.com/callstackincubator/simlock/pull/494
- feat(agent-device): simlock runs the agent-device daemon by @V3RON in https://github.com/callstackincubator/simlock/pull/495
- feat(doctor): simlock doctor says why agent-device is not available by @V3RON in https://github.com/callstackincubator/simlock/pull/496
- feat(agent-device): an agent opens and closes a device through simlock by @V3RON in https://github.com/callstackincubator/simlock/pull/497
- chore(reviews): calibration brief for the four weeks to 2026-10-13 by @V3RON in https://github.com/callstackincubator/simlock/pull/498
- feat(agent-device): heartbeats keep the simlock lease alive by @V3RON in https://github.com/callstackincubator/simlock/pull/499
- chore(fallow): remove four stale suppressions and fail on stale ones by @V3RON in https://github.com/callstackincubator/simlock/pull/500
- test(e2e): spend less time waiting by @V3RON in https://github.com/callstackincubator/simlock/pull/504
- test(e2e): a failed warm-pool boot is held back, checked in 2 s instead of a 60 s wait by @V3RON in https://github.com/callstackincubator/simlock/pull/503
- ci: split Quality into parallel static, unit and sharded e2e jobs by @V3RON in https://github.com/callstackincubator/simlock/pull/501
- chore(agents): one worktree per task, hook guards, decide-and-tell, stacked feature PRs by @V3RON in https://github.com/callstackincubator/simlock/pull/505
- chore(agents): the weekday routines finish in a cloud session by @V3RON in https://github.com/callstackincubator/simlock/pull/502
- test(ports): process runner waits are constructor options by @V3RON in https://github.com/callstackincubator/simlock/pull/382
- feat(agent-device): simlock ending a simlock lease ends the agent-device session first by @V3RON in https://github.com/callstackincubator/simlock/pull/506
- feat(agent-device): the front refuses requests that reach past the agent's device by @V3RON in https://github.com/callstackincubator/simlock/pull/507
- test(e2e): agent-device through a simlock worker on real devices by @V3RON in https://github.com/callstackincubator/simlock/pull/509
- feat(android): Simlock ships its own Pixel 9 Android profile, read before the SDK by @V3RON in https://github.com/callstackincubator/simlock/pull/521
- feat(android): the other 15 library profiles, and Medium Tablet as Android's tablet by @V3RON in https://github.com/callstackincubator/simlock/pull/523
- feat(android): an Android lease only uses a system image that fits its model by @V3RON in https://github.com/callstackincubator/simlock/pull/526
- feat(android): a devices.xml profile's API range, Play Store and screen size decide its images by @V3RON in https://github.com/callstackincubator/simlock/pull/530
- feat(android): doctor reports a devices.xml profile hidden by a library profile by @V3RON in https://github.com/callstackincubator/simlock/pull/535
- chore(comments): delete comments that say what, not why, since b2c5b2e by @V3RON in https://github.com/callstackincubator/simlock/pull/541
- chore(reviews): calibration brief for the four weeks to 2026-10-14 by @V3RON in https://github.com/callstackincubator/simlock/pull/540
- docs(adr): 0026 agent-device through a gateway by @V3RON in https://github.com/callstackincubator/simlock/pull/512
- feat(fleet): workers advertise their capabilities in status and worker list by @V3RON in https://github.com/callstackincubator/simlock/pull/520
- feat(fleet): a lease request may require a capability by @V3RON in https://github.com/callstackincubator/simlock/pull/524
- feat(gateway): relay one HTTP exchange to a module on a worker by @V3RON in https://github.com/callstackincubator/simlock/pull/528
- feat(agent-device): open, commands, heartbeats and close through a gateway by @V3RON in https://github.com/callstackincubator/simlock/pull/536
- feat(agent-device): devices, uploads, artifacts and diagnostics through a gateway by @V3RON in https://github.com/callstackincubator/simlock/pull/537
- feat(agent-device): an unreachable worker answers try again, and a gateway restart keeps the agent's device by @V3RON in https://github.com/callstackincubator/simlock/pull/539
- test(e2e): agent-device through a gateway on real devices by @V3RON in https://github.com/callstackincubator/simlock/pull/538
- chore(agents): specs cite their facts, and a split ends with tasks ready by @V3RON in https://github.com/callstackincubator/simlock/pull/548
- chore(agents): the hardware loop, a slow lane that reports and cleans up, and no dialogs in delivery by @V3RON in https://github.com/callstackincubator/simlock/pull/549
- chore(agents): audits probe every test, reviews stop overlapping, searches go to Haiku by @V3RON in https://github.com/callstackincubator/simlock/pull/550
- chore(agents): modules hand out capabilities, extension points share one shape, and dependency-cruiser guards every component (ADR 0027) by @V3RON in https://github.com/callstackincubator/simlock/pull/555
- fix(cli): daemon start reports the config error instead of a socket timeout by @V3RON in https://github.com/callstackincubator/simlock/pull/543
- fix(e2e): a daemon on a free port picks another when the port is taken before it binds by @V3RON in https://github.com/callstackincubator/simlock/pull/560
- chore: typechecks reuse a local tsbuildinfo cache between runs by @V3RON in https://github.com/callstackincubator/simlock/pull/572
- docs(adr): 0028 the uplink carries byte channels and small messages go first by @V3RON in https://github.com/callstackincubator/simlock/pull/554
- feat(agent-device): a download over 2 GB fails, never cut short by @V3RON in https://github.com/callstackincubator/simlock/pull/561
- feat(link): the uplink carries byte channels beside its messages, and small messages go first by @V3RON in https://github.com/callstackincubator/simlock/pull/562
- feat(gateway): relayed bodies travel on byte channels by @V3RON in https://github.com/callstackincubator/simlock/pull/570
- test(e2e): transfers through a gateway keep their promises by @V3RON in https://github.com/callstackincubator/simlock/pull/571
- docs(adr): 0027 host load is an optional module whose readings ride on status by @V3RON in https://github.com/callstackincubator/simlock/pull/529
- feat(host-load): a worker's simlock status shows its CPU, memory and disk load by @V3RON in https://github.com/callstackincubator/simlock/pull/563
- feat(host-load): Linux load is measured against a cgroup v2 limit by @V3RON in https://github.com/callstackincubator/simlock/pull/565
- feat(gateway): a gateway carries each worker's load in its view and reports its own by @V3RON in https://github.com/callstackincubator/simlock/pull/567
- feat(ui): the console shows each worker's load on its card and detail page by @V3RON in https://github.com/callstackincubator/simlock/pull/568
- docs(readme): add the global install step to Getting started by @alcpereira in https://github.com/callstackincubator/simlock/pull/167
- chore(comments): delete comments that say what, not why, since b2f9a95 by @V3RON in https://github.com/callstackincubator/simlock/pull/578
- refactor(link): the link needs no Node, so it can move to a browser or its own package by @V3RON in https://github.com/callstackincubator/simlock/pull/579
- docs(adr): record which accepted ADRs the code now implements by @V3RON in https://github.com/callstackincubator/simlock/pull/589
- fix(daemon): the daemon reports the version in package.json by @V3RON in https://github.com/callstackincubator/simlock/pull/588
- chore(docs): every module has a manual beside its code by @V3RON in https://github.com/callstackincubator/simlock/pull/581
- chore(docs): ARCHITECTURE.md becomes the map by @V3RON in https://github.com/callstackincubator/simlock/pull/582
- chore(docs): known gaps move into the manuals; COMPONENTS, KNOWN-PITFALLS, LOOP and drafts go by @V3RON in https://github.com/callstackincubator/simlock/pull/583
- chore(testing): fewer, stronger tests — new testing rules, a leasing pilot, and a weekly audit-tests routine by @V3RON in https://github.com/callstackincubator/simlock/pull/604
- chore(agent-device): require agent-device 0.21.28 and take its proxy from npm by @V3RON in https://github.com/callstackincubator/simlock/pull/603
- fix(agent-device): release the simlock lease when a command reports endedLeases by @V3RON in https://github.com/callstackincubator/simlock/pull/608
- docs(adr): 0030 optional modules share one contract and load only when turned on by @V3RON in https://github.com/callstackincubator/simlock/pull/592
- feat(doctor): one module-unavailable finding for every optional module by @V3RON in https://github.com/callstackincubator/simlock/pull/599
- feat(modules): optional modules load through one host and are turned on under capabilities by @V3RON in https://github.com/callstackincubator/simlock/pull/601
- feat(agent-device): agent-device runs as an optional module on workers by @V3RON in https://github.com/callstackincubator/simlock/pull/605
- feat(agent-device): the gateway side runs as an optional module by @V3RON in https://github.com/callstackincubator/simlock/pull/606
- feat(stream): a leased simulator's or emulator's screen, streamed to whoever is looking at it by @V3RON in https://github.com/callstackincubator/simlock/pull/576
- feat(ui): the console draws each worker's load as gauges on its detail page by @V3RON in https://github.com/callstackincubator/simlock/pull/575
- feat(ui): the load gauges colour over the console's own thresholds by @V3RON in https://github.com/callstackincubator/simlock/pull/586
- chore(comments): delete comments that say what, not why, since df35f28 by @V3RON in https://github.com/callstackincubator/simlock/pull/611
- feat(ui): console redesign — sidebar, overview, list and inspector pages, a design system by @V3RON in https://github.com/callstackincubator/simlock/pull/610
- fix(agent-device): release the simlock lease when close is streamed without --json by @V3RON in https://github.com/callstackincubator/simlock/pull/615
- fix: wait for the iOS app installer before readiness by @V3RON in https://github.com/callstackincubator/simlock/pull/614
- fix(http): preserve concurrent token mutations by @V3RON in https://github.com/callstackincubator/simlock/pull/616
- chore(agents): one spec session, explored first, tasks written from tables by @V3RON in https://github.com/callstackincubator/simlock/pull/621
- fix(http,core): write tokens.json and state.json owner-only (#258) by @V3RON in https://github.com/callstackincubator/simlock/pull/640
- fix(contract): retire helper import boundary exemptions by @V3RON in https://github.com/callstackincubator/simlock/pull/627
- fix(gateway): refuse to republish a worker-pushed request.dispatched by @V3RON in https://github.com/callstackincubator/simlock/pull/641
- fix(gateway): drop a worker's framing headers from a relay head by @V3RON in https://github.com/callstackincubator/simlock/pull/643
- test(e2e): wait for reclaim before cleanup preview by @V3RON in https://github.com/callstackincubator/simlock/pull/628
- fix(daemon): preserve replacement admin credential during restart by @V3RON in https://github.com/callstackincubator/simlock/pull/625
- test: daemon status prints a human view, pinned at unit cost (#422) by @V3RON in https://github.com/callstackincubator/simlock/pull/644
- fix(drivers/android): class a listed model by the profile its name resolves to by @V3RON in https://github.com/callstackincubator/simlock/pull/646
- fix(leasing): a boot failure whose destroy also fails quarantines the device and frees the slot by @V3RON in https://github.com/callstackincubator/simlock/pull/649
- fix(leasing): a ready grant marks its waiter in flight before the write (#402) by @V3RON in https://github.com/callstackincubator/simlock/pull/650
- fix(console): show fleet lease and device figures as unknown while a worker is starting by @V3RON in https://github.com/callstackincubator/simlock/pull/651
- fix(leasing): a handoff grant whose commit throws defers its waiter by @V3RON in https://github.com/callstackincubator/simlock/pull/658
- chore(comments): delete comments that say what, not why, since e25f8de by @V3RON in https://github.com/callstackincubator/simlock/pull/652
- fix(core): the warm pool skips devices of a platform whose driver was refused by @V3RON in https://github.com/callstackincubator/simlock/pull/661
- fix(core): the cleanup reaper finishes its run when one action fails by @V3RON in https://github.com/callstackincubator/simlock/pull/664
- fix(core): the operator reset finishes when one device has no driver by @V3RON in https://github.com/callstackincubator/simlock/pull/668
- fix(console): the workers-list lane helpers drop a re-read refused by a stopping gateway (#642) by @V3RON in https://github.com/callstackincubator/simlock/pull/667
- fix(leasing): the #armTimeout comment states what its markNew callers do by @V3RON in https://github.com/callstackincubator/simlock/pull/670
- fix(leasing): no device work for a waiter the queue has just rejected (#665) by @V3RON in https://github.com/callstackincubator/simlock/pull/669
- docs(agents): make exploration selective and evidence-bearing by @V3RON in https://github.com/callstackincubator/simlock/pull/655
- feat(agents): make review incremental and risk-routed by @V3RON in https://github.com/callstackincubator/simlock/pull/656
- chore(ci): bump actions/setup-node from 7.0.0 to 7.1.0 in the github-actions group by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/638
- fix(core): attribute the recovered interrupted reclaim's device.shutdown to the reclaim coordinator by @V3RON in https://github.com/callstackincubator/simlock/pull/679
- fix(cli): wait 20 s for a daemon a command auto-launched (#663) by @V3RON in https://github.com/callstackincubator/simlock/pull/674
- fix(cli): the auto-launch startup timeout reports DAEMON_STARTUP_FAILED, not INTERNAL (#672) by @V3RON in https://github.com/callstackincubator/simlock/pull/683
- fix(console): the overview's Activity lists the latest events, not the highest seq by @V3RON in https://github.com/callstackincubator/simlock/pull/680
- docs(adr): 0031 a physical iPhone streams through CoreDevice's media stream, behind a screen-source seam by @V3RON in https://github.com/callstackincubator/simlock/pull/622
- feat(drivers/android): stream a leased physical phone's screen behind a capture target by @V3RON in https://github.com/callstackincubator/simlock/pull/662
- test(ios): stream a leased physical iPhone's screen by @V3RON in https://github.com/callstackincubator/simlock/pull/645
- fix(gateway): a lone refusal after an aged-out window omits count (#677) by @V3RON in https://github.com/callstackincubator/simlock/pull/682
- fix(e2e/console): a failed daemon start reports the daemon's own cause (#673) by @V3RON in https://github.com/callstackincubator/simlock/pull/687
- fix(ports,core): write daemon.log, events.jsonl and instance.json owner-only (#685) by @V3RON in https://github.com/callstackincubator/simlock/pull/689
- perf(cli): load a command's modules only when that command runs by @V3RON in https://github.com/callstackincubator/simlock/pull/671
- Rank an installed Android image by the API level it records, so a preview is never the newest runtime by @V3RON in https://github.com/callstackincubator/simlock/pull/681
- chore(agents): spec sessions approve once, source facts while asking, and recheck only the fix by @V3RON in https://github.com/callstackincubator/simlock/pull/725
- chore(agents): one home for each procedure, short skill descriptions, AGENTS.md as a router by @V3RON in https://github.com/callstackincubator/simlock/pull/726
- docs(internal): DELIVERY.md says what the maintainer does and sees, and links to where each step is defined by @V3RON in https://github.com/callstackincubator/simlock/pull/728
- feat(history): history.db, usage projections, simlock stats, GET /v1/stats and console figures (#623) by @V3RON in https://github.com/callstackincubator/simlock/pull/626
- docs(adr): 0033 a sign-in proxy is a second way to sign in, and auth is one module by @V3RON in https://github.com/callstackincubator/simlock/pull/704
- refactor(auth): auth checks live in one module, src/auth by @V3RON in https://github.com/callstackincubator/simlock/pull/732
- feat(identity): identity.get, GET /v1/identity and simlock whoami by @V3RON in https://github.com/callstackincubator/simlock/pull/735
- feat(auth): sign in through a sign-in proxy's signed JWT by @V3RON in https://github.com/callstackincubator/simlock/pull/736
- feat(http): refuse cross-site changing requests from a proxy sign-in by @V3RON in https://github.com/callstackincubator/simlock/pull/737
- feat(console): sign in through the sign-in proxy and show who is signed in by @V3RON in https://github.com/callstackincubator/simlock/pull/738
- test(real-proxy): run Simlock behind oauth2-proxy and Dex in CI by @V3RON in https://github.com/callstackincubator/simlock/pull/740
- chore(agents): measured review and test strategy — mutation by tool, a self-filling ledger, fewer notes and tests by @V3RON in https://github.com/callstackincubator/simlock/pull/739
- fix(agent-device): stop renewing commands answered unreachable by @V3RON in https://github.com/callstackincubator/simlock/pull/723
- fix(cli): a daemon launched by daemon start that dies during that start reports DAEMON_STARTUP_FAILED by @V3RON in https://github.com/callstackincubator/simlock/pull/710
- docs(daemon): drop manual rows for files moved to src/auth by @V3RON in https://github.com/callstackincubator/simlock/pull/742
- fix(android): verify emulator identity before kill or snapshot load after a restart (#284) by @V3RON in https://github.com/callstackincubator/simlock/pull/722
- docs(adr): 0035 a gateway sends chosen fleet events to webhook destinations by @V3RON in https://github.com/callstackincubator/simlock/pull/718
- feat(alerts): a gateway sends chosen fleet events to generic webhook destinations by @V3RON in https://github.com/callstackincubator/simlock/pull/741
- feat(alerts): a gateway sends fleet events to Slack by @V3RON in https://github.com/callstackincubator/simlock/pull/744
- feat(alerts): simlock alerts test sends one sample to a destination by @V3RON in https://github.com/callstackincubator/simlock/pull/746
- feat(website): a product website on GitHub Pages by @V3RON in https://github.com/callstackincubator/simlock/pull/747
- fix(android): stop an orphan's running emulator before deleting its AVD by @V3RON in https://github.com/callstackincubator/simlock/pull/751
- docs(adr): 0034 one worker per user, and the folder says what a daemon is by @V3RON in https://github.com/callstackincubator/simlock/pull/702
- feat(daemon): the folder says what a daemon is, and --gateway reaches the gateway by @V3RON in https://github.com/callstackincubator/simlock/pull/745
- feat(cli): commands find the daemon by folder, with a --gateway hint on a worker refusal by @V3RON in https://github.com/callstackincubator/simlock/pull/749
- fix(android): prove running emulator root membership by @V3RON in https://github.com/callstackincubator/simlock/pull/733
- fix(core): startup removes dead writers' temporary files by @V3RON in https://github.com/callstackincubator/simlock/pull/752
- fix(agent-device): a lease the gateway's list omits is not ended (#750) by @V3RON in https://github.com/callstackincubator/simlock/pull/753
- docs(adr): 0036 daemon state is a SQLite database, and each owner keeps its own tables by @V3RON in https://github.com/callstackincubator/simlock/pull/755
- feat(state): the worker's registry lives in state.db by @V3RON in https://github.com/callstackincubator/simlock/pull/775
- feat(drivers): iOS and Android device-data tables by @V3RON in https://github.com/callstackincubator/simlock/pull/783
- feat(auth): tokens live in state.db on both daemon kinds by @V3RON in https://github.com/callstackincubator/simlock/pull/784
- feat(cli): the CLI and MCP show why an auto-started daemon did not start by @V3RON in https://github.com/callstackincubator/simlock/pull/785
- feat(gateway): the gateway's drained workers live in state.db by @V3RON in https://github.com/callstackincubator/simlock/pull/786
- docs(adr): 0038 the warm pool learns its kinds from leases, and boots for every queued request by @V3RON in https://github.com/callstackincubator/simlock/pull/772
- feat(warm-pool): the warm pool boots or creates one device per queued request by @V3RON in https://github.com/callstackincubator/simlock/pull/788
- feat(warm-pool): a worker with no targets keeps the kinds it has leased ready by @V3RON in https://github.com/callstackincubator/simlock/pull/792
- chore(agents): review replay harness, and the 2026-10-21 process review by @V3RON in https://github.com/callstackincubator/simlock/pull/794
- chore(agents): the process review's small fixes and counters by @V3RON in https://github.com/callstackincubator/simlock/pull/796
- chore(agents): stacks merge forward, the ADR PR is reviewed first, and CI failures are triaged before a fix run by @V3RON in https://github.com/callstackincubator/simlock/pull/798
- chore(agents): round 1 reports every site of a defect class, safety candidates are probed, mechanical fix-checks spawn no lens, the audit proves coverage by @V3RON in https://github.com/callstackincubator/simlock/pull/799
- chore(agents): AGENTS.md routes by role, the implementer carries its checklist, and briefs and the protocol ride in the prompt by @V3RON in https://github.com/callstackincubator/simlock/pull/800
- chore(agents): the feature is checked before its tasks, tests are invoker scenarios from one Behaviours table, and tasks hold about ten by @V3RON in https://github.com/callstackincubator/simlock/pull/801
- test(audit): 124 weak tests fixed, 33 fewer tests, since 56b5a49 by @V3RON in https://github.com/callstackincubator/simlock/pull/795
- fix(warm-pool): protect devices serving queued requests by @V3RON in https://github.com/callstackincubator/simlock/pull/804
- feat(website): the hero plays one machine, then a fleet of them by @V3RON in https://github.com/callstackincubator/simlock/pull/763
- docs(website): end-user docs live only on the website, rewritten as guides and lookup tables by @V3RON in https://github.com/callstackincubator/simlock/pull/816
- docs(adr): 0037 the console acts through the HTTP routes, on Base UI by @V3RON in https://github.com/callstackincubator/simlock/pull/762
- feat(history): events.replay pages back with before and limit by @V3RON in https://github.com/callstackincubator/simlock/pull/773
- feat(console): a new frame, and Leases in a drawer by @V3RON in https://github.com/callstackincubator/simlock/pull/780
- feat(console): Fleet is a table, and each worker has a page with tabs by @V3RON in https://github.com/callstackincubator/simlock/pull/787
- feat(console): Queue and Activity move to the shared frame, and Activity scrolls back through the history by @V3RON in https://github.com/callstackincubator/simlock/pull/789
- feat(console): Overview home and Inbox by @V3RON in https://github.com/callstackincubator/simlock/pull/793
- feat(console): release, cancel, drain, undrain and remove from the console by @V3RON in https://github.com/callstackincubator/simlock/pull/803
- feat(console): search or jump to anything with ⌘K by @V3RON in https://github.com/callstackincubator/simlock/pull/834
- test(audit): remove low-value tests across the suite, 140 fewer tests by @V3RON in https://github.com/callstackincubator/simlock/pull/849
- docs(adr): joined workers refuse their own HTTP listener by @V3RON in https://github.com/callstackincubator/simlock/pull/809
- feat(config): refuse HTTP on joined workers and migrate fixtures by @V3RON in https://github.com/callstackincubator/simlock/pull/842
- feat(agent-device): --os and --image-tag reach lease.request by @V3RON in https://github.com/callstackincubator/simlock/pull/840
- feat(warm-pool): status, doctor, console and docs show learned kinds with their origin by @V3RON in https://github.com/callstackincubator/simlock/pull/844
- fix(startup): reject daemon sockets closed before hello by @V3RON in https://github.com/callstackincubator/simlock/pull/805
- docs(adr): 0040 every HTTP route is declared once, and the OpenAPI document is built from the declarations by @V3RON in https://github.com/callstackincubator/simlock/pull/815
- feat(contract): move to Zod 4 by @V3RON in https://github.com/callstackincubator/simlock/pull/845
- feat(http): declare the System and Devices routes and build the OpenAPI document by @V3RON in https://github.com/callstackincubator/simlock/pull/850
- feat(website): publish openapi.json and render the HTTP API reference by @V3RON in https://github.com/callstackincubator/simlock/pull/855
- feat(http): declare the lease and lease-request routes by @V3RON in https://github.com/callstackincubator/simlock/pull/854
- feat(http): declare the admin routes in the OpenAPI document by @V3RON in https://github.com/callstackincubator/simlock/pull/857
- feat(http): the OpenAPI document lists the stream route by @V3RON in https://github.com/callstackincubator/simlock/pull/858
- test(agent-device): drop download-cap.test.ts by @V3RON in https://github.com/callstackincubator/simlock/pull/862
- docs(adr): 0041 the daemon can run under the user's service manager by @V3RON in https://github.com/callstackincubator/simlock/pull/826
- feat(daemon): SIGTERM is a clean stop, and a start beside a running daemon exits 0 by @V3RON in https://github.com/callstackincubator/simlock/pull/841
- feat(daemon): macOS service install, uninstall and supervised starts by @V3RON in https://github.com/callstackincubator/simlock/pull/856
- feat(daemon): daemon status shows the service state, doctor reports a broken service by @V3RON in https://github.com/callstackincubator/simlock/pull/859
- feat(ports): systemd user unit service manager on Linux by @V3RON in https://github.com/callstackincubator/simlock/pull/861
- fix(ci): shard the console lane over four jobs by @V3RON in https://github.com/callstackincubator/simlock/pull/868
- fix(ui): console e2e Activity:371 and Queue:163 by @V3RON in https://github.com/callstackincubator/simlock/pull/869
- test(console): stop the Overview's route stubs before the fleet shuts down by @V3RON in https://github.com/callstackincubator/simlock/pull/867
- ci: run console e2e only in Chromium by @V3RON in https://github.com/callstackincubator/simlock/pull/880
- test: wait for Console semantic state by @V3RON in https://github.com/callstackincubator/simlock/pull/882
- docs(adr): 0043 physical devices reach agent-device through a second daemon by @V3RON in https://github.com/callstackincubator/simlock/pull/872
- feat(agent-device): a worker runs a phone daemon beside the simulator daemon by @V3RON in https://github.com/callstackincubator/simlock/pull/876
- feat(agent-device): lease a physical phone through agent-device by @V3RON in https://github.com/callstackincubator/simlock/pull/879
- test: make E2E resource cleanup await process exit by @V3RON in https://github.com/callstackincubator/simlock/pull/884
- ci(release): plan, build on macOS, tag, publish through npm OIDC, release, deploy the site by @V3RON in https://github.com/callstackincubator/simlock/pull/833
- test: remove wall-clock waits from usage stats by @V3RON in https://github.com/callstackincubator/simlock/pull/883
- docs(adr): 0042 simlock updates itself through a frozen call and a detached updater by @V3RON in https://github.com/callstackincubator/simlock/pull/827
- feat(updater): the updater, its npm port and launcher port, and the install check by @V3RON in https://github.com/callstackincubator/simlock/pull/878
- feat(daemon): simlock update and POST /v1/update update one daemon after its leases end by @V3RON in https://github.com/callstackincubator/simlock/pull/885
- feat(daemon): every daemon knows the latest Simlock version, simlock status says when a newer one exists by @V3RON in https://github.com/callstackincubator/simlock/pull/887
- feat(gateway): update one worker from the gateway (#838) by @V3RON in https://github.com/callstackincubator/simlock/pull/888
- feat(ui): update a worker from the console (#839) by @V3RON in https://github.com/callstackincubator/simlock/pull/896
- fix(ios): stream a physical iPhone on CoreDevice 642 or later, not 642 only by @V3RON in https://github.com/callstackincubator/simlock/pull/902
- chore(agents): the test rules ride in the briefs, and the audit proves the spec instead of extending it by @V3RON in https://github.com/callstackincubator/simlock/pull/904
- fix(e2e): move the mouse off the menu so a new toast is not hovered (#900) by @V3RON in https://github.com/callstackincubator/simlock/pull/903
- test(daemon): relay timing test keeps every transfer sending until its windows close (#688) by @V3RON in https://github.com/callstackincubator/simlock/pull/901
- fix(gateway): a stale worker view no longer brings back a released lease (#898) by @V3RON in https://github.com/callstackincubator/simlock/pull/899
- fix(agent-device): an allocate with every capable worker drained answers NO_CAPACITY by @V3RON in https://github.com/callstackincubator/simlock/pull/935
- fix(e2e): the drain test answers the Fleet page without the host's load (#886) by @V3RON in https://github.com/callstackincubator/simlock/pull/938
- docs(adr): 0044 the console reads what its page shows, and events mark it stale (#905) by @V3RON in https://github.com/callstackincubator/simlock/pull/907
- feat(http): unchanged JSON answers under /v1 are 304 with an ETag by @V3RON in https://github.com/callstackincubator/simlock/pull/920
- feat(gateway): read one lease directly, name the worker's lease id (#913) by @V3RON in https://github.com/callstackincubator/simlock/pull/922
- feat(ui): the console reads per page and marks data stale from events by @V3RON in https://github.com/callstackincubator/simlock/pull/926
- feat(inbox): the daemon says what needs the operator: GET /v1/inbox by @V3RON in https://github.com/callstackincubator/simlock/pull/937
- feat(ui): the console sends ETags back and patches lease renewals in place by @V3RON in https://github.com/callstackincubator/simlock/pull/927
- feat(ui): one shared recent-events list per console tab by @V3RON in https://github.com/callstackincubator/simlock/pull/939
- test(console): an idle console on a 50-worker fleet stays under 40 requests a minute (#918) by @V3RON in https://github.com/callstackincubator/simlock/pull/940
- fix(ports): a worker redials a gateway that vanished without closing the uplink by @V3RON in https://github.com/callstackincubator/simlock/pull/942
- docs(adr): 0045 a device's screen streams to operators, not a lease's (#906) by @V3RON in https://github.com/callstackincubator/simlock/pull/908
- feat(stream): stream any running device by worker and device id by @V3RON in https://github.com/callstackincubator/simlock/pull/923
- fix(ui): console layout fixes from the 2026-10-23 review by @V3RON in https://github.com/callstackincubator/simlock/pull/924
- feat(ui): watch a device's screen from the device drawer by @V3RON in https://github.com/callstackincubator/simlock/pull/928
- feat(history): the worker's Events tab scrolls back through its history by @V3RON in https://github.com/callstackincubator/simlock/pull/943
- fix(http): an Android lease over HTTP names its adb serial as address by @V3RON in https://github.com/callstackincubator/simlock/pull/953
- feat(cli): simlock instructions prints the rules an agent must follow by @V3RON in https://github.com/callstackincubator/simlock/pull/960
- feat(cli): simlock setup installs the Simlock skill into Claude Code and Codex by @V3RON in https://github.com/callstackincubator/simlock/pull/969
- docs(adr): 0046 a standalone worker serves agent-device by default with a private profile by @V3RON in https://github.com/callstackincubator/simlock/pull/954
- feat(modules): a standalone worker writes a private agent-device profile for local agents by @V3RON in https://github.com/callstackincubator/simlock/pull/963
- feat(core): a standalone worker serves agent-device on localhost by default by @V3RON in https://github.com/callstackincubator/simlock/pull/967
- fix(e2e): keyboard console tests wait for the sign-in form before tabbing by @V3RON in https://github.com/callstackincubator/simlock/pull/936
- docs(adr): 0047 device.exec fills in the lease's device, and refuses another (#951) by @V3RON in https://github.com/callstackincubator/simlock/pull/955
- feat(drivers): device.exec fills in the lease's device and refuses another by @V3RON in https://github.com/callstackincubator/simlock/pull/972
- feat(mcp): run_on_device runs a command on the session's lease by @V3RON in https://github.com/callstackincubator/simlock/pull/974
- feat(leasing): lease.maxPerRequester per platform by @V3RON in https://github.com/callstackincubator/simlock/pull/975
- fix(android): quote a 4 s boot for a device with a matching clean baseline by @V3RON in https://github.com/callstackincubator/simlock/pull/978
- fix(capacity): a shut-down device holds no RAM budget by @V3RON in https://github.com/callstackincubator/simlock/pull/979
- docs(agent-device): parallel agents need their own session by @V3RON in https://github.com/callstackincubator/simlock/pull/980
- fix(e2e): a daemon start that exits 0 but never listened fails with its log tail by @V3RON in https://github.com/callstackincubator/simlock/pull/982
- fix(agent-device): sharding names a leased device by agent-device's device list name by @V3RON in https://github.com/callstackincubator/simlock/pull/986
- fix(daemon): log the Android driver's diagnostics by @V3RON in https://github.com/callstackincubator/simlock/pull/987
- test(agent-device): an over-limit download never delivers more than 2 GiB by @V3RON in https://github.com/callstackincubator/simlock/pull/988
- docs(gateway): a starting worker's leases are hidden from their owner by @V3RON in https://github.com/callstackincubator/simlock/pull/989
- fix(daemon): daemon start fails when the HTTP listener cannot bind by @V3RON in https://github.com/callstackincubator/simlock/pull/990
- fix(gateway): an expired lease on a disconnected worker no longer blocks its requester by @V3RON in https://github.com/callstackincubator/simlock/pull/992
- fix(daemon): a stop waits for the cleanup run in flight (#985) by @V3RON in https://github.com/callstackincubator/simlock/pull/999
- docs(website): --lease waits for a starting worker (#991) by @V3RON in https://github.com/callstackincubator/simlock/pull/1002
- chore(agents): process review 2026-10-25: turbo, bug:new triage, feature auto-close, orchestrator scripts, tool-guard waiting rules by @V3RON in https://github.com/callstackincubator/simlock/pull/993
- chore(checks): the test lint and nine repo tests hold the rules agents did not read, and fix the drift they found by @V3RON in https://github.com/callstackincubator/simlock/pull/994
- chore(checks): guards and PR checks make the delivery rules mechanical by @V3RON in https://github.com/callstackincubator/simlock/pull/995
- chore(checks): the spec lint runs before the checker, and a public-surface change needs its page by @V3RON in https://github.com/callstackincubator/simlock/pull/996
- build(deps): Fallow 3.35 with an honest CI gate by @V3RON in https://github.com/callstackincubator/simlock/pull/997
- fix(daemon): a stop mid-startup refuses parked requests (#1001) by @V3RON in https://github.com/callstackincubator/simlock/pull/1003
- fix(daemon): a stop waits for health ticks and recoveries in flight by @V3RON in https://github.com/callstackincubator/simlock/pull/1004
- fix(e2e): the keyboard-scroll test notes the row in view after the end row moves it by @V3RON in https://github.com/callstackincubator/simlock/pull/1007
- fix(e2e): the Events tab test reads every /v1/events body before the page closes by @V3RON in https://github.com/callstackincubator/simlock/pull/1008
- chore(comments): delete comments that say what, not why, since 4429038 by @V3RON in https://github.com/callstackincubator/simlock/pull/1011
- docs(adr): 0048 an iOS worker may keep its simulators in Xcode's device set by @V3RON in https://github.com/callstackincubator/simlock/pull/964
- feat(drivers): iOS simulators can live in Xcode's device set (drivers.ios.deviceSet) by @V3RON in https://github.com/callstackincubator/simlock/pull/976
- chore(ci): keep the release token out of the push URL; website install without scripts by @V3RON in https://github.com/callstackincubator/simlock/pull/889
- chore(deps): update ws, hono and the MCP SDK past their advisories; Dependabot for npm by @V3RON in https://github.com/callstackincubator/simlock/pull/890
- fix(daemon): exec children get a minimal environment; docs say what an agent token can do by @V3RON in https://github.com/callstackincubator/simlock/pull/891
- fix(daemon): the data directory is created owner-only by @V3RON in https://github.com/callstackincubator/simlock/pull/892
- fix(daemon): status.get shows an agent only its own leases and queue entries by @V3RON in https://github.com/callstackincubator/simlock/pull/893
- fix(contract): an exact osVersion is bounded like a component version by @V3RON in https://github.com/callstackincubator/simlock/pull/895
- feat(gateway): a join token is pinned to the first worker that uses it by @V3RON in https://github.com/callstackincubator/simlock/pull/894
- chore(comments): delete comments that say what, not why, in src/contract by @V3RON in https://github.com/callstackincubator/simlock/pull/1032
- chore(comments): delete comments that say what, not why, since 1f42ae4 by @V3RON in https://github.com/callstackincubator/simlock/pull/1033
- docs(adr): 0049, a lease holder watches and drives its device's screen (#1013) by @V3RON in https://github.com/callstackincubator/simlock/pull/1014
- feat(stream): a lease holder watches its own lease's screen by @V3RON in https://github.com/callstackincubator/simlock/pull/1025
- feat(gateway): a gateway module can hold a two-way byte channel to a worker module by @V3RON in https://github.com/callstackincubator/simlock/pull/1026
- feat(input): a lease's input socket by @V3RON in https://github.com/callstackincubator/simlock/pull/1034
- feat(input): Android input through scrcpy's control channel by @V3RON in https://github.com/callstackincubator/simlock/pull/1036
- feat(input): iOS simulator input through the HID injector by @V3RON in https://github.com/callstackincubator/simlock/pull/1037
- fix(gateway): drop agent-device instance pins when relaying by @V3RON in https://github.com/callstackincubator/simlock/pull/1045
- feat(warm-pool): configured targets come first, and warmPool.learn turns learning off by @V3RON in https://github.com/callstackincubator/simlock/pull/1043
- feat(warm-pool): simlock warm forget forgets a learned kind by @alcpereira in https://github.com/callstackincubator/simlock/pull/1040
- chore(comments): delete comments that say what, not why, since 65df1b6 by @V3RON in https://github.com/callstackincubator/simlock/pull/1038
- chore(deps): bump @readme/openapi-parser from 9.1.0 to 10.0.0 by @dependabot[bot] in https://github.com/callstackincubator/simlock/pull/1023
- feat(cli): simlock --version prints the installed version by @V3RON in https://github.com/callstackincubator/simlock/pull/1059
- feat(cli): simlock setup runs the doctor checks and reports the machine by @V3RON in https://github.com/callstackincubator/simlock/pull/1062
- docs(website): one install recipe, MCP by scope, for-agents box by @V3RON in https://github.com/callstackincubator/simlock/pull/1065
- ci(release): build the package on the xcode-27 image by @V3RON in https://github.com/callstackincubator/simlock/pull/1072

### New Contributors

- @alcpereira made their first contribution in https://github.com/callstackincubator/simlock/pull/167

**Full Changelog**: https://github.com/callstackincubator/simlock/compare/v0.2.0...v0.4.0

## [0.3.0](https://github.com/callstackincubator/simlock/compare/v0.2.0...v0.3.0) (2026-09-03)

ADR 0003 (`docs/adr/0003-one-typed-daemon-contract-behind-every-frontend.md`):
every daemon operation is now declared once, as a typed contract
(`src/contract/`), served by one shared dispatcher to all four frontends —
the CLI, the stdio MCP server, the HTTP gateway, and a new programmatic
client (`simlock/client`, `simlock/admin`, see `docs/CLIENT.md`). This is a
breaking release for every frontend's wire vocabulary; see below.

### ⚠ BREAKING CHANGES

- **CLI:** `--json` output and stderr event lines (`lease`, `daemon`, and
  progress/push lines) are now the contract's own values, serialized as-is.
  The old snake_case renderings (`expires_at_ms`, `estimated_boot_ms`,
  `eta_seconds`, …) are gone. Exit codes are unchanged; human-readable
  `status`/`catalog` formatting is unchanged.
- **MCP:** tool names are unchanged, but every tool's input/output schema is
  now derived from the contract instead of hand-declared. Two field changes
  need every caller updated:
  - `lease_simulator`'s `timeout_seconds` is now `timeoutMs`. The input
    schema is `.strict()`, so a caller still sending the old key gets a
    hard `BAD_REQUEST`, not a silent failure. The real hazard is a caller
    that renames the field but not its value: `{"timeoutMs": 30}` meaning
    "30 seconds" is valid input, and times out ~1000× _sooner_ than
    intended (`QUEUE_TIMEOUT`, exit 10) rather than later — update the
    field name **and** multiply the value by 1000.
  - The top-level `slim: boolean` on a grant is gone; it is now
    `device.featureProfile` (`"full" | "reduced" | undefined`). A caller
    still checking `result.slim === true` silently never sees a
    feature-loss signal again.

  See `docs/CLI.md#simlock-mcp` for the full callout.

- **Socket protocol:** moves to protocol 3 with no compatibility shim. A
  version-mismatched client fails `hello` with
  `PROTOCOL_VERSION_UNSUPPORTED` and never restarts the daemon — run
  `simlock daemon stop` once it's idle. `daemon.stop` is a frozen exception,
  accepted at any protocol version the daemon has ever spoken (still
  admin-role gated).
- **`lease.request`'s wire shape** drops the legacy `device`/`os` field
  aliases and the nested `request` wrapper the pre-0.3.0 daemon accepted;
  an old client sending them now gets `BAD_REQUEST` instead of those keys
  silently vanishing.
- **HTTP:** `GET /v1/leases/:id` and `GET /v1/leases/:id/events` now return
  `404 UNKNOWN_LEASE` instead of `403 FORBIDDEN` for another requester's
  still-live lease — there is no dispatcher operation for a single-lease
  read to defer to, so both fall back to `lease.list`'s own filter, which
  does not distinguish "unknown" from "not yours" either. `POST
  /v1/leases/:id/renew` and `DELETE /v1/leases/:id` dispatch
  `lease.renew`/`lease.release` directly instead and keep answering `403
  FORBIDDEN` for the same case, matching the socket transport exactly — see
  `docs/HTTP-API.md#get-v1leasesid`.
- **`token create|list|revoke`** are now daemon operations (admin role) —
  the daemon is the sole owner of `tokens.json`. `config set` and
  `daemon logs` remain file operations.

### Bug Fixes

- **http:** `allowDownload` is now clamped through `config.downloads.policy`
  the same way the socket protocol always was — HTTP previously passed a
  client-supplied `allowDownload` through unclamped, so a `"never"` policy
  could be bypassed over HTTP even though the socket already blocked it.
- **http:** a request arriving before the daemon's startup convergence
  finishes now waits on the shared dispatcher's readiness gate instead of
  being refused — the HTTP gateway's listener starts at socket-claim time
  rather than only after convergence completes.
- **cli:** filter lease-lost pushes by this connection's own lease id, so a
  second CLI invocation sharing a principal (e.g. a detached lease from an
  earlier `--detach`) doesn't misreport a push for a lease this process
  never held.
- **contract:** restrict `lease.cancel` to the calling principal (only
  admin may cancel on another principal's behalf).
- **daemon:** require the admin role for `daemon.stop`.
- **http:** `GET /v1/lease-requests/{id}` and friends now answer `404
  UNKNOWN_LEASE_REQUEST`, not `404 UNKNOWN_REQUEST` — the latter collided
  with the contract's own `UNKNOWN_REQUEST` (a 400 protocol error for an
  unrecognized operation name), so a client branching on `error.code` alone
  could not tell "no such request id" from "no such operation".

### Features

- **contract:** declare every daemon operation once — name, role, input/
  output zod schema, optional `authorize` hook — with public TypeScript
  types inferred from the schemas (`src/contract/`).
- **daemon:** move request handling into one transport-independent
  dispatcher (`src/daemon/dispatcher.ts`) serving both the unix socket and,
  in-process, the HTTP gateway.
- **daemon:** negotiate protocol versions as `{min, max}` ranges instead of
  an exact match.
- **daemon:** resolve `hello`'s admin credential — an operator token or the
  daemon's per-start `admin.token` secret — before any other request on the
  connection runs; wire the admin handshake and route lease-scoped pushes to
  every live connection sharing a lease's owner, not just the holder.
- **core:** persist a lease's `ownerId`, distinct from `requesterId` (ADR
  0003 §4) — the session principal a lease was granted to, vs. the
  per-request attribution a connection may vary. `lease.released`/
  `lease.expired` now carry `ownerId` in their event payloads.
- **client:** add the typed daemon client core (`simlock-client`) and
  publish it as the `simlock/client` and `simlock/admin` package entry
  points — one connection, no reconnect, no retry, with `AbortSignal`-driven
  cancellation on `requestLease` (see `docs/CLIENT.md`).
- **cli, mcp:** move onto the typed client, deleting the hand-built request
  payloads and raw response parsers both frontends carried before.
- **http:** move HTTP onto the shared dispatcher, deleting its own copies
  of status assembly, decoration, error mapping, and ownership checks.

### Documentation

- record ADR 0003 (`docs/adr/0003-one-typed-daemon-contract-behind-every-frontend.md`).
- add `docs/CLIENT.md` for the new programmatic client; document the
  contract/dispatcher architecture and the cooperative-identity security
  model in `docs/ARCHITECTURE.md`; document the breaking changes above in
  `docs/CLI.md` and `docs/HTTP-API.md`; record true-cancellation-during-
  provisioning and the HTTP tracker/notice-buffer stateful leftovers in
  `docs/known-pitfalls.md`.

## [0.2.0] and earlier

Not tracked in this file — see `git log` for history before this changelog
was introduced.
