import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  mintJoinToken,
  type TestEnv,
  waitFor,
  withDaemon,
  withHttpDaemon,
} from "./helpers/index.js";
import { tarOf } from "../src/test-support/tar.js";

interface WorkerView {
  readonly id: string;
  readonly label?: string;
  readonly connection: "connected" | "disconnected" | "incompatible";
  readonly catalog: readonly { readonly platform: string; readonly models: readonly string[] }[];
}

interface Grant {
  readonly lease: {
    readonly id: string;
    readonly ttlDeadline: number;
    readonly worker?: { readonly id: string; readonly label?: string };
  };
}

interface WorkerSpec {
  readonly label: string;
  readonly models: readonly string[];
  readonly limits?: Record<string, unknown>;
  /** why: config a test needs on this worker beyond the join, such as the pool a warm grant waits for. */
  readonly config?: Record<string, unknown>;
}

interface Fleet {
  readonly gateway: TestEnv;
  readonly workers: readonly TestEnv[];
  readonly baseUrl: string;
}

/**
 * why: A gateway plus its workers, all as separate daemons with their own `SIMLOCK_HOME` (and so
 * their own instance identity), joined over a real uplink.
 *
 * Returns only once the gateway can actually *serve* each worker's models, not merely once the
 * sockets are `connected`: a worker's catalog arrives on its own schedule after the uplink
 * opens, and leasing before it lands fails for a reason that has nothing to do with what any of
 * these tests are about.
 */
async function startFleet(specs: readonly WorkerSpec[], agentId: string): Promise<Fleet> {
  // why: `driver: "none"`: a gateway starts no drivers and warns about every worker-only key in its
  // config (ADR 0005 §2), so it gets no fake-driver wiring and no capacity seeding.
  const { env: gateway, port } = await withHttpDaemon((port) => ({
    agentId,
    configOverrides: { http: { enabled: true, host: "127.0.0.1", port } },
    role: "gateway",
    driver: "none",
  }));

  const workers: TestEnv[] = [];
  for (const spec of specs) {
    const worker = await withDaemon({
      agentId,
      configOverrides: {
        gateway: {
          label: spec.label,
          token: await mintJoinToken(gateway),
          url: `ws://127.0.0.1:${port}`,
        },
        ...(spec.limits === undefined ? {} : { limits: spec.limits }),
        ...spec.config,
      },
      // why: Before the daemon starts, not after: the worker reports its catalog as its uplink
      // opens, and the gateway would otherwise only see these models on its 30s refresh.
      driverScript: { android: { knownModels: [...spec.models], availableOsVersions: ["35"] } },
    });
    workers.push(worker);
  }

  await waitFor(
    async () => {
      const listed = await gateway.cli(["worker", "list", "--json"]);
      if (listed.code !== 0) return false;
      const views = (listed.json as { workers: WorkerView[] }).workers;
      if (views.length !== specs.length) return false;
      return specs.every((spec) =>
        views.some(
          (view) =>
            view.label === spec.label &&
            view.connection === "connected" &&
            spec.models.every((model) =>
              view.catalog.some(
                (entry) => entry.platform === "android" && entry.models.includes(model),
              ),
            ),
        ),
      );
    },
    { label: "every worker joined the gateway and its catalog arrived", timeout: 30_000 },
  );

  return { baseUrl: `http://127.0.0.1:${port}`, gateway, workers };
}

interface SseFrame {
  readonly event: string;
  readonly data: unknown;
}

async function readSse(response: Response): Promise<SseFrame[]> {
  const frames: SseFrame[] = [];
  for (const raw of (await response.text()).split("\n\n")) {
    if (raw.trim() === "" || raw.startsWith(":")) continue;
    let event: string | undefined;
    let data = "";
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (event !== undefined) frames.push({ data: JSON.parse(data) as unknown, event });
  }
  return frames;
}

function chunksOf(frames: readonly SseFrame[], stream: "stdout" | "stderr"): string {
  return frames
    .filter((frame) => frame.event === "output")
    .map((frame) => frame.data as { stream: string; chunk: string })
    .filter((chunk) => chunk.stream === stream)
    .map((chunk) => chunk.chunk)
    .join("");
}

