import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "release.mjs");
const REPOSITORY = "https://github.com/example/simlock";
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { force: true, recursive: true });
  root = undefined;
});

// why: the script reads the current directory, so each claim gets a scratch one with only the
// files the claim is about.
function scratch(files: Record<string, string>, version = "0.3.0"): string {
  root = mkdtempSync(join(tmpdir(), "simlock-release-"));
  const pkg = { name: "simlock", version, repository: { type: "git", url: `${REPOSITORY}.git` } };
  writeFileSync(join(root, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

function run(cwd: string, args: string[], stdin = "") {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    input: stdin,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("scripts/release.mjs plan", () => {
  it("moves 0.X for a feature and 0.X.Y for a patch, and tags both v<version>", () => {
    const cwd = scratch({}, "0.3.4");
    expect(run(cwd, ["plan", "--bump", "feature"], "fix: a\n").stdout).toBe(
      "version=0.4.0\ntag=v0.4.0\nbump=feature\n",
    );
    expect(run(cwd, ["plan", "--bump", "patch"], "feat: a\n").stdout).toBe(
      "version=0.3.5\ntag=v0.3.5\nbump=patch\n",
    );
  });

  it("auto is a feature when a message is a feat or marks a break, else a patch", () => {
    const cwd = scratch({});
    const planned = (messages: string) => run(cwd, ["plan", "--bump", "auto"], messages).stdout;
    expect(planned("fix(core): a (#1)\nchore(agents): b (#2)\n")).toContain("bump=patch\n");
    expect(planned("fix: a\nfeat(gateway): b (#3)\n")).toContain("bump=feature\n");
    expect(planned("fix!(core): a\n")).toContain("bump=patch\n");
    expect(planned("fix(core)!: a\n")).toContain("bump=feature\n");
    expect(planned("fix: a\n\nBREAKING CHANGE: the wire moved\n")).toContain("bump=feature\n");
  });

  it("fails with nothing to release when no message arrives or only record commits do, and prints no version", () => {
    for (const messages of ["\n", "chore(release): record 0.12.0 for the fleet window\n\n"]) {
      const result = run(scratch({}), ["plan", "--bump", "feature"], messages);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("nothing to release");
    }
    const beside = "chore(release): record 0.12.0 for the fleet window\n\nfix: a (#1)\n";
    expect(run(scratch({}), ["plan", "--bump", "patch"], beside).stdout).toContain(
      "version=0.3.1\n",
    );
  });

  it("fails without a bump, and on a version that is not three numbers", () => {
    expect(run(scratch({}), ["plan"], "feat: a\n").status).toBe(1);
    const result = run(scratch({}, "0.4.0-nightly.1"), ["plan", "--bump", "patch"], "feat: a\n");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("0.4.0-nightly.1");
  });
});

describe("scripts/release.mjs bump", () => {
  const closedRecord = `${LAST_RELEASE_HEAD}export const LAST_RELEASE: LastRelease = {\n  closed: "the window opens with the first release after #2433",\n};\n`;

  it("writes the version into package.json and every packages/*/package.json and changes nothing else, keeping the formatting", () => {
    const manifest = (name: string) =>
      `${JSON.stringify({ name, version: "0.3.0", private: true }, null, 2)}\n`;
    const packages = ["packages/e2e/package.json", "packages/other/package.json"];
    const cwd = scratch({
      [packages[0] as string]: manifest("@simlock/e2e"),
      [packages[1] as string]: manifest("@simlock/other"),
      [RECORD_PATH]: closedRecord,
    });
    const before = [join(cwd, "package.json"), ...packages.map((p) => join(cwd, p))].map((path) =>
      readFileSync(path, "utf8"),
    );
    expect(run(cwd, ["bump", "0.4.0"]).status).toBe(0);
    const [rootAfter, ...rest] = [
      join(cwd, "package.json"),
      ...packages.map((p) => join(cwd, p)),
    ].map((path) => readFileSync(path, "utf8"));
    const [rootBefore, ...restBefore] = before;
    const bumped = (text: string) => text.replace('"0.3.0"', '"0.4.0"');
    expect(rootAfter).toBe(
      `${bumped(rootBefore as string).slice(0, -"\n}\n".length)},\n  "simlock": {\n    "oldestWorker": "0.4.0"\n  }\n}\n`,
    );
    expect(rest).toEqual(restBefore.map(bumped));
  });

  it("writes simlock.oldestWorker into package.json: the record's oldest release when it is open, the release when it is closed", () => {
    const cases = [
      { record: openRecord("0.11.0", "0.11.0", 121, 121), oldestWorker: "0.11.0" },
      { record: closedRecord, oldestWorker: "0.12.0" },
    ];
    for (const { record, oldestWorker } of cases) {
      const cwd = scratch({ [RECORD_PATH]: record });
      expect(run(cwd, ["bump", "0.12.0"]).status).toBe(0);
      const written = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
        simlock?: { oldestWorker?: string };
      };
      expect(written.simlock?.oldestWorker).toBe(oldestWorker);
      rmSync(cwd, { force: true, recursive: true });
    }
  });

  it("keeps simlock.databases, which an update reads from npm", () => {
    const cwd = scratch({ [RECORD_PATH]: closedRecord });
    const path = join(cwd, "package.json");
    const databases = { "state.db": { registry: 14 }, "history.db": { usage: 1 } };
    const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...manifest, simlock: { databases } }));

    expect(run(cwd, ["bump", "0.4.0"]).status).toBe(0);

    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      simlock: { databases, oldestWorker: "0.4.0" },
      version: "0.4.0",
    });
  });

  it("refuses a version that is not three numbers", () => {
    const cwd = scratch({});
    expect(run(cwd, ["bump", "v0.4.0"]).status).toBe(1);
    expect(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).version).toBe("0.3.0");
  });
});

