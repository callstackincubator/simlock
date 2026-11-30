import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  accepts,
  alive,
  beats,
  hostFacts,
  jobs,
  listener,
  processes,
  run,
  show,
  size,
  taskkill,
  text,
  tree,
  until,
} from "./experiment-1920-host.mjs";

const CHILD = fileURLToPath(new URL("./experiment-1920-child.mjs", import.meta.url));
const ADB_SERVER = ["-P", "5038", "nodaemon", "server"];
const tmp = mkdtempSync(join(tmpdir(), "e1920-"));
let count = 0;

const startedPid = (c) => Number(/started pid=(\d+)/.exec(text(c.note))?.[1]);
const isTarget = (c, pid) => (p) => p.ProcessId !== pid || c.via.startsWith("direct");

function prepare(spec) {
  count += 1;
  const at = (s) => join(tmp, `${count}-${s}`);
  const paths = { note: at("note"), log: at("log"), go: at("go"), beat: at("beat") };
  const args = spec.args.map((a) => (a === "@beat" ? paths.beat : a));
  return { ...spec, ...paths, args, json: at("json"), hout: at("hout") };
}

function startHelper(c) {
  writeFileSync(c.json, JSON.stringify(c));
  const out = openSync(c.hout, "a");
  const h = spawn(process.execPath, [CHILD, "helper", c.json], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", out, out],
  });
  h.unref();
  return h.pid;
}

async function portState(c) {
  return c.port === undefined ? "" : ` port${c.port}=${await accepts(c.port)}`;
}

async function endHelper(c, helperPid) {
  if (c.end === "none") {
    console.log("helper left running");
    return;
  }
  if (c.end === "close") {
    writeFileSync(c.go, "");
    await until(() => /write end closed/.test(text(c.note)), 5000, 20);
    console.log(`helper alive=${alive(helperPid)} after closing the write end`);
    return;
  }
  if (c.end === "exit") writeFileSync(c.go, "");
  else console.log(`taskkill: ${taskkill("/F", "/PID", String(helperPid))}`);
  const ms = await until(() => !alive(helperPid), 8000, 20);
  console.log(`helper gone=${!alive(helperPid)} after ${ms}ms`);
}

async function sample(c, members) {
  const t0 = Date.now();
  const limit = c.sampleMs ?? 20_000;
  const state = async () => {
    const up = (p) => `${p.Name}:${p.ProcessId}=${alive(p.ProcessId) ? "up" : "GONE"}`;
    return members.map(up).join(" ") + (await portState(c));
  };
  const report = (s) =>
    console.log(`  +${Date.now() - t0}ms ${s} log=${size(c.log)} beats=${beats(c.beat)}`);
  let last = "";
  while (Date.now() - t0 < limit) {
    const s = await state();
    if (s !== last) report(s);
    last = s;
    await sleep(250);
  }
  report(await state());
}

function survival(c, pid, members) {
  const id = (p) => `${p.ProcessId} ${p.Created} ${p.Name}`;
  const ids = new Set(processes().map(id));
  const target = members.filter(isTarget(c, pid));
  const up = target.filter((p) => ids.has(id(p))).length;
  const wrapper = members.filter((p) => p.ProcessId === pid).some((p) => ids.has(id(p)));
  return `${up}/${target.length} program processes; pid Node saw ${wrapper ? "up" : "gone"}`;
}

async function measure(c, helperPid, pid) {
  await sleep(3000);
  if (c.ready !== undefined) console.log(`ready: ${await c.ready(pid, c)}`);
  const members = tree(processes(), pid);
  for (const p of members) console.log(`  tree ${show(p)}`);
  console.log(`  in a job: ${jobs([helperPid, ...members.map((p) => p.ProcessId)])}`);
  const before = `helperAlive=${alive(helperPid)} log=${size(c.log)} beats=${beats(c.beat)}`;
  console.log(`before end: ${before}${await portState(c)} notes=${JSON.stringify(text(c.note))}`);
  await endHelper(c, helperPid);
  await sample(c, members);
  const survived = survival(c, pid, members);
  if (c.after !== undefined) console.log(`after: ${await c.after(members, c)}`);
  const helperUp = alive(helperPid);
  console.log(`helper alive at the end=${helperUp} notes=${JSON.stringify(text(c.note))}`);
  return { started: members.some(isTarget(c, pid)), survived, members };
}

function evidence(c) {
  const log = text(c.log);
  console.log(`log head: ${JSON.stringify(log.slice(0, 300))}`);
  console.log(`log tail: ${JSON.stringify(log.slice(-300))}`);
  if (c.args.includes("hup")) console.log(`beat tail: ${JSON.stringify(text(c.beat).slice(-120))}`);
}

function cleanUp(c, pids) {
  for (const p of pids) taskkill("/F", "/T", "/PID", String(p));
  const owner = c.port === undefined ? 0 : listener(c.port);
  if (owner) taskkill("/F", "/PID", String(owner));
}

