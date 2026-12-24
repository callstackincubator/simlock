import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../ports/clock/index.js";
import { FakeDaemonLauncher, resolveDaemonSocketPath } from "../ports/service/index.js";
import { IpcError, MemoryIpcTransport } from "../ports/link/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { SimlockError } from "../contract/errors/index.js";
import type { LeaseGrant, StatusGetOutput } from "../simlock-client/client.js";
import { runCli } from "./index.js";
import { fakeClient, outputCapture, realCliEnvironmentPorts } from "./test-index.js";

describe("CLI: device add and device remove (ADR 0022 §2)", () => {
  async function runDevice(argv: string[]) {
    const output = outputCapture();
    let connected = false;
    const code = await runCli(
      argv,
      output.environmentWith({
        connectAdmin: async () => {
          connected = true;
          return fakeClient();
        },
      }),
    );
    return { code, connected, stderr: output.stderr, stdout: output.stdout };
  }

  it.each([
    ["an unknown subcommand", ["device", "enroll", "X"]],
    ["two IDs", ["device", "add", "--platform", "ios", "A", "B"]],
    ["--yes, which remove does not take", ["device", "remove", "--yes", "X"]],
    ["no --platform", ["device", "add", "X"]],
  ])("exits 2 with USAGE and contacts nobody for %s", async (_case, argv) => {
    const result = await runDevice(argv);

    expect(result.code).toBe(2);
    expect(result.connected).toBe(false);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "USAGE", message: expect.any(String) },
    });
  });

  it("prints one line for an enrollment, naming the platform's OS, and the JSON with --json", async () => {
    const line = await runDevice(["device", "add", "--platform", "ios", "UDID-1"]);
    const json = await runDevice(["device", "add", "--platform", "android", "SER-1", "--json"]);

    expect(line.stdout).toBe(
      "Enrolled iPhone 15 Pro (iOS 18.4) as UDID-1, 2 user apps recorded.\n",
    );
    expect(JSON.parse(json.stdout)).toMatchObject({ driverDeviceId: "SER-1", platform: "android" });
  });

  it("prints the phone's tags before the final period of the enrollment line, and nothing for a phone with none", async () => {
    const lineFor = async (tags: string[]) => {
      const output = outputCapture();
      await runCli(
        ["device", "add", "--platform", "android", "SER-1"],
        output.environmentWith({
          connectAdmin: async () => ({
            ...fakeClient(),
            addDevice: async (input) => ({ ...(await fakeClient().addDevice(input)), tags }),
          }),
        }),
      );
      return output.stdout;
    };

    expect(await lineFor(["public-net", "eu-west"])).toBe(
      "Enrolled iPhone 15 Pro (Android 18.4) as SER-1, 2 user apps recorded, tags public-net, eu-west.\n",
    );
    expect(await lineFor([])).toBe(
      "Enrolled iPhone 15 Pro (Android 18.4) as SER-1, 2 user apps recorded.\n",
    );
  });

  it("prints the phones plugged in with no record one per line, an empty line, an unreadable platform's line after them, and the answer with --json", async () => {
    const answers = [
      {
        argv: ["device", "attached"],
        answer: {
          phones: [
            { id: "00008110-001A2B3C4D5E", platform: "ios" as const },
            { id: "R5CT1234ABC", platform: "android" as const },
          ],
          unreadable: [],
        },
        stdout: "ios      00008110-001A2B3C4D5E\nandroid  R5CT1234ABC\n",
      },
      {
        argv: ["device", "attached"],
        answer: {
          phones: [],
          unreadable: [
            {
              message: "could not read the device list (adb devices -l)",
              platform: "android" as const,
            },
          ],
        },
        stdout:
          "No phone without a record is plugged in.\nandroid: could not list phones: could not read the device list (adb devices -l)\n",
      },
      {
        argv: ["device", "attached"],
        answer: {
          phones: [{ id: "R5CT\u001b[31m1", platform: "android" as const }],
          unreadable: [{ message: "x\u001b[31my", platform: "ios" as const }],
        },
        stdout: "android  R5CT\\u001b[31m1\nios: could not list phones: x\\u001b[31my\n",
      },
    ];

    for (const { argv, answer, stdout } of answers) {
      const output = outputCapture();
      const code = await runCli(
        argv,
        output.environmentWith({
          connectAdmin: async () => ({
            ...fakeClient(),
            listAttachedPhones: () => Promise.resolve(answer),
          }),
        }),
      );

      expect(code).toBe(0);
      expect(output.stdout).toBe(stdout);
    }

    const json = await runDevice(["device", "attached", "--json"]);
    expect(json.stdout).toBe(
      '{"phones":[{"id":"00008110-001A2B3C4D5E","platform":"ios"},{"id":"R5CT1234ABC","platform":"android"}],"unreadable":[]}\n',
    );
  });

  it("sends --tags as the list of names in the order given, and none when the flag is absent", async () => {
    const sent: unknown[] = [];
    for (const extra of [["--tags", "public-net,eu-west"], ["--tags", "public-net"], []]) {
      const output = outputCapture();
      await runCli(
        ["device", "add", "--platform", "android", ...extra, "SER-1"],
        output.environmentWith({
          connectAdmin: async () => ({
            ...fakeClient(),
            addDevice: (input) => {
              sent.push(input);
              return fakeClient().addDevice(input);
            },
          }),
        }),
      );
    }

    expect(sent).toEqual([
      { id: "SER-1", platform: "android", tags: ["public-net", "eu-west"] },
      { id: "SER-1", platform: "android", tags: ["public-net"] },
      { id: "SER-1", platform: "android" },
    ]);
  });

  it.each([
    ["device", ["device"]],
    ["device --help", ["device", "--help"]],
    ["device -h", ["device", "-h"]],
    ["device add --help", ["device", "add", "--help"]],
    ["device remove -h", ["device", "remove", "-h"]],
    ["device attached --help", ["device", "attached", "--help"]],
    ["device allow-camera --help", ["device", "allow-camera", "--help"]],
  ])("prints the usage and contacts nobody for %s", async (_case, argv) => {
    const result = await runDevice(argv);

    expect(result.code).toBe(0);
    expect(result.connected).toBe(false);
    expect(result.stdout).toBe(
      "Usage: simlock device add --platform <ios|android> [--tags <a,b>] <id> [--json]\n" +
        "       simlock device tag <id> [<a,b>] [--json]\n" +
        "       simlock device remove <id> [--json]\n" +
        "       simlock device attached [--json]\n" +
        "       simlock device allow-camera [--json]\n",
    );
  });

  it("says what is wrong with a usage error, and refuses --platform on remove", async () => {
    const messages = async (argv: string[]) => {
      const result = await runDevice(argv);
      expect(result.code).toBe(2);
      return (JSON.parse(result.stderr) as { error: { message: string } }).error.message;
    };

    expect(await messages(["device", "enroll", "X"])).toContain("Unknown device command: enroll");
    expect(await messages(["device", "add", "--platform", "ios"])).toContain(
      "device add takes exactly one <id>",
    );
    expect(await messages(["device", "remove", "A", "B"])).toContain(
      "device remove takes exactly one <id>",
    );
    expect(await messages(["device", "add", "--platform", "windows", "X"])).toContain(
      "device add needs --platform ios or --platform android",
    );
    expect(await messages(["device", "remove", "--platform", "ios", "X"])).toContain(
      "Unknown option '--platform'",
    );
    expect(await messages(["device", "attached", "X"])).toContain("device attached takes no <id>");
  });

  it("closes the connection after an enrollment, a removal and a list of attached phones", async () => {
    const closed: string[] = [];
    for (const argv of [
      ["device", "add", "--platform", "ios", "U"],
      ["device", "remove", "U"],
      ["device", "attached"],
    ]) {
      const output = outputCapture();
      await runCli(
        argv,
        output.environmentWith({
          connectAdmin: async () => ({
            ...fakeClient(),
            close: () => {
              closed.push(argv[1] ?? "");
              return Promise.resolve();
            },
          }),
        }),
      );
    }

    expect(closed).toEqual(["add", "remove", "attached"]);
  });

  it("says again for a re-enrollment, one user app in the singular, and the Android OS name", async () => {
    const output = outputCapture();
    await runCli(
      ["device", "add", "--platform", "android", "SER-1"],
      output.environmentWith({
        connectAdmin: async () => ({
          ...fakeClient(),
          addDevice: () =>
            Promise.resolve({
              appCount: 1,
              class: "tablet" as const,
              driverDeviceId: "SER-1",
              id: "dev_1",
              model: "Pixel Tablet",
              osVersion: "15",
              platform: "android" as const,
              reenrolled: true,
              tags: [],
            }),
        }),
      }),
    );

    expect(output.stdout).toBe(
      "Enrolled Pixel Tablet (Android 15) as SER-1 again, 1 user app recorded.\n",
    );
  });

  it("device tag sends the names in order and prints the phone's tags escaped, none as no tags, and the output with --json", async () => {
    const run = async (argv: string[]) => {
      const sent: unknown[] = [];
      const output = outputCapture();
      const code = await runCli(
        ["device", "tag", ...argv],
        output.environmentWith({
          connectAdmin: async () => ({
            ...fakeClient(),
            tagDevice: (input) => {
              sent.push(input);
              return fakeClient().tagDevice(input);
            },
          }),
        }),
      );
      return { code, sent, stdout: output.stdout };
    };

    const two = await run(["dev_1", "public-net,eu-west"]);
    const none = await run(["dev_1"]);
    const json = await run(["dev_1", "public-net", "--json"]);
    const control = await run(["dev_1", "a\u001b[31mb"]);

    expect(two).toEqual({
      code: 0,
      sent: [{ id: "dev_1", tags: ["public-net", "eu-west"] }],
      stdout: "dev_1: tags public-net, eu-west\n",
    });
    expect(none).toEqual({
      code: 0,
      sent: [{ id: "dev_1", tags: [] }],
      stdout: "dev_1: no tags\n",
    });
    expect(JSON.parse(json.stdout)).toEqual({ id: "dev_1", tags: ["public-net"] });
    expect(control.stdout).not.toContain("\u001b");
    expect(control.stdout).toContain("tags a");
  });

  it("prints the operation's output for remove with --json", async () => {
    const result = await runDevice(["device", "remove", "UDID-1", "--json"]);

    expect(JSON.parse(result.stdout)).toEqual({ driverDeviceId: "UDID-1", id: "UDID-1" });
  });

  it("prints one line for a removal, with no confirmation", async () => {
    const result = await runDevice(["device", "remove", "UDID-1"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "Removed UDID-1. It is no longer enrolled; nothing on the device changed.\n",
    );
  });
});