const LAST_RELEASE_HEAD =
  'import type { ProtocolRange } from "./protocol.js";\n\nexport type LastRelease = unknown;\n\n';
const RECORD_PATH = "src/contract/protocol/last-release.ts";

function protocolFile(min: number, max: number): string {
  return `export const PROTOCOL_VERSION_RANGE: ProtocolRange = { min: ${min}, max: ${max} };\n`;
}

function openRecord(version: string, oldest: string, min: number, max: number): string {
  return `${LAST_RELEASE_HEAD}export const LAST_RELEASE: LastRelease = {\n  version: "${version}",\n  oldest: "${oldest}",\n  protocol: { min: ${min}, max: ${max} },\n};\n`;
}

describe("scripts/release.mjs record-release", () => {
  it("writes the release, the oldest release (kept while the range is unchanged) and the range in the formatter's form, and refuses a version unlike package.json's or a record without the LAST_RELEASE marker, writing nothing", () => {
    const closed = `${LAST_RELEASE_HEAD}export const LAST_RELEASE: LastRelease = {\n  closed: "the window opens with the first release after #2433",\n};\n`;
    const unmarked = `${LAST_RELEASE_HEAD}export const OTHER = 1;\n`;
    const written = [
      { record: openRecord("0.11.0", "0.11.0", 121, 121), version: "0.12.0", oldest: "0.12.0" },
      { record: openRecord("0.12.0", "0.12.0", 130, 130), version: "0.12.1", oldest: "0.12.0" },
      { record: closed, version: "0.13.0", oldest: "0.13.0" },
      { record: openRecord("0.12.0", "0.11.0", 129, 130), version: "0.12.1", oldest: "0.12.1" },
      { record: openRecord("0.12.0", "0.11.0", 130, 131), version: "0.12.1", oldest: "0.12.1" },
    ];
    for (const { record, version, oldest } of written) {
      const cwd = scratch(
        { [RECORD_PATH]: record, "src/contract/protocol/protocol.ts": protocolFile(130, 130) },
        version,
      );
      const result = run(cwd, ["record-release", version]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(cwd, RECORD_PATH), "utf8")).toBe(
        openRecord(version, oldest, 130, 130),
      );
      rmSync(cwd, { force: true, recursive: true });
    }

    const refused = [
      {
        record: openRecord("0.11.0", "0.11.0", 121, 121),
        version: "0.12.1",
        message: "record-release: 0.12.1 is not package.json's version 0.12.0",
      },
      {
        record: unmarked,
        version: "0.12.0",
        message: `record-release: ${RECORD_PATH} holds no LAST_RELEASE`,
      },
    ];
    for (const { record, version, message } of refused) {
      const cwd = scratch(
        { [RECORD_PATH]: record, "src/contract/protocol/protocol.ts": protocolFile(130, 130) },
        "0.12.0",
      );
      const result = run(cwd, ["record-release", version]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(readFileSync(join(cwd, RECORD_PATH), "utf8")).toBe(record);
      rmSync(cwd, { force: true, recursive: true });
    }

    const repo = join(import.meta.dirname, "..");
    const cwd = scratch(
      {
        [RECORD_PATH]: readFileSync(join(repo, RECORD_PATH), "utf8"),
        "src/contract/protocol/protocol.ts": protocolFile(130, 130),
      },
      "0.12.0",
    );
    expect(run(cwd, ["record-release", "0.12.0"]).status).toBe(0);
    // why: node_modules/.bin/oxfmt is a .cmd shim on Windows, which spawnSync cannot start without a shell.
    const checked = spawnSync(
      process.execPath,
      [join(repo, "node_modules", "oxfmt", "bin", "oxfmt"), "--check", join(cwd, RECORD_PATH)],
      { cwd, encoding: "utf8" },
    );
    expect(checked.stdout + checked.stderr).toContain("All matched files use the correct format");
    expect(checked.status).toBe(0);
  });
});

