#!/usr/bin/env node
// `node scripts/release.mjs <command>`: the parts of the Release workflow (.github/workflows/release.yml)
// that compute or edit something, kept out of the YAML so they are tested (src/release-script.test.ts)
// and can be run by hand. Every command reads and writes the current directory's package.json and
// CHANGELOG.md.
//
//   plan --bump auto|feature|patch   Prints the next version, its tag and the bump it chose as
//                                    `key=value` lines, from package.json's version and the commit
//                                    messages since the last release on stdin. There is no semver:
//                                    `feature` moves 0.X, `patch` moves 0.X.Y, and `auto` is `feature`
//                                    when a message is a `feat` or a breaking change, else `patch`.
//                                    No message at all is a failure: there is nothing to release; a
//                                    `chore(release): record` commit does not count as a message.
//   bump <version>                   Writes the version into package.json and every packages/*/package.json,
//                                    and `simlock.oldestWorker` into package.json: the oldest release the
//                                    record names when it is open, else the version. The rest of
//                                    `simlock` is kept: `databases` is edited by hand with the code.
//   hold                             Exits 1 with a line, and prints nothing otherwise, while the settings
//                                    page names `update.auto` and not `update.verify` (#2881): a release
//                                    waits for #2854. A page that cannot be read holds it too.
//   record-release <version>         Writes the release's record (src/contract/protocol/last-release.ts):
//                                    the version, the oldest release with the current protocol range, and
//                                    the range. The version must be package.json's.
//   changelog <version> <previous-tag> <notes-file>
//                                    Inserts the release's section into CHANGELOG.md, above the first
//                                    released section, from the notes file (GitHub's generated
//                                    notes), and moves the text of a `## Unreleased` section into it
//                                    and to the top of the notes file;
//                                    an empty previous tag means the first release.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/u;
const RECORD_SUBJECT = "chore(release): record ";
const BUMPS = ["auto", "feature", "patch"];
// why: a `!` before the colon marks a break on any type, not only `feat`, so a line of any type
// with it is a feature too.
const FEATURE = /^(?:feat(?:\([^)]*\))?!?: |[a-z]+(?:\([^)]*\))?!: |BREAKING CHANGE:)/u;

function parseVersion(version, what) {
  const match = VERSION.exec(version ?? "");
  if (match === null) throw new Error(`${what} is not <major>.<minor>.<patch>: ${version}`);
  return match.slice(1).map(Number);
}

