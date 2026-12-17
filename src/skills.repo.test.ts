import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS = ".claude/skills/";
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

const skills = skillFiles.filter((name) => /^\.claude\/skills\/[^/]+\/SKILL\.md$/.test(name));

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
describe("the skills under .claude/skills/", () => {
  it("are found, a pipeline skill and a task skill among them", () => {
    expect(skills).toEqual(
      expect.arrayContaining([
        ".claude/skills/deliver/SKILL.md",
        ".claude/skills/write-tests/SKILL.md",
      ]),
    );
    expect(skillFiles).toContain(".claude/skills/spec-session/design.md");
  });

  it(`each is named for its directory, says when to use it in at most ${DESCRIPTION_CHARACTERS} characters that YAML and the skill list keep whole, and fits in ${BODY_LINES} lines`, () => {
    const good = [
      "---",
      "name: add-event",
      "description: Add an event. Use when a change emits one.",
      "---",
      "",
      "# Add an event",
      "",
    ].join("\n");
    const at = ".claude/skills/add-event/SKILL.md";
    const changed = (from: string, to: string) => shapeBreaches(at, good.replace(from, to));
    expect(shapeBreaches(at, good)).toEqual([]);
    expect(shapeBreaches(at, "# Add an event\n")).toEqual([`${at}: no frontmatter`]);
    expect(changed("name: add-event", "name: add-events")).toEqual([
      `${at}: name \`add-events\` is not its directory's`,
    ]);
    expect(
      shapeBreaches(".claude/skills/Add_Event/SKILL.md", good.replace("add-event", "Add_Event")),
    ).toEqual([
      ".claude/skills/Add_Event/SKILL.md: name `Add_Event` is not lowercase words joined by hyphens",
    ]);
    expect(
      changed("description: Add an event. Use when a change emits one.", "model: opus"),
    ).toEqual([`${at}: no description`, `${at}: a description with no "Use when"`]);
    const rest = " Use when a change emits one.".length;
    expect(changed("Add an event.", "x".repeat(DESCRIPTION_CHARACTERS - rest))).toEqual([]);
    expect(changed("Add an event.", "x".repeat(DESCRIPTION_CHARACTERS - rest + 1))).toEqual([
      `${at}: a description of ${DESCRIPTION_CHARACTERS + 1} characters`,
    ]);
    expect(changed("a change", "issue <n>")).toEqual([
      `${at}: an angle bracket in the description`,
    ]);
    expect(changed(" Use when a change emits one.", "")).toEqual([
      `${at}: a description with no "Use when"`,
    ]);
    expect(changed("a change emits one", "the user says deliver #7")).toEqual([
      `${at}: an unquoted description YAML cuts at \` #\` or splits at \`: \``,
    ]);
    expect(changed("a change emits one", "told: emit")).toEqual([
      `${at}: an unquoted description YAML cuts at \` #\` or splits at \`: \``,
    ]);
    expect(
      changed(
        "description: Add an event. Use when a change emits one.",
        "description: 'Add an event. Use when the user''s prompt says: emit #7.'",
      ),
    ).toEqual([]);
    expect(shapeBreaches(at, good + "line\n".repeat(BODY_LINES - 2))).toEqual([]);
    expect(shapeBreaches(at, good + "line\n".repeat(BODY_LINES - 1))).toEqual([
      `${at}: a body of ${BODY_LINES + 1} lines`,
    ]);

    expect(skills.flatMap((file) => shapeBreaches(file, read(file)))).toEqual([]);
  });

  it("are the files a harness that reads `.agents/skills` finds, through one link", () => {
    const link = join(REPO_ROOT, ".agents", "skills");

    // why: a Windows checkout without symlinks holds the link as a file with the target in it.
    const target = lstatSync(link).isSymbolicLink()
      ? readlinkSync(link)
      : readFileSync(link, "utf8");

    expect(target.replaceAll("\\", "/")).toBe("../.claude/skills");
  });

  it("name only existing paths in skills and the roles that open them", () => {
    const sample =
      "Read `src/bus/index.ts`, `src/bus/gone.ts`, `feature.md` and `e2e/slow-*.test.ts`.";
    expect(missingPaths(".claude/skills/deliver/SKILL.md", sample)).toEqual([
      ".claude/skills/deliver/SKILL.md:1: src/bus/gone.ts",
    ]);

    const roles = readdirSync(join(REPO_ROOT, ".claude/agents"))
      .filter((name) => name.endsWith(".md"))
      .map((name) => `.claude/agents/${name}`);
    expect([...skillFiles, ...roles].flatMap((file) => missingPaths(file, read(file)))).toEqual([]);
  });
});
