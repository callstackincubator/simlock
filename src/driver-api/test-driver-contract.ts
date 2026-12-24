import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { untaggedRuntimes } from "../contract/catalog/index.js";
import type {
  Driver,
  DriverDevice,
  ExactDeviceRequest,
  ObservedDevice,
  PhysicalDriverDevice,
  VirtualDriverDevice,
} from "./driver.js";
import type { VirtualSpec } from "./device.js";

export interface DriverContractSubject {
  readonly driver: Driver;
  /** why: a request this driver resolves on this host with no download. */
  readonly request: ExactDeviceRequest;
  /** why: the phones the subject attached, as the driver must list them: sorted, once each. Absent on a real machine, whose phones the run does not choose. */
  readonly attachedPhones?: readonly string[];
  dispose(): Promise<void>;
}

export interface DriverContractOptions {
  /** why: called once: a real driver's device takes minutes to make, so every case shares one driver and one device. */
  readonly make: () => Promise<DriverContractSubject>;
  /** why: an OS version only a download brings to this host; absent where none can be named. */
  readonly missingOsVersion?: string;
  /** why: absent for a driver that answers no tool by itself. */
  readonly passthrough?: {
    readonly tool: string;
    readonly allowed: readonly string[];
    readonly refused: readonly string[];
  };
  /** why: one bound for every case and hook; a real boot needs minutes. */
  readonly timeoutMs?: number;
  readonly tags?: readonly string[];
  /** why: what a virtual part may leave out and still be a driver the core uses: `sources` for a backend that keeps no baselines (its save is refused beforehand), `processes` for one whose devices have no host process to read, as a container's. Absent: both are kept. */
  readonly keeps?: { readonly sources?: boolean; readonly processes?: boolean };
  /** why: ADR 0131 §2: the parts the subject has; a case of an absent part is not run. Absent: both. */
  readonly parts?: { readonly virtual?: boolean; readonly physical?: boolean };
}

const ABSENT_PHONE = "simlock-contract-absent-phone";

/**
 * why: What core may assume of any `Driver`, stated once and run on every implementation: both
 * fakes in the unit lane, the real drivers where `driver-contract-real.test.ts` is run. A case names only behaviour
 * the two real drivers share in code; where they differ, there is no case. At most 25 cases.
 */
