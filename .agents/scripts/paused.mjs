#!/usr/bin/env node
// The one switch that stops unattended work: the repository variable `AGENTS_PAUSED`. While it
// exists, claim.mjs claims nothing, fast-track.mjs sets and passes nothing and merge-pr.sh
// merges nothing; each prints one line with the variable's value, which is the reason.
//
//   gh variable set AGENTS_PAUSED --body "<why>"    pause
//   gh variable delete AGENTS_PAUSED                resume
//
// `node .agents/scripts/paused.mjs` exits 0 and prints nothing when the variable is absent.
// Otherwise it prints `agents are paused: <why>. ...` and exits 1; a read GitHub refuses for
// any reason but 404 also stops, with `cannot tell whether agents are paused: ...`. The repo is
// GH_REPO, else the origin remote's owner/name. `stopWhenPaused(nwo, prefix)` ends the calling
// script with `<prefix> <that line>` on stderr, exit 1.
import { execFileSync } from "node:child_process";
import { basename } from "node:path";

import { repository } from "./cli-args.mjs";

const RESUME = "Resume: gh variable delete AGENTS_PAUSED";

function pausedLine(nwo) {
  try {
    const value = execFileSync(
      "gh",
      ["api", "-X", "GET", `repos/${nwo}/actions/variables/AGENTS_PAUSED`, "-q", ".value"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    return `agents are paused: ${value || "no reason given"}. ${RESUME}`;
  } catch (error) {
    const said = String(error.stderr ?? error.message).trim();
    if (/404|Not Found/.test(said)) return null;
    // why: a switch that reads as off whenever GitHub does not answer would not stop a run on
    // the day it is needed.
    return `cannot tell whether agents are paused: ${said.split("\n")[0]}. Run it again`;
  }
}

export function stopWhenPaused(nwo, prefix) {
  const line = pausedLine(nwo);
  if (line === null) return;
  console.error(`${prefix} ${line}`);
  process.exit(1);
}

// why: merge-pr.sh starts this file through a path Git Bash rewrote on Windows, which need not
// spell the drive or the separators as the module's own URL does; the file name always matches.
if (basename(process.argv[1] ?? "") === "paused.mjs") {
  const line = pausedLine(repository());
  if (line !== null) {
    console.log(line);
    process.exit(1);
  }
}
