import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [role, file] = process.argv.slice(2);
if (role === "plain") plain();
else await helper(JSON.parse(readFileSync(file, "utf8")));

function plain() {
  let n = 0;
  setInterval(() => {
    n += 1;
    appendFileSync(file, `${n}\n`);
  }, 200);
}

function heartbeat(c, note) {
  let last = performance.now();
  let largest = 0;
  return setInterval(() => {
    const now = performance.now();
    if (now - last > largest + 20) note(`heartbeat gap ${Math.round(now - last)}ms`);
    largest = Math.max(largest, now - last);
    last = now;
    writeFileSync(c.beat, `${Date.now()} largest ${Math.round(largest)}`);
  }, 100);
}

function spawnOnce(runner, k, note) {
  const t0 = performance.now();
  const child = runner.spawn(k.command, k.args, {
    env: { ...process.env, ...k.env },
    killChildren: k.killChildren,
    outlivesCaller: true,
    stdio: { file: k.log },
  });
  note(`started ${k.name} pid=${child.pid} in ${(performance.now() - t0).toFixed(1)}ms`);
  return child;
}

async function spawnWhenReady(runner, k, note) {
  for (let tries = 1; ; tries += 1) {
    try {
      note(`spawning ${k.name} try ${tries}`);
      return spawnOnce(runner, k, note);
    } catch (e) {
      note(`refused ${k.name}: ${e.name} pending=${e.pending} ${e.message}`);
      if (!e.pending) throw e;
      await sleep(2);
    }
  }
}

async function helper(c) {
  const t0 = performance.now();
  const note = (t) => appendFileSync(c.note, `[${Math.round(performance.now() - t0)}] ${t}\n`);
  process.on("exit", () => note("exit event"));
  const { NodeProcessRunner } = await import(`../${c.dist}/ports/node-process-runner.js`);
  const beat = heartbeat(c, note);
  const runner = new NodeProcessRunner();
  const handles = {};
  for (const k of c.children) {
    const child = await spawnWhenReady(runner, k, note);
    child.wait().then((r) => note(`childExit ${k.name} code=${r.code} signal=${r.signal}`));
    child.unref();
    handles[k.name] = child;
    await sleep(c.gapMs);
  }
  note("all started");
  const verbs = {
    kill: (name) => {
      handles[name].kill("SIGKILL");
      note("kill returned");
    },
    exit: () => {
      clearInterval(poll);
      clearInterval(beat);
      setTimeout(() => {
        note("forced exit: the event loop was still held after 3 s");
        process.exit(0);
      }, 3000).unref();
    },
  };
  const poll = setInterval(() => obey(c.go, verbs, note), 100);
}

function obey(file, verbs, note) {
  if (!existsSync(file)) return;
  const [verb, name] = readFileSync(file, "utf8").trim().split(" ");
  if (verb === "") return;
  unlinkSync(file);
  note(`told ${verb} ${name}`);
  verbs[verb](name);
}
