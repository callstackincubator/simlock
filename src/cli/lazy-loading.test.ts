import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import type { CliEnvironment, CliEnvironmentPorts } from "./types.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { MemoryIpcTransport } from "../ports/link/index.js";
import { FakeDaemonLauncher } from "../ports/service/index.js";
import { FakeSystemStats } from "../ports/stats/index.js";

// why: each mock passes its module through untouched and only records the first real import, so
// a command's load is measured rather than assumed. The static half of the same claim -- that the
// router's own files never import a component for a value -- is enforced in one place by the
// dependency rule `cli-router-imports-no-component-values`, not here.
const loaded = vi.hoisted(() => new Set<string>());

vi.mock("../core/index.js", async (importOriginal) => {
  loaded.add("core");
  return await importOriginal();
});
vi.mock("../core/config/index.js", async (importOriginal) => {
  loaded.add("core");
  return await importOriginal();
});
vi.mock("../module-registry/index.js", async (importOriginal) => {
  loaded.add("module-registry");
  return await importOriginal();
});
vi.mock("../agent-device/index.js", async (importOriginal) => {
  loaded.add("agent-device");
  return await importOriginal();
});
vi.mock("../fseventsd/index.js", async (importOriginal) => {
  loaded.add("fseventsd");
  return await importOriginal();
});
vi.mock("../input/index.js", async (importOriginal) => {
  loaded.add("input");
  return await importOriginal();
});
vi.mock("../stream/index.js", async (importOriginal) => {
  loaded.add("stream");
  return await importOriginal();
});
vi.mock("../tunnel/index.js", async (importOriginal) => {
  loaded.add("tunnel");
  return await importOriginal();
});
vi.mock("../lease-policy/index.js", async (importOriginal) => {
  loaded.add("lease-policy");
  return await importOriginal();
});
vi.mock("../admin/index.js", async (importOriginal) => {
  loaded.add("admin");
  return await importOriginal();
});
vi.mock("../bus/index.js", async (importOriginal) => {
  loaded.add("bus");
  return await importOriginal();
});
vi.mock("../contract/index.js", async (importOriginal) => {
  loaded.add("contract");
  return await importOriginal();
});
vi.mock("./setup-animation.js", async (importOriginal) => {
  loaded.add("setup-animation");
  return await importOriginal();
});
vi.mock("ws", async (importOriginal) => {
  loaded.add("ws");
  return await importOriginal();
});
vi.mock("../ports/clock/index.js", async (importOriginal) => {
  loaded.add("ports/clock");
  return await importOriginal();
});
vi.mock("../ports/filesystem/index.js", async (importOriginal) => {
  loaded.add("ports/filesystem");
  return await importOriginal();
});
vi.mock("../ports/http/index.js", async (importOriginal) => {
  loaded.add("ports/http");
  return await importOriginal();
});
vi.mock("../ports/host/index.js", async (importOriginal) => {
  loaded.add("ports/host");
  return await importOriginal();
});
vi.mock("../ports/ids/index.js", async (importOriginal) => {
  loaded.add("ports/ids");
  return await importOriginal();
});
vi.mock("../ports/keys/index.js", async (importOriginal) => {
  loaded.add("ports/keys");
  return await importOriginal();
});
vi.mock("../ports/link/index.js", async (importOriginal) => {
  loaded.add("ports/link");
  return await importOriginal();
});
vi.mock("../ports/logging/index.js", async (importOriginal) => {
  loaded.add("ports/logging");
  return await importOriginal();
});
vi.mock("../ports/tcp/index.js", async (importOriginal) => {
  loaded.add("ports/tcp");
  return await importOriginal();
});
vi.mock("../ports/process/index.js", async (importOriginal) => {
  loaded.add("ports/process");
  return await importOriginal();
});
vi.mock("../ports/service/index.js", async (importOriginal) => {
  loaded.add("ports/service");
  return await importOriginal();
});
vi.mock("../ports/stats/index.js", async (importOriginal) => {
  loaded.add("ports/stats");
  return await importOriginal();
});
vi.mock("../ports/storage/index.js", async (importOriginal) => {
  loaded.add("ports/storage");
  return await importOriginal();
});
vi.mock("../ports/supervision/index.js", async (importOriginal) => {
  loaded.add("ports/supervision");
  return await importOriginal();
});
vi.mock("../ports/websocket/index.js", async (importOriginal) => {
  loaded.add("ports/websocket");
  return await importOriginal();
});
vi.mock("../ports/ws-uplink/index.js", async (importOriginal) => {
  loaded.add("ports/ws-uplink");
  return await importOriginal();
});

// why: the fakes above come from clock, filesystem (which loads process), link, service and stats,
// so those six load with this file, before any command runs, and `loadsDuring` never reports them;
// the other ten (host, http, ids, keys, logging, storage, supervision, tcp, websocket, ws-uplink) are what the
// cases below prove a command does not load.
// why: a mock records an id the first time its module loads, so the first case to run is the one
// that sees the router's own static imports; `runCommand` imports the router inside the measured run
// for that reason, and the router's cases come first in this file.
async function loadsDuring(run: () => Promise<unknown>): Promise<string[]> {
  const before = new Set(loaded);
  await run();
  return [...loaded].filter((id) => !before.has(id));
}

