import { readFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { FakeClock } from "../clock/index.js";
import { MemoryFilesystem } from "../filesystem/index.js";
import type { ProcessResult } from "../process/index.js";
import { ScriptedProcessRunner } from "../process/testing.js";
import { codeImportSpecifiers, sourceFilesRecursive, srcDir } from "../../test-support/imports.js";
import { NodeReleaseCheck } from "./index.js";
import { checkEnvironment } from "./release-check/environment.js";

const NODE = "/opt/node/bin/node";
const NPM = join(dirname(NODE), "node_modules", "npm", "bin", "npm-cli.js");
const KEYS = join("/data", "update-check-1");
const HASH = "ab".repeat(64);
const LATE = "the check did not end within 20 seconds";
const BROKEN = "the check did not end as it should";

type Run = Partial<ProcessResult> | "hangs";

async function rig(
  result: Run,
  { ignoresSigterm = false, next }: { ignoresSigterm?: boolean; next?: Run } = {},
) {
  const clock = new FakeClock(1_000);
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp(dirname(NPM));
  await filesystem.writeFileAtomic(NPM, "");
  await filesystem.mkdirp(KEYS);
  await filesystem.writeFileAtomic(join(KEYS, "root.json"), "cut sho");
  const keysAtStart: string[][] = [];
  const runs = next === undefined ? [result] : [result, next];
  const runner = new ScriptedProcessRunner(
    runs.map((run) => ({
      match: { command: NODE, args: [NPM, "run", "-g", "--silent", "release-check"] },
      ...(run === "hangs"
        ? { hangs: true, ignoresSigterm }
        : { result: { code: 0, stdout: "", stderr: "", ...run } }),
      onSpawn: async () => {
        keysAtStart.push(await filesystem.readdir(KEYS));
      },
    })),
  );
  const check = new NodeReleaseCheck({
    clock,
    filesystem,
    runner,
    packageRoot: "/opt/simlock",
    dataDirectory: "/data",
    execPath: NODE,
    env: { Path: "/usr/bin", HTTPS_PROXY: "http://user:hunter2@proxy.example:8080" },
  });
  return { check, clock, filesystem, keysAtStart, runner };
}

const never = new AbortController().signal;
const line = (answer: unknown): string => `${JSON.stringify({ simlockReleaseCheck: answer })}\n`;
const good = line({ result: "verified", version: "0.4.0", sha512: HASH });

// why: what the check's process prints decides whether a release is installed, and the many wrong answers cannot be made by a real one.
describe("NodeReleaseCheck", () => {
  it("runs Simlock's own script through npm in Simlock's own folder, with the version and no login among the arguments, this Node first on the path and an empty folder for the keys", async () => {
    const { check, filesystem, keysAtStart, runner } = await rig({ stdout: good });

    expect(await check.check("0.4.0", never)).toEqual({ outcome: "verified", sha512: HASH });

    expect(runner.calls).toHaveLength(1);
    const { args, options } = runner.calls[0] ?? { args: [], options: {} };
    expect(args.join(" ")).not.toMatch(/0\.4\.0|hunter2/);
    expect(options).toMatchObject({ cwd: "/opt/simlock", killTree: true });
    expect(options.env).toMatchObject({
      Path: `/opt/node/bin${delimiter}/usr/bin`,
      SIMLOCK_RELEASE_CHECK: "0.4.0",
      SIMLOCK_RELEASE_CHECK_KEYS: KEYS,
    });
    expect(keysAtStart).toEqual([[]]);
    expect(await filesystem.readdir("/data")).toEqual([]);
  });

  it("leaves the keys of a check that still runs alone while another beside it starts and ends", async () => {
    const { check, clock, filesystem, runner } = await rig("hangs", { next: { stdout: good } });
    const running = check.check("0.4.0", never);
    await expect.poll(() => runner.calls.length).toBe(1);
    await filesystem.writeFileAtomic(join(KEYS, "root.json"), "whole");

    expect(await check.check("0.4.0", never)).toMatchObject({ outcome: "verified" });

    expect(await filesystem.readdir("/data")).toEqual(["update-check-1"]);
    expect(await filesystem.readFile(join(KEYS, "root.json"))).toBe("whole");
    await clock.advance(20_000);
    expect(await running).toEqual({ outcome: "unavailable", message: LATE });
  });

  it("takes only a whole answer about this version for verified, and calls whatever else the process does unavailable", async () => {
    const verified = { result: "verified", version: "0.4.0", sha512: HASH };
    const accepted = await rig({ stdout: `> simlock\n${good}\r\nbye` });
    expect(await accepted.check.check("0.4.0", never)).toMatchObject({ outcome: "verified" });

    const broken: readonly Partial<ProcessResult>[] = [
      { stdout: good, code: 1 },
      { stdout: good, code: null, signal: "SIGSEGV" },
      { stdout: good + good },
      { stdout: "" },
      { stdout: "<html>" },
      { stdout: '{"simlockReleaseCheck":' },
      { stdout: line(null) },
      { stdout: line({ ...verified, version: "0.4.1" }) },
      { stdout: line({ ...verified, sha512: HASH.slice(2) }) },
      { stdout: line({ ...verified, sha512: `${HASH}\n` }) },
      { stdout: line({ ...verified, sha512: [HASH] }) },
      { stdout: line({ ...verified, result: "yes" }) },
      { stdout: line({ result: "not-verified", reason: "constructor" }) },
      { stdout: line({ result: "unavailable", server: "toString", problem: "did not answer" }) },
      {
        stdout: line({
          result: "unavailable",
          server: "npm",
          problem: "connect http://user:hunter2@proxy.example:8080",
        }),
      },
    ];
    for (const result of broken) {
      const { check } = await rig(result);
      expect(await check.check("0.4.0", never), JSON.stringify(result)).toEqual({
        outcome: "unavailable",
        message: BROKEN,
      });
    }
  });

  it("says in its own words why a release is refused, or which server could not be read", async () => {
    const said = async (answer: unknown) =>
      (await rig({ stdout: line(answer) })).check.check("0.4.0", never);

    expect(await said({ result: "not-verified", reason: "missing" })).toEqual({
      outcome: "not-verified",
      message: "npm has no statement of who built it",
    });
    expect(await said({ result: "not-verified", reason: "signer" })).toEqual({
      outcome: "not-verified",
      message: "its statement was not signed by Simlock's own release workflow",
    });
    const problem = "did not answer (ECONNREFUSED)";
    expect(await said({ result: "unavailable", server: "npm", problem })).toEqual({
      outcome: "unavailable",
      message: `registry.npmjs.org ${problem}`,
    });
    expect(await said({ result: "unavailable", server: "sigstore", problem })).toEqual({
      outcome: "unavailable",
      message: `tuf-repo-cdn.sigstore.dev ${problem}`,
    });
  });

  it("answers within 20 seconds, though its process does not end when it is killed, and at once when it is stopped", async () => {
    const timedOut = await rig({ code: null, endedBy: "timeout" });
    expect(await timedOut.check.check("0.4.0", never)).toEqual({
      outcome: "unavailable",
      message: LATE,
    });
    expect(timedOut.runner.calls[0]?.options.timeoutMs).toBeLessThan(20_000);

    const stuck = await rig("hangs", { ignoresSigterm: true });
    const late = stuck.check.check("0.4.0", never);
    await expect.poll(() => stuck.runner.calls.length).toBe(1);
    stuck.clock.advance(20_000);
    expect(await late).toEqual({ outcome: "unavailable", message: LATE });

    const stop = new AbortController();
    const stopped = await rig("hangs");
    const answer = stopped.check.check("0.4.0", stop.signal);
    await expect.poll(() => stopped.runner.calls.length).toBe(1);
    expect(stopped.runner.calls[0]?.options).toMatchObject({ stop: stop.signal });
    stop.abort();
    expect(await answer).toMatchObject({ outcome: "unavailable" });
    onTestFinished(() => {
      for (const { handles } of [stuck.runner, stopped.runner]) handles[0]?.kill("SIGKILL");
    });
  });
});

describe("the libraries of the check", () => {
  it("are imported by the check's own process alone, and no file of the daemon, the CLI or the MCP server imports that process", () => {
    const sources = sourceFilesRecursive(srcDir)
      .map((file) => ({
        path: relative(srcDir, file).replaceAll("\\", "/"),
        imports: codeImportSpecifiers(readFileSync(file, "utf8")),
      }))
      .filter(({ path }) => !path.includes(".test."));
    const importing = (what: RegExp) =>
      sources.filter(({ imports }) => imports.some((name) => what.test(name))).map((s) => s.path);
    const folder = "ports/service/release-check";

    expect(importing(/^(@sigstore\/.*|sigstore|make-fetch-happen)$/).sort()).toEqual([
      `${folder}/main.ts`,
      `${folder}/statement.ts`,
    ]);
    const reaching = importing(/(^|\/)(release-check\/(main|start|statement)|statement)\.js$/);
    expect(reaching).toEqual([`${folder}/main.ts`]);
  });
});

describe("checkEnvironment", () => {
  it("renames npm's proxy and certificate settings for the library and Node, which win over the environment's, and leaves the environment's where npm has none", () => {
    const outside = { HTTPS_PROXY: "http://env:1", NO_PROXY: "env.example", HOME: "/home/a" };
    const none = { ...outside, npm_config_noproxy: "", npm_config_cafile: "" };
    expect(checkEnvironment(none)).toEqual(none);

    const set = {
      ...outside,
      npm_config_https_proxy: "http://user:secret@npm:1",
      npm_config_proxy: "http://plain:1",
      npm_config_noproxy: "npm.example",
      npm_config_cafile: "/ca.pem",
    };
    const { HTTPS_PROXY: _proxy, NO_PROXY: _none, ...kept } = set;
    expect(checkEnvironment(set)).toEqual({
      ...kept,
      https_proxy: "http://user:secret@npm:1",
      no_proxy: "npm.example",
      NODE_EXTRA_CA_CERTS: "/ca.pem",
    });

    // why: npm joins a list written as `noproxy[]=` lines with blank lines, and the library splits at commas only.
    expect(
      checkEnvironment({ npm_config_noproxy: "a.example\n\nb.example, c.example" }),
    ).toMatchObject({ no_proxy: "a.example,b.example,c.example" });
    expect(checkEnvironment({ npm_config_proxy: "http://plain:1" })).toMatchObject({
      https_proxy: "http://plain:1",
    });
  });
});