function nextVersion(current, bump) {
  const [major, minor, patch] = parseVersion(current, "package.json's version");
  return bump === "feature" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

function chosenBump(bump, messages) {
  if (bump !== "auto") return bump;
  return messages.split("\n").some((line) => FEATURE.test(line)) ? "feature" : "patch";
}

function changelogWithRelease(changelog, { version, previousTag, notes, repository, date }) {
  const title =
    previousTag === ""
      ? `## ${version} (${date})`
      : `## [${version}](${repository}/compare/${previousTag}...v${version}) (${date})`;
  // why: GitHub's notes start at `## What's Changed`, the level the version heading has.
  // why: GitHub's notes use `*` bullets and no blank line under a heading; oxfmt --check (CI's
  // Static checks) wants `-` and the blank line, so the release commit must arrive formatted.
  // why: generate-notes can hold runs of blank lines (and `\r\n`); oxfmt keeps one blank line.
  const body = notes
    .replace(/\r\n?/gu, "\n")
    .trim()
    .replace(/\n{3,}/gu, "\n\n")
    .replace(/^## (.*)\n(?!\n)/gmu, "### $1\n\n")
    .replace(/^## /gmu, "### ")
    .replace(/^\* /gmu, "- ");
  const section = `${title}\n\n${body}\n\n`;
  const lines = changelog.split("\n");
  const first = lines.findIndex((line) => /^## \[?\d+\.\d+\.\d+/u.test(line));
  if (first === -1) return `${changelog.replace(/\n*$/u, "\n\n")}${section.trimEnd()}\n`;
  lines.splice(first, 0, ...section.split("\n").slice(0, -1));
  return lines.join("\n");
}

// why: text written by hand under `## Unreleased` ships with the next release, so it moves into that
// release's section; left above it, it stayed on top long after it shipped.
function withoutUnreleased(changelog) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => /^## Unreleased\s*$/iu.test(line));
  if (start === -1) return { rest: changelog, unreleased: "" };
  const after = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  const end = after === -1 ? lines.length : after;
  const unreleased = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  const rest = [...lines.slice(0, start), ...lines.slice(end)].join("\n");
  return { rest, unreleased };
}

function readPackage() {
  return JSON.parse(readFileSync("package.json", "utf8"));
}

function plan(args) {
  const at = args.indexOf("--bump");
  const bump = at === -1 ? undefined : args[at + 1];
  if (!BUMPS.includes(bump)) throw new Error(`plan needs --bump ${BUMPS.join("|")}`);
  // why: a record commit changes only last-release.ts, so a main with nothing else since the tag has nothing to release.
  const messages = readFileSync(0, "utf8")
    .split("\n")
    .filter((line) => !line.startsWith(RECORD_SUBJECT))
    .join("\n");
  if (messages.trim() === "") {
    throw new Error("no commit since the last release: nothing to release");
  }
  const chosen = chosenBump(bump, messages);
  const version = nextVersion(readPackage().version, chosen);
  process.stdout.write(`version=${version}\ntag=v${version}\nbump=${chosen}\n`);
}

function manifestPaths() {
  const packages = existsSync("packages") ? readdirSync("packages") : [];
  const manifests = packages.map((name) => `packages/${name}/package.json`);
  return ["package.json", ...manifests.filter((manifest) => existsSync(manifest))];
}

function bump([version]) {
  parseVersion(version, "the version to write");
  const record = openRecord(readFileSync(RECORD_PATH, "utf8"));
  for (const manifest of manifestPaths()) {
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    pkg.version = version;
    // why: only the root package is published, and it names the oldest worker its gateway serves.
    if (manifest === "package.json") {
      pkg.simlock = { ...pkg.simlock, oldestWorker: record?.oldest ?? version };
    }
    writeFileSync(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
  }
}

function changelog([version, previousTag = "", notesFile]) {
  parseVersion(version, "the released version");
  if (notesFile === undefined) throw new Error("changelog needs a notes file");
  const repository = readPackage().repository.url.replace(/\.git$/u, "");
  const { rest, unreleased } = withoutUnreleased(readFileSync("CHANGELOG.md", "utf8"));
  const generated = readFileSync(notesFile, "utf8");
  // why: the release job publishes the notes file as the GitHub release's notes, so the moved text goes there too.
  const notes = unreleased === "" ? generated : `${unreleased}\n\n${generated}`;
  const updated = changelogWithRelease(rest, {
    version,
    previousTag,
    notes,
    repository,
    date: new Date().toISOString().slice(0, 10),
  });
  writeFileSync("CHANGELOG.md", updated);
  if (unreleased !== "") writeFileSync(notesFile, notes);
}

const RECORD_PATH = "src/contract/protocol/last-release.ts";
const PROTOCOL_PATH = "src/contract/protocol/protocol.ts";

function protocolRange() {
  const match = /PROTOCOL_VERSION_RANGE: ProtocolRange = \{ min: (\d+), max: (\d+) \}/u.exec(
    readFileSync(PROTOCOL_PATH, "utf8"),
  );
  if (match === null) throw new Error(`${PROTOCOL_PATH} holds no PROTOCOL_VERSION_RANGE`);
  return { min: Number(match[1]), max: Number(match[2]) };
}

const RECORD_MARKER = "export const LAST_RELEASE: LastRelease =";

// why: an open record names its oldest release and range; a closed one holds neither.
function openRecord(text) {
  const match = /oldest: "([^"]+)",\s*protocol: \{ min: (\d+), max: (\d+) \}/u.exec(
    text.slice(text.indexOf(RECORD_MARKER)),
  );
  return match === null
    ? undefined
    : { oldest: match[1], min: Number(match[2]), max: Number(match[3]) };
}

// why: the tag job installs no dependencies, so the file's text is written here in the form oxfmt gives it.
function recordRelease([version]) {
  const released = readPackage().version;
  if (version !== released) {
    throw new Error(`record-release: ${version} is not package.json's version ${released}`);
  }
  const { min, max } = protocolRange();
  const marker = RECORD_MARKER;
  const text = readFileSync(RECORD_PATH, "utf8");
  const at = text.indexOf(marker);
  if (at === -1) throw new Error(`record-release: ${RECORD_PATH} holds no LAST_RELEASE`);
  const head = text.slice(0, at);
  const previous = openRecord(text);
  const oldest =
    previous !== undefined && previous.min === min && previous.max === max
      ? previous.oldest
      : version;
  const record = `{\n  version: "${version}",\n  oldest: "${oldest}",\n  protocol: { min: ${min}, max: ${max} },\n}`;
  writeFileSync(RECORD_PATH, `${head}${marker} ${record};\n`);
}

const SETTINGS_PAGE = "website/src/content/docs/docs/reference/configuration.mdx";

// why: a setting is named by the first cell of its own table row, as src/core/config/config-reference.test.ts
// reads it; a sentence that mentions a key is not the setting.
function documentedSettings() {
  const page = readFileSync(SETTINGS_PAGE, "utf8");
  return new Set(
    page
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .flatMap((line) => [...(line.split("|")[1] ?? "").matchAll(/`([^`]+)`/gu)].map((m) => m[1])),
  );
}

// why: #2881 holds a release back while automatic updates (#2430) are on this commit and the check of
// who built a release (#2854) is not (ADR 0147); #2854's last task removes this command.
function hold() {
  let settings;
  try {
    settings = documentedSettings();
  } catch {
    console.log(
      `release held: ${SETTINGS_PAGE} could not be read, so the settings of this commit are unknown.`,
    );
    process.exit(1);
  }
  if (settings.has("update.auto") && !settings.has("update.verify")) {
    console.log(
      "release held: automatic updates (update.auto) are on this commit and the check of who built a release (update.verify) is not. Merge #2854 first.",
    );
    process.exit(1);
  }
}

const commands = { plan, bump, changelog, hold, "record-release": recordRelease };
const [command, ...rest] = process.argv.slice(2);
const run = commands[command];
if (run === undefined) {
  console.error(
    "usage: release.mjs plan --bump <bump> | bump <version> | hold | record-release <version> | changelog <version> <previous-tag> <notes-file>",
  );
  process.exit(2);
}
try {
  run(rest);
} catch (error) {
  console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
