# Ports

Does: one interface per external API, each with a Node adapter and a fake.

## Rules

- Application code never imports `fs` or `child_process`, or calls `Date.now()` or
  `setTimeout`: it takes a port. `no-fs-or-process` in `.dependency-cruiser.mjs` fails such an
  import in every file under `src/` outside `ports/`, `test-support/` and the tests;
  `src/lint-rules.test.ts` holds the clock half.
- The real adapters are built once, in the composition root (`src/daemon/main.ts` and its parts, or the
  CLI and MCP environment builders), and injected.
- A port is as small as its callers need. What the bytes mean is the caller's business
  (`TcpProbe.send` knows nothing of adb).
- Every wait an adapter makes is bounded (architecture rule 11). One is not: `copyTree`'s
  fallback that runs no child process, where `timeoutMs` bounds nothing.
- Each composition root that copies or clones a tree hands `NodeFilesystem` its own `ProcessRunner`.
- `cloneTree` (ADR 0104) runs `/usr/bin/perl` for one `clonefileat` call, macOS only; elsewhere it
  rejects. Its caller falls back to a slower copy, never to `copyTree`.
- `ProcessRunner.run` requires `timeoutMs` on every call (`BoundedRunOptions`); there is no
  default. `spawn` takes none: its caller holds the handle and ends the child.

Families:

- `src/ports/` holds one directory per family: `clock`, `filesystem`, `host`, `http`, `ids`, `keys`, `link`, `logging`, `process`, `service`, `stats`, `storage`, `supervision`, `tcp`, `websocket`, `ws-uplink`. Each has an index file, the only file another family or module imports, and its tests and files sit beside it. There is no index above the families: a file names the family that holds what it uses, so a change to one family reruns only the tests that load it. `http/testing.ts` (`FakeWebhookPoster`) and `process/testing.ts` (`ScriptedProcessRunner`, `ScriptedProcessExpectation`) are the two other entries: only a test, a `test-*.ts` helper or another testing entry imports one, and the index holds no fake of the runner.
- A file imports a file of another family through that family's index, never its internal file (the dependency rules fail it; `src/lint-rules.test.ts` holds the case).

Lazy loading:

- Only `ws-uplink/uplink-websocket.ts`, `ws-uplink/upgrade-router.ts` and `websocket/websocket-client.ts` name `ws`. The router also holds the session path's adapter (`SessionConnection`, `link/session-socket.ts`): one text message is one line, a binary one closes the socket, and it has its own `WebSocketServer` with a larger payload bound than the lease sockets'. The first two
  load it statically, so they sit in the `ws-uplink` family, which the CLI and the MCP server never
  import; `src/cli/lazy-loading.test.ts` watches every family for that. The last loads it with `import()` on its first `connect`, so in the CLI and
  the MCP server only `simlock tunnel` and a remote typed client (`url` and `token`) load it.
- `storage/sqlite.ts` is the only file that names `node:sqlite`, loaded with a dynamic `import()` on first
  open. On a Node without it `open` throws `SqliteUnavailableError`.
- `filesystem/tree-archive.ts` is the only file that names `tar-stream`, loaded with a dynamic `import()` on first use.
- `filterSqliteExperimentalWarning` drops Node's one SQLite `ExperimentalWarning` and no other. A
  process calls it before its first open.

Files and modes:

- A file that holds state or secrets is created owner-only: the logs `NodeFileLogSink` opens, the
  log `NodeDaemonLauncher` pre-creates, and a database `NodeSqliteOpener` opens for writing (SQLite
  gives `-wal` and `-shm` the main file's mode). The data directory gets `DATA_DIRECTORY_MODE`.
- `mkdirp` with a `mode` gives exactly that mode to every directory it creates, parents included,
  past the umask. It never changes a directory that exists.
- `resolveDaemonHome` is the one place the choice between the worker's and the gateway's folder
  lives. The CLI and the MCP server call it; a daemon never does, it derives its folder from its role.
- `launcherFor` (`service/service-launcher.ts`) is the one start choice for the CLI and the MCP server:
  kickstart a loaded service, else spawn a daemon.
- The loopback ports (`TcpProbe`, `TcpStreamConnector`, `TcpListenerFactory`) use `127.0.0.1`
  unless the caller names `::1`.

Windows:

- No directory guards a pipe. The default pipe ACL lets other accounts only read, and a client
  needs read and write.
- A detached, file-logged child under `conhost.exe --headless` (every one but a batch file) never
  gets `"ignore"` for stdin: conhost exits at once on the NUL device (#1920), so it gets
  `HeadlessStdin`'s pipe pair. The pair opens after the process's first runner is built, so an
  early `spawn` throws `HeadlessStdinError` with `pending` set: retry it.

## Adding an external API

1. A new `<name>.ts` in the family it belongs to (a new directory with an index file when none fits): the interface, the Node adapter, and a fake in the same file.
2. Bound every wait the adapter makes (architecture rule 11).
3. Export all three from the family's index, unless the adapter loads a heavy dependency: then
   give it a family of its own (`ws-uplink`) and add a witness line for it to `src/cli/lazy-loading.test.ts`.
4. Build the adapter once in the composition root; pass it in through options.
5. Callers take the interface; their tests pass the fake.

## Known gaps

- **Another local account can take the daemon's pipe on Windows.** The pipe's name is
  predictable. An account that creates it before the daemon starts receives the CLI's `hello`,
  with any `--token` or `SIMLOCK_ADMIN_TOKEN`, and answers in the daemon's place. Accepted for
  single-user machines only, in the 2026-10-30 amendment to ADR 0003 section 4.
