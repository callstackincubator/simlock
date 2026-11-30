import { spawn } from "node:child_process";
import { appendFileSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

const CONHOST = join(String(process.env.SystemRoot), "System32", "conhost.exe");
const [role, file, hup] = process.argv.slice(2);

if (role === "plain") plain(file, hup === "hup");
else await helper(JSON.parse(readFileSync(file, "utf8")));

function plain(beatFile, logSignals) {
  if (logSignals)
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
  const env = { ...process.env, ...c.env };
  const child = c.via === "runner" ? await startWithRunner(c, env, note) : startRaw(c, env, note);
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

async function startWithRunner(c, env, note) {
  const { NodeProcessRunner } = await import("../dist/ports/node-process-runner.js");
  const child = new NodeProcessRunner().spawn(c.command, c.args, {
    env,
    killChildren: c.killChildren === true,
    outlivesCaller: true,
    stdio: { file: c.log },
  });
  child.wait().then((r) => note(`childExit code=${r.code} signal=${r.signal}`));
  return child;
}

function startRaw(c, env, note) {
  const fd = openSync(c.log, "a", 0o600);
  const [cmd, args] =
    c.via === "conhost-ignore"
      ? [CONHOST, ["--headless", c.command, ...c.args]]
      : [c.command, c.args];
  const t0 = Date.now();
  const child = spawn(cmd, args, {
    env,
    detached: true,
    windowsHide: true,
    windowsVerbatimArguments: false,
    stdio: ["ignore", fd, fd],
  });
  child.on("exit", (code, signal) =>
    note(`childExit code=${code} signal=${signal} after ${Date.now() - t0}ms`),
  );
  return child;
}
