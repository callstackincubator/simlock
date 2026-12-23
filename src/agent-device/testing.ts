import type { OptionalModuleDefinition } from "../modules/index.js";
import { agentDeviceModule } from "./module.js";
import { createWorkerWith } from "./worker.js";
import type { AgentDeviceHealthProbe } from "./host/health.js";
import type { AgentDeviceUpstream, AgentDeviceUpstreamState } from "./host/upstream.js";

// why: the slow lane (e2e) may import only a module's testing entry, and runs the same table on agent-device's own daemon (I10).
export { leaseCases, leaseReplyFacts } from "./lease-cases.js";

type Answer = { readonly body: unknown } | { readonly error: Error } | "never";

export class FakeAgentDeviceHealth implements AgentDeviceHealthProbe {
  readonly reads: string[] = [];
  #answer: Answer = "never";

  respondWith(body: unknown): void {
    this.#answer = { body };
  }

  // fallow-ignore-next-line unused-class-member -- the agent-device tests call it on fakes their test-* helpers build.
  rejectWith(error: Error): void {
    this.#answer = { error };
  }

  async read(baseUrl: string): Promise<unknown> {
    this.reads.push(baseUrl);
    if (this.#answer === "never") return new Promise<never>(() => undefined);
    if ("error" in this.#answer) throw this.#answer.error;
    return this.#answer.body;
  }
}

export interface FakeAgentDeviceRequest {
  readonly method: string;
  readonly path: string;
  readonly tenant: string | undefined;
  // why: agent-device 0.22 serves a leased artifact or diagnostics record only to a request naming the lease that made it, in `x-agent-device-lease-id`.
  readonly leaseHeader?: string;
  readonly rpcMethod?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

interface FakeAgentDeviceLease {
  readonly leaseId: string;
  readonly address: string | undefined;
  readonly tenant: string | undefined;
  readonly scope: {
    readonly runId: unknown;
    readonly leaseProvider: unknown;
    readonly clientId: unknown;
    readonly deviceKey: unknown;
  };
  readonly ttlMs: unknown;
  readonly retainOnClose: boolean;
}

interface FakeFailure {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type FakeLeaseGoneReason = "LEASE_NOT_FOUND" | "LEASE_EXPIRED" | "LEASE_REVOKED";

interface RunningCommand {
  readonly leaseId: string;
  readonly address: string | undefined;
  readonly ended: Promise<void>;
}

export interface FakeReplyDevice {
  readonly name?: string;
  readonly target?: string;
}

export interface FakeInventoryDevice {
  readonly id: string;
  readonly name?: string;
  readonly platform?: string;
  readonly target?: string;
}

export interface FakeAllocateReplyEdit {
  readonly runId?: string | undefined;
  readonly clientId?: string | undefined;
}

type AllocateStep = "hang" | { readonly lostReply: string };

interface Gate {
  readonly promise: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}

const present = (value: unknown): boolean => value !== undefined && value !== null;

function addressOf(params: Record<string, unknown>): string | undefined {
  const address = params["udid"] ?? params["serial"];
  return typeof address === "string" ? address : undefined;
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function sameScope(
  lease: FakeAgentDeviceLease,
  params: Record<string, unknown>,
  tenant: string | undefined,
): boolean {
  return (
    lease.tenant === tenant &&
    lease.scope.runId === params["runId"] &&
    lease.scope.clientId === params["clientId"] &&
    lease.scope.deviceKey === params["deviceKey"]
  );
}

function scopeRequired(id: unknown): Response {
  return errorEnvelope(id, {
    code: "UNAUTHORIZED",
    details: { reason: "LEASE_SCOPE_REQUIRED" },
    message: "lease scope required",
  });
}

// why: `/rpc` takes the tenant from `params.tenantId`, which the proxy stamps; the tenant header alone changes nothing (X40).
async function readRpc(request: Request) {
  const body = (await request.json()) as {
    readonly id?: unknown;
    readonly method?: string;
    readonly params?: Record<string, unknown>;
  };
  const params = body.params ?? {};
  const meta = (params["meta"] ?? {}) as Record<string, unknown>;
  const stamped = params["tenantId"] ?? meta["tenantId"];
  const tenant = typeof stamped === "string" ? stamped : undefined;
  return { id: body.id, meta, method: body.method ?? "", params, tenant };
}

function envelope(id: unknown, result: unknown): Response {
  return Response.json({ id, jsonrpc: "2.0", result });
}

function errorEnvelope(id: unknown, failure: FakeFailure): Response {
  return Response.json({
    error: { code: -32000, data: failure, message: failure.message },
    id,
    jsonrpc: "2.0",
  });
}

const ARTIFACT_PIECE_BYTES = 64 * 1024;
const ARTIFACT_PATTERN_PERIOD = 251;
// why: byte n of an artifact is n % 251, so every piece is a view of this one buffer and a 2 GiB artifact costs no fill.
const ARTIFACT_PATTERN = Uint8Array.from(
  { length: ARTIFACT_PIECE_BYTES + ARTIFACT_PATTERN_PERIOD },
  (_, index) => index % ARTIFACT_PATTERN_PERIOD,
);
const UPLOAD_TEXT_LIMIT = 1024 * 1024;

export interface FakeArtifact {
  // why: the number of bytes the body would carry if read to its end.
  readonly size: number;
  // why: "size" states the size up front, "none" leaves the header off, any other string is sent as given (for a malformed one).
  readonly contentLength: "size" | "none" | string;
  readonly disposition?: string;
}

export class FakeAgentDevice implements AgentDeviceUpstream {
  readonly requests: FakeAgentDeviceRequest[] = [];
  readonly leases = new Map<string, FakeAgentDeviceLease>();
  // why: agent-device's `close` ends only the lease its session was opened on; a session a command makes after a restart holds none, until `open` runs again.
  readonly #sessionLeases = new Set<string>();
  readonly #lostSessions = new Set<string>();
  // why: agent-device's `close` names the session it shut in its reply; a `close <app>` with no session closes the app only and names none.
  readonly #openSessions = new Set<string>();
  // why: agent-device 0.21.46 keeps a session, and the device claim it holds, after its registry lost the session's lease, until a release that removes the lease or a close of the session ends it; only a test that asks for it gets that model.
  readonly #sessionClaims = new Map<
    string,
    { readonly leaseId: string; readonly address: string }
  >();
  #claimDevicesForSessions = false;
  readonly abortedCommands: string[] = [];
  readonly abortedReleases: string[] = [];
  // why: the lease ids of scripted `hang` allocates whose caller gave up, so a test sees when a silent settle was cut.
  readonly abortedAllocates: string[] = [];
  // why: the ids of releases whose request was hung up on before the fake answered, so a test can wait until the hang-up has reached the daemon side.
  readonly hungUpReleases: string[] = [];
  readonly refused: string[] = [];
  // why: a direct upload keeps its text only up to 1 MiB; a larger one is kept as its size.
  readonly uploads: string[] = [];
  // why: what the artifact route produced and whether its body was cancelled, so a test can tell a stream that stopped from one that was drained.
  artifactBytesProduced = 0;
  artifactBodyCancelled = false;
  artifactRequests = 0;
  #artifact: FakeArtifact | undefined;
  #cutUpload = false;
  // why: the headers the proxy sent the daemon with each upload preflight, so a test can see which of the caller's credentials reached it.
  readonly preflightHeaders: Record<string, string>[] = [];
  baseUrl = "http://127.0.0.1:47001";
  token = "daemon-token-1";
  generation = 1;
  leaseMaxTtlMs: number;
  onRelease: (() => Promise<void>) | undefined;
  // why: the body of each release answer sent, so a test can read what the daemon said.
  readonly releaseReplies: string[] = [];
  onHeartbeat: (() => Promise<void>) | undefined;
  #unavailable: string | undefined;
  #unavailableRetriable = false;
  #unreachable = false;
  #failAllocate: FakeFailure | undefined;
  #failRelease: FakeFailure | undefined;
  #failHeartbeat: FakeFailure | undefined;
  #failHeartbeatAfterAllocate: FakeFailure | undefined;
  #failCommand: FakeFailure | undefined;
  #failCommandStatus: { readonly status: number; readonly body: string } | undefined;
  readonly #goneReasons = new Map<string, FakeLeaseGoneReason>();
  #allocateBody: string | undefined;
  #replyDeviceKey: string | undefined;
  #anyTenantReleases = false;
  #allocateGate: Gate | undefined;
  readonly #allocateScript: AllocateStep[] = [];
  readonly #issued = new Set<string>();
  #sessionsByTenant = false;
  #commandGate: Gate | undefined;
  #streamChunks: readonly string[] | undefined;
  #restarts = 0;
  readonly #running = new Set<RunningCommand>();
  // why: agent-device keeps one process-wide set of the `meta.requestId`s it is handling and refuses a second request carrying one already there.
  readonly #inFlightRequestIds = new Set<string>();
  #releaseWaitsForCommands = true;
  #commandsOutliveRequests = false;
  #hangRelease = false;
  readonly #hung = new Set<Request>();
  #releaseBody: string | undefined;
  #replyEdit: FakeAllocateReplyEdit | undefined;
  #replyDevice: FakeReplyDevice | "none" | undefined;
  #devicesAnswer:
    | { readonly body: string }
    | { readonly list: readonly FakeInventoryDevice[] }
    | undefined;

  constructor(options: { readonly leaseMaxTtlMs?: number } = {}) {
    this.leaseMaxTtlMs = options.leaseMaxTtlMs ?? 4 * 60 * 60_000 + 10_000;
  }

  current(): AgentDeviceUpstreamState {
    if (this.#unavailable !== undefined) {
      return {
        reason: this.#unavailable,
        retriable: this.#unavailableRetriable,
        state: "unavailable",
      };
    }
    return {
      baseUrl: this.baseUrl,
      generation: this.generation,
      leaseMaxTtlMs: this.leaseMaxTtlMs,
      state: "running",
      token: this.token,
    };
  }

  setUnavailable(reason: string | undefined, retriable = false): void {
    this.#unavailable = reason;
    this.#unavailableRetriable = retriable;
  }

  setUnreachable(unreachable: boolean): void {
    this.#unreachable = unreachable;
  }

  failNextAllocate(failure: FakeFailure): void {
    this.#failAllocate = failure;
  }

  failNextRelease(failure: FakeFailure): void {
    this.#failRelease = failure;
  }

  failNextHeartbeat(failure: FakeFailure): void {
    this.#failHeartbeat = failure;
  }

  // why: a restart test needs the heartbeat that follows the re-allocate to fail, not the one that finds the lease gone.
  failHeartbeatAfterNextAllocate(failure: FakeFailure): void {
    this.#failHeartbeatAfterAllocate = failure;
  }

  failNextCommand(failure: FakeFailure): void {
    this.#failCommand = failure;
  }

  failNextCommandWithStatus(status: number, body: string): void {
    this.#failCommandStatus = { body, status };
  }

  // why: agent-device answers a heartbeat for a lease it no longer holds with UNAUTHORIZED and one of three reasons; this makes it forget `leaseId` for the given one.
  loseLease(leaseId: string, reason: FakeLeaseGoneReason): void {
    this.leases.delete(leaseId);
    this.#goneReasons.set(leaseId, reason);
  }

  answerNextAllocateWith(body: string): void {
    this.#allocateBody = body;
  }

  nameDeviceKeyInNextReply(deviceKey: string): void {
    this.#replyDeviceKey = deviceKey;
  }

  // why: a daemon that finds a lease whichever tenant names it lets a cross-tenant release through to agent-device; only the simlock release is guarded by the front's owner check.
  letAnyTenantRelease(): void {
    this.#anyTenantReleases = true;
  }

  // why: the rest of the allocates in the script go as written: `hang` answers nothing until the caller gives up, and `lostReply` makes the lease and answers that text, as a lost reply does.
  scriptAllocates(...steps: readonly AllocateStep[]): void {
    this.#allocateScript.push(...steps);
  }

  claimDevicesForSessions(): void {
    this.#claimDevicesForSessions = true;
  }

  // why: agent-device's registry can lose a lease while its session keeps the device claim; a release then answers `released: false` and leaves the session as it is.
  forgetLeaseKeepingSessions(leaseId: string): void {
    this.leases.delete(leaseId);
  }

  // why: the `<tenant>:<session>` addresses of the sessions that still claim a device.
  sessionClaims(): readonly string[] {
    return [...this.#sessionClaims.keys()];
  }

  // why: a call naming no lease runs in the session its tenant opened, which agent-device finds by the tenant; only a test that asks for it gets that.
  // fallow-ignore-next-line unused-class-member -- called by the handover tests.
  findSessionsByTenant(): void {
    this.#sessionsByTenant = true;
  }

  holdAllocate(): void {
    this.#allocateGate = gate();
  }

  letAllocateGo(): void {
    this.#allocateGate?.open();
  }

  holdCommand(): void {
    this.#commandGate = gate();
  }

  releaseCommand(): void {
    this.#commandGate?.open();
  }

  // why: agent-device does not watch its caller hang up, so a command whose request simlock aborted still runs until the test lets it go.
  keepCommandsAfterAbort(): void {
    this.#commandsOutliveRequests = true;
  }

  answerNextReleaseWith(body: string): void {
    this.#releaseBody = body;
  }

  hangNextRelease(): void {
    this.#hangRelease = true;
  }

  // why: the reply carries the edited values while the lease the fake stores keeps the scope the CLI's allocate carried.
  editNextAllocateReply(edit: FakeAllocateReplyEdit): void {
    this.#replyEdit = edit;
  }

  // why: agent-device 0.21.28 names no device in its allocate reply, so a test that needs one in the reply asks for it here; `"none"` is the default.
  nameDeviceInNextReply(device: FakeReplyDevice | "none"): void {
    this.#replyDevice = device;
  }

  // why: the `devices` command answers the daemon's whole inventory, which the front must cut down to the token's own devices.
  listDevices(devices: readonly FakeInventoryDevice[]): void {
    this.#devicesAnswer = { list: devices };
  }

  answerDevicesWith(body: string): void {
    this.#devicesAnswer = { body };
  }

  streamNextCommand(chunks: readonly string[]): void {
    this.#streamChunks = chunks;
  }

  // why: a release answers while a command on the lease still runs, so a test can tell what stopped the front's renewals.
  answerReleaseWhileCommandsRun(): void {
    this.#releaseWaitsForCommands = false;
  }

  serveArtifact(artifact: FakeArtifact): void {
    this.#artifact = artifact;
    this.artifactBytesProduced = 0;
    this.artifactBodyCancelled = false;
  }

  // why: agent-device answers an upload that ended before its whole size with 308 and the bytes it holds, and the client sends the rest from there.
  // fallow-ignore-next-line unused-class-member -- called by the gateway's upload tests.
  cutNextUpload(): void {
    this.#cutUpload = true;
  }

  #artifactResponse(): Response {
    const artifact = this.#artifact;
    if (artifact === undefined) return new Response("Not found", { status: 404 });
    this.artifactRequests += 1;
    let produced = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        cancel: () => {
          this.artifactBodyCancelled = true;
        },
        pull: (controller) => {
          if (produced >= artifact.size) {
            controller.close();
            return;
          }
          const length = Math.min(ARTIFACT_PIECE_BYTES, artifact.size - produced);
          const start = produced % ARTIFACT_PATTERN_PERIOD;
          const piece = ARTIFACT_PATTERN.subarray(start, start + length);
          produced += length;
          this.artifactBytesProduced += length;
          controller.enqueue(piece);
        },
      },
      { highWaterMark: 0 },
    );
    const headers = new Headers({ "content-type": "application/octet-stream" });
    if (artifact.contentLength === "size") headers.set("content-length", String(artifact.size));
    else if (artifact.contentLength !== "none")
      headers.set("content-length", artifact.contentLength);
    if (artifact.disposition !== undefined)
      headers.set("content-disposition", artifact.disposition);
    return new Response(body, { headers, status: 200 });
  }

  async #keepUpload(request: Request): Promise<void> {
    const kept: Uint8Array[] = [];
    let bytes = 0;
    const reader = request.body?.getReader();
    for (;;) {
      const next = await reader?.read();
      if (next === undefined || next.done) break;
      bytes += next.value.length;
      if (bytes <= UPLOAD_TEXT_LIMIT) kept.push(next.value);
    }
    this.uploads.push(
      bytes <= UPLOAD_TEXT_LIMIT
        ? Buffer.concat(kept).toString("utf8")
        : `<${String(bytes)} bytes>`,
    );
  }

  restart(): void {
    this.#restarts += 1;
    this.generation += 1;
    this.baseUrl = `http://127.0.0.1:${47_001 + this.#restarts}`;
    this.token = `daemon-token-${this.generation}`;
    for (const leaseId of this.leases.keys()) this.#lostSessions.add(leaseId);
    this.#sessionLeases.clear();
    this.#openSessions.clear();
    this.#sessionClaims.clear();
    this.leases.clear();
    // why: agent-device keeps the ids it issued in memory, so a restarted daemon forgets them.
    this.#issued.clear();
  }

  rpcRequests(rpcMethod: string): readonly FakeAgentDeviceRequest[] {
    return this.requests.filter((request) => request.rpcMethod === rpcMethod);
  }

  // fallow-ignore-next-line complexity -- one fake dispatching each agent-device call by method.
  async fetch(request: Request): Promise<Response> {
    if (this.#unreachable) {
      const refused = (await request
        .clone()
        .json()
        .catch(() => undefined)) as { readonly method?: unknown } | undefined;
      this.refused.push(typeof refused?.method === "string" ? refused.method : request.url);
      throw new TypeError("fetch failed");
    }
    const url = new URL(request.url);
    const base = new URL(this.baseUrl);
    if (url.origin !== base.origin) throw new TypeError("fetch failed: wrong origin");
    if (request.headers.get("authorization") !== `Bearer ${this.token}`) {
      return Response.json(
        { code: "UNAUTHORIZED", error: "bad token", ok: false },
        { status: 401 },
      );
    }
    const tenantHeader = request.headers.get("x-agent-device-tenant") ?? undefined;
    if (url.pathname === "/health") {
      this.requests.push({ method: request.method, path: url.pathname, tenant: tenantHeader });
      return Response.json({
        capabilities: [
          "script-artifacts",
          "checked-rpc",
          "lease-admission",
          "android-dp-coordinates",
          "session-lease-id",
        ],
        instanceId: "ad-instance-1",
        ok: true,
        rpcProtocolVersion: 3,
        service: "agent-device-daemon",
      });
    }
    if (url.pathname === "/upload/preflight") {
      this.preflightHeaders.push(Object.fromEntries(request.headers));
      this.requests.push({ method: request.method, path: url.pathname, tenant: tenantHeader });
      return Response.json({
        ok: true,
        uploadId: "ticket-1",
        upload: { headers: {}, url: `${this.baseUrl}/upload/direct/ticket-1` },
      });
    }
    if (url.pathname.startsWith("/upload/direct/")) {
      this.requests.push({ method: request.method, path: url.pathname, tenant: tenantHeader });
      await this.#keepUpload(request);
      if (this.#cutUpload) {
        this.#cutUpload = false;
        const stored = Buffer.byteLength(this.uploads.at(-1) ?? "");
        return new Response(null, {
          headers: { range: `bytes=0-${String(stored - 1)}`, "x-upload-offset": String(stored) },
          status: 308,
        });
      }
      return Response.json({ ok: true });
    }
    const leaseHeader = request.headers.get("x-agent-device-lease-id") ?? undefined;
    const leased = leaseHeader === undefined ? {} : { leaseHeader };
    if (url.pathname.startsWith("/artifacts/")) {
      this.requests.push({
        method: request.method,
        path: url.pathname,
        tenant: tenantHeader,
        ...leased,
      });
      return this.#artifactResponse();
    }
    if (url.pathname !== "/rpc") {
      this.requests.push({
        method: request.method,
        path: url.pathname,
        tenant: tenantHeader,
        ...leased,
      });
      return new Response("Not found", { status: 404 });
    }
    return this.#rpc(request);
  }

  async #rpc(request: Request): Promise<Response> {
    const call = await readRpc(request);
    const { id, meta, method, params, tenant } = call;
    this.requests.push({ method: request.method, params, path: "/rpc", rpcMethod: method, tenant });
    const requestId = meta["requestId"];
    if (typeof requestId !== "string") return this.#dispatch(request, call);
    if (this.#inFlightRequestIds.has(requestId)) {
      return errorEnvelope(id, {
        code: "INVALID_ARGS",
        details: { reason: "duplicate_request_id", requestId },
        message: `Request ID is already in flight: ${requestId}`,
      });
    }
    this.#inFlightRequestIds.add(requestId);
    try {
      return await this.#dispatch(request, call);
    } finally {
      this.#inFlightRequestIds.delete(requestId);
    }
  }

  async #dispatch(
    request: Request,
    { id, meta, method, params, tenant }: Awaited<ReturnType<typeof readRpc>>,
  ): Promise<Response> {
    switch (method.replace(/^agent[_-]device\./, "")) {
      case "lease.allocate":
        return this.#allocate(request, id, params, tenant);
      case "lease.heartbeat":
        await this.onHeartbeat?.();
        return this.#heartbeat(id, params, tenant);
      case "lease.release":
        void untilAborted(request.signal).then(() => {
          this.hungUpReleases.push(String(params["leaseId"]));
        });
        await this.onRelease?.();
        request.signal.throwIfAborted();
        {
          const reply = await this.#release(request, id, params, tenant);
          this.releaseReplies.push(await reply.clone().text());
          return reply;
        }
      default:
        return this.#command(request, id, params, meta, tenant);
    }
  }

