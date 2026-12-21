import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { blankSource } from "./test-support/source-text.js";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
// why: node_modules/.bin holds .cmd shims on Windows, which spawn cannot start; node running each
// tool's entry file starts the same everywhere.
const oxlint = join(repoRoot, "node_modules", "oxlint", "bin", "oxlint");
const depcruise = join(
  repoRoot,
  "node_modules",
  "dependency-cruiser",
  "bin",
  "dependency-cruiser.mjs",
);
const scratch = mkdtempSync(join(tmpdir(), "simlock-lint-rules-"));
let counter = 0;

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Lints one fixture file, placed at `path` in a fresh directory laid out like the repo and given a
 * copy of the repo's `.oxlintrc.json`. Nothing is written under the real `src/`. */
function lint(path: string, source: string): { passes: boolean; rules: string[]; output: string } {
  const dir = join(scratch, `oxlint-${counter++}`);
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  // Re-export every imported name so the fixture never trips `no-unused-vars`.
  const names = [...source.matchAll(/import (?:type )?\{ (\w+) \}/g)].map((match) => match[1]);
  writeFileSync(join(dir, path), `${source}export { ${names.join(", ")} };\n`);
  copyFileSync(join(repoRoot, ".oxlintrc.json"), join(dir, ".oxlintrc.json"));
  const result = spawnSync(process.execPath, [oxlint, "--format", "json", "."], {
    cwd: dir,
    encoding: "utf8",
  });
  const parsed = JSON.parse(result.stdout) as { diagnostics: { code: string }[] };
  return {
    passes: result.status === 0,
    rules: parsed.diagnostics.map((diagnostic) => diagnostic.code),
    output: result.stdout,
  };
}

function expectLintError(path: string, source: string): void {
  const result = lint(path, source);
  expect(result.rules, result.output).toContain("eslint(no-restricted-imports)");
  expect(result.passes).toBe(false);
}

function expectLintPass(path: string, source: string): void {
  const result = lint(path, source);
  expect(result.rules, result.output).toEqual([]);
  expect(result.passes).toBe(true);
}

describe("import-name rules enforced by oxlint", () => {
  it("fails a gateway file importing Registry from core's index", () => {
    expectLintError("src/gateway/x.ts", `import { Registry } from "../core/index.js";\n`);
  });

  it("passes a gateway file importing a name it is allowed from core's index", () => {
    expectLintPass("src/gateway/x.ts", `import { LeaseRecord } from "../core/index.js";\n`);
  });

  it("fails a gateway file importing createLeasing from leasing's index, and passes LeaseRequestBook", () => {
    expectLintError("src/gateway/x.ts", `import { createLeasing } from "../leasing/index.js";\n`);
    expectLintPass("src/gateway/x.ts", `import { LeaseRequestBook } from "../leasing/index.js";\n`);
  });

  it("fails a gateway file importing a leasing name from core's index, and a leasing name outside its allow-list", () => {
    expectLintError("src/gateway/x.ts", `import { WaitQueue } from "../core/index.js";\n`);
    expectLintError(
      "src/gateway/x.ts",
      `import { LeaseHealthMonitor } from "../leasing/index.js";\n`,
    );
    expectLintPass("src/gateway/x.ts", `import { WaitQueue } from "../leasing/index.js";\n`);
  });

  it("fails a gateway file importing a name outside its allow-list from driver-api's index or any of its three io families, and passes DeviceRequest", () => {
    expectLintPass("src/gateway/x.ts", `import { DeviceRequest } from "../driver-api/index.js";\n`);
    expectLintError("src/gateway/x.ts", `import { Driver } from "../driver-api/index.js";\n`);
    expectLintError(
      "src/gateway/x.ts",
      `import { encodeScreenFrame } from "../driver-api/io/screen/index.js";\n`,
    );
    expectLintError(
      "src/gateway/x.ts",
      `import { encodeInputMessage } from "../driver-api/io/input/index.js";\n`,
    );
    expectLintError(
      "src/gateway/x.ts",
      `import { DeviceTcpError } from "../driver-api/io/tcp/index.js";\n`,
    );
  });

  it("passes a gateway test file importing a name outside the allow-list", () => {
    expectLintPass("src/gateway/x.test.ts", `import { Registry } from "../core/index.js";\n`);
  });
});

interface Violation {
  readonly from: string;
  readonly to: string;
  readonly rule: { readonly name: string };
}