describe("CLI: component remove (ADR 0010 §8)", () => {
  function removingClient(asked: unknown[]) {
    return fakeClient({
      removeComponent: async (input) => {
        asked.push(input);
        return {
          outcome: input.dryRun === true ? "would-remove" : "removed",
          platform: input.platform,
          sizeBytes: 7_000_000_000,
          version: input.version,
        };
      },
    });
  }

  it("removes with --yes and prints the daemon's answer as one JSON line on stdout", async () => {
    const output = outputCapture();
    const asked: unknown[] = [];

    await expect(
      runCli(
        ["component", "remove", "ios", "26.4", "--yes"],
        output.environmentWith({
          confirm: async () => {
            throw new Error("--yes must not ask");
          },
          connectAdmin: async () => removingClient(asked),
        }),
      ),
    ).resolves.toBe(0);

    expect(asked).toEqual([{ platform: "ios", version: "26.4" }]);
    expect(output.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(output.stdout)).toEqual({
      outcome: "removed",
      platform: "ios",
      sizeBytes: 7_000_000_000,
      version: "26.4",
    });
  });

  it("asks for confirmation without --yes, and removes once it is given", async () => {
    const output = outputCapture();
    const asked: unknown[] = [];
    const questions: string[] = [];

    await expect(
      runCli(
        ["component", "remove", "android", "35"],
        output.environmentWith({
          confirm: async (question) => {
            questions.push(question);
            return true;
          },
          connectAdmin: async () => removingClient(asked),
        }),
      ),
    ).resolves.toBe(0);

    expect(questions).toEqual(["Remove android 35? [y/N] "]);
    expect(asked).toEqual([{ platform: "android", version: "35" }]);
  });

  it.each([
    ["declined", async () => false],
    // why: No terminal to ask on: the CLI's own `confirmTerminal` is not installed, so this is the
    // no-terminal case rather than the default.
    ["unavailable", undefined],
  ] as const)(
    "refuses without --yes when confirmation is %s, and contacts nobody",
    async (_case, confirm) => {
      const output = outputCapture();
      let connected = false;

      await expect(
        runCli(
          ["component", "remove", "ios", "26.4"],
          output.environmentWith({
            ...(confirm === undefined ? { confirm: undefined } : { confirm }),
            connectAdmin: async () => {
              connected = true;
              return fakeClient();
            },
          }),
        ),
      ).resolves.toBe(2);

      expect(connected).toBe(false);
      expect(JSON.parse(output.stderr)).toEqual({
        error: { code: "USAGE", message: expect.stringContaining("--yes") },
      });
    },
  );

  it("does not ask under --dry-run, and asks the daemon for a dry run", async () => {
    const output = outputCapture();
    const asked: unknown[] = [];

    await expect(
      runCli(
        ["component", "remove", "ios", "26.4", "--dry-run"],
        output.environmentWith({
          confirm: async () => {
            throw new Error("--dry-run must not ask");
          },
          connectAdmin: async () => removingClient(asked),
        }),
      ),
    ).resolves.toBe(0);

    expect(asked).toEqual([{ dryRun: true, platform: "ios", version: "26.4" }]);
    expect(JSON.parse(output.stdout)).toMatchObject({ outcome: "would-remove" });
  });

  it.each([
    ["COMPONENT_NOT_OWNED", {}, 12],
    ["COMPONENT_IN_USE", { devices: 1, foreignDevices: 2 }, 12],
    ["COMPONENT_BUSY", {}, 11],
  ] as const)(
    "exits with the table's code when the daemon refuses with %s",
    async (code, details, exit) => {
      const output = outputCapture();
      const client = fakeClient({
        removeComponent: () =>
          Promise.reject(new SimlockError(code, "domain", "refused", details as never)),
      });

      await expect(
        runCli(
          ["component", "remove", "ios", "26.4", "--yes"],
          output.environmentWith({ connectAdmin: async () => client }),
        ),
      ).resolves.toBe(exit);
      expect(output.stdout).toBe("");
      expect(JSON.parse(output.stderr.trim().split("\n").at(-1) ?? "")).toMatchObject({
        error: { code },
      });
    },
  );

  it.each([
    ["no version", ["component", "remove", "ios"]],
    ["an unknown platform", ["component", "remove", "tvos", "1.0", "--yes"]],
    ["an extra argument", ["component", "remove", "ios", "26.4", "extra", "--yes"]],
  ])("exits 2 with USAGE for %s, without asking the daemon", async (_label, argv) => {
    const output = outputCapture();
    let connected = false;

    await expect(
      runCli(
        argv,
        output.environmentWith({
          connectAdmin: async () => {
            connected = true;
            return fakeClient();
          },
        }),
      ),
    ).resolves.toBe(2);
    expect(connected).toBe(false);
  });
});

