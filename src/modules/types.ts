import type { z } from "zod";

import type { EventHandler, EventName } from "../bus/index.js";
import type { Role, grantedDeviceSchema, workerViewSchema } from "../contract/index.js";
import type { OPERATIONS, OperationName } from "../contract/operations/index.js";
import type { Config, ConfigMigration } from "../core/config/index.js";
import type { LeaseRecord } from "../core/domain/index.js";
import type { ScreenAvailability } from "../core/index.js";
import type { DeviceInput, UnavailableDeviceInput } from "../driver-api/io/input/index.js";
import type { DeviceReverse } from "../driver-api/io/tcp/index.js";
import type { ScreenFeed, ScreenSettings } from "../driver-api/io/screen/index.js";
import type {
  DeviceRecord,
  Platform,
  PhysicalDriverDevice,
  VirtualDriverDevice,
} from "../driver-api/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { LeaseSocketAccept } from "../ports/link/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";
import type { TcpProbe, TcpStream } from "../ports/tcp/index.js";

export interface ModuleConfig<C> {
  readonly validator: (value: unknown, path: string, warn: (message: string) => void) => unknown;
  readonly defaults: C;
  readonly gatewayKeys: readonly string[];
  check?(section: C, config: Config): void;
  // why: ADR 0132 §1: renames and drops inside `capabilities.<name>`; the loader runs them and hands each that section only.
  readonly migrations?: readonly ConfigMigration[];
}

export interface ModuleFinding {
  readonly message: string;
  readonly remedy: string;
  // why: an advisory finding warns about a module that works (ADR 0088 §3); the host builds `module-advisory` from it.
  readonly advisory?: true;
}

// why: the one way a module tells the worker that a call acted on a leased device (ADR 0094 §2); a by-shape copy of leasing's `LeaseUse`.
export interface ModuleLeaseUse {
  touch(leaseId: string): void;
  hold(leaseId: string): () => void;
}

export interface ModuleEndedLease {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly deviceId: string;
  readonly platform: Platform;
  readonly grantedAt: number;
  readonly reason: "explicit" | "killed" | "expired" | "device-lost" | "idle";
}

export interface ModuleLeaseEndParticipant {
  leaseEnded(ended: ModuleEndedLease, signal: AbortSignal): Promise<void>;
}

export interface ModuleCapabilitySource {
  readonly name: string;
  readonly read: () => Promise<{ readonly state: string; readonly reason?: string }>;
}

export type ModuleRelayTarget = (
  request: Request,
  tenant: string,
  leaseId: string | undefined,
) => Promise<Response>;

export interface ModuleTwoWayPipe {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly signal: AbortSignal;
}

export type ModuleRelayTwoWayTarget = (
  request: Request,
  tenant: string,
  leaseId: string | undefined,
  pipe: ModuleTwoWayPipe,
) => Promise<Response>;

export interface ModuleTwoWayRelay {
  readonly status: number;
  readonly headers: Headers;
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
}

export interface ModuleDispatchSession {
  readonly principal: string;
  readonly role: Role;
  readonly name?: string;
  readonly via: "token" | "proxy" | "handover" | "socket" | "uplink";
  readonly scope?: {
    readonly leaseId: string;
    readonly handoverId: string;
    readonly grantedAt: number;
  };
  readonly manageEventSubscription: (subscribe: boolean) => string | undefined;
  readonly onRequestAdmitted?: (requestId: string, replayed: boolean) => void;
}

export type ModuleDispatch = <Op extends OperationName>(
  operation: Op,
  input: unknown,
  session: ModuleDispatchSession,
) => Promise<z.infer<(typeof OPERATIONS)[Op]["output"]>>;

// why: the optional fields are what HTTP's identity carries and `sessionOf` copies into a dispatch session; a by-shape copy, with its type test in `src/daemon/module-shapes.test.ts`.
export interface ModuleIdentity {
  readonly principal: string;
  readonly role: "agent" | "viewer" | "operator" | "worker";
  readonly name?: string;
  readonly via?: string;
  readonly scope?: {
    readonly leaseId: string;
    readonly handoverId: string;
    readonly grantedAt: number;
  };
  readonly signOutUrl?: string;
  // why: a module that answers with a long-lived body ends it when the caller's token is revoked: `end` runs then, and the returned function forgets it.
  readonly onRevoked?: (end: () => void) => () => void;
}

export type ModuleHandler = (request: Request, identity: ModuleIdentity) => Promise<Response>;

