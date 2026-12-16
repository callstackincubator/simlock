import { describe, expect, it } from "vitest";

import { ProcessSpawnError, type ProcessRunner } from "../../../ports/process/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../../ports/process/testing.js";
import { missingRedroidPrerequisites } from "./index.js";

const INFO = { command: "docker", args: ["info", "--format", "{{.OSType}} {{.Architecture}}"] };
const BINDER = {
  command: "docker",
  args: ["run", "--rm", "alpine:3.20", "grep", "-w", "binder", "/proc/filesystems"],
};
const linux: ScriptedProcessExpectation = { match: INFO, stdoutLines: ["linux aarch64"] };
const fails = (stderr: string, code = 1): { code: number; stderr: string; stdout: string } => ({
  code,
  stderr,
  stdout: "",
});
const DOCKER_ABSENT: ProcessRunner = Object.assign(new ScriptedProcessRunner([]), {
  run: async (command: string, args: readonly string[]): Promise<never> => {
    throw new ProcessSpawnError(command, args);
  },
});
const contextMissing = (name: string): string =>
  `Failed to initialize: unable to resolve docker endpoint: context "${name}": context not found: open /h/.docker/contexts/meta/x/meta.json`;
const CONTEXT_MISSING = contextMissing("remote");
const UNREACHABLE = "failed to connect to the docker API at unix:///colima.sock; check the path";

