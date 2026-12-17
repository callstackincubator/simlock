import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const SCRIPT = join(ROOT, ".agents", "scripts", "spec-lint.mjs");

export const SHA = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: ROOT,
  encoding: "utf8",
}).trim();

export const FOOTER = "*Written by an agent.*";

export const FENCE = "```";

export function write(name: string, text: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "spec-lint-")), name);
  writeFileSync(file, text);
  return file;
}

function run(script: string, args: string[]) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return error as { status: number; stdout: string; stderr: string };
  }
}

export function lint(args: string[]) {
  const { status, stdout } = run(SCRIPT, args);
  return { status, lines: stdout.split("\n").filter((l) => l !== "") };
}

export function skeleton(body: string, task: string) {
  const world = write("world.json", JSON.stringify({ 200: { body } }));
  const { status, stdout, stderr } = run(join(ROOT, ".agents", "scripts", "spec-body.mjs"), [
    "task-skeleton",
    "200",
    task,
    "--world",
    world,
  ]);
  return { status, stdout, stderr: stderr.trim() };
}

export function lintTask(body: string, parent: string | null = FEATURE) {
  return lint([
    "100",
    "--body-file",
    write("task.md", body),
    ...(parent === null ? [] : ["--parent-file", write("parent.md", parent)]),
    "--world",
    write("world.json", JSON.stringify({ 100: { parent: 50 } })),
  ]);
}

export const swap = (from: string, to: string) => (body: string) => {
  expect(body).toContain(from);
  return body.replace(from, to);
};

export const TASK = `Part of #50.

## Scope

An operator's config file is read. Gone wrong: the daemon starts with defaults.

## Technical spec

Commit ${SHA.slice(0, 9)}.

### Rows

Behaviours: B1, B2. Stored state: S1. Existing code: X1.

### Facts

| #  | Fact | Source |
| -- | ---- | ------ |
| F1 | \`loadConfig\` reads the file. | \`src/core/config/config.ts:1-2\`, \`:3\` |
| F2 | The package has a name. | \`package.json:2\`; \`node_modules/zod/package.json:9999\` |

### Modules touched

Searches: \`loadConfig\` (2 hits).

- \`src/core/config/config.ts\`, from \`core/config/config.ts:1\`.

### Rules in play

- Architecture rule 10, "one decision in one place": \`v1.2.3:src/far.ts:7\` is read once.

### Tests

Seam: \`loadConfig\`, modelled on \`src/diff-kind.test.ts\`.

- B1: an operator's config is read: a number or an object accepted, a bad value refused.
- B2: an operator sees the path of a config that does not parse.

## Done when

- \`pnpm test:changed\` passes.

## Out of scope

## Depends on

${FOOTER}
`;

export const feature = (tasks: [string, string]) => `Request: none

## Problem

Agents wait.

## Who it is for

An operator.

## Outcome

They do not wait.

## How it works for the user

${FENCE}mermaid
flowchart LR
  A --> B
${FENCE}

## Examples

## What could go wrong

## Words used

none

## Non-goals

## Completion conditions

- The worker keeps the profile (B1, S1).

## Open questions

## Decisions

- ADR 0001 — one: two.

## Behaviours

| Id | Behaviour (invoker, action, what it sees) | Seam (reached: n/n) | Cases | Task |
| -- | --- | --- | --- | --- |
| B1 | An operator's config is read | \`loadConfig\`; reached: 3/3 | \`2\`; \`{}\`; \`0\` refused (today: accepted) | ${tasks[0]} |
| B2 | An operator sees the path of a config that does not parse | \`loadConfig\`; reached: 1/1 | bad JSON (today: no path) | ${tasks[0]} |
| B3 | A caller reads the profile over the socket | dispatcher; reached: 2/2 | present; absent (today: unknown method) | ${tasks[1]} |

## Stored state

| Id | What and where | Created, changed, deleted by | Listed or swept by | A restart mid-step leaves | Written by the old version, or under the old default | Absent or pruned | Schema step | Task | Used by |
| -- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | Table \`profiles\`, read in \`src/core/config/config.ts:1\` | created at start | doctor | nothing | no table: created empty | — | \`registry +1\` | ${tasks[0]} | ${tasks[1]} |

## Interfaces

| Id | What | Shape and bounds | Errors and limits | Shown on | Where | Task | Used by |
| -- | --- | --- | --- | --- | --- | --- | --- |
| I1 | \`profile.get\` | \`name\`: 1 to 64 characters; bumps the protocol by one | \`UNKNOWN_PROFILE\`: \`no profile named "<name>"\` | the \`profile.get\` answer (B3); doctor (not shown: lists no profiles) | \`src/core/config/config.ts\` | ${tasks[1]} | — |

## Existing code

Commit ${SHA.slice(0, 9)}.

Searches: \`loadConfig\` → 2 hits: 1 rows, 1 unaffected.

| Id | Code (path:line) | Today | With this feature | Handled by |
| -- | --- | --- | --- | --- |
| X1 | \`src/core/config/config.ts:1-2\` | reads the file | also reads profiles | S1 |

## Tasks

- ${tasks[0]} Keep the profile.
- ${tasks[1]} Read it over the socket.

${FOOTER}
`;

export const FEATURE = feature(["#100", "#102"]);

export const SOCKET_TASK = `### Rows

Behaviours: B3. Interfaces: I1.

### Tests

Seam line.

- B3: a caller reads the profile over the socket: present, absent.

## Depends on

- #100
`;

export const WORLD = {
  200: { labels: ["feature:planned"], subIssues: [100, 102] },
  100: { body: TASK, labels: ["task:ready"], parent: 50 },
  102: { body: SOCKET_TASK, labels: ["task:ready"] },
};

export function lintFeature(body: string, world: Record<string, unknown> = WORLD) {
  return lint([
    "200",
    "--feature",
    "--body-file",
    write("feature.md", body),
    "--world",
    write("world.json", JSON.stringify(world)),
  ]);
}
