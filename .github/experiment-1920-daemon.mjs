import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { adb, bootProperty, devices, endLeftovers, makeTools } from "./experiment-1920-android.mjs";
import {
  ANDROID,
  accepts,
  alive,
  hostFacts,
  listener,
  named,
  ps,
  run,
  taskkill,
  text,
  until,
  windows,
} from "./experiment-1920-host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "e1920d-"));
const home = join(tmp, "work", "home");
const LOG = join(home, "daemon.log");
const CLI = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./experiment-1920-preload.cjs", import.meta.url));
const TIMES = join(tmp, "times");
const DIRECT = process.env.E1920_MODE === "direct";
const preload = {
  NODE_OPTIONS: `--require "${PRELOAD.replaceAll("\\", "/")}"`,
  E1920_TIMES: TIMES,
};
const env = {
  ...process.env,
  SIMLOCK_HOME: home,
  SIMLOCK_AGENT_ID: "e1920",
  ...(DIRECT ? preload : {}),
};
const results = [];
let calls = 0;

function say(line) {
  console.log(line);
  results.push(line);
}

function simlock(args, timeout = 90_000, extra = {}) {
  calls += 1;
  const out = join(tmp, `${calls}.out`);
  const err = join(tmp, `${calls}.err`);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...env, ...extra },
    stdio: ["ignore", openSync(out, "w"), openSync(err, "w")],
    timeout,
  });
  return { code: r.status ?? r.error?.code, ms: Date.now() - t0, out: text(out), err: text(err) };
}

const brief = (r) => `exit=${r.code} ${r.ms}ms ${r.err.trim().slice(0, 400)}`;

const json = (s) => {
  try {
    return JSON.parse(s.trim().split("\n").at(-1));
  } catch {
    return undefined;
  }
};

const pick = (o, ...keys) =>
  Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

function status() {
  const r = simlock(["status", "--json"]);
  const s = json(r.out);
  const device = (d) => pick(d, "id", "model", "state", "osVersion");
  const lease = (l) => pick(l, "id", "leaseId", "deviceId", "state", "ttlDeadline");
  const view = {
    keys: Object.keys(s ?? {}).join(),
    devices: s?.devices?.map(device),
    leases: s?.leases?.map(lease),
  };
  return s === undefined ? brief(r) : JSON.stringify(view);
}

const daemonPids = () =>
  named("node")
    .filter((p) => /dist[\\/]daemon[\\/]main\.js/.test(String(p.CommandLine)))
    .map((p) => p.ProcessId);

const ours = (p) =>
  !p.Name.startsWith("crashpad") &&
  (p.Name !== "conhost.exe" || String(p.CommandLine).includes("--headless"));
const ids = () =>
  named(...ANDROID)
    .filter(ours)
    .map((p) => `${p.Name}:${p.ProcessId}@${p.Created}`)
    .sort();

const bad = /still being opened|HeadlessStdin|adb server unavailable|Skipped|stdin pipe/i;

function newLog(from, filter = bad) {
  const lines = text(LOG).slice(from).split("\n");
  return lines.filter((l) => filter.test(l)).map((l) => l.slice(0, 400));
}

const driverLines = /Skipped|unavailable|driver|adb|adopt|reattach|"level":"(warn|error)"/i;

function showLog(from) {
  for (const l of newLog(from, driverLines).slice(-25)) console.log(`    log ${l}`);
}

const stopped = () => until(() => daemonPids().length === 0, 40_000, 250);

async function startOnce(extra) {
  const from = text(LOG).length;
  const r = simlock(["daemon", "start"], 120_000, extra);
  await until(async () => (await accepts(5038)) === "accepts", 3000);
  return { from, r };
}

async function coldStart(i, extra = {}) {
  const { from, r } = await startOnce(extra);
  const owner = listener(5038);
  const found = newLog(from);
  const stop = simlock(["daemon", "stop"], 60_000);
  const ms = await stopped();
  const left = ids();
  say(
    `6 cold start ${i}: start ${brief(r)} | 5038 owner=${owner} | bad log lines=${found.length} ${found.join(" ")} | stop exit=${stop.code} gone in ${ms}ms, adb alive=${alive(owner)} left=${left.join(" ")}`,
  );
}

async function sampleWithoutDaemon(before) {
  const lost = new Set();
  const t0 = Date.now();
  while (Date.now() - t0 < 20_000) {
    const now = new Set(ids());
    for (const p of before) if (!now.has(p)) lost.add(p);
  }
  return `20 s without a daemon, lost: [${[...lost].join(" ")}]`;
}

const endDaemon = {
  stop: () => console.log(`stop ${brief(simlock(["daemon", "stop"], 60_000))}`),
  kill: () => {
    for (const p of daemonPids()) console.log(taskkill("/F", "/PID", String(p)));
  },
};

