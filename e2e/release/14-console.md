# Console

Needs: iOS, a browser tool (agent-browser). Docs: `reference/console.mdx`, `using-devices/watch-the-screen.mdx`.
Fast tests (do not widen): `ui/src/screens/leases/leases.test.tsx`.

## Setup

1. `$SL token create --role operator --label rc-console`. Open `http://127.0.0.1:4721/` and sign in.
2. Save a baseline: lease iOS, `$SL baseline save rc-console --lease <id>`.

## Steps

1. Open the Baselines page; screenshot.
2. `$SL lease --platform ios --baseline rc-console --detach --ttl 2m`. Open the lease's drawer and the device's page; screenshot.
3. Open the Screen tab; tap an app icon.
4. Let the lease expire (do not renew); watch the Screen tab for 30 s; tap again.
5. Read the browser console on every page.

## Must see

- Step 1: `rc-console` with the version, platform, model, OS, size and note that `$SL baseline list` gives.
- Step 2: The drawer and the device page name the baseline and its version.
- Step 3: Frames arrive and the app opens.
- Step 4: The stream ends within 30 s and says the lease ended; the tap does nothing; the worker stays running.
- Step 5: No errors.

## Failure

- A field the CLI shows and the console does not, a stream that outlives its lease, or a console error.

Remove `rc-console`, revoke the token.
