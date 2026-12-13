import { describe, expect, it } from "vitest";
import { FakeClock } from "../../ports/clock/index.js";
import type { IosSimctlDriver } from "./index.js";
import {
  AnsweringRunner,
  createDriver,
  image,
  imagesListed,
  listFixture,
  listFixtureAfterDownload,
  listInvocation,
} from "./test-index.js";

const installed = image("18.6", "22G86");
const images = {
  with186: imagesListed([installed]).result.stdout,
  without186: imagesListed([]).result.stdout,
};

/** why: one host whose installed runtimes a test changes: `simctl list`, `simctl runtime list`, the download and the delete all answer from `has186`. */
async function hostDriver(has186: boolean) {
  const host = { has186 };
  const clock = new FakeClock();
  const runner = new AnsweringRunner((args) => {
    const line = args.join(" ");
    if (line === listInvocation.args.join(" ")) {
      return host.has186 ? listFixtureAfterDownload : listFixture;
    }
    if (line.includes("-downloadPlatform")) host.has186 = true;
    if (line.includes("runtime delete")) host.has186 = false;
    if (line.endsWith("runtime list -j")) return host.has186 ? images.with186 : images.without186;
    return line.endsWith("list -j devices") ? JSON.stringify({ devices: {} }) : "";
  });
  const driver = await createDriver(runner, clock);
  const reads = () =>
    runner.calls.filter((call) => call.args.join(" ") === listInvocation.args.join(" ")).length;
  return { clock, driver, host, reads };
}

const newest = { model: "iPhone 16", platform: "ios" } as const;
const exact186 = { ...newest, osVersion: "18.6" } as const;
const signal = new AbortController().signal;

describe("IosSimctlDriver catalog reads", () => {
  it("answers a catalog listing and the resolves of the next 60 s from one simctl read, and reads again after 60 s or before it refuses a request", async () => {
    const { clock, driver, host, reads } = await hostDriver(false);

    await driver.listCatalog();
    await expect(driver.resolveSpec(newest)).resolves.toMatchObject({ osVersion: "26.5" });
    await driver.listCatalog();
    expect(reads(), "a class lease lists the catalog, then resolves").toBe(1);

    clock.advance(59_999);
    await driver.resolveSpec(newest);
    expect(reads(), "just before 60 s").toBe(1);
    clock.advance(1);
    await driver.resolveSpec(newest);
    expect(reads(), "at 60 s").toBe(2);

    // why: Xcode installs a runtime with no word to Simlock.
    host.has186 = true;
    await expect(driver.resolveSpec(exact186)).resolves.toMatchObject({ osVersion: "18.6" });
    expect(reads(), "a runtime the kept answer does not list").toBe(3);
  });

  it.each([
    {
      name: "installs a runtime",
      has186: false,
      act: (driver: IosSimctlDriver) =>
        driver.installComponent("18.6", { onProgress: () => undefined, signal }),
    },
    {
      name: "removes a runtime",
      has186: true,
      act: (driver: IosSimctlDriver) =>
        driver.removeComponent({ build: installed.build, image: installed.id }, { signal }),
    },
  ])("drops the kept catalog when it $name", async ({ act, has186 }) => {
    const { driver, reads } = await hostDriver(has186);
    const lists186 = async () => (await driver.listCatalog()).runtimes.includes("18.6");
    expect(await lists186()).toBe(has186);
    expect(await lists186()).toBe(has186);
    expect(reads(), "two listings before the change").toBe(1);

    await act(driver);

    expect(await lists186()).toBe(!has186);
  });
});
