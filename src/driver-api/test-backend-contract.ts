import { beforeAll, describe, expect, it } from "vitest";

import { openMemoryState } from "../state/testing.js";
import type { BackendModule, PlatformBackend } from "./backend.js";
import {
  driverContract,
  type DriverContractOptions,
  type DriverContractSubject,
} from "./test-driver-contract.js";

export interface BackendContractSubject extends DriverContractSubject {
  /** why: `open` takes the services of one platform, which this suite never asks for: the backend it reads was started by the caller. */
  readonly module: Omit<BackendModule, "open">;
  /** why: the backend started on its own, so its parts are read as they are declared and not as a driver routes them. */
  readonly backend: PlatformBackend;
  /** why: a value the backend's `data` owns, as one of its devices stores it; absent for a backend with no device data of its own. */
  readonly dataExample?: unknown;
  /** why: a second value the backend's `data` owns that differs from `dataExample`, so a second write is seen to replace the first and not be ignored. */
  readonly dataReplacement?: unknown;
}

export interface BackendContractOptions extends Omit<
  DriverContractOptions,
  "make" | "parts" | "keeps"
> {
  readonly make: () => Promise<BackendContractSubject>;
  /** why: the parts the backend declares; a case of an absent part is not run, and a part declared but missing from the started backend is a failure. */
  readonly parts: { readonly virtual?: boolean; readonly physical?: boolean };
  /** why: `false` for a backend whose virtual part keeps no sources: it declares `saveRefusal`, which the first case holds to the same fact. */
  readonly sources?: boolean;
  /** why: `false` for a backend whose devices have no process of the host's to list. */
  readonly processes?: boolean;
}

/**
 * why: ADR 0131 §7: what every backend of a platform shares, stated once and run on each one over `createPlatformDriver` with this one module, so it sees what the core sees. The cases of `driverContract` that fit the parts the backend has run, and three more: its definition and its parts agree, every spec it makes names its id and every component id and receipt round-trips through its definition, and the data it writes is read back. At most 25 cases.
 */
export function backendContract(name: string, options: BackendContractOptions): void {
  const timeoutMs = options.timeoutMs ?? 20_000;
  let pending: Promise<BackendContractSubject> | undefined;
  const subjectOf = (): Promise<BackendContractSubject> => (pending ??= options.make());

  describe(
    `backend contract: ${name}`,
    { tags: [...(options.tags ?? [])], timeout: timeoutMs },
    () => {
      let subject: BackendContractSubject | undefined;
      beforeAll(async () => {
        subject = await subjectOf();
      }, timeoutMs);

      it("declares exactly the parts it has: `virtual` in its definition, a virtual part, sources and its save refusal agree", () => {
        const { backend, module } = made(subject);
        const virtual = options.parts.virtual === true;

        expect(
          {
            definition: module.definition.virtual !== undefined,
            physical: backend.physical !== undefined,
            saveRefusalWithSources:
              module.saveRefusal !== undefined && backend.virtual?.sources !== undefined,
            saveRefusalWithoutSources:
              virtual &&
              (module.saveRefusal !== undefined) !== (backend.virtual?.sources === undefined),
            virtual: backend.virtual !== undefined,
          },
          "what the definition, the started backend and the save refusal say",
        ).toEqual({
          definition: virtual,
          physical: options.parts.physical === true,
          saveRefusalWithSources: false,
          saveRefusalWithoutSources: false,
          virtual,
        });
      });

      if (options.parts.virtual === true) {
        it("names its own id on every spec it resolves and every device it lists, and round-trips each component id and receipt through its definition", async () => {
          const { driver, module, request } = made(subject);
          const id = module.definition.id;
          const spec = await driver.resolveSpec(request);
          const components = module.definition.virtual?.components;
          const listed = await driver.listComponents();

          expect(spec.backend, "the spec's backend").toBe(id);
          // why: ADR 0131 I1: the platform driver writes the backend's id on what it lists, never the backend, so the listing read is the driver's, with a device of this backend provisioned first: a listing of none proves no id.
          const provisioned = await driver.provision(spec);
          try {
            const listing = (await driver.listManaged()).devices;
            expect(
              listing.map((device) => device.deviceId),
              "the driver lists the device it provisioned",
            ).toContain(provisioned.deviceId);
            expect(
              listing.filter((device) => device.backend !== id),
              "devices the driver's listing names for another backend or none",
            ).toEqual([]);
          } finally {
            await driver.destroy({ ...provisioned, physical: false });
          }
          expect(listed, "the backend lists a component to round-trip").not.toEqual([]);
          for (const component of listed) {
            expect(components?.ownsReceipt(component.receipt), "the backend owns its receipt").toBe(
              true,
            );
            const componentId = components!.idFor(component.version);
            expect(components!.owns(componentId), `${componentId} is owned`).toBe(true);
            expect(components!.versionOf(componentId), `${componentId}'s version`).toBe(
              component.version,
            );
          }
        });
      }

      const data = (): BackendModule["data"] => made(subject).module.data;
      it("reads back the device data it wrote, replaces it on a second write, and answers nothing for an id it never wrote", async () => {
        const { dataExample, dataReplacement, module } = made(subject);
        if (module.data === undefined) {
          expect(dataExample, "an example for a backend with no data").toBeUndefined();
          return;
        }
        expect(dataReplacement, "a replacement that differs from the example").not.toStrictEqual(
          dataExample,
        );
        const state = await openMemoryState(module.tables ?? []);

        expect(module.data.owns(dataExample), "the backend owns its own example").toBe(true);
        data()!.write(state.database, "dev_one", dataExample);
        expect(data()!.read(state.database, "dev_one")).toStrictEqual(dataExample);
        expect(module.data.owns(dataReplacement), "the backend owns its replacement").toBe(true);
        data()!.write(state.database, "dev_one", dataReplacement);
        expect(data()!.read(state.database, "dev_one")).toStrictEqual(dataReplacement);
        expect(data()!.read(state.database, "dev_never")).toBeUndefined();
        expect(module.data.owns({ somebodyElse: true }), "another backend's data").toBe(false);
      });
    },
  );

  driverContract(name, {
    ...options,
    // why: a backend that refuses baselines (`saveRefusal`) keeps no sources, and Redroid's devices are containers with no host process.
    keeps: { processes: options.processes !== false, sources: options.sources !== false },
    make: subjectOf,
    parts: { physical: options.parts.physical === true, virtual: options.parts.virtual === true },
  });
}

function made<Value>(value: Value | undefined): Value {
  if (value === undefined) throw new Error("the subject was not made");
  return value;
}