describe("the repository's manifests", () => {
  it("hold one version: the root package and every package under packages/", () => {
    const repo = join(import.meta.dirname, "..");
    const versionOf = (path: string): unknown =>
      (JSON.parse(readFileSync(join(repo, path), "utf8")) as { version: unknown }).version;
    const packages = readdirSync(join(repo, "packages")).map(
      (name) => `packages/${name}/package.json`,
    );
    expect(packages).toContain("packages/e2e/package.json");
    expect(Object.fromEntries(packages.map((path) => [path, versionOf(path)]))).toEqual(
      Object.fromEntries(packages.map((path) => [path, versionOf("package.json")])),
    );
  });
});

describe("scripts/release.mjs changelog", () => {
  const notes =
    "## What's Changed\n* feat: a by @x in https://example/1\n\n## New Contributors\n* @x\n";
  const released = "## [0.3.0](x/compare/v0.2.0...v0.3.0) (2026-09-03)";

  it("inserts the release above the first released section, with the compare link and today's date, formatted as oxfmt formats it, and moves the Unreleased section's text into it and into the notes the GitHub release publishes", () => {
    const cwd = scratch({
      "CHANGELOG.md": `# Changelog\n\n## Unreleased\n\nsoon\n\n${released}\n\nold\n`,
      "notes.md": notes,
    });
    expect(run(cwd, ["changelog", "0.4.0", "v0.3.0", "notes.md"]).status).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    expect(readFileSync(join(cwd, "CHANGELOG.md"), "utf8")).toBe(
      [
        "# Changelog",
        "",
        `## [0.4.0](${REPOSITORY}/compare/v0.3.0...v0.4.0) (${today})`,
        "",
        "soon",
        "",
        "### What's Changed",
        "",
        "- feat: a by @x in https://example/1",
        "",
        "### New Contributors",
        "",
        "- @x",
        "",
        released,
        "",
        "old",
        "",
      ].join("\n"),
    );
    expect(readFileSync(join(cwd, "notes.md"), "utf8")).toBe(`soon\n\n${notes}`);
  });

  it("leaves the notes file as GitHub wrote it when the changelog has no Unreleased section", () => {
    const cwd = scratch({
      "CHANGELOG.md": `# Changelog\n\n${released}\n\nold\n`,
      "notes.md": notes,
    });
    expect(run(cwd, ["changelog", "0.4.0", "v0.3.0", "notes.md"]).status).toBe(0);
    expect(readFileSync(join(cwd, "notes.md"), "utf8")).toBe(notes);
  });

  it("appends the first release, without a compare link, when no section has been released", () => {
    const cwd = scratch({ "CHANGELOG.md": "# Changelog\n", "notes.md": notes });
    expect(run(cwd, ["changelog", "0.1.0", "", "notes.md"]).status).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    expect(readFileSync(join(cwd, "CHANGELOG.md"), "utf8")).toBe(
      `# Changelog\n\n## 0.1.0 (${today})\n\n### What's Changed\n\n- feat: a by @x in https://example/1\n\n### New Contributors\n\n- @x\n`,
    );
  });

  it("collapses runs of blank lines and \\r\\n line ends in the notes to single blank lines, as oxfmt formats them", () => {
    const cwd = scratch({
      "CHANGELOG.md": `# Changelog\n\n${released}\n\nold\n`,
      "notes.md":
        "## What's Changed\r\n* feat: a by @x in https://example/1\r\n\r\n\r\n\r\n**Full Changelog**: https://example/compare\r\n",
    });
    expect(run(cwd, ["changelog", "0.4.0", "v0.3.0", "notes.md"]).status).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    expect(readFileSync(join(cwd, "CHANGELOG.md"), "utf8")).toBe(
      `# Changelog\n\n## [0.4.0](${REPOSITORY}/compare/v0.3.0...v0.4.0) (${today})\n\n### What's Changed\n\n- feat: a by @x in https://example/1\n\n**Full Changelog**: https://example/compare\n\n${released}\n\nold\n`,
    );
  });

  it("leaves CHANGELOG.md alone when the notes file is missing", () => {
    const cwd = scratch({ "CHANGELOG.md": "# Changelog\n" });
    expect(run(cwd, ["changelog", "0.4.0", "v0.3.0", "missing.md"]).status).toBe(1);
    expect(readFileSync(join(cwd, "CHANGELOG.md"), "utf8")).toBe("# Changelog\n");
  });
});

