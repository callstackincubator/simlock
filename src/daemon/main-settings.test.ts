import { afterEach, describe, expect, it } from "vitest";
import { connectSimlockAdmin } from "../admin/index.js";
import { MemoryFilesystem, resolveDaemonSocketPath } from "../ports/index.js";
import { startOnFreePort } from "../test-support/loopback-port.js";
import { start, startGateway, stopDaemons } from "./test-main.js";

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
async function worker(
  file: unknown,
  options: { readonly withHttp?: boolean; readonly directory?: string } = {},
) {
  const filesystem = new MemoryFilesystem();
  const directory = options.directory ?? "/cfg";
  const configPath = `${directory}/config.json`;
  await filesystem.mkdirp(directory);
  const write = (contents: unknown) =>
    filesystem.writeFileAtomic(
      configPath,
      typeof contents === "string" ? contents : JSON.stringify(contents),
    );
  if (file !== undefined) await write(file);
  const started = await start({
    configPath,
    filesystem,
    withHttp: options.withHttp ?? true,
  });
  const { secret } = await started.daemon.dispatch(
    "token.create",
    { label: "operator", role: "operator" },
    operator,
  );
  const get = async (credential = secret) => {
    const response = await fetch(`http://127.0.0.1:${String(started.port)}/v1/settings`, {
      headers: { authorization: `Bearer ${credential}` },
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({ rows: [] }))) as { rows: Row[] },
    };
  };
  const patch = async (body: unknown, credential = secret) => {
    const response = await fetch(`http://127.0.0.1:${String(started.port)}/v1/settings`, {
      body: JSON.stringify(body),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      method: "PATCH",
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as { rows: Row[]; removed?: string[] },
    };
  };
  const fileNow = async () =>
    JSON.parse(await filesystem.readFile(configPath)) as Record<string, unknown>;
  const read = async () =>
    (await started.daemon.dispatch("settings.get", {}, operator)) as {
      rows: Row[];
      fileProblem?: string;
    };
  const agentCredential = async () =>
    (await started.daemon.dispatch("token.create", { label: "agent", role: "agent" }, operator))
      .secret;
  return { ...started, agentCredential, configPath, fileNow, filesystem, get, patch, read, write };
}

const PROXY_AUTH = {
  header: "x-auth",
  jwksUrl: "https://id.example/jwks",
  issuer: "https://id.example",
  audience: "simlock",
};

