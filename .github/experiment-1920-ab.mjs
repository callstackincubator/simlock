import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { named, run, show, text } from "./experiment-1920-host.mjs";

const root = String(process.env.AB_ROOT);
const ARMS = ["10d4e2e49", "83bc799ee", "cc0abbb5e"];
const FILE = "src/ports/windows-command.test.ts";
const TEST = "ends a detached killChildren child";
const results = [];
let count = 0;

const report = (file) => {
  try {
    return JSON.parse(text(file)).testResults.flatMap((f) => f.assertionResults);
  } catch {
    return [];
  }
};

const brief = (t) => `${t.status} ${Math.round(t.duration)}ms`;
const why = (t) => String(t.failureMessages).split("\n")[0].slice(0, 200);
const isFailed = (t) => t.status === "failed";

function one([label, arm, args]) {
  count += 1;
  const out = join(root, `ab-${count}.json`);
  const t0 = Date.now();
  const r = spawnSync(
    `pnpm exec vitest run --project unit ${args} --reporter=json --outputFile="${out}"`,
    { cwd: join(root, arm), shell: true, encoding: "utf8", timeout: 1_500_000 },
  );
  const tests = report(out);
  const target = tests.filter((t) => t.title.startsWith(TEST)).map(brief)[0];
  console.log(`${label} ${arm} exit=${r.status} wall=${Date.now() - t0}ms target ${target}`);
  if (target === undefined) console.log(`  no result: ${`${r.stdout}${r.stderr}`.slice(-600)}`);
  const failed = tests.filter(isFailed);
  for (const t of failed) console.log(`  FAILED ${t.title} ${brief(t)} ${why(t)}`);
  results.push({ label, arm, target, failed: failed.length });
  left();
}

function left() {
  const strays = named("conhost").filter((p) => /--headless/.test(String(p.CommandLine)));
  if (strays.length > 0) console.log(`  left running: ${strays.map(show).join(" ; ")}`);
}

function summary() {
  for (const label of ["one test", "whole file"])
    for (const arm of ARMS) {
      const of = results.filter((r) => r.label === label && r.arm === arm);
      const bad = of.filter((r) => !String(r.target).startsWith("passed"));
      console.log(`SUMMARY ${label} ${arm}: ${bad.length}/${of.length} target not passed`);
      console.log(`  ${of.map((r) => `${r.target} (${r.failed} failed)`).join(", ")}`);
    }
}

const FRESH = process.env.AB_FRESH;
const times = (n, runs) => Array.from({ length: n }, () => runs).flat();

function fresh() {
  one(["fresh VM, CI's shard 3 of 3", FRESH, "--shard=3/3"]);
  one(["then the file alone", FRESH, FILE]);
}

function main() {
  for (const arm of ARMS)
    console.log(run("git", ["-C", join(root, arm), "log", "-1", "--oneline"]));
  if (FRESH !== undefined) return fresh();
  const single = ARMS.map((arm) => ["one test", arm, `${FILE} -t "${TEST}"`]);
  const whole = ["10d4e2e49", "cc0abbb5e"].map((arm) => ["whole file", arm, FILE]);
  for (const spec of [...times(20, single), ...times(5, whole)]) one(spec);
  summary();
}

main();
