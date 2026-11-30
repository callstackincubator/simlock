import { spawn } from "node:child_process";
import { mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  ADB_ENV,
  adb,
  announce,
  bootProperty,
  devices,
  emulator,
  emulatorArgs,
  endLeftovers,
  makeTools,
} from "./experiment-1920-android.mjs";
import {
  ANDROID,
  accepts,
  alive,
  beats,
  hostFacts,
  listener,
  named,
  processes,
  run,
  show,
  taskkill,
  text,
  tree,
  until,
  windows,
} from "./experiment-1920-host.mjs";

const CHILD = fileURLToPath(new URL("./experiment-1920-pair-child.mjs", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "e1920-"));
const avdHome = join(tmp, "avd");
const results = [];
let count = 0;
const note = (h) => text(h.note);
const pidOf = (h, name) => Number(new RegExp(`started ${name} pid=(\\d+)`).exec(note(h))?.[1]);

function start(dist, children, gapMs) {
  count += 1;
  const at = (s) => join(tmp, `${count}-${s}`);
  const c = { dist, gapMs, note: at("note"), beat: at("beat"), go: at("go") };
  c.children = children.map((k) => ({
    ...k,
    log: at(`${k.name}.log`),
    args: k.args.map((a) => (a === "@beat" ? at(`${k.name}.beat`) : a)),
  }));
  writeFileSync(at("json"), JSON.stringify(c));
  const out = openSync(at("out"), "a");
  const child = spawn(process.execPath, [CHILD, "helper", at("json")], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  return { ...c, pid: child.pid, out: at("out") };
}

const members = (h, name) => {
  const all = processes();
  const found = all.filter((p) => p.ProcessId === pidOf(h, name));
  return found.flatMap((p) => tree(all, p.ProcessId));
};

const upOf = (list) => {
  const now = new Set(processes().map((p) => `${p.ProcessId} ${p.Created}`));
  return list
    .map(
      (p) => `${p.Name}:${p.ProcessId}=${now.has(`${p.ProcessId} ${p.Created}`) ? "up" : "GONE"}`,
    )
    .join(" ");
};

async function end(h, how) {
  const t0 = Date.now();
  if (how === "exit") writeFileSync(h.go, "exit");
  else console.log(`taskkill: ${taskkill("/F", "/PID", String(h.pid))}`);
  await until(() => !alive(h.pid), 15_000, 20);
  const line = `helper gone=${!alive(h.pid)} after ${Date.now() - t0}ms`;
  console.log(line);
  return line;
}

async function look(list, ports) {
  const up = list.map((p) => `${p.Name}:${p.ProcessId}=${alive(p.ProcessId) ? "up" : "GONE"}`);
  const open = await Promise.all(ports.map(async (p) => `${p}=${await accepts(p)}`));
  return [...up, ...open].join(" ");
}

async function sample(list, ports, ms) {
  const t0 = Date.now();
  let last = "";
  let failures = 0;
  while (Date.now() - t0 < ms) {
    const s = await look(list, ports);
    if (s !== last) console.log(`  +${Date.now() - t0}ms ${s}`);
    failures += Number(/GONE|=E|=timeout/.test(s));
    last = s;
    await sleep(250);
  }
  const line = `${Date.now() - t0}ms sampled, samples with a loss=${failures}`;
  console.log(`  ${line}; identity (pid and creation): ${upOf(list)}`);
  return line;
}

function finish(name, facts) {
  console.log(`RESULT ${name} | ${facts.join(" | ")}`);
  results.push(`${name} | ${facts.join(" | ")}`);
}

async function inCase(name, body) {
  console.log(`\n=== ${name}`);
  try {
    finish(name, await body());
  } catch (e) {
    finish(name, [`ERROR ${e.stack}`]);
  }
  endLeftovers("experiment-1920-pair-child", "platform-tools", "emulator.exe");
  await sleep(1500);
}

const adbChild = {
  name: "adb",
  command: adb,
  args: ["-P", "5038", "nodaemon", "server"],
  env: ADB_ENV,
};
const emulatorChild = {
  name: "emulator",
  command: emulator,
  args: emulatorArgs,
  env: { ANDROID_AVD_HOME: avdHome, ANDROID_ADB_SERVER_PORT: "5038" },
  killChildren: true,
};

const adbUp = () => until(async () => (await accepts(5038)) === "accepts", 12_000);

async function booted() {
  let answer = "";
  const ms = await until(
    async () => {
      await announce(5555);
      answer = bootProperty();
      return /^exit=0\s+1\b/.test(answer);
    },
    180_000,
    2000,
  );
  console.log(`boot ${answer} after ${ms}ms; devices: ${devices()}`);
  return /^exit=0\s+1\b/.test(answer);
}

function timings(h) {
  console.log(`notes:\n${note(h)}helper output: ${text(h.out)}; heartbeat ${text(h.beat)}`);
}

async function startBoth() {
  const h = start("dist", [adbChild, emulatorChild], 1500);
  await until(() => /all started|refused .*false/.test(note(h)), 30_000);
  const up = await booted();
  for (const n of ["adb", "emulator"])
    for (const p of members(h, n)) console.log(`  ${n} tree ${show(p)}`);
  return { h, up };
}

const control = (dist, how) => async () => {
  const h = start(dist, [adbChild], 200);
  await until(() => /all started/.test(note(h)), 15_000);
  const ms = await adbUp();
  const list = members(h, "adb");
  const before = `port ${await accepts(5038)} after ${ms}ms`;
  console.log(`before: ${before}; ${list.map(show).join(" ; ")}`);
  const gone = await end(h, how);
  const seen = await sample(list, [5038], 20_000);
  timings(h);
  const owner = listener(5038);
  const answer = owner ? `devices ${devices()}`.replace(/\s+/g, " ") : "no listener, none asked";
  return [before, gone, seen, upOf(list), answer];
};

const pairCase = (how) => async () => {
  const before = windows();
  const { h, up } = await startBoth();
  const list = [...members(h, "adb"), ...members(h, "emulator")];
  const owner = listener(5038);
  const gone = await end(h, how);
  const seen = await sample(list, [5038, 5554, 5555], 60_000);
  const after = windows();
  const added = after.filter((w) => !before.includes(w));
  console.log(`visible windows: ${after.length}; new since the start: ${JSON.stringify(added)}`);
  timings(h);
  const answer = `devices after: ${devices()}`.replace(/\s+/g, " ");
  const facts = [`booted=${up}`, gone, seen, upOf(list), answer];
  const boot = `getprop after: ${bootProperty()}`;
  const moved = `5038 owner ${owner} -> ${listener(5038)}`;
  return [...facts, boot, moved, `new windows ${added.length}`];
};

const plainChildren = [1, 2, 3].map((n) => ({
  name: `plain${n}`,
  command: process.execPath,
  args: [CHILD, "plain", "@beat"],
}));

const beatsOf = (h) => h.children.map((k) => beats(k.args[2])).join(",");

async function unstick(h, ms) {
  console.log(`STUCK after ${ms}ms; heartbeat file ${text(h.beat)}, now ${Date.now()}\n${note(h)}`);
  taskkill("/F", "/T", "/PID", String(pidOf(h, "plain1")));
  await sleep(3000);
  console.log(`after ending conhost 1: ${note(h)}`);
}

const spawnCase = (gapMs, how) => async () => {
  const h = start("dist", plainChildren, gapMs);
  const ms = await until(() => /all started/.test(note(h)), 25_000);
  if (!/all started/.test(note(h))) await unstick(h, ms);
  await sleep(3000);
  const first = beatsOf(h);
  const gone = await end(h, how);
  await sleep(1000);
  const second = beatsOf(h);
  await sleep(5000);
  const third = beatsOf(h);
  timings(h);
  const spawns = note(h).match(/started \w+ pid=\d+ in [\d.]+ms/g) ?? [];
  const largest = text(h.beat).replace(/^\d+ /, "");
  return [
    spawns.join(", "),
    `heartbeat ${largest}ms`,
    gone,
    `beats ${first} / ${second} / ${third}`,
  ];
};

const killCase = (victim, left) => async () => {
  const { h, up } = await startBoth();
  const victims = members(h, victim);
  const rest = members(h, left);
  console.log(`netsim before: ${named("netsim").map(show).join(" ; ")}`);
  writeFileSync(h.go, `kill ${victim}`);
  const t0 = Date.now();
  await until(() => /kill returned/.test(note(h)), 10_000, 20);
  console.log(`kill returned ${Date.now() - t0}ms after it was asked for`);
  await sleep(2000);
  console.log(`2 s after: victims ${upOf(victims)}; rest ${upOf(rest)}`);
  const ports = left === "adb" ? [5038] : [5554, 5555];
  const seen = await sample(rest, ports, 20_000);
  const netsimPids = named("netsim").map((p) => p.ProcessId);
  const now = named(...ANDROID).map((p) => `  now ${show(p)}`);
  console.log(now.join("\n"));
  const answer = `devices: ${devices()}`.replace(/\s+/g, " ");
  timings(h);
  await end(h, "kill");
  await sleep(3000);
  const fates = [`victims ${upOf(victims)}`, `rest ${upOf(rest)}`];
  return [`booted=${up}`, ...fates, seen, `netsim after: ${netsimPids.join()}`, answer];
};

const windowControl = (args) => async () => {
  const before = windows();
  console.log(`visible windows before: ${JSON.stringify(before)}`);
  const child = spawn(emulator, args, {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, ...emulatorChild.env },
  });
  child.unref();
  await sleep(20_000);
  const added = windows().filter((w) => !before.includes(w));
  const started = tree(processes(), child.pid).map((p) => `  tree ${show(p)}`);
  console.log(started.join("\n"));
  return [`new windows ${JSON.stringify(added)}`];
};

