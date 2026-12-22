import { describe, expect, it } from "vitest";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { locateSdk, sdkToolVersions } from "./sdk-paths.js";
import { ANDROID_SDK_ROOT as sdk } from "./testing.js";

const sdkPaths = {
  adb: `${sdk}/platform-tools/adb`,
  avdmanager: `${sdk}/cmdline-tools/latest/bin/avdmanager`,
  emulator: `${sdk}/emulator/emulator`,
  root: sdk,
  sdkmanager: `${sdk}/cmdline-tools/latest/bin/sdkmanager`,
};

async function androidFilesystem(): Promise<MemoryFilesystem> {
  const filesystem = new MemoryFilesystem();
  for (const directory of ["emulator", "platform-tools", "cmdline-tools/latest/bin"]) {
    await filesystem.mkdirp(`${sdk}/${directory}`);
  }
  return filesystem;
}

// why: pure logic with many cases: the separator, the variable spelling and the root cut differ per platform, which only a `platform` argument can force on one host.
describe("locateSdk", () => {
  it("finds an adb on PATH split by the platform's separator, under either spelling of the variable, and cuts the root from its directory", async () => {
    const cases = [
      ["linux", { PATH: "/usr/bin:/opt/tools/platform-tools" }, "/opt/tools/platform-tools/adb"],
      [
        "win32",
        { Path: "/usr/bin;/opt/tools/platform-tools" },
        "/opt/tools/platform-tools/adb.exe",
      ],
      [
        "win32",
        { PATH: "C:\\Windows;C:\\tools\\platform-tools" },
        "C:\\tools\\platform-tools/adb.exe",
      ],
    ] as const;
    for (const [platform, env, adb] of cases) {
      const filesystem = new MemoryFilesystem();
      await filesystem.mkdirp(adb.replace(/[\\/][^\\/]*$/, ""));
      await filesystem.writeFileAtomic(adb, "binary");
      const location = await locateSdk(env, "/home", filesystem, platform);
      const name = `${platform} ${JSON.stringify(env)}`;
      expect(location.kind, name).toBe("absent");
      if (location.kind !== "absent") continue;
      expect(location.adbOnly?.adb, name).toBe(adb);
      expect(location.adbOnly?.root, name).toBe(
        adb.replace(/[\\/]platform-tools[\\/]adb(\.exe)?$/, ""),
      );
    }
  });
});

describe("toolVersions()", () => {
  it("reports emulator, platform-tools, and command-line tools revisions from each package's source.properties", async () => {
    const filesystem = await androidFilesystem();
    await filesystem.writeFileAtomic(
      `${sdk}/emulator/source.properties`,
      "Pkg.Desc=Android Emulator\nPkg.Revision=35.4.9\n",
    );
    await filesystem.writeFileAtomic(
      `${sdk}/platform-tools/source.properties`,
      "Pkg.Revision=36.0.0\nPkg.Path=platform-tools\n",
    );
    await filesystem.writeFileAtomic(
      `${sdk}/cmdline-tools/latest/source.properties`,
      "Pkg.Revision=19.0\n",
    );

    await expect(sdkToolVersions(sdkPaths, filesystem)).resolves.toEqual([
      { name: "emulator", version: "35.4.9" },
      { name: "platform-tools", version: "36.0.0" },
      { name: "cmdline-tools", version: "19.0" },
    ]);
  });

  it("names the legacy SDK tools package as tools when its sdkmanager is the one in use", async () => {
    const filesystem = await androidFilesystem();
    await filesystem.mkdirp(`${sdk}/tools`);
    await filesystem.writeFileAtomic(`${sdk}/tools/source.properties`, "Pkg.Revision=26.1.1\n");
    const paths = { ...sdkPaths, sdkmanager: `${sdk}/tools/bin/sdkmanager` };

    await expect(sdkToolVersions(paths, filesystem)).resolves.toEqual([
      { name: "tools", version: "26.1.1" },
    ]);
  });

  it("omits a tool whose source.properties cannot be read", async () => {
    const filesystem = await androidFilesystem();
    await filesystem.writeFileAtomic(`${sdk}/emulator/source.properties`, "Pkg.Revision=35.4.9\n");
    await filesystem.writeFileAtomic(
      `${sdk}/cmdline-tools/latest/source.properties`,
      "Pkg.Desc=Android SDK Command-line Tools\nPkg.Revision=\n",
    );

    await expect(sdkToolVersions(sdkPaths, filesystem)).resolves.toEqual([
      { name: "emulator", version: "35.4.9" },
    ]);
  });
});
