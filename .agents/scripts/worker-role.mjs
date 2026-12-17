// Role carried by a general worker's own assignment, never by the parent's transcript.
// Unknown helpers get no device grant. Old sessions still carry the role as their type.
import { join } from "node:path";
import { firstPrompt } from "./transcripts.mjs";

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
