// `labelRefusal(argv, read)`: why a sub-agent's `gh` call may not run under delivery rule 17's
// fast-track hold, or null. `argv` is gh's own arguments, as the shell expanded them;
// `read(file)` returns a file's text (`-` is stdin) or null when it cannot be read. The gh shim
// calls it for every call of a session whose tool guard marked it a sub-agent's.
//
// Refused (gh's arguments read by `gh-argv.mjs`, as gh reads them):
//
//   gh alias ..., and a first word that is neither a gh command nor an installed extension
//   gh issue|pr edit ... --remove-label fast-track|fast-track-review   (any case, in a list)
//   gh label <anything but list>
//   gh api <write> on an issue's or the repository's labels, a write that sets `labels` by a
//          field or by `--input` JSON, and one to an issue whose `--input` cannot be read
//   gh api graphql with a mutation that names labels, or a query this cannot read
//
// A write is any method but GET; with no method gh sends GET, or POST when the call has fields
// or `--input`. Every other call passes: label flags on `gh issue|pr edit` and `create`, and reads.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { flagValues, ghArgs, isBuiltIn } from "./gh-argv.mjs";

export const FAST_TRACK_LABELS = new Set(["fast-track", "fast-track-review"]);

const HOLD =
  "Refused: only the maintainer takes a bug off the fast track by removing `fast-track` or " +
  "`fast-track-review` (delivery rule 17). Leave the label and report why the PR is held.";
const OTHER =
  "Refused: a sub-agent changes labels only with `gh issue|pr edit <n> --add-label <name>` or " +
  "`--remove-label <name>`, or `--label` on `gh issue|pr create`: the forms checked against the " +
  "fast-track hold (delivery rule 17). This call writes labels through REST, GraphQL or " +
  "`gh label`. Use one of those forms, or report what should change.";
const ALIAS =
  "Refused: a sub-agent runs gh's own commands only: `gh alias` and an alias (`co` and the like) " +
  "can stand for any call, which the label rules cannot read (delivery rule 17). Run the " +
  "command the alias stands for.";

// why: an extension (`gh stack`) is a program of its own, installed under gh's data folder.
function isExtension(group) {
  const data =
    process.env.GH_DATA_DIR ??
    path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "gh");
  return /^[\w-]+$/.test(group) && fs.existsSync(path.join(data, "extensions", `gh-${group}`));
}

export function labelRefusal(argv, read) {
  const args = ghArgs(argv);
  if (args.group === undefined) return null;
  if (args.group === "alias" || (!isBuiltIn(args.group) && !isExtension(args.group))) return ALIAS;
  return (GROUP_RULES[args.group] ?? (() => null))(args, read);
}

// why: one rule per command that can write labels; every other command passes.
const GROUP_RULES = {
  issue: editRule,
  pr: editRule,
  label: (args) => (args.verb === "list" ? null : OTHER),
  api: (args, read) => (apiWritesLabels(apiCall(args), read) ? OTHER : null),
};

function editRule(args) {
  return args.verb === "edit" && removesFastTrack(args) ? HOLD : null;
}

function removesFastTrack(args) {
  return flagValues(args, "--remove-label")
    .flatMap((v) => v.split(","))
    .some((v) => FAST_TRACK_LABELS.has(v.trim().toLowerCase()));
}

function apiCall(args) {
  return {
    method: flagValues(args, "--method").at(-1)?.toUpperCase(),
    fields: args.flags
      .filter((f) => f.name === "--field" || f.name === "--raw-field")
      .map((f) => ({ flag: f.name, value: f.value ?? "" })),
    input: flagValues(args, "--input").at(-1),
    path: args.positionals[0],
  };
}

function apiWritesLabels(call, read) {
  const at = target(call.path ?? "");
  if (at === "graphql") return graphqlWritesLabels(call, read);
  const method =
    call.method ?? (call.fields.length > 0 || call.input !== undefined ? "POST" : "GET");
  if (method === "GET") return false;
  if (/(?:^|\/)labels(?:\/|$)/.test(at)) return true;
  if (call.fields.some((f) => /^labels(?:\[\])?(?:=|$)/i.test(f.value))) return true;
  if (call.input === undefined) return false;
  const payload = json(read(call.input));
  if (payload === null) return /(?:^|\/)(?:issues|pulls)\/\d+$/.test(at);
  return Object.keys(payload).some((k) => k.toLowerCase() === "labels");
}

// why: a query from a file or stdin that cannot be read could be any mutation.
function graphqlWritesLabels(call, read) {
  const queries = call.fields
    .filter((f) => f.value.startsWith("query="))
    .map((f) => {
      const text = f.value.slice("query=".length);
      const file = (f.flag === "-F" || f.flag === "--field") && text.startsWith("@");
      return file ? read(text.slice(1)) : text;
    });
  if (call.input !== undefined) queries.push(json(read(call.input))?.query ?? null);
  return queries.some((q) => q === null || (/\bmutation\b/i.test(q) && /label/i.test(q)));
}

// why: the path as GitHub reads it: decoded, without its query string, in lower case.
function target(raw) {
  const bare = raw.split("?")[0];
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // why: a stray `%` stays as written.
  }
  return decoded.toLowerCase().replace(/^\/+/, "");
}

function json(text) {
  if (text === null || text === undefined) return null;
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}