function cruise(dir: string, args: readonly string[]): Violation[] {
  const result = spawnSync(process.execPath, [depcruise, ...args, "--output-type", "json"], {
    cwd: dir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(result.stdout) as { summary: { violations: Violation[] } };
  return parsed.summary.violations;
}

function componentsOf(dir: string): string[] {
  const entries = readdirSync(join(repoRoot, dir), { withFileTypes: true });
  const here = entries.some((entry) => entry.isFile() && entry.name === "index.ts") ? [dir] : [];
  return here.concat(
    entries
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => componentsOf(`${dir}/${entry.name}`)),
  );
}

type Verdict = "fails" | "passes";
type Expectation = readonly [Verdict, path: string, specifier: string, unbuilt?: "unbuilt"];

// why: one dependency-cruiser run serves every case, so a fixture named x.ts gets its case's number to keep cases apart; main.ts and testing.ts collect every case's imports.
const pathCases: readonly (readonly [string, readonly Expectation[]])[] = [
  [
    "fails reach-ins into cleanup, routing, warm-pool and contract helpers, and passes their indexes",
    [
      ["fails", "src/core/x.ts", "./cleanup/types.js"],
      ["passes", "src/core/x.ts", "./cleanup/index.js"],
      ["fails", "src/gateway/x.ts", "./routing/request-match.js"],
      ["passes", "src/gateway/x.ts", "./routing/index.js"],
      ["fails", "src/core/x.ts", "./warm-pool/policy.js"],
      ["passes", "src/core/x.ts", "./warm-pool/index.js"],
      ["fails", "src/core/x.ts", "../contract/grammar/os-range.js"],
      ["fails", "src/cli/x.ts", "../contract/grammar/duration.js"],
      ["passes", "src/core/x.ts", "../contract/index.js"],
      ["passes", "src/cli/x.ts", "../contract/index.js"],
    ],
  ],
  [
    "fails a daemon file importing a private core file, and passes core's index",
    [
      ["fails", "src/daemon/x.ts", "../core/lease-ports.js"],
      ["passes", "src/daemon/x.ts", "../core/index.js"],
    ],
  ],
  [
    "fails a file two levels deep importing a file inside core's component directory",
    [["fails", "src/http/deep/x.ts", "../../core/capacity/limits.js"]],
  ],
  [
    "fails a driver importing core's private registry file",
    [["fails", "src/drivers/ios/x.ts", "../../core/registry.js"]],
  ],
  [
    "fails a file importing a compiled private core file, and passes core's compiled index",
    [
      ["fails", "e2e/fake-driver/x.ts", "../../dist/core/doctor.js"],
      ["passes", "e2e/fake-driver/x.ts", "../../dist/core/index.js"],
    ],
  ],
  [
    "fails a file importing a compiled private core file while dist/ is not built, and passes a compiled family index under src/ports and a compiled child index under core",
    [
      ["fails", "e2e/fake-driver/x.ts", "../../dist/core/registry.js", "unbuilt"],
      ["passes", "e2e/fake-driver/x.ts", "../../dist/ports/supervision/index.js", "unbuilt"],
      ["passes", "e2e/fake-driver/x.ts", "../../dist/core/capacity/index.js", "unbuilt"],
      ["fails", "e2e/fake-driver/x.ts", "../../dist/core/capacity/limits.js", "unbuilt"],
      [
        "fails",
        "e2e/fake-driver/x.ts",
        "../../dist/ports/supervision/process-supervisor.js",
        "unbuilt",
      ],
    ],
  ],
  [
    "fails a cli or core file importing a private gateway file",
    [
      ["fails", "src/cli/x.ts", "../gateway/queue.js"],
      ["fails", "src/core/x.ts", "../gateway/queue.js"],
    ],
  ],
  [
    "passes the process family's testing entry in a test file and fails it in a daemon file",
    [
      ["passes", "src/daemon/x.test.ts", "../ports/process/testing.js"],
      ["passes", "src/drivers/ios/test-slim.ts", "../../ports/process/testing.js"],
      ["fails", "src/daemon/x.ts", "../ports/process/testing.js"],
    ],
  ],
  [
    "guards a component that no config names, from the moment it has an index",
    [
      ["fails", "src/cli/x.ts", "../bus/event-file.js"],
      ["passes", "src/cli/x.ts", "../bus/index.js"],
    ],
  ],
  [
    "passes a module's testing file in a daemon test file, and fails the same import in a daemon file",
    [
      ["fails", "src/daemon/x.ts", "../core/testing.js"],
      ["passes", "src/daemon/x.test.ts", "../core/testing.js"],
      ["passes", "src/http/test-fakes.ts", "../core/testing.js"],
      ["passes", "src/daemon/x.test.ts", "../leasing/testing.js"],
      ["fails", "src/daemon/x.ts", "../leasing/testing.js"],
      ["passes", "src/daemon/x.test.ts", "../agent-device/testing.js"],
      ["passes", "src/agent-device/host/x.test.ts", "../testing.js"],
      ["fails", "src/daemon/x.ts", "../agent-device/testing.js"],
    ],
  ],
  [
    "passes a test file or a ports adapter importing node:fs, and fails the same import anywhere else in src/",
    [
      ["passes", "src/core/x.test.ts", "node:fs/promises"],
      ["fails", "src/core/x.ts", "node:fs/promises"],
      ["passes", "src/agent-device/host/x.test.ts", "node:fs"],
      ["fails", "src/gateway/x.ts", "node:fs"],
      ["fails", "src/cli/x.ts", "node:child_process"],
      ["passes", "src/ports/x.ts", "node:fs"],
    ],
  ],
  [
    "fails a core or leasing file importing fs, child_process or a driver",
    [
      ["fails", "src/core/x.ts", "fs"],
      ["fails", "src/core/x.ts", "node:child_process"],
      ["fails", "src/core/x.ts", "child_process"],
      ["fails", "src/core/x.ts", "../drivers/ios/index.js"],
      ["fails", "src/leasing/x.ts", "node:fs"],
      ["fails", "src/leasing/x.ts", "child_process"],
      ["fails", "src/leasing/x.ts", "../drivers/ios/index.js"],
    ],
  ],
  [
    "fails a core file importing inside capacity, and passes capacity's index",
    [
      ["fails", "src/core/x.ts", "./capacity/limits.js"],
      ["passes", "src/core/x.ts", "./capacity/index.js"],
    ],
  ],
  [
    "fails a file importing a private driver file, and passes the driver's index",
    [
      ["fails", "src/http/x.ts", "../drivers/ios/prerequisites.js"],
      ["fails", "src/http/x.ts", "../drivers/android/prerequisites.js"],
      ["fails", "src/daemon/main.ts", "../drivers/ios/prerequisites.js"],
      ["fails", "src/daemon/x.ts", "../drivers/android/prerequisites.js"],
      ["passes", "src/daemon/main.ts", "../drivers/ios/index.js"],
    ],
  ],
  [
    "fails a test file importing a private file, and passes the component's testing file",
    [
      ["fails", "src/http/x.test.ts", "../core/lease-ports.js"],
      ["fails", "src/http/x.test.ts", "../gateway/queue.js"],
      ["fails", "src/http/x.test.ts", "../drivers/ios/prerequisites.js"],
      ["fails", "src/http/x.test.ts", "../drivers/android/prerequisites.js"],
      ["fails", "src/core/x.test.ts", "./capacity/limits.js"],
      ["passes", "src/core/x.test.ts", "./capacity/testing.js"],
    ],
  ],
  [
    "passes a file inside capacity or a driver importing its sibling",
    [
      ["passes", "src/core/capacity/x.ts", "./limits.js"],
      ["passes", "src/drivers/ios/x.ts", "./simctl.js"],
      ["passes", "src/drivers/android/sub/x.ts", "../adb.js"],
    ],
  ],
  [
    "fails a gateway file importing from drivers, http, cli or mcp",
    [
      ["fails", "src/gateway/x.ts", "../drivers/ios/index.js"],
      ["fails", "src/gateway/x.ts", "../http/index.js"],
      ["fails", "src/gateway/x.ts", "../cli/index.js"],
      ["fails", "src/gateway/x.ts", "../mcp/index.js"],
    ],
  ],
  [
    "fails a gateway file importing anything from the daemon, and passes the dispatch kernel",
    [
      ["fails", "src/gateway/x.ts", "../daemon/server.js"],
      ["fails", "src/gateway/x.ts", "../daemon/dispatch.js"],
      ["passes", "src/gateway/x.ts", "../dispatch/index.js"],
    ],
  ],
  [
    "fails a nested gateway file importing a private core file",
    [["fails", "src/gateway/routing/x.ts", "../../core/registry.js"]],
  ],
  [
    "fails a daemon file importing the gateway, and passes the same import in main.ts",
    [
      ["fails", "src/daemon/x.ts", "../gateway/index.js"],
      ["passes", "src/daemon/main.ts", "../gateway/index.js"],
    ],
  ],
  [
    "fails a contract file importing anything outside the contract",
    [
      ["fails", "src/contract/x.ts", "../core/index.js"],
      ["fails", "src/contract/x.ts", "../bus/index.js"],
      ["fails", "src/contract/x.ts", "./sub/../../core/index.js"],
      ["fails", "src/contract/sub/x.ts", "./../../bus/index.js"],
      ["fails", "src/contract/x.ts", "/abs/core/index.js", "unbuilt"],
    ],
  ],
  [
    "passes a contract file importing a package and its own siblings",
    [
      ["passes", "src/contract/x.ts", "zod", "unbuilt"],
      ["passes", "src/contract/x.ts", "./y.js"],
    ],
  ],
  [
    "fails a shared family file importing a component, a package or a Node module, and passes its own siblings",
    [
      ["fails", "src/shared/validation/x.ts", "../../core/index.js"],
      ["fails", "src/shared/stable-error/x.ts", "zod", "unbuilt"],
      ["fails", "src/shared/error-message/x.ts", "node:path"],
      ["passes", "src/shared/failure-message/x.ts", "./y.js"],
    ],
  ],
  [
    "passes the CLI router, the updater and modules importing a shared family's index, and fails the router importing ports",
    [
      ["passes", "src/cli/errors.ts", "../shared/error-message/index.js"],
      ["passes", "src/cli/errors.ts", "../agent-identity/index.js"],
      ["fails", "src/cli/errors.ts", "../ports/clock/index.js"],
      ["passes", "src/updater/x.ts", "../shared/validation/index.js"],
      ["passes", "src/modules/x.ts", "../shared/stable-error/index.js"],
    ],
  ],
  [
    "fails a file inside drivers importing past the ios or android index from outside it, and passes the index",
    [
      ["fails", "src/drivers/installer-process.ts", "./ios/prerequisites.js"],
      ["fails", "src/drivers/android/x.ts", "../ios/simctl.js"],
      ["fails", "src/drivers/x.ts", "./android/prerequisites.js"],
      ["fails", "src/drivers/ios/x.ts", "../android/adb.js"],
      ["passes", "src/drivers/x.ts", "./ios/index.js"],
      ["passes", "src/drivers/android/x.ts", "../ios/index.js"],
    ],
  ],
  [
    "passes a file outside core importing a child component's index or testing file, and fails the same file importing past them",
    [
      ["passes", "src/http/x.test.ts", "../core/capacity/testing.js"],
      ["passes", "src/http/x.test.ts", "../core/capacity/index.js"],
      ["passes", "src/http/test-fakes.ts", "../core/capacity/testing.js"],
      ["fails", "src/http/x.test.ts", "../core/capacity/limits.js"],
      ["passes", "src/cli/x.ts", "../contract/operations/index.js"],
      ["fails", "src/cli/x.ts", "../contract/operations/operations.js"],
      ["fails", "src/cli/x.ts", "../contract/catalog/catalog-match.js"],
    ],
  ],
  [
    "fails a testing.ts file breaking its module's direction rule",
    [
      ["fails", "src/core/testing.ts", "node:fs"],
      ["fails", "src/core/testing.ts", "../drivers/ios/index.js"],
      ["fails", "src/core/capacity/testing.ts", "node:fs"],
    ],
  ],
  [
    "fails a production file importing a testing.js or test-*.js file",
    [
      ["fails", "src/core/x.ts", "./testing.js"],
      ["fails", "src/core/x.ts", "./test-wiring.js"],
      ["fails", "src/core/x.ts", "./capacity/testing.js"],
      ["fails", "src/core/capacity/x.ts", "./testing.js"],
      ["fails", "src/gateway/x.ts", "./testing.js"],
      ["fails", "src/daemon/x.ts", "./test-helpers.js"],
      ["fails", "src/daemon/main.ts", "./testing.js"],
      ["fails", "src/http/x.ts", "./test-fakes.js"],
      ["fails", "src/contract/x.ts", "./testing.js"],
    ],
  ],
  [
    "passes a test file importing its own module's testing.js or test-*.js file",
    [
      ["passes", "src/core/x.test.ts", "./testing.js"],
      ["passes", "src/http/x.test.ts", "./test-fakes.js"],
    ],
  ],
  [
    "fails a core file importing leasing's index, and passes leasing's testing file in a core test",
    [
      ["fails", "src/core/x.ts", "../leasing/index.js"],
      ["passes", "src/core/x.test.ts", "../leasing/testing.js"],
    ],
  ],
  [
    "fails a core test importing a private leasing file",
    [["fails", "src/core/x.test.ts", "../leasing/wait-queue.js"]],
  ],
  [
    "fails a daemon file importing a private leasing file, and passes leasing's index",
    [
      ["fails", "src/daemon/x.ts", "../leasing/wait-queue.js"],
      ["passes", "src/daemon/x.ts", "../leasing/index.js"],
    ],
  ],
  [
    "fails a leasing file importing a private core file, and passes core's index; a leasing test may import core's testing file",
    [
      ["fails", "src/leasing/x.ts", "../core/registry.js"],
      ["fails", "src/leasing/x.ts", "../core/testing.js"],
      ["passes", "src/leasing/x.ts", "../core/index.js"],
      ["passes", "src/leasing/x.test.ts", "../core/testing.js"],
      ["fails", "src/leasing/x.test.ts", "../core/registry.js"],
    ],
  ],
  [
    "fails leasing's testing file breaking leasing's direction rule, and core's testing file importing leasing",
    [
      ["fails", "src/leasing/testing.ts", "node:fs"],
      ["fails", "src/core/testing.ts", "../leasing/testing.js"],
    ],
  ],
  [
    "passes the composition root importing leasing's index",
    [
      ["passes", "src/daemon/main.ts", "../leasing/index.js"],
      ["fails", "src/daemon/main.ts", "../leasing/wait-queue.js"],
    ],
  ],
  [
    "fails a file under core, leasing, drivers/ios or drivers/android importing agent-device's index",
    [
      ["fails", "src/core/x.ts", "../agent-device/index.js"],
      ["fails", "src/leasing/x.ts", "../agent-device/index.js"],
      ["fails", "src/drivers/ios/x.ts", "../../agent-device/index.js"],
      ["fails", "src/drivers/android/x.ts", "../../agent-device/index.js"],
    ],
  ],
  [
    "fails a daemon file importing agent-device's supervisor file, and passes its index",
    [
      ["fails", "src/daemon/x.ts", "../agent-device/host/agent-device-supervisor.js"],
      ["passes", "src/daemon/x.ts", "../agent-device/index.js"],
    ],
  ],
  ...[
    "src/agent-device/host/x.ts",
    "src/agent-device/shared/x.ts",
    "src/agent-device/index.ts",
  ].map(
    (path) =>
      [
        `fails ${path} importing fs, node:fs, node:fs/promises, child_process or node:child_process`,
        ["fs", "node:fs", "node:fs/promises", "child_process", "node:child_process"].map(
          (module) => ["fails", path, module] as const,
        ),
      ] as const,
  ),
  [
    "fails a host-load file importing node:fs/promises, child_process or core",
    [
      ["fails", "src/host-load/x.ts", "node:fs/promises"],
      ["fails", "src/host-load/x.ts", "fs"],
      ["fails", "src/host-load/x.ts", "child_process"],
      ["fails", "src/host-load/x.ts", "node:child_process"],
      ["fails", "src/host-load/x.ts", "../core/index.js"],
      ["fails", "src/host-load/x.ts", "../leasing/index.js"],
      ["fails", "src/host-load/x.ts", "../gateway/index.js"],
      ["fails", "src/host-load/x.ts", "../contract/index.js"],
      ["passes", "src/host-load/x.ts", "../ports/clock/index.js"],
    ],
  ],
  [
    "fails a core, leasing, driver, gateway or contract file importing host-load",
    [
      ["fails", "src/core/x.ts", "../host-load/index.js"],
      ["fails", "src/leasing/x.ts", "../host-load/index.js"],
      ["fails", "src/drivers/ios/x.ts", "../../host-load/index.js"],
      ["fails", "src/drivers/android/x.ts", "../../host-load/index.js"],
      ["fails", "src/gateway/x.ts", "../host-load/index.js"],
      ["fails", "src/contract/x.ts", "../host-load/index.js"],
    ],
  ],
  [
    "passes the composition root importing host-load's index, and fails its private file",
    [
      ["passes", "src/daemon/main.ts", "../host-load/index.js"],
      ["fails", "src/daemon/main.ts", "../host-load/sampler.js"],
    ],
  ],
  [
    "fails a modules file importing anything outside ports, contract, core and driver-api, and passes those four",
    [
      ["fails", "src/modules/x.ts", "../leasing/index.js"],
      ["fails", "src/modules/x.ts", "../gateway/index.js"],
      ["fails", "src/modules/x.ts", "../agent-device/index.js"],
      ["fails", "src/modules/x.ts", "../bus/index.js"],
      ["passes", "src/modules/x.ts", "../ports/clock/index.js"],
      ["passes", "src/modules/x.ts", "../contract/index.js"],
      ["passes", "src/modules/x.ts", "../core/index.js"],
      ["passes", "src/modules/x.ts", "../driver-api/index.js"],
    ],
  ],
  [
    "fails a driver-api file importing core, leasing or a driver, and passes ports",
    [
      ["passes", "src/driver-api/x.ts", "../ports/clock/index.js"],
      ["fails", "src/driver-api/x.ts", "../core/index.js"],
      ["fails", "src/driver-api/x.ts", "../leasing/index.js"],
      ["fails", "src/driver-api/x.ts", "../drivers/ios/index.js"],
    ],
  ],
  [
    "fails a core, leasing, driver, gateway or contract file importing modules or module-registry",
    [
      ["fails", "src/core/x.ts", "../modules/index.js"],
      ["fails", "src/core/x.ts", "../module-registry/index.js"],
      ["fails", "src/leasing/x.ts", "../modules/index.js"],
      ["fails", "src/leasing/x.ts", "../module-registry/index.js"],
      ["fails", "src/drivers/ios/x.ts", "../../modules/index.js"],
      ["fails", "src/drivers/android/x.ts", "../../module-registry/index.js"],
      ["fails", "src/gateway/x.ts", "../modules/index.js"],
      ["fails", "src/gateway/x.ts", "../module-registry/index.js"],
      ["fails", "src/contract/x.ts", "../modules/index.js"],
      ["fails", "src/contract/x.ts", "../module-registry/index.js"],
    ],
  ],
  [
    "passes the composition root importing modules' and module-registry's index",
    [
      ["passes", "src/daemon/main.ts", "../modules/index.js"],
      ["passes", "src/daemon/main.ts", "../module-registry/index.js"],
      ["fails", "src/daemon/main.ts", "../modules/host.js"],
    ],
  ],
  [
    "fails a ports file importing another family's file past its index",
    [["fails", "src/ports/tcp/x.ts", "../process/node-process-runner.js"]],
  ],
];

function fixturePath(path: string, caseIndex: number): string {
  return path.replace(/\/x(\.test)?\.ts$/, `/x${caseIndex}$1.ts`);
}

function targetOf(from: string, specifier: string, unbuilt: boolean): string {
  if (unbuilt || !specifier.startsWith(".")) return specifier.replace(/^node:/, "");
  const joined = posix.normalize(posix.join(posix.dirname(from), specifier));
  return joined.startsWith("dist/") ? joined : joined.replace(/\.js$/, ".ts");
}

function touch(dir: string, path: string): void {
  if (existsSync(join(dir, path))) return;
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), "export {};\n");
}