describe("settings.get on a worker", () => {
  it("an admin reads GET /v1/settings on a worker and gets one row per setting with its kind, running, saved and default values and how it applies", async () => {
    const { get, agentCredential } = await worker({
      idle: { shutdownAfterMs: 300_000 },
      log: { level: "debug" },
      warmPool: { targets: [{ platform: "ios", model: "iPhone 16", count: 1 }] },
      android: { emulator: { gpu: "swiftshader_indirect" } },
      capabilities: { "agent-device": { command: "/opt/agent-device" } },
      http: { proxyAuth: PROXY_AUTH },
    });

    const { status, body } = await get();

    expect((await get(await agentCredential())).status).toBe(403);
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
    expect(body.rows.filter((row) => row.apply === "live").map((row) => row.key)).toEqual([
      "idle.shutdownAfterMs",
      "idle.deleteAfterMs",
      "diskPressure.freeBytesThreshold",
    ]);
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

describe("settings.get secrets", () => {
  const url = "ws://127.0.0.1:1";
  const destination = {
    name: "ops",
    format: "generic",
    url: "https://hooks.example/SECRET-3",
    events: ["worker.disconnected"],
    secret: "SECRET-4",
  };
  const secretKeys = ["gateway.token", "gateway.headers", "gateway.alerts.destinations"];

  it("a secret row says only whether it is set", async () => {
    const set = await worker(
      {
        gateway: {
          url,
          token: "SECRET-1",
          headers: { "x-api-key": "SECRET-2" },
          alerts: { destinations: [destination] },
        },
      },
      { withHttp: false },
    );
    const unset = await worker({}, { withHttp: false });
    const changed = await worker({ gateway: { url, token: "SECRET-0" } }, { withHttp: false });
    await changed.write({ gateway: { url, token: "SECRET-1" } });
    const removed = await worker(
      { gateway: { url, token: "SECRET-5", headers: { "x-api-key": "SECRET-6" } } },
      { withHttp: false },
    );
    await removed.write({ gateway: { url, token: "SECRET-5" } });
    // why: a credential pasted where a header name belongs is what the loader's message would quote back.
    const badHeader = await worker(
      { gateway: { url, token: "SECRET-7", headers: { "x-api-key": "SECRET-8" } } },
      { withHttp: false },
    );
    await badHeader.write({
      gateway: { url, token: "SECRET-7", headers: { "CF-Access-Client-Secret: SECRET-9": "" } },
    });

    const answers = {
      badHeader: await badHeader.read(),
      set: await set.read(),
      unset: await unset.read(),
      changed: await changed.read(),
      removed: await removed.read(),
    };

    const rowOf = (answer: { rows: Row[] }, key: string) =>
      answer.rows.find((row) => row.key === key);
    for (const key of secretKeys) {
      expect(rowOf(answers.set, key), key).toEqual({
        key,
        kind: expect.any(String),
        inFile: true,
        apply: "restart",
        secret: true,
        set: true,
        machineOnly: false,
        pending: false,
      });
      expect(rowOf(answers.unset, key), key).toMatchObject({ secret: true, set: false });
      expect(rowOf(answers.unset, key)).not.toHaveProperty("running");
    }
    expect(rowOf(answers.changed, "gateway.token")).toMatchObject({ set: true, pending: true });
    expect(rowOf(answers.changed, "gateway.headers")).toMatchObject({ set: false });
    expect(rowOf(answers.removed, "gateway.headers")).toMatchObject({ set: false, pending: true });
    expect(answers.badHeader.fileProblem).toContain("gateway.headers");
    expect(answers.badHeader.rows.filter((row) => row.pending === true)).toEqual([]);
    // why: with the file broken a secret row's `set` follows what runs.
    expect(rowOf(answers.badHeader, "gateway.token")).toMatchObject({ set: true });
    expect(rowOf(answers.badHeader, "gateway.headers")).toMatchObject({ set: true });
    expect(JSON.stringify(answers)).not.toContain("SECRET");
  });
});

describe("settings.get pending", () => {
  it("a row says pending when the file differs from what runs", async () => {
    const rig = await worker({});
    const row = (answer: { rows: Row[] }, key: string) => answer.rows.find((r) => r.key === key);
    const pendingKeys = (answer: { rows: Row[] }) =>
      answer.rows.filter((r) => r.pending === true).map((r) => r.key);

    expect(pendingKeys(await rig.read())).toEqual([]);

    await rig.write({ lease: { defaultTtlMs: 600_000 }, idle: { shutdownAfterMs: 1_000 } });
    const changed = await rig.read();
    expect(pendingKeys(changed)).toEqual(["idle.shutdownAfterMs", "lease.defaultTtlMs"]);
    expect(row(changed, "lease.defaultTtlMs")).toMatchObject({ saved: 600_000, apply: "restart" });
    expect(row(changed, "idle.shutdownAfterMs")).toMatchObject({ saved: 1_000, apply: "live" });
    expect(changed.fileProblem).toBeUndefined();

    await rig.write({ foo: { bar: 1 } });
    const unknown = await rig.read();
    expect(unknown.fileProblem).toBeUndefined();
    expect(pendingKeys(unknown)).toEqual([]);

    await rig.write({ lease: { defaultTtlMs: "soon" } });
    const broken = await rig.read();
    expect(broken.fileProblem).toContain("lease.defaultTtlMs");
    expect(broken.rows.filter((r) => "saved" in r || r.pending === true)).toEqual([]);
    expect(broken.rows.length).toBe(changed.rows.length);

    await rig.filesystem.defineFailure(rig.configPath, "EACCES");
    expect((await rig.read()).fileProblem).toContain("EACCES");
  });

  it("a file that spells http.proxyAuth in another key order is not pending, and a key whose removal breaks the file has no default", async () => {
    const reordered = await worker({ http: { proxyAuth: PROXY_AUTH } });
    await reordered.write({
      http: {
        proxyAuth: {
          audience: PROXY_AUTH.audience,
          issuer: PROXY_AUTH.issuer,
          jwksUrl: PROXY_AUTH.jwksUrl,
          header: PROXY_AUTH.header,
        },
      },
    });
    // why: only the file's own default TTL, raised past the stock maximum with a maximum beside it, loads.
    const stretched = await worker({ lease: { defaultTtlMs: 90_000_000, maxTtlMs: 100_000_000 } });

    const answer = await reordered.read();
    const stretchedRows = (await stretched.read()).rows;

    expect(answer.rows.find((row) => row.key === "http.proxyAuth")).toMatchObject({
      pending: false,
    });
    expect(stretchedRows.find((row) => row.key === "lease.maxTtlMs")).not.toHaveProperty("default");
    expect(stretchedRows.find((row) => row.key === "lease.defaultTtlMs")).toHaveProperty("default");
  });

  it("a file that lists a record's keys in another order is not pending", async () => {
    const headers = { "x-a": "1", "x-b": "2" };
    const gateway = { url: "ws://127.0.0.1:1", token: "SECRET-1" };
    const rig = await worker({ gateway: { ...gateway, headers } }, { withHttp: false });
    await rig.write({ gateway: { ...gateway, headers: { "x-b": "2", "x-a": "1" } } });

    const answer = await rig.read();

    expect(answer.fileProblem).toBeUndefined();
    expect(answer.rows.filter((row) => row.pending === true)).toEqual([]);
    expect(answer.rows.find((row) => row.key === "gateway.headers")).toMatchObject({
      set: true,
      pending: false,
    });
  });

  it("with no file, saved is each default, and a fileProblem over 2000 characters is cut with an ellipsis", async () => {
    const none = await worker(undefined);
    const answer = await none.read();
    expect(answer.fileProblem).toBeUndefined();
    const saved = answer.rows.filter((r) => "saved" in r);
    expect(saved.length).toBeGreaterThan(50);
    expect(saved.filter((r) => JSON.stringify(r.saved) !== JSON.stringify(r.default))).toEqual([]);

    const long = await worker({}, { directory: `/${"a".repeat(2100)}` });
    await long.write("{not json");
    const { fileProblem, rows } = await long.read();
    expect(rows.find((row) => row.key === "lease.defaultTtlMs")).toHaveProperty("default");
    expect(fileProblem).toHaveLength(2000);
    expect(fileProblem?.endsWith("…")).toBe(true);
  });
});

describe("settings.get on a gateway", () => {
  it("a gateway lists only its own settings, and an agent is refused", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/cfg");
    await filesystem.writeFileAtomic(
      "/cfg/config.json",
      JSON.stringify({
        gateway: { disconnectedRetentionMs: 120_000 },
        capabilities: { "agent-device": { enabled: false, leaseTtlCapMs: 10_000 } },
      }),
    );
    const { daemon, directory } = await startGateway({
      configPath: "/cfg/config.json",
      filesystem,
    });

    const keys = (
      (await daemon.dispatch("settings.get", {}, operator)) as { rows: Row[] }
    ).rows.map((row) => row.key);

    expect(keys).toEqual(
      expect.arrayContaining([
        "http.port",
        "gateway.disconnectedRetentionMs",
        "capabilities.agent-device.enabled",
        "capabilities.agent-device.leaseTtlCapMs",
      ]),
    );
    for (const absent of [
      "idle.shutdownAfterMs",
      "gateway.token",
      "gateway.headers",
      "gateway.localLeases",
      "capabilities.agent-device.command",
    ]) {
      expect(keys).not.toContain(absent);
    }
    await expect(
      daemon.dispatch("settings.get", {}, { ...operator, role: "agent" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const { secret } = await daemon.dispatch(
      "token.create",
      { label: "operator", role: "operator" },
      operator,
    );
    const client = await connectSimlockAdmin({
      credential: secret,
      endpoint: resolveDaemonSocketPath(directory),
    });
    expect((await client.getSettings()).rows.map((row) => row.key)).toEqual(keys);
    await client.close();
  });
});

describe("settings.get consoleUrl", () => {
  it("says where the console will be after a restart", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/cfg");
    const write = (contents: unknown) =>
      filesystem.writeFileAtomic("/cfg/config.json", JSON.stringify(contents));
    const { port, started } = await startOnFreePort(async (free) => {
      await write({ http: { host: "127.0.0.1", port: free } });
      // why: an empty `http` override leaves the whole block to the file, which a test's default override would pin.
      return start({
        configOverrides: { http: {} },
        configPath: "/cfg/config.json",
        filesystem,
      });
    });
    const consoleUrl = async () =>
      (
        (await started.daemon.dispatch("settings.get", {}, operator)) as {
          consoleUrl: string | null;
        }
      ).consoleUrl;

    expect(await consoleUrl()).toBe(`http://127.0.0.1:${String(port)}/`);

    await write({ http: { host: "127.0.0.1", port: port + 1 } });
    expect(await consoleUrl()).toBe(`http://127.0.0.1:${String(port + 1)}/`);

    await write({ http: { enabled: false } });
    expect(await consoleUrl()).toBeNull();

    await write({ http: { port: "soon" } });
    expect(await consoleUrl()).toBe(`http://127.0.0.1:${String(port)}/`);
  });
});

describe("settings.set on a worker", () => {
  it("an admin changes settings with PATCH /v1/settings and the daemon writes the file once and answers the rows", async () => {
    const { fileNow, patch } = await worker({ log: { level: "warn" } });

    const restartKey = await patch({ "lease.maxTtlMs": 7_200_000 });

    expect(restartKey.status).toBe(200);
    expect(await fileNow()).toEqual({ log: { level: "warn" }, lease: { maxTtlMs: 7_200_000 } });
    const row = restartKey.body.rows.find((candidate) => candidate.key === "lease.maxTtlMs");
    expect(row).toMatchObject({ apply: "restart", inFile: true, pending: true, saved: 7_200_000 });
    expect(row?.running).not.toBe(7_200_000);
  });
});
