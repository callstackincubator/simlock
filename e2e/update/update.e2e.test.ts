import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  freeLoopbackPort,
  pidsHoldingSocket,
  REPO_ROOT,
  waitFor,
  withDaemon,
} from "../helpers/index.js";

const execFileAsync = promisify(execFile);
const BUILDS = [
  { version: "0.0.1-a", tag: "a" },
  { version: "0.0.1-b", tag: "latest" },
  // why: older than both, and it says it reads the registry only up to version 1.
  { version: "0.0.1-0", tag: "old", databases: { "state.db": { registry: 1 } } },
  { version: "0.0.1-c", tag: "broken", daemon: 'throw new Error("this build does not start");' },
] as const;

const PROXY_PASSWORD = "hunter2";

let base: string;
let registry: ChildProcess | undefined;
let npmEnv: NodeJS.ProcessEnv;
let installedCli: string;
let registryPort: number;

// why: loaded into every npm the updater runs. It kills the registry as the npm run named in `stop-registry-at` begins, so nothing depends on how long a download or an install takes.
const STOP_REGISTRY = `
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const read = (name) => { try { return readFileSync(join(__dirname, name), "utf8"); } catch { return ""; } };
const args = process.argv.slice(2);
const run = args[0] !== "i" ? "" : args.includes("--offline") ? "switch" : args.includes("--prefix") ? "download" : "rollback";
if (/npm(-cli\\.js)?$/.test(process.argv[1] ?? "") && run !== "" && run === read("stop-registry-at")) {
  writeFileSync(join(__dirname, "stop-registry-at"), "done");
  process.kill(Number(read("registry-pid")), "SIGKILL");
}
`;

async function stopRegistryAt(run: "download" | "switch"): Promise<void> {
  await writeFile(join(base, "registry-pid"), String(registry?.pid));
  await writeFile(join(base, "stop-registry-at"), run);
}

async function registryStopped(): Promise<boolean> {
  return (await readFile(join(base, "stop-registry-at"), "utf8")) === "done";
}

/** why: every file and link of the global install with what it holds, so "no byte changed" is one comparison. */
async function globalInstall(): Promise<string[]> {
  const prefix = join(base, "prefix");
  const entries = await readdir(prefix, { recursive: true, withFileTypes: true });
  const lines = await Promise.all(
    entries
      .filter((entry) => !entry.isDirectory())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const holds = entry.isSymbolicLink()
          ? await readlink(path)
          : createHash("sha256")
              .update(await readFile(path))
              .digest("hex");
        return `${path} ${holds}`;
      }),
  );
  return lines.sort();
}

async function startRegistry(directory: string): Promise<{ url: string; token: string }> {
  registryPort = await freeLoopbackPort();
  const port = registryPort;
  const url = `http://127.0.0.1:${port}`;
  const configPath = join(directory, "verdaccio.yaml");
  await writeFile(
    configPath,
    [
      // why: npm publish sends the 12 MB packed package base64-encoded in one JSON body (about 16 MB),
      // and Verdaccio's 10mb default refuses it with E413.
      "max_body_size: 100mb",
      `storage: ${join(directory, "storage")}`,
      "auth:",
      "  htpasswd:",
      `    file: ${join(directory, "htpasswd")}`,
      "uplinks:",
      "  npmjs:",
      "    url: https://registry.npmjs.org/",
      "packages:",
      "  simlock:",
      "    access: $all",
      "    publish: $authenticated",
      "  '**':",
      "    access: $all",
      "    proxy: npmjs",
      "log: { type: stdout, format: pretty, level: error }",
      "",
    ].join("\n"),
  );
  await serveRegistry();
  const created = await fetch(`${url}/-/user/org.couchdb.user:e2e`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "e2e", password: "e2e-password", email: "e2e@example.com" }),
  });
  const { token } = (await created.json()) as { token: string };
  return { url, token };
}

async function serveRegistry(): Promise<void> {
  registry = spawn(
    process.execPath,
    [
      join(REPO_ROOT, "node_modules/verdaccio/bin/verdaccio"),
      "--config",
      join(base, "verdaccio.yaml"),
      "--listen",
      `127.0.0.1:${registryPort}`,
    ],
    { stdio: "ignore" },
  );
  await waitFor(
    async () => {
      try {
        return (await fetch(`http://127.0.0.1:${registryPort}/-/ping`)).ok;
      } catch {
        return false;
      }
    },
    { timeout: 60_000, label: "the local registry answers" },
  );
}

