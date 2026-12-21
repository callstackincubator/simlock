import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS = ".agents/skills/";
const NAME_CHARACTERS = 64;
const DESCRIPTION_CHARACTERS = 1024;
const BODY_LINES = 500;

const skillFiles = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard", SKILLS],
  { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
)
  .split("\0")
  .filter((name) => name.endsWith(".md") && existsSync(join(REPO_ROOT, name)));

const skills = skillFiles.filter((name) => /^\.agents\/skills\/[^/]+\/SKILL\.md$/.test(name));

const PATH_TOKEN = /^[\w@.-]+(?:\/[\w@.-]+)+(?:\.(?:ts|tsx|mjs|js|md|mdx|json|sh)|\/)$/;

function read(file: string): string {
  return readFileSync(join(REPO_ROOT, file), "utf8");
}

interface Shape {
  name: string;
  directory: string;
  unquoted: string;
  description: string;
  bodyLines: number;
}

const BREACHES: readonly [(skill: Shape) => boolean, (skill: Shape) => string][] = [
  [
    (skill) => skill.name !== skill.directory,
    (skill) => `name \`${skill.name}\` is not its directory's`,
  ],
  [
    (skill) =>
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || skill.name.length > NAME_CHARACTERS,
    (skill) => `name \`${skill.name}\` is not lowercase words joined by hyphens`,
  ],
  [(skill) => skill.description === "", () => "no description"],
  [
    (skill) => skill.description.length > DESCRIPTION_CHARACTERS,
    (skill) => `a description of ${skill.description.length} characters`,
  ],
  [(skill) => /[<>]/.test(skill.description), () => "an angle bracket in the description"],
  [
    (skill) => / #|: /.test(skill.unquoted),
    () => "an unquoted description YAML cuts at ` #` or splits at `: `",
  ],
  [(skill) => !/\bUse when\b/.test(skill.description), () => 'a description with no "Use when"'],
  [(skill) => skill.bodyLines > BODY_LINES, (skill) => `a body of ${skill.bodyLines} lines`],
];

function shapeOf(file: string, frontmatter: string, body: string): Shape {
  const field = (key: string) =>
    new RegExp(`^${key}: (.+)$`, "m").exec(frontmatter)?.[1]?.trim() ?? "";
  const written = field("description");
  const quoted = /^'.*'$/.test(written);
  return {
    name: field("name"),
    directory: basename(dirname(file)),
    unquoted: quoted ? "" : written,
    description: quoted ? written.slice(1, -1).replaceAll("''", "'") : written,
    bodyLines: body.split("\n").length - 1,
  };
}

function shapeBreaches(file: string, text: string): string[] {
  const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (parts === null) return [`${file}: no frontmatter`];
  const skill = shapeOf(file, parts[1] ?? "", parts[2] ?? "");
  return BREACHES.filter(([breached]) => breached(skill)).map(
    ([, says]) => `${file}: ${says(skill)}`,
  );
}

function missingPaths(file: string, text: string): string[] {
  return text.split("\n").flatMap((line, index) =>
    [...line.matchAll(/`([^`\n]+)`/g)]
      .map((match) => match[1] ?? "")
      .filter(
        (token) =>
          PATH_TOKEN.test(token) &&
          ![dirname(file), ".", "src"].some((base) => existsSync(join(REPO_ROOT, base, token))),
      )
      .map((token) => `${file}:${index + 1}: ${token}`),
  );
}

/**
 * why: documentation rule 11 (`docs/internal/agent-rules/documentation.md`): a skill's name and
 * description are all an agent sees before it loads the skill, so both are held to the limits a
 * skill loader enforces.
 */
describe("the skills under .agents/skills/", () => {
  it(`each is named for its directory, says when to use it in at most ${DESCRIPTION_CHARACTERS} characters that YAML and the skill list keep whole, and fits in ${BODY_LINES} lines`, () => {
    expect(skills.flatMap((file) => shapeBreaches(file, read(file)))).toEqual([]);
  });

  it("are the files a harness that reads `.claude/skills` finds, through one link", () => {
    const link = join(REPO_ROOT, ".claude", "skills");

    // why: a Windows checkout without symlinks holds the link as a file with the target in it.
    const target = lstatSync(link).isSymbolicLink()
      ? readlinkSync(link)
      : readFileSync(link, "utf8");

    expect(target.replaceAll("\\", "/")).toBe("../.agents/skills");
  });

  it("name only existing paths in skills and their references", () => {
    const sample =
      "Read `src/bus/index.ts`, `src/bus/gone.ts`, `feature.md` and `e2e/slow-*.test.ts`.";
    expect(missingPaths(".agents/skills/deliver/SKILL.md", sample)).toEqual([
      ".agents/skills/deliver/SKILL.md:1: src/bus/gone.ts",
    ]);

    expect(skillFiles.flatMap((file) => missingPaths(file, read(file)))).toEqual([]);
  });
});