async function runCase(name, spec) {
  console.log(`\n=== ${name}`);
  const c = prepare(spec);
  const helperPid = startHelper(c);
  await until(() => !Number.isNaN(startedPid(c)), 15_000);
  const pid = startedPid(c);
  console.log(`helper pid=${helperPid}; child pid Node sees=${pid}; helperOut=${text(c.hout)}`);
  let result = { started: "error", survived: "error", members: [] };
  try {
    result = await measure(c, helperPid, pid);
  } catch (e) {
    console.log(`case error: ${e.stack}`);
  }
  evidence(c);
  const { started, survived, members } = result;
  console.log(`RESULT ${JSON.stringify({ name, started, survived })}`);
  cleanUp(c, [helperPid, ...members.map((m) => m.ProcessId)]);
  await sleep(1000);
  return { name, started, survived };
}

async function plainCases(go) {
  const node = { command: process.execPath, args: [CHILD, "plain", "@beat"] };
  const hup = { ...node, args: [...node.args, "hup"] };
  await go("2 plain, runner, helper stays", { ...node, via: "runner", end: "none" });
  for (const end of ["exit", "kill"]) {
    await go(`2 plain, runner, helper ${end}`, { ...node, via: "runner", end });
    await go(`2b plain logging signals, runner, helper ${end}`, { ...hup, via: "runner", end });
    await go(`2c plain, detached without conhost, helper ${end}`, { ...node, via: "direct", end });
  }
}

async function adbReady() {
  const ms = await until(async () => (await accepts(5038)) === "accepts", 15_000);
  return `port ${await accepts(5038)} after 3s+${ms}ms, owner pid ${listener(5038)}`;
}

const adbAfter = (adb) => (members) => {
  const owner = listener(5038);
  const ours = members.some((p) => p.ProcessId === owner && /adb/i.test(p.Name));
  if (!ours) return `owner of 5038=${owner}, not the adb started here: no client command run`;
  const answer = run(adb, ["-P", "5038", "devices"]);
  return `owner=${owner} devices: ${answer}; owner after=${listener(5038)}`;
};

async function adbCases(go, adb) {
  const server = {
    command: adb,
    args: ADB_SERVER,
    env: { ADB_EMU: "0", ADB_USB: "0", ADB_MDNS: "0", ANDROID_ADB_SERVER_PORT: "5038" },
    port: 5038,
    ready: adbReady,
    after: adbAfter(adb),
  };
  for (const end of ["none", "exit", "kill"])
    await go(`3 adb, runner, helper ${end}`, { ...server, via: "runner", end });
  for (const end of ["exit", "kill"])
    await go(`3b adb, detached without conhost, helper ${end}`, { ...server, via: "direct", end });
}

function table(results) {
  console.log("\n=== SUMMARY");
  for (const r of results) console.log(`${r.name} | started=${r.started} | survived=${r.survived}`);
}

function endLeftovers() {
  for (const n of [
    "qemu-system-x86_64",
    "qemu-system-x86_64-headless",
    "emulator",
    "netsimd",
    "adb",
  ])
    taskkill("/F", "/T", "/IM", `${n}.exe`);
  const ours = (x) => String(x.CommandLine).includes("experiment-1920-child.mjs");
  for (const p of processes().filter(ours)) {
    console.log(`  left at the end: ${show(p)}`);
    taskkill("/F", "/PID", String(p.ProcessId));
  }
}

async function main() {
  const deadline = Date.now() + 25 * 60_000;
  const sdk = String(process.env.ANDROID_HOME);
  const adb = join(sdk, "platform-tools", "adb.exe");
  hostFacts(adb);
  const results = [];
  const go = async (...a) => results.push(await runCase(...a));
  const control = { via: "conhost-ignore", end: "none" };
  await go("1 control, stdin ignore, node child", {
    ...control,
    command: process.execPath,
    args: [CHILD, "plain", "@beat"],
  });
  const adbControl = { ...control, command: adb, args: ADB_SERVER, port: 5038 };
  await go("1b control, stdin ignore, adb", adbControl);
  await plainCases(go);
  await adbCases(go, adb);
  table(results);
  try {
    await emulator(sdk, adb, go, deadline);
  } catch (e) {
    console.log(`emulator error: ${e.stack}`);
  }
  table(results);
  endLeftovers();
}

function makeAvd(sdk) {
  const avdHome = join(tmp, "avd");
  const bin = join(sdk, "cmdline-tools", "latest", "bin");
  const image = "system-images;android-30;aosp_atd;x86_64";
  const answers = join(tmp, "answers");
  const env = { ...process.env, ANDROID_AVD_HOME: avdHome };
  const shell = (line, timeout, answer) => {
    writeFileSync(answers, answer);
    const t0 = Date.now();
    const out = run(`${line} < "${answers}"`, [], { shell: true, timeout, env });
    console.log(`${out.slice(0, 12)} ... ${out.slice(-600)} (${Date.now() - t0}ms)`);
  };
  mkdirSync(avdHome);
  shell(`"${join(bin, "sdkmanager.bat")}" "${image}"`, 480_000, "y\r\n".repeat(40));
  const create = `create avd -n exp -k "${image}" --force`;
  shell(`"${join(bin, "avdmanager.bat")}" ${create}`, 120_000, "no\r\n");
  const ini = join(avdHome, "exp.avd", "config.ini");
  if (!existsSync(ini)) throw new Error("no AVD was made");
  appendFileSync(ini, "\ndisk.dataPartition.size=2G\nhw.ramSize=2048\n");
  return avdHome;
}

