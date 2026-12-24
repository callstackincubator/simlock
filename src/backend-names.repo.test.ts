import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { blankSource } from "./test-support/source-text.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// why: ADR 0131 I7: a backend's id is named by its own folder and the registration lists, nowhere else, so adding a backend edits no shared file.
const NAMED_ANYWHERE = ["redroid"] as const;
// why: these are also words of the platform's tools (`adb`, `simctl`), so only a comparison with, or an assignment to, a `backend` names the backend.
const NAMED_AS_BACKEND = ["avd", "simctl", "devicectl", "adb"] as const;

const IDS = [...NAMED_ANYWHERE, ...NAMED_AS_BACKEND].join("|");
// why: any identifier that holds "backend" in its name, in any case: `backend`, `defaultBackend`, `AVD_BACKEND`.
const BACKEND_NAME = "\\w*[Bb][Aa][Cc][Kk][Ee][Nn][Dd]\\w*";
const BACKEND_THEN_ID = new RegExp(
  `\\b${BACKEND_NAME}\\s*(?:===|!==|==|!=|:|=|\\?\\?)\\s*["'\`](${IDS})["'\`]`,
  "g",
);
const ID_THEN_BACKEND = new RegExp(
  `["'\`](${IDS})["'\`]\\s*(?:===|!==|==|!=)\\s*[\\w.?!]*${BACKEND_NAME}\\b`,
  "g",
);
const ANY_ID = new RegExp(`["'\`](${NAMED_ANYWHERE.join("|")})["'\`]`, "g");

// why: the places that may name a backend: a backend's folder (and Redroid's, until it moves under `backends/`), the registry, each driver's module list and the schema files that list the ids on the wire.
const ALLOWED_PLACE =
  /^src\/(?:driver-registry\/|drivers\/[^/]+\/backends\/|drivers\/android\/redroid\/|drivers\/[^/]+\/modules\.ts$)|-schema\.ts$/;
// why: test files and fakes name whatever they stand in for.
const LEFT_OUT =
  /(?:\.test\.tsx?|\/test-[^/]+\.tsx?|\/testing\.ts|\/fake-[^/]+\.ts)$|^src\/test-support\//;

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly id: string;
}

/** why: every id a file names where it may not, with its line, read from the code alone (comments are blanked, strings kept). */
function findingsIn(file: string, text: string): Finding[] {
  if (ALLOWED_PLACE.test(file) || LEFT_OUT.test(file)) return [];
  const lines = blankSource(text).split("\n");
  return lines.flatMap((line, index) => {
    const ids = new Set<string>();
    for (const pattern of [ANY_ID, BACKEND_THEN_ID, ID_THEN_BACKEND]) {
      for (const match of line.matchAll(pattern)) ids.add(match[1]!);
    }
    return [...ids].map((id) => ({ file, id, line: index + 1 }));
  });
}

const describeFinding = (finding: Finding): string =>
  `${finding.file}:${finding.line}: names the backend "${finding.id}", which only its own folder and the registration lists may`;

/**
 * why: today's places, which only shrink: a change that removes one deletes its line, and a change that adds a place fails the test instead of growing the list; #2715 leaves it empty.
 */
const KNOWN: Readonly<Record<string, readonly string[]>> = {
  "src/driver-api/device.ts": ["avd"],
  "src/shared/android-backends/android-backends.ts": ["avd", "redroid"],
  "src/driver-api/io/tcp/device-tcp.ts": ["redroid"],
  "src/gateway/fleet-download-policy.ts": ["redroid"],
};

function sourceFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z", "src"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\0")
    .filter((name) => /\.tsx?$/.test(name));
}

describe("a backend's id in code", () => {
  it("is named only by its own folder, the registry, each driver's module list and the schema files, outside the places known today", () => {
    const found = sourceFiles().flatMap((file) =>
      findingsIn(file, readFileSync(join(REPO_ROOT, file), "utf8")),
    );

    const unknown = found.filter((finding) => !KNOWN[finding.file]?.includes(finding.id));
    expect(unknown.map(describeFinding)).toEqual([]);
    const stale = Object.entries(KNOWN).flatMap(([file, ids]) =>
      ids
        .filter((id) => !found.some((finding) => finding.file === file && finding.id === id))
        .map((id) => `${file}: no longer names "${id}"; delete it from KNOWN`),
    );
    expect(stale).toEqual([]);
  });

  it("fails a planted file, naming the file, the line and the id: Redroid's id anywhere, another id only against a backend", () => {
    const planted = [
      'export const a = 1;\nexport const wants = (name: string) => name === "redroid";\n',
      'const spec = { backend: "avd" };\nexport { spec };\n',
      'export const is = (backend: string) => "simctl" === backend;\n',
      'export const phone = (backend: string) => backend !== "adb";\n',
      'export const same = (backend: string) => backend === "devicectl";\n',
      'export const defaultBackend = "avd";\n',
      'export const AVD_BACKEND = "avd";\n',
      'export const chosen = { defaultBackend: "simctl" };\n',
    ];

    const found = planted.flatMap((source, index) =>
      findingsIn(`src/shared/planted${index}.ts`, source),
    );

    expect(found).toEqual([
      { file: "src/shared/planted0.ts", id: "redroid", line: 2 },
      { file: "src/shared/planted1.ts", id: "avd", line: 1 },
      { file: "src/shared/planted2.ts", id: "simctl", line: 1 },
      { file: "src/shared/planted3.ts", id: "adb", line: 1 },
      { file: "src/shared/planted4.ts", id: "devicectl", line: 1 },
      { file: "src/shared/planted5.ts", id: "avd", line: 1 },
      { file: "src/shared/planted6.ts", id: "avd", line: 1 },
      { file: "src/shared/planted7.ts", id: "simctl", line: 1 },
    ]);
    expect(describeFinding(found[0]!)).toBe(
      'src/shared/planted0.ts:2: names the backend "redroid", which only its own folder and the registration lists may',
    );
  });

  it("passes the words of the platform's tools, a comment, and the places that may name a backend", () => {
    const sources: readonly [string, string][] = [
      [
        "src/shared/tools.ts",
        'export const tool = "adb";\nexport const run = ["simctl", "list"];\n',
      ],
      ["src/shared/comment.ts", '// the backend: "redroid" is a container\nexport {};\n'],
      ["src/drivers/android/modules.ts", 'export const ids = ["redroid"];\n'],
      ["src/driver-registry/index.ts", 'export const spec = { backend: "avd" };\n'],
      ["src/drivers/android/backends/x/index.ts", 'export const id = "redroid";\n'],
      ["src/contract/device-schema.ts", 'export const ids = ["redroid"];\n'],
      ["src/shared/thing.test.ts", 'export const spec = { backend: "redroid" };\n'],
      ["src/shared/fake-thing.ts", 'export const spec = { backend: "redroid" };\n'],
    ];

    expect(sources.flatMap(([file, source]) => findingsIn(file, source))).toEqual([]);
  });
});
