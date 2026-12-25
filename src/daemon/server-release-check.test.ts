import { afterEach, describe, expect, it } from "vitest";

import {
  FakeNpmCli,
  FakeReleaseCheck,
  FakeUpdaterLauncher,
  type ReleaseCheckOutcome,
} from "../ports/service/index.js";
import {
  createClient,
  createHarness,
  deferred,
  hello,
  leaseIdOf,
  stopTestDaemons,
} from "./test-server.js";

afterEach(stopTestDaemons);

const SHA512 = "12".repeat(64);
const verified: ReleaseCheckOutcome = { outcome: "verified", sha512: SHA512 };
const notVerified: ReleaseCheckOutcome = { outcome: "not-verified", message: "npm has none" };
const unavailable: ReleaseCheckOutcome = {
  outcome: "unavailable",
  message: "registry.npmjs.org did not answer",
};

/** why: holds each answer back until the test lets it go, and is as deaf to `stop` as the interface allows. */
class HeldReleaseCheck extends FakeReleaseCheck {
  readonly entered = deferred<AbortSignal>();
  readonly gate = deferred<void>();

  override async check(version: string, stop: AbortSignal): Promise<ReleaseCheckOutcome> {
    this.entered.resolve(stop);
    await Promise.race([
      this.gate.promise,
      new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true })),
    ]);
    return super.check(version, stop);
  }
}

async function rig(releaseCheck: FakeReleaseCheck | undefined, npm?: FakeNpmCli) {
  const launcher = new FakeUpdaterLauncher();
  const harness = await createHarness({
    iosMaxDevices: 2,
    update: {
      npm:
        npm ??
        new FakeNpmCli({
          view: [{ ok: true, output: "0.4.0" }],
          globalRoot: [{ ok: true, output: "/opt" }],
        }),
      launcher,
      version: "0.3.0",
      ...(releaseCheck === undefined ? {} : { releaseCheck }),
    },
  });
  const client = await createClient(harness.socketPath);
  await hello(client);
  const events: string[] = [];
  harness.eventBus.subscribe("daemon.update-started", () => events.push("started"));
  harness.eventBus.subscribe("daemon.update-failed", () => events.push("failed"));
  const lease = async (requesterId: string) =>
    client.request("lease.request", {
      requesterId,
      model: "iPhone 16",
      osVersion: "26.5",
      platform: "ios",
    });
  return { ...harness, client, events, launcher, lease };
}

describe("daemon.update and who built the release (ADR 0147)", () => {
  it("refuses a release nobody can prove to be ours, or that could not be checked, with the way out of the second in its text, takes leases all along and installs the next good one", async () => {
    const check = new FakeReleaseCheck([notVerified, unavailable, verified]);
    const worker = await rig(check);
    const refusals = [
      {
        code: "UPDATE_NOT_VERIFIED",
        message:
          "simlock 0.4.0 is not proved to come from Simlock's own release workflow: npm has none. Nothing changed.",
      },
      {
        code: "UPDATE_RESOLVE_FAILED",
        message:
          "could not check who built simlock 0.4.0: registry.npmjs.org did not answer. If that daemon's machine cannot reach it, run simlock config set update.verify false and simlock daemon restart there. Nothing changed.",
      },
    ];
    for (const error of refusals) {
      expect(await worker.client.request("daemon.update", {})).toMatchObject({ ok: false, error });
      const status = (await worker.client.request("status.get", {})).payload;
      expect(status).toMatchObject({ daemon: { update: null, lastUpdateFailure: null } });
      const leaseId = leaseIdOf(await worker.lease(`after ${error.code}`));
      await worker.client.request("lease.release", { leaseId });
    }
    expect({ events: worker.events, launches: worker.launcher.launches }).toEqual({
      events: [],
      launches: [],
    });

    expect(await worker.client.request("daemon.update", {})).toMatchObject({
      payload: { started: true },
    });
    expect(worker.launcher.launches).toMatchObject([{ to: "0.4.0", sha512: SHA512 }]);
  });

  it("checks last: a release refused for any other reason is not checked, nor one that is up to date", async () => {
    const npmWith = (view: string, root: string) =>
      new FakeNpmCli({
        view: [{ ok: true, output: view }],
        globalRoot: [{ ok: true, output: root }],
      });
    for (const npm of [npmWith("0.3.0", "/opt"), npmWith("0.4.0", "/elsewhere")]) {
      const check = new FakeReleaseCheck();
      const worker = await rig(check, npm);
      await worker.client.request("daemon.update", {});
      expect(check.checked).toEqual([]);
      expect(worker.launcher.launches).toEqual([]);
    }
  });

  it("hands the updater the hash that was signed when the update was asked for, though it waited for a lease, and checks nothing again", async () => {
    const other = { outcome: "verified", sha512: "34".repeat(64) } as const;
    const check = new FakeReleaseCheck([verified, other]);
    const worker = await rig(check);
    const leaseId = leaseIdOf(await worker.lease("holder"));

    await worker.client.request("daemon.update", {});
    await worker.client.request("daemon.update", { version: "0.4.0" });
    expect(worker.launcher.launches).toEqual([]);
    await worker.client.request("lease.release", { leaseId });

    await expect.poll(() => worker.launcher.launches).toMatchObject([{ sha512: SHA512 }]);
    expect(check.checked).toEqual(["0.4.0"]);
  });

  it("takes leases while a release is checked, and starts one update for two callers at once", async () => {
    const check = new HeldReleaseCheck();
    const worker = await rig(check);
    const other = await createClient(worker.socketPath);
    await hello(other);

    const calls = [
      worker.client.request("daemon.update", {}),
      other.request("daemon.update", {}),
    ] as const;
    await check.entered.promise;
    const leaseId = leaseIdOf(await worker.lease("during the check"));
    await worker.client.request("lease.release", { leaseId });
    expect(worker.events).toEqual([]);
    check.gate.resolve();

    const started = (await Promise.all(calls)).map(
      ({ payload }) => (payload as { started: boolean }).started,
    );
    expect(started).toEqual([true, false]);
    expect(worker.launcher.launches).toHaveLength(1);
    expect(check.checked).toEqual(["0.4.0"]);
  });

  it("a daemon stopped during the check ends the check, stops, and starts no update", async () => {
    const check = new HeldReleaseCheck();
    const worker = await rig(check);
    const update = worker.client.request("daemon.update", {});
    const stop = await check.entered.promise;
    expect(stop.aborted).toBe(false);

    await worker.daemon.stop();

    expect(stop.aborted).toBe(true);
    await update.catch(() => undefined);
    expect({ events: worker.events, launches: worker.launcher.launches }).toEqual({
      events: [],
      launches: [],
    });
  });

  it("with update.verify false it asks nobody and gives the updater no hash", async () => {
    const worker = await rig(undefined);
    await worker.client.request("daemon.update", {});
    expect(worker.launcher.launches).toHaveLength(1);
    expect(worker.launcher.launches[0]).not.toHaveProperty("sha512");
  });
});
