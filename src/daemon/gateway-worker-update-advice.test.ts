import { describe, expect, it, vi } from "vitest";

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

/** why: one machine that runs a worker (instance id `instance-1`) and a gateway that fronts `wrk_a` and `wrk_b`, where `wrk_a` never answers `daemon.update`: the CLI reaches the gateway with `--gateway` and the worker without, as `resolveDaemonHome` picks the daemon by that flag. */
async function gatewayMachine() {
  const { dispatcher: worker } = await buildDispatcher();
  const gateway = gatewayHarness();
  const silent = new ScriptedWorkerClient();
  silent.hangingCalls.add("daemon.update");
  gateway.directory.add("wrk_a", silent);
  connectWorker(gateway.workers, "wrk_a");
  gateway.directory.add("wrk_b", new ScriptedWorkerClient());
  connectWorker(gateway.workers, "wrk_b");
  const toGateway: Dispatch = (operation, input) =>
    overTheWire(
      gateway.dispatcher.dispatch(operation as "worker.list", input as never, gatewaySession()),
    );
  const toWorker: Dispatch = (operation, input) =>
    overTheWire(
      worker.dispatch(
        operation as "worker.list",
        input as never,
        session({ principal: "operator", role: "admin" }),
      ),
    );
  return { clock: gateway.clock, silent, toGateway, toWorker };
}

type Machine = Awaited<ReturnType<typeof gatewayMachine>>;

/** why: a command as a user types it on that machine, through the CLI's own parser and command. */
async function run(command: string, machine: Machine) {
  const argv = command.split(" ").slice(1);
  const viaGateway = argv.includes("--gateway");
  const daemon = viaGateway ? machine.toGateway : machine.toWorker;
  const printed = { stderr: "", stdout: "" };
  // why: `worker list` calls nothing else on its client.
  const client: Pick<CliClient, "close" | "listWorkers"> = {
    close: async () => undefined,
    listWorkers: async () =>
      (await daemon("worker.list", {})) as Awaited<ReturnType<CliClient["listWorkers"]>>,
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
  return { exit, printed };
}

/** why: the command the message advises: its words from `simlock` (opening punctuation dropped) to the end of the message or the first word with closing punctuation, which is kept without it. */
function advisedCommand(message: string): string | undefined {
  const words = message.split(" ").map((word) => word.replace(/^[(`]+/, ""));
  const start = words.indexOf("simlock");
  if (start === -1) return undefined;
  const command: string[] = [];
  for (const word of words.slice(start)) {
    const bare = word.replace(/[)`,.;]+$/, "");
    command.push(bare);
    if (bare !== word) break;
  }
  return command.join(" ");
}

// why: the advice is a gateway's refusal, met by a user who runs the CLI on the gateway's machine, so it is tested there: the refusal from the gateway's dispatcher, and the command it gives run through the CLI, which reaches the worker on that machine unless the command says --gateway.
describe("a gateway's worker update that times out", () => {
  it("answers WORKER_NOT_CONNECTED with a command that, run as printed on the gateway's machine, lists the gateway's workers, the one that timed out among them, and not the local worker", async () => {
    const machine = await gatewayMachine();

    const outcome = machine.toGateway("worker.update", { workerId: "wrk_a" }).then(
      (answer) => ({ answer }),
      (error: unknown) => ({ error }),
    );
    await vi.waitFor(() => expect(machine.silent.updateInputs).toHaveLength(1));
    machine.clock.advance(90_000);
    const { error } = (await outcome) as { error?: SimlockError };
    expect(error).toMatchObject({ code: "WORKER_NOT_CONNECTED", details: { workerId: "wrk_a" } });
    const message = error?.message ?? "";
    const command = advisedCommand(message);

    const ran = command === undefined ? undefined : await run(command, machine);
    const listed = ["wrk_a", "wrk_b", "instance-1"].filter((id) =>
      ran?.printed.stdout.includes(id),
    );

    expect({ command, exit: ran?.exit, listed }, message).toEqual({
      command: expect.stringContaining("worker list") as unknown,
      exit: 0,
      listed: ["wrk_a", "wrk_b"],
    });
  });
});
