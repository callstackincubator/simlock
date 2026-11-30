import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VITEST = join(
  dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);

// why: these set the process umask or overflow the stack on purpose; a worker thread refuses the
// first and has a larger stack than a process's main thread, so both pass only outside a worker.
const PROCESS_ONLY = [
  "src/core/instance-identity.test.ts > loadInstanceId on a real filesystem creates instance.json owner-only",
  "src/daemon/connection-host.test.ts > DaemonEndpointHost creates the directory its endpoint lives in owner-only",
  "src/daemon/main.test.ts > the data directory creates a missing data directory owner-only, and for one other users can reach logs one warning at start and leaves its mode",
  "src/daemon/main.test.ts > the data directory makes the parent of a gateway's data directory owner-only too when it creates it",
  "src/history/history.test.ts > createEventHistory creates history.db and its -wal and -shm files owner-only, mode 0o600",
  "src/history/history.test.ts > createEventHistory an event JSON.stringify cannot serialize is dropped with one logged error, and the next event is still written",
  "src/ports/daemon-launcher.test.ts > NodeDaemonLauncher creates the daemon log it hands the child, and the data directory it lives in, owner-only",
  "src/ports/daemon-launcher.test.ts > NodeDaemonLauncher creates SIMLOCK_HOME 0700 under umask 002, and leaves an existing one's mode",
  "src/ports/filesystem.test.ts > Filesystem contract: memory filesystem gives every directory it creates, parents included, the mode it asks for, past the umask, and leaves an existing directory alone",
  "src/ports/filesystem.test.ts > Filesystem contract: memory filesystem creates an exclusively written file with the mode it is given, and Node's default without one",
  "src/ports/filesystem.test.ts > Filesystem contract: node filesystem gives every directory it creates, parents included, the mode it asks for, past the umask, and leaves an existing directory alone",
  "src/ports/filesystem.test.ts > Filesystem contract: node filesystem creates an exclusively written file with the mode it is given, and Node's default without one",
  "src/ports/logger.test.ts > NodeFileLogSink creates the file it holds owner-only, the current file and the rotated generation alike",
];

interface JsonReport {
  readonly testResults: readonly {
    readonly name: string;
    readonly assertionResults: readonly { readonly fullName: string; readonly status: string }[];
  }[];
}

describe("the mutation suite's pool", () => {
  // why: the mode assertions in these cases are POSIX-only, so a Windows run proves little about the pool, and it pays for a full vitest run.
  it.skipIf(process.platform === "win32")(
    "runs the tests that set the umask or overflow the stack, and passes them, in the pool Stryker runs it in",
    { timeout: 120_000 },
    async () => {
      const { default: stryker } = (await import(
        pathToFileURL(join(REPO_ROOT, "stryker.config.mjs")).href
      )) as { default: { vitest?: { pool?: string } } };
      // why: "threads" is the vitest runner's documented default for `vitest.pool`.
      const pool = stryker.vitest?.pool ?? "threads";
      const out = mkdtempSync(join(tmpdir(), "mutate-pool-"));
      const files = [...new Set(PROCESS_ONLY.map((name) => name.split(" > ")[0] ?? ""))];
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")),
      );
      try {
        spawnSync(
          process.execPath,
          [
            VITEST,
            "run",
            "--config",
            "vitest.mutate.config.ts",
            "--pool",
            pool,
            "--reporter=json",
            `--outputFile=${join(out, "report.json")}`,
            ...files,
          ],
          { cwd: REPO_ROOT, encoding: "utf8", env },
        );
        const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as JsonReport;
        const statuses = new Map(
          report.testResults.flatMap((file) =>
            file.assertionResults.map((test) => [
              `${relative(REPO_ROOT, file.name)} > ${test.fullName}`,
              test.status,
            ]),
          ),
        );

        expect(Object.fromEntries(PROCESS_ONLY.map((name) => [name, statuses.get(name)]))).toEqual(
          Object.fromEntries(PROCESS_ONLY.map((name) => [name, "passed"])),
        );
        expect([...statuses].filter(([, status]) => status === "failed")).toEqual([]);
      } finally {
        rmSync(out, { force: true, recursive: true });
      }
    },
  );
});
