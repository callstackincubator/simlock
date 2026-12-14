// The local paths a text holds, so that none reaches a pull request (delivery rule 12): a pull
// request is public, and such a path names a machine's folders and often its user.
//
// `localPaths(text)`: every absolute local path in it, as `{ path, at, oneName }`; `oneName` says
// it is one name in `/tmp` or `/var/tmp` and no more. `withoutLocalPaths(value, projects)`: the text, or every text
// in an object or array, with each local path rewritten: inside one of the `projects` folders
// (default `projectDirs()`, this checkout and every worktree of its clone), or inside a folder
// worktree.sh made and has removed since, it becomes relative to that folder; a home folder
// itself becomes `~`; any other is cut to its file name.
//
// A local path lies under a home folder (`/Users/<name>`, `/home/<name>`, `/root`), a temporary folder (`/tmp`, `/var/tmp`, `/var/folders`, each also under
// `/private`), `/Volumes`, a Windows drive (also as Git Bash
// writes one, `/d/<folder>/...`) or a network share; withoutLocalPaths also takes this machine's own
// home and temporary folders, wherever they are. Not one of them: `~/...`; a path that is the same
// on every machine (`/usr/bin`, `/opt`, `C:\Windows`, `C:\Program Files`); one whose changing part
// is a placeholder (`/Users/<user>/...`, `C:\...`, `/Users/me/...`), or a GitHub runner's
// (`/home/runner/...`); a web address; a device's `/data/local/tmp`.
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";

const CHAR = "[^\\s\"'`<>|()\\[\\]{},;]";
const NAME = "[^\\s\"'`<>|()\\[\\]{},;\\\\/]+";
const SEP = "[\\\\/]+";
// why: a folder's name may hold spaces, and a cut at the first would leave the rest of it, a
// person's surname say; but prose follows a path the same way. So a space goes on only before
// words that end at a separator, never after a file's extension or a full stop, and the words are
// capitalised unless the separator is a backslash, which prose has no use for.
const SPACE = "(?<![.:]|\\.\\w{1,5}) ";
const CAPITALISED = `[A-ZÀ-ÖØ-Þ]${CHAR.replace(",;", ",;\\\\/")}*`;
const WORDS = `${SPACE}(?=(?:${CAPITALISED} ){0,2}${CAPITALISED}[\\\\/])`;
const WINDOWS_WORDS = `${SPACE}(?=(?:${NAME} ){0,2}${NAME}\\\\)`;
// why: no macOS or Linux user name holds a space, so what follows one is prose.
const AFTER_USER = "(?<!/(?:Users|home)/+[^\\s/]{1,64})";
// why: `<dir>/tmp` is a folder inside `<dir>`, unless the word is a tag that closes again.
const NOT_IN = "(?<!<(?!(\\w+)[^<>\\n]*>.*</\\1>)[^<>\\n]{0,40}>)";
const POSIX = [
  "(?:/(?:mnt/)?[a-z])?/(?:Users|home)/+",
  `${NOT_IN}(?:/private)?/(?:var/)?tmp/+`,
  "(?:/private)?/var/folders/+",
  "/(?:root|Volumes)/+",
  `${NOT_IN}/[c-z]/+(?=${NAME}/)`,
].join("|");
const WINDOWS = [
  `(?:\\\\{2,4}\\?\\\\{1,2})?[A-Za-z]:${SEP}(?:Users${SEP})?`,
  "\\\\\\\\[\\w$.-]{2,}\\\\[\\w$.-]{2,}\\\\",
].join("|");
// why: after one of these characters the slash goes on with a relative path or an address, but a
// compiler flag (`-I/...`) ends before its path.
const START = "(?:(?<![A-Za-z0-9.~/\\\\$}%-])|(?<=(?<![\\w-])-[A-Za-z]))";
const PATH = `${START}(?:file:/{2,3})?(?:(?:${POSIX})(?:${CHAR}|${AFTER_USER}${WORDS})*|(?:${WINDOWS})(?:${CHAR}|${WINDOWS_WORDS}|${WORDS})*)`;
// why: what precedes the part of a path that says whose it is.
const ROOT = new RegExp(`^(?:file:/+)?(?:${POSIX}|${WINDOWS})`);

const HOME =
  /^(?:file:\/+|\\+\?\\+)?(?:\/(?:mnt\/)?[a-z](?=\/)|[a-z]:)?[\\/]+(?:users|home)[\\/]+/i;
