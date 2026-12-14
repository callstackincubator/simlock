import { describe, expect, it } from "vitest";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { locateSdk } from "./sdk-paths.js";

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
