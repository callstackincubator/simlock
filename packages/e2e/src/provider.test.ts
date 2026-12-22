import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

import type { DeviceReleaseContext, DeviceRequest } from "@e2e-dev/mobile";
import type { createAgentDeviceClient } from "agent-device";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeviceCommandError } from "./index.js";
import { checkOptions, type SimlockDevicesOptions } from "./options.js";
import { createProvider } from "./provider.js";

type Factory = typeof createAgentDeviceClient;
type Method = "allocate" | "heartbeat" | "release" | "install";
type Handler = (options: Record<string, unknown>, nth: number) => unknown;

interface Call {
  readonly method: Method;
  readonly config: Record<string, unknown>;
  readonly options: Record<string, unknown>;
}

const IOS_KEY = "ios:mobile:6B1E0000-AAAA-BBBB-CCCC-000000000001";
const ANDROID_KEY = "android:mobile:emulator-5554";

function grant(options: Record<string, unknown>, extra: Record<string, unknown> = {}): unknown {
  return {
    leaseId: options["leaseId"],
    tenantId: "tenant-of-lease",
    runId: options["runId"],
    backend: options["leaseBackend"],
    deviceKey: options["platform"] === "android" ? ANDROID_KEY : IOS_KEY,
    ...extra,
  };
}

function farm(script: Partial<Record<Method, Handler>> = {}) {
  const calls: Call[] = [];
  const counts: Record<Method, number> = { allocate: 0, heartbeat: 0, release: 0, install: 0 };
  const run = async (
    method: Method,
    config: Record<string, unknown>,
    options: Record<string, unknown>,
  ): Promise<unknown> => {
    calls.push({ method, config, options });
    const nth = counts[method]++;
    const handler = script[method];
    if (handler !== undefined) return handler(options, nth);
    return method === "allocate" ? grant(options) : {};
  };
  const factory = ((config: Record<string, unknown>) => ({
    leases: {
      allocate: (o: Record<string, unknown>) => run("allocate", config, o),
      heartbeat: (o: Record<string, unknown>) => run("heartbeat", config, o),
      release: (o: Record<string, unknown>) => run("release", config, o),
    },
    apps: { install: (o: Record<string, unknown>) => run("install", config, o) },
  })) as unknown as Factory;
  return {
    calls,
    load: () => Promise.resolve(factory),
    of: (method: Method) => calls.filter((call) => call.method === method),
  };
}

const GOOD = {
  url: "https://farm.example.com",
  token: "agent-token",
  platform: "ios",
  device: "iPhone 17 Pro",
} as const;

// why: a run on GitHub Actions has these set, and they would pick a run id these tests do not mean.
beforeEach(() => {
  for (const name of ["SIMLOCK_RUN", "GITHUB_ACTIONS", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function provider(
  load: () => Promise<Factory>,
  patch: Record<string, unknown> = {},
): ReturnType<typeof createProvider> {
  return createProvider(checkOptions({ ...GOOD, ...patch } as SimlockDevicesOptions), load);
}

function request(patch: Partial<DeviceRequest> = {}): { request: DeviceRequest; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    request: {
      platform: "ios",
      runId: "0123456789abcdef-run",
      targetName: "ios",
      slot: 0,
      slots: 1,
      agentDeviceVersion: "0.21.37",
      projectRoot: "/project",
      env: {},
      signal: new AbortController().signal,
      log: (line) => lines.push(line),
      ...patch,
    },
  };
}

// why: createProvider is the seam the spec names (I7): `simlockDevices` only adds the real agent-device loader, and a fake client here cannot be passed through index.ts.
describe("createProvider acquire", () => {
  it("asks the farm for one lease and returns a lease the worker can drive, or refuses what it cannot lease", async () => {
    const ios = farm();
    const first = request();
    const lease = await provider(ios.load).acquire(first.request);
    const [allocate] = ios.of("allocate");
    expect(allocate?.config).toMatchObject({
      daemonBaseUrl: "https://farm.example.com/v1/agent-device",
      daemonAuthToken: "agent-token",
      session: "e2e-0123456789ab-0",
    });
    expect(allocate?.options).toMatchObject({
      leaseId: expect.stringMatching(/^[0-9a-f]{32}$/u),
      tenant: "simlock-e2e",
      runId: "0123456789abcdef-run",
      leaseBackend: "ios-instance",
      leaseProvider: "proxy",
      platform: "ios",
      target: "mobile",
      device: "iPhone 17 Pro",
      ttlMs: 180_000,
      retainOnClose: true,
    });
    for (const unset of ["osVersion", "imageTag", "deviceMode", "deviceBaseline"]) {
      expect(allocate?.options).not.toHaveProperty(unset);
    }
    const id = allocate?.options["leaseId"];
    expect(lease).toEqual({
      id,
      daemon: { baseUrl: "https://farm.example.com/v1/agent-device", authToken: "agent-token" },
      client: {
        tenant: "tenant-of-lease",
        runId: "0123456789abcdef-run",
        leaseId: id,
        leaseBackend: "ios-instance",
        leaseProvider: "proxy",
        clientId: allocate?.options["clientId"],
        deviceKey: IOS_KEY,
      },
      deviceId: "6B1E0000-AAAA-BBBB-CCCC-000000000001",
    });
    expect(first.lines).toEqual([
      expect.stringMatching(
        /^simlock: lease [0-9a-f]{32} granted in \d+ ms \(iPhone 17 Pro 6B1E0000-AAAA-BBBB-CCCC-000000000001\)$/u,
      ),
    ]);

    const android = farm();
    const droid = await provider(android.load, { platform: "android", device: "Pixel 6" }).acquire(
      request({ platform: "android" }).request,
    );
    expect(droid.deviceId).toBe("emulator-5554");
    expect(droid.client).toMatchObject({
      leaseBackend: "android-instance",
      deviceKey: ANDROID_KEY,
    });

    const tuned = farm();
    await provider(tuned.load, {
      osVersion: "26.0",
      imageTag: "google_apis",
      deviceMode: "full",
      deviceBaseline: "warm",
      ttlMs: 60_000,
    }).acquire(request().request);
    expect(tuned.of("allocate")[0]?.options).toMatchObject({
      osVersion: "26.0",
      imageTag: "google_apis",
      deviceMode: "full",
      deviceBaseline: "warm",
      ttlMs: 60_000,
    });

    const wrong = farm();
    await expect(
      provider(wrong.load).acquire(request({ platform: "android" }).request),
    ).rejects.toThrow("simlockDevices leases ios devices; the target asked for android");
    expect(wrong.calls).toEqual([]);

    const named = farm({ allocate: (options) => grant(options, { clientId: "farm-client" }) });
    const farmed = await provider(named.load).acquire(request().request);
    expect(farmed.client).toMatchObject({ clientId: "farm-client" });

    for (const deviceKey of [undefined, "ios:mobile:"]) {
      const nameless = farm({
        allocate: (options) => ({ ...(grant(options) as object), deviceKey }),
      });
      await expect(provider(nameless.load).acquire(request().request)).rejects.toThrow(
        /^simlock: lease [0-9a-f]{32} names no device$/u,
      );
      const [asked] = nameless.of("allocate");
      expect(nameless.of("release").map((call) => call.options["leaseId"])).toEqual([
        asked?.options["leaseId"],
      ]);
    }

    await expect(
      provider(() => Promise.reject(new Error("Cannot find package 'agent-device'"))).acquire(
        request().request,
      ),
    ).rejects.toThrow("simlock: the agent-device package is not installed; add it to your project");
  });
});

function failing(details: Record<string, unknown>): Error {
  return Object.assign(new Error("the farm said no"), { details });
}

const hang: Handler = (options) =>
  new Promise((_, reject) => {
    const signal = options["signal"] as AbortSignal;
    signal.addEventListener("abort", () => reject(signal.reason));
  });

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

function outcome(promise: Promise<unknown>): Promise<Outcome> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error }),
  );
}

