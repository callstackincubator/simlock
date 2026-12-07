#!/usr/bin/env node
// `node .agents/scripts/new-module.mjs <name> "<what the module does>" [--root <checkout>]`: the
// files every module under src/ has, which `src/docs-manuals.repo.test.ts` fails without. For
// <name> (lowercase words joined by hyphens) it creates
//
//   src/<name>/index.ts    an empty module, for the factory and types its author writes
//   src/<name>/AGENTS.md   the manual: a title and `Does: <what the module does>.`
//   src/<name>/CLAUDE.md   the one line `@AGENTS.md`
//
// and adds `| <name> | <What the module does> | [<name>](../../src/<name>/AGENTS.md) |` to the
// Modules table of docs/internal/ARCHITECTURE.md, after its last row that links a src manual.
// The checkout is --root, else the one this script is in.
//
// Exit 0: `new-module: created src/<name>/ ...`. Exit 1, nothing written, one `new-module: ...`
// line: a name of another shape, a src/<name> that exists, a Does line that is empty or holds
// a `|` or a line break, a Modules table with no src row. Usage errors exit 64.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { option } from "./cli-args.mjs";

const MAP = "docs/internal/ARCHITECTURE.md";
const args = process.argv.slice(2);
const at = args.indexOf("--root");
const [name, said, ...rest] = args.filter((_, i) => at === -1 || (i !== at && i !== at + 1));
if (name === undefined || said === undefined || rest.length > 0) {
  console.error('usage: new-module.mjs <name> "<what the module does>" [--root <checkout>]');
  process.exit(64);
}
const root = option("--root") ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const does = said.trim().replace(/\.$/, "");

const lines = readFileSync(join(root, MAP), "utf8").split("\n");
const start = lines.indexOf("## Modules");
const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
const last = lines.findLastIndex(
  (line, i) => i > start && (end === -1 || i < end) && line.includes("](../../src/"),
);

const problem = [
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)
    ? null
    : `\`${name}\` is not lowercase words joined by hyphens`,
  existsSync(join(root, "src", name)) ? `src/${name} exists` : null,
  does === "" || /[|\r\n]/.test(does)
    ? "the Does line is one line of text with no `|`: it is a cell of the Modules table"
    : null,
  start === -1 || last === -1 ? `${MAP} has no Modules table with a src row to add to` : null,
].find((found) => found !== null);
if (problem !== undefined) {
  console.log(`new-module: ${problem}`);
  process.exit(1);
}

const title = name.replaceAll("-", " ");
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const directory = join(root, "src", name);
mkdirSync(directory);
writeFileSync(join(directory, "index.ts"), "export {};\n");
writeFileSync(join(directory, "AGENTS.md"), `# ${capital(title)}\n\nDoes: ${does}.\n`);
writeFileSync(join(directory, "CLAUDE.md"), "@AGENTS.md\n");
lines.splice(
  last + 1,
  0,
  `| ${name} | ${capital(does)} | [${name}](../../src/${name}/AGENTS.md) |`,
);
writeFileSync(join(root, MAP), lines.join("\n"));
console.log(
  `new-module: created src/${name}/ (index.ts, AGENTS.md, CLAUDE.md) and its row in ${MAP}`,
);
