// `labelRefusal(argv, read)`: why a sub-agent's `gh` call may not run under delivery rule 17's
// fast-track hold, or null. `argv` is gh's own arguments, as the shell expanded them;
// `read(file)` returns a file's text (`-` is stdin) or null when it cannot be read. The gh shim
// calls it for every call of a session whose tool guard marked it a sub-agent's.
//
// Refused:
//
//   gh issue|pr edit ... --remove-label fast-track|fast-track-review   (any case, in a list)
//   gh label <anything but list>
//   gh api <write> on an issue's or the repository's labels, a write that sets `labels` by a
//          field or by `--input` JSON, and one to an issue whose `--input` cannot be read
//   gh api graphql with a mutation that names labels, or a query this cannot read
//
// A write is any method but GET; with no method gh sends GET, or POST when the call has fields
// or `--input`. Every other call passes: label flags on `gh issue|pr edit` and `create`, and reads.
export const FAST_TRACK_LABELS = new Set(["fast-track", "fast-track-review"]);

const HOLD =
  "Refused: only the maintainer takes a bug off the fast track by removing `fast-track` or " +
  "`fast-track-review` (delivery rule 17). Leave the label and report why the PR is held.";
const OTHER =
  "Refused: a sub-agent changes labels only with `gh issue|pr edit <n> --add-label <name>` or " +
  "`--remove-label <name>`, or `--label` on `gh issue|pr create`: the forms checked against the " +
  "fast-track hold (delivery rule 17). This call writes labels through REST, GraphQL or " +
  "`gh label`. Use one of those forms, or report what should change.";
const API_VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--hostname",
  "--cache",
  "-p",
  "--preview",
]);

export function labelRefusal(argv, read) {
  const [group, verb] = argv;
  if ((group === "issue" || group === "pr") && verb === "edit")
    return removesFastTrack(argv) ? HOLD : null;
  if (group === "label") return verb === "list" ? null : OTHER;
  if (group === "api") return apiWritesLabels(apiCall(argv.slice(1)), read) ? OTHER : null;
  return null;
}

function removesFastTrack(argv) {
  const values = [];
  argv.forEach((word, i) => {
    if (word === "--remove-label") values.push(argv[i + 1] ?? "");
    else if (word.startsWith("--remove-label=")) values.push(word.slice("--remove-label=".length));
  });
  return values
    .flatMap((v) => v.split(","))
    .some((v) => FAST_TRACK_LABELS.has(v.trim().toLowerCase()));
}

// why: gh's own reading of its flags: `-X POST`, `-XPOST`, `--method=POST`; `-f k=v`, `-fk=v`,
// `--field=k=v`; the first other word is the path.
function apiCall(words) {
  const call = { method: undefined, fields: [], input: undefined, path: undefined };
  for (let i = 0; i < words.length; i++) {
    const [flag, value, used] = flagAt(words, i);
    i += used;
    if (flag === "-X" || flag === "--method") call.method = (value ?? "").toUpperCase();
    else if (["-f", "-F", "--field", "--raw-field"].includes(flag))
      call.fields.push({ flag, value: value ?? "" });
    else if (flag === "--input") call.input = value;
    else if (flag === undefined && call.path === undefined) call.path = words[i];
  }
  return call;
}

// why: [flag, its value, how many more words it took]; [undefined] for a word that is no flag.
function flagAt(words, i) {
  const word = words[i];
  if (!word.startsWith("-") || word === "-") return [undefined, undefined, 0];
  const eq = word.indexOf("=");
  if (word.startsWith("--") && eq !== -1) return [word.slice(0, eq), word.slice(eq + 1), 0];
  if (API_VALUE_FLAGS.has(word)) return [word, words[i + 1], 1];
  if (/^-[XfFHqtp]./.test(word)) return [word.slice(0, 2), word.slice(2).replace(/^=/, ""), 0];
  return [word, undefined, 0];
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