async function agentAuth(gateway: TestEnv): Promise<Record<string, string>> {
  const created = await gateway.cli(["token", "create", "--role", "agent"]);
  expect(created.code).toBe(0);
  return {
    authorization: `Bearer ${(created.json as { secret: string }).secret}`,
    "content-type": "application/json",
  };
}

function isQueuedAt(event: unknown, position: number): boolean {
  return (
    typeof event === "object" &&
    event !== null &&
    (event as Record<string, unknown>).stage === "queued" &&
    (event as Record<string, unknown>).queuePosition === position
  );
}

interface DoctorFinding {
  readonly kind: string;
  readonly remedy: string;
}

const PROXY_AUTH = {
  audience: "simlock",
  header: "x-proxy-jwt",
  issuer: "https://proxy.invalid",
  jwksUrl: "https://proxy.invalid/keys",
};

const alertTo = (url: string) => ({
  events: ["worker.connected"],
  format: "slack",
  name: "hook",
  url,
});

const findingsOf = (json: unknown) => (json as { findings: DoctorFinding[] }).findings;

/**
 * why: `daemon restart` hands over to a detached process that starts the next daemon and then asks it
 * how it is (`daemon.update`). A CLI command sent before that starts a daemon of its own, and the late
 * one outlives the test, so this reads the log and sends nothing.
 */
async function restarted(env: TestEnv, logged: number): Promise<void> {
  await waitFor(
    async () => {
      const since = (await readFile(env.logPath, "utf8")).slice(logged);
      const started = since.lastIndexOf('"Daemon started"');
      return started !== -1 && since.includes('"operation":"daemon.update"', started);
    },
    { label: "the restarted daemon answered the process that started it", timeout: 15_000 },
  );
}

/**
 * why: Runs every command one finding prints, as printed but for its placeholders, and checks that
 * the finding has ended. A placeholder with several values runs its command once for each.
 */
