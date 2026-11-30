import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { release } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 120_000, ...opts });
  const failure = r.error ? ` ${r.error.code}` : "";
  return `exit=${r.status}${failure} ${`${r.stdout}${r.stderr}`.trim()}`;
}

export function ps(script) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return `${r.stdout}${r.stderr}`.trim();
}

export const taskkill = (...a) => {
  const r = spawnSync("taskkill", a, { encoding: "utf8" });
  return `${r.stdout}${r.stderr}`.trim();
};

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export const processes = () =>
  JSON.parse(
    ps(
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n='Created';e={$_.CreationDate.ToString('HH:mm:ss.fff')}} | ConvertTo-Json -Compress",
    ),
  );

export function tree(all, root) {
  const found = all.filter((p) => p.ProcessId === root);
  const childOf = (p) => (q) =>
    q.ParentProcessId === p.ProcessId && q.ProcessId !== p.ProcessId && !found.includes(q);
  for (const p of found) found.push(...all.filter(childOf(p)));
  return found;
}

export const show = (p) =>
  `${p.ProcessId}<-${p.ParentProcessId} ${p.Name} @${p.Created} ${String(p.CommandLine).slice(0, 110)}`;

export const listener = (port) =>
  Number(
    ps(
      `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
    ),
  );

export const accepts = (port) =>
  new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port, timeout: 2000 });
    const done = (answer) => {
      s.destroy();
      resolve(answer);
    };
    s.once("connect", () => done("accepts"));
    s.once("error", (e) => done(e.code));
    s.once("timeout", () => done("timeout"));
  });

export const text = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
export const size = (f) => (existsSync(f) ? statSync(f).size : 0);
export const beats = (f) =>
  text(f)
    .split("\n")
    .filter((l) => /^\d+$/.test(l)).length;

export async function until(check, timeoutMs, stepMs = 100) {
  const t0 = Date.now();
  while (!(await check()) && Date.now() - t0 < timeoutMs) await sleep(stepMs);
  return Date.now() - t0;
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

export const jobs = (pids) =>
  ps(`${jobType}\n@(${pids.join(",")}) | % { "$_=" + [J]::In($_) }`).replace(/\s+/g, " ");

export function hostFacts(adb) {
  console.log(`node ${process.version} ${process.arch}, os ${release()}`);
  console.log(
    ps(
      '$v = Get-ItemProperty \'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\'; "$($v.ProductName) build $($v.CurrentBuild).$($v.UBR) $($v.DisplayVersion)"; $c = (Get-Item C:\\Windows\\System32\\conhost.exe).VersionInfo; "conhost product $($c.ProductVersion) file $($c.FileVersion)"; Get-CimInstance Win32_Processor | % { "$($_.Name) VMMonitorModeExtensions=$($_.VMMonitorModeExtensions) VirtFirmware=$($_.VirtualizationFirmwareEnabled)" }; "session $((Get-Process -Id $PID).SessionId)"',
    ),
  );
  console.log(`job limits seen by a child of this step: ${ps(`${jobType}\n[J]::Flags()`)}`);
  ancestors(processes(), process.pid, 8);
  console.log(`adb exists=${existsSync(adb)}: ${run(adb, ["version"])}`);
}

function ancestors(all, pid, left) {
  const p = all.find((x) => x.ProcessId === pid);
  if (p === undefined || left === 0) return;
  console.log(`  ancestor ${show(p)} inJob ${jobs([pid])}`);
  ancestors(all, p.ParentProcessId, left - 1);
}

const windowType = `
Add-Type -TypeDefinition @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class W {
 delegate bool P(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder b, int n);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder b, int n);
 public static List<string> All() { var r = new List<string>(); EnumWindows((h, l) => { if (IsWindowVisible(h)) { uint p; GetWindowThreadProcessId(h, out p); var t = new StringBuilder(80); var c = new StringBuilder(80); GetWindowText(h, t, 80); GetClassName(h, c, 80); r.Add(p + "|" + c + "|" + t); } return true; }, IntPtr.Zero); return r; }
}
'@
`;

export const windows = () =>
  ps(
    `${windowType}\n[W]::All() | % { $p = $_.Split('|')[0]; "$((Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName)|$_" }`,
  )
    .split(/\r?\n/)
    .filter((l) => l.includes("|"))
    .sort();

export const named = (...names) =>
  processes().filter((p) => names.some((n) => p.Name.toLowerCase().startsWith(n)));

export const ANDROID = ["adb", "emulator", "qemu", "netsim", "conhost", "crashpad"];