  async #allocate(
    request: Request,
    id: unknown,
    params: Record<string, unknown>,
    tenant: string | undefined,
  ): Promise<Response> {
    const step = await this.#allocateTurn(request, String(params["leaseId"]));
    const scripted = this.#scriptedAllocateAnswer(id);
    if (scripted !== undefined) return scripted;
    const leaseId = String(params["leaseId"]);
    const address = addressOf(params);
    const repeated = this.#repeatedAllocate(id, leaseId, params, tenant);
    if (repeated !== undefined) return repeated;
    if (this.#busy(params, address)) {
      return errorEnvelope(id, {
        code: "DEVICE_IN_USE",
        details: { reason: "DEVICE_LEASE_BUSY" },
        message: "device is in use by another session",
      });
    }
    const scope = {
      clientId: params["clientId"],
      deviceKey: this.#replyDeviceKey ?? params["deviceKey"],
      leaseProvider: params["leaseProvider"],
      runId: params["runId"],
    };
    this.#replyDeviceKey = undefined;
    this.#failHeartbeat = this.#failHeartbeatAfterAllocate;
    this.#failHeartbeatAfterAllocate = undefined;
    const edit = this.#replyEdit;
    this.#replyEdit = undefined;
    const picked = this.#replyDevice;
    this.#replyDevice = undefined;
    if (!this.#lostSessions.has(leaseId)) {
      this.#sessionLeases.add(leaseId);
      this.#openSessions.add(leaseId);
    }
    this.leases.set(leaseId, {
      address,
      leaseId,
      retainOnClose: params["retainOnClose"] === true,
      scope,
      tenant,
      ttlMs: params["ttlMs"],
    });
    this.#issued.add(leaseId);
    if (step !== undefined) return new Response(step.lostReply, { status: 200 });
    return envelope(id, {
      data: {
        ...replyDevice(picked, address),
        lease: {
          ...scope,
          ...edit,
          leaseId,
          tenantId: tenant,
          ttlMs: params["ttlMs"],
          ...(params["retainOnClose"] === true ? { retainOnClose: true } : {}),
        },
      },
      ok: true,
    });
  }

  // why: agent-device refuses a device another session holds, by its address or by the device key the call names.
  #busy(params: Record<string, unknown>, address: string | undefined): boolean {
    const keyHeld =
      present(params["deviceKey"]) &&
      [...this.leases.values()].some((lease) => lease.scope.deviceKey === params["deviceKey"]);
    return (address !== undefined && this.#claimed(address)) || keyHeld;
  }

  // why: a request's signal follows its caller's only while the request lives, so a garbage collection of an unanswered one would lose the caller's abort; the production upstream (`host/upstream.ts`) keeps each request until it settles, so the fake holds it the same way.
  async #untilAborted(request: Request): Promise<void> {
    this.#hung.add(request);
    try {
      await untilAborted(request.signal);
    } finally {
      this.#hung.delete(request);
    }
  }

  // why: a scripted `hang` answers nothing until the caller gives up, and a held allocate waits for its gate.
  async #allocateTurn(
    request: Request,
    leaseId: string,
  ): Promise<Exclude<AllocateStep, "hang"> | undefined> {
    // why: a real fetch refuses a request whose signal is already aborted, so such an allocate is recorded and makes nothing.
    request.signal.throwIfAborted();
    const step = this.#allocateScript.shift();
    if (step === "hang") {
      await this.#untilAborted(request);
      this.abortedAllocates.push(leaseId);
      throw new Error("aborted");
    }
    if (this.#allocateGate !== undefined) await this.#allocateGate.promise;
    return step;
  }

  #scriptedAllocateAnswer(id: unknown): Response | undefined {
    const raw = this.#allocateBody;
    this.#allocateBody = undefined;
    if (raw !== undefined) return new Response(raw, { status: 200 });
    const failure = this.#failAllocate;
    this.#failAllocate = undefined;
    return failure === undefined ? undefined : errorEnvelope(id, failure);
  }

  // why: agent-device 0.21.41 never issues an id twice, and answers a repeated allocate of a held lease, with the same id and scope, with the lease the first one made (v0.21.41 `allocateLease`).
  #repeatedAllocate(
    id: unknown,
    leaseId: string,
    params: Record<string, unknown>,
    tenant: string | undefined,
  ): Response | undefined {
    const held = this.leases.get(leaseId);
    if (held !== undefined && held.tenant === tenant && held.scope.runId === params["runId"]) {
      return this.#answerWith(id, held, true);
    }
    // why: since 0.22.0 an allocate with a new id and the scope of a live lease is refused, for the lease id alone proves who holds it (v0.22.4 `assertNoRunBindingLease`).
    const taken =
      held === undefined &&
      !this.#issued.has(leaseId) &&
      [...this.leases.values()].some((lease) => sameScope(lease, params, tenant));
    if (taken) {
      return errorEnvelope(id, {
        code: "DEVICE_IN_USE",
        details: { reason: "DEVICE_LEASE_BUSY" },
        message: "device is in use by another session",
      });
    }
    if (!this.#issued.has(leaseId)) return undefined;
    return errorEnvelope(id, {
      code: "INVALID_ARGS",
      details: { reason: "LEASE_ID_IN_USE" },
      message: "lease id already issued",
    });
  }

  #answerWith(id: unknown, held: FakeAgentDeviceLease, reused: boolean): Response {
    return envelope(id, {
      data: {
        lease: {
          ...held.scope,
          leaseId: held.leaseId,
          tenantId: held.tenant,
          ttlMs: held.ttlMs,
          ...(held.retainOnClose ? { retainOnClose: true } : {}),
        },
        ...(reused ? { reused: true } : {}),
      },
      ok: true,
    });
  }

  #heartbeat(id: unknown, params: Record<string, unknown>, tenant: string | undefined): Response {
    const failure = this.#failHeartbeat;
    this.#failHeartbeat = undefined;
    if (failure !== undefined) return errorEnvelope(id, failure);
    const leaseId = String(params["leaseId"]);
    const lease = this.leases.get(leaseId);
    if (lease === undefined || lease.tenant !== tenant) {
      const reason = this.#goneReasons.get(leaseId) ?? "LEASE_NOT_FOUND";
      return errorEnvelope(id, {
        code: "UNAUTHORIZED",
        details: { reason },
        message: reason.toLowerCase().replaceAll("_", " "),
      });
    }
    const keys = ["runId", "leaseProvider", "clientId", "deviceKey"] as const;
    if (keys.some((key) => present(params[key]) && lease.scope[key] !== params[key])) {
      return errorEnvelope(id, {
        code: "UNAUTHORIZED",
        details: { reason: "LEASE_SCOPE_MISMATCH" },
        message: "lease scope mismatch",
      });
    }
    return envelope(id, { data: { lease: params }, ok: true });
  }

  #claimed(address: string): boolean {
    return (
      [...this.leases.values()].some((lease) => lease.address === address) ||
      [...this.#running].some((command) => command.address === address) ||
      [...this.#sessionClaims.values()].some((claim) => claim.address === address)
    );
  }

  // fallow-ignore-next-line complexity -- one fake mirroring agent-device's release checks in order.
  async #release(
    request: Request,
    id: unknown,
    params: Record<string, unknown>,
    tenant: string | undefined,
  ): Promise<Response> {
    const leaseId = String(params["leaseId"]);
    if (this.#hangRelease) {
      this.#hangRelease = false;
      await this.#untilAborted(request);
      this.abortedReleases.push(leaseId);
      throw new Error("aborted");
    }
    const failure = this.#failRelease;
    this.#failRelease = undefined;
    if (failure !== undefined) return errorEnvelope(id, failure);
    const raw = this.#releaseBody;
    this.#releaseBody = undefined;
    if (raw !== undefined) return new Response(raw, { status: 200 });
    if (tenant === undefined || !present(params["runId"])) return scopeRequired(id);
    const lease = this.leases.get(leaseId);
    if (lease === undefined) return envelope(id, { data: { released: false }, ok: true });
    if (!this.#anyTenantReleases && lease.tenant !== tenant) {
      return errorEnvelope(id, {
        code: "UNAUTHORIZED",
        details: { reason: "LEASE_SCOPE_MISMATCH" },
        message: "lease scope mismatch",
      });
    }
    const keys = ["leaseProvider", "clientId", "deviceKey"] as const;
    if (keys.some((key) => present(lease.scope[key]) && !present(params[key]))) {
      return scopeRequired(id);
    }
    if (
      lease.scope.runId !== params["runId"] ||
      keys.some((key) => present(params[key]) && lease.scope[key] !== params[key])
    ) {
      return errorEnvelope(id, {
        code: "UNAUTHORIZED",
        details: { reason: "LEASE_SCOPE_MISMATCH" },
        message: "lease scope mismatch",
      });
    }
    this.leases.delete(lease.leaseId);
    for (const [key, claim] of this.#sessionClaims) {
      if (claim.leaseId === leaseId) this.#sessionClaims.delete(key);
    }
    const running = [...this.#running].filter((command) => command.leaseId === leaseId);
    if (running.length > 0 && this.#releaseWaitsForCommands) {
      const aborted = untilAborted(request.signal).then(() => {
        this.abortedReleases.push(leaseId);
        throw new Error("aborted");
      });
      await Promise.race([Promise.all(running.map((command) => command.ended)), aborted]);
    }
    return envelope(id, { data: { released: true }, ok: true });
  }

  // fallow-ignore-next-line complexity -- one fake mirroring agent-device's command handling.
  async #command(
    request: Request,
    id: unknown,
    params: Record<string, unknown>,
    meta: Record<string, unknown>,
    tenant: string | undefined,
  ): Promise<Response> {
    const command = String(params["command"] ?? "");
    const leaseId =
      meta["leaseId"] ??
      (tenant === undefined || !this.#sessionsByTenant
        ? undefined
        : [...this.leases.values()].find((lease) => lease.tenant === tenant)?.leaseId);
    if (this.#commandGate !== undefined) {
      const finish = gate();
      const running: RunningCommand = {
        address: typeof leaseId === "string" ? this.leases.get(leaseId)?.address : undefined,
        ended: finish.promise,
        leaseId: typeof leaseId === "string" ? leaseId : "",
      };
      this.#running.add(running);
      const aborted = new Promise<never>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => {
          this.abortedCommands.push(command);
          if (!this.#commandsOutliveRequests) reject(new Error("aborted"));
        });
      });
      try {
        await Promise.race([this.#commandGate.promise, aborted]);
      } finally {
        this.#running.delete(running);
        finish.open();
      }
    }
    const chunks = this.#streamChunks;
    this.#streamChunks = undefined;
    if (chunks !== undefined) {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
          },
        }),
        { headers: { "content-type": "application/x-ndjson" } },
      );
    }
    if (command === "open" && typeof leaseId === "string" && this.leases.has(leaseId)) {
      this.#sessionLeases.add(leaseId);
    }
    this.#claimForSession(command, params, leaseId, tenant);
    const closed = this.#closeReply(command, params, leaseId);
    const endedLeases = this.#endOnClose(command, params, leaseId);
    const failure = this.#failCommand;
    this.#failCommand = undefined;
    if (failure !== undefined) {
      return errorEnvelope(
        id,
        endedLeases.length === 0
          ? failure
          : { ...failure, details: { ...failure.details, endedLeases } },
      );
    }
    const status = this.#failCommandStatus;
    this.#failCommandStatus = undefined;
    if (status !== undefined) {
      return new Response(status.body, {
        headers: { "content-type": "application/json" },
        status: status.status,
      });
    }
    const inventory = this.#devicesAnswer;
    if (command === "devices" && inventory !== undefined) {
      if ("body" in inventory) return new Response(inventory.body, { status: 200 });
      return envelope(id, { data: { devices: inventory.list }, ok: true });
    }
    // why: agent-device names a leased device `simlock-<id>` in its inventory only, never in the allocate reply.
    if (command === "devices" && typeof leaseId === "string" && this.leases.has(leaseId)) {
      const address = this.leases.get(leaseId)?.address;
      if (address !== undefined) {
        return envelope(id, {
          data: { devices: [{ id: address, name: `simlock-${address}` }] },
          ok: true,
        });
      }
    }
    if (endedLeases.length > 0) {
      const data = command === "batch" ? { endedLeases, results: [] } : { ...closed, endedLeases };
      return envelope(id, { command, data, ok: true });
    }
    if (closed !== undefined) return envelope(id, { command, data: closed, ok: true });
    return envelope(id, { command, ok: true });
  }

  // why: a command on a held lease claims its device for the session it names, and a close of that session, held lease or not, ends the session and its claim.
  #claimForSession(
    command: string,
    params: Record<string, unknown>,
    leaseId: unknown,
    tenant: string | undefined,
  ): void {
    const session = params["session"];
    if (!this.#claimDevicesForSessions || typeof session !== "string") return;
    const key = `${tenant ?? ""}:${session}`;
    if (closesLease(command, params)) {
      this.#sessionClaims.delete(key);
      return;
    }
    const address = typeof leaseId === "string" ? this.leases.get(leaseId)?.address : undefined;
    if (typeof leaseId === "string" && address !== undefined) {
      this.#sessionClaims.set(key, { address, leaseId });
    }
  }

  // why: a command on a lease makes its session if none is open, and a close shuts it; a batch's close step answers inside `results`.
  #closeReply(
    command: string,
    params: Record<string, unknown>,
    leaseId: unknown,
  ): Record<string, unknown> | undefined {
    if (typeof leaseId !== "string") return undefined;
    if (!closesLease(command, params)) {
      if (command !== "devices") this.#openSessions.add(leaseId);
      return undefined;
    }
    if (command === "batch") this.#openSessions.add(leaseId);
    const data = closeData(params, this.#openSessions.delete(leaseId));
    if (command !== "batch" || data === undefined) return data;
    return { results: [{ command: "close", data, ok: true, step: 1 }] };
  }

  // why: agent-device names a plain lease ended by close in `endedLeases` instead of waiting for a release.
  #endOnClose(
    command: string,
    params: Record<string, unknown>,
    leaseId: unknown,
  ): readonly { readonly leaseId: string; readonly outcome: "released" }[] {
    if (
      !closesLease(command, params) ||
      typeof leaseId !== "string" ||
      !this.#sessionLeases.has(leaseId) ||
      this.leases.get(leaseId)?.retainOnClose ||
      !this.leases.delete(leaseId)
    )
      return [];
    this.#sessionLeases.delete(leaseId);
    return [{ leaseId, outcome: "released" }];
  }
}

