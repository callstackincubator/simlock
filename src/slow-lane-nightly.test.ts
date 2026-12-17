import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "slow-lane-nightly.mjs",
);
// why: the nightly starts the lane script by path, which Windows cannot run without a shell.
const unix = it.skipIf(process.platform === "win32");

const FOLD = "e2e/slow-ios-foldable.test.ts";
const FOLD_TEST = "iOS foldable > a viewer of a leased Duo sees the cover folded";
const SMOKE = "e2e/slow-android-smoke.test.ts";

function night() {
  const dir = mkdtempSync(join(tmpdir(), "slow-nightly-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const calls = join(dir, "gh-calls.txt");
  writeFileSync(calls, "");
  const env = {
    ...process.env,
    ...fakeCommandEnv(bin),
    SIMLOCK_SLOW_TOOLS: join(dir, "tools"),
    SIMLOCK_SLOW_LOCK: join(dir, "lane.lock"),
    SIMLOCK_DEVICE_HOST: "spare",
    SIMLOCK_SLOW_TMP: join(dir, "lane"),
  };
  const run = (cwd: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    return { ...result, stdout: result.stdout.replaceAll("\r\n", "\n") };
  };
  return { dir, bin, calls, env, run, known: join(dir, "tools", "nightly", "known.json") };
}

// why: a stand-in for gh that answers the open-issue search with `issues` and records each call.
function fakeGh(bin: string, calls: string, issues: unknown[]): void {
  writeFakeCommand(
    bin,
    "gh",
    [
      "#!/usr/bin/env node",
      'const { appendFileSync } = require("node:fs");',
      `appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");`,
      `if (process.argv[3] === "list") console.log(${JSON.stringify(JSON.stringify(issues))});`,
      'else console.log("https://github.com/o/r/issues/1960");',
      "",
    ].join("\n"),
  );
}

// why: two files' logs as the lane writes them: one failed test, one Android test skipped on a host without Android.
function twoFileNight(dir: string): string {
  const fold = join(dir, "fold.log");
  writeFileSync(
    fold,
    [
      `2026-11-29T02:10:00.000Z SLOW START ${FOLD} > ${FOLD_TEST}`,
      `2026-11-29T02:12:00.000Z SLOW END failed 120s ${FOLD} > ${FOLD_TEST}`,
      "2026-11-29T02:12:00.000Z SLOW ERROR expected { height: 720 } to match object { height: 506 }",
      "",
    ].join("\n"),
  );
  const smoke = join(dir, "smoke.log");
  writeFileSync(
    smoke,
    [
      `2026-11-29T02:00:00.000Z SLOW ARGS ["${SMOKE}"]`,
      "2026-11-29T02:00:00.000Z SLOW PLATFORM android missing: no emulator and adb on PATH or under ANDROID_HOME",
      `2026-11-29T02:00:01.000Z SLOW END skipped 0s ${SMOKE} > Android smoke > boots a real emulator`,
      "",
    ].join("\n"),
  );
  const state = join(dir, "2026-11-29T0200.json");
  writeFileSync(
    state,
    JSON.stringify({
      commit: "3e2b72a1ceaf65e6d4cc13f0a9269daa72d39a9f",
      worktree: dir,
      files: [
        { file: SMOKE, log: smoke, status: "exit 0", minutes: 1 },
        { file: FOLD, log: fold, status: "exit 1", minutes: 3 },
        { file: "e2e/slow-ios-input.test.ts", status: "the lane was busy" },
      ],
    }),
  );
  return state;
}

function repo(dir: string, files: Record<string, string>): string {
  const root = join(dir, "repo");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    if (path.endsWith(".sh")) chmodSync(join(root, path), 0o755);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

describe("slow-lane-nightly.mjs", () => {
  it("matches nightly journeys by stable identity after a rename and reports a lost pass", () => {
    const { dir, run } = night();
    const log = join(dir, "sample.log");
    const state = join(dir, "night.json");
    const record = (result: string, name: string) => {
      writeFileSync(
        log,
        `2026-11-29T02:10:00.000Z SLOW END ${result} 1s ${SMOKE} > [journey:android-lease] ${name}\n`,
      );
      writeFileSync(
        state,
        JSON.stringify({
          commit: "abc",
          files: [{ file: SMOKE, log, status: "exit 0" }],
          contract: { status: "passed", changed: [] },
        }),
      );
    };
    record("passed", "acquire");
    expect(run(dir, "report", state, "--accept").status).toBe(0);
    record("skipped", "acquire and release");
    expect(run(dir, "report", state).stdout).toContain("lost: android-lease skipped");
  });
  it("plan lists every slow file on origin/main but the phone ones, in name order, and that the driver contract is not run while its test is missing", () => {
    const { dir, run } = night();
    const root = repo(dir, {
      "e2e/slow-ios-smoke.test.ts": 'describe("x", { tags: ["slow"] }, () => {});',
      "e2e/slow-android-smoke.test.ts": 'describe("x", { tags: ["slow", "android"] }, () => {});',
      "e2e/slow-ios-physical.test.ts":
        'describe("x", { tags: ["slow", "ios", "physical"] }, () => {});',
      "e2e/lease.test.ts": "",
    });

    const result = run(root, "plan");

    expect(result.stdout).toMatch(
      /^would run at origin\/main [0-9a-f]{40}, in a detached worktree, 2 files, one lane run each, in this order:\n {2}1\. scripts\/slow-e2e\.sh e2e\/slow-android-smoke\.test\.ts\n {2}2\. scripts\/slow-e2e\.sh e2e\/slow-ios-smoke\.test\.ts\nthen not run: driver contract: src\/drivers\/driver-contract-real\.test\.ts is not on main yet\n$/,
    );
  });

  it("report without --apply prints the issue it would open for each failed test and every not-run reason, and writes nothing", () => {
    const { dir, bin, calls, known, run } = night();
    fakeGh(bin, calls, []);
    const state = twoFileNight(dir);

    const result = run(dir, "report", state);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `would open: slow lane on main: slow-ios-foldable.test.ts "a viewer of a leased Duo sees the cover folded" fails\n### What happened\n\nThe nightly slow-lane run on \`main\` at \`3e2b72a1c\` (2026-11-29) failed ${FOLD} > ${FOLD_TEST}:\n\n\`\`\`\nexpected { height: 720 } to match object { height: 506 }\n\`\`\``,
    );
    expect(result.stdout).toContain(
      `From a worktree at \`3e2b72a1c\`: \`scripts/slow-e2e.sh ${FOLD} -t '^iOS foldable > a viewer of a leased Duo sees the cover folded$' --bail=1\`.`,
    );
    expect(result.stdout).toContain(
      [
        `not run: android missing (no emulator and adb on PATH or under ANDROID_HOME): 1 test in ${SMOKE}`,
        "not run: the lane was busy: e2e/slow-ios-input.test.ts",
        `would write ${known}: 1 known tests`,
      ].join("\n"),
    );
    expect([readFileSync(calls, "utf8").split("\n")[0], existsSync(known)]).toEqual([
      'issue list --state open --search "slow lane on main" in:title --json number,body --limit 200',
      false,
    ]);
  });

  it("report --apply comments on the open issue for a test that still fails, opens one for a new failure, and writes the known list with their numbers", () => {
    const { dir, bin, calls, known, run } = night();
    const state = twoFileNight(dir);
    const other = join(dir, "other.log");
    writeFileSync(
      other,
      [
        `2026-11-29T03:00:00.000Z SLOW END failed 9s ${SMOKE} > Android smoke > two leases`,
        "2026-11-29T03:00:00.000Z SLOW ERROR lease failed",
        "",
      ].join("\n"),
    );
    const parsed = JSON.parse(readFileSync(state, "utf8")) as { files: object[] };
    parsed.files.push({ file: SMOKE, log: other, status: "exit 1" });
    writeFileSync(state, JSON.stringify(parsed));
    fakeGh(bin, calls, [
      { number: 1955, body: `old text\n<!-- slow-nightly: ${FOLD} > ${FOLD_TEST} -->\n` },
    ]);

    const result = run(dir, "report", state, "--apply");

    expect(result.status).toBe(0);
    const gh = readFileSync(calls, "utf8").trim().split("\n");
    expect(gh.slice(1).map((line) => line.replace(/ \S+\.md$/, " <body>"))).toEqual([
      "issue comment 1955 --body-file <body>",
      'issue create --title slow lane on main: slow-android-smoke.test.ts "two leases" fails --label bug:new --body-file <body>',
    ]);
    const list = JSON.parse(readFileSync(known, "utf8")) as { tests: object[] };
    expect(list.tests).toEqual([
      expect.objectContaining({ file: FOLD, name: FOLD_TEST, issue: 1955 }),
      expect.objectContaining({ file: SMOKE, name: "Android smoke > two leases", issue: 1960 }),
    ]);
  });

  unix("start exits 75 and makes nothing when a slow-lane run holds the lane", () => {
    const { dir, run } = night();
    const root = repo(dir, {
      "scripts/slow-e2e.sh": "#!/bin/sh\necho 'running: pid 4242, log /tmp/x.log'\n",
    });

    const result = run(root, "start");

    expect([result.status, result.stderr]).toEqual([
      75,
      "busy: a slow-lane run holds the lane; the nightly run does not start\n",
    ]);
    expect(existsSync(join(dir, "tools"))).toBe(false);
  });

  unix(
    "after the files, the driver contract runs under the lane lock, frees it, and the report names the recordings that changed",
    () => {
      const { dir, bin, calls, env, run } = night();
      fakeGh(bin, calls, []);
      const root = repo(dir, {
        "scripts/slow-e2e.sh": "#!/bin/sh\n",
        "src/drivers/driver-contract-real.test.ts": "",
        "src/drivers/recordings/simctl.json": "{}\n",
      });
      const seen = join(dir, "pnpm-calls.txt");
      const lane = join(dirname(SCRIPT), "../../scripts/slow-e2e.sh");
      writeFakeCommand(
        bin,
        "pnpm",
        [
          "#!/bin/sh",
          `"${lane}" verify nightly || exit 1`,
          `echo "$SIMLOCK_RECORD_TOOLS $(cat "${env.SIMLOCK_SLOW_LOCK}/pid") $*" >> "${seen}"`,
          'echo "{\\"changed\\": true}" > src/drivers/recordings/simctl.json',
          "",
        ].join("\n"),
      );
      const state = join(dir, "2026-11-29T0200.json");
      writeFileSync(state, JSON.stringify({ commit: "abc", worktree: root, files: [] }));

      const result = run(root, "run", state);

      expect(result.stdout).toContain("driver contract: passed");
      const pid = readFileSync(seen, "utf8").split(" ")[1];
      expect(readFileSync(seen, "utf8").replaceAll(` ${pid} `, " <pid> ")).toBe(
        [
          "src/drivers/recordings <pid> exec vitest run --project unit --tags-filter=slow src/drivers/driver-contract-real.test.ts",
          "src/drivers/recordings <pid> exec vitest run --project unit src/drivers/record-tools.test.ts",
          " <pid> run test:recording-diff",
          "",
        ].join("\n"),
      );
      expect(existsSync(env.SIMLOCK_SLOW_LOCK)).toBe(false);
      expect(result.stdout).toContain(
        `recordings changed: src/drivers/recordings/simctl.json (diff ${join(dir, "2026-11-29T0200-contract.log")}.diff)`,
      );
    },
  );

  unix("the driver contract is not run while a slow-lane run holds the lock", () => {
    const { dir, bin, calls, env, run } = night();
    fakeGh(bin, calls, []);
    const root = repo(dir, {
      "scripts/slow-e2e.sh": "#!/bin/sh\n",
      "src/drivers/driver-contract-real.test.ts": "",
    });
    mkdirSync(env.SIMLOCK_SLOW_LOCK);
    writeFileSync(join(env.SIMLOCK_SLOW_LOCK, "pid"), String(process.pid));
    const state = join(dir, "2026-11-29T0200.json");
    writeFileSync(state, JSON.stringify({ commit: "abc", worktree: root, files: [] }));

    const result = run(root, "run", state);

    expect(result.stdout).toContain("not run: driver contract: the lane was busy\n");
    expect(readFileSync(join(env.SIMLOCK_SLOW_LOCK, "pid"), "utf8")).toBe(String(process.pid));
  });
  unix(
    "after the night the prepared worktree is removed from the main checkout and the lane is cleaned",
    () => {
      const { dir, bin, calls, run } = night();
      fakeGh(bin, calls, []);
      const lane = join(dir, "lane-calls.txt");
      const main = repo(dir, { "scripts/slow-e2e.sh": `#!/bin/sh\necho "$*" >> "${lane}"\n` });
      const worktree = join(dir, "night");
      execFileSync("git", ["worktree", "add", "-q", "--detach", worktree], { cwd: main });
      const state = join(dir, "2026-11-29T0200.json");
      writeFileSync(state, JSON.stringify({ commit: "abc", main, worktree, files: [] }));

      const result = run(worktree, "run", state);

      expect(result.stdout).toContain(`removed ${worktree}\n`);
      expect(existsSync(worktree)).toBe(false);
      expect(
        execFileSync("git", ["worktree", "list"], { cwd: main, encoding: "utf8" }),
      ).not.toContain(worktree);
      expect(readFileSync(lane, "utf8")).toBe("clean\n");
    },
  );

  unix(
    "a gh call that fails costs that test's issue only: the known list is written, the lane cleaned, the worktree removed, and the exit is 1",
    () => {
      const { dir, bin, known, run } = night();
      writeFakeCommand(
        bin,
        "gh",
        '#!/bin/sh\nif [ "$2" = list ]; then echo "[]"; exit 0; fi\necho "HTTP 502" >&2\nexit 1\n',
      );
      const lane = join(dir, "lane-calls.txt");
      const main = repo(dir, { "scripts/slow-e2e.sh": `#!/bin/sh\necho "$*" >> "${lane}"\n` });
      const worktree = join(dir, "night");
      execFileSync("git", ["worktree", "add", "-q", "--detach", worktree], { cwd: main });
      const state = twoFileNight(dir);
      const parsed = JSON.parse(readFileSync(state, "utf8")) as Record<string, unknown>;
      writeFileSync(state, JSON.stringify({ ...parsed, main, worktree }));

      const result = run(worktree, "run", state, "--apply");

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`gh failed for ${FOLD} > ${FOLD_TEST}: `);
      expect(JSON.parse(readFileSync(known, "utf8"))).toMatchObject({
        tests: [{ file: FOLD, name: FOLD_TEST, issue: null }],
      });
      expect([readFileSync(lane, "utf8"), existsSync(worktree)]).toEqual(["clean\n", false]);
    },
  );
  it("a run that failed outside any test gets an issue keyed by its file, one per file, and no known-list entry", () => {
    const { dir, bin, calls, known, run } = night();
    fakeGh(bin, calls, []);
    const files = ["e2e/slow-ios-smoke.test.ts", "e2e/slow-android-smoke.test.ts"].map(
      (file, i) => {
        const log = join(dir, `run-${i}.log`);
        writeFileSync(
          log,
          `2026-11-29T02:00:00.000Z SLOW ARGS ["${file}"]\nError: Cannot find module dist/cli/main.js\n`,
        );
        writeFileSync(`${log}.exit`, "1\n");
        return { file, log, status: "exit 1" };
      },
    );
    const state = join(dir, "2026-11-29T0200.json");
    writeFileSync(
      state,
      JSON.stringify({ commit: "3e2b72a1ceaf65e6d4cc13f0a9269daa72d39a9f", worktree: dir, files }),
    );

    const result = run(dir, "report", state, "--apply");

    expect(result.stdout).toContain("<!-- slow-nightly: the run of e2e/slow-ios-smoke.test.ts -->");
    expect(result.stdout).toContain(
      "The run failed outside any test, so the known list does not carry it: on a PR, `scripts/slow-e2e.sh triage` sorts such a failure by a rerun at the merge base.",
    );
    expect(result.stdout).not.toContain("classes this test `base`");
    expect(result.stdout).toContain(
      "<!-- slow-nightly: the run of e2e/slow-android-smoke.test.ts -->",
    );
    expect(
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("issue create")),
    ).toHaveLength(2);
    expect(JSON.parse(readFileSync(known, "utf8"))).toMatchObject({ tests: [] });
  });
});
