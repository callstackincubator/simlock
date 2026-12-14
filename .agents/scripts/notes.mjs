#!/usr/bin/env node
// The notes under `.agents/memory/`: one fact per file that a later session on any machine needs
// and that no check, hook message, comment, manual, skill or rule file holds (documentation rule
// 12). Git carries them to every machine and every harness; the harness's own memory stays on one.
//
//   node .agents/scripts/notes.mjs [--root <checkout>]          the SessionStart hook: prints one
//       line per note that has no `paths`, for the agent to read the file when the line applies.
//       Nothing when there is none.
//   node .agents/scripts/notes.mjs --check [--root <checkout>]  exits 1 with one `notes: ...` line
//       per defect: a file that is not `<name>.md` with frontmatter `name` (the file's), a one-line
//       `description` of at most DESCRIPTION_CHARACTERS, a `date` (YYYY-MM-DD) and at most a
//       `paths` line; an empty body or one over BODY_LINES; a backticked path that does not exist;
//       a `paths` pattern that matches no file git knows; a list over LIST_CHARACTERS.
//
// `paths` is a comma-separated list of globs (`*` within a folder, `**` across folders). A note
// that has it is left off the list: edit-hook.mjs sends its text with an agent's first edit of a
// matching file (`notesFor`).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = ".agents/memory";
const DESCRIPTION_CHARACTERS = 200;
const BODY_LINES = 40;
const LIST_CHARACTERS = 3_000;
const KEYS = ["name", "description", "date", "paths"];
const PATH_TOKEN = /^[\w@.-]+(?:\/[\w@.-]+)+(?:\.(?:ts|tsx|mjs|js|md|mdx|json|sh)|\/)$/;

function readNotes(root) {
  const dir = path.join(root, DIR);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((entry) => entry.endsWith(".md"))
    .sort()
    .map((entry) => {
      const text = fs.readFileSync(path.join(dir, entry), "utf8");
      const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
      const fields = {};
      for (const line of (parts?.[1] ?? "").split("\n")) {
        const field = /^([\w-]+): (.*)$/.exec(line);
        fields[field?.[1] ?? line] = field?.[2].trim() ?? "";
      }
      return {
        file: `${DIR}/${entry}`,
        slug: entry.slice(0, -3),
        text,
        frontmatter: parts !== null,
        fields,
        body: parts?.[2] ?? "",
        paths: (fields.paths ?? "")
          .split(",")
          .map((pattern) => pattern.trim())
          .filter((pattern) => pattern !== ""),
      };
    });
}

export function notesFor(root, relative) {
  return readNotes(root).filter((note) => note.paths.some((p) => glob(p).test(relative)));
}

function glob(pattern) {
  const source = pattern
    .split(/(\*\*\/|\*\*|\*)/)
    .map((piece) => {
      if (piece === "**/") return "(?:.*/)?";
      if (piece === "**") return ".*";
      if (piece === "*") return "[^/]*";
      return piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`);
}

function listing(notes) {
  const lines = notes
    .filter((note) => note.paths.length === 0)
    .map((note) => `- ${note.file} (${note.fields.date}): ${note.fields.description}`);
  if (lines.length === 0) return "";
  return [
    `Notes earlier sessions left under ${DIR}/, one fact each. Read a note's file when its line applies to your task:`,
    ...lines,
    "",
  ].join("\n");
}

function defects(root) {
  const notes = readNotes(root);
  const tracked = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).split("\0");
  const found = notes.flatMap((note) => {
    if (!note.frontmatter) return [`${note.file}: no frontmatter`];
    const { name, description = "", date = "" } = note.fields;
    const bodyLines = note.body.trim() === "" ? 0 : note.body.trim().split("\n").length;
    return [
      name === note.slug && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(note.slug)
        ? null
        : `name \`${name ?? ""}\` is not the file's, in lowercase words joined by hyphens`,
      ...Object.keys(note.fields)
        .filter((key) => !KEYS.includes(key))
        .map((key) => `a frontmatter line that is none of ${KEYS.join(", ")}: \`${key}\``),
      description === "" ? "no description" : null,
      description.length > DESCRIPTION_CHARACTERS
        ? `a description of ${description.length} characters`
        : null,
      /^\d{4}-\d{2}-\d{2}$/.test(date) ? null : "no date as YYYY-MM-DD",
      bodyLines === 0 ? "no body" : null,
      bodyLines > BODY_LINES ? `a body of ${bodyLines} lines` : null,
      ...[...note.body.matchAll(/`([^`\n]+)`/g)]
        .map((match) => match[1])
        .filter(
          (token) =>
            PATH_TOKEN.test(token) &&
            !["", "src"].some((base) => fs.existsSync(path.join(root, base, token))),
        )
        .map((token) => `a path that does not exist: \`${token}\``),
      ...note.paths
        .filter((pattern) => !tracked.some((file) => glob(pattern).test(file)))
        .map((pattern) => `a \`paths\` pattern that matches no file: \`${pattern}\``),
    ]
      .filter((defect) => defect !== null)
      .map((defect) => `${note.file}: ${defect}`);
  });
  const size = listing(notes).length;
  if (size > LIST_CHARACTERS) {
    found.push(
      `${DIR}/: the session-start list is ${size} characters, over ${LIST_CHARACTERS}; ` +
        "move a note to a stronger place or give it `paths`",
    );
  }
  return found;
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const at = process.argv.indexOf("--root");
  const root =
    at === -1
      ? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
      : path.resolve(process.argv[at + 1] ?? ".");
  if (process.argv.includes("--check")) {
    const found = defects(root);
    for (const defect of found) console.error(`notes: ${defect}`);
    process.exit(found.length === 0 ? 0 : 1);
  }
  process.stdout.write(listing(readNotes(root)));
}
