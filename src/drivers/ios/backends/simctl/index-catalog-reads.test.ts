import { type IosTestDriver } from "../../test-driver.js";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../../../ports/clock/index.js";
import type { ProcessHandle } from "../../../../ports/process/index.js";
import {
  AnsweringRunner,
  createDriver,
  image,
  imagesListed,
  listFixture,
  listFixtureAfterDownload,
  listInvocation,
} from "../../test-index.js";

const installed = image("18.6", "22G86");
const images = {
  with186: imagesListed([installed]).result.stdout,
  without186: imagesListed([]).result.stdout,
};

/** why: holds back the answer of the next `simctl list` read, so a test can end an install while that read is in flight. */
class GatedRunner extends AnsweringRunner {
  gate: Promise<void> | undefined;

  override spawn(
    command: string,
    args: readonly string[],
    options?: Parameters<AnsweringRunner["spawn"]>[2],
  ): ProcessHandle {
    const handle = super.spawn(command, args, options);
    const gate = args.join(" ") === listInvocation.args.join(" ") ? this.gate : undefined;
    if (gate === undefined) return handle;
    this.gate = undefined;
    return Object.assign(Object.create(handle) as ProcessHandle, {
      wait: async () => {
        await gate;
        return handle.wait();
      },
    });
  }
}

/** why: one host whose installed runtimes a test changes: `simctl list`, `simctl runtime list`, the download and the delete all answer from `has186`. */
async function hostDriver(has186: boolean) {
  const host = { has186 };
  const clock = new FakeClock();
  const runner = new GatedRunner((args) => {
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
  return { clock, driver, host, reads, runner };
}

const newest = { model: "iPhone 16", platform: "ios" } as const;
const exact186 = { ...newest, osVersion: "18.6" } as const;
const signal = new AbortController().signal;

describe("iOS simulators catalog reads", () => {
  it("answers the resolves of the next 60 s from one simctl read, and reads again after 60 s or before it refuses a request", async () => {
    const { clock, driver, host, reads } = await hostDriver(false);

    await driver.listCatalog();
    await expect(driver.resolveSpec(newest)).resolves.toMatchObject({ osVersion: "26.5" });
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

  it("answers two listings and a resolve within 60 s from one simctl read, and a fresh listing reads the host again", async () => {
    const { clock, driver, host, reads } = await hostDriver(false);
    const lists186 = async (options?: { readonly fresh?: boolean }) =>
      (await driver.listCatalog(options)).runtimes.includes("18.6");
    expect(await lists186()).toBe(false);
    await driver.resolveSpec(newest);
    host.has186 = true;

    expect(await lists186(), "within 60 s").toBe(false);
    expect(reads()).toBe(1);
    expect(await lists186({ fresh: true }), "fresh").toBe(true);
    expect(reads()).toBe(2);
    expect(await lists186(), "kept after a fresh read").toBe(true);
    expect(reads()).toBe(2);
    clock.advance(60_000);
    await lists186();
    expect(reads(), "at 60 s").toBe(3);
  });

  const aborted = AbortSignal.abort();
  it.each([
    {
      name: "installs a runtime",
      has186: false,
      act: (driver: IosTestDriver) =>
        driver.installComponent("18.6", { onProgress: () => undefined, signal }),
    },
    {
      name: "fails to install a runtime",
      has186: false,
      act: (driver: IosTestDriver) =>
        driver.installComponent("18.6", { onProgress: () => undefined, signal: aborted }),
    },
    {
      name: "removes a runtime",
      has186: true,
      act: (driver: IosTestDriver) =>
        driver.removeComponent({ build: installed.build, image: installed.id }, { signal }),
    },
    {
      name: "fails to remove a runtime",
      has186: true,
      act: (driver: IosTestDriver) =>
        driver.removeComponent(
          { build: installed.build, image: installed.id },
          { signal: aborted },
        ),
    },
  ])("drops the kept catalog when it $name", async ({ act, has186 }) => {
    const { driver, reads } = await hostDriver(has186);
    await driver.resolveSpec(newest);
    await driver.resolveSpec(newest);
    expect(reads(), "two resolves before the change").toBe(1);

    await act(driver).catch(() => undefined);
    const before = reads();
    await driver.resolveSpec(newest);

    expect(reads(), "a resolve after the change").toBe(before + 1);
  });

  it("reads the host again after findComponent finds a runtime a kept catalog does not list", async () => {
    const { driver, host, reads } = await hostDriver(false);
    await driver.resolveSpec(newest);
    host.has186 = true;
    await expect(driver.findComponent("18.5")).resolves.toBeUndefined();
    let before = reads();
    await driver.resolveSpec(newest);
    expect(reads(), "nothing found: the kept read stands").toBe(before);

    await expect(driver.findComponent("18.6")).resolves.toMatchObject({ version: "18.6" });
    before = reads();
    await driver.resolveSpec(newest);

    expect(reads(), "a runtime found").toBe(before + 1);
  });

  it("does not keep a read that began before an install ended", async () => {
    const { driver, host, reads, runner } = await hostDriver(false);
    let release = () => {};
    runner.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inFlight = driver.resolveSpec(newest);

    host.has186 = true;
    await driver.installComponent("18.6", { onProgress: () => undefined, signal });
    release();
    await inFlight;
    const before = reads();
    await driver.resolveSpec(newest);

    expect(reads(), "a resolve after the stale read ended").toBe(before + 1);
  });
});
