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

  it("with --dry-run prints the decision and changes no label", () => {
    const pass = fastTrack({}, "--dry-run");
    const hold = fastTrack({ comments: [report({ "One fix": "no — two ways" })] }, "--dry-run");

    expect(pass).toEqual({ status: 0, out: "fast-track: #5 would be bug:ready\n", calls: "" });
    expect(hold).toMatchObject({ status: 1, calls: "" });
    expect(hold.out).toContain("fast-track: #5 held: One fix: no — two ways");
  });

  it("also labels fast-track-review a bug whose reporter cannot write to the repo", () => {
    const outsider = fastTrack({ reporter: "eve" });
    const unknown = fastTrack({ reporter: "gone" }, "--dry-run");

    expect(outsider.status).toBe(0);
    expect(outsider.out).toBe(
      "fast-track: #5 is bug:ready and fast-track-review (reported by eve, who cannot write to the repo: the maintainer merges the fix)\n",
    );
    expect(outsider.calls).toBe(
      "POST labels[]=bug:ready labels[]=fast-track labels[]=fast-track-review\nDELETE \n",
    );
    expect(unknown).toMatchObject({ status: 0, calls: "" });
    expect(unknown.out).toContain("would be bug:ready and fast-track-review (reported by gone,");
  });

  it("holds every bug and changes no label while agents are paused", () => {
    const result = fastTrack({ paused: "main is red" });

    expect(result).toEqual({
      status: 1,
      out: "fast-track: #5 held: agents are paused: main is red. Resume: gh variable delete AGENTS_PAUSED\n",
      calls: "",
    });
  });

  it("reads the newest report, and passes a person's comments before it and an agent's after it", () => {
    const result = fastTrack({
      comments: [
        "It also happens on Android.",
        report({ "One component": "no — leasing and the daemon" }),
        { body: `Supersedes the report above.\n\n${report()}`, by: "bob" },
        `Opened #6 for the stale doc.\n\n${FOOTER}`,
      ],
    });

    expect(result.status).toBe(0);
  });

  it.each([
    ["a closed issue", { state: "closed" }, "the issue is closed"],
    ["a bug the maintainer already took", { labels: ["bug:ready"] }, "carries bug:ready"],
    ["an assigned issue", { assignees: ["ann"] }, "assigned to ann"],
    ["an issue with no report", { comments: [`Seen.\n\n${FOOTER}`] }, "no triage report"],
    [
      "a report written before the fast track",
      { comments: [report().replace(/## Fast track\n(?:- .*\n)+/, "")] },
      "no Fast track section",
    ],
    [
      "a report with the lines of the first fast track",
      { comments: [report().replace("- One component: yes", "- Defect: yes")] },
      "no Fast track section with the five lines",
    ],
    [
      "a report that says no once",
      { comments: [report({ "One fix": "no — agent-device could carry it" })] },
      "One fix: no — agent-device could carry it",
    ],
    [
      "a person's reply after the report",
      { comments: [report(), "Not sure about the fix."] },
      "a person commented after the report",
    ],
    [
      "a report from an account that cannot write to the repo",
      { comments: [report({ "Fix tried": "no — too large" }), { body: report(), by: "eve" }] },
      "not from an account that can write to the repo",
    ],
    [
      "a comment with the agent footer from an account that cannot write to the repo",
      { comments: [report(), { body: `Looks right.\n\n${FOOTER}`, by: "eve" }] },
      "a person commented after the report",
    ],
    [
      "a report from an account the repo does not know",
      { comments: [{ body: report(), by: "gone" }] },
      "not from an account that can write to the repo",
    ],
    ["a missing reproduction branch", { repro: false }, "bug/5-repro does not exist"],
  ] satisfies [string, World, string][])("holds %s and changes no label", (_, world, why) => {
    const result = fastTrack(world);

    expect(result.status).toBe(1);
    expect(result.out).toContain("fast-track: #5 held:");
    expect(result.out).toContain(why);
    expect(result.calls).toBe("");
  });
});

describe("fast-track.mjs exit check", { timeout: 30_000 }, () => {
  const tracked = { labels: ["bug:ready", "fast-track"] };

  it("passes a small fix of a fast-tracked bug", () => {
    expect(fastTrack(tracked, "--pr", "9")).toMatchObject({
      status: 0,
      out: "fast-track: #5 PR #9 passes the exit check\n",
    });
  });

  it("checks nothing on a bug the maintainer set ready", () => {
    const result = fastTrack(
      { labels: ["bug:ready"], files: ["src/leasing/a.ts", "src/daemon/b.ts"] },
      "--pr",
      "9",
    );

    expect(result).toMatchObject({ status: 0 });
    expect(result.out).toContain("was not fast-tracked");
  });

  it.each([
    [
      "whose source spans two components",
      { files: ["src/leasing/a.ts", "src/daemon/b.ts", "src/daemon/c.ts"] },
      "changes source in 2 components (src/daemon, src/leasing), and a fast-tracked fix stays in one",
    ],
    [
      "that also changes a root file",
      { files: ["src/leasing/a.ts", "package.json"] },
      "changes source in 2 components (src/leasing, the root)",
    ],
    ["that bumps the protocol", { files: ["src/contract/protocol.ts"] }, "the protocol version"],
    [
      "that bumps the protocol from its own folder",
      { files: ["src/contract/protocol/protocol.ts"] },
      "the protocol version",
    ],
    ["that changes an ADR", { files: ["docs/internal/adr/0005-x.md"] }, "an ADR"],
    [
      "with a decision taken in delivery",
      { prComments: [`## Decision taken\n\n**Question:** x\n\n${FOOTER}`] },
      'has a "Decision taken" comment',
    ],
  ] satisfies [string, World, string][])("holds a fast-tracked fix %s", (_, world, why) => {
    const result = fastTrack({ ...tracked, ...world }, "--pr", "9");

    expect(result.status).toBe(1);
    expect(result.out).toContain(why);
    expect(result.out).toContain("Remove the fast-track label from #5");
  });

  it("holds the fix of a bug labelled fast-track-review, whatever its size, and with fast-track removed", () => {
    const both = fastTrack(
      { labels: ["bug:ready", "fast-track", "fast-track-review"] },
      "--pr",
      "9",
    );
    const alone = fastTrack({ labels: ["bug:ready", "fast-track-review"] }, "--pr", "9");

    expect(both.status).toBe(1);
    expect(both.out).toBe(
      "fast-track: #5 held: it carries fast-track-review, so the maintainer merges PR #9. " +
        "Remove the fast-track-review and fast-track labels from #5 to let it merge.\n",
    );
    expect(alone.status).toBe(1);
    expect(alone.out).toContain("Remove the fast-track-review label from #5 to let it merge.");
  });

  it.each([
    ["with fast-track-review removed", ["bug:ready", "fast-track"]],
    ["set ready by hand", ["bug:ready"]],
  ])("holds the fix of an outsider's bug %s: who wrote it is read from GitHub", (_, labels) => {
    const result = fastTrack({ reporter: "eve", labels }, "--pr", "9");

    expect(result.status).toBe(1);
    expect(result.out).toBe(
      "fast-track: #5 held: its reporter eve cannot write to the repo, so the maintainer merges PR #9. The maintainer merges it by hand.\n",
    );
  });

  it("holds the ninth fix of a fast-tracked bug in 24 hours, and passes the eighth", () => {
    const day = (count: number): Merged[] => [
      { ref: "bug/100", hoursAgo: 25 },
      { ref: "bug/101", hoursAgo: 2, labels: ["bug:ready"] },
      { ref: "task/102", hoursAgo: 2 },
      { ref: "bug/103" },
      ...Array.from({ length: count }, (_, i) => ({ ref: `bug/${200 + i}`, hoursAgo: i + 1 })),
    ];

    expect(fastTrack({ ...tracked, merged: day(7) }, "--pr", "9").status).toBe(0);
    const ninth = fastTrack({ ...tracked, merged: day(8) }, "--pr", "9");
    expect(ninth.status).toBe(1);
    expect(ninth.out).toContain(
      "8 fast-track fixes merged in the last 24 hours (#200, #201, #202, #203, #204, #205, #206, #207), the most a day takes. " +
        "Remove the fast-track label from #5",
    );
  });

  it("counts a merge whose body closes a fast-track bug, whatever its branch", () => {
    const day = (closed: string[]): Merged[] => [
      ...Array.from({ length: 7 }, (_, i) => ({ ref: `bug/${200 + i}`, hoursAgo: i + 1 })),
      { ref: "chore/x", hoursAgo: 1, closes: 300, labels: closed },
    ];

    expect(fastTrack({ ...tracked, merged: day(["bug:ready"]) }, "--pr", "9").status).toBe(0);
    const ninth = fastTrack({ ...tracked, merged: day(["fast-track"]) }, "--pr", "9");
    expect(ninth.status).toBe(1);
    expect(ninth.out).toContain("(#200, #201, #202, #203, #204, #205, #206, #300)");
  });

  it("does not count merges for a bug the maintainer set ready", () => {
    const merged = Array.from({ length: 9 }, (_, i) => ({ ref: `bug/${200 + i}`, hoursAgo: 1 }));

    expect(fastTrack({ labels: ["bug:ready"], merged }, "--pr", "9").status).toBe(0);
  });

  it.each([
    ["of any size in one component", Array.from({ length: 30 }, (_, i) => `src/leasing/f${i}.ts`)],
    ["that touches a surface file of its component", ["src/cli/tree.ts", "src/cli/run.ts"]],
    [
      "whose tests and docs are in other components",
      [
        "src/leasing/a.ts",
        "src/daemon/b.test.ts",
        "e2e/lease.test.ts",
        "src/daemon/AGENTS.md",
        "website/src/content/docs/docs/reference/config.mdx",
      ],
    ],
    ["in a package", ["packages/e2e/src/index.ts", "packages/e2e/src/run.ts"]],
  ])("passes a fast-tracked fix %s", (_, files) => {
    expect(fastTrack({ ...tracked, files }, "--pr", "9").status).toBe(0);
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

  it.each([
    [
      "a brief that says no once",
      { comments: [brief({ Decided: "no — the request names no default" })] },
      "Decided: no — the request names no default",
    ],
    [
      "a brief that asks questions",
      { comments: [`## Spec brief\n\n1. Which default?\n\n${FOOTER}`] },
      "it has no Spec brief with a Small change section",
    ],
    [
      "a brief with three lines",
      { comments: [brief().replace("- One PR: yes\n", "")] },
      "its brief has no Small change section with the four lines",
    ],
    [
      "a brief from an account that cannot write to the repo",
      { comments: [{ body: brief(), by: "eve" }] },
      "its newest brief is not from an account that can write to the repo",
    ],
    [
      "a person's reply after the brief",
      { comments: [brief(), "Make it fifteen."] },
      "a person commented after the brief",
    ],
    [
      "a request an outsider wrote",
      { reporter: "eve" },
      "its author eve cannot write to the repo: the maintainer starts it, or adds fast-track",
    ],
    ["an assigned request", { assignees: ["ann"] }, "assigned to ann"],
    [
      "a request already on the fast track",
      { labels: ["request:new", "fast-track"] },
      "it already carries fast-track",
    ],
    ["a feature in spec", { labels: ["feature:spec"] }, "carries feature:spec, not bug:new"],
  ] satisfies [string, World, string][])("holds %s and changes no label", (_, world, why) => {
    const result = fastTrack({ ...request, ...world });

    expect(result.status).toBe(1);
    expect(result.out).toContain("fast-track: #5 held:");
    expect(result.out).toContain(why);
    expect(result.calls).toBe("");
  });

  it("holds the PR of a fast-tracked request as it holds a bug's", () => {
    const tracked = { labels: ["request:new", "fast-track"] };

    expect(fastTrack({ ...tracked, files: ["src/core/a.ts"] }, "--pr", "9").status).toBe(0);
    const wide = fastTrack({ ...tracked, files: ["src/core/a.ts", "ui/src/b.tsx"] }, "--pr", "9");
    expect(wide.status).toBe(1);
    expect(wide.out).toContain("changes source in 2 components (src/core, ui)");
  });
});
