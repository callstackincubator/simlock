import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { expect, it, onTestFinished } from "vitest";

// why: what the daemon hands the programs it starts shows in no journey, and one given the variable would watch a descriptor that is not its own. A child process, because its standard input is then a pipe the kernel made, as the launcher's is.
it.skipIf(process.platform === "win32")(
  "a daemon is told when the other end of its launcher's pipe closes, and what it starts gets no variable that names the pipe",
  async () => {
    const module = new URL("./launcher-pipe.ts", import.meta.url).href;
    const script = `
      import { spawnSync } from "node:child_process";
      const { onLauncherGone } = await import(${JSON.stringify(module)});
      onLauncherGone(process.env, () => { console.log("gone"); process.exit(0); });
      const { stdout } = spawnSync("/usr/bin/env", { encoding: "utf8" });
      console.log("started with", stdout.includes("SIMLOCK_LAUNCHER_FD"), stdout.includes("OTHER"));
      setInterval(() => {}, 1000);
    `;
    const daemon = [
      '"$0"',
      "--experimental-transform-types",
      "--no-warnings",
      "--input-type=module",
      "-e",
      '"$1"',
    ];
    const shell = spawn("/bin/sh", ["-c", `cat | ${daemon.join(" ")}`, process.execPath, script], {
      env: { ...process.env, OTHER: "1", SIMLOCK_LAUNCHER_FD: "0" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    onTestFinished(() => void shell.stdin.destroy());
    const lines = createInterface({ input: shell.stdout })[Symbol.asyncIterator]();

    expect((await lines.next()).value).toBe("started with false true");
    shell.stdin.end();
    expect((await lines.next()).value).toBe("gone");
  },
);