describe("import-path rules enforced by dependency-cruiser", () => {
  let violations: Violation[] = [];

  beforeAll(() => {
    const dir = join(scratch, "depcruise");
    const imports = new Map<string, string[]>();
    for (const component of componentsOf("src")) touch(dir, `${component}/index.ts`);
    pathCases.forEach(([, expectations], caseIndex) => {
      for (const [, path, specifier, unbuilt] of expectations) {
        const from = fixturePath(path, caseIndex);
        imports.set(from, [...(imports.get(from) ?? []), `import "${specifier}";\n`]);
        if (unbuilt === undefined && specifier.startsWith(".")) {
          touch(dir, targetOf(from, specifier, false));
        }
      }
    });
    for (const [from, lines] of imports) {
      mkdirSync(dirname(join(dir, from)), { recursive: true });
      writeFileSync(join(dir, from), `${lines.join("")}export {};\n`);
    }
    copyFileSync(join(repoRoot, ".dependency-cruiser.mjs"), join(dir, ".dependency-cruiser.mjs"));
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    violations = cruise(dir, ["src", "e2e", "dist"]);
  });

  it.each(
    pathCases.map(([title, expectations], caseIndex) => ({ title, expectations, caseIndex })),
  )("$title", ({ expectations, caseIndex }) => {
    for (const [verdict, path, specifier, unbuilt] of expectations) {
      const from = fixturePath(path, caseIndex);
      const to = targetOf(from, specifier, unbuilt !== undefined);
      const found = violations.filter((v) => v.from === from && v.to === to);
      if (verdict === "fails") expect(found, `${from} -> ${specifier}`).not.toEqual([]);
      else expect(found, `${from} -> ${specifier}`).toEqual([]);
    }
  });
});