const WAITING = "simlock: no free ios device on the farm; waiting for one";

// why: createProvider is the seam the spec names (I7); see the first describe.
describe("createProvider acquire on a full farm", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits and asks again under a new lease id when the farm is full or cut the request, and throws at once on a refusal, an abort or the end of queueMs", async () => {
    for (const details of [
      { reason: "NO_DEVICE_IN_TIME", retriable: true },
      { reason: "SIMLOCK_UNAVAILABLE", retriable: true },
      { reason: "WORKER_UNREACHABLE", retriable: true },
      { reason: "daemon_response_invalid" },
      { reason: "daemon_response_read_failure" },
      { reason: "daemon_transport_failure" },
      { reason: "daemon_transport_timeout" },
    ]) {
      const waiting = farm({
        allocate: (options, nth) => {
          if (nth === 0) throw failing(details);
          return grant(options);
        },
      });
      const first = request();
      const pending = outcome(provider(waiting.load).acquire(first.request));
      await vi.advanceTimersByTimeAsync(15_000);
      const [one, two] = waiting.of("allocate");
      expect(await pending).toEqual({
        ok: true,
        value: expect.objectContaining({ id: two?.options["leaseId"] }),
      });
      expect(two?.options["leaseId"]).not.toBe(one?.options["leaseId"]);
      expect(waiting.of("release").map((call) => call.options["leaseId"])).toEqual([
        one?.options["leaseId"],
      ]);
      expect(first.lines.filter((line) => line === WAITING)).toHaveLength(1);
    }

    for (const details of [
      { reason: "REFUSED_BY_SIMLOCK", retriable: false },
      { reason: "UNAUTHORIZED" },
    ]) {
      const error = failing(details);
      const refused = farm({
        allocate: () => {
          throw error;
        },
      });
      expect(await outcome(provider(refused.load).acquire(request().request))).toEqual({
        ok: false,
        error,
      });
      expect(refused.of("allocate")).toHaveLength(1);
      expect(refused.of("release")).toEqual([]);
    }

    const retriable = { reason: "NO_DEVICE_IN_TIME", retriable: true };
    const interrupted = new Error("interrupted");
    const pausing = new AbortController();
    const full = farm({
      allocate: () => {
        throw failing(retriable);
      },
    });
    const inPause = outcome(
      provider(full.load).acquire(request({ signal: pausing.signal }).request),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    pausing.abort(interrupted);
    expect(await inPause).toEqual({ ok: false, error: interrupted });
    expect(full.of("allocate")).toHaveLength(1);

    const asking = new AbortController();
    const stuck = farm({ allocate: hang });
    const inAsk = outcome(provider(stuck.load).acquire(request({ signal: asking.signal }).request));
    await vi.advanceTimersByTimeAsync(0);
    asking.abort(interrupted);
    expect(await inAsk).toEqual({ ok: false, error: interrupted });
    expect(stuck.of("release").map((call) => call.options["leaseId"])).toEqual([
      stuck.of("allocate")[0]?.options["leaseId"],
    ]);

    const over = farm({ allocate: hang });
    const timedOut = outcome(provider(over.load, { queueMs: 60_000 }).acquire(request().request));
    let ended = false;
    void timedOut.then(() => {
      ended = true;
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(ended, "still asking one millisecond before queueMs").toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended, "given up at queueMs").toBe(true);
    expect(await timedOut).toEqual({
      ok: false,
      error: expect.objectContaining({
        message: "simlock: no free ios device on the farm within 1 min",
      }),
    });
    expect(over.of("release").map((call) => call.options["leaseId"])).toEqual([
      over.of("allocate")[0]?.options["leaseId"],
    ]);

    // why: queueMs bounds the whole acquire; the device swap after a failed install does not start a second one.
    vi.spyOn(Math, "random").mockReturnValue(0);
    const swapping = farm({
      allocate: (options, nth) => {
        if (nth === 0) throw failing(retriable);
        if (nth === 1) return grant(options);
        return hang(options, nth);
      },
      install: () => {
        throw failing({ reason: "SIMLOCK_FAILED" });
      },
    });
    const late = outcome(
      provider(swapping.load, { queueMs: 60_000 }).acquire(
        request({ appPath: "/p/Example.app" }).request,
      ),
    );
    let lateEnded = false;
    void late.then(() => {
      lateEnded = true;
    });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(lateEnded, "still asking one millisecond before queueMs").toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(lateEnded, "given up at queueMs, swap included").toBe(true);
    expect(await late).toEqual({
      ok: false,
      error: expect.objectContaining({
        message: "simlock: no free ios device on the farm within 1 min",
      }),
    });
    vi.restoreAllMocks();

    const instant = farm({
      allocate: (options, nth) => {
        if (nth < 2) throw failing(retriable);
        return grant(options);
      },
    });
    const twice = request();
    const done = outcome(provider(instant.load).acquire(twice.request));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(instant.of("allocate")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(instant.of("allocate")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await done).ok).toBe(true);
    expect(twice.lines.filter((line) => line === WAITING)).toHaveLength(1);
  });
});

const UDID = "6B1E0000-AAAA-BBBB-CCCC-000000000001";

