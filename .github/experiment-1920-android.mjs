import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

import { named, run, show, taskkill } from "./experiment-1920-host.mjs";

const sdk = String(process.env.ANDROID_HOME);
export const adb = join(sdk, "platform-tools", "adb.exe");
export const emulator = join(sdk, "emulator", "emulator.exe");
const IMAGE = "system-images;android-30;aosp_atd;x86_64";

export function makeTools(tmp, avdHome) {
  const bin = join(sdk, "cmdline-tools", "latest", "bin");
  const answers = join(tmp, "answers");
  const env = { ...process.env, ANDROID_AVD_HOME: avdHome };
  const shell = (line, timeout, answer) => {
    writeFileSync(answers, answer);
    const t0 = Date.now();
    const out = run(`${line} < "${answers}"`, [], { shell: true, timeout, env });
    console.log(`${out.slice(0, 12)} ... ${out.slice(-160)} (${Date.now() - t0}ms)`);
  };
  mkdirSync(avdHome, { recursive: true });
  return {
    image: () => shell(`"${join(bin, "sdkmanager.bat")}" "${IMAGE}"`, 480_000, "y\r\n".repeat(40)),
    avd: () => {
      const create = `create avd -n exp -k "${IMAGE}" --force`;
      shell(`"${join(bin, "avdmanager.bat")}" ${create}`, 120_000, "no\r\n");
      const ini = join(avdHome, "exp.avd", "config.ini");
      if (!existsSync(ini)) throw new Error("no AVD was made");
      appendFileSync(ini, "\ndisk.dataPartition.size=2G\nhw.ramSize=2048\n");
    },
  };
}

export const ADB_ENV = {
  ADB_EMU: "0",
  ADB_USB: "0",
  ADB_MDNS: "0",
  ADB_REJECT_KILL_SERVER: "1",
  ANDROID_ADB_SERVER_PORT: "5038",
};

export const devices = () => run(adb, ["-P", "5038", "devices"], { timeout: 10_000 });

export const bootProperty = (serial = "emulator-5554") =>
  run(adb, ["-P", "5038", "-s", serial, "shell", "getprop", "sys.boot_completed"], {
    timeout: 10_000,
  });

export const announce = (adbPort) =>
  new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port: 5038, timeout: 2000 });
    const message = `host:emulator:${adbPort}`;
    const text = message.length.toString(16).padStart(4, "0") + message;
    const done = () => {
      s.destroy();
      resolve();
    };
    s.once("connect", () => s.write(text, () => setTimeout(done, 200)));
    s.once("error", done);
    s.once("timeout", done);
  });

export const emulatorArgs =
  "-avd exp -port 5554 -no-snapshot -grpc 8554 -grpc-use-token -crash-report-mode never -feature -WiFiPacketStream -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect".split(
    " ",
  );

export function endLeftovers(...scripts) {
  for (const n of [
    "qemu-system-x86_64",
    "qemu-system-x86_64-headless",
    "emulator",
    "netsimd",
    "adb",
  ])
    taskkill("/F", "/T", "/IM", `${n}.exe`);
  for (const p of named("node", "conhost"))
    if (scripts.some((s) => String(p.CommandLine).includes(s))) {
      console.log(`  ended leftover ${show(p)}`);
      taskkill("/F", "/PID", String(p.ProcessId));
    }
}
