// `ghArgs(argv)`: gh's arguments as gh itself reads them, for the gh shim's body and label checks
// and the tool guard. Returns `{ group, verb, positionals, flags }`: `group` is the first word
// that is no flag (`issue`, `api`, an alias or an extension), `verb` the next one (none for
// `api`, whose first positional is the path), and each flag as `{ name, value }` under its long
// name. It reads:
//
//   flags before the subcommand    `-R o/r`, `--repo=o/r`, `--hostname h`
//   a long flag's value            `--body x`, `--body=x`
//   a short flag's value           `-b x`, `-bx`, `-b=x`
//   combined short flags           `-iXDELETE` (`-i`, then `-X DELETE`), `-if body=x`
//
// Which short letters take a value depends on the command (`-c` is `--comment` for `issue
// close`, a switch for `pr review`); a letter no table names is a switch, and a long flag no
// table names takes a value only after `=`. Words after `--` are positionals.
// `isBuiltIn(group)` says whether a command is gh's own rather than an alias or an extension.
const SHORT = {
  api: {
    X: "--method",
    H: "--header",
    f: "--raw-field",
    F: "--field",
    q: "--jq",
    t: "--template",
    p: "--preview",
  },
  "issue create": {
    t: "--title",
    b: "--body",
    F: "--body-file",
    l: "--label",
    a: "--assignee",
    m: "--milestone",
    p: "--project",
    T: "--template",
  },
  "issue edit": { t: "--title", b: "--body", F: "--body-file", m: "--milestone" },
  "issue comment": { b: "--body", F: "--body-file" },
  "issue close": { c: "--comment", r: "--reason" },
  "pr create": {
    t: "--title",
    b: "--body",
    F: "--body-file",
    l: "--label",
    a: "--assignee",
    m: "--milestone",
    p: "--project",
    T: "--template",
    B: "--base",
    H: "--head",
    r: "--reviewer",
  },
  "pr edit": { t: "--title", b: "--body", F: "--body-file", m: "--milestone", B: "--base" },
  "pr comment": { b: "--body", F: "--body-file" },
  "pr close": { c: "--comment" },
  "pr review": { b: "--body", F: "--body-file" },
};
const COMMON_SHORT = { R: "--repo" };
const LONG_VALUES = new Set([
  "--repo",
  "--hostname",
  "--method",
  "--header",
  "--raw-field",
  "--field",
  "--input",
  "--jq",
  "--template",
  "--preview",
  "--cache",
  "--title",
  "--body",
  "--body-file",
  "--label",
  "--add-label",
  "--remove-label",
  "--assignee",
  "--add-assignee",
  "--remove-assignee",
  "--milestone",
  "--project",
  "--add-project",
  "--remove-project",
  "--comment",
  "--reason",
  "--base",
  "--head",
  "--reviewer",
  "--add-reviewer",
  "--remove-reviewer",
  "--name",
  "--color",
  "--description",
]);
const GLOBALS = new Set(["-R", "--repo", "--hostname"]);
// why: `gh --help` of gh 2.100; anything else in the first place is an alias or an extension.
const BUILT_IN = new Set([
  "agent-task",
  "alias",
  "api",
  "attestation",
  "auth",
  "browse",
  "cache",
  "codespace",
  "completion",
  "config",
  "copilot",
  "discussion",
  "extension",
  "gist",
  "gpg-key",
  "help",
  "issue",
  "label",
  "licenses",
  "org",
  "pr",
  "preview",
  "project",
  "release",
  "repo",
  "ruleset",
  "run",
  "search",
  "secret",
  "skill",
  "ssh-key",
  "status",
  "variable",
  "version",
  "workflow",
]);

export function isBuiltIn(group) {
  return BUILT_IN.has(group);
}

export function ghArgs(argv) {
  const out = { group: undefined, verb: undefined, positionals: [], flags: [] };
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--") {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (word.startsWith("-") && word !== "-") i += readFlag(argv, i, shortTable(out), out.flags);
    else if (out.group === undefined) out.group = word;
    else if (out.verb === undefined && out.group !== "api") out.verb = word;
    else out.positionals.push(word);
  }
  return out;
}

export function flagValues(args, ...names) {
  return args.flags
    .filter((f) => names.includes(f.name) && f.value !== undefined)
    .map((f) => f.value);
}

function shortTable(out) {
  if (out.group === undefined) return COMMON_SHORT;
  const key = out.group === "api" ? "api" : `${out.group} ${out.verb ?? ""}`;
  return { ...COMMON_SHORT, ...SHORT[key] };
}

// why: how many more words the flag at <i> took; each flag read goes to <flags>.
function readFlag(argv, i, short, flags) {
  const word = argv[i];
  if (word.startsWith("--")) {
    const eq = word.indexOf("=");
    if (eq !== -1) {
      flags.push({ name: word.slice(0, eq), value: word.slice(eq + 1) });
      return 0;
    }
    if (LONG_VALUES.has(word) || GLOBALS.has(word)) {
      flags.push({ name: word, value: argv[i + 1] });
      return 1;
    }
    flags.push({ name: word, value: undefined });
    return 0;
  }
  for (let k = 1; k < word.length; k++) {
    const name = short[word[k]];
    if (name === undefined) {
      flags.push({ name: `-${word[k]}`, value: undefined });
      continue;
    }
    const glued = word.slice(k + 1).replace(/^=/, "");
    if (glued !== "" || k + 1 < word.length) {
      flags.push({ name, value: glued });
      return 0;
    }
    flags.push({ name, value: argv[i + 1] });
    return 1;
  }
  return 0;
}