const PAGE = "website/src/content/docs/docs/reference/configuration.mdx";
const HELD =
  "release held: automatic updates (update.auto) are on this commit and the check of who built a release (update.verify) is not. Merge #2854 first.\n";
const row = (key: string) => `| \`${key}\` | \`true\` | A setting. | Both |\n`;
const page = (...rows: string[]) =>
  `| Key | Default | Meaning | Applies to |\n| --- | --- | --- | --- |\n${rows.join("")}`;

describe("scripts/release.mjs hold", () => {
  it("holds a release that has update.auto and no update.verify, and lets it go once update.verify is a row", () => {
    const held = scratch({ [PAGE]: page(row("update.check"), row("update.auto")) });
    expect(run(held, ["hold"])).toMatchObject({ status: 1, stdout: HELD });
    writeFileSync(
      join(held, PAGE),
      page(row("update.check"), row("update.auto"), row("update.verify")),
    );
    expect(run(held, ["hold"])).toMatchObject({ status: 0, stdout: "" });
  });

  it("releases a page with neither key, as main's settings page is today, so the hold is not a stop on every release", () => {
    expect(run(scratch({ [PAGE]: page(row("update.check")) }), ["hold"])).toMatchObject({
      status: 0,
      stdout: "",
    });
  });

  it("does not count a key named in a sentence or a later cell as a setting", () => {
    const prose = `Its gateway updates it when the gateway's \`update.auto\` is on; \`update.verify: false\` skips the check.\n`;
    const cell = "| `update.other` | `true` | Needs `update.verify`. | Both |\n";
    const withAuto = scratch({ [PAGE]: `${prose}${page(row("update.auto"), cell)}` });
    expect(run(withAuto, ["hold"])).toMatchObject({ status: 1, stdout: HELD });
    const verifyOnlyInProse = scratch({ [PAGE]: `${prose}${page(row("update.check"))}` });
    expect(run(verifyOnlyInProse, ["hold"])).toMatchObject({ status: 0, stdout: "" });
  });

  it("holds the release and says why when the settings page is missing", () => {
    const result = run(scratch({}), ["hold"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("release held");
    expect(result.stdout).toContain("could not be read");
  });
});