const emulatorArgs = (accelFlags) =>
  "-avd exp -port 5554 -no-snapshot -grpc 8554 -grpc-use-token -crash-report-mode never -feature -WiFiPacketStream -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect"
    .split(" ")
    .concat(accelFlags);

async function emulator(sdk, adb, go, deadline) {
  const emu = join(sdk, "emulator", "emulator.exe");
  console.log(`\n=== 4 emulator exists=${existsSync(emu)}`);
  console.log(run(emu, ["-version"]).slice(0, 300));
  const accel = run(emu, ["-accel-check"]);
  console.log(`accel-check: ${accel}`);
  const accelerated = accel.startsWith("exit=0");
  const avdHome = makeAvd(sdk);
  console.log(run(adb, ["-P", "5040", "start-server"], { stdio: "ignore" }));
  const spec = {
    command: emu,
    args: emulatorArgs(accelerated ? [] : ["-accel", "off"]),
    env: { ANDROID_AVD_HOME: avdHome, ANDROID_ADB_SERVER_PORT: "5040" },
    via: "runner",
    killChildren: true,
    port: 5554,
    sampleMs: 30_000,
    ready: booted(adb, () => (deadline - Date.now()) / 2 - 60_000),
    after: () => `devices: ${run(adb, ["-P", "5040", "devices"])}; ${bootProperty(adb)}`,
  };
  for (const end of ["exit", "kill"])
    await go(`4 emulator (accelerated=${accelerated}), runner, helper ${end}`, { ...spec, end });
}

const bootProperty = (adb) =>
  run(adb, ["-P", "5040", "-s", "emulator-5554", "shell", "getprop", "sys.boot_completed"], {
    timeout: 10_000,
  });

const booted = (adb, budget) => async (pid, c) => {
  let p = "";
  const done = () => {
    p = bootProperty(adb);
    return !alive(pid) || /^exit=0\s+1\b/.test(p);
  };
  const ms = await until(done, Math.min(240_000, budget()), 2000);
  return `boot_completed ${p} after ${ms}ms, log tail ${JSON.stringify(text(c.log).slice(-1500))}`;
};

async function endHolder(members, c) {
  const pid = Number(/holder=(\d+)/.exec(text(c.note))?.[1]);
  console.log(
    `holder ${pid} alive=${alive(pid)}; killing it: ${taskkill("/F", "/PID", String(pid))}`,
  );
  await sample({ ...c, sampleMs: 8000 }, members);
  return `holder alive=${alive(pid)}`;
}

async function causes() {
  hostFacts(join(String(process.env.ANDROID_HOME), "platform-tools", "adb.exe"));
  const results = [];
  const node = { command: process.execPath, args: [CHILD, "plain", "@beat"] };
  const conhost = { ...node, via: "conhost-pipe" };
  for (let i = 1; i <= 3; i += 1) {
    const go = async (name, spec) => results.push(await runCase(`${name} #${i}`, spec));
    for (const end of ["exit", "kill"]) {
      await go(`0 conhost pipe, helper ${end}`, { ...conhost, end });
      await go(`A write end held elsewhere, helper ${end}`, {
        ...conhost,
        end,
        hold: true,
        after: endHolder,
      });
      await go(`C no conhost, pipe, helper ${end}`, { ...node, via: "direct-pipe", end });
    }
    await go("B helper alive, closes write end", { ...conhost, end: "close" });
  }
  table(results);
  endLeftovers();
}

async function repeats() {
  const adb = join(String(process.env.ANDROID_HOME), "platform-tools", "adb.exe");
  hostFacts(adb);
  const results = [];
  const node = { command: process.execPath, args: [CHILD, "plain", "@beat"] };
  const server = { command: adb, args: ADB_SERVER, port: 5038 };
  const last = { end: "kill", sampleMs: 3000 };
  for (let i = 1; i <= 10; i += 1) {
    const go = async (name, spec) =>
      results.push(await runCase(`${name} #${i}`, { ...spec, ...last }));
    await go("control ignore node", { ...node, via: "conhost-ignore" });
    await go("control ignore adb", { ...server, via: "conhost-ignore" });
    await go("runner pipe adb", { ...server, via: "runner", after: adbAfter(adb) });
    await go("runner pipe node", { ...node, via: "runner" });
  }
  table(results);
  endLeftovers();
}

const phases = { causes, main, repeats };
await phases[process.argv[2] ?? "main"]();
process.exit(0);
