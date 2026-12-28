import { normalize } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectSimlockAdmin } from "../admin/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { createConnectionPair } from "../ports/link/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { JsonLinesLogger, MemoryLogSink } from "../ports/logging/index.js";
import { resolveDaemonSocketPath } from "../ports/service/index.js";
import { startOnFreePort } from "../test-support/loopback-port.js";
import { DAEMON_PROTOCOL_VERSION } from "../daemon-protocol/index.js";
import { linkPair } from "../link/testing.js";
import { createHarness, driveConnection, stopTestDaemons } from "./test-server.js";
import { start, startGateway, stopDaemons } from "./test-main.js";
import { businessEvent, eventPayload } from "../test-support/events.js";

afterEach(stopDaemons);
afterEach(stopTestDaemons);

// why: a backup is the file's own text, so a test seeds spacing and a trailing newline a re-serialisation would change.
const pretty = (contents: unknown): string => `${JSON.stringify(contents, null, "\t")}\n`;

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
  options: {
    readonly withHttp?: boolean;
    readonly directory?: string;
    readonly freeDiskBytes?: number;
    readonly clock?: FakeClock;
    readonly driver?: FakeDriver;
  } = {},
) {
  const filesystem = new MemoryFilesystem(options.freeDiskBytes);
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
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.driver === undefined ? {} : { drivers: [options.driver] }),
  });
  // why: ADR 0132 §4: a daemon that runs rewrites old names itself, and a test that writes after this line cannot race it. The file goes back as the test gave it, so each case starts from the old names a user's file had.
  await vi.waitFor(() =>
    expect(started.sink.records.map(({ message }) => message)).toContain(
      "config.json was checked for old setting names",
    ),
  );
  if (file !== undefined) {
    await write(file);
    await filesystem.rm(`${configPath}.before-1.2.3`).catch(() => undefined);
  }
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
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      method: "PATCH",
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as {
        rows: Row[];
        removed?: string[];
        error?: { code: string; message: string };
      },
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
        default: "host-if-usable",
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
      "lease.admission.command",
      "lease.admission.timeoutMs",
      "gateway.token",
      "gateway.headers",
      "gateway.localLeases",
      "gateway.allowDowngrade",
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
    const { configPath, daemon, fileNow, filesystem, patch, write } = await worker({
      log: { level: "warn" },
    });
    const rowOf = (answer: { body: { rows: Row[] } }, key: string) =>
      answer.body.rows.find((candidate) => candidate.key === key);

    const restartKey = await patch({ "lease.maxTtlMs": 7_200_000 });

    expect(restartKey.status).toBe(200);
    expect(await fileNow()).toEqual({ log: { level: "warn" }, lease: { maxTtlMs: 7_200_000 } });
    const row = restartKey.body.rows.find((candidate) => candidate.key === "lease.maxTtlMs");
    expect(row).toMatchObject({ apply: "restart", inFile: true, pending: true, saved: 7_200_000 });
    expect(row?.running).not.toBe(7_200_000);

    const liveKey = await patch({ "idle.shutdownAfterMs": 120_000 });
    expect(rowOf(liveKey, "idle.shutdownAfterMs")).toMatchObject({
      apply: "live",
      pending: false,
      running: 120_000,
      saved: 120_000,
    });
    const running = (await daemon.dispatch("config.get", {}, operator)) as {
      idle: { shutdownAfterMs: number };
    };
    expect(running.idle.shutdownAfterMs).toBe(120_000);

    await patch({ idle: { deleteAfterMs: 500_000 } });
    expect((await fileNow()).idle).toEqual({ deleteAfterMs: 500_000 });

    await patch({ "http.proxyAuth": PROXY_AUTH });
    await patch({ "http.proxyAuth.header": "x-user" });
    expect((await fileNow()).http).toEqual({ proxyAuth: { ...PROXY_AUTH, header: "x-user" } });

    await patch({ "log.level": "debug", "lease.defaultTtlMs": 900_000 });
    expect(await fileNow()).toMatchObject({
      log: { level: "debug" },
      lease: { defaultTtlMs: 900_000 },
    });

    await patch({ "log.level": null });
    expect((await fileNow()).log).toEqual({});
    const before = await filesystem.readFile(configPath);
    expect((await patch({ "warmPool.targets": null })).status).toBe(200);
    expect(JSON.parse(await filesystem.readFile(configPath))).toEqual(JSON.parse(before));

    await write({ log: { level: "warn" }, eventLog: { rotateBytes: 5 } });
    const retired = await patch({ "lease.maxTtlMs": 7_200_000 });
    expect(retired.body.removed).toEqual(["eventLog.rotateBytes"]);
    expect(await fileNow()).toEqual({
      eventLog: {},
      lease: { maxTtlMs: 7_200_000 },
      log: { level: "warn" },
    });
    expect(((await filesystem.stat(configPath)).mode ?? 0) & 0o777).toBe(0o600);

    const call = (set: Record<string, unknown>) =>
      daemon.dispatch("settings.set", { set, unset: [] }, operator);
    await Promise.all([call({ "lease.defaultTtlMs": 600_000 }), call({ "log.level": "error" })]);
    expect(await fileNow()).toMatchObject({
      lease: { defaultTtlMs: 600_000, maxTtlMs: 7_200_000 },
      log: { level: "error" },
    });
  });

  it("a joined worker's gateway.url, gateway.token and http.enabled are saved in one write, and a key a gateway ignores is saved", async () => {
    // why: a joined worker needs its HTTP listener off and a token with its URL, so no one of the three is valid alone; the harness pins `http.enabled` on for the HTTP route, so this worker is called over the socket.
    const joined = await worker({ http: { enabled: false } }, { withHttp: false });
    const set = (values: Record<string, unknown>) =>
      joined.daemon.dispatch("settings.set", { set: values, unset: [] }, operator);
    const before = await joined.filesystem.readFile(joined.configPath);

    await expect(set({ "gateway.url": "ws://fleet.example" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await joined.filesystem.readFile(joined.configPath)).toBe(before);

    await set({
      "gateway.url": "ws://fleet.example",
      "gateway.token": "join-secret",
      "http.enabled": false,
    });
    expect(await joined.fileNow()).toEqual({
      gateway: { token: "join-secret", url: "ws://fleet.example" },
      http: { enabled: false },
    });

    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/cfg");
    await filesystem.writeFileAtomic("/cfg/config.json", "{}");
    const { daemon } = await startGateway({ configPath: "/cfg/config.json", filesystem });
    await daemon.dispatch(
      "settings.set",
      { set: { "idle.shutdownAfterMs": 5 }, unset: [] },
      operator,
    );
    expect(JSON.parse(await filesystem.readFile("/cfg/config.json"))).toEqual({
      idle: { shutdownAfterMs: 5 },
    });
  });

  it("a bad change is refused and the file is unchanged", async () => {
    const { configPath, daemon, filesystem, patch, read, write } = await worker({
      log: { level: "warn" },
    });
    const untouched = await filesystem.readFile(configPath);
    const secretValue = "do-not-echo-me-1f3a";
    const tooMany = Object.fromEntries(
      Array.from({ length: 51 }, (_, index) => [`log.extra${String(index)}`, 1]),
    );
    const refused: ReadonlyArray<{ readonly body: unknown; readonly message: RegExp }> = [
      {
        body: { "lease.maxTtlMs": "soon" },
        message: /^Invalid config after setting lease\.maxTtlMs: /,
      },
      {
        body: { "nope.key": 1 },
        message: /^Invalid config after setting nope\.key: .*Unknown config key/,
      },
      {
        body: { "lease.defaultTtlMs": 7_200_000, "lease.maxTtlMs": 3_600_000 },
        message: /^Invalid config after setting lease\.defaultTtlMs, lease\.maxTtlMs: /,
      },
      { body: { mode: "gateway" }, message: /^Invalid config after setting mode: / },
      {
        body: { "log.level": "debug", "lease.maxTtlMs": "soon" },
        message: /^Invalid config after setting log\.level, lease\.maxTtlMs: /,
      },
      {
        body: { idle: {}, "idle.shutdownAfterMs": 1 },
        message: /^Keys overlap: idle and idle\.shutdownAfterMs$/,
      },
      {
        body: { "gateway.token": { [secretValue]: 1 } },
        message: /^Invalid config after setting gateway\.token: /,
      },
      {
        body: { "idle..shutdownAfterMs": 1 },
        message: /^Invalid config key: idle\.\.shutdownAfterMs$/,
      },
      { body: { "__proto__.x": 1 }, message: /^Invalid config key: __proto__\.x$/ },
      { body: { "constructor.x": 1 }, message: /^Invalid config key: constructor\.x$/ },
      { body: { "prototype.x": 1 }, message: /^Invalid config key: prototype\.x$/ },
      { body: {}, message: /^The body names 1 to 50 keys$/ },
      { body: tooMany, message: /^The body names 1 to 50 keys$/ },
      {
        body: { [`a${"b".repeat(200)}`]: 1 },
        message: /^ab{200}: Invalid key in record$/,
      },
      { body: { [`a${"b".repeat(199)}`]: 1 }, message: /^Invalid config after setting ab{199}: / },
    ];

    for (const { body, message } of refused) {
      const answer = await patch(body);
      expect(answer.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(answer.body.error?.code).toBe("BAD_REQUEST");
      expect(answer.body.error?.message).toMatch(message);
      expect(answer.body.error?.message).not.toContain(secretValue);
      expect(await filesystem.readFile(configPath)).toBe(untouched);
    }

    const both = await daemon
      .dispatch("settings.set", { set: { "log.level": "info" }, unset: ["log.level"] }, operator)
      .catch((error: unknown) => error);
    expect(both).toMatchObject({
      code: "BAD_REQUEST",
      message: "Keys overlap: log.level and log.level",
    });

    // why: over the socket the same bounds hold for `set` and `unset` together; 50 keys is the most.
    const unsetKeys = (count: number) => Array.from({ length: count }, (_, i) => `a.k${String(i)}`);
    for (const input of [
      { set: {}, unset: [] },
      { set: { "log.level": "info" }, unset: unsetKeys(50) },
    ]) {
      await expect(daemon.dispatch("settings.set", input, operator)).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "A change names 1 to 50 keys",
      });
    }
    expect(await filesystem.readFile(configPath)).toBe(untouched);

    const inherited = await patch('{"idle":{"__proto__":{"shutdownAfterMs":1}}}');
    expect({}).not.toHaveProperty("shutdownAfterMs");
    expect([400, 200], JSON.stringify(inherited.body)).toContain(inherited.status);
    expect((await read()).rows.find((row) => row.key === "idle.shutdownAfterMs")?.running).toBe(
      600_000,
    );
    await write(untouched);

    // why: a hand edit naming `toString` is an unknown key, not the inherited function the loader would call.
    for (const broken of ["{nope", "[]", '{"toString":1}']) {
      await write(broken);
      const answer = await patch({ "log.level": "debug" });
      expect(answer.status, broken).toBe(400);
      expect(await filesystem.readFile(configPath)).toBe(broken);
    }

    await write(untouched);
    const changes = async () =>
      (
        (await daemon.dispatch("events.replay", {}, operator)) as readonly { event: string }[]
      ).filter((entry) => entry.event === "config.changed");
    // why: the write alone fails, so a live value swapped before the write, or an event emitted before it, shows.
    vi.spyOn(filesystem, "writeFileAtomic").mockRejectedValueOnce(new Error("EIO: write failed"));
    const failed = await patch({ "idle.shutdownAfterMs": 1_000 });
    expect(failed.status).toBe(500);
    expect(failed.body.error?.code).toBe("INTERNAL");
    expect(await changes()).toEqual([]);
    expect((await read()).rows.find((row) => row.key === "idle.shutdownAfterMs")).toMatchObject({
      running: 600_000,
      pending: false,
    });
    expect(await filesystem.readFile(configPath)).toBe(untouched);

    await daemon.dispatch(
      "settings.set",
      { set: { "log.level": "warn" }, unset: unsetKeys(49) },
      operator,
    );

    filesystem.defineFailure(configPath, "EIO");
    expect((await patch({ "log.level": "debug" })).status).toBe(500);
  });

  it("a program key and update.verify change only over the local socket", async () => {
    const { configPath, daemon, filesystem, patch } = await worker({
      capabilities: { "agent-device": { command: "/opt/ad" } },
      gateway: { admission: { command: ["/opt/admit"] } },
      lease: { admission: { command: ["/opt/rank"] } },
      update: { verify: true },
    });
    const untouched = await filesystem.readFile(configPath);
    const program = "names a program the daemon runs";
    const keys = [
      {
        key: "update.verify",
        why: "says whether an update checks who built the release",
        parent: "update",
        file: true,
        other: false,
      },
      {
        key: "capabilities.agent-device.command",
        why: program,
        parent: "capabilities.agent-device",
        file: "/opt/ad",
        other: "/opt/other",
      },
      {
        key: "gateway.admission.command",
        why: program,
        parent: "gateway.admission",
        file: ["/opt/admit"],
        other: ["/opt/other"],
      },
      {
        key: "lease.admission.command",
        why: program,
        parent: "lease.admission",
        file: ["/opt/rank"],
        other: ["/opt/other"],
      },
    ];

    const inFile = async (key: string): Promise<unknown> =>
      key
        .split(".")
        .reduce<unknown>(
          (value, part) => (value as Record<string, unknown> | undefined)?.[part],
          JSON.parse(await filesystem.readFile(configPath)),
        );

    for (const { file, key, other, parent, why } of keys) {
      const field = key.slice(parent.length + 1);
      const message = `${key} ${why}. Set it on the daemon's machine with simlock config set.`;
      const bodies = [
        { [key]: 5 },
        { [key]: other },
        { [parent]: { [field]: other } },
        { [key]: null },
      ];
      for (const body of bodies) {
        const answer = await patch(body);
        expect(answer.status, JSON.stringify(body)).toBe(403);
        expect(answer.body.error).toEqual({ code: "FORBIDDEN", message });
        expect(await filesystem.readFile(configPath)).toBe(untouched);
      }
      expect((await patch({ [parent]: { [field]: file } })).status).toBe(200);

      // why: the refusal reads where a call came in from, so each is a real connection: a worker's uplink, and a remote session of a token and of a proxy sign-in.
      const uplink = linkPair();
      daemon.acceptUplink(uplink.worker);
      const sessions = [{ via: "token" as const }, { via: "proxy" as const }].map(({ via }) => {
        const [serverEnd, callerEnd] = createConnectionPair();
        daemon.acceptSession(Object.assign(serverEnd, { closeWith: () => undefined }), {
          ...operator,
          principal: `session-${via}`,
          via,
        });
        return driveConnection(callerEnd);
      });
      for (const caller of [driveConnection(uplink.gateway), ...sessions]) {
        await caller.request("hello", {
          clientVersion: "test",
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          principal: "caller",
        });
        expect(
          await caller.request("settings.set", { set: { [key]: other }, unset: [] }),
        ).toMatchObject({ ok: false, error: { code: "FORBIDDEN", message } });
      }
      expect(await inFile(key)).toEqual(file);
      await daemon.dispatch("settings.set", { set: { [key]: other }, unset: [] }, operator);
      expect(await inFile(key)).toEqual(other);
      await filesystem.writeFileAtomic(configPath, untouched);
    }

    const { daemon: gateway } = await startGateway();
    await expect(
      gateway.dispatch(
        "settings.set",
        { set: { "gateway.admission.command": ["/opt/admit"] }, unset: [] },
        { ...operator, via: "token" },
      ),
      "a gateway names the command that reaches it on a machine that also runs a worker",
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message:
        "gateway.admission.command names a program the daemon runs. Set it on the daemon's machine with simlock --gateway config set.",
    });
  });

  it("gateway.allowDowngrade cannot be changed over the gateway's link, named itself, inside gateway or by a removal, and can be on the worker's machine", async () => {
    const { configPath, daemon, filesystem } = await worker({});
    const uplink = linkPair();
    daemon.acceptUplink(uplink.worker);
    const gateway = driveConnection(uplink.gateway);
    await gateway.request("hello", {
      clientVersion: "test",
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      principal: "gw",
    });
    const set = async (values: Record<string, unknown>, unset: string[] = []) =>
      gateway.request("settings.set", { set: values, unset });
    const refused = {
      ok: false,
      error: {
        code: "FORBIDDEN",
        message:
          "gateway.allowDowngrade is this worker's own say over its gateway. Set it on the worker's machine with simlock config set.",
      },
    };

    expect(await set({ "gateway.allowDowngrade": true })).toMatchObject(refused);
    expect(await set({ gateway: { label: "mini", allowDowngrade: true } })).toMatchObject(refused);
    expect(await set({ "gateway.label": "mini" })).toMatchObject({ ok: true });

    await daemon.dispatch(
      "settings.set",
      { set: { "gateway.allowDowngrade": true }, unset: [] },
      operator,
    );
    const allowed = await filesystem.readFile(configPath);
    expect(allowed).toContain('"allowDowngrade": true');
    expect(await set({ gateway: { label: "other" } })).toMatchObject(refused);
    expect(await set({}, ["gateway.allowDowngrade"])).toMatchObject(refused);
    expect(await set({}, ["gateway"])).toMatchObject(refused);
    expect(await filesystem.readFile(configPath)).toBe(allowed);
  });

  it("a change emits config.changed with the keys, how they applied and the caller, and a refusal emits none", async () => {
    const { daemon } = await worker({});
    const change = (set: Record<string, unknown>, unset: string[] = []) =>
      daemon.dispatch("settings.set", { set, unset }, operator).catch(() => undefined);
    const changes = async () =>
      (
        (await daemon.dispatch("events.replay", {}, operator)) as readonly {
          event: string;
          payload: unknown;
        }[]
      )
        .filter((entry) => entry.event === "config.changed")
        .map((entry) => entry.payload);

    await change({ "idle.shutdownAfterMs": 120_000 });
    await change({ "log.level": "debug" });
    await change({
      "idle.deleteAfterMs": 240_000,
      "lease.maxTtlMs": 7_200_000,
    });
    await change({ "lease.maxTtlMs": "soon" });
    await change({}, ["idle.deleteAfterMs"]);

    const requesterId = "test-operator";
    const live = { applied: "live", requesterId };
    const restart = { applied: "restart", requesterId };
    expect(await changes()).toEqual([
      { ...live, keys: ["idle.shutdownAfterMs"] },
      { ...restart, keys: ["log.level"] },
      { ...restart, keys: ["idle.deleteAfterMs", "lease.maxTtlMs"] },
      { ...live, keys: ["idle.deleteAfterMs"] },
    ]);
    expect(JSON.stringify(await changes())).not.toMatch(/7200000|240000|120000/);
  });

  it("a saved live key is used on the next run of everything that reads it", async () => {
    const GIB = 1024 ** 3;
    const { daemon, patch, write } = await worker({}, { freeDiskBytes: 20 * GIB });
    const pressure = async () =>
      (
        (await daemon.dispatch("events.replay", {}, operator)) as readonly {
          event: string;
          payload: unknown;
        }[]
      )
        .filter((entry) => entry.event === "disk.pressure-detected")
        .map((entry) => entry.payload);
    const cleanup = () => daemon.dispatch("cleanup.run", {}, operator);

    await cleanup();
    expect(await pressure()).toEqual([]);

    await patch({ "diskPressure.freeBytesThreshold": 30 * GIB });
    await cleanup();
    expect(await pressure()).toEqual([{ freeBytes: 20 * GIB, threshold: 30 * GIB }]);

    const started = (await daemon.dispatch("events.replay", {}, operator)) as readonly {
      event: string;
      payload: { configSnapshot: { diskPressure: unknown } };
    }[];
    expect(
      started.find((entry) => entry.event === "daemon.started")?.payload.configSnapshot
        .diskPressure,
    ).toEqual({ freeBytesThreshold: 10 * GIB });

    await patch({ "diskPressure.freeBytesThreshold": null });
    await cleanup();
    await write({ diskPressure: { freeBytesThreshold: 40 * GIB } });
    await patch({ "log.level": "debug" });
    await cleanup();
    expect(await pressure()).toHaveLength(1);

    // why: a driver with the seed verbs, so `seed.make` reaches the settler through the real daemon.
    class SeedDriver extends FakeDriver {
      readonly made: string[] = [];
      async ensureSeed() {
        this.made.push("made");
        return { leases: 0, settled: true, sourceId: "seed-1" };
      }
      async settleSeed(sourceId: string) {
        return { reason: "idle" as const, settledAfterMs: 1, sourceId };
      }
    }
    const clock = new FakeClock(1_000);
    const driver = new SeedDriver({ availableOsVersions: ["26.5"], clock, platform: "ios" });
    const seeding = await worker({}, { clock, driver, freeDiskBytes: 20 * GIB });
    await seeding.patch({ "diskPressure.freeBytesThreshold": 30 * GIB });
    const heard: unknown[] = [];
    const made = seeding.daemon.dispatch(
      "seed.make",
      { model: "iPhone 16", platform: "ios" },
      { ...operator, onSeedProgress: (_kind: unknown, progress: unknown) => heard.push(progress) },
    );
    for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(heard).toEqual([{ reason: "disk-pressure", stage: "waiting" }]);
    expect(driver.made).toEqual([]);

    await seeding.patch({ "diskPressure.freeBytesThreshold": null });
    clock.advance(5 * 60_000);
    await made;
    expect(driver.made).toEqual(["made"]);

    // why: a daemon through `startDaemon` deletes a virtual device at release and its warm pool keeps none, so a device the idle rules judge is seeded in a harness whose `settings.set` is wired over live holders.
    const idleSpec = {
      physical: false,
      model: "iPhone 16",
      osVersion: "26.5",
      platform: "ios",
    } as const;
    const seedReady = async (harness: Awaited<ReturnType<typeof createHarness>>) => {
      const made = await harness.driver.provision(idleSpec);
      const device = await harness.registry.registerDevice({
        driverData: made.driverData,
        driverDeviceId: made.deviceId,
        provisionDuration: 0,
        spec: idleSpec,
      });
      await harness.registry.transitionDevice(
        device.id,
        "ready",
        businessEvent("device.ready", { bootDuration: 0, deviceId: device.id }),
      );
      return device;
    };
    const stateOf = (harness: Awaited<ReturnType<typeof createHarness>>, id: string) =>
      harness.registry.snapshot.devices.find((device) => device.id === id)?.state;
    const save = (harness: Awaited<ReturnType<typeof createHarness>>, key: string, value: number) =>
      harness.daemon.dispatch("settings.set", { set: { [key]: value }, unset: [] }, operator);

    const released = await createHarness({ liveSettings: true });
    const leasedThenReleased = await seedReady(released);
    await released.registry.createLease({
      deviceId: leasedThenReleased.id,
      requesterId: "agent-1",
      ownerId: "agent-1",
      ttlMs: 60_000,
      ttlDeadline: 2_000,
    });
    const lease = released.registry.snapshot.leases.find(
      (entry) => entry.deviceId === leasedThenReleased.id,
    );
    await released.registry.beginRelease(lease?.id ?? "");
    await released.registry.transitionDevice(
      leasedThenReleased.id,
      "ready",
      businessEvent("device.reclaimed", {
        deviceId: leasedThenReleased.id,
        duration: 0,
        strategy: "erase",
      }),
    );
    released.clock.advance(5_000);
    await released.daemon.dispatch("cleanup.run", {}, operator);
    expect(stateOf(released, leasedThenReleased.id)).toBe("ready");
    await save(released, "idle.shutdownAfterMs", 1_000);
    await released.daemon.dispatch("cleanup.run", {}, operator);
    expect(stateOf(released, leasedThenReleased.id)).toBe("shutdown");

    released.clock.advance(20_000);
    await released.daemon.dispatch("cleanup.run", {}, operator);
    expect(stateOf(released, leasedThenReleased.id)).toBe("shutdown");
    await save(released, "idle.deleteAfterMs", 10_000);
    await released.daemon.dispatch("cleanup.run", {}, operator);
    expect(stateOf(released, leasedThenReleased.id)).toBe("deleted");

    const pooled = await createHarness({ liveSettings: true, warmPool: { enabled: true } });
    const neverLeased = await seedReady(pooled);
    await pooled.engine.convergeRunningCapacity();
    const trigger = async () => {
      pooled.eventBus.emit(
        "daemon.started",
        eventPayload("daemon.started", { configSnapshot: {}, version: "test" }),
        "test",
      );
      await pooled.engine.settle();
    };
    pooled.clock.advance(5_000);
    await trigger();
    expect(stateOf(pooled, neverLeased.id)).toBe("ready");
    await save(pooled, "idle.shutdownAfterMs", 1_000);
    await trigger();
    expect(stateOf(pooled, neverLeased.id)).toBe("shutdown");
  });
});

