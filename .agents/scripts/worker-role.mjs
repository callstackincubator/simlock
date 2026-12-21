// Role carried by a general worker's own assignment, never by the parent's transcript.
// worker-role.mjs enter <id> is the first Codex call. Its pre-tool hook binds an
// issued assignment to that session and child even when the prompt is opaque.
// receive <id> reads the planner's spawn action on the execution clone, before launch.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { firstPrompt } from "./transcripts.mjs";
import { attempt, attemptId, directory, once, revision } from "./journal.mjs";

export const entry = (id) => `First run exactly: node .agents/scripts/worker-role.mjs enter ${id}`;

export function standalone(worker) {
  if (worker.driverKind !== "codex") return;
  const id = randomUUID();
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  once(
    join(directory(), id + ".ticket"),
    JSON.stringify({ role: promptRole(worker.prompt.join("\n")), started: Date.now() }),
    "duplicate ticket",
  );
  worker.prompt.splice(3, 0, entry(id));
}

function active(id) {
  if (!attemptId(id)) throw new Error("use the assigned worker ID");
  const ticket = join(directory(), id + ".ticket");
  if (existsSync(ticket)) {
    const data = JSON.parse(readFileSync(ticket, "utf8"));
    if (Date.now() - data.started > 12 * 3600000) throw new Error("expired assignment");
    return data;
  }
  const row = attempt(id);
  if (row.outcome !== "prepared") throw new Error("inactive assignment");
  return { role: row.worker ?? row.stage, assignment: row };
}

// why: a continued worker enters its next assignment in the session that did the last one.
function enterSession(path, id) {
  const held = existsSync(path) ? readFileSync(path, "utf8") : id;
  if (held !== id && !continues(id, held)) throw new Error("session already assigned");
  writeFileSync(path, id, { mode: 0o600 });
}

function continues(id, held) {
  const isRow = (one) => existsSync(join(directory(), one + ".json"));
  if (!isRow(id) || !isRow(held)) return false;
  const thread = attempt(id).continueThread;
  return Boolean(thread) && thread === attempt(held).childThreadId;
}

export function sessionRole(input) {
  if (!input.session_id) return null;
  const key = revision([input.session_id, input.agent_id ?? null]);
  const path = join(directory(), key + ".session");
  const command = input.hook_event_name === "PreToolUse" ? input.tool_input?.command : "";
  const id = /^node \.agents\/scripts\/worker-role\.mjs enter ([\da-f-]+)$/.exec(
    command?.trim(),
  )?.[1];
  if (id) {
    active(id);
    once(join(directory(), id + ".session-owner"), key, "assignment already in use");
    enterSession(path, id);
  }
  if (!existsSync(path)) return null;
  return active(readFileSync(path, "utf8"));
}

function receive(id) {
  const action = JSON.parse(readFileSync(0, "utf8"));
  const role = promptRole(action.prompt.join("\n"));
  if (
    !attemptId(id) ||
    action.id !== id ||
    action.type !== "spawn" ||
    !action.prompt.includes(entry(id)) ||
    !["hardware-verifier", "hardware-fix"].includes(role)
  )
    throw new Error("use the pinned device assignment from the owner");
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  const path = join(directory(), id + ".ticket");
  if (!existsSync(path))
    once(path, JSON.stringify({ role, started: Date.now() }), "duplicate ticket");
  if (active(id).role !== role) throw new Error("different device assignment");
  return role;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "receive") console.log(receive(process.argv[3]));
    else if (process.argv[2] === "enter") console.log(active(process.argv[3]).role);
    else throw new Error("use enter or receive <id>");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

export function promptRole(prompt) {
  const match = /^ledger: [^\n]*\brole=([\w-]+)[^\n]*\nassignment: ([\w-]+)\r?\n/.exec(
    String(prompt ?? "") + "\n",
  );
  if (!match) return undefined;
  const [, tag, role] = match;
  const expected = ["spec", "code", "claims"].includes(tag) ? tag + "-reviewer" : tag;
  if (role !== expected) return undefined;
  return role === "implementer" && /\bstage=hardware-fix\b/.test(match[0]) ? "hardware-fix" : role;
}

export function workerRole(input) {
  if (input.assignedRole) return input.assignedRole;
  const {
    agent_id: id,
    agent_type: type,
    agent_transcript_path: own,
    transcript_path: session,
  } = input;
  if (!own && !session) return type;
  try {
    const file =
      own ??
      (id
        ? join(
            session.replace(/\.jsonl$/, ""),
            "subagents",
            `agent-${id.replace(/^agent-/, "")}.jsonl`,
          )
        : session);
    return promptRole(firstPrompt(file)) ?? type;
  } catch {
    return type;
  }
}
