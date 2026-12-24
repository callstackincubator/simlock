import { describe, expect, it } from "vitest";

import { withDaemon } from "./helpers/index.js";

describe("simlock component list", () => {
  it("lists a component installed with simlock component install as Simlock's, and one scripted as already present as not", async () => {
    const env = await withDaemon();
    await env.driverScript.set({
      ios: {
        availableOsVersions: ["18.4"],
        componentSizes: { "18.4": 8_000_000_000, "19.0": 9_000_000_000 },
        foreignDevices: { "18.4": 1 },
      },
    });

    const install = await env.cli(["component", "install", "ios", "19.0"]);
    expect(install.code, install.stderr).toBe(0);
    const listed = await env.cli(["component", "list", "--platform", "ios"]);

    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.json).toEqual({
      components: [
        {
          devices: 0,
          foreignDevices: 1,
          installedBySimlock: false,
          platform: "ios",
          sizeBytes: 8_000_000_000,
          version: "18.4",
        },
        {
          devices: 0,
          foreignDevices: 0,
          installedAt: expect.any(Number),
          installedBySimlock: true,
          platform: "ios",
          sizeBytes: 9_000_000_000,
          version: "19.0",
        },
      ],
    });
  });

  it("answers an agent session", async () => {
    const env = await withDaemon();
    await env.driverScript.set({ ios: { availableOsVersions: ["18.4"] } });

    // why: A credential the daemon rejects falls back to an agent session (with a notice).
    const listed = await env.cli([
      "--token",
      "not-an-admin-credential",
      "component",
      "list",
      "--platform",
      "ios",
    ]);

    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stderr).toContain("connecting as agent");
    expect(listed.json).toMatchObject({ components: [{ platform: "ios", version: "18.4" }] });
  });
});

describe("simlock component list --available", () => {
  const gibibyte = 1024 ** 3;

  it("prints what a worker can install, whose printed version installs that row, and the next list shows it as installed", async () => {
    const env = await withDaemon();
    await env.driverScript.set({
      android: {
        availableOsVersions: ["36"],
        offeredComponents: [
          { bytes: 2 * gibibyte, estimated: false, version: "37.0" },
          { bytes: gibibyte, estimated: true, version: "36" },
        ],
      },
      ios: {
        offerNotices: ["Older versions come from \u001b[31mApple"],
        offeredComponents: [{ bytes: 3 * gibibyte, estimated: false, version: "26.5" }],
      },
    });

    const list = ["component", "list", "--available"];
    const text = await env.cli(list);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toMatch(/^iOS\n {2}26\.5 {2}3\.0 GiB/);
    expect(text.stdout).toMatch(
      /\nAndroid\n {2}37\.0 {8}2\.0 GiB.*\n {2}36 {4}about 1\.0 GiB {2}installed\n/,
    );
    expect(text.stdout).toContain("Older versions come from \\u001b[31mApple");
    expect(text.stdout).toMatch(
      /Free disk space: \d+\.\d GiB\. An install must leave \d+\.\d GiB free\./,
    );

    const install = await env.cli(["component", "install", "android", "37.0"]);
    expect(install.code, install.stderr).toBe(0);
    const after = await env.cli([...list, "--platform", "android", "--json"]);
    expect(after.json).toMatchObject({
      platforms: [
        {
          disk: { freeBytes: expect.any(Number), keepFreeBytes: expect.any(Number) },
          platform: "android",
          versions: [
            { estimated: false, installBytes: 2 * gibibyte, installed: true, version: "37.0" },
            { estimated: true, installBytes: gibibyte, installed: true, version: "36" },
          ],
        },
      ],
    });
  });
});
