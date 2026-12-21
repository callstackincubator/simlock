import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "fast-track.mjs",
);
const FOOTER = "*Written by an agent.*";

interface World {
  readonly state?: string;
  readonly labels?: readonly string[];
  readonly assignees?: readonly string[];
  readonly comments?: readonly (string | { body: string; by: string })[];
  readonly repro?: boolean;
  readonly files?: readonly string[];
  readonly prComments?: readonly string[];
  readonly permissions?: Readonly<Record<string, string>>;
  readonly reporter?: string;
  readonly paused?: string;
  readonly merged?: readonly Merged[];
}

// why: a closed PR as the cap reads it: its branch, how long ago it merged (never, when
// absent), and the labels of the bug the branch names.
interface Merged {
  readonly ref: string;
  readonly hoursAgo?: number;
  readonly labels?: readonly string[];
  readonly closes?: number;
}

// why: the fake answers the REST calls the script makes on issue 5 and PR 9, and records every
// call that changes a label.
const FAKE_GH = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const d = process.env.FAKE_GH_DIR;
const world = JSON.parse(fs.readFileSync(d + "/world.json", "utf8"));
const args = process.argv.slice(2);
const [, , method, path] = args;
const at = (/^repos\/o\/r\/(.*)$/.exec(path ?? "") ?? [])[1] ?? "";
const out = (v) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
const missing = () => { process.stderr.write("gh: Not Found (HTTP 404)\n"); process.exit(1); };
const page = (items) => (args.includes("page=1") ? items : []);
if (method === "GET" && at === "actions/variables/AGENTS_PAUSED") {
  if (world.paused === undefined) missing();
  process.stdout.write(world.paused + "\n");
  process.exit(0);
}
if (method === "GET" && at === "issues/5") out({ state: world.state, user: { login: world.reporter }, labels: world.labels.map((name) => ({ name })), assignees: world.assignees.map((login) => ({ login })) });
const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
if (method === "GET" && at === "pulls") out(page(world.merged.map((m) => ({ head: { ref: m.ref }, body: m.closes === undefined ? null : "Closes #" + m.closes, merged_at: m.hoursAgo === undefined ? null : ago(m.hoursAgo), updated_at: ago(m.hoursAgo ?? 1) }))));
const fixed = world.merged.find((m) => "issues/" + (m.closes ?? m.ref.slice(4)) === at);
if (method === "GET" && fixed !== undefined) out({ labels: (fixed.labels ?? ["fast-track"]).map((name) => ({ name })) });
if (method === "GET" && at === "issues/5/comments") out(page(world.comments.map((c) => (typeof c === "string" ? { body: c, user: { login: "ann" }, author_association: "MEMBER" } : { body: c.body, user: { login: c.by }, author_association: "MEMBER" }))));
const who = /^collaborators\/(.+)\/permission$/.exec(at);
if (method === "GET" && who !== null) world.permissions[who[1]] === undefined ? missing() : out({ permission: world.permissions[who[1]] });
if (method === "GET" && at === "branches/bug/5-repro") world.repro ? out({ name: "bug/5-repro" }) : missing();
if (method === "GET" && at === "pulls/9/files") out(page(world.files.map((filename) => ({ filename }))));
if (method === "GET" && at === "issues/9/comments") out(page(world.prComments.map((body) => ({ body }))));
if ((method === "POST" && at === "issues/5/labels") || (method === "DELETE" && at === "issues/5/labels/bug:new")) {
  fs.appendFileSync(d + "/calls", method + " " + args.slice(4).filter((a) => a !== "-f").join(" ") + "\n");
  out([]);
}
process.stderr.write("fake gh: unexpected: " + args.join(" ") + "\n");
process.exit(9);
`;

const report = (facts: Record<string, string> = {}) =>
  [
    "## Reproduction",
    "`src/a.test.ts` fails.",
    "## Root cause",
    "Defect: `src/a.ts:12` drops the lease.",
    "## Simplest fix",
    "Keep it.",
    "## Alternatives rejected",
    "- a — no",
    "## Risk",
    "- b",
    "## Fast track",
    ...[
      "Fix tried",
      "One component",
      "Nothing public broken",
      "No ADR or rule changed",
      "One fix",
    ].map((name) => `- ${name}: ${facts[name] ?? "yes"}`),
    "",
    FOOTER,
  ].join("\n");

const brief = (facts: Record<string, string> = {}) =>
  [
    "## Spec brief",
    "The lease timeout's default becomes ten minutes.",
    "## Small change",
    ...["Decided", "One PR", "Inside the decisions", "Nothing broken"].map(
      (name) => `- ${name}: ${facts[name] ?? "yes"}`,
    ),
    "## Done when",
    "- `simlock config show` prints the new default.",
    "",
    FOOTER,
  ].join("\n");

function fastTrack(world: World, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "fast-track-"));
  const filled = {
    state: "open",
    labels: ["bug:new"],
    assignees: [],
    comments: [report()],
    repro: true,
    files: ["src/leasing/a.ts", "src/leasing/a.test.ts"],
    prComments: [],
    permissions: { ann: "write", bob: "admin", eve: "read" },
    reporter: "ann",
    merged: [],
    ...world,
  };
  writeFileSync(join(dir, "world.json"), JSON.stringify(filled));
  writeFakeCommand(dir, "gh", FAKE_GH);
  const result = spawnSync(process.execPath, [SCRIPT, "5", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...fakeCommandEnv(dir), FAKE_GH_DIR: dir, GH_REPO: "o/r" },
  });
  const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8") : "";
  return { status: result.status, out: result.stdout + result.stderr, calls };
}

// why: each case spawns node and a fake gh several times; under a loaded suite run the default
// five seconds is not enough.
describe("fast-track.mjs entry check", { timeout: 30_000 }, () => {
  it("moves a bug:new issue whose report says yes five times to bug:ready, labelled fast-track", () => {
    const result = fastTrack({});

    expect(result).toMatchObject({ status: 0, out: "fast-track: #5 is bug:ready\n" });
    expect(result.calls).toBe("POST labels[]=bug:ready labels[]=fast-track\nDELETE \n");
  });

  it("holds every bug and changes no label while agents are paused", () => {
    const result = fastTrack({ paused: "main is red" });

    expect(result).toEqual({
      status: 1,
      out: "fast-track: #5 held: agents are paused: main is red. Resume: gh variable delete AGENTS_PAUSED\n",
      calls: "",
    });
  });
});

// why: as above, each case spawns node and a fake gh several times, which a loaded suite run
// stretches past the default.
describe("fast-track.mjs on a request", { timeout: 30_000 }, () => {
  const request = { labels: ["request:new"], comments: [brief()], repro: false };

  it("labels fast-track a request:new issue whose brief says yes four times, and leaves its state label", () => {
    const result = fastTrack(request);

    expect(result).toEqual({
      status: 0,
      out: "fast-track: #5 is a small change\n",
      calls: "POST labels[]=fast-track\n",
    });
    expect(fastTrack(request, "--dry-run")).toEqual({
      status: 0,
      out: "fast-track: #5 would be a small change\n",
      calls: "",
    });
  });
});
