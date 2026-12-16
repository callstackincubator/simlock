# Folders in a lease's folder, and files into and out of an app

Needs: iOS, Android. Docs: `using-devices/copy-files.mdx`, `reference/cli.mdx` ("simlock files").
Feature: #1636.

## Setup

1. From the repo root, copy `e2e/fixtures/touch-probe/ios/TouchProbe.app` and
   `e2e/fixtures/appduct/android/AppductPlayground.apk` to `$WORK`. Make `$WORK/fx/` with `a.txt` (random text),
   `sub/b.bin` (1 MB random) and an empty `empty/`.

## Steps

1. Lease iOS, `--detach`. `$SL files put $WORK/TouchProbe.app`; `$SL files list`; `$SL simctl install <udid> TouchProbe.app`;
   `$SL simctl launch <udid> dev.simlock.touch-probe`.
2. `$SL simctl terminate <udid> dev.simlock.touch-probe`. `$SL files put $WORK/fx`; `$SL files push fx --app dev.simlock.touch-probe --to Documents/fx`;
   `$SL files pull Documents/fx --app dev.simlock.touch-probe --name fx-back`; `$SL files get fx-back -o $WORK/back`;
   `diff -r $WORK/fx $WORK/back`; `$SL files get fx-back -o $WORK/back` again.
3. `$SL files push fx --app dev.simlock.touch-probe --to ../escape`; `$SL files pull Documents/nope --app dev.simlock.touch-probe`. Release.
4. Lease Android, `--detach`. `$SL files put $WORK/AppductPlayground.apk`; `$SL adb install AppductPlayground.apk`;
   find its package (`$SL adb shell pm list packages -3`). Repeat step 2's push, pull, get and `diff -r` with that package and `--to files/fx`.
5. Release. `$SL files list` on the released lease id.

## Must see

- Step 1: `"kind":"folder"`; installed and launched.
- Step 2: Each reply as the page shows; `diff -r` prints nothing (the empty folder included); the second `get` exits 2 with `back exists`.
- Step 3: The `..` push refused; the missing path `UNKNOWN_FILE`.
- Step 4: The same contents come back from the Android app.
- Step 5: The folder is gone with the lease (`UNKNOWN_LEASE` or empty).

## Failure

- A folder put that loses an entry, a push or pull unlike the page, or a file that outlives its lease.

Release everything; remove `$WORK/back`.
