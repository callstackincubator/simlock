# Gateway: drain stops settles, lease ends caught up, installs on request, last release's worker

Needs: gateway home, iOS, Android. Docs: `gateway/maintain-workers.mdx`, `reference/configuration.mdx` ("gateway.downloads"),
`using-devices/lease-a-specific-device.mdx`, `concepts/workers-and-gateways.mdx`, `reference/console.mdx`.
Features: #2383 (drain), #2186 (catch-up), #2262 (installs through a gateway), #2433 (one release back; window closed in 0.12).

## Setup

1. Gateway home `$GATEWAY` as in `11-gateway.md` setup 1 and 2 (LAN IP, `http.port 4720`, a worker token, the worker
   joined). `config set warmPool.enabled false` on the worker, restart it. `$SL --gateway worker list`: note the id.

## Steps

1. `$SL --gateway worker drain <id>`. On the worker, lease and release an Android model with no seed yet. Watch
   `$SL events --since 10m` on the worker for 4 min; restart the worker, watch 2 more min. `$SL seed android "<that model>"`.
2. Lease and release another unseeded Android model on the worker. `$SL --gateway worker undrain <id>`; watch 6 min.
3. `$SL --gateway lease --platform ios --detach --ttl 20m`. Stop the gateway; on the worker release that lease by its
   worker id. Start the gateway; after 30 s `$SL --gateway list --leases`, `$SL --gateway stats`, `$SL --gateway worker list`.
4. `$SL --gateway lease --platform ios --detach --ttl 2m`. Stop the worker; wait 3 min; start it; after 60 s the step 3 commands.
5. Pick an Android API level from 30 to 35 no worker has (`$SL --gateway catalog`). `$SL --gateway lease --platform android --os <level> --allow-download --no-wait`.
   Then `config set gateway.downloads.policy allowlist` and `gateway.downloads.allow.android "<level>"` on the gateway, restart it,
   and lease the level next to it the same way. Free disk at least 30 GiB: lease `<level>` with `--allow-download` (no `--no-wait`),
   follow it, `$SL --gateway events --since 30m`; release; `$SL component remove android <level> --yes` on the worker.
6. Stop the worker. With `$OLD` from `01-upgrade.md` (reinstall it if gone), start the worker on the same home; `$SL --gateway worker list`;
   the worker's line in the console. Stop it; start it again with `$SL`.

## Must see

- Step 1: No `seed.settle-started` with `trigger: background` while drained, also after the restart; the operator `seed` works.
- Step 2: A background settle starts after the undrain.
- Step 3, 4: Leases held falls to 0 and matches `worker list`; the history row has the real end and reason.
- Step 5: `RUNTIME_MISSING` with a reason and the exact version, twice; the allowed lease waits in stage `installing`, then is granted; the events name the requester that caused the install.
- Step 6: `incompatible`, with both protocol ranges, as the console page says; the worker comes back connected under `$SL`.

## Failure

- A background settle on a drained worker, a lease the gateway counts after its worker ended it, or an install the policy did not allow.

Unset the gateway's download keys and the worker's `warmPool.enabled`. Stop the gateway; stop the worker, remove its `gateway` keys, start it.
