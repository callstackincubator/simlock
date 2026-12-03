import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { heartbeat, release } from "./test-edge.js";
import {
  adminSession,
  command,
  granted,
  hex,
  leaseTenant,
  principals,
  rpc,
  scope,
  secrets,
  setUp,
  type Rig,
} from "./test-support.js";

async function sessionFolder(rig: Rig, path: string): Promise<void> {
  await rig.filesystem.mkdirp(path);
  await rig.filesystem.writeFileAtomic(join(path, "events.ndjson"), '{"version":1}\n');
}

describe("agent-device session folders on a worker", () => {
  it("a lease end, by release or by simlock, removes the session folders of that lease under its tenant, including one a --session name made, and keeps another live lease's folder", async () => {
    const rig = await setUp();
    const sessions = join(dirname(rig.stateDbPath), "agent-device", "sessions");
    await granted(rig, 1);
    await granted(rig, 2, {}, { token: secrets.two });
    await command(rig, "snapshot", 1, {}, { session: "my-session" });
    await command(rig, "snapshot", 1, {}, { session: "qa/ios" });
    await command(rig, "snapshot", 1, {}, { session: "x/../../../victim" });
    const tenantOne = leaseTenant(principals.one, 1);
    const own = [
      join(sessions, hex(1)),
      join(sessions, `${tenantOne}_${hex(1)}`),
      join(sessions, `${tenantOne}_my-session`),
      join(sessions, `${tenantOne}_qa_ios`),
      join(sessions, `${tenantOne}_x_.._.._.._victim`),
    ];
    const other = join(sessions, `${leaseTenant(principals.two, 2)}_${hex(2)}`);
    // why: the in-memory filesystem keeps `..` as a name, so this folder is the exact path a lease end would remove if the wire-supplied name `x/../../../victim` reached it with its separators; `join` would fold it away.
    const victim = `${sessions}/${tenantOne}_x/../../../victim`;
    await sessionFolder(rig, join(sessions, `${tenantOne}_x`));
    for (const path of [...own, other]) await sessionFolder(rig, path);
    await rig.filesystem.mkdirp(victim);

    await release(rig, 1);
    await expect
      .poll(() => rig.filesystem.exists(join(sessions, hex(1))), { timeout: 5_000 })
      .toBe(false);

    const left = await Promise.all(
      [...own, other, victim].map(async (path) => ({
        exists: await rig.filesystem.exists(path),
        path,
      })),
    );
    expect(left).toEqual([
      ...own.map((path) => ({ exists: false, path })),
      { exists: true, path: other },
      { exists: true, path: victim },
    ]);

    const ended = join(sessions, `${leaseTenant(principals.two, 2)}_e2e-ios-0`);
    await command(rig, "snapshot", 2, { token: secrets.two }, { session: "e2e-ios-0" });
    await sessionFolder(rig, ended);
    await rig.daemon.dispatch("lease.release-all", {}, adminSession);
    await expect.poll(() => rig.filesystem.exists(ended), { timeout: 5_000 }).toBe(false);
    expect(await rig.filesystem.exists(other)).toBe(false);
  });

  it("every lease call reaches agent-device with a session under its own tenant, and a lease end removes the folder of each call made on that lease", async () => {
    const rig = await setUp();
    const sessions = join(dirname(rig.stateDbPath), "agent-device", "sessions");
    // why: agent-device 0.21.41 logs a command under `<tenant>:<session>` and a lease call under the session it was sent, `default` when none, each unsafe character written as `_`.
    const made: { readonly call: string; readonly folder: string; readonly tenant: string }[] = [];
    let seen = 0;
    const writeFolders = async (): Promise<void> => {
      const fresh = rig.fake.requests.slice(seen);
      seen = rig.fake.requests.length;
      for (const { params, rpcMethod, tenant = "" } of fresh) {
        if (rpcMethod === undefined) continue;
        const session = String(params?.["session"] ?? "default");
        const address = rpcMethod.startsWith("agent_device.lease.")
          ? session
          : `${tenant}:${session}`;
        const folder = address.replace(/[^A-Za-z0-9._-]/g, "_");
        made.push({ call: rpcMethod.replace("agent_device.", ""), folder, tenant });
        await sessionFolder(rig, join(sessions, folder));
      }
    };
    rig.fake.onRelease = writeFolders;
    const [one, two] = [leaseTenant(principals.one, 1), leaseTenant(principals.two, 2)];
    const asTwo = { token: secrets.two };
    const foldersOf = async (tenant: string) =>
      (await rig.filesystem.readdir(sessions)).filter((name) => name.startsWith(`${tenant}_`));

    await granted(rig, 1, { session: "s1" });
    await command(rig, "snapshot", 1, {}, { session: "s1" });
    await heartbeat(rig, 1, { session: "s1" });
    await granted(rig, 2, { session: `${one}:s1` }, asTwo);
    await command(rig, "snapshot", 2, asTwo, { session: "s1" });
    await heartbeat(rig, 2, {}, asTwo);
    await rpc(
      rig,
      "agent_device.lease.heartbeat",
      { ...scope, leaseId: "not-a-lease", session: `${one}_s1` },
      asTwo,
    );
    await writeFolders();
    await rpc(rig, "agent_device.lease.release", { ...scope, leaseId: hex(1), session: "s1" });
    const keptForTwo = await foldersOf(two);
    await rig.daemon.dispatch("lease.release-all", {}, adminSession);

    const under = ({ folder, tenant }: (typeof made)[number]): string =>
      folder.startsWith(`${tenant}_`) ? "its own tenant" : folder;
    expect(made.map((entry) => [entry.call, entry.tenant, under(entry)])).toEqual([
      ["lease.allocate", one, "its own tenant"],
      ["command", one, "its own tenant"],
      ["lease.heartbeat", one, "its own tenant"],
      ["lease.allocate", two, "its own tenant"],
      ["command", two, "its own tenant"],
      ["lease.heartbeat", two, "its own tenant"],
      ["lease.heartbeat", principals.two, "its own tenant"],
      ["lease.release", one, "its own tenant"],
      ["lease.release", two, "its own tenant"],
    ]);
    expect(keptForTwo).toContain(`${two}_s1`);
    await expect.poll(() => foldersOf(one), { timeout: 5_000 }).toEqual([]);
    await expect.poll(() => foldersOf(two), { timeout: 5_000 }).toEqual([]);
  });
});
