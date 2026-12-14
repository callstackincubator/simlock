import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const sources = resolve(import.meta.dirname, "jail");
const onMac = process.platform === "darwin";
const children: ChildProcess[] = [];
let workFolder = "";
let program = "";

// why: `check` is the Swift program the sandboxed boot's verdict rests on (ADR 0103 section 2, I15), so these cases run the real one, built for this Mac, against real processes: the TypeScript boot tests only stub its exit code.
beforeAll(() => {
  if (!onMac) return;
  workFolder = mkdtempSync(join(tmpdir(), "simlock-jail-check-"));
  program = join(workFolder, "simlock-jail");
  const built = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-O",
      "-module-name",
      "SimlockJail",
      "-import-objc-header",
      join(sources, "private.h"),
      "-lsandbox",
      join(sources, "main.swift"),
      "-o",
      program,
    ],
    { encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(`simlock-jail did not build: ${built.stderr}`);
}, 120_000);

afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  if (workFolder !== "") rmSync(workFolder, { force: true, recursive: true });
});

/** why: a process already under a sandbox when it prints `ready`, since the shell is sandboxed before it runs. */
async function sandboxedProcess(): Promise<number> {
  const child = spawn(
    "/usr/bin/sandbox-exec",
    ["-p", "(version 1)(allow default)", "/bin/sh", "-c", "echo ready; exec sleep 60"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  children.push(child);
  await new Promise<void>((done, fail) => {
    child.stdout.once("data", () => done());
    child.once("error", fail);
  });
  return child.pid ?? 0;
}

function freeProcess(): number {
  const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  children.push(child);
  return child.pid ?? 0;
}

async function goneProcess(): Promise<number> {
  const child = spawn("/usr/bin/true", [], { stdio: "ignore" });
  await new Promise<void>((done) => child.once("exit", () => done()));
  return child.pid ?? 0;
}

function check(...pids: readonly number[]): { code: number | null; stderr: string } {
  const run = spawnSync(program, ["check", ...pids.map(String)], { encoding: "utf8" });
  return { code: run.status, stderr: run.stderr.trim() };
}

describe.skipIf(process.platform !== "darwin")(
  "simlock-jail check (ADR 0103 section 2, I15)",
  () => {
    // why: the case starts real sandboxed and free processes and waits for each to run, which on a loaded Mac takes longer than the lane's 20 s.
    it("exits 0 when every live process is sandboxed, skips a process gone after the root, and exits 1 for a free process or a gone root", async () => {
      const sandboxed = await sandboxedProcess();
      const free = freeProcess();
      const gone = await goneProcess();

      expect(check(sandboxed)).toEqual({ code: 0, stderr: "" });
      expect(check(sandboxed, gone)).toEqual({ code: 0, stderr: "" });
      expect(check(sandboxed, free)).toEqual({
        code: 1,
        stderr: `simlock-jail: not sandboxed: ${String(free)}`,
      });
      expect(check(gone, sandboxed)).toEqual({
        code: 1,
        stderr: `simlock-jail: no process ${String(gone)}`,
      });
    }, 30_000);
  },
);
