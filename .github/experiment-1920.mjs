import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const CONHOST = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe");
const [role, ...rest] = process.argv.slice(2);

if (role === "plain") plain(rest[0], rest[1]);
else if (role === "helper") await helper(JSON.parse(readFileSync(rest[0], "utf8")));
else await main();

function plain(beatFile, hup) {
  if (hup === "hup")
    for (const s of ["SIGHUP", "SIGBREAK", "SIGINT", "SIGTERM"])
      process.on(s, () => appendFileSync(beatFile, `signal ${s} ${Date.now()}\n`));
  let n = 0;
  setInterval(() => {
    n += 1;
    console.log(`beat ${n}`);
    appendFileSync(beatFile, `${n}\n`);
  }, 200);
}

async function helper(c) {
  const note = (t) => appendFileSync(c.note, `${t}\n`);
  let child;
  const env = { ...process.env, ...c.env };
  if (c.via === "runner") {
    const { NodeProcessRunner } = await import("../dist/ports/node-process-runner.js");
    child = new NodeProcessRunner().spawn(c.command, c.args, {
      env,
      killChildren: c.killChildren === true,
      outlivesCaller: true,
      stdio: { file: c.log },
    });
    child.wait().then((r) => note(`childExit code=${r.code} signal=${r.signal}`));
  } else {
    const fd = openSync(c.log, "a", 0o600);
    const [cmd, args] =
      c.via === "conhost-ignore"
        ? [CONHOST, ["--headless", c.command, ...c.args]]
        : [c.command, c.args];
    child = spawn(cmd, args, {
      env,
      detached: true,
      windowsHide: true,
      windowsVerbatimArguments: false,
      stdio: ["ignore", fd, fd],
    });
    child.on("exit", (code, signal) => note(`childExit code=${code} signal=${signal}`));
  }
  child.unref();
  note(`started pid=${child.pid}`);
  const poll = setInterval(() => {
    if (!existsSync(c.go)) return;
    clearInterval(poll);
    note("exiting");
    setTimeout(() => {
      note("forced exit: the event loop was still held 3 s after unref");
      process.exit(0);
    }, 3000).unref();
  }, 100);
}

function ps(script) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return `${r.stdout}${r.stderr}`.trim();
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function processes() {
  const out = ps(
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n='Created';e={$_.CreationDate.ToString('HH:mm:ss.fff')}} | ConvertTo-Json -Compress",
  );
  return JSON.parse(out);
}

function tree(all, root) {
  const found = all.filter((p) => p.ProcessId === root);
  for (const p of found)
    found.push(
      ...all.filter(
        (q) =>
          q.ParentProcessId === p.ProcessId && q.ProcessId !== p.ProcessId && !found.includes(q),
      ),
    );
  return found;
}

const show = (p) =>
  `${p.ProcessId}<-${p.ParentProcessId} ${p.Name} @${p.Created} ${String(p.CommandLine).slice(0, 110)}`;

const listener = (port) => {
  const out = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" }).stdout;
  const line = out.split("\n").find((l) => l.includes(`127.0.0.1:${port} `) && /LISTENING/.test(l));
  return line === undefined ? 0 : Number(line.trim().split(/\s+/).at(-1));
};

const size = (f) => (existsSync(f) ? statSync(f).size : 0);
const text = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const beats = (f) =>
  text(f)
    .split("\n")
    .filter((l) => /^\d+$/.test(l)).length;
const taskkill = (...a) => spawnSync("taskkill", a, { encoding: "utf8" });

let tmp;
let count = 0;

