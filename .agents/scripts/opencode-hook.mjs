// OpenCode v2 server hooks send assignment, tool, result and idle events on stdin.
// Only exact task text can associate session usage with a journal attempt.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promptRole } from "./worker-role.mjs";
import { attempt, journal, meter, revision } from "./journal.mjs";
import { transcriptUsage } from "./journal-usage.mjs";

function run(script, data) {
  const file = fileURLToPath(new URL(`./${script}.mjs`, import.meta.url));
  const child = spawnSync(process.execPath, [file], {
    input: JSON.stringify(data),
    encoding: "utf8",
    env: { ...process.env, SIMLOCK_HARNESS: "opencode" },
  });
  if (child.status !== 0) throw new Error(child.stderr.trim() || `${script} failed`);
  return child.stdout ? JSON.parse(child.stdout).hookSpecificOutput : {};
}

function identify(prompt) {
  const hash = revision(prompt);
  const row = [...journal(), ...journal(true)].find(
    (r) => r.promptHash === hash && r.outcome === "prepared",
  );
  return { role: promptRole(prompt), id: row?.id };
}

function edits(tool, input) {
  if (["edit", "write"].includes(tool)) return [input.file_path ?? input.path];
  if (!["patch", "apply_patch"].includes(tool)) return [];
  return [
    ...String(input.patchText ?? input.input).matchAll(
      /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm,
    ),
  ].map((m) => m[1]);
}

function check({ sessionID, tool, input, worker, tokens, messageID }) {
  const shell = ["shell", "bash"].includes(tool);
  const data = {
    session_id: sessionID,
    agent_id: worker ? sessionID : undefined,
    assignedRole: worker?.role,
    cwd: process.cwd(),
    tool_name: shell ? "Bash" : tool,
    tool_input: input,
  };
  if (worker) run("budget-guard", { ...data, meter: tokens ?? {}, messageID });
  const notes = contexts(data, tool, input, shell);
  const checked = shell ? run("tool-guard", data) : {};
  notes.push(checked.additionalContext);
  return { command: checked.updatedInput?.command, context: notes.filter(Boolean).join("\n") };
}

function contexts(data, tool, input, shell) {
  const files = edits(tool, input);
  const notes = [];
  for (const file_path of files)
    notes.push(
      run("edit-hook", { ...data, tool_name: "Edit", tool_input: { file_path } }).additionalContext,
    );
  if (shell || files.length || tool === "read")
    notes.push(
      run("manual-hook", { ...data, tool_input: { ...input, pattern: files.join(" ") } })
        .additionalContext,
    );
  return notes;
}

function main(event) {
  if (event.prompt) return identify(event.prompt);
  if (event.messages) {
    const row = attempt(event.worker.id);
    meter(row, transcriptUsage(row, event.messages));
    return {};
  }
  if (event.hash)
    return run("budget-guard", { session_id: event.sessionID, meter: {}, result: event });
  return check(event);
}

try {
  console.log(JSON.stringify(main(JSON.parse(readFileSync(0, "utf8")))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
