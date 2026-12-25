import { describe, expect, it } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import type { StatusGetOutput } from "../simlock-client/client.js";
import { runCli } from "./index.js";
import { EMPTY_STATUS, PACKAGE_VERSION, fakeClient, outputCapture } from "./test-index.js";

describe("CLI: status renders the fleet a gateway reports (ADR 0005 §20)", () => {
  describe("against a starting daemon", () => {
    const STARTING: StatusGetOutput = {
      daemon: {
        health: "starting",
        mode: "worker",
        version: "0.0.0-test",
        update: null,
        lastUpdateFailure: null,
        latestVersion: null,
      },
      host: { arch: "arm64", os: "macOS", osVersion: "15.5", tools: [] },
    };

    it("simlock status prints the starting line and no device, lease or capacity line", async () => {
      const output = outputCapture();
      await runCli(
        ["status"],
        output.environmentWith({
          connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(STARTING) }),
        }),
      );

      expect(output.stdout).toBe(
        "Daemon: starting (worker)\n" +
          "Simlock: 0.0.0-test\n" +
          `CLI: ${PACKAGE_VERSION}\n` +
          "Host: macOS 15.5 arm64\n" +
          "Devices, leases and capacity appear once startup finishes.\n",
      );
    });

    it.each(["capacity", "devices", "leases", "queueDepth"] as const)(
      "simlock status prints the starting line for an answer with no %s, though the rest is there",
      async (missing) => {
        const output = outputCapture();
        const { [missing]: _left, ...answer } = EMPTY_STATUS;
        await runCli(
          ["status"],
          output.environmentWith({
            connectAdmin: async () =>
              fakeClient({ getStatus: () => Promise.resolve(answer as StatusGetOutput) }),
          }),
        );

        expect(output.stdout).toContain(
          "Devices, leases and capacity appear once startup finishes.\n",
        );
        expect(output.stdout).not.toContain("Queue depth");
      },
    );

    it("simlock status --json prints the answer with those fields absent", async () => {
      const output = outputCapture();
      await runCli(
        ["status", "--json"],
        output.environmentWith({
          connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(STARTING) }),
        }),
      );

      expect(JSON.parse(output.stdout)).toEqual({ ...STARTING, cliVersion: PACKAGE_VERSION });
    });
  });

  it.each([{ command: ["status"] }, { command: ["daemon", "status"] }])(
    "simlock $command prints a worker's gateway state with its escaped reason, starting or not, the state alone without a reason, no line without a gateway, and exits 0",
    async ({ command }) => {
      const print = async (answer: StatusGetOutput, flags: readonly string[] = []) => {
        const output = outputCapture();
        const client = async () => fakeClient({ getStatus: () => Promise.resolve(answer) });
        const code = await runCli(
          [...command, ...flags],
          output.environmentWith({ connectAdmin: client, connectExistingAdmin: client }),
        );
        expect(code).toBe(0);
        return output.stdout;
      };
      const refused = {
        reason: "no such token \u001b[31m",
        since: 1_000,
        state: "refused",
      } as const;
      const { daemon, host } = EMPTY_STATUS;

      expect(await print({ ...EMPTY_STATUS, gateway: refused })).toContain(
        "\nGateway: refused: no such token \\u001b[31m\n",
      );
      expect(
        await print({ daemon: { ...daemon, health: "starting" }, gateway: refused, host }),
      ).toContain("\nGateway: refused: no such token \\u001b[31m\n");
      expect(
        await print({ ...EMPTY_STATUS, gateway: { since: 1_000, state: "connected" } }),
      ).toContain("\nGateway: connected\n");
      expect(await print(EMPTY_STATUS)).not.toContain("Gateway:");
      expect(
        JSON.parse(await print({ ...EMPTY_STATUS, gateway: refused }, ["--json"])),
      ).toMatchObject({ gateway: refused });
    },
  );

  it("prints the host line", async () => {
    const output = outputCapture();
    const environment = output.environmentWith({
      connectAdmin: async () =>
        fakeClient({
          getStatus: () =>
            Promise.resolve({
              ...EMPTY_STATUS,
              host: {
                arch: "arm64",
                os: "macOS",
                osVersion: "15.5",
                tools: [
                  { build: "16F6", name: "xcode", platform: "ios" as const, version: "16.4" },
                ],
              },
            }),
        }),
    });

    await runCli(["status"], environment);

    expect(output.stdout).toContain("Host: macOS 15.5 arm64; xcode 16.4 (16F6)\n");
  });

  it("prints the automatic update lines of each case", async () => {
    const policy = {
      policy: "latest" as const,
      window: "02:00-05:00",
      minAgeMs: 259_200_000,
      managedBy: null,
      lastUpdate: null,
      lastSkip: null,
      paused: false,
      halted: null,
    };
    const linesOf = async (autoUpdate: Partial<typeof policy> & Record<string, unknown>) => {
      const output = outputCapture();
      await runCli(
        ["status"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({
              getStatus: () =>
                Promise.resolve({
                  ...EMPTY_STATUS,
                  daemon: { ...EMPTY_STATUS.daemon, autoUpdate: { ...policy, ...autoUpdate } },
                } as StatusGetOutput),
            }),
        }),
      );
      return output.stdout.split("\n").filter((line) => /^(Automatic|Last automatic)/.test(line));
    };
    const at = new Date(2026, 11, 16, 12, 5).getTime();
    const cases: (readonly [Record<string, unknown>, readonly string[]])[] = [
      [{ policy: "off", window: null }, ["Automatic updates: off"]],
      [{}, ["Automatic updates: latest, 02:00-05:00, releases at least 3 days old"]],
      [{ window: null }, ["Automatic updates: latest, any time, releases at least 3 days old"]],
      [
        { policy: "patch", window: null, minAgeMs: 0 },
        ["Automatic updates: patch, any time, any release age"],
      ],
      [
        { window: null, minAgeMs: 43_200_000 },
        ["Automatic updates: latest, any time, releases at least 12 hours old"],
      ],
      [
        { window: null, minAgeMs: 5_400_000 },
        ["Automatic updates: latest, any time, releases at least 2 hours old"],
      ],
      [
        { window: null, minAgeMs: 86_400_000 },
        ["Automatic updates: latest, any time, releases at least 1 day old"],
      ],
      [
        { window: null, minAgeMs: 172_800_000 },
        ["Automatic updates: latest, any time, releases at least 2 days old"],
      ],
      [
        { window: null, minAgeMs: 3_600_000 },
        ["Automatic updates: latest, any time, releases at least 1 hour old"],
      ],
      [
        { paused: true },
        ["Automatic updates: paused (latest, 02:00-05:00, releases at least 3 days old)"],
      ],
      [
        {
          halted: {
            to: "0.12.0",
            workerId: null,
            reason: "gateway-failed",
            message: "the gateway failed to update to 0.12.0 (restarting)",
            at,
          },
        },
        [
          "Automatic updates: latest, 02:00-05:00, releases at least 3 days old",
          "Automatic updates halted: the gateway failed to update to 0.12.0 (restarting)",
        ],
      ],
      [{ managedBy: "gateway" }, ["Automatic updates: managed by the gateway"]],
      [
        {
          lastUpdate: { from: "0.11.0", to: "0.12.0", at },
          lastSkip: {
            to: "0.12.0",
            reason: "busy",
            message: "leases were held for the whole window",
            at,
          },
        },
        [
          "Automatic updates: latest, 02:00-05:00, releases at least 3 days old",
          "Last automatic update: 0.11.0 to 0.12.0, 2026-12-16 12:05",
          "Automatic update skipped (busy): leases were held for the whole window",
        ],
      ],
    ];
    cases.push([
      {
        window: "02:00-05:\u001b[2J",
        lastUpdate: { from: "0.1\u001b[0m", to: "0.2\u0007", at },
        lastSkip: { to: null, reason: "resolve-failed", message: "npm \u001b[31mfailed", at },
        halted: {
          to: "0.2.0",
          workerId: null,
          reason: "gateway-failed",
          message: "stopped \u001b[2J",
          at,
        },
      },
      [
        "Automatic updates: latest, 02:00-05:\\u001b[2J, releases at least 3 days old",
        "Automatic updates halted: stopped \\u001b[2J",
        "Last automatic update: 0.1\\u001b[0m to 0.2\\u0007, 2026-12-16 12:05",
        "Automatic update skipped (resolve-failed): npm \\u001b[31mfailed",
      ],
    ]);
    for (const [autoUpdate, lines] of cases) {
      expect(await linesOf(autoUpdate), JSON.stringify(autoUpdate)).toEqual(lines);
    }
  });

  it.each([["status"], ["daemon", "status"]])(
    "simlock %s prints a worker's tags and optional modules, each with its state and an unavailable one with its reason, and nothing when it has none",
    async (...command) => {
      const print = async (capabilities?: StatusGetOutput["capabilities"]) => {
        const output = outputCapture();
        const client = () =>
          fakeClient({
            getStatus: () =>
              Promise.resolve({
                ...EMPTY_STATUS,
                ...(capabilities === undefined ? {} : { capabilities }),
              }),
          });
        await runCli(
          command.flat(),
          output.environmentWith({
            connectAdmin: async () => client(),
            connectExistingAdmin: async () => client(),
          }),
        );
        return output.stdout;
      };

      const none = await print();
      const listed = await print([
        { name: "stream", state: "off" },
        { name: "bank-network", state: "available" },
        { name: "relay", reason: "no relay\u001b[31m binary", state: "unavailable" },
      ]);

      expect(none).not.toContain("Capability");
      expect(
        listed
          .split("\n")
          .filter((line) => line.startsWith("Capability"))
          .join("\n"),
      ).toBe(
        [
          "Capability stream: off",
          "Capability bank-network: available",
          "Capability relay: unavailable (no relay\\u001b[31m binary)",
        ].join("\n"),
      );
      expect(listed.indexOf("Capability stream")).toBeLessThan(listed.indexOf("Queue depth"));
    },
  );

  describe("the Load line", () => {
    const GIB = 2 ** 30;
    const MIB = 2 ** 20;
    const LOAD = {
      ageMs: 4_000,
      cpu: { busyPercent: 34.2, cores: 10, limited: false },
      disk: { freeBytes: 120_688_581_018, totalBytes: 530_857_957_786 },
      memory: {
        availableBytes: 10_522_669_875,
        limited: false,
        pressure: "normal" as const,
        swapUsedBytes: 1_288_490_189,
        totalBytes: 32 * GIB,
      },
    };
    const FULL_LINE =
      "Load: CPU 34% busy (10 cores) · memory 9.8 GiB of 32.0 GiB available · swap 1.2 GiB used · pressure normal · disk 112.4 GiB of 494.4 GiB free · read 4s ago\n";
    const STARTING = {
      daemon: {
        health: "starting" as const,
        mode: "worker" as const,
        version: "0.0.0-test",
        update: null,
        lastUpdateFailure: null,
        latestVersion: null,
      },
      host: { arch: "arm64", os: "macOS", osVersion: "15.5", tools: [] },
    };

    const print = async (status: StatusGetOutput): Promise<string> => {
      const output = outputCapture();
      await runCli(
        ["status"],
        output.environmentWith({
          connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
        }),
      );
      return output.stdout;
    };
    const loadLine = async (load: StatusGetOutput["load"]): Promise<string> => {
      const stdout = await print({ ...EMPTY_STATUS, load });
      return stdout.split("\n").find((line) => line.startsWith("Load:")) ?? "";
    };

    it("simlock status prints the Load line after the Host line, on a starting daemon and a running one", async () => {
      expect(await print({ ...STARTING, load: LOAD })).toBe(
        "Daemon: starting (worker)\n" +
          "Simlock: 0.0.0-test\n" +
          `CLI: ${PACKAGE_VERSION}\n` +
          "Host: macOS 15.5 arm64\n" +
          FULL_LINE +
          "Devices, leases and capacity appear once startup finishes.\n",
      );

      expect(await print({ ...EMPTY_STATUS, load: LOAD })).toContain(
        `Host: macOS 15.5 arm64\n${FULL_LINE}`,
      );
    });

    it("simlock status prints CPU unavailable, memory unavailable or disk unavailable for an absent part, and no swap or pressure part when memory is absent", async () => {
      const { cpu: _cpu, ...withoutCpu } = LOAD;
      const { memory: _memory, ...withoutMemory } = LOAD;
      const { disk: _disk, ...withoutDisk } = LOAD;

      expect(await loadLine(withoutCpu)).toBe(
        "Load: CPU unavailable · memory 9.8 GiB of 32.0 GiB available · swap 1.2 GiB used · pressure normal · disk 112.4 GiB of 494.4 GiB free · read 4s ago",
      );
      expect(await loadLine(withoutMemory)).toBe(
        "Load: CPU 34% busy (10 cores) · memory unavailable · disk 112.4 GiB of 494.4 GiB free · read 4s ago",
      );
      expect(await loadLine(withoutDisk)).toBe(
        "Load: CPU 34% busy (10 cores) · memory 9.8 GiB of 32.0 GiB available · swap 1.2 GiB used · pressure normal · disk unavailable · read 4s ago",
      );
    });

    it("simlock status prints no pressure part when the reading has none, and limit on a limited CPU or memory", async () => {
      const { pressure: _pressure, ...noPressure } = LOAD.memory;

      expect(await loadLine({ ...LOAD, memory: noPressure })).toBe(
        "Load: CPU 34% busy (10 cores) · memory 9.8 GiB of 32.0 GiB available · swap 1.2 GiB used · disk 112.4 GiB of 494.4 GiB free · read 4s ago",
      );
      expect(
        await loadLine({
          ...LOAD,
          cpu: { busyPercent: 34.2, cores: 2, limited: true },
          memory: { ...LOAD.memory, availableBytes: 3 * GIB, limited: true, totalBytes: 8 * GIB },
        }),
      ).toBe(
        "Load: CPU 34% busy (2 cores, limit) · memory 3.0 GiB of 8.0 GiB available (limit) · swap 1.2 GiB used · pressure normal · disk 112.4 GiB of 494.4 GiB free · read 4s ago",
      );
    });

    it.each([
      ["swap 0 B", { memory: { ...LOAD.memory, swapUsedBytes: 0 } }, "swap 0 B used"],
      [
        "swap 300 MiB",
        { memory: { ...LOAD.memory, swapUsedBytes: 300 * MIB } },
        "swap 300 MiB used",
      ],
      [
        "swap 1023.6 MiB",
        { memory: { ...LOAD.memory, swapUsedBytes: 1_073_322_394 } },
        "swap 1.0 GiB used",
      ],
      ["busy 34.5", { cpu: { ...LOAD.cpu, busyPercent: 34.5 } }, "CPU 35% busy"],
      ["cores 1", { cpu: { ...LOAD.cpu, cores: 1 } }, "(1 core)"],
      ["cores 0.5", { cpu: { ...LOAD.cpu, cores: 0.5 } }, "(0.5 cores)"],
      ["cores 10", { cpu: { ...LOAD.cpu, cores: 10 } }, "(10 cores)"],
      ["cores 0.01", { cpu: { ...LOAD.cpu, cores: 0.01 } }, "(0.01 cores)"],
      ["cores 0.001", { cpu: { ...LOAD.cpu, cores: 0.001 } }, "(<0.01 cores)"],
      ["ageMs 4001", { ageMs: 4_001 }, "read 5s ago"],
      ["ageMs 0", { ageMs: 0 }, "read 0s ago"],
    ])("simlock status formats %s as in the inputs table", async (_row, change, fragment) => {
      expect(await loadLine(LOAD)).toContain("CPU 34% busy (10 cores)");

      expect(await loadLine({ ...LOAD, ...change })).toContain(fragment);
    });

    it("simlock status prints no Load line when the answer has no load block", async () => {
      expect(await print({ ...EMPTY_STATUS, load: LOAD })).toContain("Load: ");

      expect(await print(EMPTY_STATUS)).not.toContain("Load:");
      expect(await print(STARTING)).not.toContain("Load:");
    });

    it("simlock status prints the Memory pressure line with the step, when it began and why, and none when there is no step", async () => {
      const line = async (memoryPressure: unknown) =>
        (
          await print({
            ...EMPTY_STATUS,
            capacity: { ...EMPTY_STATUS.capacity, memoryPressure },
            load: LOAD,
          } as StatusGetOutput)
        )
          .split("\n")
          .find((row) => row.startsWith("Memory pressure:"));
      const since = new Date(2026, 10, 6, 9, 12).getTime();
      const warn = { availablePercent: 34, level: "warn", trigger: "level" };
      const floor = (availablePercent: number, extra = {}) =>
        line({
          cause: { availablePercent, floorPercent: 10, trigger: "floor", ...extra },
          since,
          step: "new-devices-paused",
        });

      expect(await line({ cause: warn, since, step: "warming-paused" })).toBe(
        "Memory pressure: warming paused since 09:12 (pressure warn)",
      );
      const floored = "Memory pressure: new devices paused since 09:12 (8% available, floor 10%)";
      expect(await floor(8)).toBe(floored);
      expect(await floor(8, { level: "warn" })).toBe(floored);
      expect(await floor(9)).toBe(floored.replace("8%", "9%"));
      expect(await line({ step: "none" })).toBeUndefined();
      expect(await line(undefined)).toBeUndefined();

      const stdout = await print({
        ...EMPTY_STATUS,
        capacity: {
          ...EMPTY_STATUS.capacity,
          memoryPressure: { cause: warn, since, step: "warming-paused" },
        },
        load: LOAD,
      } as StatusGetOutput);
      expect(stdout).toContain(
        `${FULL_LINE}Memory pressure: warming paused since 09:12 (pressure warn)\nRunning global`,
      );
    });
  });

  it("simlock status prints the console address when HTTP is enabled", async () => {
    const print = async (status: StatusGetOutput) => {
      const output = outputCapture();
      await runCli(
        ["status"],
        output.environmentWith({
          connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
        }),
      );
      return output.stdout;
    };
    const daemon = { ...EMPTY_STATUS.daemon, consoleUrl: "http://127.0.0.1:4700/" };

    expect(await print({ ...EMPTY_STATUS, daemon })).toContain(
      `Daemon: running (worker)\nSimlock: 0.0.0-test\nCLI: ${PACKAGE_VERSION}\nConsole: http://127.0.0.1:4700/\nHost: `,
    );
    expect(await print(EMPTY_STATUS)).not.toContain("Console:");
  });

  it("simlock daemon start prints the console address when HTTP is enabled", async () => {
    const start = async (status: StatusGetOutput) => {
      const output = outputCapture();
      await runCli(
        ["daemon", "start"],
        output.environmentWith({
          connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
        }),
      );
      return output.stdout;
    };
    const daemon = { ...EMPTY_STATUS.daemon, consoleUrl: "http://127.0.0.1:4700/" };

    expect(await start({ ...EMPTY_STATUS, daemon })).toBe(
      "Daemon running\nConsole: http://127.0.0.1:4700/\n",
    );
    expect(await start(EMPTY_STATUS)).toBe("Daemon running\n");
  });

  describe("the history lines of simlock status", () => {
    const NOT_WRITTEN = "History: the event history is not being written; see daemon.log.";
    const SET_ASIDE_AT = Date.UTC(2026, 9, 16, 9, 12, 30);
    const pad = (value: number): string => String(value).padStart(2, "0");
    const local = new Date(SET_ASIDE_AT);
    const setAside = `History: the event history was damaged and set aside at ${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}; a fresh one was started.`;

    const statusLines = async (history: StatusGetOutput["history"]): Promise<string[]> => {
      const output = outputCapture();
      await runCli(
        ["status"],
        output.environmentWith({
          connectAdmin: async () =>
            fakeClient({
              getStatus: () =>
                Promise.resolve({
                  ...EMPTY_STATUS,
                  ...(history === undefined ? {} : { history }),
                } as StatusGetOutput),
            }),
        }),
      );
      return output.stdout.trimEnd().split("\n");
    };

    it("prints the not-written line when writing is false, the set-aside line with the local time when setAsideAt is set, both when both hold, and neither otherwise", async () => {
      const healthy = await statusLines({ opened: true, writing: true });
      const notWritten = await statusLines({ opened: false, writing: false });
      const aside = await statusLines({ opened: true, setAsideAt: SET_ASIDE_AT, writing: true });
      const both = await statusLines({ opened: true, setAsideAt: SET_ASIDE_AT, writing: false });

      expect(healthy.filter((line) => line.startsWith("History:"))).toEqual([]);
      expect(notWritten.filter((line) => line.startsWith("History:"))).toEqual([NOT_WRITTEN]);
      expect(aside.filter((line) => line.startsWith("History:"))).toEqual([setAside]);
      expect(both.filter((line) => line.startsWith("History:")).sort()).toEqual(
        [NOT_WRITTEN, setAside].sort(),
      );
    });

    it("prints the rebuilt line with the local time when rebuiltAt is set and the could-not-rebuild line when rebuildFailed is set, and neither otherwise", async () => {
      const rebuiltLine = `History: figures were rebuilt from the event history at ${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}.`;
      const failedLine = "History: figures could not be rebuilt; see daemon.log.";
      const plain = await statusLines({ opened: true, writing: true });
      const rebuilt = await statusLines({ opened: true, rebuiltAt: SET_ASIDE_AT, writing: true });
      const failed = await statusLines({ opened: true, rebuildFailed: true, writing: true });

      expect(plain.filter((line) => line.startsWith("History:"))).toEqual([]);
      expect(rebuilt.filter((line) => line.startsWith("History:"))).toEqual([rebuiltLine]);
      expect(failed.filter((line) => line.startsWith("History:"))).toEqual([failedLine]);
    });
  });

  it("prints an install line while one runs and none after", async () => {
    const install = {
      component: "26.4",
      platform: "ios" as const,
      since: 1_000,
      state: "downloading" as const,
      waiters: 1,
    };
    const print = async (installs: StatusGetOutput["installs"]) => {
      const output = outputCapture();
      await runCli(
        ["status"],
        output.environmentWith({
          clock: new FakeClock(43_000),
          connectAdmin: async () =>
            fakeClient({ getStatus: () => Promise.resolve({ ...EMPTY_STATUS, installs }) }),
        }),
      );
      return output.stdout;
    };

    expect(await print([install])).toContain("Install ios 26.4: downloading for 42s, 1 waiter\n");
    expect(await print([])).not.toContain("Install ");
  });

  it("prints an install whose start is ahead of this machine's clock as 0s old, not a negative age", async () => {
    const output = outputCapture();
    const install = {
      component: "26.4",
      platform: "ios" as const,
      since: 5_000,
      state: "waiting" as const,
      waiters: 1,
    };
    await runCli(
      ["status"],
      output.environmentWith({
        clock: new FakeClock(1_000),
        connectAdmin: async () =>
          fakeClient({
            getStatus: () => Promise.resolve({ ...EMPTY_STATUS, installs: [install] }),
          }),
      }),
    );

    expect(output.stdout).toContain("Install ios 26.4: waiting for 0s, 1 waiter\n");
  });

  it("prints a gateway's installs once each, naming the worker, not again under the worker", async () => {
    const output = outputCapture();
    const install = {
      component: "35",
      platform: "android" as const,
      since: 0,
      state: "waiting" as const,
      waiters: 3,
    };
    const status: StatusGetOutput = {
      ...EMPTY_STATUS,
      daemon: {
        health: "running",
        mode: "gateway",
        version: "0.0.0-test",
        update: null,
        lastUpdateFailure: null,
        latestVersion: null,
      },
      installs: [{ ...install, workerId: "wrk_1" }],
      workers: [
        {
          catalog: [],
          connection: "connected",
          devices: [],
          drained: false,
          id: "wrk_1",
          installs: [install],
          lastSeenAt: 1,
          leases: [],
        },
      ],
    };
    const environment = output.environmentWith({
      connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
    });

    await runCli(["status"], environment);

    expect(output.stdout.match(/Install /g)).toHaveLength(1);
    expect(output.stdout).toContain("Install android 35 on wrk_1: waiting for 0s, 3 waiters\n");
  });

  it("prints a lease's run id after its worker and its label after the run id on the lease line, and the line as before for a lease with neither", async () => {
    const output = outputCapture();
    const lease = {
      deviceId: "dev_1",
      grantedAt: 100,
      idChosenByRequester: false,
      lastRenewedAt: 200,
      ownerId: "tok_1",
      requesterId: "ci-job-42",
      ttlDeadline: 900_000,
      ttlMs: 900_000,
    };
    const status: StatusGetOutput = {
      ...EMPTY_STATUS,
      leases: [
        { ...lease, id: "lse_run", runId: "123-1", workerId: "w1" },
        { ...lease, id: "lse_local", runId: "123-1" },
        { ...lease, id: "lse_labelled", label: "feature-x", runId: "123-1", workerId: "w1" },
        { ...lease, id: "lse_label_only", label: "feature-x" },
        { ...lease, id: "lse_escaped", label: "a\u001b[31mb" },
        { ...lease, id: "lse_plain" },
      ],
    };

    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    expect(output.stdout).toContain(
      "Lease lse_run: ci-job-42 on w1, run 123-1 since 100, last renewed 200\n",
    );
    expect(output.stdout).toContain(
      "Lease lse_local: ci-job-42, run 123-1 since 100, last renewed 200\n",
    );
    expect(output.stdout).toContain(
      "Lease lse_labelled: ci-job-42 on w1, run 123-1, label feature-x since 100, last renewed 200\n",
    );
    expect(output.stdout).toContain(
      "Lease lse_label_only: ci-job-42, label feature-x since 100, last renewed 200\n",
    );
    expect(output.stdout).toContain(
      "Lease lse_escaped: ci-job-42, label a\\u001b[31mb since 100, last renewed 200\n",
    );
    expect(output.stdout).not.toContain("\u001b");
    expect(output.stdout).toContain("Lease lse_plain: ci-job-42 since 100, last renewed 200\n");
  });

  it("prints when a lease was last used, that it is in use, and when it ends idle, each only when the lease has it, in status, status --json and list --leases", async () => {
    const output = outputCapture();
    const lease = {
      deviceId: "dev_1",
      grantedAt: 100,
      idChosenByRequester: false,
      lastRenewedAt: 200,
      ownerId: "tok_1",
      requesterId: "ci-job-42",
      ttlDeadline: 900_000,
      ttlMs: 900_000,
    };
    const status: StatusGetOutput = {
      ...EMPTY_STATUS,
      leases: [
        { ...lease, id: "lse_used", lastUsedAt: 300, idleDeadline: 1_800_300 },
        { ...lease, id: "lse_never", idleDeadline: 1_800_100 },
        { ...lease, id: "lse_busy", lastUsedAt: 300, inUse: true },
        { ...lease, id: "lse_off" },
      ],
    };

    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    expect(output.stdout).toContain(
      "Lease lse_used: ci-job-42 since 100, last renewed 200, last used 300, idle end 1800300\n",
    );
    expect(output.stdout).toContain(
      "Lease lse_never: ci-job-42 since 100, last renewed 200, idle end 1800100\n",
    );
    expect(output.stdout).toContain(
      "Lease lse_busy: ci-job-42 since 100, last renewed 200, last used 300, in use\n",
    );
    expect(output.stdout).toContain("Lease lse_off: ci-job-42 since 100, last renewed 200\n");

    const asJson = outputCapture();
    await runCli(
      ["status", "--json"],
      asJson.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );
    expect(JSON.parse(asJson.stdout).leases).toEqual(status.leases);

    const listed = outputCapture();
    await runCli(
      ["list", "--leases"],
      listed.environmentWith({
        connectAdmin: async () =>
          fakeClient({ list: () => Promise.resolve(status.leases as never) }),
      }),
    );
    expect(JSON.parse(listed.stdout)).toEqual(status.leases);
  });

  it("prints each device's mode and whether it serves a request naming no mode", async () => {
    const output = outputCapture();
    const spec = {
      physical: false,
      model: "iPhone 17",
      osVersion: "26.0",
      platform: "ios" as const,
    };
    const status: StatusGetOutput = {
      ...EMPTY_STATUS,
      devices: [
        {
          physical: false,
          id: "dev_slim",
          mode: "slim",
          servesDefaultMode: false,
          spec,
          state: "ready",
        },
        {
          physical: false,
          id: "dev_full",
          mode: "full",
          servesDefaultMode: true,
          spec,
          state: "leased",
        },
        {
          physical: false,
          id: "dev_copy",
          mode: "full",
          servesDefaultMode: true,
          spec: { ...spec, baseline: { name: "checkout", version: 2 } },
          state: "leased",
        },
      ],
    };
    const environment = output.environmentWith({
      connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
    });

    await runCli(["status"], environment);

    expect(output.stdout).toContain("Device dev_slim: ready, mode slim, serves default mode: no\n");
    expect(output.stdout).toContain(
      "Device dev_full: leased, mode full, serves default mode: yes\n",
    );
    expect(output.stdout).toContain(
      "Device dev_copy: leased, mode full, serves default mode: yes, baseline checkout v2\n",
    );
  });

  it("ends a device line with its CPU figures beside the marks it has today", async () => {
    const spec = {
      physical: false,
      model: "iPhone 17",
      osVersion: "26.0",
      platform: "ios",
    } as const;
    const device = {
      physical: false,
      id: "dev_1",
      mode: "full",
      servesDefaultMode: true,
      spec,
      state: "leased",
    } as const;
    const cases = [
      [
        { cpu: { cores: 1.3, firstMinuteSeconds: 95.2 } },
        "(CPU 1.3 cores, first minute 95 CPU-seconds)",
      ],
      [{ cpu: { cores: 1.3 } }, "(CPU 1.3 cores)"],
      [{ cpu: { firstMinuteSeconds: 95.2 } }, "(first minute 95 CPU-seconds)"],
      [{ cpu: { cores: 0.04 } }, "(CPU 0.0 cores)"],
      [
        { cpu: { cores: 1.3, firstMinuteSeconds: 95.2 }, foreignStateDetectedAt: 5 },
        "(foreign state change, CPU 1.3 cores, first minute 95 CPU-seconds)",
      ],
      [
        { workerId: "mac-1", cpu: { cores: 1.3 } },
        "on mac-1: leased, mode full, serves default mode: yes (CPU 1.3 cores)",
      ],
      [{ cpu: { cores: 1.3 }, stalled: true }, "(stalled, CPU 1.3 cores)"],
      [{}, "serves default mode: yes\n"],
    ] as const;
    for (const [extra, expected] of cases) {
      const output = outputCapture();
      const status: StatusGetOutput = { ...EMPTY_STATUS, devices: [{ ...device, ...extra }] };
      await runCli(
        ["status"],
        output.environmentWith({
          connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
        }),
      );
      expect(output.stdout, expected).toContain(expected);
      if (Object.keys(extra).length === 0) expect(output.stdout).not.toContain("CPU");
    }
  });

  it("prints the RAM budget, marked over limit when over, and no RAM line when the daemon reports none", async () => {
    type RamBudget = NonNullable<NonNullable<StatusGetOutput["capacity"]>["ramBudget"]>;
    const statusWith = (ramBudget?: RamBudget) => {
      const status: StatusGetOutput = {
        ...EMPTY_STATUS,
        capacity: { ...EMPTY_STATUS.capacity, ...(ramBudget === undefined ? {} : { ramBudget }) },
      };
      return status;
    };
    const print = async (status: StatusGetOutput) => {
      const output = outputCapture();
      await runCli(
        ["status"],
        output.environmentWith({
          connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
        }),
      );
      return output.stdout;
    };
    const gib = 1024 ** 3;

    expect(
      await print(statusWith({ limitBytes: 12 * gib, overLimit: false, usedBytes: 4.5 * gib })),
    ).toContain("RAM budget: 4.50 GiB/12.00 GiB used\n");
    expect(
      await print(statusWith({ limitBytes: 12 * gib, overLimit: true, usedBytes: 13 * gib })),
    ).toContain("RAM budget: 13.00 GiB/12.00 GiB used (over limit)\n");
    expect(await print(statusWith())).not.toContain("RAM");
  });

  it("prints, per platform, whether the worker is at its RAM budget, after any over-limit mark", async () => {
    const status: StatusGetOutput = {
      ...EMPTY_STATUS,
      capacity: {
        ...EMPTY_STATUS.capacity,
        android: { ...EMPTY_STATUS.capacity.android, atRamBudget: false },
        ios: { ...EMPTY_STATUS.capacity.ios, atRamBudget: true, overLimit: true },
      },
    };
    const output = outputCapture();

    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    const lines = output.stdout.split("\n");
    expect(lines).toContain(
      "Capacity ios: managed 0/1, running 0 + 0 reserved/1, warm 0 (over limit) (at RAM budget)",
    );
    expect(lines).toContain("Capacity android: managed 0/1, running 0 + 0 reserved/1, warm 0");
  });

  it("simlock status prints a physical device as physical and its class, with today's markers, and a simulator's line as before", async () => {
    const status: StatusGetOutput = {
      ...EMPTY_STATUS,
      devices: [
        {
          class: "phone",
          id: "dev_p1",
          physical: true,
          servesDefaultMode: false,
          spec: { model: "iPhone 15 Pro", osVersion: "18.4", physical: true, platform: "ios" },
          state: "ready",
        },
        {
          class: "tablet",
          id: "dev_p2",
          physical: true,
          servesDefaultMode: false,
          spec: { model: "iPad Pro", osVersion: "18.4", physical: true, platform: "ios" },
          state: "quarantined",
          quarantineAttempts: 1,
          workerId: "wrk_1",
        },
        {
          id: "dev_v1",
          mode: "full",
          physical: false,
          servesDefaultMode: true,
          spec: { model: "iPhone 16", osVersion: "18.4", physical: false, platform: "ios" },
          state: "ready",
        },
      ],
    };
    const output = outputCapture();

    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    const lines = output.stdout.split("\n");
    expect(lines).toContain("Device dev_p1: ready, physical phone");
    expect(lines).toContain("Device dev_p2 on wrk_1: quarantined, physical tablet (purge retry 1)");
    expect(lines).toContain("Device dev_v1: ready, mode full, serves default mode: yes");
  });

  it("status ends a quarantined device's marker with ; and the cause for each kind, and prints today's marker when there is no cause", async () => {
    const quarantined = (
      id: string,
      quarantineCause?: Record<string, unknown>,
    ): Record<string, unknown> => ({
      id,
      mode: "full",
      physical: false,
      quarantineAttempts: 1,
      quarantineNextRetryAt: 1_760_619_150_000,
      servesDefaultMode: true,
      spec: { model: "iPhone 16", osVersion: "18.4", physical: false, platform: "ios" },
      state: "quarantined",
      ...(quarantineCause === undefined ? {} : { quarantineCause }),
    });
    const status = {
      ...EMPTY_STATUS,
      devices: [
        quarantined("dev_purge", {
          kind: "purge-failed",
          message: "DriverCrashError: simctl erase exited 164, then stalled",
        }),
        quarantined("dev_shutdown", {
          kind: "shutdown-failed",
          message: "Error: shutdown exploded",
        }),
        quarantined("dev_delete", { kind: "delete-failed", message: "Error: delete exploded" }),
        quarantined("dev_prov", { kind: "stalled", stalledState: "provisioning" }),
        quarantined("dev_recl", { kind: "stalled", stalledState: "reclaiming" }),
        quarantined("dev_none"),
      ],
    } as unknown as StatusGetOutput;
    const output = outputCapture();

    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    const lines = output.stdout.split("\n");
    const head =
      "quarantined, mode full, serves default mode: yes (purge retry 1, next retry at 1760619150000";
    expect(lines).toContain(
      `Device dev_purge: ${head}; purge failed: DriverCrashError: simctl erase exited 164, then stalled)`,
    );
    expect(lines).toContain(
      `Device dev_shutdown: ${head}; shutdown failed: Error: shutdown exploded)`,
    );
    expect(lines).toContain(`Device dev_delete: ${head}; delete failed: Error: delete exploded)`);
    expect(lines).toContain(`Device dev_prov: ${head}; stalled while provisioning)`);
    expect(lines).toContain(`Device dev_recl: ${head}; stalled while reclaiming)`);
    expect(lines).toContain(`Device dev_none: ${head})`);
  });

  it("status prints absent (<reason>) as the state of an absent device", async () => {
    const physical = (id: string, state: string, absentReason?: string) => ({
      class: "phone",
      id,
      physical: true,
      servesDefaultMode: false,
      spec: { model: "iPhone 15 Pro", osVersion: "18.4", physical: true, platform: "ios" },
      state,
      ...(absentReason === undefined ? {} : { absentReason }),
    });
    const status = {
      ...EMPTY_STATUS,
      devices: [
        physical("dev_ready", "ready"),
        physical("dev_locked", "absent", "locked"),
        physical("dev_untrusted", "absent", "untrusted"),
        physical("dev_gone", "absent", "not-present"),
      ],
    } as unknown as StatusGetOutput;
    const output = outputCapture();

    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    const lines = output.stdout.split("\n");
    expect(lines).toContain("Device dev_ready: ready, physical phone");
    expect(lines).toContain("Device dev_locked: absent (locked), physical phone");
    expect(lines).toContain("Device dev_untrusted: absent (untrusted), physical phone");
    expect(lines).toContain("Device dev_gone: absent (not-present), physical phone");
  });

  it("status prints a bare state for an absent device with no reason and for a device that is not absent", async () => {
    const physical = (id: string, state: string, absentReason?: string) => ({
      class: "phone",
      id,
      physical: true,
      servesDefaultMode: false,
      spec: { model: "iPhone 15 Pro", osVersion: "18.4", physical: true, platform: "ios" },
      state,
      ...(absentReason === undefined ? {} : { absentReason }),
    });
    const status = {
      ...EMPTY_STATUS,
      devices: [physical("dev_bare", "absent"), physical("dev_stray", "ready", "locked")],
    } as unknown as StatusGetOutput;
    const output = outputCapture();

    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    const lines = output.stdout.split("\n");
    expect(lines).toContain("Device dev_bare: absent, physical phone");
    expect(lines).toContain("Device dev_stray: ready, physical phone");
  });

  it("status appends ', tags a, b' to a physical device's line in the order held, escaped, and nothing for a phone with none or an emulator", async () => {
    const physical = (id: string, tags?: string[], stalled?: true) => ({
      class: "phone",
      id,
      physical: true,
      servesDefaultMode: false,
      spec: { model: "Pixel 8", osVersion: "15", physical: true, platform: "android" },
      state: "ready",
      ...(tags === undefined ? {} : { tags }),
      ...(stalled === undefined ? {} : { stalled }),
    });
    const emulator = {
      id: "dev_emu",
      mode: "slim",
      physical: false,
      servesDefaultMode: true,
      spec: { model: "Pixel 8", osVersion: "35", physical: false, platform: "android" },
      state: "ready",
    };
    const status = {
      ...EMPTY_STATUS,
      devices: [
        physical("dev_two", ["public-net", "eu-west"]),
        physical("dev_none"),
        physical("dev_ctl", ["a\u001b[31mb"]),
        physical("dev_empty", []),
        physical("dev_stalled", ["public-net"], true),
        emulator,
      ],
    } as unknown as StatusGetOutput;
    const output = outputCapture();

    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    const lines = output.stdout.split("\n");
    expect(lines).toContain("Device dev_two: ready, physical phone, tags public-net, eu-west");
    expect(lines).toContain("Device dev_none: ready, physical phone");
    expect(lines).toContain("Device dev_empty: ready, physical phone");
    expect(lines).toContain("Device dev_stalled: ready, physical phone, tags public-net (stalled)");
    expect(lines).toContain("Device dev_emu: ready, mode slim, serves default mode: yes");
    expect(output.stdout).not.toContain("\u001b");
  });

  it("simlock status marks a stalled device", async () => {
    const device = (id: string, extra: object) => ({
      physical: false,
      id,
      mode: "full" as const,
      servesDefaultMode: true,
      spec: { physical: false, model: "iPhone 16", osVersion: "18.4", platform: "ios" as const },
      state: "provisioning" as const,
      ...extra,
    });
    const status: StatusGetOutput = {
      ...EMPTY_STATUS,
      devices: [
        device("dev_stuck", { stalled: true, transitionAgeMs: 120_000 }),
        device("dev_fresh", { transitionAgeMs: 2_000 }),
      ],
    };
    const output = outputCapture();
    await runCli(
      ["status"],
      output.environmentWith({
        connectAdmin: async () => fakeClient({ getStatus: () => Promise.resolve(status) }),
      }),
    );

    expect(output.stdout).toContain(
      "Device dev_stuck: provisioning, mode full, serves default mode: yes (mid-transition 120000ms, stalled)\n",
    );
    expect(output.stdout).toContain(
      "Device dev_fresh: provisioning, mode full, serves default mode: yes (mid-transition 2000ms)\n",
    );
  });
});

