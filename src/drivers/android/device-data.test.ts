import { describe, expect, it } from "vitest";
import { describeDeviceDataTable } from "../../driver-api/testing.js";
import { openMemoryState } from "../../state/testing.js";
import { androidDeviceDataTable } from "./modules.js";

const base = {
  avdName: "simlock_1",
  configHash: "ab12",
  port: 5554,
  serial: "emulator-5554",
};

const redroid = {
  container: "simlock-01234567-dev1",
  image: "redroid/redroid:14.0.0_64only-240527",
  imageId: "sha256:0a61",
  port: 5701,
  serial: "127.0.0.1:5701",
};

describeDeviceDataTable("androidDeviceDataTable", androidDeviceDataTable, [
  {
    ...base,
    avdHome: "/home/simlock/devices/android/simlock_1",
    imageIdentity: "system-images;android-35;google_apis;arm64-v8a@3",
  },
  { ...base, imageIdentity: "system-images;android-35;google_apis;arm64-v8a@3" },
  base,
  // why: S3: a Redroid device's data lives in its own table beside the emulator's, and `read` finds it by the device id.
  redroid,
]);

// why: a part of a decomposed module: `modules.ts` holds the table the Android platform driver reads its devices through, and `./modules.js` is the one file that builds it.
describe("androidDeviceDataTable write", () => {
  it("refuses, naming the platform and the device, a missing required key, a required key of the wrong type, an optional key of the wrong type and an extra key", async () => {
    const { serial: _serial, ...missing } = base;
    const cases: Record<string, unknown> = {
      "missing required key": missing,
      "required key of the wrong type": { ...base, port: "5554" },
      "port that is not an integer": { ...base, port: 5554.5 },
      "port that is NaN": { ...base, port: Number.NaN },
      "optional key of the wrong type": { ...base, imageIdentity: 5 },
      "AVD home of the wrong type": { ...base, avdHome: 5 },
      "extra key": { ...base, extra: "x" },
      "Redroid data missing its image id": { ...redroid, imageId: undefined },
      "Redroid port that is not an integer": {
        ...redroid,
        port: 5701.5,
        serial: "127.0.0.1:5701.5",
      },
      "Redroid serial that is not the loopback address of its port": {
        ...redroid,
        serial: "127.0.0.1:5702",
      },
      "Redroid extra key": { ...redroid, extra: "x" },
    };
    const state = await openMemoryState([androidDeviceDataTable]);
    for (const [label, value] of Object.entries(cases)) {
      expect(() => androidDeviceDataTable.write(state.database, "dev_1", value), label).toThrow(
        "Invalid android driver data for device dev_1",
      );
    }
    state.close();
  });
});

describe("androidDeviceDataTable Redroid rows", () => {
  it("stores a Redroid device's data in redroid_device_data with the columns of S3 and none in android_device_data, and reads an emulator's row as before", async () => {
    const state = await openMemoryState([androidDeviceDataTable]);

    androidDeviceDataTable.write(state.database, "dev_r", redroid);
    androidDeviceDataTable.write(state.database, "dev_e", base);

    expect(state.database.prepare("SELECT * FROM redroid_device_data").all()).toEqual([
      {
        container: redroid.container,
        device_id: "dev_r",
        image: redroid.image,
        image_id: redroid.imageId,
        port: 5701,
      },
    ]);
    expect(state.database.prepare("SELECT device_id FROM android_device_data").all()).toEqual([
      { device_id: "dev_e" },
    ]);
    expect(androidDeviceDataTable.read(state.database, "dev_e")).toStrictEqual(base);

    androidDeviceDataTable.write(state.database, "dev_r", { ...redroid, imageId: "sha256:bb" });
    expect(androidDeviceDataTable.read(state.database, "dev_r")).toStrictEqual({
      ...redroid,
      imageId: "sha256:bb",
    });
    expect(state.database.prepare("SELECT device_id FROM redroid_device_data").all()).toEqual([
      { device_id: "dev_r" },
    ]);
    state.close();
  });
});
