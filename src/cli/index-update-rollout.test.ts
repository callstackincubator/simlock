import { describe, expect, it } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import type { UpdateStatusOutput } from "../simlock-client/client.js";
import { runCli } from "./index.js";
import { fakeClient, outputCapture } from "./test-index.js";

const NOW = 10 * 60_000;
const MIN = 60_000;

const AUTO: UpdateStatusOutput["autoUpdate"] = {
  policy: "latest",
  window: "02:00-05:00",
  minAgeMs: 3 * 24 * 60 * MIN,
  managedBy: null,
  lastUpdate: null,
  lastSkip: null,
  paused: false,
  halted: null,
};

const HALTED = {
  to: "0.12.0",
  workerId: "9b20d1e7",
  reason: "worker-failed" as const,
  message: "worker 9b20d1e7 failed to update (restarting): the new version did not start",
  at: 1,
};

const GATEWAY = {
  daemonHome: { dataDirectory: "/simlock/gateway", gatewayPresent: true, role: "gateway" },
} as const;

async function runUpdate(
  argv: readonly string[],
  answer: UpdateStatusOutput,
  overrides: Parameters<ReturnType<typeof outputCapture>["environmentWith"]>[0] = {},
) {
  const output = outputCapture();
  const code = await runCli(
    argv,
    output.environmentWith({
      clock: new FakeClock(NOW),
      connectAdmin: async () => fakeClient({ updateStatus: async () => answer }),
      ...overrides,
    }),
  );
  return { code, stdout: output.stdout };
}

describe("simlock update status", () => {
  it("prints the policy line, each worker of a rollout by state, and a halt with the command that clears it; with update.auto off it prints no rollout", async () => {
    const rollout: UpdateStatusOutput = {
      autoUpdate: AUTO,
      rollout: {
        to: "0.12.0",
        step: "workers",
        halted: null,
        workers: [
          { workerId: "3f81a2c4", label: "mac-mini-1", version: "0.12.0", state: "done" },
          {
            workerId: "9b20d1e7",
            label: "mac-mini-2",
            version: "0.11.0",
            state: "held",
            leases: 1,
            heldAt: NOW - 4 * MIN,
          },
          {
            workerId: "a1",
            version: "0.11.0",
            state: "sent",
            leases: 0,
            heldAt: NOW - 3 * MIN,
            sentAt: NOW - 3 * MIN,
          },
          { workerId: "b2", version: "0.11.0", state: "skipped", skipReason: "busy" },
          { workerId: "c3", version: "0.11.0", state: "next", leases: 0 },
          { workerId: "d4", version: "0.11.0", state: "drained" },
          { workerId: "e5", version: "0.13.0", state: "ahead" },
          { workerId: "f6", version: "0.11.0", state: "held", leases: 0, heldAt: NOW - 2 * MIN },
        ],
      },
    };

    expect(await runUpdate(["update", "status"], rollout)).toEqual({
      code: 0,
      stdout: [
        "Automatic updates: latest, 02:00-05:00, releases at least 3 days old",
        "Rollout to 0.12.0: workers, 1 of 6 done",
        "  3f81a2c4  mac-mini-1  0.12.0  done",
        "  9b20d1e7  mac-mini-2  0.11.0  waiting for 1 lease (held 4 min)",
        "  a1  0.11.0  sent 3 min ago",
        "  b2  0.11.0  skipped (busy)",
        "  c3  0.11.0  next",
        "  d4  0.11.0  drained",
        "  e5  0.13.0  ahead",
        "  f6  0.11.0  held 2 min",
        "",
      ].join("\n"),
    });

    const halted = await runUpdate(["update", "status"], {
      autoUpdate: { ...AUTO, halted: HALTED },
      rollout: { to: "0.12.0", step: "halted", halted: HALTED, workers: [] },
    });
    expect(halted.stdout).toContain(`Rollout to 0.12.0: halted: ${HALTED.message}\n`);
    expect(halted.stdout).toContain("Run simlock update resume to try again.\n");
    expect(halted.stdout, "the policy line leaves the halt to the rollout line").not.toContain(
      "Automatic updates halted",
    );

    const escaped = { ...HALTED, message: "worker failed \u001b[2J and \u0007" };
    const viaGateway = await runUpdate(
      ["--gateway", "update", "status"],
      {
        autoUpdate: { ...AUTO, halted: escaped },
        rollout: { to: "0.12.0", step: "halted", halted: escaped, workers: [] },
      },
      GATEWAY,
    );
    expect(viaGateway.stdout).toContain(
      "Rollout to 0.12.0: halted: worker failed \\u001b[2J and \\u0007\n",
    );
    expect(viaGateway.stdout).toContain("Run simlock --gateway update resume to try again.\n");

    const finished = await runUpdate(["update", "status"], {
      autoUpdate: AUTO,
      rollout: { to: "0.12.0", step: "done", halted: null, workers: [] },
    });
    expect(finished.stdout).toContain("Rollout to 0.12.0: done\n");

    const off = await runUpdate(["update", "status"], {
      autoUpdate: { ...AUTO, policy: "off", window: null, halted: HALTED },
      rollout: null,
    });
    expect(off.stdout).toBe(
      ["Automatic updates: off", `Automatic updates halted: ${HALTED.message}`, ""].join("\n"),
    );
  });
});

describe("simlock update pause, resume and now", () => {
  it.each(["status", "pause", "resume", "now"])(
    "update %s --help prints the rollout usage and calls nothing",
    async (command) => {
      const output = outputCapture();
      const code = await runCli(
        ["update", command, "--help"],
        output.environmentWith({
          connectAdmin: async () => {
            throw new Error("no connection for --help");
          },
        }),
      );

      expect(code).toBe(0);
      expect(output.stdout).toBe("Usage: simlock update <status|pause|resume|now> [--json]\n");
    },
  );

  it.each([
    { command: "pause", method: "pauseUpdates", word: "paused" },
    { command: "resume", method: "resumeUpdates", word: "workers" },
    { command: "now", method: "updateNow", word: "canary" },
  ] as const)(
    "update $command calls its operation once and prints the status it answers, and --json prints the answer",
    async ({ command, method, word }) => {
      const answer: UpdateStatusOutput = {
        autoUpdate: AUTO,
        rollout: {
          to: "0.12.0",
          step: word === "paused" ? "paused" : word,
          halted: null,
          workers: [],
        },
      };
      const calls: string[] = [];
      const run = async (flags: readonly string[]) => {
        const output = outputCapture();
        const code = await runCli(
          ["update", command, ...flags],
          output.environmentWith({
            clock: new FakeClock(NOW),
            connectAdmin: async () =>
              fakeClient({
                updateStatus: async () => {
                  calls.push("updateStatus");
                  return { autoUpdate: AUTO, rollout: null };
                },
                [method]: async () => {
                  calls.push(method);
                  return answer;
                },
              }),
          }),
        );
        return { code, stdout: output.stdout };
      };

      const text = await run([]);

      expect(calls).toEqual([method]);
      expect(text.code).toBe(0);
      expect(text.stdout).toContain(`Rollout to 0.12.0: ${word}, 0 of 0 done\n`);
      expect((await run(["--json"])).stdout).toBe(`${JSON.stringify(answer)}\n`);
    },
  );
});
