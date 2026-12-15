import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "reread-note.mjs",
);

// why: one session of its own per test: a checkout with one file, a transcript and a state folder.
function session() {
  // why: a command line names a path with "/" on every host, as a shell does.
  const dir = mkdtempSync(join(tmpdir(), "reread-note-")).replaceAll("\\", "/");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
  const file = join(dir, "src", "a.ts");
  writeFileSync(file, "const a = 1;\n".repeat(50));
  const transcript = join(dir, "s1.jsonl");
  writeFileSync(transcript, "");
  let turns = 0;
  const turn = (to = transcript) =>
    appendFileSync(
      to,
      `${JSON.stringify({ type: "assistant", message: { id: `msg_${++turns}`, content: [] } })}\n`,
    );
  // why: each call is a turn of its own unless the test says the agent made none.
  const call = (tool: string, toolInput: object, extra: object = {}, ownTurn = true) => {
    if (ownTurn) turn();
    const out = spawnSync("node", [SCRIPT], {
      input: JSON.stringify({
        session_id: "s1",
        transcript_path: transcript,
        cwd: dir,
        tool_name: tool,
        tool_input: toolInput,
        ...extra,
      }),
      encoding: "utf8",
      env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir },
    }).stdout;
    return out === "" ? "" : (JSON.parse(out).hookSpecificOutput.additionalContext as string);
  };
  return {
    dir,
    file,
    transcript,
    turn,
    call,
    bash: (command: string, extra: object = {}) => call("Bash", { command }, extra),
    read: (toolInput: object = {}, extra: object = {}) =>
      call("Read", { file_path: file, ...toolInput }, extra),
  };
}

describe("reread-note.mjs", () => {
  it("says nothing on a first read, and names the file, the lines and the turn of the first read on the same read again", () => {
    const s = session();

    expect(s.bash("sed -n '1,20p' src/a.ts")).toBe("");
    s.turn();

    expect(s.bash("sed -n '1,20p' src/a.ts")).toBe(
      "You read src/a.ts lines 1-20 at turn 1; it has not changed.",
    );
    expect(s.bash("cd src && sed -n 1,20p a.ts")).toBe(
      "You read a.ts lines 1-20 at turn 1; it has not changed.",
    );
  });

  it("counts a read as a re-read when an earlier read by any tool covers its lines, and not when it reaches past them", () => {
    const s = session();
    expect(s.read({ offset: 11, limit: 20 })).toBe("");

    expect(s.bash("sed -n '11,20p' src/a.ts")).toBe(
      "You read src/a.ts lines 11-20 at turn 1; it has not changed.",
    );
    expect(s.read({ offset: 15, limit: 16 })).toBe(
      `You read ${s.file} lines 15-30 at turn 1; it has not changed.`,
    );
    expect(s.bash("sed -n '11,31p' src/a.ts")).toBe("");
    expect(s.bash("head -n 10 src/a.ts")).toBe("");
    expect(s.bash("cat src/a.ts")).toBe("");
    expect(s.bash("head -5 src/a.ts; cat src/a.ts")).toBe(
      "You read src/a.ts lines 1-5 at turn 5; it has not changed.\n" +
        "You read src/a.ts in full at turn 6; it has not changed.",
    );
    expect(s.read()).toBe(`You read ${s.file} in full at turn 6; it has not changed.`);
  });

  it("takes the lines a Read call returned from its answer, so a file the tool cut short is not read in full", () => {
    const s = session();
    const cut = { tool_response: { file: { startLine: 1, numLines: 30, totalLines: 50 } } };
    expect(s.read({}, cut)).toBe("");

    expect(s.bash("sed -n '31,50p' src/a.ts")).toBe("");
    expect(s.bash("sed -n '1,30p' src/a.ts")).toBe(
      "You read src/a.ts lines 1-30 at turn 1; it has not changed.",
    );
  });

  it("says nothing once the file has changed since the read", () => {
    const s = session();
    expect(s.bash("cat src/a.ts")).toBe("");
    expect(s.bash("cat src/a.ts")).toBe("You read src/a.ts in full at turn 1; it has not changed.");

    writeFileSync(s.file, "const a = 2;\n".repeat(50));
    utimesSync(s.file, new Date(), new Date(Date.now() + 5_000));

    expect(s.bash("cat src/a.ts")).toBe("");
    expect(s.bash("cat src/a.ts")).toBe("You read src/a.ts in full at turn 3; it has not changed.");
  });

  it("forgets the reads from before a compaction", () => {
    const s = session();
    expect(s.bash("cat src/a.ts")).toBe("");
    expect(s.bash("cat src/a.ts")).not.toBe("");

    appendFileSync(
      s.transcript,
      `${JSON.stringify({ type: "system", subtype: "compact_boundary" })}\n`,
    );

    expect(s.bash("cat src/a.ts")).toBe("");
  });

  it("keeps each agent's reads apart, and reads a sub-agent's turns and compactions from its own transcript", () => {
    const s = session();
    const own = join(s.dir, "s1", "subagents", "agent-a1.jsonl");
    const agent = { agent_id: "a1" };
    expect(s.bash("cat src/a.ts")).toBe("");

    s.turn(own);
    expect(s.call("Bash", { command: "cat src/a.ts" }, agent, false)).toBe("");
    s.turn(own);
    expect(s.call("Bash", { command: "cat src/a.ts" }, agent, false)).toBe(
      "You read src/a.ts in full at turn 1; it has not changed.",
    );

    appendFileSync(own, `${JSON.stringify({ type: "system", subtype: "compact_boundary" })}\n`);
    s.turn(own);

    expect(s.call("Bash", { command: "cat src/a.ts" }, agent, false)).toBe("");
    expect(s.bash("cat src/a.ts")).not.toBe("");
  });

  it.each([
    "cat src/a.ts | head -5",
    "cat src/a.ts | grep -n const",
    "cat src/a.ts > copy.ts",
    "grep -n const src/a.ts",
    "cat src/missing.ts",
    "cat src",
  ])("counts no read for a command that prints no known lines of a file: %s", (command) => {
    const s = session();
    expect(s.bash("cat src/a.ts")).toBe("");
    expect(s.bash("cat src/a.ts")).not.toBe("");

    expect(s.bash(command)).toBe("");
    expect(s.bash(command)).toBe("");
  });

  it("says nothing about two reads of the same lines in one turn", () => {
    const s = session();

    expect(s.bash("cat src/a.ts")).toBe("");
    expect(s.call("Bash", { command: "cat src/a.ts" }, {}, false)).toBe("");
  });
});
