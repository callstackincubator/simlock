#!/usr/bin/env node
// Lets one machine dispatch in an hour when several run the hourly task. One machine is meant
// to hold it (the `dispatch` skill, "The task on a machine"); when a second one does too, the
// last one to act leaves a stamp, and the others stand down while it is fresh.
//
//   node .agents/scripts/dispatch-turn.mjs [--machine <name>] [--dry-run]
//                                          [--now <iso>] [--stamp <text>]
//
// The stamp is the repository variable `DISPATCH_TURN`, `<iso time> <machine>`. Another
// machine's stamp younger than FRESH_MINUTES: prints `skip: <machine> dispatched <m> min ago`.
// Otherwise (no stamp, this machine's own, an old one, text it did not write) it writes `<now>
// <machine>` and prints `go`. Exit 0 both ways. A read GitHub refuses for any reason but 404 is
// a `go` too, with the reason on stderr: two dispatches in an hour repeat a post, and a claim
// (claim.mjs) still keeps a piece of work to one run.
//
// <name> defaults to the host's name. `--stamp` stands in for the read and `--now` for the
// clock; `--dry-run` writes nothing. The repo is GH_REPO, else the origin remote's owner/name.
import { execFileSync } from "node:child_process";
import os from "node:os";
import { parseArgs } from "node:util";

import { repository } from "./cli-args.mjs";

const FRESH_MINUTES = 50;
const NAME = "DISPATCH_TURN";

function gh(args) {
  return execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function read(nwo) {
  try {
    return {
      known: true,
      stamp: gh(["-X", "GET", `repos/${nwo}/actions/variables/${NAME}`, "-q", ".value"]),
    };
  } catch (error) {
    const said = String(error.stderr ?? error.message).trim();
    if (/HTTP 404/.test(said)) return { known: false, stamp: "" };
    process.stderr.write(`dispatch-turn: cannot read ${NAME}: ${said}\n`);
    return null;
  }
}

function write(nwo, known, value) {
  const at = `repos/${nwo}/actions/variables`;
  if (known) gh(["-X", "PATCH", `${at}/${NAME}`, "-f", `value=${value}`]);
  else gh(["-X", "POST", at, "-f", `name=${NAME}`, "-f", `value=${value}`]);
}

// why: only another machine's stamp, and only a fresh one, stands this machine down; text it did
// not write, a stamp of its own and one from the future do not.
function standDown(stamp, machine, now) {
  const [, at, who] = /^(\S+) (.+)$/.exec(stamp) ?? [];
  if (who === undefined || who === machine) return null;
  const minutes = Math.floor((now.getTime() - new Date(at).getTime()) / 60_000);
  const fresh = minutes >= 0 && minutes < FRESH_MINUTES;
  return fresh ? `skip: ${who} dispatched ${minutes} min ago` : null;
}

function main() {
  const { values } = parseArgs({
    options: {
      machine: { type: "string", default: os.hostname() },
      now: { type: "string" },
      stamp: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const now = values.now === undefined ? new Date() : new Date(values.now);
  const given = values.stamp !== undefined;
  const nwo = given && values["dry-run"] ? null : repository();
  const found = given ? { known: true, stamp: values.stamp } : read(nwo);
  const skip = found === null ? null : standDown(found.stamp, values.machine, now);
  if (skip !== null) return console.log(skip);
  if (found !== null && !values["dry-run"]) {
    write(nwo, found.known, `${now.toISOString()} ${values.machine}`);
  }
  return console.log("go");
}

main();
