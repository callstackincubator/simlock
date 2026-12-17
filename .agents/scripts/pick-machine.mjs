#!/usr/bin/env node
// Says which machine each new delivery thread starts on, so the load rule is one tested place and
// no prompt holds a machine's id.
//
//   node .agents/scripts/pick-machine.mjs [--starts <n>] [--hardware] < machines.json
// --hardware requires deviceHost: "spare" and offers one slot. The host checks its own
// opt-in and takes the actual reservation. Prefer ordinary hosts for other work at equal load.
//
// stdin: `{ "machines": [{ label, environmentId, projectId, reachable, deliveries, machine }] }`,
// one entry per machine T3 Code knows: this one and each linked one. `projectId` is that
// machine's project for this repository (null when it has none), `deliveries` how many of its
// running threads have a title starting `[Delivery`, and `machine` what T3 Code's environment
// read answers under that key (`pressure`, `cpuUsedPercent`, `memoryAvailableGb`, `diskFreeGb`).
// The `dispatch` skill says which tool gives each.
//
// The first line is `pick-machine: <k> of <n> can start`. Then one `start <i>: <label>
// <environmentId> <projectId>` per start that found a machine, and, when one did not, a `none:
// <label> — <why>` line per machine that takes no more. A start goes to the machine with the
// fewest deliveries (the ones this run just gave it count), preserving the spare on ties, then the least busy processor, then
// the most free memory. A machine takes none when it is not reachable, has no project, runs
// MAX_DELIVERIES, has under MIN_DISK_GB free (the slow lane needs the disk), or reports any
// pressure but `none`. Exit 0 either way; 2 on input it cannot read.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const MAX_DELIVERIES = 2;
const MIN_DISK_GB = 15;

function held(m, hardware) {
  if (hardware && m.deviceHost !== "spare") return "not the designated spare";
  if (!m.reachable) return "not reachable";
  if (!m.projectId) return "no project for this repository";
  if (m.deliveries >= MAX_DELIVERIES) return `runs ${m.deliveries} deliveries`;
  if (m.machine.diskFreeGb < MIN_DISK_GB) return `${m.machine.diskFreeGb} GiB of disk free`;
  const pressed = Object.entries(m.machine.pressure ?? {}).find(([, level]) => level !== "none");
  return pressed === undefined ? null : `under ${pressed[0]} pressure (${pressed[1]})`;
}

const lighter = (a, b) =>
  a.deliveries - b.deliveries ||
  Number(a.deviceHost === "spare") - Number(b.deviceHost === "spare") ||
  a.machine.cpuUsedPercent - b.machine.cpuUsedPercent ||
  b.machine.memoryAvailableGb - a.machine.memoryAvailableGb ||
  a.label.localeCompare(b.label);

function main() {
  const { values } = parseArgs({
    options: { starts: { type: "string", default: "1" }, hardware: { type: "boolean" } },
  });
  const starts = Number(values.starts);
  let machines;
  try {
    machines = JSON.parse(readFileSync(0, "utf8")).machines.map((m) => ({ ...m }));
  } catch (error) {
    process.stderr.write(`pick-machine: cannot read the machines on stdin: ${error.message}\n`);
    process.exit(2);
  }
  const given = [];
  for (let i = 1; i <= starts; i++) {
    const free = machines.filter((m) => held(m, values.hardware) === null).sort(lighter)[0];
    if (free === undefined) break;
    free.deliveries += 1;
    given.push(`start ${i}: ${free.label} ${free.environmentId} ${free.projectId}`);
    if (values.hardware) break;
  }
  console.log(`pick-machine: ${given.length} of ${starts} can start`);
  for (const line of given) console.log(line);
  if (given.length === starts) return;
  for (const m of machines) console.log(`none: ${m.label} — ${held(m, values.hardware) ?? "free"}`);
}

main();