async function runRemedy(
  env: TestEnv,
  roleFlag: "" | "--gateway ",
  kind: string,
  fill: Readonly<Record<string, readonly string[]>> = {},
): Promise<void> {
  const finding = findingsOf((await env.cli(["doctor"])).json).find((entry) => entry.kind === kind);
  const commands = [...(finding?.remedy ?? "").matchAll(/`([^`]+)`/g)].map(
    ([, text]) => text ?? "",
  );
  expect(commands, kind).not.toEqual([]);
  const program = `simlock ${roleFlag}`;
  for (const command of commands) {
    // why: `env.cli` adds the role's flag itself, so the printed one is checked here and left out.
    expect(command.startsWith(program), command).toBe(true);
    const words = command.slice(program.length).match(/'[^']*'|\S+/g) ?? [];
    const args = words.map((word) => word.replace(/^'|'$/g, ""));
    const placeholder = Object.keys(fill).find((name) => command.includes(name)) ?? "";
    for (const value of fill[placeholder] ?? [""]) {
      const filled = args.map((arg) =>
        placeholder === "" ? arg : arg.replace(placeholder, value),
      );
      expect(filled.join(" ")).not.toMatch(/<[a-z-]+>/);
      const logged = (await readFile(env.logPath, "utf8")).length;
      const ran = await env.cli(filled);
      expect(ran.code, `${filled.join(" ")}: ${ran.stderr}`).toBe(0);
      if (filled.join(" ") === "daemon restart") await restarted(env, logged);
    }
  }
  const left = findingsOf((await env.cli(["doctor"])).json).map((entry) => entry.kind);
  expect(left, `after the printed commands of ${kind}`).not.toContain(kind);
}

describe("gateway smoke", () => {
  it("leases and execs through a gateway from the CLI, with the tool's own exit code and its stdout byte for byte", async () => {
    const { gateway, workers } = await startFleet(
      [{ label: "worker-a", models: ["Pixel 8"] }],
      "smoke-agent",
    );

    // why: 1. Leasing is identical against a gateway (the CLI reference) -- same
    //    flags, same grant line, plus a `worker` block saying where it landed.
    const leased = await gateway.cli(
      ["lease", "--platform", "android", "--device", "Pixel 8", "--detach"],
      { timeout: 30_000 },
    );
    expect(leased.code).toBe(0);
    const grant = leased.json as Grant;
    expect(grant.lease.worker?.label).toBe("worker-a");
    expect(grant.lease.id.startsWith(`${grant.lease.worker?.id ?? ""}.`)).toBe(true);

    const worker = workers[0];
    // why: Thrown rather than optional-chained: a fleet with no worker means the harness is broken,
    // and reading through `undefined` would surface that as a TypeError three lines later
    // instead of as this sentence.
    if (worker === undefined) throw new Error("expected the fleet to have a worker");
    const workerStatus = await worker.cli(["status", "--json"], { timeout: 30_000 });
    expect(workerStatus.code).toBe(0);
    const workerLeases = (workerStatus.json as { leases: { requesterId: string }[] }).leases;
    expect(workerLeases).toHaveLength(1);
    expect(workerLeases[0]?.requesterId).toMatch(/^gw:[^:]+:smoke-agent$/);

    // why: 3. The CLI branches on `status.get`'s `mode`: against a gateway `simlock adb` sends
    //    `device.exec` instead of spawning locally, prints what streams back on the matching
    //    stream, and exits with the tool's own code. Nothing else in the suite runs that branch.
    //    The harness spawns the CLI with a stdin pipe it never closes, as a real caller might; the
    //    CLI must not read it without `--stdin`, so the command gets `""`.
    const exec = await gateway.cli(
      [
        "adb",
        "--lease",
        grant.lease.id,
        "devices",
        "--fake-exec-stderr=a warning",
        "--fake-exec-exit=3",
        "--fake-exec-echo-stdin",
      ],
      { timeout: 30_000 },
    );
    expect(exec.code).toBe(3);
    expect(exec.stderr).toContain("a warning");
    expect(JSON.parse(exec.stdout)).toEqual({
      argv: [
        "/fake/android",
        "devices",
        "--fake-exec-stderr=a warning",
        "--fake-exec-exit=3",
        "--fake-exec-echo-stdin",
      ],
      // why: `device.exec` runs in the lease's folder on the worker, which lives under lease-files.
      cwd: expect.stringContaining("lease-files"),
      platform: "android",
      stdin: "",
    });

    // why: #2108: `adb exec-out screencap -p > out.png` through a farm came back with `ef bf bd` for the PNG's first byte. The PNG signature, bytes that are no UTF-8 (`ff`, a lone `80`, `c3` before a non-continuation) and one valid UTF-8 pair (`c3 a9`) must all arrive as written.
    const binary = await gateway.cli(
      [
        "adb",
        "--lease",
        grant.lease.id,
        "exec-out",
        "screencap",
        "-p",
        "--fake-exec-silent",
        "--fake-exec-stdout-hex=89504e470d0a1a0aff80c328c3a9",
      ],
      { timeout: 30_000 },
    );
    expect(binary.code, binary.stderr).toBe(0);
    expect(binary.stdoutBytes.toString("hex")).toBe("89504e470d0a1a0aff80c328c3a9");

    // why: the same bytes on the tool's stderr reach the CLI's own stderr, through the real `stderrBytes` sink, not stdout.
    const binaryStderr = await gateway.cli(
      [
        "adb",
        "--lease",
        grant.lease.id,
        "exec-out",
        "screencap",
        "--fake-exec-silent",
        "--fake-exec-stderr-hex=ff80c328c3a9",
      ],
      { timeout: 30_000 },
    );
    expect(binaryStderr.code, binaryStderr.stderr).toBe(0);
    expect(binaryStderr.stderrBytes.toString("hex")).toBe("ff80c328c3a9");
    expect(binaryStderr.stdoutBytes.toString("hex")).toBe("");

    // why: a command still running when its lease ends is stopped on the worker, and the CLI exits with the relayed code, naming the lease by the gateway's id.
    const long = gateway.cliBackground([
      "adb",
      "--lease",
      grant.lease.id,
      "logcat",
      "--fake-exec-pid",
      "--fake-exec-sleep=120000",
    ]);
    let pid = 0;
    await waitFor(
      async () => {
        pid = Number(/"pid":(\d+)/.exec(long.stdoutSoFar())?.[1] ?? 0);
        return pid > 0;
      },
      { label: "the long command reported its pid", timeout: 30_000 },
    );
    const released = await gateway.cli(["release", grant.lease.id], { timeout: 30_000 });
    expect(released.code).toBe(0);
    const ended = await long.waitForExit(30_000);
    expect(ended.code, ended.stderr).toBe(13);
    expect(ended.stderr).toContain("EXEC_LEASE_ENDED");
    expect(ended.stderr).toContain(`lease ${grant.lease.id} ended (explicit)`);
    expect(() => process.kill(pid, 0), "the worker's command is gone").toThrow();
  });

  it("leases, execs and moves a file and a folder through a gateway over HTTP, streaming output, keeping a refusal's own status, and answering each download as an attachment with the same bytes", async () => {
    const { baseUrl, gateway } = await startFleet(
      [{ label: "worker-a", models: ["Pixel 8"] }],
      "smoke-agent",
    );
    const auth = await agentAuth(gateway);

    await waitFor(
      async () => {
        try {
          return (await fetch(`${baseUrl}/v1/healthz`)).ok;
        } catch {
          return false;
        }
      },
      { label: "the gateway's HTTP port accepting connections" },
    );

    const created = await fetch(`${baseUrl}/v1/lease-requests`, {
      body: JSON.stringify({ device: "Pixel 8", platform: "android" }),
      headers: auth,
      method: "POST",
    });
    expect(created.status).toBe(201);
    const requestId = ((await created.json()) as { request: { id: string } }).request.id;

    let leaseId = "";
    await waitFor(
      async () => {
        const polled = await fetch(`${baseUrl}/v1/lease-requests/${requestId}?wait=10`, {
          headers: auth,
        });
        const view = (await polled.json()) as {
          request: { state: string; lease?: { id: string } };
        };
        leaseId = view.request.lease?.id ?? "";
        return view.request.state === "granted";
      },
      { label: "the fleet granted the lease request", timeout: 30_000 },
    );
    expect(leaseId).not.toBe("");

    const streamed = await fetch(`${baseUrl}/v1/leases/${leaseId}/exec`, {
      body: JSON.stringify({ args: ["devices", "--fake-exec-exit=5"], tool: "adb" }),
      headers: auth,
      method: "POST",
    });
    expect(streamed.status).toBe(200);
    expect(streamed.headers.get("content-type")).toContain("text/event-stream");
    const frames = await readSse(streamed);
    expect(frames.at(-1)).toEqual({ data: { exitCode: 5 }, event: "exit" });
    expect(JSON.parse(chunksOf(frames, "stdout"))).toMatchObject({ platform: "android" });

    const slowStartedAt = Date.now();
    const silent = await fetch(`${baseUrl}/v1/leases/${leaseId}/exec`, {
      body: JSON.stringify({
        args: ["devices", "--fake-exec-silent", "--fake-exec-sleep=4000"],
        tool: "adb",
      }),
      headers: auth,
      method: "POST",
    });
    const headHeadersMs = Date.now() - slowStartedAt;
    expect(silent.status).toBe(200);
    expect(silent.headers.get("content-type")).toContain("text/event-stream");
    expect(headHeadersMs).toBeLessThan(2_000);

    const silentFrames = await readSse(silent);
    expect(chunksOf(silentFrames, "stdout")).toBe("");
    expect(silentFrames.at(-1)).toEqual({ data: { exitCode: 0 }, event: "exit" });

    const refused = await fetch(`${baseUrl}/v1/leases/${leaseId}/exec`, {
      body: JSON.stringify({ args: ["kill-server"], tool: "adb" }),
      headers: auth,
      method: "POST",
    });
    expect(refused.status).toBe(422);
    expect(refused.headers.get("content-type")).toContain("application/json");
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
      "PASSTHROUGH_REFUSED",
    );

    const files = `${baseUrl}/v1/leases/${leaseId}/files`;
    const bytes = randomBytes(3 * 1024 * 1024);
    const bearer = { authorization: auth["authorization"] ?? "" };
    const put = await fetch(`${files}/page.html`, { body: bytes, headers: bearer, method: "PUT" });
    expect(put.status).toBe(201);
    const file = await fetch(`${files}/page.html`, { headers: bearer });
    expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true);
    expect(file.headers.get("content-length")).toBe(String(bytes.length));
    const putFolder = await fetch(`${files}/My.app/folder`, {
      body: tarOf([{ content: "<plist/>", name: "Info.plist" }]),
      headers: bearer,
      method: "PUT",
    });
    expect(putFolder.status).toBe(201);
    const folder = await fetch(`${files}/My.app/folder`, { headers: bearer });
    expect(Buffer.from(await folder.arrayBuffer()).includes("<plist/>")).toBe(true);
    for (const [answer, name] of [
      [file, "page.html"],
      [folder, "My.app"],
    ] as const) {
      expect(answer.status).toBe(200);
      expect(answer.headers.get("content-type")).toBe("application/octet-stream");
      expect(answer.headers.get("content-disposition")).toBe(`attachment; filename="${name}"`);
    }
    for (const answer of [created, streamed, refused, file, folder]) {
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
      expect(answer.headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'; sandbox",
      );
    }

    await fetch(`${baseUrl}/v1/leases/${leaseId}`, { headers: auth, method: "DELETE" });
  });

  // why: #253: the HTTP API gives a gateway-issued lease `workerId` and
  // `worker`, and the request resource embeds that object once `granted`. It is handed out in
  // two places: the `201` when the grant lands before any progress, and the stored request read
  // back. The first request provisions, so its `201` is not granted; it warms the device. The
  // second finds that device free and is granted inside its own `201`. All three lease objects count.
  it("returns workerId and worker on a gateway-granted lease, in POST /v1/lease-requests' 201 and in GET /v1/lease-requests/{id} (#253)", async () => {
    const { baseUrl, gateway } = await startFleet(
      [{ config: { warmPool: { enabled: true } }, label: "worker-a", models: ["Pixel 8"] }],
      "smoke-agent",
    );
    const auth = await agentAuth(gateway);
    await waitFor(
      async () => {
        try {
          return (await fetch(`${baseUrl}/v1/healthz`)).ok;
        } catch {
          return false;
        }
      },
      { label: "the gateway's HTTP port accepting connections" },
    );

    const listed = await gateway.cli(["worker", "list", "--json"]);
    expect(listed.code).toBe(0);
    const workerA = (listed.json as { workers: WorkerView[] }).workers.find(
      (view) => view.label === "worker-a",
    );
    if (workerA === undefined) throw new Error("expected worker-a in the gateway's worker list");

    interface RequestBody {
      readonly request: {
        readonly id: string;
        readonly state: string;
        readonly lease?: Record<string, unknown>;
      };
    }
    const submit = async (): Promise<RequestBody> => {
      const created = await fetch(`${baseUrl}/v1/lease-requests`, {
        body: JSON.stringify({ device: "Pixel 8", platform: "android" }),
        headers: auth,
        method: "POST",
      });
      expect(created.status, await created.clone().text()).toBe(201);
      return (await created.json()) as RequestBody;
    };
    const readGranted = async (requestId: string): Promise<RequestBody> => {
      let body: RequestBody | undefined;
      await waitFor(
        async () => {
          const polled = await fetch(`${baseUrl}/v1/lease-requests/${requestId}?wait=10`, {
            headers: auth,
          });
          body = (await polled.json()) as RequestBody;
          return body.request.state === "granted";
        },
        { label: "the fleet granted the lease request", timeout: 30_000 },
      );
      if (body === undefined) throw new Error("expected the granted request to be read back");
      return body;
    };
    const release = async (body: RequestBody): Promise<void> => {
      const leaseId = body.request.lease?.id;
      if (typeof leaseId !== "string") throw new Error("expected the granted lease to have an id");
      const released = await fetch(`${baseUrl}/v1/leases/${leaseId}`, {
        headers: auth,
        method: "DELETE",
      });
      expect(released.status).toBe(202);
    };

    const first = await submit();
    const firstRead = await readGranted(first.request.id);
    await release(firstRead);
    // why: the release answers before the worker has deleted the device. The second request is
    // granted inside its own `201` only once the gateway's view shows the pool's new device ready.
    await waitFor(
      async () => {
        const status = (await (await fetch(`${baseUrl}/v1/status`, { headers: auth })).json()) as {
          devices: { state: string }[];
          leases: unknown[];
        };
        const live = status.devices.filter((device) => device.state !== "deleted");
        return (
          status.leases.length === 0 &&
          live.length > 0 &&
          live.every((device) => device.state === "ready")
        );
      },
      {
        label: "a new ready device in place of the released one, in the gateway's view",
        timeout: 30_000,
      },
    );

    const second = await submit();
    const secondRead = await readGranted(second.request.id);

    const namesWorkerA = expect.objectContaining({
      worker: { id: workerA.id, label: "worker-a" },
      workerId: workerA.id,
    });
    expect({
      firstRequestRead: firstRead.request.lease,
      secondRequestCreated: { lease: second.request.lease, state: second.request.state },
      secondRequestRead: secondRead.request.lease,
    }).toEqual({
      firstRequestRead: namesWorkerA,
      secondRequestCreated: { lease: namesWorkerA, state: "granted" },
      secondRequestRead: namesWorkerA,
    });

    await release(secondRead);
  });

  it("cancels the first waiter at capacity and hands the released slot to the next agent, who can renew it", async () => {
    const { gateway } = await startFleet(
      [
        {
          label: "worker-a",
          limits: { android: { maxDevices: 1, maxRunning: 1 }, maxRunning: 1 },
          models: ["Pixel 8"],
        },
      ],
      "smoke-agent",
    );
    const leaseArgs = ["lease", "--platform", "android", "--device", "Pixel 8"] as const;

    const first = await gateway.cli([...leaseArgs, "--agent-id", "agent-a", "--detach"]);
    expect(first.code).toBe(0);
    const firstGrant = first.json as Grant;

    const repeat = await gateway.cli([...leaseArgs, "--agent-id", "agent-a", "--detach"]);
    expect(repeat.code).toBe(13);
    expect(repeat.error).toMatchObject({ code: "REQUESTER_ALREADY_LEASED" });
    expect(repeat.error?.message).toContain(firstGrant.lease.id);

    const noWait = await gateway.cli([
      ...leaseArgs,
      "--agent-id",
      "agent-b",
      "--no-wait",
      "--detach",
    ]);
    expect(noWait.code).toBe(11);
    expect(noWait.error).toMatchObject({ code: "NO_CAPACITY" });

    const cancelled = gateway.cliBackground([...leaseArgs, "--agent-id", "agent-b"]);
    await waitFor(() => cancelled.progressEvents().some((event) => isQueuedAt(event, 1)), {
      label: "agent-b waits for the only slot",
    });
    cancelled.kill("SIGTERM");
    await cancelled.waitForExit(15_000);
    const waiter = gateway.cliBackground([...leaseArgs, "--agent-id", "agent-c"]);
    await waitFor(() => waiter.progressEvents().some((event) => isQueuedAt(event, 1)), {
      label: "agent-c queued at position 1 in the gateway's fleet queue",
    });

    expect((await gateway.cli(["release", firstGrant.lease.id])).code).toBe(0);
    const served = JSON.parse(await waiter.firstStdoutLine(30_000)) as Grant;
    expect(served.lease.worker?.label).toBe("worker-a");
    expect(served.lease.id).not.toBe(firstGrant.lease.id);
    expect((await gateway.cli(["lease", "renew", served.lease.id])).json).toMatchObject({
      id: served.lease.id,
    });

    waiter.kill("SIGTERM");
    await waiter.waitForExit(15_000);
    const reclaimed = await gateway.cli([...leaseArgs, "--agent-id", "agent-b", "--detach"], {
      timeout: 30_000,
    });
    expect(reclaimed.code).toBe(0);
    expect((await gateway.cli(["release", (reclaimed.json as Grant).lease.id])).code).toBe(0);
  });

  it("renews and releases a gateway-issued lease by the id the gateway handed out, and caps its own TTL", async () => {
    const { gateway } = await startFleet(
      [{ label: "worker-a", models: ["Pixel 8"] }],
      "smoke-agent",
    );

    const overCap = await gateway.cli([
      "lease",
      "--platform",
      "android",
      "--device",
      "Pixel 8",
      "--ttl",
      "8h",
      "--detach",
    ]);
    expect(overCap.code).toBe(2);
    expect(overCap.error).toMatchObject({ code: "BAD_REQUEST" });

    const leased = await gateway.cli([
      "lease",
      "--platform",
      "android",
      "--device",
      "Pixel 8",
      "--ttl",
      "10m",
      "--detach",
    ]);
    expect(leased.code).toBe(0);
    const grant = leased.json as Grant;

    const listed = await gateway.cli(["status", "--json"]);
    expect(listed.code).toBe(0);
    const fleetLeases = (listed.json as { leases: { id: string }[] }).leases;
    expect(fleetLeases.map((lease) => lease.id)).toContain(grant.lease.id);

    const renewed = await gateway.cli(["lease", "renew", grant.lease.id]);
    expect(renewed.code).toBe(0);
    const renewedView = renewed.json as { id: string; ttlDeadline: number };
    expect(renewedView.id).toBe(grant.lease.id);
    expect(renewedView.ttlDeadline).toBeGreaterThanOrEqual(grant.lease.ttlDeadline);

    expect((await gateway.cli(["release", grant.lease.id])).code).toBe(0);
    await waitFor(
      async () => {
        const after = await gateway.cli(["status", "--json"]);
        return (after.json as { leases: unknown[] }).leases.length === 0;
      },
      { label: "the released lease is gone from the fleet's own view" },
    );
  });

  // why: the remedies are what a user pastes, so the test runs the commands it finds in them and nothing else.
  it("doctor's findings about a gateway's and a worker's own setup each end once the commands they print have run, and an agent sees none", async () => {
    const [{ env: gateway }, worker] = await Promise.all([
      withHttpDaemon((port) => ({
        agentId: "smoke-agent",
        configOverrides: {
          gateway: { alerts: { destinations: [alertTo("http://127.0.0.1:9/hook-path-secret")] } },
          http: { enabled: true, host: "0.0.0.0", port, proxyAuth: PROXY_AUTH },
        },
        role: "gateway",
        driver: "none",
      })),
      withDaemon({
        configOverrides: { gateway: { token: "slk_join", url: "ws://gateway.invalid:4700" } },
      }),
    ]);
    const operatorToken = async (env: TestEnv) => {
      const created = await env.cli(["token", "create", "--role", "operator"]);
      return (created.json as { token: { id: string } }).token.id;
    };
    const onGateway = await operatorToken(gateway);
    const onWorker = [await operatorToken(worker), await operatorToken(worker)];

    const before = await gateway.cli(["doctor"]);
    expect(before.code).toBe(0);
    expect(findingsOf(before.json).map(({ kind }) => kind)).toEqual([
      "http-exposed",
      "proxy-signs-in-operators",
      "operator-token-never-expires",
      "alert-destination-private",
    ]);
    expect(before.stderr).toContain("Warning [http-exposed]");
    expect(before.stdout + before.stderr).not.toMatch(/hook-path-secret|slk_/);

    const agent = (await agentAuth(gateway)).authorization?.replace("Bearer ", "") ?? "";
    // why: no operator credential leaves the command an agent session.
    const asAgent = await gateway.cli(["--token", agent, "doctor"]);
    expect(asAgent.code).toBe(0);
    expect(asAgent.json).toEqual({ findings: [], sources: [] });

    const fixGateway = async () => {
      await runRemedy(gateway, "--gateway ", "operator-token-never-expires", {
        "<name>": ["alex"],
      });
      const { tokens } = (await gateway.cli(["token", "list"])).json as {
        tokens: { id: string; role: string; expiresAt?: number }[];
      };
      expect(tokens.map(({ id }) => id)).not.toContain(onGateway);
      expect(tokens.filter(({ role }) => role === "operator")).toEqual([
        expect.objectContaining({ expiresAt: expect.any(Number) as number }),
      ]);
      await runRemedy(gateway, "--gateway ", "http-exposed");
      await runRemedy(gateway, "--gateway ", "alert-destination-private", {
        "<list>": [JSON.stringify([alertTo("https://hooks.example.com/x")])],
      });
      const config = JSON.parse(await readFile(gateway.configPath, "utf8")) as {
        http: { proxyAuth?: unknown };
      };
      delete config.http.proxyAuth;
      await writeFile(gateway.configPath, JSON.stringify(config));
      await runRemedy(gateway, "--gateway ", "proxy-signs-in-operators");
    };
    const fixWorker = async () => {
      await runRemedy(worker, "", "operator-token-never-expires", {
        "<name>": ["alex"],
        "<token-id>": onWorker,
      });
      await runRemedy(worker, "", "uplink-unencrypted", { "<gateway-host>": ["gateway.invalid"] });
    };
    // why: both are waited for even when one fails: a command still running after the teardown would start a daemon.
    const halves = await Promise.allSettled([fixGateway(), fixWorker()]);
    for (const half of halves) if (half.status === "rejected") throw half.reason;

    const fix = await gateway.cli(["doctor", "--fix"]);
    expect(fix.code).toBe(2);
    expect(fix.error).toMatchObject({ code: "UNSUPPORTED_IN_GATEWAY_MODE" });
  });
});