function adbSees(when, serial) {
  console.log(`  ${when} devices ${devices().replace(/\s+/g, " ")}`);
  const ask = (...args) =>
    run(adb, ["-P", "5038", "-s", serial, ...args], { timeout: 10_000 }).replace(/\s+/g, " ");
  const t0 = Date.now();
  console.log(`  ${when} name ${ask("shell", "getprop ro.boot.qemu.avd_name")}`);
  console.log(`  ${when} path ${ask("emu", "avd", "path")} both in ${Date.now() - t0}ms`);
}

function showDebug(from) {
  for (const l of newLog(from, /"message":"process"|release|device/).slice(0, 60))
    console.log(`    log ${l}`);
}

async function restart([name, how]) {
  console.log(`\n=== ${name}`);
  const lease = leaseDevice();
  say(`${name} lease granted=${lease.ok} serial=${lease.serial}; ${status()}`);
  await sleep(45_000);
  console.log(`new windows ${JSON.stringify(windows().filter((w) => !firstWindows.includes(w)))}`);
  adbSees("before the end", lease.serial);
  const before = ids();
  console.log(`before ${before.join(" ")}\n${status()}`);
  const owner = listener(5038);
  endDaemon[how]();
  const ms = await stopped();
  const gap = await sampleWithoutDaemon(before);
  adbSees("without a daemon", lease.serial);
  const { from, r } = await startOnce();
  await sleep(3000);
  const gone = before.filter((p) => !ids().includes(p));
  const st = status();
  adbSees("after the start", lease.serial);
  showDebug(from);
  const renew = simlock(["lease", "renew", String(lease.id)]);
  console.log(`events ${simlock(["events", "--since", "10m"]).out.slice(-2500)}`);
  say(
    `${name} | daemon gone after ${ms}ms | ${gap} | kept ${before.length - gone.length}/${before.length} lost [${gone.join(" ")}] | 5038 owner ${owner} -> ${listener(5038)} | start ${brief(r)} | bad log lines ${newLog(from).length} | ${st} | renew exit=${renew.code} ${renew.err.slice(0, 200)} | getprop ${bootProperty(lease.serial)}`,
  );
  const released = simlock(["release", String(lease.id)]);
  await sleep(25_000);
  say(`${name} release ${brief(released)}; left: ${ids().join(" ")}`);
}

let firstWindows = [];

const config = {
  log: { level: "debug" },
  warmPool: { enabled: false },
  update: { check: false },
  capacity: { strategy: "fixed", config: { maxRunning: 1 } },
  diskPressure: { freeBytesThreshold: 0 },
  android: {
    bootTimeoutMs: 300_000,
    emulator: { headless: true, gpu: "swiftshader_indirect", audio: false, bootAnimation: false },
  },
};

const serialIn = (s) => /emulator-\d+/.exec(s)?.[0];

const leaseIdOf = (grant) => [grant.leaseId, grant.lease?.id, grant.id].find(Boolean);

function leaseDevice() {
  const args =
    "lease --platform android --os 30 --image-tag aosp_atd --detach --ttl 30m --timeout 14m";
  const from = text(LOG).length;
  const r = simlock(args.split(" "), 900_000);
  const grant = json(r.out) ?? {};
  const device = pick(grant.device, "id", "model", "state", "address", "osVersion");
  console.log(`lease ${brief(r)} keys=${Object.keys(grant)} ${JSON.stringify(device)}`);
  showLog(from);
  return { id: leaseIdOf(grant), serial: serialIn(r.out + devices()), ok: r.code === 0 };
}

async function leaseCases() {
  console.log("\n=== 6 lease");
  console.log(`daemon start ${brief((await startOnce()).r)}`);
  console.log(`doctor ${JSON.stringify(simlock(["doctor"]).out.slice(0, 1500))}`);
  console.log(`catalog ${simlock(["catalog"]).out.slice(0, 600)}`);
  firstWindows = windows();
  const order = [
    ["6a", "stop"],
    ["6b", "kill"],
    ["6a again", "stop"],
    ["6b again", "kill"],
  ];
  for (const spec of order) await restart(spec);
}

async function coldStarts() {
  for (let i = 1; i <= 2; i += 1) await coldStart(i);
  console.log(`times\n${text(TIMES)}`);
  console.log(`first log lines\n${text(LOG).slice(0, 3000)}`);
}

async function main() {
  hostFacts(adb);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  await coldStarts();
  console.log(ps('Get-PSDrive -PSProvider FileSystem | % { "$($_.Root) free $($_.Free)" }'));
  makeTools(tmp, join(tmp, "avd")).image();
  try {
    await leaseCases();
  } catch (e) {
    console.log(`lease error ${e.stack}`);
  }
  console.log("daemon.log tail, warnings and errors");
  for (const l of newLog(0, /"level":"(warn|error)"/).slice(-40)) console.log(`  ${l}`);
  for (const p of daemonPids()) taskkill("/F", "/T", "/PID", String(p));
  endLeftovers(home, "platform-tools", "emulator.exe");
  console.log(`\n=== SUMMARY\n${results.join("\n")}`);
}

await main();
process.exit(0);
