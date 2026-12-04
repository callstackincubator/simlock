# Passthrough on a held iOS lease

Needs: iOS. Docs: `using-devices/run-commands.mdx`, `reference/cli.mdx` ("simlock simctl", "simlock adb"), `reference/errors.mdx`.
Fast tests (do not widen): `src/cli/reference.test.ts`.

## Setup

1. Hold an iOS lease in the background; note its UDID.

## Steps

1. `$SL simctl io <udid> recordVideo $WORK/v.mov` in the background; after 5 s, SIGINT it.
   `mdls -name kMDItemDurationSeconds $WORK/v.mov`; `pgrep -fl recordVideo`.
2. `$SL simctl spawn <udid> log stream` in the background; after 3 s, SIGTERM the simlock process;
   3 s later `pgrep -fl 'log stream'`.
3. `$SL simctl shutdown all`, `$SL simctl shutdown booted`, `$SL adb kill-server`: note each code and exit.
4. Save the Mac clipboard (`pbpaste > $WORK/clip.bak`). `echo MAC-$RANDOM | pbcopy`; after 5 s
   `$SL simctl pbpaste <udid>`. From the repo root, `$SL simctl install <udid> e2e/fixtures/touch-probe/ios/TouchProbe.app`;
   `$SL simctl launch --terminate-running-process <udid> dev.simlock.touch-probe --copy SIM-$RANDOM`
   (DeviceHub forwards an app's copy, never `pbcopy`); after 5 s Mac `pbpaste`.
   Restore the Mac clipboard.

## Must see

- Step 1: A movie longer than 0 s; no `recordVideo` process left.
- Step 2: No `log stream` or `simctl spawn` child left.
- Step 3: Each refused with the code and exit that `cli.mdx` and `errors.mdx` give for it.
- Step 4: Neither value crosses: the simulator does not see the Mac's, the Mac does not see the simulator's.

## Failure

- A child process left after its simlock process ends, a refusal unlike the docs, or a clipboard that crosses.

Release the lease.
