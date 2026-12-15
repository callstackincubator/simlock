// `fileReads(command, cwd)`: the files a Bash tool call prints into the agent's context, for the
// tool guard's whole-file rule and for reread-note.mjs. Each read is `{ name, file, from, to }`:
// the path as the command wrote it, the same path resolved (a `cd <dir>` earlier in the call
// moves it), and the 1-based lines asked for; `to` is WHOLE when the read runs to the file's end.
//
//   cat <file>...                     every line of each file
//   sed -n '<a>,<b>p' <file>...       lines a to b; `$` for b is the end
//   head -n <N> | -<N> <file>...      lines 1 to N
//
// A command whose output is cut or kept is no read: one side of a pipe (`cat f | head -50`,
// `| grep`), one whose stdout goes to a file, and one inside `$(…)` or a heredoc. Neither is a
// command with a word the shell works out (`$VAR`, a glob is read as a name no file has).
//
// `blanked(command)` is the command with every quoted string and heredoc body filled with `_`,
// its length kept, so a place found in it is the same place in the command.
import os from "node:os";
import path from "node:path";
import { commandWords, parseShell } from "./shell-words.mjs";

export const WHOLE = 1e9;
// why: the `(` of a `$(` opens a substitution, whose output the shell keeps.
const SEPARATORS = /(\|\||&&|[;\n)]|(?<!\$)\()/;
const READERS = /^\s*(?:cd|cat|sed|head)\s/;
const SED_RANGE = /^(\d+),(\d+|\$)p$/;
const HEAD_COUNT = /(?:^| )(?:-n ?|--lines=|-)(\d+)(?= |$)/;

export function blanked(command) {
  const fill = (text) => text.replace(/[^\n]/g, "_");
  return command
    .replace(
      /(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)([\s\S]*?\n\s*\3)(?=\n|$)/g,
      (_all, head, _quote, _word, body) => head + fill(body),
    )
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, fill);
}

export function fileReads(command, cwd) {
  const reads = [];
  let dir = cwd;
  let at = 0;
  for (const part of blanked(command).split(SEPARATORS)) {
    const words = wordsOf(part, command.slice(at, at + part.length));
    at += part.length;
    if (words === null) continue;
    if (words[0] === "cd") {
      dir = path.resolve(dir, (words[1] ?? "").replace(/^~(?=\/|$)/, os.homedir()));
      continue;
    }
    const range = rangeOf(words);
    for (const name of range?.files ?? [])
      reads.push({ name, file: path.resolve(dir, name), from: range.from, to: range.to });
  }
  return reads;
}

// why: the words of one part of the call when it is a `cd` or a read whose whole output the
// agent gets, with no word the shell works out.
function wordsOf(part, text) {
  if (!READERS.test(part) || part.includes("|") || keepsOutput(part)) return null;
  const commands = parseShell(text);
  if (commands.length !== 1) return null;
  const { words, dynamic } = commandWords(commands[0]);
  return dynamic.some(Boolean) ? null : words;
}

// why: `2>/dev/null` and `2>&1` leave stdout where it was.
function keepsOutput(part) {
  return part.replace(/\d?>&\d|2>>?\s*\S+/g, "").includes(">");
}

function rangeOf([name, ...rest]) {
  const operands = rest.filter((word) => !word.startsWith("-"));
  if (name === "cat") return { files: operands, from: 1, to: WHOLE };
  if (name === "sed") {
    const range = SED_RANGE.exec(operands[0] ?? "");
    if (range === null || !rest.includes("-n")) return null;
    const to = range[2] === "$" ? WHOLE : Number(range[2]);
    return { files: operands.slice(1), from: Number(range[1]), to };
  }
  const count = HEAD_COUNT.exec(rest.join(" "));
  if (count === null) return null;
  return { files: operands.filter((word) => !/^\d+$/.test(word)), from: 1, to: Number(count[1]) };
}
