import type {
  BackendModule,
  BackendRejection,
  Driver,
  DriverDevice,
} from "../../driver-api/index.js";
import type { DeviceTcp } from "../../driver-api/io/tcp/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../ports/process/testing.js";
import { type FakeSimslim, startFakeSimslim } from "../../simslim/testing.js";
import { createPlatformDriver, type PlatformDriverShared } from "../platform/index.js";
import { simctlConfigOf } from "./backends/simctl/definition.js";
import { SimctlBackend, simctlModule, simctlModuleOver } from "./backends/simctl/index.js";
import {
  createIosServices,
  iosBackendModules,
  type IosDriverOptions,
  type IosServices,
} from "./index.js";

type LooseDevice = DriverDevice & { readonly physical?: boolean };

type Loose<Verb> = Verb extends (device: infer _Device, ...rest: infer Rest) => infer Result
  ? (device: LooseDevice, ...rest: Rest) => Result
  : never;

/** why: the verbs a test calls on a device as it writes one, without the `physical` a virtual one leaves false. */
type DeviceVerbs =
  | "destroy"
  | "destroyLegacy"
  | "leaseEnvironment"
  | "makeReady"
  | "nameForLease"
  | "reclaim"
  | "reclaimStrategy"
  | "saveSource"
  | "shutdown";

/** why: the platform driver with the verbs the simulator backend always offers, which `Driver` leaves optional for other platforms. */
export type IosTestDriver = Omit<Driver, DeviceVerbs | "componentFootprint" | "deviceTcp"> &
  Required<
    Pick<
      Driver,
      | "advisories"
      | "agentDeviceEnvironment"
      | "cpuRoot"
      | "ensureSeed"
      | "findLegacy"
      | "needsSeedMake"
      | "oldestRuntime"
      | "passthrough"
      | "revalidateRoot"
      | "toolVersions"
    >
  > & { readonly [Verb in DeviceVerbs]: Loose<NonNullable<Driver[Verb]>> } & {
    readonly appFiles: NonNullable<Driver["appFiles"]>;
    readonly componentFootprint: (component?: string) => ReturnType<Driver["componentFootprint"]>;
    readonly deviceTcp: Required<DeviceTcp> | undefined;
    /** why: the sandbox check's own record, which no verb of the driver shows. */
    readonly jailRootPid: (udid: string) => number | undefined;
    /** why: the backends that would not start, which the daemon reports once it serves. */
    readonly rejections: readonly BackendRejection[];
    readonly services: IosServices;
    readonly shared: PlatformDriverShared;
    readonly slimTurnsOff: NonNullable<Driver["slimTurnsOff"]>;
  };

/** why: the iOS platform as the daemon builds it: the services, then the platform driver over the build's modules, with the simulator backend listed. */
export async function iosDriverOver(
  options: IosDriverOptions,
  over: {
    readonly listed?: readonly string[];
    readonly modules?: readonly BackendModule<IosServices>[];
  } = {},
): Promise<IosTestDriver> {
  const { services, shared } = await createIosServices(await withSlimming(options));
  let simulators: SimctlBackend | undefined;
  // why: the module the build registers, with its backend held for `jailRootPid`.
  const watched = simctlModuleOver((lent) => {
    simulators = new SimctlBackend(lent, { cleanupOnly: false });
    return simulators;
  });
  const { driver, rejections } = await createPlatformDriver({
    // why: only the 30 s check of a backend's engine runs on it; a clock of its own keeps that timer out of the ones a test counts and advances.
    clock: new FakeClock(),
    listed: over.listed ?? ["simctl"],
    modules: (over.modules ?? iosBackendModules).map((module) =>
      module === simctlModule ? watched : module,
    ),
    platform: "ios",
    recorded: [],
    services,
    shared,
  });
  return Object.assign(driver, {
    jailRootPid: (udid: string) => simulators?.jailRootPid(udid),
    rejections,
    services,
    shared,
  }) as unknown as IosTestDriver;
}

/** why: the daemon hands over simslim wherever `ios.slim` is in use, so a test that sets it and hands none gets simslim over the fake program, which reads and writes the test's filesystem. */
async function withSlimming(options: IosDriverOptions): Promise<IosDriverOptions> {
  const settings = simctlConfigOf(options.config).slim;
  if (settings === undefined || options.slimming !== undefined) return options;
  const { clock, filesystem } = options;
  const { program, simslim } = await startFakeSimslim({ clock, filesystem, settings });
  program.stateOf = scriptedStateOf(options.processRunner);
  return { ...options, slimming: simslim };
}

/** why: the state a scripted `simctl` left a simulator in, so the fake simslim refuses one in the wrong state as the real one does; a simulator no call booted is shut down. */
export function scriptedStateOf(runner: ProcessRunner): FakeSimslim["stateOf"] {
  if (!(runner instanceof ScriptedProcessRunner)) return undefined;
  return (udid) => {
    const last = runner.calls.findLast(
      ({ args }) => args.includes(udid) && (args.includes("boot") || args.includes("shutdown")),
    );
    return last?.args.includes("boot") === true ? "Booted" : "Shutdown";
  };
}
