import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { NodeFilesystem } from "../filesystem/index.js";
import { NodeNpmCli } from "./index.js";
import { NodeProcessRunner, type ProcessRunner } from "../process/index.js";
import { ScriptedProcessRunner } from "../process/testing.js";

const STUB_NPM = `
const [command, ...rest] = process.argv.slice(2);
if (rest.includes("simlock@noisy")) {
  process.stderr.write("a".repeat(1000) + "b".repeat(2000));
  process.exit(1);
}
const seen = { argv: process.argv.slice(2), script: process.argv[1], cwd: process.cwd() };
const isRelease = rest.includes("simlock.databases");
process.stdout.write(JSON.stringify(isRelease ? { version: "0.4.0", "simlock.databases": seen } : seen) + "\\n");
`;

// why: Windows runs a program only by a name that ends in `.exe`.
const NODE = process.platform === "win32" ? "node.exe" : "node";

const VIEW_ARGS = ["view", "-g", "simlock@0.4.0", "version", "simlock.databases", "--json"];

const trees: string[] = [];

afterEach(async () => {
  await Promise.all(trees.splice(0).map((tree) => rm(tree, { recursive: true, force: true })));
});

async function stubNpm(
  runner: ProcessRunner = new NodeProcessRunner(),
): Promise<{ npm: NodeNpmCli; dataDirectory: string; script: string }> {
  const tree = await realpath(await mkdtemp(join(tmpdir(), "simlock-npm-")));
  trees.push(tree);
  const dataDirectory = join(tree, "data");
  await mkdir(dataDirectory);
  await mkdir(join(tree, "bin"));
  await mkdir(join(tree, "lib"));
  await symlink(process.execPath, join(tree, "bin", NODE));
  const script = join(tree, "lib", "npm-cli.js");
  await writeFile(script, STUB_NPM);
  await chmod(script, 0o755);
  await symlink("../lib/npm-cli.js", join(tree, "bin", "npm"));
  const npm = new NodeNpmCli({
    runner,
    filesystem: new NodeFilesystem(),
    dataDirectory,
    execPath: join(tree, "bin", NODE),
  });
  return { npm, dataDirectory, script };
}

// why: #1664: the official Windows installer puts node.exe, a POSIX shell wrapper named `npm` and
// `node_modules/npm/bin/npm-cli.js` side by side, with no symlink (Node 22.23.5, Windows 11). The
// wrapper's first lines are copied from that install; node reads them as JavaScript and fails.
const WINDOWS_NPM_WRAPPER = `#!/usr/bin/env bash

# This is used by the Node.js installer, which expects the cygwin/mingw
# shell script to already be present in the npm dependency folder.

(set -o igncr) 2>/dev/null && set -o igncr; # cygwin encoding fix
`;

async function windowsLayoutNpm(): Promise<{
  npm: NodeNpmCli;
  dataDirectory: string;
  script: string;
}> {
  const tree = await realpath(await mkdtemp(join(tmpdir(), "simlock-npm-")));
  trees.push(tree);
  const dataDirectory = join(tree, "data");
  await mkdir(dataDirectory);
  const nodejs = join(tree, "nodejs");
  await mkdir(join(nodejs, "node_modules", "npm", "bin"), { recursive: true });
  await symlink(process.execPath, join(nodejs, NODE));
  await writeFile(join(nodejs, "npm"), WINDOWS_NPM_WRAPPER);
  const script = join(nodejs, "node_modules", "npm", "bin", "npm-cli.js");
  await writeFile(script, STUB_NPM);
  const npm = new NodeNpmCli({
    runner: new NodeProcessRunner(),
    filesystem: new NodeFilesystem(),
    dataDirectory,
    execPath: join(nodejs, NODE),
  });
  return { npm, dataDirectory, script };
}