async function runCase(name, spec) {
  console.log(`\n=== ${name}`);
  count += 1;
  const at = (s) => join(tmp, `${count}-${s}`);
  const c = { ...spec, note: at("note"), log: at("log"), go: at("go"), beat: at("beat") };
  c.args = c.args.map((a) => (a === "@beat" ? c.beat : a));
  writeFileSync(at("json"), JSON.stringify(c));
  const h = spawn(process.execPath, [SELF, "helper", at("json")], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", openSync(at("hout"), "a"), openSync(at("hout"), "a")],
  });
  h.unref();
  const result = { name, started: false, survived: "n/a" };
  let t0 = Date.now();
  while (!/started pid=/.test(text(c.note)) && Date.now() - t0 < 15_000) await sleep(100);
  const pid = Number(/started pid=(\d+)/.exec(text(c.note))?.[1]);
  console.log(`helper pid=${h.pid}; child Node sees pid=${pid}; helperOut=${text(at("hout"))}`);
  let members = [];
  let all = [];
  try {
    await sleep(3000);
    if (spec.ready !== undefined) console.log(`ready: ${await spec.ready(pid, c)}`);
    all = processes();
    members = tree(all, pid);
    for (const p of members) console.log(`  tree ${show(p)}`);
    console.log(`  jobs (in a job?): ${jobs([h.pid, ...members.map((p) => p.ProcessId)])}`);
    result.started = members.some((p) => p.ProcessId !== pid || c.via === "direct");
    console.log(
      `before end: helperAlive=${alive(h.pid)} log=${size(c.log)} beats=${beats(c.beat)} ` +
        (c.port ? `listener(${c.port})=${listener(c.port)} ` : "") +
        `notes=${JSON.stringify(text(c.note))}`,
    );
    if (spec.end === "exit") writeFileSync(c.go, "");
    else if (spec.end === "kill") {
      const k = taskkill("/F", "/PID", String(h.pid));
      console.log(`taskkill /F: ${k.stdout.trim()}${k.stderr.trim()}`);
    }
    t0 = Date.now();
    if (spec.end !== "none") while (alive(h.pid) && Date.now() - t0 < 8000) await sleep(20);
    const ended = Date.now();
    console.log(
      `helper gone=${!alive(h.pid)} after ${ended - t0}ms; notes=${JSON.stringify(text(c.note))}`,
    );
    let last = "";
    const limit = spec.sampleMs ?? 20_000;
    for (;;) {
      const state =
        members
          .map((p) => `${p.Name}:${p.ProcessId}=${alive(p.ProcessId) ? "up" : "GONE"}`)
          .join(" ") + (c.port ? ` listener=${listener(c.port)}` : "");
      const ms = Date.now() - ended;
      if (state !== last || ms >= limit)
        console.log(`  +${ms}ms ${state} log=${size(c.log)} beats=${beats(c.beat)}`);
      last = state;
      if (ms >= limit) break;
      await sleep(250);
    }
    const now = processes();
    const same = members.filter((p) =>
      now.some((q) => q.ProcessId === p.ProcessId && q.Created === p.Created && q.Name === p.Name),
    );
    const target = members.filter((p) => p.ProcessId !== pid || c.via === "direct");
    result.survived =
      members.length === 0
        ? "nothing to survive"
        : `${target.filter((p) => same.includes(p)).length}/${target.length} child processes, wrapper ${same.some((p) => p.ProcessId === pid)}`;
    if (spec.after !== undefined) console.log(`after: ${await spec.after(pid, c, members)}`);
    console.log(`helper still gone=${!alive(h.pid)}`);
  } catch (e) {
    console.log(`case error: ${e.stack}`);
  }
  console.log(`log head: ${JSON.stringify(text(c.log).slice(0, 300))}`);
  console.log(`log tail: ${JSON.stringify(text(c.log).slice(-300))}`);
  if (spec.args.includes("hup"))
    console.log(`beat tail: ${JSON.stringify(text(c.beat).slice(-120))}`);
  console.log(`RESULT ${JSON.stringify({ ...result, end: spec.end })}`);
  for (const p of [h.pid, ...members.map((m) => m.ProcessId)])
    taskkill("/F", "/T", "/PID", String(p));
  if (c.port) {
    const l = listener(c.port);
    if (l) taskkill("/F", "/PID", String(l));
  }
  await sleep(1000);
  return result;
}

const jobType = `
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class J {
 [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool b, int p);
 [DllImport("kernel32.dll")] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);
 [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr j, int c, byte[] b, int l, out int n);
 public static string In(int pid) { var h = OpenProcess(0x1000, false, pid); if (h == IntPtr.Zero) return "?"; bool r; return IsProcessInJob(h, IntPtr.Zero, out r) ? r.ToString() : "err"; }
 public static string Flags() { var b = new byte[144]; int n; return QueryInformationJobObject(IntPtr.Zero, 9, b, 144, out n) ? "LimitFlags=0x" + BitConverter.ToUInt32(b, 16).ToString("x") : "not in a job or query failed"; }
}
'@
`;

const jobs = (pids) =>
  ps(`${jobType}\n@(${pids.join(",")}) | % { "$_=" + [J]::In($_) }`).replace(/\s+/g, " ");

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 120_000, ...opts });
  return `exit=${r.status}${r.error ? ` ${r.error.code}` : ""} ${`${r.stdout}${r.stderr}`.trim()}`;
};