export interface ModuleMount {
  readonly prefix: string;
  handle(request: Request, identity: ModuleIdentity): Promise<Response>;
}

// why: the lease the daemon's http layer has already resolved for the caller (owner or operator); a
// gateway's carries the worker and the worker's own lease id, which is what a relay names.
export interface ModuleLease {
  readonly id: string;
  readonly deviceId: string;
  readonly workerId?: string;
  readonly workerLeaseId?: string;
}

export type ModuleLeaseHandler = (
  request: Request,
  identity: ModuleIdentity,
  lease: ModuleLease,
) => Promise<Response>;

// why: a lease socket handler has two steps so a refusal is a plain `Response` sent before the upgrade
// (a gateway's 503 for a worker that cannot take the socket), and only an accept ever sees a socket.
export type ModuleLeaseSocketAccept = LeaseSocketAccept;

export interface ModuleLeaseSocketHandler {
  open(
    request: Request,
    identity: ModuleIdentity,
    lease: ModuleLease,
  ): Promise<Response | ModuleLeaseSocketAccept>;
}

export interface ModuleLeaseRoute {
  readonly name: string;
  readonly handle: ModuleLeaseHandler;
  readonly socket?: ModuleLeaseSocketHandler;
  // why: default-deny for read-only viewers; only read-only lease routes (stream) opt in.
  readonly viewerLeaseRoute?: boolean;
}

export interface MountDeps {
  readonly dispatch: ModuleDispatch;
  // why: the host builds a dispatch session from the caller's identity, so a mount imports neither `http` nor `daemon`.
  readonly sessionOf: (
    identity: ModuleIdentity,
    extra?: { readonly onRequestAdmitted?: (requestId: string, replayed: boolean) => void },
  ) => ModuleDispatchSession;
  // why: the host's reading of a refusal, the one every transport gives; a mount never classifies a thrown error itself.
  readonly readError: (error: unknown) => { readonly code: string; readonly message: string };
}

export interface WorkerHooks {
  readonly afterSocketClaimed?: () => void | Promise<void>;
  readonly beforeDeviceReclaim?: (lease: ModuleEndedLease, signal: AbortSignal) => Promise<void>;
  readonly beforeDrain?: () => Promise<void>;
  readonly beforeDriversDispose?: () => Promise<void>;
}

export interface WorkerModule {
  readonly capability: ModuleCapabilitySource;
  readonly relayTarget?: ModuleRelayTarget;
  readonly relayTwoWay?: ModuleRelayTwoWayTarget;
  readonly mount?: (deps: MountDeps) => ModuleHandler;
  readonly leaseRoute?: ModuleLeaseHandler;
  readonly socket?: ModuleLeaseSocketHandler;
  readonly findings?: () => readonly ModuleFinding[] | Promise<readonly ModuleFinding[]>;
  readonly hooks?: WorkerHooks;
}

// why: a read of the worker's registry as it stands, so a module that serves a lease checks the lease
// against the worker's own record rather than against what a caller claims.
export interface ModuleRegistryView {
  readonly snapshot: {
    readonly devices: readonly DeviceRecord[];
    readonly leases: readonly LeaseRecord[];
  };
}

// why: the drivers' screen capture, routed by platform, without handing a module the drivers.
export interface ModuleScreens {
  openScreen(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    settings: ScreenSettings,
    signal: AbortSignal,
  ): Promise<ScreenFeed>;
  screenAvailability(): Promise<readonly ScreenAvailability[]>;
}

// why: one user's hold on a lease's shared device input; `release` is how the user says it is done, and the last release closes the input.
export interface LeaseInputHandle {
  readonly input: DeviceInput | UnavailableDeviceInput;
  release(): void;
}

// why: the daemon's device input per lease, shared by every user of it (the input module's sockets and `device.rotate`), without handing a module the drivers.
export interface ModuleInputs {
  leaseInput(
    leaseId: string,
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
  ): Promise<LeaseInputHandle>;
}

// why: the drivers' device ports, routed by platform, without handing a module the drivers.
export interface ModuleDeviceTcp {
  supports(platform: Platform, device: VirtualDriverDevice | PhysicalDriverDevice): boolean;
  reverse(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    devicePort: number,
    signal: AbortSignal,
  ): Promise<DeviceReverse>;
  connect(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    devicePort: number,
    signal: AbortSignal,
  ): Promise<TcpStream>;
  supportsEmulatorPort(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
  ): boolean;
  deviceNoun(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
  ): string | undefined;
  connectEmulatorPort(
    platform: Platform,
    device: VirtualDriverDevice | PhysicalDriverDevice,
    name: string,
    signal: AbortSignal,
  ): Promise<TcpStream>;
}