describe("CLI: config set validates with the real config loader (ADR 0003 §11, B9)", () => {
  it.each([
    ["an unknown key", "capacty.limits.ios.maxDevices", "2"],
    ["a key missing the Ms suffix", "lease.defaultTtl", "60000"],
  ])(
    "rejects %s instead of silently dropping it or validating clean",
    async (_name, key, value) => {
      const output = outputCapture(realCliEnvironmentPorts());
      let wrote = false;
      const exitCode = await runCli(
        ["config", "set", key, value],
        output.environmentWith({
          readConfigFile: async () => ({}),
          writeConfigFile: async () => {
            wrote = true;
          },
        }),
      );
      expect(exitCode).toBe(2);
      expect(wrote).toBe(false);
      expect(JSON.parse(output.stderr).error.code).toBe("USAGE");
    },
  );

  it.each([
    ["ios.simulator.audio", "false", "loud"],
    ["android.emulator.headless", "true", "yes"],
    ["android.emulator.cores", "2", "abc"],
  ])(
    "writes a good value of %s, a key its driver declares, and refuses a bad one naming the key",
    async (key, good, bad) => {
      const run = async (value: string) => {
        const output = outputCapture(realCliEnvironmentPorts());
        let wrote = false;
        const exitCode = await runCli(
          ["config", "set", key, value],
          output.environmentWith({
            readConfigFile: async () => ({}),
            writeConfigFile: async () => {
              wrote = true;
            },
          }),
        );
        return { exitCode, stderr: output.stderr, wrote };
      };

      const accepted = await run(good);
      const refused = await run(bad);

      expect([accepted.exitCode, accepted.wrote]).toEqual([0, true]);
      expect([refused.exitCode, refused.wrote]).toEqual([2, false]);
      expect(refused.stderr).toContain(key);
    },
  );

  it("config set writes ios.modes as a non-empty list of slim and full each once, and refuses anything else, or a set ios.defaultMode the list leaves out, with the message and exit 2", async () => {
    const run = async (key: string, value: string, existing: Record<string, unknown> = {}) => {
      const output = outputCapture(realCliEnvironmentPorts());
      let written: Record<string, unknown> | undefined;
      const exitCode = await runCli(
        ["config", "set", key, value],
        output.environmentWith({
          readConfigFile: async () => structuredClone(existing),
          writeConfigFile: async (contents) => {
            written = contents;
          },
        }),
      );
      return { exitCode, stderr: output.stderr, written };
    };
    const shape =
      'Invalid config value for "ios.modes": expected a non-empty list of "slim" and "full", each once';

    for (const value of ['["slim"]', '["full"]', '["slim","full"]']) {
      const accepted = await run("ios.modes", value);
      expect([value, accepted.exitCode]).toEqual([value, 0]);
      expect(accepted.written).toEqual({ ios: { modes: JSON.parse(value) } });
    }
    for (const value of ["[]", '["slim","slim"]', '["fast"]', "slim"]) {
      const refused = await run("ios.modes", value);
      expect([value, refused.exitCode, refused.written]).toEqual([value, 2, undefined]);
      expect(JSON.parse(refused.stderr).error.message, value).toContain(shape);
    }
    const unlisted = await run("ios.modes", '["slim"]', { ios: { defaultMode: "full" } });
    expect([unlisted.exitCode, unlisted.written]).toEqual([2, undefined]);
    expect(JSON.parse(unlisted.stderr).error.message).toContain(
      'Invalid config value for "ios.defaultMode": expected a mode ios.modes lists',
    );
    const listed = await run("ios.modes", '["slim"]', { ios: { defaultMode: "slim" } });
    expect([listed.exitCode, listed.written]).toEqual([
      0,
      { ios: { defaultMode: "slim", modes: ["slim"] } },
    ]);
    const android = await run("android.modes", '["full"]');
    expect([android.exitCode, android.written]).toEqual([2, undefined]);
    expect(JSON.parse(android.stderr).error.message).toContain(
      'Unknown config key: "android.modes"',
    );
  });

  it("--gateway config set validates against the gateway's rules, not the worker's", async () => {
    const gatewayHome = {
      role: "gateway",
      dataDirectory: "/simlock/gateway",
      gatewayPresent: true,
    } as const;
    const output = outputCapture({ ...realCliEnvironmentPorts(), daemonHome: gatewayHome });
    let wrote = false;
    const exitCode = await runCli(
      ["--gateway", "config", "set", "http.enabled", "false"],
      output.environmentWith({
        readConfigFile: async () => ({}),
        writeConfigFile: async () => {
          wrote = true;
        },
      }),
    );
    expect(exitCode).toBe(2);
    expect(wrote).toBe(false);
    expect(output.stderr).toContain("http.enabled");
  });

  it("--gateway daemon start refuses a config.json that fails gateway validation with exit 2 and USAGE, before any launch", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/simlock/gateway");
    await filesystem.writeFileAtomic(
      "/simlock/gateway/config.json",
      JSON.stringify({ http: { enabled: false } }),
    );
    const launcher = new FakeDaemonLauncher();
    const output = outputCapture({
      ...realCliEnvironmentPorts(filesystem),
      daemonHome: { role: "gateway", dataDirectory: "/simlock/gateway", gatewayPresent: true },
      launcher,
    });
    const exitCode = await runCli(
      ["--gateway", "daemon", "start", "--token", "probe"],
      output.environmentWith(),
    );
    expect(exitCode).toBe(2);
    expect(launcher.launches).toBe(0);
    expect(JSON.parse(output.stderr).error).toEqual({
      code: "USAGE",
      message:
        'Invalid config value for "http.enabled": expected true in gateway mode (a gateway is reached over HTTP)',
    });
  });

  describe("a joined worker's own HTTP listener (#811)", () => {
    const joined = { url: "wss://fleet.example", token: "join-secret" };
    const homeWithGateway = {
      role: "worker",
      dataDirectory: "/simlock",
      gatewayPresent: true,
    } as const;

    async function workerFiles(contents: unknown) {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp("/simlock");
      await filesystem.writeFileAtomic("/simlock/config.json", JSON.stringify(contents));
      return filesystem;
    }

    it.each([
      [
        "enabling HTTP on a joined worker",
        ["http.enabled", "true"],
        { gateway: joined },
        'Invalid config after setting http.enabled: Invalid config value for "http.enabled": expected false when gateway.url is set (joined workers are reached through the gateway)',
      ],
      [
        "adding the gateway object to a standalone worker with HTTP on",
        ["gateway", JSON.stringify(joined)],
        { http: { enabled: true } },
        'Invalid config after setting gateway: Invalid config value for "http.enabled": expected false when gateway.url is set (joined workers are reached through the gateway)',
      ],
    ] as const)(
      "refuses a config set that creates the conflict with exit 2, USAGE and the file untouched: %s",
      async (_name, [key, value], contents, message) => {
        const filesystem = await workerFiles(contents);
        const before = await filesystem.readFile("/simlock/config.json");
        const output = outputCapture({
          ...realCliEnvironmentPorts(filesystem),
          daemonHome: homeWithGateway,
        });
        const exitCode = await runCli(
          ["--local", "config", "set", key, value],
          output.environmentWith(),
        );
        expect(exitCode).toBe(2);
        expect(JSON.parse(output.stderr).error).toMatchObject({ code: "USAGE", message });
        expect(await filesystem.readFile("/simlock/config.json")).toBe(before);
      },
    );

    it("repairs a conflicting file with config set http.enabled false and prints the restart notice", async () => {
      const filesystem = await workerFiles({ gateway: joined, http: { enabled: true } });
      const output = outputCapture({
        ...realCliEnvironmentPorts(filesystem),
        daemonHome: homeWithGateway,
      });
      const exitCode = await runCli(
        ["--local", "config", "set", "http.enabled", "false"],
        output.environmentWith(),
      );
      expect(exitCode).toBe(0);
      expect(output.stdout).toBe(
        `Updated http.enabled in ${join("/simlock", "config.json")}; takes effect on daemon restart.\n`,
      );
      expect(JSON.parse(await filesystem.readFile("/simlock/config.json"))).toMatchObject({
        http: { enabled: false },
      });
    });

    it("--local daemon start with no daemon listening refuses a joined worker's HTTP conflict with exit 2 and USAGE, before any launch", async () => {
      const filesystem = await workerFiles({
        gateway: { url: "ws://127.0.0.1:1", token: "join-secret" },
        http: { enabled: true },
      });
      // why: a launcher that exits at once, so a start that wrongly launches fails the launches assertion instead of waiting out the test.
      const launcher = new FakeDaemonLauncher(undefined, { exit: { code: 1, signal: null } });
      const output = outputCapture({
        ...realCliEnvironmentPorts(filesystem),
        daemonHome: homeWithGateway,
        launcher,
      });
      const exitCode = await runCli(["--local", "daemon", "start"], output.environmentWith());
      expect(exitCode).toBe(2);
      expect(launcher.launches).toBe(0);
      expect(JSON.parse(output.stderr).error).toEqual({
        code: "USAGE",
        message:
          'Invalid config value for "http.enabled": expected false when gateway.url is set (joined workers are reached through the gateway)',
      });
    });
  });

  it("still writes a genuinely valid key", async () => {
    const output = outputCapture(realCliEnvironmentPorts());
    let written: Record<string, unknown> | undefined;
    const exitCode = await runCli(
      // why: Comfortably under the default `lease.maxTtlMs` (4h), so this doesn't also trip the
      // TTL pair rule -- this test is only about the key itself validating clean.
      ["config", "set", "lease.defaultTtlMs", "2400000"],
      output.environmentWith({
        readConfigFile: async () => ({}),
        writeConfigFile: async (contents) => {
          written = contents;
        },
      }),
    );
    expect(exitCode).toBe(0);
    expect(written).toEqual({ lease: { defaultTtlMs: 2400000 } });
  });

  it.each(["teamId", "bundleId", "provisioningProfile", "signingIdentity"])(
    "simlock config set capabilities.agent-device.ios.%s stores a non-empty string and refuses an empty string or a number with the usage error",
    async (key) => {
      const path = `capabilities.agent-device.ios.${key}`;
      const set = async (value: string) => {
        const output = outputCapture(realCliEnvironmentPorts());
        let written: Record<string, unknown> | undefined;
        const exitCode = await runCli(
          ["config", "set", path, value],
          output.environmentWith({
            readConfigFile: async () => ({}),
            writeConfigFile: async (contents) => {
              written = contents;
            },
          }),
        );
        return { exitCode, output, written };
      };

      const stored = await set("ABCDE12345");
      expect(stored.exitCode).toBe(0);
      expect(stored.output.stdout).toBe(
        `Updated ${path} in ${join("/simlock", "config.json")}; takes effect on daemon restart.\n`,
      );
      expect(stored.written).toEqual({
        capabilities: { "agent-device": { ios: { [key]: "ABCDE12345" } } },
      });
      for (const value of ["", "42"]) {
        const refused = await set(value);
        expect(refused.exitCode).toBe(2);
        expect(JSON.parse(refused.output.stderr)).toEqual({
          error: {
            code: "USAGE",
            message: `Invalid config after setting ${path}: Invalid config value for "${path}": expected a non-empty string`,
          },
        });
        expect(refused.written).toBeUndefined();
      }
    },
  );

  it("does not let a stray file at the scratch validation path change the outcome", async () => {
    // why: Guards against B9's second bug: the validation scratch path must never be able to read a
    // real file, whether one happens to already exist there or not.
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/");
    await filesystem.writeFileAtomic(
      "/config-set-validation.json",
      `${JSON.stringify({ totally: { bogus: true } })}\n`,
    );
    const output = outputCapture(realCliEnvironmentPorts(filesystem));
    let wrote = false;
    const exitCode = await runCli(
      ["config", "set", "downloads.policy", "never"],
      output.environmentWith({
        readConfigFile: async () => ({}),
        writeConfigFile: async () => {
          wrote = true;
        },
      }),
    );
    expect(exitCode).toBe(0);
    expect(wrote).toBe(true);
  });
});