async function main() {
  const start = Date.now();
  tmp = mkdtempSync(join(tmpdir(), "e1920-"));
  console.log(`node ${process.version} ${process.arch}, os ${release()}`);
  console.log(
    ps(
      '$v = Get-ItemProperty \'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\'; "$($v.ProductName) build $($v.CurrentBuild).$($v.UBR) $($v.DisplayVersion)"; "conhost " + (Get-Item C:\\Windows\\System32\\conhost.exe).VersionInfo.ProductVersion + \' file \' + (Get-Item C:\\Windows\\System32\\conhost.exe).VersionInfo.FileVersion; Get-CimInstance Win32_Processor | % { "$($_.Name) VMMonitorModeExtensions=$($_.VMMonitorModeExtensions) VirtFirmware=$($_.VirtualizationFirmwareEnabled)" }; "whoami $(whoami) session $((Get-Process -Id $PID).SessionId)"',
    ),
  );
  console.log(`orchestrator in a job: ${jobs([process.pid, process.ppid])}`);
  console.log(
    `job of a process it starts (nested jobs: the innermost): ${ps(`${jobType}\n[J]::Flags()`)}`,
  );
  const all = processes();
  for (let p = all.find((x) => x.ProcessId === process.pid), i = 0; p && i < 10; i += 1) {
    console.log(`  ancestor ${show(p)} inJob=${jobs([p.ProcessId])}`);
    const ppid = p.ParentProcessId;
    p = all.find((x) => x.ProcessId === ppid && x.ProcessId !== 0);
  }

  const sdk = process.env.ANDROID_HOME ?? "";
  const adb = join(sdk, "platform-tools", "adb.exe");
  console.log(`adb exists=${existsSync(adb)}: ${existsSync(adb) ? run(adb, ["version"]) : ""}`);

  const results = [];
  const go = async (...a) => results.push(await runCase(...a));
  const node = { command: process.execPath, args: [SELF, "plain", "@beat"] };
  const hup = { command: process.execPath, args: [SELF, "plain", "@beat", "hup"] };

  await go("1 control: conhost, stdin ignore, node child", {
    ...node,
    via: "conhost-ignore",
    end: "none",
  });
  await go("1b control: conhost, stdin ignore, adb", {
    command: adb,
    args: ["-P", "5038", "nodaemon", "server"],
    via: "conhost-ignore",
    end: "none",
    port: 5038,
  });
  for (const end of ["none", "exit", "kill"]) {
    await go(`2 plain via NodeProcessRunner, helper ${end}`, { ...node, via: "runner", end });
    if (end !== "none") {
      await go(`2b plain logging signals via NodeProcessRunner, helper ${end}`, {
        ...hup,
        via: "runner",
        end,
      });
      await go(`2c plain detached without conhost, helper ${end}`, { ...node, via: "direct", end });
    }
  }
  const adbCase = {
    command: adb,
    args: ["-P", "5038", "nodaemon", "server"],
    env: { ADB_EMU: "0", ADB_USB: "0", ADB_MDNS: "0", ANDROID_ADB_SERVER_PORT: "5038" },
    port: 5038,
    sampleMs: 20_000,
    ready: async () => {
      const t = Date.now();
      while (!listener(5038) && Date.now() - t < 15_000) await sleep(100);
      return `listener pid ${listener(5038)} after 3s+${Date.now() - t}ms`;
    },
    after: async (_pid, _c, members) => {
      const l = listener(5038);
      const ours = members.some((p) => p.ProcessId === l && /adb/i.test(p.Name));
      if (!ours) return `listener=${l}, not the adb that was started: no client command run`;
      return `adb devices: ${run(adb, ["-P", "5038", "devices"])}; listener before=${l} after=${listener(5038)}`;
    },
  };
  if (existsSync(adb)) {
    for (const end of ["none", "exit", "kill"])
      await go(`3 adb via NodeProcessRunner, helper ${end}`, { ...adbCase, via: "runner", end });
    for (const end of ["exit", "kill"])
      await go(`3b adb detached without conhost, helper ${end}`, {
        ...adbCase,
        via: "direct",
        end,
      });
  }

  const table = () => {
    console.log("\n=== SUMMARY");
    for (const r of results)
      console.log(`${r.name} | started=${r.started} | survived=${r.survived}`);
  };
  table();
  try {
    await emulator(sdk, adb, go, start);
  } catch (e) {
    console.log(`emulator error: ${e.stack}`);
  }
  table();
  run(adb, ["-P", "5040", "kill-server"]);
  for (const n of [
    "qemu-system-x86_64.exe",
    "qemu-system-x86_64-headless.exe",
    "emulator.exe",
    "netsimd.exe",
    "adb.exe",
  ])
    taskkill("/F", "/T", "/IM", n);
  console.log(`leftovers in the temp folder's command lines:`);
  for (const p of processes().filter((x) =>
    String(x.CommandLine).includes("experiment-1920.mjs"),
  )) {
    console.log(`  ${show(p)}`);
    if (p.ProcessId !== process.pid) taskkill("/F", "/PID", String(p.ProcessId));
  }
  process.exit(0);
}