const PLACEHOLDER = /^(?:\.{2,}|…|\*+|[$%:].*)$/;
const NOBODY = /^(?:user|username|name|you|me|someone|example|runner|shared)$/i;
const SYSTEM =
  /^(?:\\+\?\\+)?(?:[a-z]:|\/(?:mnt\/)?[a-z])[\\/]+(?:windows|program files|program|programdata)\b/i;
// why: a review's worktree is gone when its report is read, and only its name shows what it was.
const WORKTREE = /[\\/](?:wt-[0-9a-f]{9}\.\w{6}|\.claude[\\/]+worktrees[\\/]+[^\\/]+)[\\/]+(.+)$/;
// why: Claude Code names a session's temporary folder after its project's whole path.
const SLUG = /^(?:[A-Z]-)?-(?:Users|home)-/;

const parts = (path) => path.split(/[\\/]+/).filter((p) => p !== "");
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function named(path) {
  if (SYSTEM.test(path)) return false;
  const home = HOME.test(path);
  const under = home ? path.replace(HOME, "") : path.replace(ROOT, "");
  const first = parts(under)[0];
  if (first === undefined) return false;
  return !PLACEHOLDER.test(first) && !(home && NOBODY.test(first));
}

export function localPaths(text) {
  return [...text.matchAll(new RegExp(PATH, "g"))]
    .map((m) => ({
      path: m[0],
      at: m.index,
      oneName: /^(?:\/private)?\/(?:var\/)?tmp\/+[^\\/]+$/.test(m[0]),
    }))
    .filter((p) => named(p.path));
}

// why: git prints one form of a folder; a report may write it with other slashes, without the
// `/private` macOS puts before its temporary folders, or as Git Bash does (`/c/...`).
function folder(dir) {
  const [first, ...rest] = parts(dir.replace(/^\/private(?=\/)/, ""));
  if (first === undefined || rest.length === 0) return null;
  const drive = /^([A-Za-z]):$/.exec(first)?.[1];
  const start =
    drive === undefined
      ? `(?:/private)?${SEP}${escaped(first)}`
      : `(?:[${drive.toLowerCase()}${drive.toUpperCase()}]:|/${drive.toLowerCase()})`;
  return [start, ...rest.map(escaped)].join(SEP);
}

function fileName(path) {
  const end = /[\\/]$/.test(path) ? "/" : "";
  const own = parts(homedir()).join("/") === parts(path).join("/");
  if (own || (HOME.test(path) && parts(path.replace(HOME, "")).length === 1)) return `~${end}`;
  const inside = WORKTREE.exec(path);
  if (inside !== null) return inside[1];
  const last = parts(path).at(-1);
  return `${SLUG.test(last) ? "<folder>" : last}${end}`;
}

function rewriter(projects) {
  const folders = projects
    .toSorted((a, b) => b.length - a.length)
    .map(folder)
    .filter((f) => f !== null);
  const END = "(?![\\w-]|\\.\\w)";
  const REMOVED = `(?:${SEP}\\.claude${SEP}worktrees${SEP}${NAME})?`;
  const inProject =
    folders.length === 0
      ? null
      : new RegExp(`(?:file://)?(?:${folders.join("|")})${REMOVED}${END}(${SEP}(?=${CHAR}))?`, "g");
  const own = [homedir(), tmpdir()].map(folder).filter((f) => f !== null);
  const known = new RegExp(
    `(?:file://)?(?:${own.join("|") || "(?!)"})${END}(?:${SEP}(?:${CHAR}|${WORDS})*)?`,
    "g",
  );
  return (text) =>
    (inProject === null ? text : text.replace(inProject, (_, slash) => (slash ? "" : ".")))
      .replace(known, fileName)
      .replace(new RegExp(PATH, "g"), (path) => (named(path) ? fileName(path) : path));
}

function mapped(value, rewrite) {
  if (typeof value === "string") return rewrite(value);
  if (Array.isArray(value)) return value.map((v) => mapped(v, rewrite));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapped(v, rewrite)]));
}

export function withoutLocalPaths(value, projects = projectDirs()) {
  return mapped(value, rewriter(projects));
}

export function projectDirs() {
  const out = spawnSync("git", ["worktree", "list", "--porcelain"], { encoding: "utf8" });
  return (out.stdout ?? "").split("\n").flatMap((l) => /^worktree (.+?)\r?$/.exec(l)?.[1] ?? []);
}
