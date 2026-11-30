import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const cwd = join(String(process.env.AB_ROOT), String(process.env.AB_FRESH));
const out = join(cwd, "ab.json");
const r = spawnSync(
  `pnpm exec vitest run --project unit --shard=3/3 --reporter=json --outputFile="${out}"`,
  { cwd, shell: true, encoding: "utf8", timeout: 1_800_000, maxBuffer: 1 << 28 },
);
const tests = JSON.parse(readFileSync(out, "utf8")).testResults.flatMap((f) => f.assertionResults);
console.log(`AB exit=${r.status} tests=${tests.length}`);
const target = tests.filter((t) => t.title.startsWith("ends a detached killChildren child"));
const failed = tests.filter((t) => t.status === "failed");
for (const t of new Set([...target, ...failed]))
  console.log(
    `AB ${t.status} ${Math.round(t.duration)}ms ${t.title} :: ${String(t.failureMessages).replaceAll("\n", " ").slice(0, 900)}`,
  );