async function emulator(sdk, adb, go, start) {
  const emu = join(sdk, "emulator", "emulator.exe");
  console.log(`\n=== 4 emulator exists=${existsSync(emu)}`);
  if (!existsSync(emu)) return;
  console.log(run(emu, ["-version"]).slice(0, 300));
  const accel = run(emu, ["-accel-check"]);
  console.log(`accel-check: ${accel}`);
  const accelerated = /exit=0/.test(accel);
  const bin = join(sdk, "cmdline-tools", "latest", "bin");
  const image = "system-images;android-30;aosp_atd;x86_64";
  const shell = (line, timeout) => run(line, [], { shell: true, timeout, env });
  const env = { ...process.env, ANDROID_AVD_HOME: join(tmp, "avd") };
  const t = Date.now();
  const yes = join(tmp, "yes");
  writeFileSync(yes, "y\r\n".repeat(40));
  console.log(
    shell(`"${join(bin, "sdkmanager.bat")}" "${image}" < "${yes}"`, 480_000).slice(-600),
    `(${Date.now() - t}ms)`,
  );
  writeFileSync(yes, "no\r\n");
  console.log(
    shell(
      `"${join(bin, "avdmanager.bat")}" create avd -n exp -k "${image}" --force < "${yes}"`,
      120_000,
    ).slice(-600),
  );
  const ini = join(tmp, "avd", "exp.avd", "config.ini");
  if (!existsSync(ini)) {
    console.log("no AVD was made: stopping here");
    return;
  }
  appendFileSync(ini, "\ndisk.dataPartition.size=2G\nhw.ramSize=2048\n");
  console.log(run(adb, ["-P", "5040", "start-server"]));
  const getprop = () =>
    run(adb, ["-P", "5040", "-s", "emulator-5554", "shell", "getprop", "sys.boot_completed"], {
      timeout: 10_000,
    });
  for (const end of ["exit", "kill"]) {
    const left = 26 * 60_000 - (Date.now() - start);
    if (left < 150_000) {
      console.log(`skipped helper ${end}: ${left}ms left`);
      continue;
    }
    const bootMs = Math.min(
      accelerated ? 240_000 : 300_000,
      (end === "exit" ? left / 2 : left) - 90_000,
    );
    await go(
      `4 emulator (${accelerated ? "accelerated" : "-accel off"}) via NodeProcessRunner, helper ${end}`,
      {
        command: emu,
        args: [
          "-avd",
          "exp",
          "-port",
          "5554",
          "-no-snapshot",
          "-grpc",
          "8554",
          "-grpc-use-token",
          "-crash-report-mode",
          "never",
          "-feature",
          "-WiFiPacketStream",
          "-no-window",
          "-no-audio",
          "-no-boot-anim",
          "-gpu",
          "swiftshader_indirect",
          ...(accelerated ? [] : ["-accel", "off"]),
        ],
        env: {
          ANDROID_AVD_HOME: env.ANDROID_AVD_HOME,
          ANDROID_ADB_SERVER_PORT: "5040",
          TEMP: process.env.TEMP,
        },
        via: "runner",
        killChildren: true,
        port: 5554,
        end,
        sampleMs: 30_000,
        ready: async (pid, c) => {
          const t1 = Date.now();
          let p = "";
          while (Date.now() - t1 < bootMs && alive(pid)) {
            p = getprop();
            if (/^exit=0\s+1\b/.test(p)) break;
            await sleep(2000);
          }
          return `boot_completed=${p} after ${Date.now() - t1}ms, console port listener ${listener(5554)}, log tail ${JSON.stringify(text(c.log).slice(-1500))}`;
        },
        after: async () =>
          `devices: ${run(adb, ["-P", "5040", "devices"])}; boot_completed: ${getprop()}; listener=${listener(5554)}`,
      },
    );
  }
}
