import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { BadDeviceRequestError, KeptCategoriesError } from "../../../../driver-api/index.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { SLIM_CATEGORIES, type SlimmedFact, type SlimSkippedFact } from "../../index.js";
import { slimSignature } from "./slim-labels.js";
import {
  exceptAllBut,
  createSlimDriver,
  driverData,
  FaultyFilesystem,
  overridesPath,
  parseOverrides,
  plantManagedDevice,
  printDisabled,
  simctl,
  slimBootCalls,
  waitForCalls,
} from "../../test-slim.js";

const slim18_5 = { ...driverData, runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-5" };
// why: spelled out, not imported: the labels simslim never disables (ADR 0060 §1).
const neverDisabled = ["com.apple.assistantd", "com.apple.gamed", "com.apple.sharingd"];

function labelsOf(names: readonly string[]): ReadonlySet<string> {
  return new Set(
    SLIM_CATEGORIES.filter((category) => names.includes(category.name)).flatMap(
      (category) => category.labels,
    ),
  );
}

/** why: What the driver must write: a label of a slimmed category and of no kept one is off (`true`), every other managed label on. */
function expectedWrite(slimmed: readonly string[], kept: readonly string[]): Map<string, boolean> {
  const off = labelsOf(slimmed);
  const keep = labelsOf(kept);
  const wanted = new Map<string, boolean>();
  for (const category of SLIM_CATEGORIES) {
    for (const label of category.labels) {
      wanted.set(label, off.has(label) && !keep.has(label) && !neverDisabled.includes(label));
    }
  }
  for (const label of neverDisabled) wanted.set(label, false);
  return wanted;
}

function readbackOf(wanted: ReadonlyMap<string, boolean>): string {
  return printDisabled(
    Object.fromEntries([...wanted].map(([label, off]) => [label, off ? "disabled" : "enabled"])),
  );
}

function scriptedReadback(
  match: ReturnType<typeof slimBootCalls>[number]["match"],
  readback: string | "hangs" | { readonly code: number; readonly stderr: string },
) {
  if (readback === "hangs") return { hangs: true, match };
  if (typeof readback === "string") {
    return { match, result: { code: 0, stderr: "", stdout: readback } };
  }
  return { match, result: { code: readback.code, stderr: readback.stderr, stdout: "" } };
}

function definedOnly<T extends Record<string, unknown>>(
  fields: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

function slimSettings(options: {
  readonly slimmed?: readonly string[];
  readonly exclude?: readonly string[];
  readonly keep?: readonly string[];
}) {
  return definedOnly({
    except: options.slimmed && exceptAllBut(...options.slimmed),
    exclude: options.exclude,
    keep: options.keep,
  });
}

async function bootWithExcept(options: {
  readonly slimmed?: readonly string[];
  readonly except?: readonly string[];
  readonly exclude?: readonly string[];
  readonly keep?: readonly string[];
  readonly needs?: readonly string[];
  readonly purpose?: "recover";
  readonly readback: string | "hangs" | { readonly code: number; readonly stderr: string };
  readonly runtimeId?: string;
  readonly writeFails?: boolean;
}) {
  const data =
    options.runtimeId === undefined ? slim18_5 : { ...slim18_5, runtimeId: options.runtimeId };
  const recover = options.purpose === "recover";
  const filesystem = new FaultyFilesystem();
  await plantManagedDevice(filesystem);
  if (options.writeFails === true) filesystem.failing = "writeFileAtomic";
  const calls = slimBootCalls(slim18_5.udid, "");
  const readbackCall = scriptedReadback(calls[4]!.match, options.readback);
  // why: a recovery boot renames nothing, and a boot that is not slimmed reads nothing back.
  const unslimmed = recover || options.runtimeId !== undefined;
  const runner = new ScriptedProcessRunner(
    unslimmed ? calls.slice(recover ? 1 : 0, 4) : [...calls.slice(0, 4), readbackCall],
  );
  const onSlimmed = vi.fn<(fact: SlimmedFact) => void>();
  const onSlimSkipped = vi.fn<(fact: SlimSkippedFact) => void>();
  const clock = new FakeClock();
  const driver = await createSlimDriver(
    runner,
    filesystem,
    {
      bootTimeoutMs: 300_000,
      ...slimSettings(options),
    },
    onSlimmed,
    onSlimSkipped,
    false,
    clock,
  );
  const ready = driver
    .makeReady(
      { address: data.udid, deviceId: data.udid, driverData: data },
      {
        ...definedOnly({ except: options.except, needs: options.needs }),
        mode: "slim",
        purpose: options.purpose ?? "prepare",
      },
    )
    .then(
      (result) => ({ result }) as const,
      (error: unknown) => ({ error }) as const,
    );
  if (options.readback === "hangs") {
    await waitForCalls(runner, 5);
    clock.advance(120_000);
  }
  const outcome = await ready;
  const file = overridesPath(slim18_5.udid);
  const written = (await filesystem.exists(file))
    ? parseOverrides(await filesystem.readFile(file))
    : undefined;
  return { onSlimSkipped, onSlimmed, outcome, written };
}

// why: the signature and version checks are pure logic of the backend's parts, beside the driver's cases.
describe("iOS simulators makeReady with an except list", () => {
  const allNames = SLIM_CATEGORIES.map((category) => category.name);

  it("boots a slim device with an except list and grants only when every kept label reads back enabled", async () => {
    const wanted = expectedWrite(allNames, ["store", "other"]);
    const kept = readbackOf(wanted);
    const firstKept = [...labelsOf(["store", "other"])].sort()[0]!;
    const keptDisabled = readbackOf(new Map([...wanted, [firstKept, true]]));

    const granted = await bootWithExcept({ except: ["store", "other"], readback: kept });
    expect(granted.written).toEqual(Object.fromEntries(wanted));
    expect(granted.written?.["com.apple.amsaccountsd"]).toBe(false);
    expect(granted.written?.["com.apple.passd"]).toBe(false);
    expect(granted.outcome).toEqual({ result: expect.objectContaining({ mode: "slim" }) });
    expect(granted.onSlimSkipped).not.toHaveBeenCalled();

    const refusals = [
      {
        name: "a kept label reads back disabled",
        run: { except: ["store", "other"], readback: keptDisabled },
        message: `1 kept labels are not enabled; first: ${firstKept}`,
      },
      {
        name: "the overrides write fails",
        run: { except: ["store", "other"], readback: kept, writeFails: true },
        message: "could not write the launchd overrides file: disk full",
      },
      {
        name: "the readback fails",
        run: { except: ["store", "other"], readback: { code: 1, stderr: "boom\n" } },
        message: "could not read back the launchd overrides: exit 1: boom",
      },
    ];
    const nonKept = [...labelsOf(["widgets"])].find((label) => wanted.get(label) === true)!;
    const mismatched = await bootWithExcept({
      except: ["store", "other"],
      readback: readbackOf(new Map([...wanted, [nonKept, false]])),
    });
    expect(mismatched.outcome).toEqual({ result: expect.objectContaining({ mode: "full" }) });
    expect(mismatched.onSlimmed).not.toHaveBeenCalled();

    const wholeSet = await bootWithExcept({
      slimmed: ["store"],
      except: ["store"],
      readback: readbackOf(expectedWrite(["store"], ["store"])),
    });
    expect(wholeSet.written).toEqual(Object.fromEntries(expectedWrite([], [])));
    expect(wholeSet.outcome).toEqual({ result: expect.objectContaining({ mode: "full" }) });
    expect(wholeSet.onSlimmed).not.toHaveBeenCalled();

    const sharedLabel = expectedWrite(["store", "icloud"], ["store"]);
    const shared = await bootWithExcept({
      slimmed: ["store", "icloud"],
      except: ["store"],
      readback: readbackOf(sharedLabel),
    });
    const icloud = SLIM_CATEGORIES.filter((category) => category.name === "icloud");
    expect(shared.written?.["com.apple.amsaccountsd"]).toBe(false);
    expect(shared.written).toEqual(Object.fromEntries(sharedLabel));
    expect(shared.outcome).toEqual({ result: expect.objectContaining({ mode: "slim" }) });
    expect(shared.onSlimmed).toHaveBeenCalledWith(
      expect.objectContaining({
        categories: ["icloud"],
        labelCount: [...sharedLabel.values()].filter(Boolean).length,
        signature: slimSignature(icloud),
      }),
    );

    for (const refusal of refusals) {
      const { outcome, onSlimmed } = await bootWithExcept(refusal.run);
      expect(outcome, refusal.name).toEqual({ error: new KeptCategoriesError(refusal.message) });
      expect(onSlimmed, refusal.name).not.toHaveBeenCalled();
    }
  });
});

describe("iOS simulators makeReady with needs", () => {
  const allNames = SLIM_CATEGORIES.map((category) => category.name);
  const apsd = "com.apple.apsd";

  function withOff(base: Map<string, boolean>, labels: readonly string[]): Map<string, boolean> {
    return new Map([...base, ...labels.map((label) => [label, false] as const)]);
  }

  it("boots a slim device with needs and grants only when every needed service this worker would turn off reads back enabled", async () => {
    const offCount = (wanted: ReadonlyMap<string, boolean>) =>
      [...wanted.values()].filter(Boolean).length;
    const plain = expectedWrite(allNames, []);
    const unset = withOff(plain, [apsd]);
    // why: spelled out, not imported: every service of a multi-service feature (`storekit`, `siri`) the lease needs.
    const storekit = [
      "com.apple.storekitd",
      "com.apple.itunesstored",
      "com.apple.amsaccountsd",
      "com.apple.amsengagementd",
      "com.apple.amsondevicestoraged",
      "com.apple.passd",
      "com.apple.financed",
    ];
    const siri = ["com.apple.assistantd", "com.apple.corespeechd"];
    const several = withOff(plain, [apsd, ...storekit, ...siri]);
    const grants: {
      readonly name: string;
      readonly run: Parameters<typeof bootWithExcept>[0];
      readonly wanted: Map<string, boolean>;
    }[] = [
      { name: "push", run: { needs: ["push"], readback: readbackOf(unset) }, wanted: unset },
      {
        name: "push with an except list",
        run: {
          except: ["web"],
          needs: ["push"],
          readback: readbackOf(withOff(expectedWrite(allNames, ["web"]), [apsd])),
        },
        wanted: withOff(expectedWrite(allNames, ["web"]), [apsd]),
      },
      {
        name: "a need's label in exclude",
        run: { exclude: [apsd], needs: ["push"], readback: readbackOf(unset) },
        wanted: unset,
      },
      {
        name: "a need's label in ios.slim.keep",
        run: { keep: [apsd], needs: ["push"], readback: readbackOf(unset) },
        wanted: unset,
      },
      {
        name: "game-center",
        run: { needs: ["game-center"], readback: readbackOf(plain) },
        wanted: plain,
      },
      {
        name: "every service of storekit",
        run: { needs: ["storekit"], readback: readbackOf(withOff(plain, storekit)) },
        wanted: withOff(plain, storekit),
      },
      {
        name: "several needs, each with several services",
        run: { needs: ["push", "storekit", "siri"], readback: readbackOf(several) },
        wanted: several,
      },
    ];
    for (const grant of grants) {
      const { onSlimmed, onSlimSkipped, outcome, written } = await bootWithExcept(grant.run);
      expect(written, grant.name).toEqual(Object.fromEntries(grant.wanted));
      expect(outcome, grant.name).toEqual({ result: expect.objectContaining({ mode: "slim" }) });
      expect(onSlimSkipped, grant.name).not.toHaveBeenCalled();
      expect(onSlimmed, grant.name).toHaveBeenCalledWith(
        expect.objectContaining({ labelCount: offCount(grant.wanted) }),
      );
    }
    const first = await bootWithExcept(grants[0]!.run);
    expect(first.written?.[apsd]).toBe(false);
    expect(first.written?.["com.apple.appstored"]).toBe(true);
    expect(offCount(unset)).toBe(offCount(plain) - 1);
    const gameCenter = await bootWithExcept(grants[4]!.run);
    expect(gameCenter.written?.["com.apple.gamed"]).toBe(false);

    const refusals = [
      {
        name: "the last service of a multi-service need reads back disabled",
        run: {
          needs: ["storekit"],
          readback: readbackOf(new Map([...withOff(plain, storekit), [storekit.at(-1)!, true]])),
        },
        message: `1 kept labels are not enabled; first: ${storekit.at(-1)!}`,
      },
      {
        name: "a needed label reads back disabled",
        run: { needs: ["push"], readback: readbackOf(new Map([...unset, [apsd, true]])) },
        message: `1 kept labels are not enabled; first: ${apsd}`,
      },
      {
        name: "the overrides write fails",
        run: { needs: ["push"], readback: readbackOf(unset), writeFails: true },
        message: "could not write the launchd overrides file: disk full",
      },
      {
        name: "the readback fails",
        run: { needs: ["push"], readback: { code: 1, stderr: "boom\n" } },
        message: "could not read back the launchd overrides: exit 1: boom",
      },
      {
        name: "the readback times out",
        run: { needs: ["push"], readback: "hangs" as const },
        message: "could not read back the launchd overrides: timed out after 120000ms",
      },
    ];
    for (const refusal of refusals) {
      const { outcome, onSlimmed } = await bootWithExcept(refusal.run);
      expect(outcome, refusal.name).toEqual({ error: new KeptCategoriesError(refusal.message) });
      expect(onSlimmed, refusal.name).not.toHaveBeenCalled();
    }

    const met = await bootWithExcept({
      slimmed: ["web"],
      needs: ["push"],
      readback: { code: 1, stderr: "boom\n" },
    });
    expect(met.outcome).toEqual({ result: expect.objectContaining({ mode: "slim" }) });

    const nonNeed = [...labelsOf(["widgets"])].find((label) => unset.get(label) === true)!;
    const mismatched = await bootWithExcept({
      needs: ["push"],
      readback: readbackOf(new Map([...unset, [nonNeed, false]])),
    });
    expect(mismatched.outcome).toEqual({ result: expect.objectContaining({ mode: "full" }) });
    expect(mismatched.onSlimmed).not.toHaveBeenCalled();

    const mdm = withOff(expectedWrite(["mdm"], []), [...labelsOf(["mdm"])]);
    const notSlimmed = [
      { name: "iOS 18.4", run: { runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-18-4" } },
      { name: "purpose: recover", run: { purpose: "recover" as const } },
    ];
    for (const row of notSlimmed) {
      const boot = await bootWithExcept({ needs: ["push"], readback: "", ...row.run });
      expect(boot.written, row.name).toBeUndefined();
      expect(boot.outcome, row.name).toEqual({ result: expect.objectContaining({ mode: "full" }) });
      expect(boot.onSlimmed, row.name).not.toHaveBeenCalled();
    }

    const nothingOff = await bootWithExcept({
      slimmed: ["mdm"],
      keep: ["com.apple.managedassetsd"],
      needs: ["mdm"],
      readback: readbackOf(mdm),
    });
    expect(nothingOff.outcome).toEqual({ result: expect.objectContaining({ mode: "full" }) });
    expect(nothingOff.onSlimmed).not.toHaveBeenCalled();
  });
});

describe("iOS simulators resolveSpec with an except list", () => {
  const listFixture = readFileSync(new URL("./fixtures/simctl-list.json", import.meta.url), "utf8");

  async function resolveWith(slimmed: readonly string[] | undefined, except: readonly string[]) {
    const driver = await createSlimDriver(
      new ScriptedProcessRunner([
        {
          match: simctl("list", "-j", "devicetypes", "runtimes"),
          result: { code: 0, stderr: "", stdout: listFixture },
        },
      ]),
      new MemoryFilesystem(),
      {
        bootTimeoutMs: 300_000,
        ...(slimmed === undefined ? {} : { except: exceptAllBut(...slimmed) }),
      },
    );
    return await driver
      .resolveSpec({
        except,
        mode: "slim",
        model: "iPhone 16",
        osVersion: "26.5",
        platform: "ios",
      })
      .then(
        (spec) => ({ spec }) as const,
        (error: unknown) => ({ error }) as const,
      );
  }

  it("refuses an except list it cannot serve at resolve", async () => {
    const names = SLIM_CATEGORIES.map((category) => category.name);
    for (const name of [names[0]!, names.at(-1)!]) {
      const accepted = await resolveWith(undefined, [name]);
      expect(accepted, name).toEqual({ spec: expect.objectContaining({ mode: "slim" }) });
    }
    expect(await resolveWith(["store"], ["store"])).toEqual({
      spec: expect.objectContaining({ mode: "slim" }),
    });

    expect(await resolveWith(["store"], ["wallet"])).toEqual({
      error: new BadDeviceRequestError('unknown slim category "wallet"'),
    });
    expect(await resolveWith(["store"], ["mdm"])).toEqual({
      error: new BadDeviceRequestError('"mdm" is not in this worker\'s slim categories (store)'),
    });
  });
});
