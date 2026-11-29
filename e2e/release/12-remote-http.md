# Remote agent over HTTP

Needs: the gateway from 11, iOS, Android. Docs: `using-devices/http-api.mdx`, `using-devices/copy-files.mdx`, `using-devices/run-commands.mdx`, `using-devices/tunnels.mdx`, `gateway/access.mdx`.
Fast tests (do not widen): `e2e/http-api.test.ts`.

## Setup

1. Make an agent token on the gateway. `$GW_URL` is `http://<LAN IP>:4720`.

## Steps

1. `$SL list --url $GW_URL --token <t>`; again with `--allow-insecure-http`; again with `SIMLOCK_ALLOW_INSECURE_HTTP=1`; again at `http://127.0.0.1:4720` with no flag.
2. Lease iOS over HTTP as the agent, as `http-api.mdx` shows; keep it held.
3. Lease files: PUT a 50 MB random file; GET `Range: bytes=0-99`; full GET and sha256; list; PUT `.hidden`; DELETE; GET.
4. `$SL files` push a small file and pull it back.
5. Exec with stdin from a lease file, and exec with over 8 MiB of inline stdin.
6. `python3 -m http.server 18080` on loopback; `$SL tunnel forward 18080:18081 --lease <L> --url $GW_URL --token <t>`; `curl 127.0.0.1:18081`; SIGTERM the tunnel.
7. Upload a file, release the lease, GET the file.
8. Lease Android as the agent; `$SL tunnel emulator adb:15555 ...`; `adb devices`; `adb -s 127.0.0.1:15555 shell getprop ro.build.version.sdk`; SIGTERM. An iOS lease with `tunnel emulator` too.

## Must see

- Step 1: The first is refused and names `--allow-insecure-http`; the other three work.
- Step 3: 201 with the size; 206 and 100 matching bytes; the same sha256; `.hidden` is 400; DELETE 204; then 404.
- Step 4: The same contents.
- Step 5: The command reads the file; the inline one is `BAD_REQUEST`.
- Step 6: The server's page; the tunnel exits 0.
- Step 7: 404 or `UNKNOWN_LEASE`: the folder is gone.
- Step 8: The emulator is listed and answers; after SIGTERM adb drops it; iOS gets `TUNNEL_UNSUPPORTED`.

## Failure

- Any answer unlike its page, a file that outlives its lease, or a tunnel left open.

Release everything.