async function npm(args: readonly string[]): Promise<void> {
  // why: npm reads `devEngines` from the project it runs in, and this repo's names pnpm.
  await execFileAsync("npm", args, { cwd: base, env: npmEnv, maxBuffer: 64 * 1024 * 1024 });
}

async function publishBuild({
  version,
  tag,
  databases,
  daemon,
}: {
  readonly version: string;
  readonly tag: string;
  readonly databases?: unknown;
  readonly daemon?: string;
}): Promise<void> {
  const directory = join(base, `package-${version}`);
  await mkdir(directory);
  await cp(join(REPO_ROOT, "dist"), join(directory, "dist"), { recursive: true });
  if (daemon !== undefined) {
    await writeFile(join(directory, "dist", "daemon", "main.js"), daemon);
  }
  const manifest = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")) as Record<
    string,
    unknown
  >;
  // why: a lifecycle script would rebuild the package from a folder that has no sources, and `devEngines` makes npm refuse to publish what pnpm builds. The check of who built a release is a script of the installed package.
  const {
    scripts,
    devEngines: _devEngines,
    devDependencies: _devDependencies,
    ...publishable
  } = manifest;
  const installed = { "release-check": (scripts as Record<string, string>)["release-check"] };
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify(
      databases === undefined
        ? { ...publishable, scripts: installed, version }
        : { ...publishable, scripts: installed, simlock: { databases }, version },
      null,
      2,
    ),
  );
  await npm(["publish", directory, "--tag", tag]);
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "simlock-update-e2e-"));
  const { url, token } = await startRegistry(base);
  const host = url.replace("http:", "");
  const userConfig = join(base, "npmrc");
  // why: a proxy nobody serves stands between this machine and everything but the local registry, as on a machine that reaches only its mirror.
  const settings = [
    `registry=${url}/`,
    `${host}/:_authToken=${token}`,
    "fetch-retries=0",
    `https-proxy=http://operator:${PROXY_PASSWORD}@127.0.0.1:1/`,
    "noproxy=127.0.0.1",
  ];
  await writeFile(userConfig, `${settings.join("\n")}\n`);
  const prefix = join(base, "prefix");
  npmEnv = {
    ...process.env,
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: join(base, "globalrc"),
    npm_config_prefix: prefix,
    npm_config_cache: join(base, "cache"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
  };
  for (const build of BUILDS) {
    await publishBuild(build);
  }
  await npm(["install", "--global", "simlock@0.0.1-a"]);
  installedCli = join(prefix, "lib", "node_modules", "simlock", "dist", "cli", "main.js");
}, 600_000);

afterAll(async () => {
  registry?.kill("SIGTERM");
  await rm(base, { force: true, recursive: true });
});