export interface WorkerContext<C> {
  readonly name: string;
  readonly instanceId: string;
  readonly config: C;
  // why: true when no layer set this module's `enabled` and the loader turned it on; the module may then stay quiet about a missing tool.
  readonly enabledByDefault: boolean;
  readonly daemonConfig: Config;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly filesystem: Filesystem;
  readonly processRunner: ProcessRunner;
  readonly processSupervisor: ProcessSupervisor;
  readonly tcpProbe: TcpProbe;
  readonly dataDirectory: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly nodePath: string;
  readonly nodeVersion: string;
  readonly hostPlatform: NodeJS.Platform;
  readonly platforms: readonly Platform[];
  readonly leaseEnvironment: Readonly<Record<string, string>>;
  readonly registry: ModuleRegistryView;
  readonly screens: ModuleScreens;
  readonly inputs: ModuleInputs;
  readonly leaseUse: ModuleLeaseUse;
  readonly deviceTcp: ModuleDeviceTcp;
  cancelPending(requesterId: string): Promise<unknown>;
  readonly events: {
    subscribe<Event extends EventName>(event: Event, handler: EventHandler<Event>): () => void;
  };
}

export type WorkerView = z.infer<typeof workerViewSchema>;

export type FleetGrantedDevice = z.infer<typeof grantedDeviceSchema> & {
  readonly workerId: string;
};

export interface FleetLease {
  readonly gatewayLeaseId: string;
  readonly workerId: string;
  readonly workerLeaseId: string;
  readonly requesterId: string;
  readonly ownerId: string;
  readonly grantedAt: number;
  readonly runId?: string;
  readonly idChosenByRequester?: boolean;
}

export interface FleetLeases {
  all(): readonly FleetLease[];
  resolve(gatewayLeaseId: string): FleetLease | undefined;
  onRemoved(listener: (entry: FleetLease) => void): void;
}

export interface GatewayHooks {
  readonly beforeDrain?: () => Promise<void>;
}

export interface GatewayModule {
  readonly mount?: (deps: MountDeps) => ModuleHandler;
  readonly leaseRoute?: ModuleLeaseHandler;
  readonly socket?: ModuleLeaseSocketHandler;
  readonly hooks?: GatewayHooks;
}

/** why: the gateway's `RelayExpects` by shape: what the relayed answer may carry beyond a plain one. */
export type ModuleRelayExpects = "upload-chunk" | "artifact";

export interface GatewayContext<C> {
  readonly name: string;
  readonly config: C;
  readonly daemonConfig: Config;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly instanceId: string;
  readonly startedAt: number;
  readonly requesterPrefix: string;
  workers(): readonly WorkerView[];
  worker(id: string): WorkerView | undefined;
  serving(): readonly WorkerView[];
  grantedDevices(): readonly FleetGrantedDevice[];
  readonly leases: FleetLeases;
  relay(
    workerId: string,
    request: Request,
    tenant: string,
    leaseId?: string,
    expects?: ModuleRelayExpects,
  ): Promise<Response>;
  // why: a 2xx head hands back both directions of the channel; a refusal is a `Response`, as `relay` gives it.
  relayTwoWay(
    workerId: string,
    request: Request,
    tenant: string,
    leaseId?: string,
  ): Promise<Response | ModuleTwoWayRelay>;
  cancelPending(requesterId: string): Promise<unknown>;
}

// why: plain data in a `definition.ts`, which imports nothing from its module; the OpenAPI document is its only reader.
export interface ModuleHttpResponse {
  readonly description: string;
  readonly contentTypes?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  // why: a header the answer may leave out is published `required: false`; `headers` are always sent.
  readonly optionalHeaders?: Readonly<Record<string, string>>;
  readonly errorCodes?: readonly string[];
}

export interface ModuleHttpRoute {
  readonly method: "get" | "post" | "put" | "patch" | "delete";
  readonly path: string;
  readonly description: string;
  readonly statuses: Readonly<Record<number, ModuleHttpResponse>>;
}

// why: a by-shape copy of the auth module's token operations, so a module host mints and checks tokens without importing auth.
export interface ModuleTokenRecord {
  readonly id: string;
  readonly hash: string;
  readonly role: "agent" | "viewer" | "operator" | "worker";
  readonly label?: string;
  readonly createdAt: number;
}