export function driverContract(name: string, options: DriverContractOptions): void {
  const timeoutMs = options.timeoutMs ?? 20_000;
  // why: a backend runs only the cases of the parts it has, and a whole driver has both.
  const virtualPart = options.parts?.virtual !== false;
  const physicalPart = options.parts?.physical !== false;
  const keepsSources = options.keeps?.sources !== false;
  const keepsProcesses = options.keeps?.processes !== false;
  const suite = { tags: [...(options.tags ?? [])], timeout: timeoutMs };

  describe(`driver contract: ${name}`, suite, () => {
    let subject: DriverContractSubject | undefined;
    let spec: VirtualSpec | undefined;
    let device: VirtualDriverDevice | undefined;
    let sourceId: string | undefined;
    let destroyed = false;

    const driver = (): Driver => made(subject).driver;
    const request = (): ExactDeviceRequest => made(subject).request;
    const observed = async (): Promise<ObservedDevice | undefined> =>
      (await driver().listManaged()).devices.find(
        (candidate) => candidate.deviceId === made(device).deviceId,
      );

    beforeAll(async () => {
      subject = await options.make();
    }, timeoutMs);

    // why: the cases share one device, so a case that fails early leaves it booted; a real one would hold its ports and folder into the next run.
    afterAll(async () => {
      if (subject !== undefined && device !== undefined && !destroyed) {
        await subject.driver.destroy(device).catch(() => undefined);
      }
      await subject?.dispose();
    }, timeoutMs);

    if (virtualPart) {
      describe("a request", () => {
        it("resolves to a virtual spec of the driver's platform with a concrete OS version", async () => {
          spec = await driver().resolveSpec(request());

          expect({ ...spec, osVersion: typeof spec.osVersion }).toMatchObject({
            model: request().model,
            osVersion: "string",
            physical: false,
            platform: driver().platform,
          });
          expect(spec.osVersion).not.toBe("");
        });

        it("for a model the driver does not know is refused as UnknownModelError naming the model", async () => {
          const model = "Simlock Contract No Such Model";

          const error = await rejection(driver().resolveSpec({ ...request(), model }));

          expect(describeError(error)).toMatchObject({
            model,
            name: "UnknownModelError",
            platform: driver().platform,
          });
        });

        if (options.missingOsVersion !== undefined) {
          const osVersion = options.missingOsVersion;
          it("for an OS version a download would bring is refused as RuntimeMissingError naming the component", async () => {
            const error = await rejection(driver().resolveSpec({ ...request(), osVersion }));

            expect(describeError(error)).toMatchObject({
              downloadable: true,
              name: "RuntimeMissingError",
              osVersion,
              platform: driver().platform,
            });
            expect(typeof describeError(error).component).toBe("string");
          });
        }

        it("is priced: every estimate for its spec is a finite number of milliseconds, zero or more", async () => {
          const resolved = made(spec);

          const estimates = await Promise.all([
            driver().estimate({ operation: "provision" }, resolved),
            driver().estimate({ operation: "boot" }, resolved),
            driver().estimate({ clean: "standard", operation: "reclaim" }, resolved),
            driver().estimate({ clean: "full", operation: "reclaim" }, resolved),
          ]);

          expect(estimates.filter((value) => !Number.isFinite(value) || value < 0)).toEqual([]);
        });
      });

      describe("the catalog", () => {
        it("lists the resolved model and OS version, and a default runtime that is one of its runtimes", async () => {
          const catalog = await driver().listCatalog();

          expect(catalog.models).toContain(made(spec).model);
          expect(catalog.runtimes).toContain(made(spec).osVersion);
          expect(catalog.runtimes).toContain(catalog.defaultRuntime);
        });

        it("pairs runtimes only with models it lists, and only runtimes it lists", async () => {
          const catalog = await driver().listCatalog();

          const strays = Object.entries(catalog.modelRuntimes).flatMap(([model, runtimes]) => [
            ...(catalog.models.includes(model) ? [] : [`model ${model}`]),
            ...runtimes.filter((runtime) => !catalog.runtimes.includes(runtime)),
          ]);

          expect(strays).toEqual([]);
        });
      });

      describe("components", () => {
        it("each listed component is found by its version, except a version the catalog pairs only as tag-only", async () => {
          const catalog = await driver().listCatalog();
          const untagged = new Set(
            Object.keys(catalog.modelRuntimes).flatMap((model) => untaggedRuntimes(catalog, model)),
          );
          const tagOnly = new Set(
            Object.values(catalog.tagOnlyRuntimes ?? {})
              .flat()
              .filter((version) => !untagged.has(version)),
          );
          const listed = (await driver().listComponents()).filter(
            (component) => !tagOnly.has(component.version),
          );

          const found = await Promise.all(
            listed.map((component) => driver().findComponent(component.version)),
          );

          expect(found.map((component) => component?.version)).toEqual(
            listed.map(({ version }) => version),
          );
        });

        it("a removal with a receipt no component has is refused as ComponentNotOwnedError", async () => {
          const error = await rejection(
            driver().removeComponent(
              { "simlock-contract": "no-such-receipt" },
              { signal: new AbortController().signal },
            ),
          );

          expect(describeError(error)).toMatchObject({
            name: "ComponentNotOwnedError",
            platform: driver().platform,
          });
        });
      });

      describe("a virtual device", () => {
        it("is provisioned with an id and listed as stopped before its first boot", async () => {
          const provisioned = await driver().provision(made(spec));
          device = { ...provisioned, physical: false };

          expect(provisioned.deviceId).not.toBe("");
          expect((await observed())?.runState).toBe("stopped");
        });

        it("is made ready under the same id with an address, and listed as running with a process", async () => {
          const ready = await driver().makeReady(made(device), {
            mode: "full",
            purpose: "prepare",
          });
          device = keep(made(device), ready);

          expect({ address: ready.address === "", deviceId: ready.deviceId }).toEqual({
            address: false,
            deviceId: made(device).deviceId,
          });
          expect((await observed())?.runState).toBe("running");
          if (keepsProcesses) {
            expect(
              (await driver().listManaged()).processes.map(({ deviceId }) => deviceId),
            ).toContain(ready.deviceId);
          }
        });

        it("has every entry of the environment all the driver's virtual devices have, with no empty value", () => {
          const environment = driver().leaseEnvironment(made(device));

          expect(environment).toMatchObject(driver().virtualLeaseEnvironment());
          expect(
            Object.entries(environment).filter(([key, value]) => key === "" || value === ""),
          ).toEqual([]);
        });

        it("is never reclaimed: reclaim and reclaimStrategy both fail with DriverCrashError", async () => {
          const error = await rejection(driver().reclaim(made(device), { clean: "standard" }));

          expect(describeError(error).name).toBe("DriverCrashError");
          expect(() => driver().reclaimStrategy(made(device), { clean: "standard" })).toThrow(
            "virtual devices are not reclaimed",
          );
        });

        it("is listed as stopped after a shutdown, with no process, and takes a second shutdown", async () => {
          await driver().shutdown(made(device));

          expect((await observed())?.runState).toBe("stopped");
          expect(
            (await driver().listManaged()).processes.map(({ deviceId }) => deviceId),
          ).not.toContain(made(device).deviceId);
          await expect(driver().shutdown(made(device))).resolves.toBeUndefined();
        });

        it("boots again after a shutdown under the same id", async () => {
          const ready = await driver().makeReady(made(device), {
            mode: "full",
            purpose: "prepare",
          });
          device = keep(made(device), ready);

          expect(ready.deviceId).toBe(made(device).deviceId);
          expect((await observed())?.runState).toBe("running");
        });

        it.runIf(keepsSources)(
          "is saved as a baseline source the driver then lists, and the save leaves it stopped",
          async () => {
            const saved = await driver().saveSource(made(device));
            sourceId = saved.sourceId;

            expect(await driver().listSources()).toContainEqual(
              expect.objectContaining({ id: saved.sourceId, kind: "baseline" }),
            );
            expect((await observed())?.runState).toBe("stopped");
          },
        );

        it.runIf(keepsSources)(
          "has its saved source deleted: the driver no longer lists it",
          async () => {
            await driver().destroySource(made(sourceId));

            expect((await driver().listSources()).map(({ id }) => id)).not.toContain(
              made(sourceId),
            );
          },
        );

        it("is no longer listed after a destroy", async () => {
          await driver().destroy(made(device));
          destroyed = true;

          expect(await observed()).toBeUndefined();
        });

        it("cannot be made ready once destroyed: the boot fails with DriverCrashError", async () => {
          const error = await rejection(
            driver().makeReady(made(device), { mode: "full", purpose: "prepare" }),
          );

          expect(describeError(error).name).toBe("DriverCrashError");
        });
      });
    }

    if (physicalPart) {
      describe("a physical device", () => {
        it("that nothing attached answers to is not enrollable: not-connected", async () => {
          expect(await driver().inspectPhysical(ABSENT_PHONE)).toMatchObject({
            enrollable: false,
            reason: "not-connected",
          });
        });

        it("that is enrolled but not attached is listed as not present", async () => {
          expect(await driver().listPresentPhysical([{ driverDeviceId: ABSENT_PHONE }])).toEqual([
            { driverDeviceId: ABSENT_PHONE, present: false, reason: "not-present" },
          ]);
        });

        it("that is not attached is not among the attached ones, which are sorted and listed once", async () => {
          const attached = await driver().listAttachedPhysical();

          expect(attached).not.toContain(ABSENT_PHONE);
          expect(attached).toEqual(made(subject).attachedPhones ?? [...new Set(attached)].sort());
        });

        it("has a lease environment that names it, unlike a virtual device's", () => {
          const phone: PhysicalDriverDevice = {
            address: ABSENT_PHONE,
            deviceId: ABSENT_PHONE,
            driverData: {},
            enrolledApps: [],
            physical: true,
          };

          const environment = driver().leaseEnvironment(phone);

          expect(Object.values(environment)).toContain(ABSENT_PHONE);
          expect(Object.values(driver().virtualLeaseEnvironment())).not.toContain(ABSENT_PHONE);
        });
      });
    }

    const passthrough = options.passthrough;
    if (passthrough !== undefined) {
      describe("a passthrough", () => {
        it("of a permitted command of a tool it lists answers a program to run and an environment of strings", async () => {
          const command = await driver().passthrough?.(
            passthrough.tool,
            undefined,
            passthrough.allowed,
            { hasTerminal: true },
          );

          expect(driver().passthroughTools).toContain(passthrough.tool);
          expect(command).toMatchObject({
            args: expect.any(Array),
            command: expect.stringMatching(/./),
          });
          expect(
            Object.values(command?.env ?? { missing: undefined }).filter(
              (value) => typeof value !== "string",
            ),
          ).toEqual([]);
        });

        it("of a command that would destroy a device is refused as PassthroughRefusedError naming the tool", async () => {
          const error = await rejection(
            Promise.resolve().then(() =>
              driver().passthrough?.(passthrough.tool, undefined, passthrough.refused, {
                hasTerminal: true,
              }),
            ),
          );

          expect(describeError(error)).toMatchObject({
            name: "PassthroughRefusedError",
            tool: passthrough.tool,
          });
        });
      });
    }
  });
}

/** why: a case that runs before `make` ended, or after the case that makes its value failed, says so. */
function made<Value>(value: Value | undefined): Value {
  if (value === undefined) throw new Error("the case that makes this value did not pass");
  return value;
}

/** why: a boot may change `address` and `driverData` (an Android console port is per boot); the id never changes. */
function keep(device: VirtualDriverDevice, ready: DriverDevice): VirtualDriverDevice {
  return { ...device, address: ready.address, driverData: ready.driverData };
}

class NoRejection extends Error {
  constructor() {
    super("the call resolved; the contract expects a rejection");
    this.name = "NoRejection";
  }
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  return new NoRejection();
}

// why: the out-of-process fake throws the classes of the built package, so a class is known by its name and fields, never by `instanceof`.
function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { name: typeof error };
  return { ...error, message: error.message, name: error.name };
}
