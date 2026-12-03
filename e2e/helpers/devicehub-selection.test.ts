import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertDeviceHubReadable,
  selectedDeviceFromPlist,
  selectedInDeviceHub,
} from "./devicehub-selection.js";

// why: chmod 000 only produces EACCES, and EPERM is the errno macOS 27 answers; the real readdir stays in place unless a test makes it reject.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

const UDID = "595102C9-3044-4770-95F8-C55C5B8501E2";

function plistSelecting(udid: string): string {
  const data = Buffer.from(`"${udid}"`).toString("base64");
  return `<plist><dict>\n\t<key>lastSelectedDeviceIdentifier</key>\n\t<data>\n\t${data}\n\t</data>\n</dict></plist>`;
}

// why: what `defaults export com.apple.dt.Devices -` prints, exit 0 and nothing on stderr, both when the domain does not exist and when cfprefsd refuses the read (#2086).
const EMPTY_EXPORT =
  '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict/>\n</plist>\n';

// why: pure parsing of a plist, used by the slow lane only, which has no fast seam to test it through.
describe("selectedDeviceFromPlist", () => {
  it("reads the whole UDID of a 36-character identifier from DeviceHub's exported defaults", () => {
    expect(selectedDeviceFromPlist(plistSelecting(UDID))).toBe(UDID);
  });

  it("answers an empty string when DeviceHub has selected nothing", () => {
    expect(selectedDeviceFromPlist("<plist><dict></dict></plist>")).toBe("");
  });
});

// why: on macOS 27 cfprefsd refuses another app's container domain to the lane's processes ("accessing these preferences requires user-preference-read or file-read-data sandbox access") and `defaults export` still prints an empty dict, so the slow lane waited 30 s on a selection it could never see (#2086). The host is faked: `defaults` on PATH and DeviceHub's container under HOME.
describe("selectedInDeviceHub", () => {
  const made: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const dir of made.splice(0)) {
      await chmod(
        join(dir, "home/Library/Containers/com.apple.dt.Devices/Data/Library/Preferences"),
        0o700,
      ).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function host(options: {
    readonly exported: string;
    readonly container: "absent" | "readable" | "refused";
  }): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "devicehub-selection-"));
    made.push(dir);
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(dir, "exported.plist"), options.exported);
    await writeFile(join(bin, "defaults"), `#!/bin/sh\ncat "${join(dir, "exported.plist")}"\n`, {
      mode: 0o755,
    });
    const home = join(dir, "home");
    const preferences = join(
      home,
      "Library/Containers/com.apple.dt.Devices/Data/Library/Preferences",
    );
    if (options.container !== "absent") await mkdir(preferences, { recursive: true });
    if (options.container === "refused") await chmod(preferences, 0o000);
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  }

  it("refuses a DeviceHub domain this process cannot read instead of reporting no selection, and still reports none or the UDID when it can", async () => {
    await host({ exported: EMPTY_EXPORT, container: "refused" });
    await expect(selectedInDeviceHub()).rejects.toThrow(
      /cannot read DeviceHub's preferences.*Library\/Containers\/com\.apple\.dt\.Devices/,
    );

    await host({ exported: EMPTY_EXPORT, container: "absent" });
    await expect(selectedInDeviceHub()).resolves.toBe("");

    await host({ exported: plistSelecting(UDID), container: "readable" });
    await expect(selectedInDeviceHub()).resolves.toBe(UDID);
  });

  it("refuses with EPERM, the errno macOS 27 answers, and names it; the check alone fails before any polling", async () => {
    await host({ exported: EMPTY_EXPORT, container: "readable" });
    vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EPERM" }));
    await expect(assertDeviceHubReadable()).rejects.toThrow(/answers EPERM/);
  });
});
