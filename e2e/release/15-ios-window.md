# iOS in a window, and switching the device set

Needs: iOS, Xcode with DeviceHub, a GUI login (not ssh). Docs: `concepts/ios-device-sets.mdx`, `reference/configuration.mdx`.
Fast tests (do not widen): `src/drivers/ios/index.test.ts`.

## Setup

1. No iOS lease is held. Note `$SL status --json` seeds and `pgrep -x DeviceHub`.

## Steps

1. `config set ios.simulator.headless false` with `drivers.ios.deviceSet` at `simlock`, restart. `$SL doctor`; `$SL status --json`; lease Android and release.
2. `config set drivers.ios.deviceSet default`, restart. Note the frontmost app (`osascript -e 'tell application "System Events" to get name of first process whose frontmost is true'`).
3. Lease iOS. Within 30 s: `pgrep -x DeviceHub`, the frontmost app, and `defaults export com.apple.dt.Devices - | plutil -extract lastSelectedDeviceIdentifier raw -`; `screencapture -x $WORK/w.png`. Release.
4. Set `headless true`, keep `default`, restart; lease iOS and release.
5. Set `deviceSet simlock` back, restart; `$SL doctor`; lease iOS. If iOS is refused, follow the refusal's advice exactly and lease again.

## Must see

- Step 1: iOS off; `doctor` names the conflict between `headless: false` and the device set; `driver.root-rejected` carries it; Android still granted.
- Step 2: Starts.
- Step 3: DeviceHub runs, selects the leased UDID, and shows it; the frontmost app is unchanged.
- Step 4: Granted, headless.
- Step 5: iOS works on `simlock` again, at once or after the advice; the advice names the right direction and leaves no record that `$SL` cannot clear.

## Failure

- Focus stolen, a switch that strands iOS, or advice that makes things worse.

Quit DeviceHub. Restore both keys and restart; `$SL status` shows iOS available.