// why: createProvider is the seam the spec names (I7); see the first describe.
describe("createProvider acquire installs", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("installs the app and each extra app on the leased device, reports installedApp only for a named app, and runs at most installConcurrency installs at once, and starts no queued install once the run aborts", async () => {
    const withApp = farm();
    const named = request({ appPath: "/p/Example.app", app: "com.example.app" });
    const lease = await provider(withApp.load, { extraApps: ["/x/a.app", "/x/b.app"] }).acquire(
      named.request,
    );
    const installs = withApp.of("install");
    const signal = named.request.signal;
    expect(installs.map((call) => call.options)).toStrictEqual([
      { platform: "ios", udid: UDID, appPath: "/p/Example.app", app: "com.example.app", signal },
      { platform: "ios", udid: UDID, appPath: "/x/a.app", signal },
      { platform: "ios", udid: UDID, appPath: "/x/b.app", signal },
    ]);
    expect(installs[0]?.config).toMatchObject({
      daemonBaseUrl: "https://farm.example.com/v1/agent-device",
      daemonAuthToken: "agent-token",
      session: "e2e-0123456789ab-0",
      tenant: "tenant-of-lease",
      runId: "0123456789abcdef-run",
      leaseId: lease.id,
      leaseBackend: "ios-instance",
      leaseProvider: "proxy",
      deviceKey: IOS_KEY,
    });
    expect(lease.installedApp).toBe("com.example.app");
    expect(named.lines.slice(1)).toEqual([
      expect.stringMatching(/^simlock: installed com\.example\.app in \d+ ms$/u),
      expect.stringMatching(/^simlock: installed \/x\/a\.app in \d+ ms$/u),
      expect.stringMatching(/^simlock: installed \/x\/b\.app in \d+ ms$/u),
    ]);

    const unnamed = farm();
    const plain = request({ appPath: "/p/Example.app" });
    const bare = await provider(unnamed.load).acquire(plain.request);
    expect(unnamed.of("install").map((call) => call.options)).toStrictEqual([
      { platform: "ios", udid: UDID, appPath: "/p/Example.app", signal: plain.request.signal },
    ]);
    expect(bare).not.toHaveProperty("installedApp");

    const extrasOnly = farm();
    const extras = request({ platform: "android", app: "com.example.app" });
    const droid = await provider(extrasOnly.load, {
      platform: "android",
      extraApps: ["/x/a.apk"],
    }).acquire(extras.request);
    expect(extrasOnly.of("install").map((call) => call.options)).toEqual([
      {
        platform: "android",
        serial: "emulator-5554",
        appPath: "/x/a.apk",
        signal: extras.request.signal,
      },
    ]);
    expect(droid).not.toHaveProperty("installedApp");

    let running = 0;
    let most = 0;
    const slow = farm({
      install: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        running -= 1;
      },
    });
    const limited = provider(slow.load, { installConcurrency: 3 });
    const slots = [0, 1, 2, 3, 4].map((slot) =>
      limited.acquire(request({ slot, slots: 5, appPath: "/p/Example.app" }).request),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await Promise.all(slots)).toHaveLength(5);
    expect(slow.of("install")).toHaveLength(5);
    expect(most).toBe(3);

    const stopping = new AbortController();
    const stopped = new Error("run stopped");
    const blocked = farm({
      install: (options) =>
        new Promise((_, reject) => {
          const signal = options["signal"] as AbortSignal;
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    });
    const serial = provider(blocked.load, { installConcurrency: 1 });
    const queued = [0, 1, 2].map((slot) =>
      outcome(
        serial.acquire(
          request({ slot, slots: 3, appPath: "/p/Example.app", signal: stopping.signal }).request,
        ),
      ),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    stopping.abort(stopped);
    await vi.advanceTimersByTimeAsync(300_000);
    let ended = 0;
    for (const one of queued) {
      void one.then(() => {
        ended += 1;
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(ended, "every acquire, queued or not, ends at the abort").toBe(3);
    expect(await Promise.all(queued)).toEqual(Array(3).fill({ ok: false, error: stopped }));
    expect(blocked.of("install"), "no queued install starts after the abort").toHaveLength(1);
    expect(blocked.of("install")[0]?.options["signal"]).toBe(stopping.signal);
    expect(
      blocked
        .of("release")
        .map((call) => call.options["leaseId"])
        .sort(),
    ).toEqual(
      blocked
        .of("allocate")
        .map((call) => call.options["leaseId"])
        .sort(),
    );
  });

  it("sends an install again to the same device when simlock gave no answer or said retriable, at most three tries", async () => {
    const cuts = [
      failing({ reason: "daemon_transport_failure" }),
      failing({ retriable: true, reason: "SIMLOCK_UNAVAILABLE" }),
      new Error("the upload came back as something that is not JSON"),
    ];
    for (const cut of cuts) {
      const once = farm({
        install: (_options, nth) => {
          if (nth === 0) throw cut;
          return {};
        },
      });
      const pending = outcome(
        provider(once.load).acquire(request({ appPath: "/p/Example.app" }).request),
      );
      await vi.advanceTimersByTimeAsync(15_000);
      expect(once.of("install"), "sent again after one backoff").toHaveLength(2);
      expect(await pending).toEqual({
        ok: true,
        value: expect.objectContaining({ deviceId: UDID }),
      });
      expect(once.of("allocate")).toHaveLength(1);
      expect(once.of("install").map((call) => call.options["udid"])).toEqual([UDID, UDID]);
    }
  });

  it("releases a device whose install failed and leases one other, once, and does not swap for a cut install", async () => {
    const SECOND_KEY = "ios:mobile:6B1E0000-AAAA-BBBB-CCCC-000000000002";
    const refused = failing({ reason: "SIMLOCK_FAILED" });
    const swap = farm({
      allocate: (options, nth) => grant(options, nth === 0 ? {} : { deviceKey: SECOND_KEY }),
      install: (_options, nth) => {
        if (nth === 0) throw refused;
        return {};
      },
    });
    const swapped = request({ appPath: "/p/Example.app" });
    const lease = await provider(swap.load).acquire(swapped.request);
    const [one, two] = swap.of("allocate");
    expect(lease.id).toBe(two?.options["leaseId"]);
    expect(lease.deviceId).toBe("6B1E0000-AAAA-BBBB-CCCC-000000000002");
    expect(swap.of("release").map((call) => call.options["leaseId"])).toEqual([
      one?.options["leaseId"],
    ]);
    expect(two?.config["session"]).toBe("e2e-0123456789ab-0-r1");
    expect(swap.of("install").map((call) => call.options["udid"])).toEqual([
      UDID,
      "6B1E0000-AAAA-BBBB-CCCC-000000000002",
    ]);
    expect(swapped.lines).toContain(
      `simlock: install on ${UDID} failed (the farm said no); leasing another device`,
    );
    await vi.advanceTimersByTimeAsync(120_000);
    expect(
      swap.of("heartbeat").map((call) => call.options["leaseId"]),
      "the device given back is no longer renewed",
    ).toEqual([two?.options["leaseId"], two?.options["leaseId"]]);

    const never = farm({
      install: () => {
        throw refused;
      },
    });
    expect(
      await outcome(provider(never.load).acquire(request({ appPath: "/p/Example.app" }).request)),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        message: "simlock: could not set up a device after 2 tries: the farm said no",
      }),
    });
    expect(never.of("allocate")).toHaveLength(2);
    expect(never.of("release").map((call) => call.options["leaseId"])).toEqual(
      never.of("allocate").map((call) => call.options["leaseId"]),
    );

    for (const cut of [
      failing({ reason: "daemon_transport_failure" }),
      failing({ reason: "NO_DEVICE_IN_TIME", retriable: true }),
      failing({ reason: "daemon_response_invalid" }),
    ]) {
      const cutting = farm({
        install: () => {
          throw cut;
        },
      });
      const pending = outcome(
        provider(cutting.load).acquire(request({ appPath: "/p/Example.app" }).request),
      );
      await vi.advanceTimersByTimeAsync(45_000);
      expect(cutting.of("install"), "three tries after backoffs of 15 s and 30 s").toHaveLength(3);
      expect(await pending).toEqual({ ok: false, error: cut });
      expect(cutting.of("allocate")).toHaveLength(1);
      expect(cutting.of("release").map((call) => call.options["leaseId"])).toEqual([
        cutting.of("allocate")[0]?.options["leaseId"],
      ]);
    }
  });
});

function ending(lines: string[] = []): DeviceReleaseContext {
  return {
    runId: "0123456789abcdef-run",
    targetName: "ios",
    env: {},
    signal: new AbortController().signal,
    log: (line) => lines.push(line),
  };
}

// why: createProvider is the seam the spec names (I7); see the first describe.
describe("createProvider renewals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews a held lease every third of ttlMs, logs a failed renewal and keeps going, stops when the farm ended the lease, and stops after release", async () => {
    for (const [ttlMs, every] of [
      [180_000, 60_000],
      [30_000, 10_000],
    ] as const) {
      const steady = farm();
      const held = provider(steady.load, { ttlMs });
      const lease = await held.acquire(request().request);
      await vi.advanceTimersByTimeAsync(every - 1);
      expect(steady.of("heartbeat")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(steady.of("heartbeat").map((call) => call.options)).toEqual([
        expect.objectContaining({
          tenant: "tenant-of-lease",
          runId: "0123456789abcdef-run",
          leaseId: lease.id,
          leaseBackend: "ios-instance",
          leaseProvider: "proxy",
          ttlMs,
        }),
      ]);
      await vi.advanceTimersByTimeAsync(every);
      expect(steady.of("heartbeat")).toHaveLength(2);
      await held.release(lease, ending());
      await vi.advanceTimersByTimeAsync(every * 3);
      expect(steady.of("heartbeat")).toHaveLength(2);
    }

    const blip = farm({
      heartbeat: (_options, nth) => {
        if (nth === 0) throw new Error("connection reset");
        return {};
      },
    });
    const flaky = request();
    const lease = await provider(blip.load).acquire(flaky.request);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(flaky.lines).toContain(`simlock: renewing lease ${lease.id} failed: connection reset`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(blip.of("heartbeat")).toHaveLength(2);

    const gone = farm({
      heartbeat: () => {
        throw failing({ reason: "LEASE_ENDED_BY_HOST", retriable: false });
      },
    });
    const ended = request();
    const goneLease = await provider(gone.load).acquire(ended.request);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(gone.of("heartbeat")).toHaveLength(1);
    expect(ended.lines.filter((line) => line.includes("renewing"))).toEqual([]);
    expect(ended.lines.at(-1)).toBe(
      `simlock: lease ${goneLease.id} was ended by the farm; failures on its device are infrastructure, not tests`,
    );
  });
});

// why: createProvider is the seam the spec names (I7); see the first describe.
describe("createProvider run id", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("allocate, heartbeat and release all send the `runId` option when there is one, and the runner's run id when there is none", async () => {
    for (const [patch, sent] of [
      [{ runId: "nightly-7" }, "nightly-7"],
      [{}, "0123456789abcdef-run"],
    ] as const) {
      const steady = farm();
      const held = provider(steady.load, patch);
      const lease = await held.acquire(request().request);
      await vi.advanceTimersByTimeAsync(60_000);
      await held.release(lease, ending());

      const calls = [...steady.of("allocate"), ...steady.of("heartbeat"), ...steady.of("release")];
      expect(calls.map((call) => call.method)).toEqual(["allocate", "heartbeat", "release"]);
      expect(calls.map((call) => call.options["runId"])).toEqual([sent, sent, sent]);
    }
  });
});