describe("CLI: status lists each waiting request, its place and why it waits, as queue-and-capacity.mdx says (#2523)", () => {
  const RUNNING = EMPTY_STATUS.daemon;
  const onWorker: StatusGetOutput = {
    ...EMPTY_STATUS,
    queueDepth: 2,
    waiting: [
      {
        createdAt: 8_000,
        id: "req_ios",
        queuePosition: 1,
        reason: "memory-pressure",
        requesterId: "local-agent",
        spec: { model: "iPhone 16", osVersion: "18.4", platform: "ios" },
        stage: "queued",
      },
      {
        createdAt: 45_000,
        id: "req_android",
        queuePosition: 2,
        reason: "platform-running-limit",
        requesterId: "agent-b",
        spec: { model: "Pixel 8", platform: "android" },
        stage: "queued",
      },
    ],
  };
  const onGateway: StatusGetOutput = {
    ...EMPTY_STATUS,
    daemon: { ...RUNNING, mode: "gateway" },
    queueDepth: 1,
    waiting: [
      {
        createdAt: 43_000,
        id: "req_fleet",
        queuePosition: 1,
        requesterId: "ci",
        spec: { model: "iPhone 16", platform: "ios" },
        stage: "queued",
        workers: [
          { capacityReason: "memory-pressure", reason: "full", workerId: "wrk_a" },
          { reason: "drained", workerId: "wrk_b" },
        ],
      },
    ],
    workers: [
      {
        catalog: [],
        connection: "connected",
        devices: [],
        drained: false,
        id: "wrk_a",
        label: "mac-mini-1",
        lastSeenAt: 1,
        leases: [],
      },
    ],
  };

  async function printed(argv: readonly string[], status: StatusGetOutput): Promise<string> {
    const output = outputCapture();
    const client = async () => fakeClient({ getStatus: () => Promise.resolve(status) });
    await expect(
      runCli(
        [...argv],
        output.environmentWith({
          clock: new FakeClock(50_000),
          connectAdmin: client,
          connectExistingAdmin: client,
          daemonHome: { role: "worker", dataDirectory: "/simlock", gatewayPresent: false },
        }),
      ),
    ).resolves.toBe(0);
    return output.stdout;
  }

  it.each([
    {
      command: "status on a worker",
      argv: ["status"],
      status: onWorker,
      tail:
        "Queue depth: 2\n" +
        "Request req_ios: local-agent, ios iPhone 16 18.4, queued at 1, waiting 42s — full: host memory pressure\n" +
        "Request req_android: agent-b, android Pixel 8, queued at 2, waiting 5s — full: running limit for Android\n",
    },
    {
      command: "daemon status on a worker",
      argv: ["daemon", "status"],
      status: onWorker,
      tail:
        "Queue depth: 2\n" +
        "Request req_ios: local-agent, ios iPhone 16 18.4, queued at 1, waiting 42s — full: host memory pressure\n" +
        "Request req_android: agent-b, android Pixel 8, queued at 2, waiting 5s — full: running limit for Android\n",
    },
    {
      command: "status on a gateway",
      argv: ["status"],
      status: onGateway,
      tail:
        "Queue depth: 1\n" +
        "Request req_fleet: ci, ios iPhone 16, queued at 1, waiting 7s\n" +
        "  mac-mini-1: full: host memory pressure\n" +
        "  wrk_b: drained\n",
    },
  ])(
    "simlock $command ends with one line per waiting request after Queue depth",
    async ({ argv, status, tail }) => {
      const stdout = await printed(argv, status);

      expect(stdout.slice(stdout.indexOf("Queue depth: "))).toBe(tail);
    },
  );

  it("simlock status prints no request line when nothing waits", async () => {
    const stdout = await printed(["status"], { ...EMPTY_STATUS, waiting: [] });

    expect(stdout.slice(stdout.indexOf("Queue depth: "))).toBe("Queue depth: 0\n");
  });
});