describe("CLI: config set and the retired eventLog.rotateBytes", () => {
  const configSet = async (file: Record<string, unknown>) => {
    const output = outputCapture(realCliEnvironmentPorts());
    let written: Record<string, unknown> | undefined;
    const environment = output.environmentWith({
      readConfigFile: async () => structuredClone(file),
      writeConfigFile: async (contents) => {
        written = contents;
      },
    });
    const exitCode = await runCli(["config", "set", "log.level", "debug"], environment);
    return { configPath: environment.configPath, exitCode, output, written };
  };

  it("simlock config set on a file holding eventLog.rotateBytes writes it without that key and prints the Removed line once; on a file without it, no such line", async () => {
    const holding = await configSet({
      eventLog: { retention: 86_400_000, rotateBytes: 1_048_576 },
      log: { level: "info" },
    });
    const without = await configSet({
      eventLog: { retention: 86_400_000 },
      log: { level: "info" },
    });

    expect(holding.exitCode).toBe(0);
    expect(holding.written).toEqual({
      eventLog: { retention: 86_400_000 },
      log: { level: "debug" },
    });
    expect(holding.output.stderr).toBe(
      `Removed eventLog.rotateBytes from ${holding.configPath}: it is no longer used.\n`,
    );
    expect(holding.output.stdout).toBe(
      `Updated log.level in ${holding.configPath}; takes effect on daemon restart.\n`,
    );
    expect(without.exitCode).toBe(0);
    expect(without.written).toEqual({
      eventLog: { retention: 86_400_000 },
      log: { level: "debug" },
    });
    expect(without.output.stderr).toBe("");
  });
});

