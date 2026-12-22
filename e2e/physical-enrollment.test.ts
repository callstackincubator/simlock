import { describe, expect, it } from "vitest";

import type { FakeDriverRefusalReason } from "./fake-driver/types.js";
import {
  ALIAS,
  HttpDaemon,
  IPHONE,
  UDID,
  add,
  bearer,
  httpDaemon,
  inspectCalls,
  named,
  rows,
  startDaemon,
} from "./test-physical-enrollment.js";

const REFUSALS: readonly FakeDriverRefusalReason[] = ["not-connected"];

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly id?: string;
    readonly platform?: string;
    readonly reason?: string;
    readonly canonicalId?: string;
  };
}

async function postDevice(
  daemon: HttpDaemon,
  body: unknown,
): Promise<{ status: number; body: ErrorBody }> {
  const response = await fetch(`${daemon.base}/v1/devices`, {
    body: JSON.stringify(body),
    headers: await bearer(daemon.env, "operator"),
    method: "POST",
  });
  return { body: (await response.json()) as ErrorBody, status: response.status };
}

describe("simlock device add", () => {
  it("of a scripted device exits 0 and prints one line with its model, OS version, canonical ID and app count, and no again", async () => {
    const env = await startDaemon({ ios: { physicalDevices: [IPHONE] } });

    const result = await env.cli(["device", "add", "--platform", "ios", UDID]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      `Enrolled iPhone 15 Pro (iOS 18.4) as ${UDID}, 12 user apps recorded.\n`,
    );
  });

  it("naming an enrolled device's alias keeps its registry ID, prints its line with again, emits device.enrolled with reenrolled true, and list --devices holds one non-deleted record with that canonical ID", async () => {
    const env = await startDaemon({ ios: { physicalDevices: [IPHONE] } });
    const first = await add(env, "ios", UDID);

    const again = await env.cli(["device", "add", "--platform", "ios", ALIAS]);

    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toBe(
      `Enrolled iPhone 15 Pro (iOS 18.4) as ${UDID} again, 12 user apps recorded.\n`,
    );
    const second = await add(env, "ios", ALIAS);
    expect(second).toMatchObject({ driverDeviceId: UDID, id: first.id, reenrolled: true });
    const enrolled = await named(env, "device.enrolled");
    expect(enrolled.map((entry) => (entry.payload as { reenrolled: boolean }).reenrolled)).toEqual([
      false,
      true,
      true,
    ]);
    const live = (await rows(env)).filter(
      (row) => row.driverDeviceId === UDID && row.state !== "deleted",
    );
    expect(live.map((row) => row.id)).toEqual([first.id]);
  });

  it.each(REFUSALS)(
    "of a device the driver refuses %s answers DEVICE_NOT_ENROLLABLE with that reason, the driver's message and the ID as typed, exits 12, and writes no record and no device.enrolled",
    async (reason) => {
      const daemon = await httpDaemon({
        ios: {
          physicalDevices: [
            { ids: ["REFUSED-1"], refusal: { message: `scripted ${reason} refusal`, reason } },
          ],
        },
      });

      const result = await daemon.env.cli(["device", "add", "--platform", "ios", "REFUSED-1"]);
      const http = await postDevice(daemon, { id: "REFUSED-1", platform: "ios" });

      expect(result.code, result.stderr).toBe(12);
      expect(result.error).toEqual({
        code: "DEVICE_NOT_ENROLLABLE",
        message: `scripted ${reason} refusal`,
      });
      expect(http.status).toBe(422);
      expect(http.body.error).toEqual({
        code: "DEVICE_NOT_ENROLLABLE",
        id: "REFUSED-1",
        message: `scripted ${reason} refusal`,
        platform: "ios",
        reason,
      });
      expect(await rows(daemon.env)).toEqual([]);
      expect(await named(daemon.env, "device.enrolled")).toEqual([]);
    },
  );

  it("from an agent session answers FORBIDDEN, the driver log has no inspectPhysical call and the record is unchanged", async () => {
    const env = await startDaemon({ ios: { physicalDevices: [IPHONE] } });
    const enrolled = await add(env, "ios", UDID);
    await env.driverLog.clear();

    const added = await env.cli([
      "--token",
      "not-an-admin-credential",
      "device",
      "add",
      "--platform",
      "ios",
      ALIAS,
    ]);
    const removed = await env.cli(["--token", "not-an-admin-credential", "device", "remove", UDID]);

    for (const result of [added, removed]) {
      expect(result.code, result.stderr).toBe(1);
      expect(result.error?.code).toBe("FORBIDDEN");
    }
    expect(await inspectCalls(env)).toEqual([]);
    const records = await rows(env);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: enrolled.id, state: "ready" });
    expect(await named(env, "device.deleted")).toEqual([]);
  });
});

describe("simlock device remove", () => {
  it("of a ready device exits 0 and prints one line saying it is no longer enrolled and nothing on the device changed, lists the record deleted, records device.deleted with initiator operator and physical true, and makes no driver call after it", async () => {
    const env = await startDaemon({ ios: { physicalDevices: [IPHONE] } });
    const enrolled = await add(env, "ios", UDID);
    await env.driverLog.clear();

    const result = await env.cli(["device", "remove", UDID]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      `Removed ${UDID}. It is no longer enrolled; nothing on the device changed.\n`,
    );
    expect((await rows(env)).find((row) => row.id === enrolled.id)?.state).toBe("deleted");
    const deleted = await named(env, "device.deleted");
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.payload).toEqual({
      deviceId: enrolled.id,
      initiator: "operator",
      physical: true,
    });
    expect(await env.driverLog.calls()).toEqual([]);
  });

  it("then device add writes a new record with a new registry ID and reenrolled false, and the old record stays deleted", async () => {
    const env = await startDaemon({ ios: { physicalDevices: [IPHONE] } });
    const first = await add(env, "ios", UDID);
    expect((await env.cli(["device", "remove", UDID])).code).toBe(0);

    const second = await add(env, "ios", UDID);

    expect(second.id).not.toBe(first.id);
    expect(second.reenrolled).toBe(false);
    const byId = new Map((await rows(env)).map((row) => [row.id, row.state]));
    expect(byId.get(first.id)).toBe("deleted");
    expect(byId.get(second.id)).toBe("ready");
  });
});
