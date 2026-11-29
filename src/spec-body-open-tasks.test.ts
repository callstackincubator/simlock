import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC_BODY = pathToFileURL(join(ROOT, ".agents", "scripts", "spec-body.mjs")).href;

// why: the fake answers the open-task query in two pages, the second only to `after:"c1"`, logs
// each query, and answers with no repository when FAKE_GH_NO_REPO is set.
const FAKE_GH = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const query = process.argv.slice(2).find((a) => a.startsWith("query=")) ?? "";
fs.appendFileSync(process.env.FAKE_GH_LOG, query.replace(/\s+/g, " ") + "\n");
const issue = (number) => ({ number, state: "OPEN", body: "", labels: { nodes: [{ name: "task:ready" }] }, assignees: { nodes: [] }, parent: { number: 1 }, subIssues: { nodes: [] }, closedByPullRequestsReferences: { nodes: [] } });
const page = query.includes('after:"c1"')
  ? { pageInfo: { hasNextPage: false, endCursor: "c2" }, nodes: [issue(3)] }
  : { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [issue(1), issue(2)] };
const repository = process.env.FAKE_GH_NO_REPO ? null : { issues: page };
process.stdout.write(JSON.stringify({ data: { repository } }));
`;

function openTasks(extra: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "spec-body-"));
  writeFakeCommand(dir, "gh", FAKE_GH);
  const log = join(dir, "queries.log");
  const script = `import { openTasks } from ${JSON.stringify(SPEC_BODY)};
process.stdout.write(JSON.stringify(openTasks(null).map((t) => t.number)));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...fakeCommandEnv(dir), GH_REPO: "o/r", FAKE_GH_LOG: log, ...extra },
  });
  const queries = (() => {
    try {
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  })();
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, queries };
}

describe("spec-body.mjs openTasks from GitHub", () => {
  it("reads every page of open tasks, asking for the next page after the last cursor", () => {
    const result = openTasks();

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([1, 2, 3]);
    expect(result.queries).toHaveLength(2);
    expect(result.queries[0]).not.toContain("after:");
    expect(result.queries[1]).toContain('after:"c1"');
  });

  it("fails naming the missing list when GitHub answers with no repository", () => {
    const result = openTasks({ FAKE_GH_NO_REPO: "1" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("spec-body: GitHub did not list the open tasks");
  });
});
