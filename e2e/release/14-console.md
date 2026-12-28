# Console

Needs: iOS, a browser tool (agent-browser). Docs: `reference/console.mdx`, `using-devices/watch-the-screen.mdx`.
Fast tests (do not widen): `ui/src/screens/leases/leases.test.tsx`.

## Setup

1. `$SL config set capabilities.stream.enabled true`, restart. `$SL token create --role operator --label rc-console`. Open `http://127.0.0.1:4721/` and sign in.
2. Save a baseline with a note: lease iOS, `$SL baseline save rc-console --lease <id> --note "signed in as demo"`.

## Steps

1. Open the Baselines page at 1440 and 390 px wide; screenshot both. Search for a word of the note.
2. `$SL lease --platform ios --baseline rc-console --detach --ttl 2m`. Open the lease's drawer and the device's page; screenshot.
3. Open the device on the Screens page and start watching it; go to its own page and back.
4. Let the lease expire (do not renew); watch the screen for 30 s.
5. Read the browser console on every page.

## Must see

- Step 1: `rc-console` with the version, mode, platform, model, OS, size (GiB here, GB in the CLI) and note that `$SL baseline list` gives, and no sideways scroll.
  The search keeps the row.
- Step 2: The drawer and the device page name the baseline and its version.
- Step 3: Frames arrive.
- Step 4: The stream ends within 30 s and says the lease ended; the worker stays running.
- Step 5: No JavaScript error. A 401 before the sign-in and a 404 for a lease that has ended are answers the console handles.

## Failure

- A field the CLI shows and the console does not, a stream that outlives its lease, or a console error.

Remove `rc-console`, revoke the token, turn the stream off and restart.
