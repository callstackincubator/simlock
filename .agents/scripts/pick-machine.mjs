#!/usr/bin/env node
// Says which machine each new delivery thread starts on, so the load rule is one tested place and
// no prompt holds a machine's id.
//
//   node .agents/scripts/pick-machine.mjs --local <environmentId> [--starts <n>] [--hardware] < machines.json
//   node .agents/scripts/device-host.mjs <environmentId> <projectId>
// --hardware offers one slot. If no local opt-in, a probe: line names a linked candidate.
// Run device-host.mjs there, put its JSON in that machine's hostProbe field and retry. The host
// checks again before reserving. No attended override, machine name or manual role flag.
//
// Optional deliveryLimit is the agreed simultaneous delivery count for that environment.
// Zero blocks new starts. A missing limit uses the default of two.
// Optional availability: available (default), draining, reserved or offline. Only available starts.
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
// its delivery limit, has under MIN_DISK_GB free (the slow lane needs the disk), or reports any
// pressure but `none`. Exit 0 either way; 2 on input it cannot read.
import { readFileSync } from "node:fs";
import { optedIn } from "./device-host.mjs";
import { parseArgs } from "node:util";

const DEFAULT_DELIVERIES = 2;
const MIN_DISK_GB = 15;
const PROBE_TTL_MS = 5 * 60_000;

function linkedOptIn({ environmentId, projectId, hostProbe }) {
  if (!hostProbe || hostProbe.environmentId !== environmentId || hostProbe.projectId !== projectId)
    return null;
  const age = Date.now() - hostProbe.checkedAt;
  if (!Number.isSafeInteger(hostProbe.checkedAt) || Math.abs(age) > PROBE_TTL_MS) return null;
  return hostProbe.eligible === true;
}

function discover(machines, local, hardware) {
  const here = machines.filter((m) => m.environmentId === local);
  if (hardware && (!local || here.length !== 1))
    throw new Error("supply --local with one matching environment");
  for (const m of machines)
    m.spare = local && m.environmentId === local ? optedIn() : linkedOptIn(m);
  if (hardware && machines.filter((m) => m.spare).length > 1)
    throw new Error("multiple device opt-ins; designate only one spare");
}

function requestProbes(machines) {
  if (machines.some((m) => m.spare)) return;
  for (const m of machines)
    if (m.spare === null && !held(m, false))
      console.log(`probe: ${m.environmentId} ${m.projectId}`);
}

function held(m, hardware) {
  if (m.availability !== undefined && m.availability !== "available")
    return "machine " + m.availability;
  if (hardware && !m.spare) return "no confirmed device opt-in";
  if (!m.reachable) return "not reachable";
  if (!m.projectId) return "no project for this repository";
  return loadReason(m);
}

function loadReason(m) {
  if (!Number.isFinite(m.machine?.diskFreeGb)) return "no load report";
  if (m.deliveries >= m.deliveryLimit) return `runs ${m.deliveries} deliveries`;
  if (m.machine.diskFreeGb < MIN_DISK_GB) return `${m.machine.diskFreeGb} GiB of disk free`;
  const pressed = Object.entries(m.machine.pressure ?? {}).find(([, level]) => level !== "none");
  return pressed === undefined ? null : `under ${pressed[0]} pressure (${pressed[1]})`;
}

// why: at equal load, preserve a possible linked spare before paying for a remote probe.
const priority = (m) => (m.spare === null ? 1 : Number(m.spare) * 2);
const lighter = (a, b) =>
  a.deliveries - b.deliveries ||
  priority(a) - priority(b) ||
  a.machine.cpuUsedPercent - b.machine.cpuUsedPercent ||
  b.machine.memoryAvailableGb - a.machine.memoryAvailableGb ||
  a.label.localeCompare(b.label);

function readMachine(input) {
  const { deliveries, deliveryLimit = DEFAULT_DELIVERIES } = input;
  if (![deliveries, deliveryLimit].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw new Error("supply nonnegative integer deliveries and deliveryLimit");
  return { ...input, deliveryLimit };
}

function main() {
  const { values } = parseArgs({
    options: {
      starts: { type: "string", default: "1" },
      hardware: { type: "boolean" },
      local: { type: "string" },
    },
  });
  const starts = Number(values.starts);
  let machines;
  try {
    machines = JSON.parse(readFileSync(0, "utf8")).machines.map(readMachine);
    discover(machines, values.local, values.hardware);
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
  if (values.hardware) requestProbes(machines);
  for (const m of machines) console.log(`none: ${m.label} — ${held(m, values.hardware) ?? "free"}`);
}

main();