describe("a module's definition.ts, read by the registry without loading the module", () => {
  const world: Record<string, string> = {
    "src/heavy/definition.ts": 'import { heavy } from "./impl.js";\nexport const d = heavy;\n',
    "src/heavy/impl.ts": "export const heavy = 1;\n",
    "src/heavy/index.ts": "export {};\n",
    "src/drivers/heavy/definition.ts":
      'import { heavy } from "./impl.js";\nexport const d = heavy;\n',
    "src/drivers/heavy/impl.ts": "export const heavy = 1;\n",
    "src/drivers/heavy/index.ts": "export {};\n",
    "src/light/definition.ts": 'import type { Light } from "./impl.js";\nexport type D = Light;\n',
    "src/lazy/definition.ts": 'export const load = () => import("./impl.js");\n',
    "src/lazy/impl.ts": "export const lazy = 1;\n",
    "src/lazy/index.ts": "export {};\n",
    "src/light/impl.ts": "export type Light = number;\n",
    "src/light/index.ts": "export {};\n",
    "src/module-registry/index.ts":
      'import "../heavy/definition.js";\nimport "../light/definition.js";\nexport {};\n',
    "src/module-registry/other.ts": 'import "../light/impl.js";\nexport {};\n',
  };

  function worldViolations(): Violation[] {
    const dir = join(scratch, `definitions-${counter++}`);
    for (const [path, source] of Object.entries(world)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), source);
    }
    copyFileSync(join(repoRoot, ".dependency-cruiser.mjs"), join(dir, ".dependency-cruiser.mjs"));
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    return cruise(dir, ["src"]);
  }

  it("dependency-cruiser fails a module's or a driver's definition.ts that imports a value from its own module, statically or by dynamic import, and passes a type-only one", () => {
    const found = worldViolations();

    expect(
      found.filter((v) => v.from === "src/heavy/definition.ts").map((v) => v.rule.name),
    ).toEqual(["definition-is-light"]);
    expect(
      found.filter((v) => v.from === "src/drivers/heavy/definition.ts").map((v) => v.rule.name),
    ).toEqual(["definition-is-light"]);
    expect(
      found.filter((v) => v.from === "src/lazy/definition.ts").map((v) => v.rule.name),
    ).toEqual(["definition-is-light"]);
    expect(found.filter((v) => v.from === "src/light/definition.ts")).toEqual([]);
  });

  it("dependency-cruiser lets the registry import a module's definition.ts, and no other file past its index", () => {
    const found = worldViolations();

    expect(found.filter((v) => v.from === "src/module-registry/index.ts")).toEqual([]);
    expect(found.filter((v) => v.from === "src/module-registry/other.ts")).not.toEqual([]);
  });
});