// why: ADR 0132: a file with old names is read as the new ones, and a change carries them over with one backup.
describe("old setting names in config.json", () => {
  const records = (sink: { readonly records: readonly { level: string; message: string }[] }) =>
    sink.records.map(({ level, message }) => `${level}: ${message}`);

  it("applies limits and ramBudget under the new names and logs one info line each, with no value", async () => {
    const { sink, daemon } = await worker({
      limits: { maxRunning: 2, ios: { maxRunning: 1 } },
      ramBudget: { iosBytesPerDevice: 999_999_937 },
      capacity: { config: { limits: { maxRunning: 7 } } },
    });
    const config = (await daemon.dispatch("config.get", {}, operator)) as {
      capacity: { config: { limits: unknown; ramBudget: { iosBytesPerDevice: number } } };
    };

    expect(config.capacity.config.limits).toMatchObject({ maxRunning: 7, ios: { maxRunning: 1 } });
    expect(config.capacity.config.ramBudget.iosBytesPerDevice).toBe(999_999_937);
    const lines = records(sink).filter((line) => line.includes("config.json:"));
    expect(lines).toEqual([
      "info: config.json: limits is now capacity.config.limits",
      "info: config.json: ramBudget is now capacity.config.ramBudget",
      "warn: config.json: limits.maxRunning was dropped: capacity.config.limits.maxRunning is set too",
    ]);
    expect(lines.join()).not.toContain("999999937");
  });

  it("drops limits under the fixed strategy and eventLog.rotateBytes with one warn line each and no unknown-key line", async () => {
    const { sink } = await worker({
      capacity: { strategy: "fixed" },
      limits: { maxRunning: 9 },
      eventLog: { rotateBytes: 5 },
    });

    const lines = records(sink);
    expect(lines.filter((line) => line.includes("config.json:"))).toEqual([
      'warn: config.json: limits was dropped: capacity.strategy is "fixed", which does not use it',
      "warn: config.json: eventLog.rotateBytes was dropped: it is no longer used",
    ]);
    expect(lines.filter((line) => line.includes("Unknown config key"))).toEqual([]);
  });

  it("a gateway with limits logs the one info line, then ignores capacity", async () => {
    const filesystem = new MemoryFilesystem();
    await filesystem.mkdirp("/cfg");
    await filesystem.writeFileAtomic(
      "/cfg/config.json",
      JSON.stringify({ limits: { maxRunning: 2 } }),
    );
    const sink = new MemoryLogSink();
    await startGateway({
      configPath: "/cfg/config.json",
      filesystem,
      logger: new JsonLinesLogger({ clock: new FakeClock(1_000), level: "debug", sink }),
    });

    expect(
      records(sink).filter((line) => line.includes("config.json:") || line.includes("Ignoring")),
    ).toEqual([
      "info: config.json: limits is now capacity.config.limits",
      'warn: Ignoring "capacity": it configures a worker, and this daemon runs in gateway mode.',
    ]);
  });

  it("refuses a start's wrong value under an old name by the new name and says where the file sets it", async () => {
    await expect(worker({ limits: { maxRunning: 0 } })).rejects.toThrow(
      'Invalid config value for "capacity.config.limits.maxRunning": expected a positive integer (config.json sets it as limits.maxRunning)',
    );
    await expect(worker({ limits: 5 })).rejects.toThrow(
      'Invalid config value for "capacity.config.limits": expected an object (config.json sets it as limits)',
    );
    await expect(
      worker({
        capacity: { config: { limits: { maxRunning: 0 } } },
        limits: { ios: { maxRunning: 1 } },
      }),
    ).rejects.toThrow(/expected a positive integer$/);
  });

  it("shows the new names' rows while the file still has old names", async () => {
    const { read } = await worker({ limits: { maxRunning: 41 } });
    const machine = (await (await worker({})).read()).rows.find((row) => row.key === "capacity");

    const capacity = (await read()).rows.find((row) => row.key === "capacity");
    expect(capacity).toMatchObject({ inFile: true });
    // why: the default is what the machine would run with no `capacity`, so the file's 41 is not in it.
    expect(capacity?.default).toEqual(machine?.default);
    expect(JSON.stringify(capacity?.default)).not.toContain('"maxRunning":41');
  });

  it("carries the old names over in the change's own write, keeps the old file once, and reports what it dropped", async () => {
    const { patch, fileNow, filesystem, sink, configPath } = await worker(
      pretty({
        limits: { maxRunning: 2 },
        ramBudget: { iosBytesPerDevice: 5 },
        capacity: { config: { limits: { maxRunning: 7 } } },
        eventLog: { rotateBytes: 5 },
      }),
    );
    const old = await filesystem.readFile(configPath);

    const atStart = records(sink).length;
    const first = await patch({ "log.level": "warn" });

    expect(first.status).toBe(200);
    expect(first.body.removed).toEqual(["limits.maxRunning", "eventLog.rotateBytes"]);
    expect(await fileNow()).toEqual({
      capacity: { config: { limits: { maxRunning: 7 }, ramBudget: { iosBytesPerDevice: 5 } } },
      eventLog: {},
      log: { level: "warn" },
    });
    const backup = normalize(`${configPath}.before-1.2.3`);
    expect(await filesystem.readFile(backup)).toBe(old);
    expect(((await filesystem.stat(backup)).mode ?? 0) & 0o777).toBe(0o600);
    expect(
      records(sink)
        .slice(atStart)
        .filter((line) => line.includes("config.json:")),
    ).toEqual([
      "info: config.json: ramBudget is now capacity.config.ramBudget",
      "warn: config.json: limits.maxRunning was dropped: capacity.config.limits.maxRunning is set too",
      "warn: config.json: eventLog.rotateBytes was dropped: it is no longer used",
    ]);
    expect(records(sink).slice(atStart)).toContain(
      `info: config.json now has the new setting names. The old file is ${backup}`,
    );

    await patch({ "log.level": "error" });
    expect(await filesystem.readFile(backup)).toBe(old);
  });

  const both = (one: number, two: number) => ({
    limits: {
      maxRunning: one,
      ios: { maxDevices: one, maxRunning: one },
      android: { maxDevices: one, maxRunning: one },
    },
    ramBudget: {
      iosBytesPerDevice: one,
      iosSlimBytesPerDevice: one,
      androidBytesPerDevice: one,
      androidSlimBytesPerDevice: one,
    },
    capacity: {
      config: {
        limits: {
          maxRunning: two,
          ios: { maxDevices: two, maxRunning: two },
          android: { maxDevices: two, maxRunning: two },
        },
        ramBudget: {
          iosBytesPerDevice: two,
          iosSlimBytesPerDevice: two,
          androidBytesPerDevice: two,
          androidSlimBytesPerDevice: two,
        },
      },
    },
    eventLog: { rotateBytes: one },
  });

  it.each([
    ["only eventLog.rotateBytes", { eventLog: { rotateBytes: 5 } }, ["eventLog.rotateBytes"]],
    [
      "limits under the fixed strategy",
      { capacity: { strategy: "fixed" }, limits: { maxRunning: 9 } },
      ["limits"],
    ],
    [
      "every one of the ten old names beside its new one",
      both(1, 2),
      [
        "limits.maxRunning",
        "limits.ios.maxDevices",
        "limits.ios.maxRunning",
        "limits.android.maxDevices",
        "limits.android.maxRunning",
        "ramBudget.iosBytesPerDevice",
        "ramBudget.iosSlimBytesPerDevice",
        "ramBudget.androidBytesPerDevice",
        "ramBudget.androidSlimBytesPerDevice",
        "eventLog.rotateBytes",
      ],
    ],
  ])(
    "a change on a file with %s keeps the old file and names what it dropped",
    async (_name, file, dropped) => {
      const { patch, filesystem, configPath } = await worker(pretty(file));
      const old = await filesystem.readFile(configPath);

      const changed = await patch({ "log.level": "warn" });

      expect(changed.status).toBe(200);
      expect(changed.body.removed).toEqual(dropped);
      expect(await filesystem.readFile(`${configPath}.before-1.2.3`)).toBe(old);
    },
  );

  it("keeps a backup that is already there and still makes the change; a refused change writes neither", async () => {
    const { patch, fileNow, filesystem, configPath, write, sink } = await worker({
      limits: { maxRunning: 2 },
    });
    await filesystem.writeFileAtomic(`${configPath}.before-1.2.3`, "mine");

    expect((await patch({ "log.level": "warn" })).status).toBe(200);
    expect(await filesystem.readFile(`${configPath}.before-1.2.3`)).toBe("mine");
    expect(records(sink)).toContain(
      `info: config.json now has the new setting names. ${normalize(`${configPath}.before-1.2.3`)} was already there and was kept`,
    );
    expect(await fileNow()).toMatchObject({ capacity: { config: { limits: { maxRunning: 2 } } } });

    await filesystem.rm(`${configPath}.before-1.2.3`);
    const refused = { limits: { maxRunning: 2 }, nope: 1 };
    await write(refused);
    expect((await patch({ "log.level": "warn" })).status).toBe(400);
    expect(await fileNow()).toEqual(refused);
    expect(await filesystem.exists(`${configPath}.before-1.2.3`)).toBe(false);
  });

  it("refuses to set or clear an old name, and a strategy the carried names do not fit, writing nothing", async () => {
    const { patch, fileNow, filesystem, configPath, write } = await worker({
      limits: { maxRunning: 2 },
    });
    const before = await fileNow();

    for (const [body, name] of [
      [{ "limits.maxRunning": 4 }, "limits"],
      [{ "limits.maxRunning": null }, "limits"],
      [{ "limits.maxRunning": 4, "capacity.config": null }, "limits"],
      [{ "ios.slim.categories": ["siri"] }, "ios.slim.categories"],
      [{ "ios.slim.categories": null }, "ios.slim.categories"],
      [{ "ios.slim": { categories: ["siri"] } }, "ios.slim.categories"],
      [{ "ios.slim.include": ["com.apple.apsd"] }, "ios.slim.include"],
    ] as const) {
      const refused = await patch(body);
      expect(refused.status).toBe(400);
      expect(refused.body.error?.message).toContain(`Unknown config key: "${name}"`);
    }
    const strategy = await patch({ "capacity.strategy": "fixed" });
    expect(strategy.status).toBe(400);
    expect(strategy.body.error?.message).toContain('Unknown config key: "capacity.config.limits"');
    expect(await fileNow()).toEqual(before);
    expect(await filesystem.exists(`${configPath}.before-1.2.3`)).toBe(false);

    await write({});
    const empty = await patch({ "limits.maxRunning": 4 });
    expect(empty.status).toBe(400);
    expect(empty.body.error?.message).toBe(
      'Invalid config after setting limits.maxRunning: Unknown config key: "limits"',
    );
  });

  it("adds the old name to a refusal only when the change does not name the setting", async () => {
    const { patch, write } = await worker({ limits: { maxRunning: 2 } });

    const named = await patch({ "capacity.config.limits.maxRunning": 0 });
    expect(named.status).toBe(400);
    expect(named.body.error?.message).not.toContain("config.json sets it as");

    await write({ limits: { maxRunning: 0 } });
    const other = await patch({ "log.level": "warn" });
    expect(other.status).toBe(400);
    expect(other.body.error?.message).toContain("(config.json sets it as limits.maxRunning)");

    // why: the new name's own value is the one refused, so the addition would blame an old value that lost.
    await write({
      limits: { maxRunning: 2, ios: { maxRunning: 1 } },
      capacity: { config: { limits: { maxRunning: 0 } } },
    });
    const winner = await patch({ "log.level": "warn" });
    expect(winner.status).toBe(400);
    expect(winner.body.error?.message).toContain("capacity.config.limits.maxRunning");
    expect(winner.body.error?.message).not.toContain("config.json sets it as");
  });

  it("keeps config.json a link: the target has the change and the backup is beside the link", async () => {
    const { patch, filesystem, configPath } = await worker({ log: { level: "info" } });
    await filesystem.mkdirp("/kept");
    await filesystem.writeFileAtomic(
      "/kept/real.json",
      JSON.stringify({ limits: { maxRunning: 2 } }),
    );
    await filesystem.rm(configPath);
    filesystem.defineSymlink(configPath, "/kept/real.json");

    expect((await patch({ "log.level": "warn" })).status).toBe(200);

    expect((await filesystem.lstat(configPath)).kind).toBe("symlink");
    expect(JSON.parse(await filesystem.readFile("/kept/real.json"))).toEqual({
      capacity: { config: { limits: { maxRunning: 2 } } },
      log: { level: "warn" },
    });
    expect(await filesystem.exists(`${configPath}.before-1.2.3`)).toBe(true);
  });
});
