import { describe, expect, it } from "vitest";

import { buildCliEnvironment, type CliEnvironment, runCli } from "../cli/index.js";
import { type ErrorDetailsMap, SimlockError } from "../contract/errors/index.js";
import { DispatchError } from "../dispatch/index.js";
import {
  connectWorker,
  gatewayHarness,
  gatewaySession,
  ScriptedWorkerClient,
} from "../gateway/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { MemoryIpcTransport } from "../ports/link/index.js";
import { FakeDaemonLauncher } from "../ports/service/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";
import { classifyError } from "./error-code.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

type CliClient = Awaited<ReturnType<CliEnvironment["connectAdmin"]>>;
type Dispatch = (operation: string, input: unknown) => Promise<unknown>;

/** why: what a client of a daemon's socket throws for its refusal: its code, its message, and details only where the daemon threw a `DispatchError` (`server.ts` sends no others). */
async function overTheWire<Answer>(answer: Promise<Answer>): Promise<Answer> {
  return answer.catch((error: unknown) => {
    const code = classifyError(error) ?? "INTERNAL";
    const details = error instanceof DispatchError ? error.details : undefined;
    throw new SimlockError(
      code,
      "domain",
      (error as Error).message,
      (details ?? {}) as ErrorDetailsMap[typeof code],
    );
  });
}

/** why: one machine that runs a worker and a gateway that fronts two workers, `wrk_a` and `wrk_b`: the CLI reaches the gateway with `--gateway` and the worker without, as `resolveDaemonHome` picks the daemon by that flag. */
async function gatewayMachine() {
  const { dispatcher: worker } = await buildDispatcher();
  const gateway = gatewayHarness();
  const installed: string[] = [];
  for (const workerId of ["wrk_a", "wrk_b"]) {
    const link = new ScriptedWorkerClient();
    link.installComponentHandler = async (input) => {
      installed.push(`${input.platform} ${input.version} on ${workerId}`);
      return {
        component: input.version,
        outcome: "installed",
        platform: input.platform,
        version: input.version,
      };
    };
    gateway.directory.add(workerId, link);
    connectWorker(gateway.workers, workerId, { downloadsTimeoutMs: 1_200_000 });
  }
  const toGateway: Dispatch = (operation, input) =>
    overTheWire(
      gateway.dispatcher.dispatch(
        operation as "component.install",
        input as never,
        gatewaySession(),
      ),
    );
  const toWorker: Dispatch = (operation, input) =>
    overTheWire(
      worker.dispatch(
        operation as "component.install",
        input as never,
        session({ principal: "operator", role: "admin" }),
      ),
    );
  return { installed, toGateway, toWorker };
}

type Machine = Awaited<ReturnType<typeof gatewayMachine>>;

/** why: a command as a user types it on that machine, through the CLI's own parser and command; it prints its refusal as the one JSON line on stderr. */
async function run(command: string, machine: Machine) {
  const argv = command.split(" ").slice(1);
  const viaGateway = argv.includes("--gateway");
  const daemon = viaGateway ? machine.toGateway : machine.toWorker;
  const printed = { stderr: "", stdout: "" };
  // why: `component install` calls nothing else on its client.
  const client: Pick<CliClient, "close" | "installComponent" | "installComponentOnWorkers"> = {
    close: async () => undefined,
    installComponent: async (input) =>
      (await daemon("component.install", input)) as Awaited<
        ReturnType<CliClient["installComponent"]>
      >,
    installComponentOnWorkers: async (input) =>
      (await daemon("worker.install-component", input)) as Awaited<
        ReturnType<CliClient["installComponentOnWorkers"]>
      >,
  };
  const environment = buildCliEnvironment(
    {
      clock: new FakeClock(0),
      daemonHome: viaGateway
        ? { dataDirectory: "/simlock/gateway", gatewayPresent: true, role: "gateway" }
        : { dataDirectory: "/simlock", gatewayPresent: true, role: "worker" },
      filesystem: new MemoryFilesystem(),
      homeDirectory: "/home/operator",
      hostPlatform: "linux",
      ipc: new MemoryIpcTransport(),
      launcher: new FakeDaemonLauncher(),
      runTool: async () => ({ outcome: "not-found" }),
      stderr: { write: (value) => (printed.stderr += value) },
      stdout: { write: (value) => (printed.stdout += value) },
      systemStats: new FakeSystemStats({ cpuCount: 2, totalRamBytes: 2 ** 30 }),
      workingDirectory: "/work",
    },
    {},
  );
  const exit = await runCli(argv, {
    ...environment,
    connectAdmin: async () => client as CliClient,
  });
  const refusal = printed.stderr.trim().split("\n").at(-1) ?? "";
  const error = refusal.startsWith("{")
    ? (JSON.parse(refusal) as { error: { code: string; message: string } }).error
    : undefined;
  return { error, exit };
}

/** why: the command the refusal advises: its words from `simlock` (opening punctuation dropped) up to the first that ends the clause ("or", or a word with closing punctuation, which is kept without it). */
function advisedCommand(message: string): string | undefined {
  const words = message.split(" ").map((word) => word.replace(/^[(`]+/, ""));
  const start = words.indexOf("simlock");
  if (start === -1) return undefined;
  const command: string[] = [];
  for (const word of words.slice(start)) {
    if (word === "or") break;
    const bare = word.replace(/[)`,.;]+$/, "");
    command.push(bare);
    if (bare !== word) break;
  }
  return command.join(" ");
}

// why: the advice is a gateway's refusal, met by a user who runs the CLI on the gateway's machine, so it is tested there: the refusal from the gateway's dispatcher, and the command it gives run through the CLI, which reaches the worker on that machine unless the command says --gateway.
describe("a gateway's refusal of component install with no worker flag", () => {
  it.each([
    ["android", "redroid-34"],
    ["ios", "18.5"],
  ])(
    "for %s %s, answers UNSUPPORTED_IN_GATEWAY_MODE with a command that, run as printed with the worker's id, installs that platform and version on that worker only, and whose --all-workers form installs it on each of two workers",
    async (platform, version) => {
      const machine = await gatewayMachine();

      const refused = await run(
        `simlock --gateway component install ${platform} ${version}`,
        machine,
      );
      expect(refused).toMatchObject({ exit: 2, error: { code: "UNSUPPORTED_IN_GATEWAY_MODE" } });
      const advice = advisedCommand(refused.error?.message ?? "");

      const followed = [];
      for (const form of ["--worker wrk_a", "--all-workers"]) {
        const command = advice?.replace("--worker <id>", form);
        machine.installed.length = 0;
        const ran = command === undefined ? undefined : await run(command, machine);
        followed.push({
          command,
          exit: ran?.exit,
          error: ran?.error,
          installed: [...machine.installed],
        });
      }

      expect(followed, refused.error?.message).toEqual([
        {
          command: expect.stringContaining("--worker wrk_a") as unknown,
          exit: 0,
          error: undefined,
          installed: [`${platform} ${version} on wrk_a`],
        },
        {
          command: expect.stringContaining("--all-workers") as unknown,
          exit: 0,
          error: undefined,
          installed: [`${platform} ${version} on wrk_a`, `${platform} ${version} on wrk_b`],
        },
      ]);
    },
  );
});