// why: B10 (ADR 0131 I7): each boundary of a backend's folder is a rule that names the file, proved on a planted tree.
describe("a backend's folder under a platform driver", () => {
  const world: Record<string, string> = {
    "src/drivers/p/index.ts": "export {};\n",
    "src/drivers/p/modules.ts":
      'import "./backends/a/index.js";\nimport "./backends/a/definition.js";\nexport {};\n',
    "src/drivers/p/inside.ts": 'import "./backends/a/impl.js";\nexport {};\n',
    "src/drivers/p/backends/a/index.ts": 'import "./impl.js";\nexport {};\n',
    "src/drivers/p/backends/a/impl.ts": 'import "./helper.js";\nexport {};\n',
    "src/drivers/p/backends/a/helper.ts": "export {};\n",
    "src/drivers/p/backends/a/impl.test.ts": 'import "./helper.js";\nexport {};\n',
    "src/drivers/p/backends/a/definition.ts":
      'import { heavy } from "./impl.js";\nexport const d = heavy;\n',
    "src/drivers/p/backends/b/index.ts": "export {};\n",
    "src/drivers/p/backends/b/definition.ts":
      'import type { Light } from "./light.js";\nexport type D = Light;\n',
    "src/drivers/p/backends/b/light.ts": "export type Light = number;\n",
    "src/drivers/p/backends/b/borrows.ts": 'import "../a/index.js";\nexport {};\n',
    "src/drivers/p/backends/b/borrows-inside.ts": 'import "../a/helper.js";\nexport {};\n',
    "src/drivers/p/heavy/index.ts": "export {};\n",
    "src/drivers/p/heavy/impl.ts": "export const heavy = 1;\n",
    "src/drivers/p/heavy/definition.ts":
      'import { heavy } from "./impl.js";\nexport const d = heavy;\n',
  };

  function violations(): Violation[] {
    const dir = join(scratch, `backends-${counter++}`);
    for (const [path, source] of Object.entries(world)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), source);
    }
    copyFileSync(join(repoRoot, ".dependency-cruiser.mjs"), join(dir, ".dependency-cruiser.mjs"));
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    return cruise(dir, ["src"]);
  }

  const rulesOf = (found: Violation[], from: string, to?: string) =>
    found
      .filter((v) => v.from === from && (to === undefined || v.to === to))
      .map((v) => v.rule.name);

  it("fails a file of one backend that imports another backend, by its index too", () => {
    const found = violations();

    expect(rulesOf(found, "src/drivers/p/backends/b/borrows.ts")).toContain(
      "backends-not-each-other",
    );
    expect(rulesOf(found, "src/drivers/p/backends/b/borrows-inside.ts")).toContain(
      "backends-not-each-other",
    );
  });

  it("fails code outside a backend's folder that imports a file past its index or definition, and lets its own files and tests do so", () => {
    const found = violations();

    expect(rulesOf(found, "src/drivers/p/inside.ts")).toContain("backend-by-its-index");
    expect(rulesOf(found, "src/drivers/p/modules.ts")).not.toContain("backend-by-its-index");
    expect(rulesOf(found, "src/drivers/p/backends/a/index.ts")).toEqual([]);
    expect(rulesOf(found, "src/drivers/p/backends/a/impl.test.ts")).toEqual([]);
  });

  it("fails a backend's definition.ts that imports a value of its own folder, and passes a type-only one, as for a driver's own folder", () => {
    const found = violations();

    expect(rulesOf(found, "src/drivers/p/backends/a/definition.ts")).toEqual([
      "definition-is-light",
    ]);
    expect(rulesOf(found, "src/drivers/p/heavy/definition.ts")).toEqual(["definition-is-light"]);
    expect(rulesOf(found, "src/drivers/p/backends/b/definition.ts")).toEqual([]);
  });
});

