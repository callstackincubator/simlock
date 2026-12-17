// why: one OpenCode server hosts unrelated sessions, so the worker role belongs to
// the session, never the server's process environment.
import { spawn } from "node:child_process";
import { join, delimiter } from "node:path";
import { createHash } from "node:crypto";

function call(cwd, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [join(cwd, ".agents/scripts/opencode-hook.mjs")], { cwd });
    let out = "",
      err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(err || "Simlock hook unavailable"));
      try {
        resolve(JSON.parse(out));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function observe(ctx, cwd, signal) {
  for await (const { type, data } of ctx.event.subscribe({
    types: ["session.idle", "session.usage.updated"],
    signal,
  })) {
    const { sessionID } = data;
    const worker = await ctx.storage.get(sessionID);
    if (!worker) continue;
    await capture(ctx, cwd, worker, type, data).catch((error) => console.warn(error.message));
  }
}

async function capture(ctx, cwd, worker, type, data) {
  const { sessionID } = data;
  if (type === "session.usage.updated") {
    await ctx.storage.set(`usage:${sessionID}`, data.tokens);
  } else if (worker.id) {
    const messages = await ctx.session.context({ sessionID });
    await call(cwd, { sessionID, worker, messages });
  }
}

const relevant = (worker, tool) =>
  worker || ["shell", "patch", "bash", "apply_patch", "edit", "write"].includes(tool);

async function before(ctx, cwd, event) {
  const { sessionID, tool, input } = event;
  const worker = await ctx.storage.get(sessionID);
  if (!relevant(worker, tool)) return;
  const tokens = await ctx.storage.get(`usage:${sessionID}`);
  const checked = await call(cwd, {
    sessionID,
    worker,
    tool,
    input,
    tokens,
    messageID: event.messageID,
  });
  if (checked.command) input.command = checked.command;
  if (checked.context)
    await ctx.session.instructions.entry.put({
      sessionID,
      key: "simlock-guidance",
      value: checked.context,
    });
}

const resultText = (event) =>
  event.status === "completed" ? event.result.content : event.error.message;

export default {
  id: "simlock",
  async setup(ctx) {
    const cwd = ctx.location.directory;
    const controller = new AbortController();
    await ctx.session.hook("prompt", async ({ sessionID, prompt }) => {
      if (!prompt.text?.startsWith("ledger: ")) return;
      const worker = await call(cwd, { sessionID, prompt: prompt.text });
      if (worker.role) await ctx.storage.set(sessionID, worker);
    });
    await ctx.shell.hook("create.before", (event) => {
      event.env.PATH =
        join(cwd, ".agents/shims") + delimiter + (event.env.PATH ?? process.env.PATH);
    });
    await ctx.tool.hook("execute.before", (event) => before(ctx, cwd, event));
    await ctx.tool.hook("execute.after", async (event) => {
      if (!event.input?.command || !(await ctx.storage.get(event.sessionID))) return;
      const hash = createHash("sha256")
        .update(JSON.stringify(resultText(event)))
        .digest("hex");
      await call(cwd, { sessionID: event.sessionID, command: event.input.command, hash });
    });
    observe(ctx, cwd, controller.signal).catch((error) => {
      if (!controller.signal.aborted) console.warn(error.message);
    });
    return () => controller.abort();
  },
};