const home = mkdtempSync(join(tmpdir(), "simlock-cli-lazy-"));

async function environment(env: NodeJS.ProcessEnv = {}): Promise<CliEnvironment> {
  const ports: CliEnvironmentPorts = {
    clock: new FakeClock(0),
    daemonHome: { role: "worker", dataDirectory: home, gatewayPresent: false },
    homeDirectory: "/home/operator",
    workingDirectory: "/work/project",
    hostPlatform: "linux",
    runTool: async () => ({ outcome: "not-found" }),
    filesystem: new MemoryFilesystem(),
    ipc: new MemoryIpcTransport(),
    launcher: new FakeDaemonLauncher(),
    stdout: { write: () => undefined },
    stderr: { write: () => undefined },
    systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * 1024 ** 3 }),
  };
  const { buildCliEnvironment } = await import("./environment.js");
  return buildCliEnvironment(ports, env);
}

async function runCommand(argv: string[], env: NodeJS.ProcessEnv = {}): Promise<unknown> {
  const { runCli } = await import("./index.js");
  return runCli(argv, await environment(env));
}

describe("the CLI loads what a command asks for, not the whole control plane", () => {
  it("has a witness line for every directory under src/ports, so a family added later is not unwatched", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const families = readdirSync(join(here, "..", "ports"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
    const unwatched = families.filter(
      (family) => !source.includes(`vi.mock("../ports/${family}/index.js"`),
    );
    expect(unwatched).toEqual([]);
  });

  it("has no ports/net family: tcp, http and websocket are the families", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const families = readdirSync(join(here, "..", "ports"));
    expect(families).toEqual(expect.arrayContaining(["tcp", "http", "websocket"]));
    expect(families).not.toContain("net");
  });

  it("loads no heavy component to answer --help", async () => {
    expect(await loadsDuring(() => runCommand(["--help"]))).toEqual([]);
  });

  it("loads no heavy component to answer -h", async () => {
    expect(await loadsDuring(() => runCommand(["-h"]))).toEqual([]);
  });

  it("loads no heavy component to answer a usage error", async () => {
    expect(await loadsDuring(() => runCommand(["bogus"]))).toEqual([]);
  });

  it("loads a runnable module for every node of the command tree", async () => {
    // why: the tree's thunks are the only seam between a command word and its module, so a node
    // that points at a missing or mis-shaped module must fail here, not when a person runs it.
    const { COMMANDS } = await import("./tree.js");
    const nodes = COMMANDS.flatMap((node) => [node, ...(node.children ?? [])]);
    expect(nodes.length).toBeGreaterThan(COMMANDS.length);
    for (const node of nodes) {
      const module = await node.load();
      expect(module.run, node.name).toBeTypeOf("function");
    }
  });

  it("loads ws for simlock tunnel alone, not for any other command nor the MCP entry", async () => {
    const others = [["--help"], ["config", "set", "leaseTtlMs", "60000"], ["bogus"]];
    for (const argv of others) {
      expect(await loadsDuring(() => runCommand(argv))).not.toContain("ws");
    }
    expect(await loadsDuring(() => import("../mcp/main.js"))).not.toContain("ws");
    const { COMMANDS } = await import("./tree.js");
    const nodes = COMMANDS.flatMap((node) => [node, ...(node.children ?? [])]);
    expect(await loadsDuring(() => Promise.all(nodes.map((node) => node.load())))).not.toContain(
      "ws",
    );

    const remote = { SIMLOCK_TOKEN: "sk_agent_x", SIMLOCK_URL: "http://127.0.0.1:1" };
    const tunnelLoads = await loadsDuring(() =>
      runCommand(["tunnel", "reverse", "5173", "--lease", "L1"], remote),
    );
    expect(tunnelLoads).toContain("ws");
    expect(tunnelLoads).not.toContain("ports/ws-uplink");
  });

  it("loads the animation of simlock setup for the wizard alone, not for any command's module, setup by flags or the MCP entry", async () => {
    const { COMMANDS } = await import("./tree.js");
    const nodes = COMMANDS.flatMap((node) => [node, ...(node.children ?? [])]);
    const others = await loadsDuring(async () => {
      await Promise.all(nodes.map((node) => node.load()));
      const { runCli } = await import("./index.js");
      const absent = () => Promise.reject(new Error("no daemon"));
      const alone = {
        ...(await environment()),
        connectAdmin: absent,
        connectExistingAdmin: absent,
      };
      expect(await runCli(["setup", "--user", "--no-mcp"], alone)).toBe(0);
      expect(await runCli(["setup", "--as", "worker"], alone)).not.toBe(0);
      await import("../mcp/main.js");
    });
    expect(others).not.toContain("setup-animation");
    expect(await loadsDuring(() => import("./setup-wizard.js"))).toContain("setup-animation");
  });
});