describe("main.ts imports nothing from any module", () => {
  function mainViolations(source: string): string[] {
    const dir = join(scratch, `main-lazy-${counter++}`);
    const world: Record<string, string> = {
      "src/agent-device/index.ts": "export const value = 1;\nexport type Shape = number;\n",
      "src/daemon/main.ts": source,
    };
    for (const [path, contents] of Object.entries(world)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), contents);
    }
    copyFileSync(join(repoRoot, ".dependency-cruiser.mjs"), join(dir, ".dependency-cruiser.mjs"));
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    return cruise(dir, ["src"])
      .filter((v) => v.from === "src/daemon/main.ts")
      .map((v) => v.rule.name);
  }

  it.each([
    {
      kind: "a value import",
      source: 'import { value } from "../agent-device/index.js";\nexport { value };\n',
    },
    {
      kind: "a dynamic import",
      source: 'export const load = () => import("../agent-device/index.js");\n',
    },
    { kind: "a re-export", source: 'export { value } from "../agent-device/index.js";\n' },
    { kind: "a bare import", source: 'import "../agent-device/index.js";\nexport {};\n' },
    {
      kind: "a type-only import",
      source: 'import type { Shape } from "../agent-device/index.js";\nexport type S = Shape;\n',
    },
    {
      kind: "a type import",
      source: 'export type S = import("../agent-device/index.js").Shape;\n',
    },
  ])("dependency-cruiser fails $kind of src/agent-device from main.ts", ({ source }) => {
    expect(mainViolations(source)).toContain("main-loads-modules-lazily");
  });
});

describe("the composition root's parts import nothing from any module", () => {
  function partViolations(file: string): string[] {
    const dir = join(scratch, `main-part-lazy-${counter++}`);
    const world: Record<string, string> = {
      "src/agent-device/index.ts": "export const value = 1;\n",
      [file]: 'import { value } from "../agent-device/index.js";\nexport { value };\n',
    };
    for (const [path, contents] of Object.entries(world)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), contents);
    }
    copyFileSync(join(repoRoot, ".dependency-cruiser.mjs"), join(dir, ".dependency-cruiser.mjs"));
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    return cruise(dir, ["src"])
      .filter((v) => v.from === file)
      .map((v) => v.rule.name);
  }

  it.each([
    "src/daemon/worker-composition.ts",
    "src/daemon/driver-discovery.ts",
    "src/daemon/composition-support.ts",
    "src/daemon/entry-support.ts",
  ])("dependency-cruiser fails a value import of src/agent-device from %s", (file) => {
    expect(partViolations(file)).toContain("main-loads-modules-lazily");
  });
});

describe("src/auth imports little", () => {
  function authViolations(source: string): string[] {
    const dir = join(scratch, `auth-little-${counter++}`);
    const world: Record<string, string> = {
      "src/core/index.ts": "export const value = 1;\n",
      "src/ports/clock/index.ts": "export const port = 1;\n",
      "src/auth/index.ts": source,
    };
    for (const [path, contents] of Object.entries(world)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), contents);
    }
    copyFileSync(join(repoRoot, ".dependency-cruiser.mjs"), join(dir, ".dependency-cruiser.mjs"));
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    return cruise(dir, ["src"])
      .filter((v) => v.from === "src/auth/index.ts")
      .map((v) => v.rule.name);
  }

  it("dependency-cruiser fails a file in src/auth importing src/core/index.ts and passes one importing src/ports/clock/index.ts", () => {
    expect(
      authViolations('import { port } from "../ports/clock/index.js";\nexport { port };\n'),
    ).toEqual([]);
    expect(
      authViolations('import { value } from "../core/index.js";\nexport { value };\n'),
    ).toContain("auth-imports-little");
  });
});

describe("packages/ and the root code stay apart", () => {
  function packageViolations(world: Readonly<Record<string, string>>): string[] {
    const dir = join(scratch, `packages-apart-${counter++}`);
    // why: depcruise fails on a folder that is not there, so each one the lint names gets a file.
    const empty = Object.fromEntries(
      ["src/x.ts", "ui/src/none.ts", "e2e/none.ts", "packages/none.ts"].map((path) => [
        path,
        "export {};\n",
      ]),
    );
    for (const [path, contents] of Object.entries({ ...empty, ...world })) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), contents);
    }
    copyFileSync(join(repoRoot, ".dependency-cruiser.mjs"), join(dir, ".dependency-cruiser.mjs"));
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    return cruise(dir, ["src", "ui", "e2e", "packages"])
      .filter((v) => v.rule.name.startsWith("packages-"))
      .map((v) => `${v.rule.name} ${v.from} -> ${v.to}`)
      .sort();
  }

  const lib = { "packages/e2e/src/lib.ts": "export const lib = 1;\n" };
  const root = { "src/core/index.ts": "export const core = 1;\n" };

  it("dependency-cruiser fails an import from src/ into packages/e2e and one back, and passes a package importing itself and an e2e test importing a package", () => {
    expect(
      packageViolations({
        ...lib,
        ...root,
        "packages/e2e/src/index.ts": 'import "./lib.js";\nexport {};\n',
        "e2e/provider.test.ts": 'import "../packages/e2e/src/lib.js";\nexport {};\n',
      }),
    ).toEqual([]);
    expect(
      packageViolations({
        ...lib,
        "src/daemon.ts": 'import "../packages/e2e/src/lib.js";\nexport {};\n',
        "ui/src/page.ts": 'import "../../packages/e2e/src/lib.js";\nexport {};\n',
        "e2e/helpers.ts": 'import "../packages/e2e/src/lib.js";\nexport {};\n',
      }),
    ).toEqual([
      "packages-not-in-root-code e2e/helpers.ts -> packages/e2e/src/lib.ts",
      "packages-not-in-root-code src/daemon.ts -> packages/e2e/src/lib.ts",
      "packages-not-in-root-code ui/src/page.ts -> packages/e2e/src/lib.ts",
    ]);
    expect(
      packageViolations({
        ...root,
        "packages/e2e/src/index.ts":
          'import "../../../src/core/index.js";\nimport "../../../ui/src/none.js";\nimport "../../../e2e/none.js";\nexport {};\n',
      }),
    ).toEqual([
      "packages-not-from-root-code packages/e2e/src/index.ts -> e2e/none.ts",
      "packages-not-from-root-code packages/e2e/src/index.ts -> src/core/index.ts",
      "packages-not-from-root-code packages/e2e/src/index.ts -> ui/src/none.ts",
    ]);
  });
});

