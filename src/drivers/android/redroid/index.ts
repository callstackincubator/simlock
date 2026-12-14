import type { VirtualDriverDevice } from "../../../driver-api/index.js";
import type { Clock } from "../../../ports/clock/index.js";
import type { IdGenerator } from "../../../ports/ids/index.js";
import type { ProcessRunner } from "../../../ports/process/index.js";
import type { TcpProbe } from "../../../ports/tcp/index.js";
import type { AndroidBackend } from "../backend.js";

export interface RedroidBackendOptions {
  readonly adb: string;
  readonly adbServerPort: number;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly bootTimeoutMs: number;
  readonly clock: Clock;
  readonly docker: { readonly context?: string; readonly host?: string };
  readonly idGenerator: IdGenerator;
  readonly instanceId: string;
  readonly processRunner: ProcessRunner;
  readonly tcpProbe: TcpProbe;
}

function unbuilt(verb: string): never {
  throw new Error(`The Redroid backend does not answer ${verb} yet`);
}

export function createRedroidBackend(_options: RedroidBackendOptions): AndroidBackend {
  const empty: VirtualDriverDevice = { address: "", deviceId: "", driverData: {}, physical: false };
  return {
    destroy: async () => unbuilt("destroy"),
    destroySource: async () => unbuilt("destroySource"),
    estimate: () => 0,
    leaseEnvironment: () => ({}),
    listCatalog: async () => unbuilt("listCatalog"),
    listManaged: async () => unbuilt("listManaged"),
    listSources: async () => [],
    makeReady: async () => empty,
    passthrough: async () => unbuilt("passthrough"),
    provision: async () => empty,
    resolveSpec: async () => unbuilt("resolveSpec"),
    saveSource: async () => unbuilt("saveSource"),
    shutdown: async () => unbuilt("shutdown"),
  };
}
