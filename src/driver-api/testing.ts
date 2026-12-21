import { describe, expect, it } from "vitest";

import { openMemoryState } from "../state/testing.js";
import type { DeviceDataTable } from "./driver.js";

/**
 * why: Test-only: the fake driver, the driver contract every driver passes, and the check every
 * `DeviceDataTable` passes. Only a `*.test.ts` file or a `test-*.ts` helper may import this file,
 * and `pnpm lint` enforces it.
 */
export { FakeDriver, fakeDeviceDataTable } from "./fake-driver.js";
export type { FakeDriverOptions, FakePhysicalDevice } from "./fake-driver.js";
export {
  backendContract,
  type BackendContractOptions,
  type BackendContractSubject,
} from "./test-backend-contract.js";
export { driverContract, type DriverContractSubject } from "./test-driver-contract.js";

export function describeDeviceDataTable(
  name: string,
  table: DeviceDataTable,
  examples: readonly [unknown, unknown, ...unknown[]],
): void {
  describe(`DeviceDataTable ${name}`, () => {
    it("reads back each example it was written with, a second write replaces the first, and a missing id is refused", async () => {
      const state = await openMemoryState([table]);
      const [first, second] = examples;
      for (const [index, example] of examples.entries()) {
        const id = `dev_${String(index)}`;
        table.write(state.database, id, example);
        const read = table.read(state.database, id);
        expect(read).toStrictEqual(example);
      }
      table.write(state.database, "dev_replace", first);
      table.write(state.database, "dev_replace", second);
      expect(table.read(state.database, "dev_replace")).toStrictEqual(second);
      expect(() => table.read(state.database, "dev_missing")).toThrow();
      state.close();
    });
  });
}