describe("CLI: config set and the file mode of config.json (#252)", () => {
  it("writes the config.json holding gateway.token owner-only, whether it creates the file or replaces an owner-only one", async () => {
    // why: Two homes, one per way `config set` comes to write the join token. `MemoryFilesystem`
    // gives a file written without a `mode` Node's default (0644), so the assertion pins what
    // the CLI asks for, independent of the umask of whoever runs the suite.
    const fresh = new MemoryFilesystem();
    const freshExit = await runCli(
      ["config", "set", "gateway", '{"url":"wss://gw.example:4700","token":"slk_fresh"}'],
      outputCapture(realCliEnvironmentPorts(fresh)).environmentWith(),
    );

    const tightened = new MemoryFilesystem();
    await tightened.mkdirp("/simlock");
    await tightened.writeFileAtomic(
      "/simlock/config.json",
      `${JSON.stringify({ gateway: { url: "wss://gw.example:4700" } })}\n`,
      { mode: 0o600 },
    );
    const tightenedExit = await runCli(
      ["config", "set", "gateway.token", "slk_replaced"],
      outputCapture(realCliEnvironmentPorts(tightened)).environmentWith(),
    );

    expect([freshExit, tightenedExit]).toEqual([0, 0]);
    expect([
      JSON.parse(await fresh.readFile("/simlock/config.json")).gateway.token,
      JSON.parse(await tightened.readFile("/simlock/config.json")).gateway.token,
    ]).toEqual(["slk_fresh", "slk_replaced"]);
    expect({
      created: (await fresh.stat("/simlock/config.json")).mode?.toString(8),
      replaced: (await tightened.stat("/simlock/config.json")).mode?.toString(8),
    }).toEqual({ created: "600", replaced: "600" });
  });

  it("makes a config.json that others could read owner-only on the next config set", async () => {
    // why: A file written by hand or by an older simlock: readable by group and others. `config set`
    // must not carry that mode over to the file it writes in its place.
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/simlock");
    await filesystem.writeFileAtomic(
      "/simlock/config.json",
      `${JSON.stringify({ gateway: { url: "wss://gw.example:4700", token: "slk_old" } })}\n`,
      { mode: 0o644 },
    );

    const exit = await runCli(
      ["config", "set", "gateway.label", "build-mac"],
      outputCapture(realCliEnvironmentPorts(filesystem)).environmentWith(),
    );

    expect(exit).toBe(0);
    expect(JSON.parse(await filesystem.readFile("/simlock/config.json")).gateway).toEqual({
      url: "wss://gw.example:4700",
      token: "slk_old",
      label: "build-mac",
    });
    expect((await filesystem.stat("/simlock/config.json")).mode?.toString(8)).toBe("600");
  });
});

describe("CLI: config set with no daemon reads a config.json it cannot use", () => {
  it.each([
    {
      name: "invalid JSON",
      text: "{nope",
      message: `Invalid config after setting log.level: Invalid JSON in config file: ${join("/simlock", "config.json")}`,
    },
    {
      name: "a JSON array",
      text: "[]",
      message: "Invalid config after setting log.level: config.json is not a JSON object",
    },
  ])("refuses $name with exit 2, USAGE and the file untouched", async ({ text, message }) => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/simlock");
    await filesystem.writeFileAtomic("/simlock/config.json", text, { mode: 0o600 });
    const output = outputCapture(realCliEnvironmentPorts(filesystem));

    const exit = await runCli(
      ["config", "set", "log.level", "debug"],
      output.environmentWith({
        connectExistingAdmin: async () => {
          throw new IpcError("endpoint-not-found", "no daemon", undefined);
        },
      }),
    );

    expect(exit).toBe(2);
    expect(JSON.parse(output.stderr).error).toEqual({ code: "USAGE", message });
    expect(await filesystem.readFile("/simlock/config.json")).toBe(text);
  });
});

describe("CLI: --json shape is the contract, as-is (ADR 0003 §11)", () => {
  it("status --json carries camelCase fields, not expires_at_ms, estimated_boot_ms, queue_position or device_unhealthy", async () => {
    const output = outputCapture();
    await runCli(
      ["status", "--json"],
      output.environmentWith({ connectAdmin: async () => fakeClient() }),
    );
    const text = output.stdout;
    expect(text).not.toMatch(/expires_at_ms|estimated_boot_ms|queue_position|device_unhealthy/);
    const parsed = JSON.parse(text) as StatusGetOutput;
    expect(parsed.queueDepth).toBe(0);
  });

  it("lease output is the contract's LeaseGrant plus the resolved role", async () => {
    const output = outputCapture();
    await runCli(
      ["lease", "--platform", "ios", "--device", "iPhone 17 Pro", "--detach"],
      output.environmentWith({ connectAdmin: async () => fakeClient({ role: "admin" }) }),
    );
    const parsed = JSON.parse(output.stdout) as LeaseGrant & { role: string };
    expect(parsed.lease.id).toBe("lse_1");
    expect(parsed.role).toBe("admin");
    expect(output.stdout).not.toMatch(/expires_at_ms|estimated_boot_ms/);
  });
});

