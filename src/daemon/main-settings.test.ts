import { afterEach, describe, expect, it } from "vitest";
import { MemoryFilesystem } from "../ports/index.js";
import { start, stopDaemons } from "./test-main.js";

afterEach(stopDaemons);

const operator = {
  manageEventSubscription: () => undefined,
  via: "socket",
  principal: "test-operator",
  role: "admin",
} as const;

interface Row {
  readonly key: string;
  readonly [field: string]: unknown;
}

// why: a real worker over a memory file system holding `config.json`, with HTTP on, read through the route an operator's token calls.
async function worker(file: unknown) {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/cfg");
  await filesystem.writeFileAtomic("/cfg/config.json", JSON.stringify(file));
  const started = await start({ configPath: "/cfg/config.json", filesystem, withHttp: true });
  const { secret } = await started.daemon.dispatch(
    "token.create",
    { label: "operator", role: "operator" },
    operator,
  );
  const get = async () => {
    const response = await fetch(`http://127.0.0.1:${String(started.port)}/v1/settings`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({ rows: [] }))) as { rows: Row[] },
    };
  };
  return { ...started, get };
}

const PROXY_AUTH = {
  header: "x-auth",
  jwksUrl: "https://id.example/jwks",
  issuer: "https://id.example",
  audience: "simlock",
};

describe("settings.get on a worker", () => {
  it("an admin reads GET /v1/settings on a worker and gets one row per setting with its kind, running, saved and default values and how it applies", async () => {
    const { get } = await worker({
      idle: { shutdownAfterMs: 300_000 },
      log: { level: "debug" },
      warmPool: { targets: [{ platform: "ios", model: "iPhone 16", count: 1 }] },
      android: { emulator: { gpu: "swiftshader_indirect" } },
      capabilities: { "agent-device": { command: "/opt/agent-device" } },
      http: { proxyAuth: PROXY_AUTH },
    });

    const { status, body } = await get();

    expect(status).toBe(200);
    const keys = body.rows.map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((key) => key === "mode" || key.startsWith("http.proxyAuth."))).toEqual([]);
    expect(keys).not.toContain("android.emulator.cores");
    const byKey = new Map(body.rows.map((row) => [row.key, row]));
    const rows: Record<string, unknown> = {
      "idle.shutdownAfterMs": {
        key: "idle.shutdownAfterMs",
        kind: "number",
        running: 300_000,
        saved: 300_000,
        default: 600_000,
        inFile: true,
        apply: "live",
        secret: false,
        machineOnly: false,
        pending: false,
      },
      "lease.defaultTtlMs": { kind: "number", inFile: false, apply: "restart", pending: false },
      "log.level": {
        kind: "enum",
        values: ["debug", "info", "warn", "error"],
        running: "debug",
        default: "info",
        inFile: true,
      },
      "warmPool.targets": { kind: "json", inFile: true },
      capacity: { kind: "json", inFile: false },
      "android.emulator.gpu": {
        kind: "string",
        running: "swiftshader_indirect",
        default: "auto",
        inFile: true,
      },
      "capabilities.agent-device.command": {
        kind: "string",
        running: "/opt/agent-device",
        default: "agent-device",
        inFile: true,
        machineOnly: true,
      },
      "drivers.ios.deviceSet": {
        kind: "string",
        running: "simlock",
        saved: "simlock",
        default: "simlock",
        inFile: false,
      },
      "http.proxyAuth": { kind: "json", running: PROXY_AUTH, inFile: true },
      "gateway.label": {
        key: "gateway.label",
        kind: "string",
        inFile: false,
        apply: "restart",
        secret: false,
        machineOnly: false,
        pending: false,
      },
    };
    for (const [key, expected] of Object.entries(rows)) {
      expect(byKey.get(key), key).toMatchObject(expected as object);
    }
    expect(byKey.get("gateway.label")).not.toHaveProperty("running");
    expect(byKey.get("gateway.label")).not.toHaveProperty("default");
    expect(byKey.get("lease.defaultTtlMs")).toMatchObject({ pending: false });

    const withCores = await worker({ android: { emulator: { cores: 2 } } });
    expect(
      (await withCores.get()).body.rows.find((row) => row.key === "android.emulator.cores"),
    ).toMatchObject({
      kind: "number",
      running: 2,
      inFile: true,
    });
  });
});
