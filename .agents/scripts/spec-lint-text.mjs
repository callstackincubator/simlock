import { prose, section, splitBody, tables } from "./spec-body.mjs";
import { PATH_LINE, PLAIN_PATH_LINE, REGISTRY } from "./spec-lint-patterns.mjs";

export function text(s) {
  return s === undefined ? "" : prose(s.lines).join("\n").trim();
}

export function squash(s) {
  return s.replace(/\s+/g, " ").trim();
}

export function lacksMermaid(s) {
  return s !== undefined && !s.lines.some((l) => /^\s*```mermaid\s*$/.test(l));
}

function ref(path, from, to, tool = false) {
  return { tool, path, from: +from, to: +(to ?? from) };
}

function backtickedRef(content, last) {
  const full = PATH_LINE.exec(content);
  if (full !== null) {
    const tool = full[1] !== undefined;
    return { found: ref(full[2], full[3], full[4], tool), last: tool ? null : full[2] };
  }
  const tail = /^:(\d+)(?:-(\d+))?$/.exec(content);
  if (tail === null || last === null) return { found: null, last };
  return { found: ref(last, tail[1], tail[2]), last };
}

function backtickedRefs(line) {
  const refs = [];
  let last = null;
  for (const m of line.matchAll(/`([^`]+)`/g)) {
    const next = backtickedRef(m[1], last);
    last = next.last;
    if (next.found !== null) refs.push(next.found);
  }
  return refs;
}

function plainRefs(line) {
  return [...line.replace(/`[^`]*`/g, " ").matchAll(PLAIN_PATH_LINE)].map((m) =>
    ref(m[1], m[2], m[3]),
  );
}

export function pathRefs(lines) {
  return prose(lines).flatMap((line) => [...backtickedRefs(line), ...plainRefs(line)]);
}

export function namedPaths(lines) {
  return new Set(
    [
      ...prose(lines)
        .join("\n")
        .matchAll(/`([\w@./-]+\/[\w@.-]+)(?::[\d-]+)?`/g),
    ].map((m) => m[1]),
  );
}

// why: Existing code says `none` under its Commit and Searches lines, so the word is looked for
// on a line of its own, never inside a sentence.
export function isNone(s) {
  const lines = prose(s.lines).map((l) => l.replaceAll("`", "").trim());
  return (
    !tables(s.lines).some((t) => t.header[0] === "Id") && lines.some((l) => /^none\.?$/i.test(l))
  );
}

export function bare(cell) {
  return cell.replaceAll("`", "").trim();
}

export function touched(body) {
  const s = section(splitBody(body), "Modules touched", 3);
  const found = text(s).matchAll(/`([\w@.-]+(?:\/[\w@.*-]+)+)\/?(?::[\d-]+)?`/g);
  return [...new Set([...found].map((m) => m[1].replace(/(\/\*+)+$/, "")))].filter(
    (p) => !REGISTRY.test(p),
  );
}

// why: a task may name a file from its module (`warm-pool/policy.ts`), so either path may be a
// tail of the other or of a file under it.
const within = (x, y) => x === y || x.startsWith(`${y}/`) || `/${x}`.includes(`/${y}/`);
const tail = (x, y) => x.endsWith(`/${y}`) || within(x, y);

export function overlaps(a, b) {
  return a.some((x) => b.some((y) => tail(x, y) || tail(y, x)));
}

const tokens = (command) => command.trim().split(/\s+/);
const startsWith = (c, l) => l.length <= c.length && l.every((t, i) => t === c[i]);

export function toolchainCommands(raw, skill) {
  const all = raw.replace(/\r/g, "");
  const tests = skill.replace(/\r/g, "").split("## Tests agents run\n")[1]?.split("\n## ")[0];
  if (!tests?.trim()) throw new Error("write-tests is missing Tests agents run");
  const start = all.indexOf("\n## Checks agents never run\n");
  const never = start === -1 ? "" : all.slice(start, all.indexOf("\n- **", start));
  const spans = (t) =>
    [...t.matchAll(/`(pnpm [^`]+)`/g)].flatMap((m) =>
      m[1].split("&&").map((part) => tokens(part.replace(/<.*$/, ""))),
    );
  return { never: spans(never), listed: [...spans(all.replace(never, "")), ...spans(tests)] };
}

const longest = (c, list) =>
  Math.max(0, ...list.filter((l) => startsWith(c, l)).map((l) => l.length));

// why: CI runs the checks agents never run, so a line may name one bare (`pnpm check` passes),
// but with arguments it asks someone to run it by hand. toolchain.md names some of them again
// in prose, so a listed form counts only when it is longer than the never-run one
// (`pnpm test:console --project=chromium`).
export function commandFault(command, { never, listed }) {
  const c = tokens(command);
  const refused = longest(c, never);
  if (longest(c, listed) > refused) return null;
  if (refused === 0) return "is not listed in write-tests or toolchain.md";
  return refused === c.length ? null : "is a check agents never run";
}
