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

const brief = (t) => `${t.status} ${Math.round(t.duration ?? -1)}ms`;
const why = (t) => ((t.failureMessages ?? [])[0] ?? "").split("\n")[0].slice(0, 200);

function one(label, arm, args) {
  count += 1;
  const out = join(root, `ab-${count}.json`);
  const t0 = Date.now();
  const r = spawnSync(
    `pnpm exec vitest run --project unit ${FILE} ${args} --reporter=json --outputFile="${out}"`,
    { cwd: join(root, arm), shell: true, encoding: "utf8", timeout: 400_000 },
  );
  const wall = Date.now() - t0;
  const tests = report(out).filter((t) => t.status === "passed" || t.status === "failed");
  const target = tests.find((t) => t.title.startsWith(TEST));
  const failed = tests.filter((t) => t.status === "failed");
  console.log(`${label} ${arm} exit=${r.status} wall=${wall}ms target ${target && brief(target)}`);
  if (target === undefined) console.log(`  no result: ${`${r.stdout}${r.stderr}`.slice(-600)}`);
  for (const t of failed) console.log(`  FAILED ${t.title} ${brief(t)} ${why(t)}`);
  results.push({ label, arm, target: target && brief(target), failed: failed.length });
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

function main() {
  for (const arm of ARMS)
    console.log(run("git", ["-C", join(root, arm), "log", "-1", "--oneline"]));
  for (let i = 1; i <= 20; i += 1) for (const arm of ARMS) one("one test", arm, `-t "${TEST}"`);
  const whole = [ARMS[0], ARMS[2]];
  for (let i = 1; i <= 5; i += 1) for (const arm of whole) one("whole file", arm, "");
  summary();
}

main();
