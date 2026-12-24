import type { Clock } from "../../ports/clock/index.js";
import type { Filesystem } from "../../ports/filesystem/index.js";
import type { IdGenerator } from "../../ports/ids/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { SqliteDatabase } from "../../ports/storage/index.js";
import type { TcpProbe } from "../../ports/tcp/index.js";
import type { AndroidDriverConfig } from "./definition.js";
import type { AndroidDriver } from "./index.js";
import type { RedroidBackendOptions } from "./redroid/index.js";
import type { AndroidSdkPaths } from "./sdk-paths.js";

/** why: ADR 0131 I11: Simlock's own adb server, which the platform starts and a backend uses by name: its program, its port, the environment that reaches it, and a way to ask that it outlive the daemon. */
export interface AndroidAdbServer {
  readonly adb: string;
  readonly port: number;
  env(): NodeJS.ProcessEnv;
  /** why: called by a backend's `open`: at the stop the server reads `adb devices` once, hands every `ask` that text, and stays up when one says yes, so what survives the daemon (an emulator, a container) is not lost with the server. */
  keepWhile(ask: (attached: string) => Promise<boolean>): void;
}

/** why: ADR 0131 I11: what the Android platform lends to its backend modules by name, so a module never imports another module. */
export interface AndroidNamedServices {
  readonly adbServer: AndroidAdbServer;
  readonly clock: Clock;
  /** why: the `android` config section's keys the driver reads; a backend's own keys ride in the section the module's `prerequisites` and `open` read by name. */
  readonly config: Partial<AndroidDriverConfig>;
  readonly database: SqliteDatabase;
  readonly filesystem: Filesystem;
  readonly idGenerator: IdGenerator;
  readonly ownedRoot: string;
  readonly processRunner: ProcessRunner;
  /** why: what the Redroid backend starts over: this driver's adb, adb server, clock and ports, and the one holder of its tunnels, which every start shares. */
  redroidBackendOptions(): RedroidBackendOptions;
  readonly sdk: AndroidSdkPaths;
  readonly tcpProbe: TcpProbe;
}

/** why: the named services and the one driver the emulator and phone backends are built over. */
export interface AndroidServices extends AndroidNamedServices {
  readonly driver: AndroidDriver;
}