describe("CLI: --yes / confirm guards (safety rule 5)", () => {
  it("release --all without --yes and a confirm that declines refuses with exit 2 and releases nothing", async () => {
    const output = outputCapture();
    let released = false;
    await expect(
      runCli(
        ["release", "--all"],
        output.environmentWith({
          confirm: async () => false,
          connectAdmin: async () =>
            fakeClient({
              releaseAllLeases: () => {
                released = true;
                return Promise.resolve({ leaseIds: [] });
              },
            }),
        }),
      ),
    ).resolves.toBe(2);
    expect(released).toBe(false);
  });

  it("release --all --yes bypasses the interactive confirm", async () => {
    const output = outputCapture();
    let released = false;
    await expect(
      runCli(
        ["release", "--all", "--yes"],
        output.environmentWith({
          confirm: async () => false,
          connectAdmin: async () =>
            fakeClient({
              releaseAllLeases: () => {
                released = true;
                return Promise.resolve({ leaseIds: ["lse_1"] });
              },
            }),
        }),
      ),
    ).resolves.toBe(0);
    expect(released).toBe(true);
  });

  it("nuke without confirmation or --yes refuses before connecting", async () => {
    const output = outputCapture();
    let connected = false;
    await expect(
      runCli(
        ["nuke"],
        output.environmentWith({
          confirm: async () => false,
          connectAdmin: async () => {
            connected = true;
            return fakeClient();
          },
        }),
      ),
    ).resolves.toBe(2);
    expect(connected).toBe(false);
  });
});