// why: agent-device names the session it closed, or for `close <app>` with no session open only the app.
function closeData(
  params: Record<string, unknown>,
  sessionOpen: boolean,
): Record<string, unknown> | undefined {
  if (sessionOpen) {
    const session = String(params["session"] ?? "default");
    return { message: `Closed: ${session}`, session };
  }
  const positionals = Array.isArray(params["positionals"])
    ? (params["positionals"] as unknown[])
    : [];
  if (positionals.length === 0) return undefined;
  return { app: positionals[0], message: `Closed: ${String(positionals[0])}` };
}

function closesLease(command: string, params: Record<string, unknown>): boolean {
  const flags = (params["flags"] ?? {}) as Record<string, unknown>;
  const steps = Array.isArray(flags["batchSteps"]) ? (flags["batchSteps"] as unknown[]) : [];
  return (
    command === "close" ||
    (command === "batch" &&
      steps.some((step) => (step as { readonly command?: unknown }).command === "close"))
  );
}

// why: agent-device's allocate reply names no device; only a test that asks for one gets one.
function replyDevice(
  picked: FakeReplyDevice | "none" | undefined,
  address: string | undefined,
): { readonly device?: Record<string, unknown> } {
  if (picked === undefined || picked === "none" || address === undefined) return {};
  return { device: { id: address, name: `simlock-${address}`, ...picked } };
}

export function agentDeviceModuleWith(fakes: {
  readonly upstream?: AgentDeviceUpstream;
  readonly phoneUpstream?: AgentDeviceUpstream;
  readonly health?: AgentDeviceHealthProbe;
  readonly runnerPrebuild?: { run(): Promise<void>; stop(): Promise<void> };
}): OptionalModuleDefinition<unknown> {
  return {
    ...agentDeviceModule,
    loadWorker: () => Promise.resolve({ createWorker: createWorkerWith(fakes) }),
  } as OptionalModuleDefinition<unknown>;
}
