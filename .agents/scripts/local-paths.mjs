// The local paths a text holds, so that none reaches a pull request (delivery rule 12): a pull
// request is public, and such a path names a machine's folders and often its user.
//
// `localPaths(text)`: every absolute local path in it, as `{ path, at, oneName }`; `oneName` says
// it is one name in `/tmp` or `/var/tmp` and no more. `withoutLocalPaths(value, projects, own)`: the text, or every text
// in an object or array, with each local path rewritten: inside one of the `projects` folders
// (default `projectDirs()`, this checkout and every worktree of its clone), or inside a folder
// worktree.sh made and has removed since, it becomes relative to that folder; a home folder
// itself becomes `~`; any other is cut to its file name.
//
// `reportedPaths(value)`: the paths a review report's `Findings file:` value may name.
//
// A local path lies under a home folder (`/Users/<name>`, `/home/<name>`, `/root`), a temporary folder (`/tmp`, `/var/tmp`, `/var/folders`, each also under
// `/private`), `/Volumes`, a Windows drive (also as Git Bash
// writes one, `/d/<folder>/...`) or a network share; withoutLocalPaths also takes `own`,
// this machine's home and temporary folders unless a test gives others, wherever they are. Not one of them: `~/...`; a path that is the same
// on every machine (`/usr/bin`, `/opt`, `C:\Windows`, `C:\Program Files`); one whose changing part
// is a placeholder (`/Users/<user>/...`, `C:\...`, `/Users/me/...`), or a GitHub runner's
// (`/home/runner/...`, unless `own` holds it); a web address; a device's `/data/local/tmp`.
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";

const CHAR = "[^\\s\"'`<>|()\\[\\]{},;]";
const NAME = "[^\\s\"'`<>|()\\[\\]{},;\\\\/]+";
const SEP = "[\\\\/]+";
// why: a space ends a path, or the prose after it would go too. Only a Windows user's name and a
// volume's may hold some, where a cut would leave a surname: up to three more words before the next
// separator are theirs, even where they were prose.
const WORD = "[^\\s\"'`<>|()\\[\\]{},;:\\\\/]+";
const SPACED = `(?:\\.${SEP})*(?:${WORD}(?: ${WORD}){1,3}(?=[\\\\/]))?`;
// why: Windows reads a folder's name in any case, and a regex flag would widen every other root.
const USERS = "[Uu][Ss][Ee][Rr][Ss]";
const ROOTS = [
  `/(?:mnt/)?[a-z]/+${USERS}/+${SPACED}`,
  "/(?:Users|home|root)/+",
  "(?:/private)?/(?:tmp|var/tmp|var/folders)/+",
  `/Volumes/+${SPACED}`,
  `(?:/mnt/[a-z]|/[c-z])/+(?=${NAME}/)`,
  `(?:\\\\{2,4}\\?\\\\{1,2})?[A-Za-z]:${SEP}(?:${USERS}${SEP}${SPACED})?`,
  `\\\\\\\\[\\w$.-]{2,}\\\\(?:[\\w$.-]{2,}\\\\)?${USERS}\\\\${SPACED}`,
  "\\\\\\\\[\\w$.-]{2,}\\\\[\\w$.-]{2,}\\\\",
].join("|");
// why: after one of these characters the slash goes on with a relative path or an address, but a
// compiler flag (`-I/...`) ends before its path.
const START = "(?:(?<![A-Za-z0-9.~/\\\\$}%-])|(?<=(?<![\\w-])-[A-Za-z]))";
const PATH = `${START}(?:file:/{2,3})?(?:${ROOTS})${CHAR}*`;
// why: what is left after it says whose path this is, or that it is a placeholder.
const ROOT = new RegExp(`^(?:file:/+)?(?:${ROOTS.replaceAll(SPACED, "")})`);

const HOME =
  /^(?:file:\/+|\\+\?\\+)?(?:\/(?:mnt\/)?[a-z](?=\/)|[a-z]:|\\\\[^\\]+(?:\\[^\\]+)??)?[\\/]+(?:users|home)[\\/]+/i;
const PLACEHOLDER = /^(?:\.{3,}|…|\*+|[$%:].*)$/;
const NOBODY = /^(?:user|username|name|you|me|someone|example|runner|shared)$/i;
const SYSTEM =
  /^(?:\\+\?\\+)?(?:[a-z]:|\/(?:mnt\/)?[a-z])[\\/]+(?:windows|program files|program|programdata)\b/i;
// why: a review's worktree is gone when its report is read, and only its name shows what it was.
const WORKTREE = /[\\/](?:wt-[0-9a-f]{9}\.\w{6}|\.claude[\\/]+worktrees[\\/]+[^\\/]+)[\\/]+(.+)$/;
// why: Claude Code names a session's temporary folder after its project's whole path.
const SLUG = /^(?:[A-Z]-)?-(?:Users|home)-/;

