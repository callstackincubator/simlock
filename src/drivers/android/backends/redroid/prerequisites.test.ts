import { describe, expect, it } from "vitest";

import { ProcessSpawnError, type ProcessRunner } from "../../../../ports/process/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../../../ports/process/testing.js";
import { recorded } from "../../../test-recordings.js";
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
// why: what docker itself prints for a `--context` it cannot find, as recorded; the other names are that line with the name changed.
const RECORDED_CONTEXT = "simlock-no-such-context";
const contextNotFound = recorded("docker", ["--context", RECORDED_CONTEXT, ...INFO.args]);
const contextMissing = (name: string): string =>
  contextNotFound.stderr.trim().replaceAll(RECORDED_CONTEXT, name);
const ENGINE_START =
  "Start the container engine that serves the configured context or host: `colima start` for Colima, Docker Desktop, or `sudo systemctl start docker` on Linux.";
const NO_ENGINE_FOR_CONTEXT =
  "If no engine makes that context, set `android.redroid.context` to a name `docker context ls` lists, or leave the setting out.";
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
    { context: string }?,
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
    // why: #2496: a stopped engine may remove its own context (Colima's `stop` runs `docker context rm`), and simlock cannot tell that from a wrong name, so no name is read as a setting to change first and none names an engine.
    ...[RECORDED_CONTEXT, "colima", "colima-work", "remote"].map(
      (name) =>
        [
          `the context \`${name}\` is not found`,
          new ScriptedProcessRunner([
            {
              match: { ...INFO, args: ["--context", name, ...INFO.args] },
              result: { ...contextNotFound, stderr: `${contextMissing(name)}\n` },
            },
          ]),
          [
            {
              message: `the Docker engine does not answer: ${contextMissing(name)}`,
              prerequisite: "redroid-engine-unreachable",
              remedy: `${ENGINE_START} ${NO_ENGINE_FOR_CONTEXT}`,
            },
          ],
          "darwin",
          { context: name },
        ] as const,
    ),
    [
      "the engine is unreachable",
      new ScriptedProcessRunner([{ match: INFO, result: fails(`${UNREACHABLE}\n`) }]),
      [
        {
          message: `the Docker engine does not answer: ${UNREACHABLE}`,
          prerequisite: "redroid-engine-unreachable",
          remedy: ENGINE_START,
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

  it("reports docker missing, a context docker cannot find as a stopped engine, an engine that does not answer or is not Linux, binder missing and binder not checkable, once the engine answers runs the binder check bounded at 120 s, and aims every call at the operator's context and host", async () => {
    for (const [name, runner, expected, hostPlatform, docker] of cases) {
      const found = await missingRedroidPrerequisites({
        baseEnv: {},
        docker: docker ?? {},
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
});