// why: createProvider is the seam the spec names (I7); see the first describe.
describe("createProvider release", () => {
  it("releases a held lease at the farm, logs and resolves when that fails, and does nothing for a lease it does not hold", async () => {
    const held = farm();
    const first = provider(held.load);
    const lease = await first.acquire(request().request);
    const lines: string[] = [];
    await first.release(lease, ending(lines));
    expect(held.of("release").map((call) => call.options)).toEqual([
      expect.objectContaining({
        tenant: "tenant-of-lease",
        runId: "0123456789abcdef-run",
        leaseId: lease.id,
        leaseBackend: "ios-instance",
        leaseProvider: "proxy",
      }),
    ]);
    expect(lines).toEqual([]);

    const broken = farm({
      release: () => {
        throw new Error("farm unreachable");
      },
    });
    const second = provider(broken.load);
    const stuck = await second.acquire(request().request);
    const failed: string[] = [];
    await expect(second.release(stuck, ending(failed))).resolves.toBeUndefined();
    expect(failed).toEqual([
      `simlock: releasing lease ${stuck.id} failed: farm unreachable; it runs out by itself`,
    ]);

    const stopped = farm({
      release: () => {
        throw new Error("farm unreachable.");
      },
    });
    const third = provider(stopped.load);
    const stranded = await third.acquire(request().request);
    const doubled: string[] = [];
    await third.release(stranded, ending(doubled));
    expect(doubled).toEqual([
      `simlock: releasing lease ${stranded.id} failed: farm unreachable; it runs out by itself`,
    ]);

    const idle = farm();
    await expect(
      provider(idle.load).release({ id: "0".repeat(32) }, ending()),
    ).resolves.toBeUndefined();
    expect(idle.calls).toEqual([]);
  });
});