const END_MARK = /[.:?!]+$/;
const parts = (path) => path.split(/[\\/]+/).filter((p) => p !== "" && p !== ".");
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function named(path) {
  if (SYSTEM.test(path)) return false;
  const home = HOME.test(path);
  const under = home ? path.replace(HOME, "") : path.replace(ROOT, "");
  const first = parts(under.replace(END_MARK, ""))[0];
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

// why: `/Users/jane` is part of `C:/Users/jane` and `/c/Users/jane` too, which are another's home;
// the letter of `main.c:` or `pod-a:` is no drive.
const NO_DRIVE = "(?<!(?<![\\w.-])[A-Za-z]:|/[A-Za-z])";
// why: a share opens with two separators, as what follows `https:` does.
const SHARE = "(?:\\\\{2,}|(?<!\\bhttps?:)/{2,})";
// why: `logfile:` before a path is the text's own word.
const FILE = "(?:(?<![\\w.-])file:(?://)?)?";

// why: git prints one form of a folder; a report may write it with other slashes, without the
// `/private` macOS puts before its temporary folders, or as Git Bash does (`/c/...`).
function folder(dir) {
  const [first, ...rest] = parts(dir.replace(/^\/private(?=\/)/, ""));
  if (first === undefined || rest.length === 0) return null;
  const drive = /^([A-Za-z]):$/.exec(first)?.[1];
  let start = `${NO_DRIVE}(?:/private)?(?:\\\\?/)+${escaped(first)}`;
  if (/^[\\/]{2}/.test(dir)) start = `${SHARE}${escaped(first)}`;
  if (drive !== undefined)
    start = `(?:[${drive.toLowerCase()}${drive.toUpperCase()}]:|/${drive.toLowerCase()})`;
  return [start, ...rest.map(escaped)].join(SEP);
}

// why: the mark that ends a sentence is no part of the name.
function fileName(found) {
  const path = found.replace(END_MARK, "");
  return `${shortened(path)}${found.slice(path.length)}`;
}

function shortened(path) {
  const end = /[\\/]$/.test(path) ? "/" : "";
  if (HOME.test(path) && parts(path.replace(HOME, "")).length === 1) return `~${end}`;
  const inside = WORKTREE.exec(path);
  if (inside !== null) return inside[1];
  const last = parts(path).at(-1);
  return `${SLUG.test(last) ? "<folder>" : last}${end}`;
}

function rewriter(projects, [home, temporary]) {
  const folders = projects
    .toSorted((a, b) => b.length - a.length)
    .map(folder)
    .filter((f) => f !== null);
  const END = "(?![\\w-]|\\.\\w)";
  const REMOVED = `(?:${SEP}\\.claude${SEP}worktrees${SEP}${NAME})?`;
  const inProject =
    folders.length === 0
      ? null
      : new RegExp(`${FILE}(?:${folders.join("|")})${REMOVED}${END}(${SEP}(?=${CHAR}))?`, "g");
  const under = (dir) =>
    new RegExp(`${FILE}(?:${folder(dir) ?? "(?!)"})${END}(${SEP}${CHAR}*)?`, "g");
  const inHome = (path, rest = "") =>
    parts(rest.replace(END_MARK, "")).length === 0
      ? `~${rest.replace(/^[\\/]+/, "/")}`
      : fileName(path);
  return (text) =>
    (inProject === null ? text : text.replace(inProject, (_, slash) => (slash ? "" : ".")))
      .replace(under(home), inHome)
      .replace(under(temporary), fileName)
      .replace(new RegExp(PATH, "g"), (path) => (named(path) ? fileName(path) : path));
}

function mapped(value, rewrite) {
  if (typeof value === "string") return rewrite(value);
  if (Array.isArray(value)) return value.map((v) => mapped(v, rewrite));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapped(v, rewrite)]));
}

export function withoutLocalPaths(value, projects = projectDirs(), own = [homedir(), tmpdir()]) {
  return mapped(value, rewriter(projects, own));
}

// why: the likelier first. A report names the file in backticks or with words after it at times, and
// a folder's name may hold a space.
export function reportedPaths(value) {
  const first = /^[`'"]?([^\s`'"]+)/.exec(value)?.[1];
  const whole = /^([`'"])(.+?)\1/.exec(value)?.[2] ?? value;
  return [first, whole].filter((p) => p);
}

export function projectDirs() {
  const out = spawnSync("git", ["worktree", "list", "--porcelain"], { encoding: "utf8" });
  return (out.stdout ?? "").split("\n").flatMap((l) => /^worktree (.+?)\r?$/.exec(l)?.[1] ?? []);
}