describe("NodeNpmCli", () => {
  it("runs npm with the daemon's Node, in its data directory, and an install with npm's install scripts off", async () => {
    const { npm, dataDirectory, script } = await stubNpm();

    expect(await npm.view("simlock@0.4.0")).toEqual({
      ok: true,
      output: "0.4.0",
      databases: { argv: VIEW_ARGS, script, cwd: dataDirectory },
    });
    const calls = [
      {
        outcome: await npm.install("simlock@0.4.0"),
        argv: ["i", "-g", "--ignore-scripts", "simlock@0.4.0"],
      },
      { outcome: await npm.globalRoot(), argv: ["root", "-g"] },
    ];

    for (const { outcome, argv } of calls) {
      expect(outcome.ok).toBe(true);
      const seen = JSON.parse(outcome.ok ? outcome.output : "{}") as Record<string, unknown>;
      expect(seen).toEqual({ argv, script, cwd: dataDirectory });
    }
  });

  it("runs npm-cli.js from node_modules beside Node when npm there is the installer's shell wrapper", async () => {
    const { npm, dataDirectory, script } = await windowsLayoutNpm();

    const outcomes = [await npm.install("simlock@0.4.0"), await npm.globalRoot()];

    expect(outcomes).toEqual(
      [
        ["i", "-g", "--ignore-scripts", "simlock@0.4.0"],
        ["root", "-g"],
      ].map((argv) => ({ ok: true, output: JSON.stringify({ argv, script, cwd: dataDirectory }) })),
    );
  });

  it("reads the versions, the publish times and one field of a release as JSON", async () => {
    const { npm, dataDirectory, script } = await stubNpm();

    const answers = [
      await npm.versions(),
      await npm.times(),
      await npm.field("simlock@0.11.0", "simlock.oldestWorker"),
    ];

    expect(answers).toEqual(
      [
        ["view", "-g", "simlock", "versions", "--json"],
        ["view", "-g", "simlock", "time", "--json"],
        ["view", "-g", "simlock@0.11.0", "simlock.oldestWorker", "--json"],
      ].map((argv) => ({ ok: true, value: { argv, script, cwd: dataDirectory } })),
    );
  });

  // why: what npm 10.9.11, 11.21.3 and 12.2.3 printed for `npm view simlock@<spec> version simlock.databases --json` against a local registry; 10 and 11 print the same. A release with no list and one whose mirror left the unknown field out look alike.
  it("reads a release's version and its database list as npm 10, 11 and 12 print them, and keeps npm's own words for a version that does not exist", async () => {
    const databases = { "state.db": { registry: 13, tokens: 2 }, "history.db": { usage: 3 } };
    const release = { version: "0.13.0", "simlock.databases": databases };
    const unreadable = { version: "0.15.0", "simlock.databases": "what" };
    const missing = `npm error code E404
npm error 404 No match found for version 9.9.9
npm error 404
npm error 404  The requested resource 'undefined@9.9.9' could not be found or you do not have permission to access it.`;
    const cases = [
      { printed: release, read: { ok: true, output: "0.13.0", databases } },
      { printed: "0.12.0", read: { ok: true, output: "0.12.0" } },
      { printed: unreadable, read: { ok: true, output: "0.15.0", databases: "what" } },
    ].flatMap(({ printed, read }) => [
      { code: 0, stdout: JSON.stringify(printed, null, 2), stderr: "", read },
      { code: 0, stdout: JSON.stringify([printed], null, 2), stderr: "", read },
    ]);
    const none = { ok: false, message: "npm named no version" };
    const rows = [
      ...cases,
      { code: 0, stdout: "", stderr: "", read: none },
      { code: 0, stdout: JSON.stringify(databases), stderr: "", read: none },
      {
        code: 1,
        stdout: JSON.stringify({ error: { code: "E404", summary: "No match found" } }),
        stderr: `${missing}\n`,
        read: { ok: false, message: missing },
      },
    ];
    for (const { read, ...result } of rows) {
      const runner = new ScriptedProcessRunner([
        { match: { command: /node(\.exe)?$/, args: [/npm-cli\.js$/, ...VIEW_ARGS] }, result },
      ]);
      const { npm } = await stubNpm(runner);
      expect(await npm.view("simlock@0.4.0"), result.stdout).toEqual(read);
    }
  });

  it("answers an empty npm reply as null and a reply that is not JSON as a failure, each bounded to 30 seconds and given the caller's abort signal", async () => {
    const reply = (args: readonly string[], stdout: string) => ({
      match: { command: /node(\.exe)?$/, args: [/npm-cli\.js$/, ...args] },
      result: { code: 0, stdout, stderr: "" },
    });
    const runner = new ScriptedProcessRunner([
      reply(["view", "-g", "simlock@0.11.0", "deprecated", "--json"], ""),
      reply(["view", "-g", "simlock", "versions", "--json"], "not json"),
    ]);
    const { npm } = await stubNpm(runner);

    const { signal } = new AbortController();
    const outcomes = [
      await npm.field("simlock@0.11.0", "deprecated", signal),
      await npm.versions(signal),
    ];

    expect(outcomes).toEqual([
      { ok: true, value: null },
      { ok: false, message: "npm printed an answer that is not JSON" },
    ]);
    expect(runner.calls.map((call) => call.options.timeoutMs)).toEqual([30_000, 30_000]);
    expect(runner.calls.map((call) => call.options.signal)).toEqual([signal, signal]);
  });

  it("gives npm the environment it is told, in place of this process's own", async () => {
    const { dataDirectory, script } = await stubNpm();
    await writeFile(script, "process.stdout.write(JSON.stringify(process.env.npm_config_prefix))");
    const node = join(dataDirectory, "..", "bin", NODE);
    const npm = new NodeNpmCli({
      runner: new NodeProcessRunner(),
      filesystem: new NodeFilesystem(),
      dataDirectory,
      execPath: node,
      env: { npm_config_prefix: "/prefix" },
    });
    expect(await npm.globalRoot()).toEqual({ ok: true, output: '"/prefix"' });
  });

  // why: Windows ends a process on any signal, so npm takes nothing back there.
  it.skipIf(process.platform === "win32")(
    "asks an npm that is stopped to end, and answers when it has taken back what it did",
    async () => {
      const { npm, dataDirectory, script } = await stubNpm();
      const state = join(dataDirectory, "state");
      await writeFile(
        script,
        `const { writeFileSync } = require("node:fs");
        process.on("SIGTERM", () => setTimeout(() => { writeFileSync(${JSON.stringify(state)}, "taken back"); process.exit(1); }, 100));
        writeFileSync(${JSON.stringify(state)}, "half");
        setInterval(() => {}, 1000);`,
      );
      const stop = new AbortController();
      const installing = npm.install("simlock@0.4.0", { stop: stop.signal });
      await expect.poll(() => readFile(state, "utf8").catch(() => "")).toBe("half");
      stop.abort();
      expect(await installing).toEqual({ ok: false, message: "npm was ended" });
      expect(await readFile(state, "utf8")).toBe("taken back");
    },
  );

  it("leaves only npm's cache of a download, since the installed copy beside it would take the room the install from there needs", async () => {
    const command = /node(\.exe)?$/;
    const runner = new ScriptedProcessRunner([
      {
        match: { command, args: [/npm-cli\.js$/, "config", "get", "-g", "globalconfig"] },
        result: { code: 0, stdout: "/etc/npmrc\n", stderr: "" },
      },
      {
        match: {
          command,
          args: [
            /npm-cli\.js$/,
            "i",
            "-g",
            "--ignore-scripts",
            "--prefix",
            /prefix$/,
            "--globalconfig",
            "/etc/npmrc",
            "--cache",
            /cache$/,
            "simlock@0.4.0",
          ],
        },
        result: { code: 0, stdout: "", stderr: "" },
      },
    ]);
    const { npm, dataDirectory } = await stubNpm(runner);
    const folder = join(dataDirectory, "aside");
    for (const part of ["prefix", "cache"]) {
      await mkdir(join(folder, part), { recursive: true });
      await writeFile(join(folder, part, "file"), "x");
    }

    expect(await npm.download("simlock@0.4.0", folder)).toEqual({ ok: true, output: "" });

    expect(await readdir(folder)).toEqual(["cache"]);
  });

  it("gives npm's own error lines when it printed any, however many warnings come after them", async () => {
    const { npm, script } = await stubNpm();
    const warning = "npm warn tar TAR_ENTRY_ERROR ENOSPC: no space left on device, write\n";
    await writeFile(
      script,
      `process.stderr.write("npm error code ENOSPC\\nnpm error nospc There is no room\\n" + ${JSON.stringify(warning)}.repeat(100), () => process.exit(1))`,
    );

    expect(await npm.install("simlock@0.4.0")).toEqual({
      ok: false,
      message: "npm error code ENOSPC\nnpm error nospc There is no room",
    });
  });

  // why: what npm 11.21.3 printed for a full disk, with the log it names in the folder that is removed.
  it("downloads into the folder it is given, with the global npmrc of the user's own prefix, installs from there offline, and gives npm's reason without the log that goes with the folder", async () => {
    const reason = "npm error code ENOSPC\nnpm error nospc ENOSPC: no space left on device, write";
    const stderr = `${reason}\nnpm error A complete log of this run can be found in: /data/aside/cache/_logs/1-debug-0.log\n`;
    const folder = join("/data", "aside");
    const cache = ["--cache", join(folder, "cache")];
    const install = ["i", "-g", "--ignore-scripts"];
    const aside = ["--prefix", join(folder, "prefix"), "--globalconfig", "/usr/local/etc/npmrc"];
    const asked = [
      ["config", "get", "-g", "globalconfig"],
      [...install, ...aside, ...cache, "simlock@0.4.0"],
      [...install, "--offline", ...cache, "simlock@0.4.0"],
    ];
    const run = async (failing?: number, code: number | null = 1) => {
      const runner = new ScriptedProcessRunner(
        asked.map((args, index) => ({
          match: { command: /node(\.exe)?$/, args: [/npm-cli\.js$/, ...args] },
          result:
            index === failing
              ? { code, stdout: "", stderr }
              : { code: 0, stdout: index === 0 ? "/usr/local/etc/npmrc\n" : "", stderr: "" },
        })),
      );
      const { npm } = await stubNpm(runner);
      const downloaded = await npm.download("simlock@0.4.0", folder);
      const installed = downloaded.ok
        ? await npm.install("simlock@0.4.0", { downloaded: folder })
        : undefined;
      return { downloaded, installed, limits: runner.calls.map((call) => call.options.timeoutMs) };
    };

    const ok = { ok: true, output: "" };
    const failed = { ok: false, message: reason };
    const late = (minutes: number) => ({
      ok: false,
      message: `npm did not finish within ${String(minutes)} minutes`,
    });
    expect(await run()).toEqual({
      downloaded: ok,
      installed: ok,
      limits: [30_000, 600_000, 240_000],
    });
    expect((await run(0)).downloaded.ok).toBe(false);
    expect((await run(1)).downloaded).toEqual(failed);
    expect(await run(2)).toMatchObject({ downloaded: ok, installed: failed });
    expect((await run(1, null)).downloaded).toEqual(late(10));
    expect((await run(2, null)).installed).toEqual(late(4));
  });

  // why: what npm 10.9.9, 11.21.3 and 12.2.3 wrote for `--package-lock-only` with a folder under /tmp, which macOS knows by another path; the package's place then is relative to that one.
  it("names the hash npm holds a download to from a lockfile npm makes offline from that download, and no hash when the lockfile has none or two", async () => {
    const { npm, script, dataDirectory } = await stubNpm();
    const folder = join(dataDirectory, "aside");
    await mkdir(join(folder, "lock"), { recursive: true });
    await writeFile(join(folder, "lock", "package.json"), "left by an earlier run");
    const lockWith = async (packages: Record<string, unknown>, code = 0) => {
      await writeFile(
        script,
        `const { readdirSync, writeFileSync } = require("node:fs");
        const args = process.argv.slice(2);
        if (args[0] === "config") {
          console.log("/usr/local/etc/npmrc");
          return;
        }
        const lock = args[args.indexOf("--prefix") + 1];
        if (readdirSync(lock).length > 0) throw new Error("not empty");
        writeFileSync(lock + "/package-lock.json", ${JSON.stringify(JSON.stringify({ packages }))});
        writeFileSync(${JSON.stringify(join(dataDirectory, "args"))}, JSON.stringify(args));
        process.stderr.write("npm error code ENOTCACHED\\n");
        process.exit(${String(code)});`,
      );
      return npm.downloadedHash("simlock@0.4.0", folder);
    };
    const own = { version: "0.4.0", integrity: "sha512-own" };
    const none = { ok: false, message: "npm gives no hash for the downloaded package" };

    expect(await lockWith({ "": {}, "node_modules/simlock": own })).toEqual({
      ok: true,
      output: "sha512-own",
    });
    expect(
      await lockWith({
        "../../private/tmp/aside/lock/node_modules/simlock": own,
        "../../private/tmp/aside/lock/node_modules/ws": { integrity: "sha512-ws" },
        "node_modules/not-simlock": { integrity: "sha512-other" },
      }),
    ).toEqual({ ok: true, output: "sha512-own" });
    expect(await lockWith({ "node_modules/simlock": { version: "0.4.0" } })).toEqual(none);
    expect(await lockWith({ "": {} })).toEqual(none);
    expect(
      await lockWith({
        "node_modules/simlock": own,
        "node_modules/ws/node_modules/simlock": own,
      }),
    ).toEqual(none);
    expect(await lockWith({ "node_modules/simlock": own }, 1)).toEqual({
      ok: false,
      message: "npm error code ENOTCACHED",
    });
    const args = JSON.parse(await readFile(join(dataDirectory, "args"), "utf8")) as string[];
    expect(args).toEqual(
      expect.arrayContaining([
        "--offline",
        "--package-lock-only",
        "--global=false",
        "--location=project",
      ]),
    );
    expect(args[args.indexOf("--globalconfig") + 1]).toBe("/usr/local/etc/npmrc");
    expect(args[args.indexOf("--cache") + 1]).toBe(join(folder, "cache"));
  });

  it("keeps the last 2000 characters of npm's stderr when it fails", async () => {
    const { npm } = await stubNpm();

    const outcome = await npm.install("simlock@noisy");

    expect(outcome).toEqual({ ok: false, message: "b".repeat(2000) });
  });

  it("kills npm at its limit and says so", async () => {
    const hung = { code: null, stdout: "", stderr: "" };
    const runner = new ScriptedProcessRunner(
      [VIEW_ARGS, ["i", "-g", "--ignore-scripts", "simlock@0.4.0"], ["root", "-g"]].map((args) => ({
        match: { command: /node(\.exe)?$/, args: [/npm-cli\.js$/, ...args] },
        result: hung,
      })),
    );
    const { npm } = await stubNpm(runner);

    const outcomes = [
      await npm.view("simlock@0.4.0"),
      await npm.install("simlock@0.4.0"),
      await npm.globalRoot(),
    ];

    expect(outcomes).toEqual([
      { ok: false, message: "npm did not finish within 30 seconds" },
      { ok: false, message: "npm did not finish within 10 minutes" },
      { ok: false, message: "npm did not finish within 30 seconds" },
    ]);
    expect(runner.calls.map((call) => call.options.timeoutMs)).toEqual([30_000, 600_000, 30_000]);
  });
});