const plainWindow = async () => {
  const before = windows();
  run("cmd.exe", ["/c", "start", "e1920", "cmd.exe", "/k", "ping -n 20 127.0.0.1"], {
    stdio: "ignore",
  });
  await sleep(3000);
  const added = windows().filter((w) => !before.includes(w));
  return [`new windows ${JSON.stringify(added)}`];
};

const WAYS = ["exit", "kill"];
const runs = (ways) => [1, 2, 3].flatMap((i) => ways.map((way) => [i, way]));

async function quickCases() {
  for (const [i, how] of runs(["kill"]))
    await inCase(`1 control parent pipe, adb, ${how} #${i}`, control("dist-parent", how));
  for (const [i, how] of runs(WAYS))
    await inCase(`1b D, adb alone, ${how} #${i}`, control("dist", how));
}

async function spawnCases() {
  const gaps = WAYS.flatMap((how) => [1500, 0].map((gap) => ({ how, gap })));
  for (const [i, { how, gap }] of runs(gaps))
    await inCase(`3 three plain, gap ${gap}ms, ${how} #${i}`, spawnCase(gap, how));
}

async function emulatorCases() {
  const bare = emulatorArgs.filter((a) => a !== "-no-window");
  await inCase("5 probe control: a console window", plainWindow);
  await inCase("5 control: emulator detached, no conhost", windowControl(emulatorArgs));
  await inCase("5 control: same, with its GUI window", windowControl(bare));
  for (const [i, how] of runs(WAYS))
    await inCase(`2 adb and emulator, ${how} #${i}`, pairCase(how));
  for (const i of [1, 2]) {
    await inCase(`4 kill emulator, adb stays #${i}`, killCase("emulator", "adb"));
    await inCase(`4 kill adb, emulator stays #${i}`, killCase("adb", "emulator"));
  }
}

async function main() {
  hostFacts(adb);
  console.log(run(emulator, ["-accel-check"]));
  await quickCases();
  await spawnCases();
  const tools = makeTools(tmp, avdHome);
  tools.image();
  tools.avd();
  await emulatorCases();
  console.log(`\n=== SUMMARY\n${results.join("\n")}`);
}

await main();
process.exit(0);