interface ExecCall {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

function output(stream: "stdout" | "stderr", chunk: string): string {
  return `event: output\ndata: ${JSON.stringify({ chunk, stream })}\n\n`;
}

function exited(exitCode: number): string {
  return `event: exit\ndata: ${JSON.stringify({ exitCode })}\n\n`;
}

// why: each part is flushed and the loop waits 5 ms before the next, so the client reads them as separate chunks; a yield to the event loop alone lets the socket merge them.
async function sse(response: ServerResponse, parts: readonly (string | Buffer)[]): Promise<void> {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(": open\n\n");
  for (const part of parts) {
    await new Promise<void>((resolve) => response.write(part, () => setTimeout(resolve, 5)));
  }
  response.end();
}

// why: the farm's exec route is the only HTTP the package speaks itself, so a real local server answers it.
async function execFarm(answer: (call: ExecCall, response: ServerResponse) => void): Promise<{
  url: string;
  calls: ExecCall[];
}> {
  const calls: ExecCall[] = [];
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const call = {
        method: incoming.method,
        path: incoming.url,
        authorization: incoming.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
      };
      calls.push(call);
      answer(call, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, calls };
}

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

const credentialChain = (error: unknown): string[] =>
  error instanceof Error ? [error.message, ...credentialChain(error.cause)] : [];

const spelled = (scheme: string, user: string, password: string, host: string): string =>
  `${scheme}${user}${password === "" ? "" : `:${password}`}@${host}/farm/`;

// why: one spelling of a url with credentials must reach the farm with the bearer token, and must leave its username and password out of the error, its causes and the log when the farm is unreachable.
async function checkSpelling(
  [scheme, user, password]: [string, string, string],
  closedUrl: string,
): Promise<void> {
  const reached = await execFarm((_call, response) => void sse(response, [exited(0)]));
  const host = reached.url.slice("http://".length);
  const lease = await provider(farm().load, {
    url: spelled(scheme, user, password, host),
    setup: async (device: { exec: (args: string[]) => Promise<unknown> }) => {
      await device.exec(["spawn", "x"]);
    },
  }).acquire(request().request);
  expect(
    reached.calls.map((call) => [call.path, call.authorization]),
    scheme + user,
  ).toEqual([[`/farm/v1/leases/${lease.id}/exec`, "Bearer agent-token"]]);

  let withCredentials: unknown;
  const asked = request();
  // why: the log carries the lease id; a fixed hex id cannot spell the "!x9z" secret checked below.
  const everyHexDigit = farm({
    allocate: (options) => grant(options, { leaseId: "0123456789abcdef0123456789abcdef" }),
  });
  await provider(everyHexDigit.load, {
    url: spelled(scheme, user, password, closedUrl.slice("http://".length)),
    setup: async (device: { exec: (args: string[]) => Promise<unknown> }) => {
      try {
        await device.exec(["spawn", "x"]);
      } catch (error) {
        withCredentials = error;
      }
    },
  }).acquire(asked.request);
  expect(withCredentials).toBeInstanceOf(DeviceCommandError);
  const chain = [...credentialChain(withCredentials), ...asked.lines].join("\n");
  expect(
    (((withCredentials as Error).cause as Error).cause as NodeJS.ErrnoException | undefined)?.code,
  ).toBe("ECONNREFUSED");
  for (const secret of [
    user,
    password,
    decodeURIComponent(password),
    encodeURIComponent(password),
    ...(user === "admin" ? ["!x9z"] : []),
  ]) {
    if (secret !== "") expect(chain, `${scheme}${user}`).not.toContain(secret);
  }
}

describe("createProvider acquire runs setup", () => {
  it("runs the command setup's exec sends on this lease's device and ends with its stdout and stderr", async () => {
    const accented = Buffer.from(output("stdout", "é\n"));
    const cut = accented.indexOf(0xc3) + 1;
    const cases: {
      title: string;
      platform: "ios" | "android";
      args: string[];
      stdin?: string;
      parts: (string | Buffer)[];
      body: unknown;
      result: { stdout: string; stderr: string };
    }[] = [
      {
        title: "iOS sends tool simctl and leaves stdin out",
        platform: "ios",
        args: ["spawn", "defaults", "read", "-g"],
        parts: [output("stdout", "en-US\n"), exited(0)],
        body: { tool: "simctl", args: ["spawn", "defaults", "read", "-g"] },
        result: { stdout: "en-US\n", stderr: "" },
      },
      {
        title: "Android sends tool adb and the stdin it was given",
        platform: "android",
        args: ["shell", "sh"],
        stdin: "settings put global window_animation_scale 0\n",
        parts: [exited(0)],
        body: {
          tool: "adb",
          args: ["shell", "sh"],
          stdin: "settings put global window_animation_scale 0\n",
        },
        result: { stdout: "", stderr: "" },
      },
      {
        title: "stdout and stderr are kept apart in order",
        platform: "ios",
        args: ["spawn", "x"],
        parts: [output("stdout", "a"), output("stderr", "b"), output("stdout", "c"), exited(0)],
        body: { tool: "simctl", args: ["spawn", "x"] },
        result: { stdout: "ac", stderr: "b" },
      },
      {
        title: "a message cut across two chunks is read whole",
        platform: "ios",
        args: ["spawn", "x"],
        parts: ['event: output\ndata: {"chunk":"he', 'llo","stream":"stdout"}\n\n', exited(0)],
        body: { tool: "simctl", args: ["spawn", "x"] },
        result: { stdout: "hello", stderr: "" },
      },
      {
        title: "a multi-byte character cut across two chunks is read whole",
        platform: "ios",
        args: ["spawn", "x"],
        parts: [
          accented.subarray(0, cut),
          Buffer.concat([accented.subarray(cut), Buffer.from(exited(0))]),
        ],
        body: { tool: "simctl", args: ["spawn", "x"] },
        result: { stdout: "é\n", stderr: "" },
      },
      {
        title: "comment lines are ignored",
        platform: "ios",
        args: ["spawn", "x"],
        parts: [": keepalive\n\n", output("stdout", "a"), ": keepalive\n\n", exited(0)],
        body: { tool: "simctl", args: ["spawn", "x"] },
        result: { stdout: "a", stderr: "" },
      },
    ];
    for (const wanted of cases) {
      const exec = await execFarm((_call, response) => void sse(response, wanted.parts));
      let seen: unknown;
      const lease = await provider(farm().load, {
        url: exec.url,
        platform: wanted.platform,
        setup: async (device: {
          exec: (args: string[], options?: { stdin: string }) => Promise<unknown>;
        }) => {
          seen = await device.exec(
            wanted.args,
            wanted.stdin === undefined ? undefined : { stdin: wanted.stdin },
          );
        },
      }).acquire(request({ platform: wanted.platform }).request);
      expect(exec.calls, wanted.title).toEqual([
        {
          method: "POST",
          path: `/v1/leases/${lease.id}/exec`,
          authorization: "Bearer agent-token",
          body: wanted.body,
        },
      ]);
      expect(seen, wanted.title).toEqual(wanted.result);
    }
  });

  it("rejects exec with a DeviceCommandError that names the tool and its first argument and keeps the farm's text out of the message and causes", async () => {
    const json =
      (status: number, body: string, type = "application/json") =>
      (_call: ExecCall, response: ServerResponse): void => {
        response.writeHead(status, { "content-type": type });
        response.end(body);
      };
    const stream =
      (...parts: string[]) =>
      (_call: ExecCall, response: ServerResponse): void =>
        void sse(response, parts);
    const errorEvent = (code: string, message: string): string =>
      `event: error\ndata: ${JSON.stringify({ error: { code, message } })}\n\n`;
    const long = "x".repeat(400);
    interface Failure {
      title: string;
      args?: string[];
      answer?: (call: ExecCall, response: ServerResponse) => void;
      message: string;
      fields: Record<string, unknown>;
      requests?: number;
    }
    const nothing = {
      exitCode: undefined,
      stdout: undefined,
      stderr: undefined,
      code: undefined,
      farmMessage: undefined,
    };
    const failures: Failure[] = [
      {
        title: "exit 1 with stderr",
        answer: stream(output("stdout", "out\n"), output("stderr", "first\nboom\n\n"), exited(1)),
        message: "simctl spawn exited 1: boom",
        fields: { ...nothing, exitCode: 1, stdout: "out\n", stderr: "first\nboom\n\n" },
      },
      {
        title: "exit 1 with stdout only",
        answer: stream(output("stdout", "one\ntwo\n"), exited(1)),
        message: "simctl spawn exited 1: two",
        fields: { ...nothing, exitCode: 1, stdout: "one\ntwo\n", stderr: "" },
      },
      {
        title: "exit 1 with no output",
        answer: stream(exited(1)),
        message: "simctl spawn exited 1",
        fields: { ...nothing, exitCode: 1, stdout: "", stderr: "" },
      },
      {
        title: "a last line over 300 characters is cut",
        answer: stream(output("stderr", long), exited(2)),
        message: `simctl spawn exited 2: ${long.slice(0, 300)}`,
        fields: { ...nothing, exitCode: 2, stdout: "", stderr: long },
      },
      {
        title: "stream error",
        answer: stream(errorEvent("EXEC_TIMEOUT", "it was killed")),
        message: "simctl spawn failed: EXEC_TIMEOUT",
        fields: { ...nothing, code: "EXEC_TIMEOUT", farmMessage: "it was killed" },
      },
      {
        title: "JSON error before the start",
        answer: json(
          404,
          JSON.stringify({ error: { code: "UNKNOWN_LEASE", message: "no lease" } }),
        ),
        message: "simctl spawn failed: UNKNOWN_LEASE",
        fields: { ...nothing, code: "UNKNOWN_LEASE", farmMessage: "no lease" },
      },
      {
        title: "non-JSON answer",
        answer: json(502, "<html>bad gateway</html>", "text/html"),
        message: "simctl spawn failed: the farm answered 502",
        fields: nothing,
      },
      {
        title: "stream ends with neither exit nor error",
        answer: stream(output("stdout", "half")),
        message: "simctl spawn failed: the connection closed before the command ended",
        fields: nothing,
      },
      {
        title: "a 200 answer that is not an event stream",
        answer: json(200, "<html>sign in</html>", "text/html"),
        message: "simctl spawn failed: the farm answered 200",
        fields: nothing,
      },
      {
        title: "stream cut in the middle of the command",
        answer: (_call, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(output("stdout", "half"), () => response.destroy());
        },
        message: "simctl spawn failed: the connection closed before the command ended",
        fields: nothing,
      },
      {
        title: "empty args send no request",
        args: [],
        message: "exec needs a command",
        fields: nothing,
        requests: 0,
      },
    ];
    for (const failure of failures) {
      const exec = await execFarm(failure.answer ?? json(500, ""));
      let caught: unknown;
      await provider(farm().load, {
        url: exec.url,
        setup: async (device: { exec: (args: string[]) => Promise<unknown> }) => {
          try {
            await device.exec(failure.args ?? ["spawn", "defaults", "write"]);
          } catch (error) {
            caught = error;
          }
        },
      }).acquire(request().request);
      expect(caught, failure.title).toBeInstanceOf(DeviceCommandError);
      const error = caught as DeviceCommandError;
      expect(error.message, failure.title).toBe(failure.message);
      expect(error, failure.title).toMatchObject(failure.fields);
      expect(Object.keys(error), failure.title).toEqual([]);
      expect(exec.calls, failure.title).toHaveLength(failure.requests ?? 1);
    }

    const refused = await execFarm(json(500, ""));
    const url = refused.url;
    // why: a kept-alive connection holds `close` back for seconds.
    for (const server of servers) server.closeAllConnections();
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
    let unreachable: unknown;
    await provider(farm().load, {
      url,
      setup: async (device: { exec: (args: string[]) => Promise<unknown> }) => {
        try {
          await device.exec(["spawn", "x"]);
        } catch (error) {
          unreachable = error;
        }
      },
    }).acquire(request().request);
    expect(unreachable).toBeInstanceOf(DeviceCommandError);
    expect((unreachable as Error).message).toBe("simctl spawn failed: could not reach the farm");
    expect(((unreachable as Error).cause as Error).message).toBe("fetch failed");

    expect(
      (((unreachable as Error).cause as Error).cause as NodeJS.ErrnoException | undefined)?.code,
    ).toBe("ECONNREFUSED");

    const spellings: [string, string, string][] = [
      ["http://", "user", "hunter2"],
      ["http://", "TOKEN", ""],
      ["http://", "user", "c2VjcmV0="],
      ["http://", "user", "p^w|rd;x"],
      ["http://", "user", "a%2Fb"],
      ["http://", "user", "p@ss:w"],
      [" http://", "user", "hunter2"],
      ["http:/", "user", "hunter2"],
      ["http:///", "user", "hunter2"],
      ["http:\\\\", "user", "hunter2"],
      ["http://", "admin", "admin!x9z"],
      ["ht\ttp://", "user", "hun\tter2"],
    ];
    for (const spelling of spellings) await checkSpelling(spelling, url);
  });

  it("keeps a later argument out of the error's message and causes and out of the log when the farm's text quotes every argument", async () => {
    const texts = [
      [
        "EXEC_TIMEOUT",
        "`simctl spawn defaults write SECRETPASS` exceeded exec.timeoutMs (600000ms) and was killed",
        "stream",
      ],
      [
        "PASSTHROUGH_REFUSED",
        "Refusing `simctl spawn defaults write SECRETPASS`: it names device X, and this lease holds Y. Leave the device out; Simlock fills it in.",
        "json",
      ],
    ] as const;
    for (const [code, text, answeredAs] of texts) {
      const exec = await execFarm((_call, response) => {
        const body = JSON.stringify({ error: { code, message: text } });
        if (answeredAs === "json") {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(body);
        } else void sse(response, [`event: error\ndata: ${body}\n\n`]);
      });
      const asked = request();
      let raised: unknown;
      const failed = await outcome(
        provider(farm().load, {
          url: exec.url,
          setup: async (device: { exec: (args: string[]) => Promise<unknown> }) => {
            try {
              await device.exec(["spawn", "defaults", "write", "SECRETPASS"]);
            } catch (error) {
              raised = error;
              throw error;
            }
          },
        }).acquire(asked.request),
      );
      expect(failed.ok, code).toBe(false);
      const chain = (error: unknown): string[] =>
        error instanceof Error ? [error.message, ...chain(error.cause)] : [];
      const seen = [
        ...chain(raised),
        ...chain((failed as { error: unknown }).error),
        ...asked.lines,
      ].join("\n");
      expect(seen, code).toContain(`simctl spawn failed: ${code}`);
      expect(seen, code).not.toContain("SECRETPASS");
      expect((raised as DeviceCommandError).farmMessage, code).toBe(text);
    }
  });

  it("rejects acquire with the abort's reason at once when the run aborts while setup runs, gives the device back and leases no other", async () => {
    // why: a real abort reason is a DOMException, which the cut exec carries as its cause.
    const reason = new DOMException("run aborted", "AbortError");
    let hungRequest!: () => void;
    const hung = new Promise<void>((resolve) => {
      hungRequest = resolve;
    });
    let closed = false;
    let cutExec: unknown;
    const silent = await execFarm((_call, response) => {
      response.on("close", () => {
        closed = true;
      });
      hungRequest();
    });
    const cases: [string, Record<string, unknown>][] = [
      ["setup never ends", { setup: () => new Promise(() => undefined) }],
      [
        "setup rejects because of the abort",
        {
          setup: (context: { signal: AbortSignal }) =>
            new Promise((_, reject) =>
              context.signal.addEventListener("abort", () => reject(new Error("stopped"))),
            ),
        },
      ],
      [
        "an exec in flight is cut",
        {
          url: silent.url,
          setup: (context: { exec: (args: string[]) => Promise<unknown> }) =>
            context.exec(["spawn", "sleep", "99"]).catch((error: unknown) => {
              cutExec = error;
              throw error;
            }),
        },
      ],
    ];
    for (const [title, patch] of cases) {
      const run = new AbortController();
      const device = farm();
      const asked = request({ signal: run.signal });
      let entered!: () => void;
      const inSetup = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const inner = patch["setup"] as (context: unknown) => unknown;
      const pending = outcome(
        provider(device.load, {
          ...patch,
          setup: (context: unknown) => {
            entered();
            return inner(context);
          },
        }).acquire(asked.request),
      );
      await (title === "an exec in flight is cut" ? hung : inSetup);
      run.abort(reason);
      // why: "at once" is one turn of the event loop after the abort, not a deadline in milliseconds.
      const next = new Promise((resolve) => setImmediate(() => resolve("still waiting")));
      expect(await Promise.race([pending, next]), title).toEqual({ ok: false, error: reason });
      expect(device.of("allocate"), title).toHaveLength(1);
      expect(
        device.of("release").map((call) => call.options["leaseId"]),
        title,
      ).toEqual([device.of("allocate")[0]?.options["leaseId"]]);
      expect(
        asked.lines.filter((line) => line.includes("leasing another device")),
        title,
      ).toEqual([]);
      if (title === "an exec in flight is cut") {
        // why: the farm sees the connection close only when the abort reaches the request itself; the wait counts turns of the loop, so a slow runner only makes it longer.
        for (let turn = 0; turn < 400 && !closed; turn += 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(closed, title).toBe(true);
        expect(cutExec, "the cut exec rejects as a device command error").toBeInstanceOf(
          DeviceCommandError,
        );
      }
    }

    const swapRun = new AbortController();
    const swapped = farm();
    let setups = 0;
    let inSecond!: () => void;
    const reachedSecond = new Promise<void>((resolve) => {
      inSecond = resolve;
    });
    const swapAsked = request({ signal: swapRun.signal });
    const swapping = outcome(
      provider(swapped.load, {
        setup: () => {
          setups += 1;
          if (setups === 1) throw new Error("first device is broken");
          inSecond();
          return new Promise(() => undefined);
        },
      }).acquire(swapAsked.request),
    );
    await reachedSecond;
    swapRun.abort(reason);
    expect(await swapping, "an abort during the second device's setup").toEqual({
      ok: false,
      error: reason,
    });
    expect(swapped.of("allocate")).toHaveLength(2);

    const run = new AbortController();
    let started = false;
    const duringInstall = farm({ install: () => run.abort(reason) });
    expect(
      await outcome(
        provider(duringInstall.load, {
          setup: () => {
            started = true;
          },
        }).acquire(request({ signal: run.signal, appPath: "/p/Example.app" }).request),
      ),
    ).toEqual({ ok: false, error: reason });
    expect(started).toBe(false);
    expect(duringInstall.of("allocate")).toHaveLength(1);
  });
});

describe("createProvider acquire runs setup once per device", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs setup once, after the app and every extra app are installed and before acquire ends, with the device's context, logs how long it took, and renews the lease meanwhile", async () => {
    const cases = [
      { platform: "ios", app: "com.example.app", deviceId: UDID, plain: false },
      { platform: "android", app: undefined, deviceId: "emulator-5554", plain: true },
      { platform: "ios", app: undefined, deviceId: UDID, plain: false },
    ] as const;
    for (const wanted of cases) {
      const order: string[] = [];
      const device = farm({ install: () => order.push("install") });
      let contexts: Record<string, unknown>[] = [];
      const setup = (context: Record<string, unknown>): unknown => {
        contexts.push(context);
        order.push("setup");
        return undefined;
      };
      const asked = request({
        platform: wanted.platform,
        appPath: "/p/Example.app",
        ...(wanted.app === undefined ? {} : { app: wanted.app }),
      });
      const lease = await provider(device.load, {
        platform: wanted.platform,
        extraApps: ["/x/a"],
        setup: wanted.plain ? setup : async (context: Record<string, unknown>) => setup(context),
      }).acquire(asked.request);
      order.push("acquired");
      expect(order, wanted.platform).toEqual(["install", "install", "setup", "acquired"]);
      expect(contexts).toEqual([
        {
          platform: wanted.platform,
          deviceId: wanted.deviceId,
          leaseId: lease.id,
          app: wanted.app,
          signal: asked.request.signal,
          log: expect.any(Function),
          exec: expect.any(Function),
        },
      ]);
      expect(asked.lines.slice(-1)).toEqual([
        expect.stringMatching(/^simlock: setup done in \d+ ms$/u),
      ]);
      const [given] = contexts as [Record<string, unknown>];
      (given["log"] as (line: string) => void)("from setup");
      expect(asked.lines.slice(-1), wanted.platform).toEqual(["from setup"]);
      contexts = [];
    }

    const without = farm();
    const bare = request({ appPath: "/p/Example.app" });
    await provider(without.load).acquire(bare.request);
    expect(bare.lines.filter((line) => line.includes("setup"))).toEqual([]);

    const slow = farm();
    const pending = provider(slow.load, {
      setup: () => new Promise((resolve) => setTimeout(resolve, 130_000)),
    }).acquire(request().request);
    await vi.advanceTimersByTimeAsync(130_000);
    await pending;
    expect(slow.of("heartbeat")).toHaveLength(2);
  });