describe("the Redroid prerequisites name what keeps Redroid from booting, with a fix", () => {
  // why: `colima ssh -- ... $(uname -r)` would be expanded by the Mac's shell, so the Colima fix quotes it for the VM's.
  const COLIMA_FIX =
    "colima ssh -- sudo sh -c 'apt-get install -y linux-modules-extra-$(uname -r)' && colima ssh -- sudo modprobe binder_linux devices=binder,hwbinder,vndbinder";
  const LINUX_FIX =
    "sudo apt-get install -y linux-modules-extra-$(uname -r) && sudo modprobe binder_linux devices=binder,hwbinder,vndbinder";
  const cases: readonly (readonly [
    string,
    ProcessRunner,
    readonly { prerequisite: string; message: string; remedy: string }[],
    NodeJS.Platform?,
  ])[] = [
    [
      "everything answers",
      new ScriptedProcessRunner([linux, { match: BINDER, stdoutLines: ["nodev\tbinder"] }]),
      [],
    ],
    [
      "docker is not found",
      DOCKER_ABSENT,
      [
        {
          message: "docker was not found on the PATH, so no Redroid device can boot",
          prerequisite: "redroid-docker-missing",
          remedy:
            "Install Docker (on a Mac, `brew install colima docker`) and put `docker` on the PATH.",
        },
      ],
    ],
    [
      "the context is not found",
      new ScriptedProcessRunner([{ match: INFO, result: fails(`${CONTEXT_MISSING}\n`) }]),
      [
        {
          message: `the Docker context is not found: ${CONTEXT_MISSING}`,
          prerequisite: "redroid-context-missing",
          remedy:
            "Set `android.redroid.context` to a name `docker context ls` lists, or leave the setting out.",
        },
      ],
    ],
    [
      "the engine is unreachable",
      new ScriptedProcessRunner([{ match: INFO, result: fails(`${UNREACHABLE}\n`) }]),
      [
        {
          message: `the Docker engine does not answer: ${UNREACHABLE}`,
          prerequisite: "redroid-engine-unreachable",
          remedy:
            "Start the engine: `colima start` on a Mac, `sudo systemctl start docker` on Linux.",
        },
      ],
    ],
    [
      "the engine is not Linux",
      new ScriptedProcessRunner([{ match: INFO, stdoutLines: ["windows amd64"] }]),
      [
        {
          message: "the Docker engine runs windows, not Linux, so no Redroid device can boot",
          prerequisite: "redroid-engine-not-linux",
          remedy:
            "Point `android.redroid.context` at a Linux engine, such as Colima's (`colima start`).",
        },
      ],
    ],
    [
      "binder is missing on a Mac",
      new ScriptedProcessRunner([linux, { match: BINDER, result: fails("") }]),
      [
        {
          message: "the Docker engine's kernel has no binder, so no Redroid device can boot",
          prerequisite: "redroid-binder-missing",
          remedy: COLIMA_FIX,
        },
      ],
      "darwin",
    ],
    [
      "binder is missing on Linux",
      new ScriptedProcessRunner([linux, { match: BINDER, result: fails("") }]),
      [
        {
          message: "the Docker engine's kernel has no binder, so no Redroid device can boot",
          prerequisite: "redroid-binder-missing",
          remedy: LINUX_FIX,
        },
      ],
      "linux",
    ],
    [
      "the alpine pull is refused",
      new ScriptedProcessRunner([
        linux,
        {
          match: BINDER,
          result: fails(
            "docker: Error response from daemon: pull access denied\nSee 'docker run --help'.\n",
            125,
          ),
        },
      ]),
      [
        {
          message: "could not check binder: docker: Error response from daemon: pull access denied",
          prerequisite: "redroid-binder-unknown",
          remedy:
            "The check runs `docker run --rm alpine:3.20 grep -w binder /proc/filesystems`, which pulls alpine:3.20 (about 4 MB) once: run it yourself, and look at what it prints.",
        },
      ],
    ],
    [
      "binder is missing on the first run, which pulled alpine",
      new ScriptedProcessRunner([
        linux,
        {
          match: BINDER,
          result: fails(
            "Unable to find image 'alpine:3.20' locally\n3.20: Pulling from library/alpine\n",
          ),
        },
      ]),
      [
        {
          message: "the Docker engine's kernel has no binder, so no Redroid device can boot",
          prerequisite: "redroid-binder-missing",
          remedy: COLIMA_FIX,
        },
      ],
      "darwin",
    ],
    [
      "the alpine run exits 2 with an error line",
      new ScriptedProcessRunner([linux, { match: BINDER, result: fails("grep: unreadable\n", 2) }]),
      [
        {
          message: "could not check binder: grep: unreadable",
          prerequisite: "redroid-binder-unknown",
          remedy:
            "The check runs `docker run --rm alpine:3.20 grep -w binder /proc/filesystems`, which pulls alpine:3.20 (about 4 MB) once: run it yourself, and look at what it prints.",
        },
      ],
    ],
    [
      "the alpine run exits 2 and prints nothing",
      new ScriptedProcessRunner([linux, { match: BINDER, result: fails("", 2) }]),
      [
        {
          message: "could not check binder: docker run exited 2",
          prerequisite: "redroid-binder-unknown",
          remedy:
            "The check runs `docker run --rm alpine:3.20 grep -w binder /proc/filesystems`, which pulls alpine:3.20 (about 4 MB) once: run it yourself, and look at what it prints.",
        },
      ],
    ],
    [
      "the alpine run does not finish",
      new ScriptedProcessRunner([
        linux,
        { match: BINDER, result: { code: 143, endedBy: "timeout", stderr: "", stdout: "" } },
      ]),
      [
        {
          message: "could not check binder: it did not finish within 120 s",
          prerequisite: "redroid-binder-unknown",
          remedy:
            "The check runs `docker run --rm alpine:3.20 grep -w binder /proc/filesystems`, which pulls alpine:3.20 (about 4 MB) once: run it yourself, and look at what it prints.",
        },
      ],
    ],
  ];

  it("reports docker missing, a missing context, an engine that does not answer or is not Linux, binder missing and binder not checkable, once the engine answers runs the binder check bounded at 120 s, and aims every call at the operator's context and host", async () => {
    for (const [name, runner, expected, hostPlatform] of cases) {
      const found = await missingRedroidPrerequisites({
        baseEnv: {},
        docker: {},
        hostPlatform: hostPlatform ?? "darwin",
        processRunner: runner,
      });
      expect(found, name).toEqual(expected);
    }

    const aimed = new ScriptedProcessRunner([
      {
        match: { ...INFO, args: ["--context", "colima", ...INFO.args] },
        stdoutLines: ["linux aarch64"],
      },
      {
        match: { ...BINDER, args: ["--context", "colima", ...BINDER.args] },
        stdoutLines: ["nodev\tbinder"],
      },
    ]);
    await missingRedroidPrerequisites({
      baseEnv: {},
      docker: { context: "colima", host: "tcp://engine:2375" },
      hostPlatform: "darwin",
      processRunner: aimed,
    });
    expect(aimed.calls.map((call) => call.options.timeoutMs)).toEqual([10_000, 120_000]);
    expect(aimed.calls.map((call) => call.options.env?.DOCKER_HOST)).toEqual([
      "tcp://engine:2375",
      "tcp://engine:2375",
    ]);
  });

  // why: #2496: `colima stop` removes the Docker context Colima made (`docker context rm --force <profile id>`), so a correct `android.redroid.context colima` reads as a missing context until `colima start`.
  it("reports a missing Colima context, named by the setting or by docker's current context, with `colima start` of its profile as the remedy", async () => {
    const cases = [
      [{ context: "colima" }, "colima", ["--context", "colima"], "colima start"],
      [{}, "colima-work", [], "colima start work"],
    ] as const;
    for (const [docker, name, aim, command] of cases) {
      const runner = new ScriptedProcessRunner([
        {
          match: { ...INFO, args: [...aim, ...INFO.args] },
          result: fails(`${contextMissing(name)}\n`),
        },
      ]);
      const found = await missingRedroidPrerequisites({
        baseEnv: {},
        docker,
        hostPlatform: "darwin",
        processRunner: runner,
      });
      expect(found, name).toEqual([
        {
          message: `the Docker context is not found: ${contextMissing(name)}`,
          prerequisite: "redroid-context-missing",
          remedy: `Start Colima with \`${command}\`: Colima removes its Docker context \`${name}\` when it stops.`,
        },
      ]);
    }
  });
});
