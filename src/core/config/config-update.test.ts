import { describe, expect, it } from "vitest";

import { FakeSystemStats } from "../../ports/stats/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { type Config, loadConfig } from "./index.js";

const configPath = "/home/agent/.simlock/config.json";
const gibibyte = 1024 ** 3;

type Role = "gateway" | "worker";

async function load(update: Record<string, unknown> | undefined, role: Role): Promise<Config> {
  const filesystem = new MemoryFilesystem();
  await filesystem.mkdirp("/home/agent/.simlock");
  await filesystem.writeFileAtomic(
    configPath,
    JSON.stringify(update === undefined ? {} : { update }),
  );
  return loadConfig({
    configPath,
    filesystem,
    role,
    systemStats: new FakeSystemStats({ cpuCount: 8, totalRamBytes: 32 * gibibyte }),
    warn: () => {},
  });
}

describe("update.* (ADR 0125 §1 to §3)", () => {
  const windowExpected =
    'Invalid config value for "update.window": expected HH:MM-HH:MM in 24-hour local time, two different times';
  const accepted: readonly Record<string, unknown>[] = [
    { auto: "latest" },
    { auto: "patch" },
    { window: "02:00-05:00" },
    { window: "22:00-02:00" },
    { window: "03:00-03:30" },
    { window: "00:00-23:59" },
    { minAgeMs: 0 },
    { minAgeMs: 2_592_000_000 },
    { maxUnavailable: 2 },
    { maxUnavailable: 100 },
    { verify: false },
  ];
  const refused: readonly (readonly [Record<string, unknown>, string])[] = [
    [
      { auto: "nightly" },
      'Invalid config value for "update.auto": expected one of "off", "latest", "patch"',
    ],
    [
      { auto: "latest", check: false },
      'Invalid config value for "update.auto": expected "off" while update.check is false',
    ],
    [{ window: "25:00-02:00" }, windowExpected],
    [{ window: "2:00-5:00" }, windowExpected],
    [{ window: "03:00-03:00" }, windowExpected],
    [{ window: "24:00-02:00" }, windowExpected],
    [{ window: "02:60-05:00" }, windowExpected],
    [{ window: 200 }, windowExpected],
    [
      { minAgeMs: 3_000_000_000 },
      'Invalid config value for "update.minAgeMs": expected a whole number from 0 to 2592000000',
    ],
    [
      { minAgeMs: 1.5 },
      'Invalid config value for "update.minAgeMs": expected a whole number from 0 to 2592000000',
    ],
    [
      { maxUnavailable: 101 },
      'Invalid config value for "update.maxUnavailable": expected a whole number from 1 to 100',
    ],
    [
      { maxUnavailable: 0 },
      'Invalid config value for "update.maxUnavailable": expected a whole number from 1 to 100',
    ],
    [{ verify: "false" }, 'Invalid config value for "update.verify": expected a boolean'],
  ];

  it.each(["gateway", "worker"] as const)(
    "a %s loads every accepted value and the defaults, and refuses every other with its message",
    async (role) => {
      expect((await load(undefined, role)).update).toEqual({
        check: true,
        auto: "off",
        minAgeMs: 259_200_000,
        maxUnavailable: 1,
        verify: true,
      });
      for (const update of accepted) {
        expect((await load(update, role)).update).toMatchObject(update);
      }
      for (const [update, message] of refused) {
        await expect(load(update, role), JSON.stringify(update)).rejects.toThrow(message);
      }
    },
  );
});