  it("gives back a device whose setup threw and leases one other, once, and fails the acquire when the second setup fails too", async () => {
    const SECOND = "6B1E0000-AAAA-BBBB-CCCC-000000000002";
    const failures: [string, () => unknown, string][] = [
      [
        "throws an Error",
        () => {
          throw new Error("no");
        },
        "no",
      ],
      ["rejects", () => Promise.reject(new Error("no")), "no"],
      [
        "throws a string",
        () => {
          throw "no";
        },
        "no",
      ],
    ];
    for (const [title, fail, message] of failures) {
      const swap = farm({
        allocate: (options, nth) =>
          grant(options, nth === 0 ? {} : { deviceKey: `ios:mobile:${SECOND}` }),
      });
      let calls = 0;
      const swapped = request({ appPath: "/p/Example.app" });
      const lease = await provider(swap.load, {
        setup: (context: { deviceId: string }) => {
          calls += 1;
          return context.deviceId === UDID ? fail() : undefined;
        },
      }).acquire(swapped.request);
      const [one, two] = swap.of("allocate");
      expect(lease.id, title).toBe(two?.options["leaseId"]);
      expect(calls, title).toBe(2);
      expect(
        swap.of("release").map((call) => call.options["leaseId"]),
        title,
      ).toEqual([one?.options["leaseId"]]);
      expect(
        swap.of("install").map((call) => call.options["udid"]),
        title,
      ).toEqual([UDID, SECOND]);
      expect(swapped.lines, title).toContain(
        `simlock: setup on ${UDID} failed (${message}); leasing another device`,
      );
    }

    const both = farm();
    const failed = request({ appPath: "/p/Example.app" });
    expect(
      await outcome(
        provider(both.load, {
          setup: () => {
            throw new Error("no");
          },
        }).acquire(failed.request),
      ),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        message: "simlock: could not set up a device after 2 tries: no",
      }),
    });
    expect(both.of("release").map((call) => call.options["leaseId"])).toEqual(
      both.of("allocate").map((call) => call.options["leaseId"]),
    );

    const mixed = farm({
      install: (_options, nth) => {
        if (nth === 0) throw failing({ reason: "SIMLOCK_FAILED" });
        return {};
      },
    });
    const mixedRun = request({ appPath: "/p/Example.app" });
    expect(
      await outcome(
        provider(mixed.load, {
          setup: () => {
            throw new Error("later");
          },
        }).acquire(mixedRun.request),
      ),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        message: "simlock: could not set up a device after 2 tries: later",
      }),
    });
    expect(mixedRun.lines).toContain(
      `simlock: install on ${UDID} failed (the farm said no); leasing another device`,
    );
  });
});