describe("the cycle check between components", () => {
  function cycleWorld(files: Record<string, string>): Violation[] {
    const dir = join(scratch, `cycles-${counter++}`);
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), source);
    }
    for (const config of [".dependency-cruiser.mjs", ".dependency-cruiser.cycles.mjs"]) {
      copyFileSync(join(repoRoot, config), join(dir, config));
    }
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    return cruise(dir, ["src", "--config", ".dependency-cruiser.cycles.mjs"]);
  }

  it("fails two components that import each other through files that form no file-level cycle", () => {
    const found = cycleWorld({
      "src/a/index.ts": 'import "../b/index.js";\nexport {};\n',
      "src/a/leaf.ts": "export {};\n",
      "src/b/index.ts": 'import "../a/leaf.js";\nexport {};\n',
    });
    expect(found.map((v) => v.rule.name)).toContain("no-cycle-between-components");
  });

  it("passes a cycle that runs only through test files and testing.ts", () => {
    const found = cycleWorld({
      "src/a/index.ts": "export {};\n",
      "src/a/x.test.ts": 'import "../b/testing.js";\nexport {};\n',
      "src/b/index.ts": "export {};\n",
      "src/b/testing.ts": 'import "../a/index.js";\nexport {};\n',
    });
    expect(found).toEqual([]);
  });
});

describe("the console's layers", () => {
  function layerViolations(world: Readonly<Record<string, string>>): string[] {
    const dir = join(scratch, `ui-layers-${counter++}`);
    for (const [path, contents] of Object.entries(world)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), contents);
    }
    copyFileSync(join(repoRoot, ".dependency-cruiser.mjs"), join(dir, ".dependency-cruiser.mjs"));
    copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"));
    return cruise(dir, ["ui"])
      .filter((v) => v.rule.name.startsWith("ui-"))
      .map((v) => `${v.rule.name} ${v.from} -> ${v.to}`)
      .sort();
  }

  const layers = {
    // why: the config looks for components under src/ when it loads, so the fixture needs one.
    "src/x.ts": "export {};\n",
    "ui/src/app/app.ts":
      'import "../screens/s.js";\nimport "../state/s.js";\nimport "../data/d.js";\nexport {};\n',
    "ui/src/data/d.ts": 'import "../model/m.js";\nexport const d = 1;\n',
    "ui/src/ds/b.ts": "export type Props = number;\nexport const b = 1;\n",
    "ui/src/model/m.ts": "export const m = 1;\n",
    "ui/src/screens/s.ts": 'import "../ds/b.js";\nimport "../state/s.js";\nexport {};\n',
    "ui/src/state/s.ts":
      'import type { Props } from "../ds/b.js";\nimport "../data/d.js";\nimport "../model/m.js";\nexport type P = Props;\n',
  };

  it("passes each layer importing only the layers below it, and the state layer taking design-system types", () => {
    expect(layerViolations(layers)).toEqual([]);
  });

  it("fails every import that crosses a layer the wrong way", () => {
    const found = layerViolations({
      ...layers,
      "ui/src/data/d.ts": 'import "../state/s.js";\nimport "react";\nexport const d = 1;\n',
      "ui/src/ds/b.ts":
        'import "../model/m.js";\nexport type Props = number;\nexport const b = 1;\n',
      "ui/src/model/m.ts": 'import "../data/d.js";\nimport "recharts";\nexport const m = 1;\n',
      "ui/src/screens/s.ts": 'import "../model/m.js";\nimport "../data/d.js";\nexport {};\n',
      "ui/src/state/s.ts":
        'import { b } from "../ds/b.js";\nimport "../screens/s.js";\nexport const s = b;\n',
    });

    expect(found).toEqual([
      "ui-data-is-below-the-ui ui/src/data/d.ts -> react",
      "ui-data-is-below-the-ui ui/src/data/d.ts -> ui/src/state/s.ts",
      "ui-ds-stands-alone ui/src/ds/b.ts -> ui/src/model/m.ts",
      "ui-model-is-pure ui/src/model/m.ts -> recharts",
      "ui-model-is-pure ui/src/model/m.ts -> ui/src/data/d.ts",
      "ui-screens-present-only ui/src/screens/s.ts -> ui/src/data/d.ts",
      "ui-screens-present-only ui/src/screens/s.ts -> ui/src/model/m.ts",
      "ui-state-ds-types-only ui/src/state/s.ts -> ui/src/ds/b.ts",
      "ui-state-feeds-screens ui/src/state/s.ts -> ui/src/screens/s.ts",
    ]);
  });

  it("fires ui-base-ui-in-ds-only for an import of Base UI from the screens, and not from the design system", () => {
    const found = layerViolations({
      ...layers,
      "ui/src/ds/b.ts":
        'import "@base-ui/react/dialog";\nexport type Props = number;\nexport const b = 1;\n',
      "ui/src/screens/s.ts": 'import "@base-ui/react/dialog";\nimport "../ds/b.js";\nexport {};\n',
    });

    expect(found.filter((line) => line.startsWith("ui-base-ui-in-ds-only"))).toEqual([
      "ui-base-ui-in-ds-only ui/src/screens/s.ts -> @base-ui/react/dialog",
    ]);
  });

  it("fires ui-base-ui-in-ds-only for an import of Base UI from a file directly under ui/src", () => {
    const found = layerViolations({
      ...layers,
      "ui/src/main.ts": 'import "@base-ui/react";\nexport {};\n',
    });

    expect(found.filter((line) => line.startsWith("ui-base-ui-in-ds-only"))).toEqual([
      "ui-base-ui-in-ds-only ui/src/main.ts -> @base-ui/react",
    ]);
  });

  it("lets a test reach across layers, as a test drives its subject through what it needs", () => {
    expect(
      layerViolations({
        ...layers,
        "ui/src/model/m.test.ts": 'import "../data/d.js";\nexport {};\n',
      }),
    ).toEqual([]);
  });
});