export interface ModuleTokens {
  create(
    role: ModuleTokenRecord["role"],
    label?: string,
  ): Promise<{ record: ModuleTokenRecord; secret: string }>;
  list(): Promise<ModuleTokenRecord[]>;
  revoke(id: string): Promise<ModuleTokenRecord | undefined>;
  verify(secret: string): Promise<ModuleTokenRecord | undefined>;
}

// why: plain data in a `definition.ts`: the host keeps this file for local agents, loading none of the module's code.
export interface ModuleLocalProfile {
  readonly fileName: string;
  readonly tokenLabel: string;
  render(origin: string, secret: string): string;
}

// why: the plain-data half of a definition, in a module's `definition.ts`; the CLI, the config loader and the OpenAPI document read it without loading any of the module's code.
export interface OptionalModuleDescriptor<C> {
  readonly name: string;
  readonly config: ModuleConfig<C>;
  readonly localProfile?: ModuleLocalProfile;
  // why: plain data the config loader reads without naming the module; a missing `enabled` then means on for a standalone worker (ADR 0046 §1).
  readonly enabledByDefault?: "standalone-worker" | "macos-worker";
  readonly http?: { readonly routes: readonly ModuleHttpRoute[] };
  // why: default-deny for read-only viewers on `/v1/leases/{id}/<name>`; only read-only lease routes opt in.
  readonly viewerLeaseRoute?: boolean;
}

export interface OptionalModuleDefinition<C> extends OptionalModuleDescriptor<C> {
  loadWorker(): Promise<{ createWorker(ctx: WorkerContext<C>): WorkerModule }>;
  loadGateway?(): Promise<{ createGateway(ctx: GatewayContext<C>): GatewayModule }>;
}

export interface ModuleHost {
  readonly capabilitySources: readonly ModuleCapabilitySource[];
  readonly relayTargets: Readonly<Record<string, ModuleRelayTarget>>;
  readonly relayTwoWayTargets: Readonly<Record<string, ModuleRelayTwoWayTarget>>;
  readonly leaseEndParticipants: readonly ModuleLeaseEndParticipant[];
  mounts(deps: MountDeps): readonly ModuleMount[];
  leaseRoutes(): readonly ModuleLeaseRoute[];
  findings(): Promise<
    readonly {
      readonly kind: "module-unavailable" | "module-advisory";
      readonly module: string;
      readonly message: string;
      readonly remedy: string;
    }[]
  >;
  afterSocketClaimed(): void;
  prepareLocalProfiles(): Promise<void>;
  beforeDrain(): Promise<void>;
  beforeDriversDispose(): Promise<void>;
}

export interface GatewayParts {
  readonly clock: Clock;
  readonly instanceId: string;
  readonly startedAt: number;
  readonly requesterPrefix: string;
  workers(): readonly WorkerView[];
  worker(id: string): WorkerView | undefined;
  grantedDevices(): readonly FleetGrantedDevice[];
  readonly leases: FleetLeases;
  relay(
    workerId: string,
    call: {
      readonly request: Request;
      readonly target: string;
      readonly tenant: string;
      readonly leaseId?: string;
      readonly expects?: ModuleRelayExpects;
    },
  ): Promise<Response>;
  relayTwoWay(
    workerId: string,
    call: {
      readonly request: Request;
      readonly target: string;
      readonly tenant: string;
      readonly leaseId?: string;
    },
  ): Promise<Response | ModuleTwoWayRelay>;
  cancelPending(requesterId: string): Promise<unknown>;
}

export interface GatewayModuleHost {
  mounts(deps: MountDeps): readonly ModuleMount[];
  leaseRoutes(): readonly ModuleLeaseRoute[];
  beforeDrain(): Promise<void>;
}

export interface GatewayHostOptions {
  readonly role: "gateway";
  readonly definitions: readonly OptionalModuleDefinition<unknown>[];
  readonly config: Config;
  readonly logger: Logger;
  readonly parts: GatewayParts;
}

export interface ModuleHostOptions {
  readonly role: "worker";
  readonly definitions: readonly OptionalModuleDefinition<unknown>[];
  readonly config: Config;
  readonly logger: Logger;
  readonly tokens: ModuleTokens;
  readonly defaulted?: ReadonlySet<string>;
  readonly context: Omit<
    WorkerContext<unknown>,
    "name" | "config" | "daemonConfig" | "logger" | "enabledByDefault"
  >;
}
