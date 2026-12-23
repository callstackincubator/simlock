# Gateway and one worker

Needs: gateway home, iOS. Docs: `gateway/setup.mdx`, `gateway/add-a-worker.mdx`, `gateway/access.mdx`, `reference/errors.mdx`.
Fast tests (do not widen): `e2e/gateway-smoke.test.ts`, `e2e/gateway-fleet.test.ts`.

## Setup

1. Gateway home `$GATEWAY`, `mode` gateway, `http.port 4720`, `http.host` this Mac's LAN IP (`ipconfig getifaddr en0`). Start it.
2. Make a worker token as the guide says. Set the worker's `tags: ["rc-tag"]`. First `$SL setup --as worker --join <url> --join-token-file <a file with a wrong token>`, then in a terminal `$SL setup`, use 2, with the right token.
3. Leave a baseline on the worker: lease iOS, `baseline save rc-gw --lease <id>`.

## Steps

1. Right after the join: `$SL --gateway worker list`, `$SL --gateway baseline list`, then `$SL --gateway lease --platform ios --baseline rc-gw --detach`.
2. `$SL --gateway lease --platform ios --detach`, then at once `$SL --gateway list --leases`.
3. `--requires rc-tag`, then `--requires nope`. Release all.
4. Worker iOS capacity 1, restart; hold one gateway lease. Three gateway leases with `--agent-id rc-x`, each SIGTERMed once after 0.1, 0.5, 1.0 s; 3 s later `--gateway list --requests` and the worker's `list --requests`. Release the holder; wait 20 s.
5. `$SL --gateway lease --platform ios --mode slim --except store --detach`; `$SL --gateway simctl --lease <id> shutdown all`. Release.
6. Two leases with `--run rc1`, then `$SL --gateway release --run rc1`; `--gateway list`.

## Must see

- Setup: The wrong token exits 1 with `refused` and leaves no `gateway` in `config.json`; the wizard says `connected`.
- Step 1: The worker connected with its memory step and agent-device; the baseline listed; the lease granted from it at once, not `UNKNOWN_BASELINE`.
- Step 2: The new lease is listed.
- Step 3: Granted on the worker; `CAPABILITY_MISSING` at once.
- Step 4: Each exits on one signal; nothing of `rc-x` waits on either side; no ghost grant.
- Step 5: The worker shows the except list; `USAGE`, exit 2.
- Step 6: Both freed; the list is empty.

## Failure

- A refusal for something the worker has, a request left on one side, or a grant nobody holds.

Restore capacity, remove `rc-gw`. Leave the gateway and the joined worker running.