describe("the repo's known violations", () => {
  it("imports OS range and duration helpers through the contract index across the repo", () => {
    const found = cruise(repoRoot, ["src", "e2e", "ui"]);

    expect(
      found
        .filter(
          (v) =>
            v.rule.name === "past-index" && /^src\/contract\/(os-range|duration)\.ts$/.test(v.to),
        )
        .map((v) => `${v.from} -> ${v.to}`)
        .sort(),
    ).toEqual([]);
  }, 60_000);

  const read = (file: string): Violation[] =>
    JSON.parse(readFileSync(join(repoRoot, file), "utf8")) as Violation[];
  const key = (v: Violation): string => `${v.rule.name} ${v.from} -> ${v.to}`;

  it("lists every cycle between components the repo has, and no cycle it no longer has", () => {
    const found = cruise(repoRoot, ["src", "--config", ".dependency-cruiser.cycles.mjs"]);
    expect(found.map(key).sort()).toEqual(
      read(".dependency-cruiser-known-cycles.json").map(key).sort(),
    );
  }, 60_000);

  it("lists every file outside src/ports/ that imports fs or child_process, and no file that stopped", () => {
    const rule = (v: Violation) => v.rule.name === "no-fs-or-process";
    expect(cruise(repoRoot, ["src"]).filter(rule).map(key).sort()).toEqual(
      read(".dependency-cruiser-known-violations.json").filter(rule).map(key).sort(),
    );
  }, 60_000);

  it("never grows past what the repo had when dependency-cruiser was adopted", () => {
    expect(read(".dependency-cruiser-known-violations.json").length).toBeLessThanOrEqual(24);
    expect(read(".dependency-cruiser-known-cycles.json")).toEqual([]);
  });
});

// why: architecture rule 9's clock half, which no import rule can see: application code reads the
// time and sets timers through the Clock port. The list holds what the repo had when the check
// came in; a fix removes its entry, and nothing joins it.
const KNOWN_TIME_READS: Readonly<Record<string, number>> = { "src/core/usage/index.ts": 1 };
const TIME_READ = /\bDate\.now\(|\bnew Date\(\s*\)|\bset(?:Timeout|Interval)\(/g;

const timeReads = (text: string): number =>
  blankSource(text, { strings: true }).match(TIME_READ)?.length ?? 0;

describe("the time outside src/ports/", () => {
  it("is read, and timers set, only through the Clock port, apart from a known list that only shrinks", () => {
    expect(
      timeReads(
        "// Date.now()\nconst at = Date.now(); new Date(); setTimeout(f, 1); 'setInterval('",
      ),
    ).toBe(3);
    const sources = spawnSync("git", ["ls-files", "src/*.ts", "src/*.tsx"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter((name) => name !== "" && !name.startsWith("src/ports/") && !/test/.test(name));
    const found = Object.fromEntries(
      sources
        .map((name) => [name, timeReads(readFileSync(join(repoRoot, name), "utf8"))] as const)
        .filter(([, count]) => count > 0),
    );

    expect(sources).toEqual(expect.arrayContaining(["src/core/registry.ts", "src/daemon/main.ts"]));
    expect(found).toEqual(KNOWN_TIME_READS);
  });
});

describe("src/shared", () => {
  it("has no index above its six families, and each family has an index of its own", () => {
    const families = [
      "error-message",
      "failure-message",
      "loopback-host",
      "stable-error",
      "tag-only",
      "validation",
    ];
    const directories = readdirSync(join(repoRoot, "src", "shared"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    expect(existsSync(join(repoRoot, "src", "shared", "index.ts"))).toBe(false);
    expect(directories.sort()).toEqual(families);
    expect(
      families.filter((family) => !existsSync(join(repoRoot, "src", "shared", family, "index.ts"))),
    ).toEqual([]);
  });
});

// why: architecture rule 10 for the error-message unwrap, which no import rule can see: src/shared
// holds the one `errorMessage`, so no other source of src/ writes its own copy or its inline form.
const ERROR_MESSAGE_COPY =
  /\binstanceof\s+Error\s*\?\s*[\w$.]+\.message\s*:\s*String\s*\(|\bfunction\s+errorMessage\b/g;

const errorMessageCopies = (text: string): number =>
  blankSource(text, { strings: true }).match(ERROR_MESSAGE_COPY)?.length ?? 0;

describe("the error-message unwrap outside src/shared/", () => {
  it("is written nowhere but in src/shared/, as a copy of errorMessage or inline", () => {
    expect(
      errorMessageCopies(
        [
          "const one = e instanceof Error ? e.message : String(e);",
          "const dotted = r.error instanceof Error ? r.error.message : String(r.error);",
          "const split = e instanceof Error\n  ? e.message\n  : String(e);",
          "const inside = `failed: ${e instanceof Error ? e.message : String(e)}`;",
          ["function", "errorMessage(error: unknown): string { return ''; }"].join(" "),
          "// e instanceof Error ? e.message : String(e)",
          "const quoted = 'e instanceof Error ? e.message : String(e)';",
          "const other = e instanceof Error ? e.stack : String(e);",
        ].join("\n"),
      ),
    ).toBe(5);
    const sources = spawnSync("git", ["ls-files", "src/*.ts", "src/*.tsx"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter(
        (name) => name !== "" && !name.startsWith("src/shared/") && !/\.test\.tsx?$/.test(name),
      );
    const found = Object.fromEntries(
      sources
        .map(
          (name) => [name, errorMessageCopies(readFileSync(join(repoRoot, name), "utf8"))] as const,
        )
        .filter(([, count]) => count > 0),
    );

    expect(sources).toEqual(expect.arrayContaining(["src/cli/errors.ts", "src/mcp/connect.ts"]));
    expect(found).toEqual({});
  });
});