describe("CLI: config set through a running daemon (ADR 0099 §1, B11)", () => {
  const row = (key: string, apply: "live" | "restart") => ({
    apply,
    inFile: true,
    key,
    kind: "number" as const,
    machineOnly: false,
    pending: apply === "restart",
    secret: false,
  });
  // why: a command with no admin token also prints the agent-session notice on stderr before the error line.
  const lastLine = (stderr: string) => JSON.parse(stderr.trim().split("\n").at(-1) ?? "");
  const run = async (
    argv: string[],
    daemon: "running" | "absent" | "stale-socket",
    rows: ReturnType<typeof row>[] = [],
    answer: { readonly removed?: string[]; readonly error?: SimlockError } = {},
  ) => {
    const output = outputCapture();
    const asked: unknown[] = [];
    const written: unknown[] = [];
    let launched = false;
    const exitCode = await runCli(
      ["config", "set", ...argv],
      output.environmentWith({
        connectAdmin: async () => {
          launched = true;
          return fakeClient();
        },
        connectExistingAdmin: async () => {
          if (daemon === "absent") throw new IpcError("endpoint-not-found", "no daemon", undefined);
          if (daemon === "stale-socket") {
            throw new IpcError("connection-refused", "a crashed daemon's socket", undefined);
          }
          return fakeClient({
            setSettings: async (input) => {
              asked.push(input);
              if (answer.error !== undefined) throw answer.error;
              return { consoleUrl: null, removed: answer.removed ?? [], rows };
            },
          });
        },
        writeConfigFile: async (contents) => {
          written.push(contents);
        },
      }),
    );
    return { asked, exitCode, launched, stderr: output.stderr, stdout: output.stdout, written };
  };

  it("goes through a running daemon and writes the file itself when none runs", async () => {
    const live = await run(["idle.shutdownAfterMs", "60000"], "running", [
      row("idle.shutdownAfterMs", "live"),
    ]);
    expect(live).toMatchObject({
      asked: [{ set: { "idle.shutdownAfterMs": 60_000 }, unset: [] }],
      exitCode: 0,
      stdout: "Updated idle.shutdownAfterMs in /simlock/config.json; applied now.\n",
      written: [],
    });

    const restart = await run(["log.level", "debug"], "running", [row("log.level", "restart")]);
    expect(restart).toMatchObject({
      asked: [{ set: { "log.level": "debug" }, unset: [] }],
      stdout: "Updated log.level in /simlock/config.json; takes effect on daemon restart.\n",
      written: [],
    });

    const none = await run(["log.level", "debug"], "absent");
    expect(none).toMatchObject({
      asked: [],
      exitCode: 0,
      launched: false,
      stdout: "Updated log.level in /simlock/config.json; takes effect on daemon restart.\n",
      written: [{ log: { level: "debug" } }],
    });

    const stale = await run(["log.level", "debug"], "stale-socket");
    expect(stale).toMatchObject({
      asked: [],
      exitCode: 0,
      launched: false,
      written: [{ log: { level: "debug" } }],
    });

    // why: `config` is one of the commands that runs with no gateway on the machine, so the file is written by the CLI and no daemon is asked.
    const noGateway = outputCapture({
      ...realCliEnvironmentPorts(),
      daemonHome: { role: "gateway", dataDirectory: "/simlock/gateway", gatewayPresent: false },
    });
    const gatewayWrites: unknown[] = [];
    const gatewayExit = await runCli(
      ["--gateway", "config", "set", "log.level", "debug"],
      noGateway.environmentWith({
        connectExistingAdmin: async () => {
          throw new IpcError("endpoint-not-found", "no gateway", undefined);
        },
        readConfigFile: async () => ({}),
        writeConfigFile: async (contents) => {
          gatewayWrites.push(contents);
        },
      }),
    );
    expect(gatewayExit).toBe(0);
    expect(gatewayWrites).toEqual([{ log: { level: "debug" } }]);

    for (const daemon of ["running", "absent"] as const) {
      const refused = await run(["log.level", "null"], daemon);
      expect(refused).toMatchObject({ asked: [], exitCode: 2, written: [] });
      expect(JSON.parse(refused.stderr).error.code).toBe("USAGE");
    }
    for (const key of ["__proto__.x", "constructor.x", "idle..shutdownAfterMs"]) {
      const refused = await run([key, "1"], "absent");
      expect(refused).toMatchObject({ exitCode: 2, written: [] });
      expect(JSON.parse(refused.stderr).error).toEqual({
        code: "USAGE",
        message: `Invalid config key: ${key}`,
      });
    }

    const badRequest = await run(["log.level", "loud"], "running", [], {
      error: new SimlockError(
        "BAD_REQUEST",
        "protocol",
        "Invalid config after setting log.level: no",
        {},
      ),
    });
    expect(badRequest).toMatchObject({ exitCode: 2, written: [] });
    expect(lastLine(badRequest.stderr).error).toEqual({
      code: "USAGE",
      message: "Invalid config after setting log.level: no",
    });
    const forbidden = await run(["log.level", "debug"], "running", [], {
      error: new SimlockError("FORBIDDEN", "protocol", "needs admin", {}),
    });
    expect(forbidden).toMatchObject({ exitCode: 1, written: [] });
    expect(lastLine(forbidden.stderr).error.code).toBe("FORBIDDEN");

    const removed = await run(["log.level", "debug"], "running", [row("log.level", "restart")], {
      removed: ["limits.maxRunning", "limits", "eventLog.rotateBytes"],
    });
    for (const key of ["limits.maxRunning", "limits", "eventLog.rotateBytes"]) {
      expect(removed.stderr).toContain(
        `Removed ${key} from /simlock/config.json: it is no longer used.\n`,
      );
    }
  });

  it("ends 30 s after the connect began when the daemon never answers, closing the connection before and after hello, and writes nothing", async () => {
    const message = (command: string) =>
      `The daemon did not answer in 30 s. The change may still be made: read it with ${command}, or run the command again.`;
    const stalled = async (stall: "connecting" | "calling", flags: readonly string[]) => {
      const output = outputCapture();
      const clock = new FakeClock(0);
      let signal: AbortSignal | undefined;
      let closed = false;
      const written: unknown[] = [];
      const running = runCli(
        [...flags, "config", "set", "log.level", "debug"],
        output.environmentWith({
          clock,
          connectExistingAdmin: async (_credential, options) => {
            signal = options?.signal;
            if (stall === "connecting") return new Promise(() => {});
            return fakeClient({
              close: async () => {
                closed = true;
              },
              setSettings: () => new Promise(() => {}),
            });
          },
          writeConfigFile: async (contents) => {
            written.push(contents);
          },
        }),
      );
      let ended = false;
      void running.then(() => {
        ended = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      clock.advance(29_999);
      await new Promise((resolve) => setTimeout(resolve, 10));
      // why: the limit is 30 s, so a command that ends a millisecond before it has cut the wait short.
      const endedEarly = ended;
      clock.advance(1);
      // why: a command that ignores the limit would wait forever, so the wait is bounded here and the assertion names what is missing.
      const exitCode = await Promise.race([
        running,
        new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 100)),
      ]);
      return { closed, endedEarly, exitCode, signal, stderr: output.stderr, written };
    };

    for (const [stall, flags, command] of [
      ["connecting", [], "simlock config get log.level"],
      ["calling", [], "simlock config get log.level"],
      ["calling", ["--gateway"], "simlock --gateway config get log.level"],
    ] as const) {
      const result = await stalled(stall, flags);
      expect(result.endedEarly, stall).toBe(false);
      expect(result.exitCode, stall).toBe(1);
      expect(result.written, stall).toEqual([]);
      expect(JSON.parse(result.stderr.trim().split("\n").at(-1) ?? "").error, stall).toEqual({
        code: "DAEMON_CONNECTION_LOST",
        message: message(command),
      });
      if (stall === "connecting") expect(result.signal?.aborted).toBe(true);
      else expect(result.closed, stall).toBe(true);
    }

    // why: the real connect holds the socket; a daemon that took it and never said hello sees it closed at the limit.
    const ipc = new MemoryIpcTransport();
    const silent: { closed: boolean } = { closed: false };
    await ipc.listen(resolveDaemonSocketPath("/simlock", "linux"), (connection) => {
      connection.onClose(() => {
        silent.closed = true;
      });
    });
    const clock = new FakeClock(0);
    const real = outputCapture({ ...realCliEnvironmentPorts(), clock, ipc });
    const writes: unknown[] = [];
    const running = runCli(
      ["config", "set", "log.level", "debug"],
      real.environmentWith({
        writeConfigFile: async (contents) => {
          writes.push(contents);
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(silent.closed).toBe(false);
    clock.advance(30_000);
    expect(await running).toBe(1);
    expect(silent.closed).toBe(true);
    expect(writes).toEqual([]);
  });
});

describe("CLI: config set with no daemon and a config.json that has old setting names (ADR 0132)", () => {
  const absent = {
    connectExistingAdmin: async () => {
      throw new IpcError("endpoint-not-found", "no daemon", undefined);
    },
  };
  const setup = async (file: unknown) => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/simlock");
    // why: the backup is the file's own text, so the seed has spacing and a trailing newline a re-serialisation would change.
    const text = `${JSON.stringify(file, null, "\t")}\n`;
    await filesystem.writeFileAtomic("/simlock/config.json", text, { mode: 0o644 });
    return { filesystem, text, output: outputCapture(realCliEnvironmentPorts(filesystem)) };
  };

  it("carries the old names over in the write, keeps the old file once, and says so on stderr", async () => {
    const old = { limits: { maxRunning: 2 }, eventLog: { rotateBytes: 5 } };
    const { filesystem, text, output } = await setup(old);

    const exit = await runCli(
      ["config", "set", "log.level", "debug"],
      output.environmentWith(absent),
    );

    expect(exit).toBe(0);
    expect(JSON.parse(await filesystem.readFile("/simlock/config.json"))).toEqual({
      capacity: { config: { limits: { maxRunning: 2 } } },
      eventLog: {},
      log: { level: "debug" },
    });
    const backup = (await filesystem.readdir("/simlock")).find((name) =>
      name.startsWith("config.json.before-"),
    );
    expect(await filesystem.readFile(`/simlock/${backup}`)).toBe(text);
    expect(((await filesystem.stat(`/simlock/${backup}`)).mode ?? 0) & 0o777).toBe(0o600);
    expect(output.stderr).toBe(
      [
        `limits is now capacity.config.limits in ${join("/simlock", "config.json")}.`,
        `Removed eventLog.rotateBytes from ${join("/simlock", "config.json")}: it is no longer used.`,
        `The old file is ${join("/simlock", String(backup))}.`,
        "",
      ].join("\n"),
    );
  });

  it("makes a backup for a file whose only old name is dropped, and reports a backup that was already there as kept", async () => {
    const { filesystem, output } = await setup({ eventLog: { rotateBytes: 5 } });
    await filesystem.writeFileAtomic("/simlock/config.json.before-0.0.0", "mine");
    const first = await runCli(
      ["config", "set", "log.level", "debug"],
      output.environmentWith(absent),
    );
    const backup = (await filesystem.readdir("/simlock")).find(
      (name) => name.startsWith("config.json.before-") && name !== "config.json.before-0.0.0",
    );
    expect(first).toBe(0);
    expect(JSON.parse(await filesystem.readFile(`/simlock/${backup}`))).toEqual({
      eventLog: { rotateBytes: 5 },
    });

    await filesystem.writeFileAtomic(
      "/simlock/config.json",
      JSON.stringify({ eventLog: { rotateBytes: 6 } }),
    );
    const again = outputCapture(realCliEnvironmentPorts(filesystem));
    const second = await runCli(
      ["config", "set", "log.level", "info"],
      again.environmentWith(absent),
    );

    expect(second).toBe(0);
    expect(again.stderr).toContain(
      `${join("/simlock", String(backup))} was already there and was kept.`,
    );
    expect(JSON.parse(await filesystem.readFile(`/simlock/${backup}`))).toEqual({
      eventLog: { rotateBytes: 5 },
    });
  });

  it("refuses to set an old name with exit 2 and writes nothing, even on an empty file", async () => {
    for (const [file, key, value, name] of [
      [{ limits: { maxRunning: 2 } }, "limits.maxRunning", "4", "limits"],
      [{}, "limits.maxRunning", "4", "limits"],
      [{}, "ios.slim.categories", '["siri"]', "ios.slim.categories"],
      [{}, "ios.slim.include", '["com.apple.apsd"]', "ios.slim.include"],
    ] as const) {
      const { filesystem, output } = await setup(file);

      const exit = await runCli(["config", "set", key, value], output.environmentWith(absent));

      expect(exit).toBe(2);
      expect(JSON.parse(output.stderr).error.message).toBe(
        `Invalid config after setting ${key}: Unknown config key: "${name}"`,
      );
      expect(await filesystem.readdir("/simlock")).toEqual(["config.json"]);
      expect(JSON.parse(await filesystem.readFile("/simlock/config.json"))).toEqual(file);
    }
  });

  it("refuses a wrong value under an old name by the new name, with the old file and no backup left", async () => {
    const { filesystem, output } = await setup({ limits: { maxRunning: 0 } });

    const exit = await runCli(
      ["config", "set", "log.level", "debug"],
      output.environmentWith(absent),
    );

    expect(exit).toBe(2);
    expect(JSON.parse(output.stderr).error.message).toContain(
      'Invalid config value for "capacity.config.limits.maxRunning": expected a positive integer (config.json sets it as limits.maxRunning)',
    );
    expect(await filesystem.readdir("/simlock")).toEqual(["config.json"]);
    expect(JSON.parse(await filesystem.readFile("/simlock/config.json"))).toEqual({
      limits: { maxRunning: 0 },
    });
  });

  it("adds no old name to a refusal of the setting the command names", async () => {
    const { filesystem, output } = await setup({ limits: { maxRunning: 2 } });

    const exit = await runCli(
      ["config", "set", "capacity.config.limits.maxRunning", "0"],
      output.environmentWith(absent),
    );

    expect(exit).toBe(2);
    expect(JSON.parse(output.stderr).error.message).toContain("capacity.config.limits.maxRunning");
    expect(JSON.parse(output.stderr).error.message).not.toContain("config.json sets it as");
    expect(await filesystem.readdir("/simlock")).toEqual(["config.json"]);
  });

  it("keeps a link and writes its target, with no backup when the file has only new names", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/simlock");
    await filesystem.mkdirp("/kept");
    await filesystem.writeFileAtomic("/kept/real.json", JSON.stringify({ log: { level: "info" } }));
    filesystem.defineSymlink("/simlock/config.json", "/kept/real.json");
    const output = outputCapture(realCliEnvironmentPorts(filesystem));

    const exit = await runCli(
      ["config", "set", "log.level", "debug"],
      output.environmentWith(absent),
    );

    expect(exit).toBe(0);
    expect((await filesystem.lstat("/simlock/config.json")).kind).toBe("symlink");
    expect(JSON.parse(await filesystem.readFile("/kept/real.json"))).toEqual({
      log: { level: "debug" },
    });
    expect(await filesystem.readdir("/simlock")).toEqual(["config.json"]);
  });
});

describe("CLI: device allow-camera", () => {
  const PROGRAM = "/opt/simlock/dist/bin/simlock-usb-capture";

  async function allowCamera(
    argv: readonly string[],
    answer: { readonly code: number | null; readonly stdout: string },
    installed = true,
  ) {
    const output = outputCapture();
    const filesystem = new MemoryFilesystem();
    if (installed) {
      await filesystem.mkdirp("/opt/simlock/dist/bin");
      await filesystem.writeFileAtomic(PROGRAM, "");
    }
    const processRunner = new ScriptedProcessRunner([
      { match: { args: ["--camera-ask"], command: PROGRAM }, result: { stderr: "", ...answer } },
    ]);
    const code = await runCli(
      ["device", "allow-camera", ...argv],
      output.environmentWith({
        connectAdmin: () => Promise.reject(new Error("allow-camera needs no daemon")),
        filesystem,
        processRunner,
        usbCaptureProgram: PROGRAM,
      }),
    );
    const runs = processRunner.calls.map(({ args, command }) => [command, ...args]);
    return { code, runs, stderr: output.stderr, stdout: output.stdout };
  }

  it("asks through the capture program itself, without a daemon, and says the permission is allowed", async () => {
    const line = await allowCamera([], { code: 0, stdout: "authorized\n" });
    const json = await allowCamera(["--json"], { code: 0, stdout: "authorized\n" });

    expect(line).toMatchObject({ code: 0, runs: [[PROGRAM, "--camera-ask"]], stderr: "" });
    expect(line.stdout).toMatch(/^Asking .*\nCamera permission: allowed\n$/u);
    expect(json.stdout).toBe('{"camera":"authorized"}\n');
  });

  it.each([
    { answer: { code: 0, stdout: "denied\n" }, says: "Turn it on in System Settings" },
    { answer: { code: 0, stdout: "not-determined\n" }, says: "showed no Camera dialog" },
    { answer: { code: 0, stdout: "restricted\n" }, says: "A policy on this Mac" },
    { answer: { code: null, stdout: "" }, says: "Nobody answered" },
  ])("exits 12 with CAPABILITY_MISSING and what to do for $answer", async ({ answer, says }) => {
    const { code, stderr } = await allowCamera([], answer);

    expect(code).toBe(12);
    expect(JSON.parse(stderr)).toEqual({
      error: { code: "CAPABILITY_MISSING", message: expect.stringContaining(says) },
    });
  });

  it("runs nothing on an install without the program, and nothing for another machine", async () => {
    const missing = await allowCamera([], { code: 0, stdout: "authorized\n" }, false);
    const remote = await allowCamera(["--url", "https://farm.example", "--token", "t"], {
      code: 0,
      stdout: "authorized\n",
    });

    expect([missing.code, missing.runs]).toEqual([12, []]);
    expect(missing.stderr).toContain("has no simlock-usb-capture");
    expect([remote.code, remote.runs]).toEqual([2, []]);
    expect(remote.stderr).toContain("acts on this machine");
  });
});