describe("simlock update against a local npm registry", () => {
  it("refuses an update it cannot check while the daemon runs on, and once update.verify is false takes a running 0.0.1-a to 0.0.1-b and prints that it is running, refuses a version npm does not have while 0.0.1-a keeps running, goes back only with --allow-downgrade and never to one that cannot read its databases, and finishes an update whose daemon was stopped during the install", async () => {
    const env = await withDaemon({ mode: "auto" });
    const run = (args: readonly string[]) =>
      env.cli(args, { entry: installedCli, env: npmEnv, timeout: 180_000 });
    const versionRunning = async () =>
      ((await run(["status", "--json"])).json as { daemon: { version: string } }).daemon.version;
    // why: a registry nobody serves: an npm call that read this file would fail.
    await writeFile(join(env.dataDirectory, ".npmrc"), "registry=http://127.0.0.1:1/\n");
    const downloadFolder = join(env.dataDirectory, "update-download");
    // why: what an updater killed halfway leaves.
    await mkdir(join(downloadFolder, "cache"), { recursive: true });
    await writeFile(join(downloadFolder, "cache", "left"), "left");

    expect((await run(["daemon", "start"])).code).toBe(0);
    expect(await versionRunning()).toBe("0.0.1-a");

    const missing = await run(["update", "--version", "9.9.9"]);
    expect(missing.code).toBe(1);
    expect(missing.error?.code).toBe("UPDATE_RESOLVE_FAILED");
    expect(missing.error?.message).toContain("could not resolve simlock@9.9.9");
    expect(missing.error?.message).toContain("No match found for version 9.9.9");
    expect(await versionRunning()).toBe("0.0.1-a");

    const unchecked = await run(["update"]);
    expect(unchecked.code).toBe(1);
    expect(unchecked.error).toEqual({
      code: "UPDATE_RESOLVE_FAILED",
      message:
        "could not check who built simlock 0.0.1-b: registry.npmjs.org did not answer (ECONNREFUSED). If that daemon's machine cannot reach it, run simlock config set update.verify false and simlock daemon restart there. Nothing changed.",
    });
    expect(await versionRunning()).toBe("0.0.1-a");
    expect((await env.events()).filter(({ event }) => event.startsWith("daemon.update"))).toEqual(
      [],
    );
    expect(await readFile(env.logPath, "utf8")).not.toContain(PROXY_PASSWORD);
    expect((await run(["config", "set", "update.verify", "false"])).code).toBe(0);
    expect((await run(["daemon", "restart"])).code).toBe(0);
    const doctor = await run(["doctor"]);
    expect(doctor.stderr).toContain("Warning [update-unverified] update.verify is false");

    const updated = await run(["update"]).catch((error: unknown) => ({
      code: null,
      stdout: "",
      stderr: String(error),
    }));
    expect(updated.code, updated.stderr).toBe(0);
    expect(updated.stdout).toContain("Updating simlock 0.0.1-a → 0.0.1-b\n");
    expect(updated.stdout.endsWith("simlock 0.0.1-b is running\n")).toBe(true);
    expect(existsSync(downloadFolder)).toBe(false);
    await waitFor(async () => (await versionRunning()) === "0.0.1-b", {
      label: "the new daemon runs 0.0.1-b",
    });

    const refused = await run(["update", "--version", "0.0.1-a"]);
    expect(refused.code).toBe(2);
    expect(refused.error).toEqual({
      code: "UPDATE_DOWNGRADE",
      message:
        "simlock 0.0.1-a is older than the running 0.0.1-b. To go back, add --allow-downgrade.",
    });
    expect(await versionRunning()).toBe("0.0.1-b");

    const unreadable = await run(["update", "--version", "0.0.1-0", "--allow-downgrade"]);
    expect(unreadable.code).toBe(2);
    expect(unreadable.error).toEqual({
      code: "UPDATE_DATABASE_NEWER",
      message: expect.stringMatching(
        /^simlock 0\.0\.1-0 cannot read this daemon's state\.db \(registry is at version \d+, it reads up to 1\)\. Nothing changed\.$/,
      ),
    });
    expect(await versionRunning()).toBe("0.0.1-b");

    const stoppedDuring = run(["update", "--version", "0.0.1-a", "--allow-downgrade"]);
    await waitFor(
      async () => {
        const status = (await run(["status", "--json"])).json as {
          daemon: { update: { stage: string } | null };
        };
        return status.daemon.update?.stage === "installing";
      },
      { label: "the update to 0.0.1-a installs" },
    );
    const stop = await run(["daemon", "stop"]);
    expect(stop.stdout).toBe(
      "Daemon stopping\nAn update to 0.0.1-a is installing and will start the daemon again.\n",
    );
    expect((await stoppedDuring).stdout.endsWith("simlock 0.0.1-a is running\n")).toBe(true);
    expect(await versionRunning()).toBe("0.0.1-a");
  }, 480_000);

  it("leaves the install and the running daemon as they were when the registry goes away during the download, updates when it goes away after it, and puts the old version back from the registry when the new one does not start", async () => {
    await npm(["install", "--global", "simlock@0.0.1-a"]);
    const hook = join(base, "stop-registry.cjs");
    await writeFile(hook, STOP_REGISTRY);
    await writeFile(join(base, "stop-registry-at"), "");
    // why: nobody signed these packages.
    const env = await withDaemon({
      mode: "auto",
      configOverrides: { update: { verify: false } },
    });
    const run = (args: readonly string[]) =>
      env.cli(args, {
        entry: installedCli,
        env: { ...npmEnv, NODE_OPTIONS: `--require ${hook}` },
        timeout: 180_000,
      });
    const versionRunning = async () =>
      ((await run(["status", "--json"])).json as { daemon: { version: string } }).daemon.version;
    await writeFile(join(env.dataDirectory, ".npmrc"), "registry=http://127.0.0.1:1/\n");
    const downloadFolder = join(env.dataDirectory, "update-download");
    expect((await run(["daemon", "start"])).code).toBe(0);
    const installed = await globalInstall();

    await stopRegistryAt("download");
    const cut = await run(["update"]);
    expect(await registryStopped()).toBe(true);
    expect(cut.code).toBe(1);
    expect(cut.stdout).toContain("Update failed (installing): npm error code ECONNREFUSED");
    expect(cut.stdout).toContain("simlock 0.0.1-a is still running and takes leases again.");
    expect(cut.stdout).not.toContain("update-download");
    expect(await globalInstall()).toEqual(installed);
    expect(await versionRunning()).toBe("0.0.1-a");
    const lifecycle = (await env.events())
      .map(({ event }) => event)
      .filter((name) => /^daemon\.(started|stopping)$/.test(name));
    expect(lifecycle).toEqual(["daemon.started"]);
    expect(existsSync(downloadFolder)).toBe(false);

    await serveRegistry();
    await stopRegistryAt("switch");
    const updated = await run(["update"]);
    expect(await registryStopped()).toBe(true);
    expect(updated.code, updated.stdout).toBe(0);
    expect(updated.stdout.endsWith("simlock 0.0.1-b is running\n")).toBe(true);
    expect(existsSync(downloadFolder)).toBe(false);

    await serveRegistry();
    const broken = await run(["update", "--version", "0.0.1-c"]);
    expect(broken.code).toBe(1);
    expect(broken.stdout).toContain("Update failed (restarting): 0.0.1-c did not start");
    expect(broken.stdout).toContain("Rolled back to 0.0.1-b.");
    expect(await versionRunning()).toBe("0.0.1-b");
    expect(existsSync(downloadFolder)).toBe(false);
  }, 480_000);

  it("installs a download only when it has the hash that was signed, with the registry in npm's global npmrc alone: with another one the install and the running daemon stay as they were, with its own the update goes through", async () => {
    await npm(["install", "--global", "simlock@0.0.1-a"]);
    const env = await withDaemon({ mode: "auto" });
    const run = (args: readonly string[]) =>
      env.cli(args, { entry: installedCli, env: npmEnv, timeout: 180_000 });
    const running = async () => ({
      version: ((await run(["status", "--json"])).json as { daemon: { version: string } }).daemon
        .version,
      pid: (await pidsHoldingSocket(env.socketPath))[0],
    });
    expect((await run(["daemon", "start"])).code).toBe(0);
    const installed = await globalInstall();
    const { pid } = await running();
    // why: npm finds the global npmrc under the prefix, and the updater gives some calls a prefix of their own. `location=global` is a user's setting that wins over `--global=false`.
    const { npm_config_globalconfig: _named, ...unnamed } = npmEnv;
    const prefix = join(base, "prefix");
    await mkdir(join(prefix, "etc"), { recursive: true });
    await copyFile(join(base, "npmrc"), join(prefix, "etc", "npmrc"));
    const userConfig = join(base, "location-npmrc");
    await writeFile(userConfig, "location=global\n");
    const updaterEnv = { ...unnamed, npm_config_userconfig: userConfig };
    // why: the updater is started as the daemon starts it, with the hash a check would have found signed.
    const updateTo = async (sha512: string) => {
      const updater = join(installedCli, "..", "..", "updater", "main.js");
      const args = ["--from", "0.0.1-a", "--to", "0.0.1-b", "--sha512", sha512];
      return execFileAsync(process.execPath, [updater, ...args, "--pid", String(pid)], {
        env: { ...env.env, ...updaterEnv, SIMLOCK_HOME: env.home },
      }).then(
        ({ stdout }) => ({ code: 0, stdout }),
        (error: { readonly code: number; readonly stdout: string }) => error,
      );
    };

    const refused = await updateTo("ab".repeat(64));
    expect(refused).toMatchObject({
      code: 1,
      stdout: expect.stringContaining(
        '{"failed":{"stage":"installing","message":"the downloaded package is not the one Simlock\'s release workflow built"}}',
      ),
    });
    expect(await globalInstall()).toEqual(installed);
    expect(await running()).toEqual({ version: "0.0.1-a", pid });

    const packument = (await (await fetch(`http://127.0.0.1:${registryPort}/simlock`)).json()) as {
      versions: Record<string, { dist: { tarball: string } }>;
    };
    const tarball = await fetch(packument.versions["0.0.1-b"]?.dist.tarball ?? "");
    const sha512 = createHash("sha512")
      .update(Buffer.from(await tarball.arrayBuffer()))
      .digest("hex");
    expect(await updateTo(sha512)).toMatchObject({ code: 0 });
    expect(await running()).toMatchObject({ version: "0.0.1-b" });
  }, 480_000);
});
