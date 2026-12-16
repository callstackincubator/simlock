#!/usr/bin/env node
// `node .agents/scripts/protocol-bump-check.mjs [--base <ref>] [--head <ref>]`: the mechanical
// half of the contract-shape rule in toolchain.md. Since <head> (default HEAD) left <base>
// (default origin/main), a code line changed in a contract shape file under src/contract/ and
// a change to PROTOCOL_VERSION_RANGE in protocol.ts (src/contract/protocol/protocol.ts, else src/contract/protocol.ts) go
// together: one without the other is printed and the exit code is 1. Shape files are every .ts
// under src/contract/, family folders included, but tests, any index.ts and the helpers in
// NOT_SHAPES. A commit in the range with the trailer
// `Protocol-bump: none (<reason>)` lets a contract edit that changes no wire shape through (a
// refactor, a client-only error code); whether the reason holds is the review's question.
// The fleet-window record (src/contract/protocol/last-release.ts, ADR 0126) is checked the same
// way: a range that goes from open to closed needs a commit trailer `Fleet-window: broken (<reason>)`,
// and the trailer needs the record closed at <head>.
import { execFileSync } from "node:child_process";

// why: protocol.ts sits flat or in the protocol family folder, and a base from before a move still has the old path.
const PROTOCOL_PATHS = ["src/contract/protocol/protocol.ts", "src/contract/protocol.ts"];
const NOT_SHAPES = new Set([
  "index.ts",
  "console-url.ts",
  "duration.ts",
  "last-release.ts",
  "orientation.ts",
  "os-range.ts",
  "tunnel-frames.ts",
  "version-order.ts",
]);
const RECORD = "src/contract/protocol/last-release.ts";
const RECORD_CLOSED = /LAST_RELEASE[^=]*=\s*\{\s*closed:/;
const RECORD_VERSION = /LAST_RELEASE[^=]*=\s*\{[^}]*version:\s*"([^"]+)"/;
const FLEET_TRAILER = /^Fleet-window: broken \(.+\)\s*$/m;
const RANGE = /PROTOCOL_VERSION_RANGE[^=]*=\s*\{\s*min:\s*(\d+),\s*max:\s*(\d+)/;
const TRAILER = /^Protocol-bump: none \(.+\)\s*$/m;

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at === -1 ? fallback : args[at + 1];
};
const git = (...a) => execFileSync("git", a, { encoding: "utf8" });

const head = option("--head", "HEAD");
const base = git("merge-base", option("--base", "origin/main"), head).trim();

function protocolAt(rev) {
  return PROTOCOL_PATHS.find((path) => {
    try {
      execFileSync("git", ["cat-file", "-e", `${rev}:${path}`], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
}
const PROTOCOL = protocolAt(head) ?? PROTOCOL_PATHS[0];

function range(rev) {
  const path = protocolAt(rev);
  if (path === undefined) return "none";
  const match = RANGE.exec(git("show", `${rev}:${path}`));
  return match === null ? "none" : `${match[1]}..${match[2]}`;
}

function isShape(file) {
  const name = file.slice(file.lastIndexOf("/") + 1);
  return name.endsWith(".ts") && !name.endsWith(".test.ts") && !NOT_SHAPES.has(name);
}

function changesCode(file) {
  return git("diff", "-U0", "-w", base, head, "--", file)
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line))
    .map((line) => line.slice(1).trim())
    .some((line) => line !== "" && !/^(\/\/|\/\*|\*)/.test(line) && !RANGE.test(line));
}

const shapes = git("diff", "--name-only", base, head, "--", "src/contract/")
  .split("\n")
  .filter((file) => file !== "" && isShape(file) && changesCode(file));
const before = range(base);
const after = range(head);
const waived = TRAILER.test(git("log", "--format=%B", `${base}..${head}`));

if (shapes.length > 0 && before === after && !waived) {
  console.log(
    `${shapes.join(", ")}: contract shape changed, but PROTOCOL_VERSION_RANGE stays ${after}. ` +
      `Bump it by one in ${PROTOCOL}, or add the trailer "Protocol-bump: none (<reason>)" to a commit.`,
  );
  process.exit(1);
}
if (shapes.length === 0 && before !== after) {
  console.log(
    `${PROTOCOL}: PROTOCOL_VERSION_RANGE moves ${before} to ${after} with no contract shape change.`,
  );
  process.exit(1);
}

function record(rev) {
  try {
    const text = git("show", `${rev}:${RECORD}`);
    return { closed: RECORD_CLOSED.test(text), version: RECORD_VERSION.exec(text)?.[1] ?? "none" };
  } catch {
    return undefined;
  }
}
const recordBefore = record(base);
const recordAfter = record(head);
const broken = FLEET_TRAILER.test(git("log", "--format=%B", `${base}..${head}`));

if (recordAfter?.closed === true && recordBefore?.closed === false && !broken) {
  console.log(
    `fleet window closed without a "Fleet-window: broken (<reason>)" trailer. Add the trailer to a commit, or keep ${RECORD} open.`,
  );
  process.exit(1);
}
if (broken && recordAfter?.closed !== true) {
  console.log(
    `"Fleet-window: broken" trailer, but last-release.ts still records ${recordAfter?.version ?? "none"}. Close the window in ${RECORD}, or drop the trailer.`,
  );
  process.exit(1);
}