// why: agent-device puts the address it was given on its errors, so a fake client never shows this; the real one asks a closed port and needs no farm and no daemon.
describe("createProvider with a url that carries a username or a password", () => {
  const realClient = async () => (await import("agent-device")).createAgentDeviceClient;
  const rejection = (pending: Promise<unknown>): Promise<unknown> =>
    pending.then(
      () => "no error",
      (error: unknown) => error,
    );

  it("keeps both out of the error acquire throws for an unreachable farm, and out of the lease's daemon address and the error of a client opened on it", async () => {
    const { url } = await execFarm((_call, response) => void response.end());
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
    const host = url.slice("http://".length);
    const cases: [url: string, secrets: string[]][] = [
      [`http://robot:hunter2@${host}/farm`, ["robot", "hunter2"]],
      [`http://tok-4f9c1d@${host}/farm/`, ["tok-4f9c1d"]],
      [`http://:hunter2@${host}/farm`, ["hunter2"]],
      [`http://robot:hun%2Fter2@${host}/farm`, ["robot", "hun%2Fter2", "hun/ter2"]],
      [`http://robot:hunt@er2@${host}/farm`, ["robot", "hunt@er2", "hunt%40er2", "er2@"]],
      [` http:/robot:hunter2@${host}/farm`, ["robot", "hunter2"]],
      [`ht\ttp:\\\\robot:hun\tter2@${host}/farm`, ["robot", "hun\tter2", "hunter2"]],
    ];
    const seen = [];
    for (const [given, secrets] of cases) {
      const printed = (value: unknown): string[] => {
        const text = inspect(value, { depth: Infinity, showHidden: true });
        return secrets.filter((secret) => text.includes(secret));
      };
      const acquireError = await rejection(
        provider(realClient, { url: given }).acquire(request().request),
      );
      const lease = await provider(farm().load, { url: given }).acquire(request().request);
      const { baseUrl = "", authToken = "" } = lease.daemon ?? {};
      const create = await realClient();
      const onLease = create({ daemonBaseUrl: baseUrl, daemonAuthToken: authToken, session: "s" });
      const leaseError = await rejection(
        onLease.leases.heartbeat({
          tenant: "t",
          runId: "r",
          leaseId: lease.id,
          leaseBackend: "ios-instance",
          leaseProvider: "proxy",
          clientId: "c",
        }),
      );
      seen.push({
        given,
        acquire: (acquireError as { details?: { reason?: unknown } }).details?.reason,
        acquirePrints: printed(acquireError),
        baseUrl,
        onLease: (leaseError as { details?: { reason?: unknown } }).details?.reason,
        onLeasePrints: printed(leaseError),
      });
    }
    expect(seen).toEqual(
      cases.map(([given]) => ({
        given,
        acquire: "remote_daemon_unavailable",
        acquirePrints: [],
        baseUrl: `${url}/farm/v1/agent-device`,
        onLease: "remote_daemon_unavailable",
        onLeasePrints: [],
      })),
    );
  });
});
