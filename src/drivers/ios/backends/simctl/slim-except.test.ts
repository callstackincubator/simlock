import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { BadDeviceRequestError } from "../../../../driver-api/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { SLIM_CATEGORY_NAMES } from "../../../../simslim/testing.js";
import { createSlimDriver, exceptAllBut, simctl } from "../../test-slim.js";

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
    const names = SLIM_CATEGORY_NAMES;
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
