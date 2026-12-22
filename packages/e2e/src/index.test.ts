import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { simlockDevices, type SimlockDevicesOptions } from "./index.js";

const created = vi.hoisted(() => ({ options: [] as unknown[] }));

vi.mock("./provider.js", async (importActual) => {
  const actual = await importActual<typeof import("./provider.js")>();
  return {
    ...actual,
    createProvider: (...args: Parameters<typeof actual.createProvider>) => {
      created.options.push(args[0]);
      return actual.createProvider(...args);
    },
  };
});

const asyncSetup = async (): Promise<void> => undefined;
const plainSetup = (): void => undefined;

const GOOD = {
  url: "https://farm.example.com",
  token: "agent-token",
  platform: "ios",
  device: "iPhone 17 Pro",
} as const;

function call(patch: Record<string, unknown>): ReturnType<typeof simlockDevices> {
  return simlockDevices({ ...GOOD, ...patch } as unknown as SimlockDevicesOptions);
}

function checkedOptions(): Record<string, unknown> {
  return created.options.at(-1) as Record<string, unknown>;
}

// why: a run on GitHub Actions has these set, so each test says which ones it means.
function setEnvironment(environment: Record<string, string>): void {
  for (const name of ["SIMLOCK_RUN", "GITHUB_ACTIONS", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]) {
    vi.stubEnv(name, environment[name]);
  }
}

describe("simlockDevices", () => {
  beforeEach(() => {
    setEnvironment({});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("checks every option at config load, names a bad one in its error, fills the defaults, and returns a provider named simlock", () => {
    expect(call({}).name).toBe("simlock");
    expect(checkedOptions()).toEqual({
      ...GOOD,
      extraApps: [],
      ttlMs: 180_000,
      queueMs: 1_200_000,
      installConcurrency: 3,
    });

    const accepted: [Record<string, unknown>, Record<string, unknown>][] = [
      [{ url: "https://farm.example.com/" }, { url: "https://farm.example.com" }],
      [
        { url: `https://farm.example.com${"/".repeat(100_000)}` },
        { url: "https://farm.example.com" },
      ],
      [
        { url: `https://farm.example.com${"/".repeat(100_000)}x` },
        { url: `https://farm.example.com${"/".repeat(100_000)}x` },
      ],
      [{ url: "http://10.0.0.5:7777" }, { url: "http://10.0.0.5:7777" }],
      [{ ttlMs: 30_000 }, { ttlMs: 30_000 }],
      [{ queueMs: 1 }, { queueMs: 1 }],
      [{ installConcurrency: 1 }, { installConcurrency: 1 }],
      [{ platform: "android" }, { platform: "android" }],
      [{ setup: asyncSetup }, { setup: asyncSetup }],
      [{ setup: plainSetup }, { setup: plainSetup }],
      [{ deviceMode: "full" }, { deviceMode: "full" }],
      [
        { osVersion: "26.0", imageTag: "x", deviceBaseline: "b", extraApps: ["a.app"] },
        { osVersion: "26.0", imageTag: "x", deviceBaseline: "b", extraApps: ["a.app"] },
      ],
    ];
    for (const [given, checked] of accepted) {
      call(given);
      expect(checkedOptions()).toMatchObject(checked);
    }
    for (const given of [{}, { setup: undefined }]) {
      call(given);
      expect(checkedOptions(), JSON.stringify(given)).not.toHaveProperty("setup");
    }

    const refused: [Record<string, unknown>, string][] = [
      [
        { url: "farm.example.com" },
        'simlockDevices: url must be an http(s) URL of the simlock gateway or worker; got "farm.example.com"',
      ],
      [
        { url: "https://farm.example.com/v1" },
        'simlockDevices: url must not end in /v1; got "https://farm.example.com/v1"',
      ],
      [{ token: "" }, "simlockDevices: token is required (a simlock agent token)"],
      [{ token: undefined }, "simlockDevices: token is required (a simlock agent token)"],
      [{ platform: "tvos" }, 'simlockDevices: platform must be "ios" or "android"; got "tvos"'],
      [{ device: undefined }, "simlockDevices: device is required (a model the farm lists)"],
      [{ deviceMode: "fast" }, 'simlockDevices: deviceMode must be "slim" or "full"; got "fast"'],
      [{ ttlMs: 0 }, "simlockDevices: ttlMs must be a number of at least 30000; got 0"],
      [{ ttlMs: NaN }, "simlockDevices: ttlMs must be a number of at least 30000; got NaN"],
      [{ ttlMs: 29_999 }, "simlockDevices: ttlMs must be a number of at least 30000; got 29999"],
      [{ queueMs: -1 }, "simlockDevices: queueMs must be a positive number; got -1"],
      [{ queueMs: 0 }, "simlockDevices: queueMs must be a positive number; got 0"],
      [
        { installConcurrency: 0 },
        "simlockDevices: installConcurrency must be a whole number of at least 1; got 0",
      ],
      [
        { installConcurrency: 1.5 },
        "simlockDevices: installConcurrency must be a whole number of at least 1; got 1.5",
      ],
      [{ extraApps: "a.app" }, "simlockDevices: extraApps must be a list of paths"],
      [{ extraApps: ["a.app", 3] }, "simlockDevices: extraApps must be a list of paths"],
      [{ tenant: "x" }, 'simlockDevices: unknown option "tenant"'],
      [{ setup: [["spawn", "…"]] }, "simlockDevices: setup must be a function; got spawn,…"],
      [{ setup: null }, "simlockDevices: setup must be a function; got null"],
      [{ setup: "reset" }, 'simlockDevices: setup must be a function; got "reset"'],
      [{ osVersion: 26 }, "simlockDevices: osVersion must be a non-empty string; got 26"],
      [{ imageTag: "" }, 'simlockDevices: imageTag must be a non-empty string; got ""'],
      [{ deviceBaseline: 1 }, "simlockDevices: deviceBaseline must be a non-empty string; got 1"],
    ];
    for (const [given, message] of refused) {
      expect(() => call(given), message).toThrow(new Error(message));
    }
  });

  it("refuses a bad url by its reason, without the username and password the url carries", () => {
    const notHttp = "simlockDevices: url must be an http(s) URL of the simlock gateway or worker";
    const endsInV1 = "simlockDevices: url must not end in /v1";
    const cases: [url: unknown, reason: string][] = [
      ["https://robot:hunter2@farm.example/v1", endsInV1],
      ["https://robot:hunter2@farm.example/v1//", endsInV1],
      ["https://hunter2@farm.example/v1", endsInV1],
      ["https://robot:p@hunter2@farm.example/v1", endsInV1],
      ["https:robot:hunter2@farm.example/v1", endsInV1],
      ["https:\\\\robot:hunter2@farm.example/v1", endsInV1],
      [" ht\ttps://robot:hunter2@farm.example/v1", endsInV1],
      ["ftp://robot:hunter2@farm.example", notHttp],
      ["robot:hunter2@farm.example", notHttp],
      ["robot:p@hunter2@farm.example", notHttp],
      ["hunter2@farm.example", notHttp],
      ["https://robot:hunter2@farm.example:port", notHttp],
      ["https://robot:p/hunter2@farm.example", notHttp],
      ["https://robot:p\nhunter2@", notHttp],
      [new URL("https://robot:hunter2@farm.example"), notHttp],
    ];
    const refusals = cases.map(([url]) => {
      let message = "accepted";
      try {
        call({ url });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      return {
        url,
        reason: message.split(/[;,.] /u)[0],
        printed: ["robot", "hunter2"].filter((secret) => message.includes(secret)),
      };
    });
    expect(refusals).toEqual(cases.map(([url, reason]) => ({ url, reason, printed: [] })));
    expect(() => call({ url: "ftp://robot:hunter2@farm.example" })).toThrow(
      `${notHttp}; got "ftp://farm.example"`,
    );
    expect(() => call({ url: "robot:hunter2@farm.example" })).toThrow(
      `${notHttp}; got "farm.example"`,
    );
  });

  it("picks the run id from `runId`, then `SIMLOCK_RUN` (empty is unset), then GitHub Actions' own run, else none, and refuses a `runId` or `SIMLOCK_RUN` outside the run id rule", () => {
    const actions = { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" };
    const accepted: [Record<string, unknown>, Record<string, string>, string | undefined][] = [
      [{}, {}, undefined],
      [{ runId: "nightly-7" }, {}, "nightly-7"],
      [{}, { SIMLOCK_RUN: "nightly-7", ...actions }, "nightly-7"],
      [{ runId: "a" }, { SIMLOCK_RUN: "b", ...actions }, "a"],
      [{}, { SIMLOCK_RUN: "", ...actions }, "123-2"],
      [{}, { ...actions, GITHUB_RUN_ATTEMPT: "" }, "123-1"],
      [{}, { GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" }, undefined],
      [{}, { ...actions, GITHUB_RUN_ID: "1 2" }, undefined],
    ];
    for (const [given, environment, runId] of accepted) {
      setEnvironment(environment);
      call(given);
      expect(checkedOptions()["runId"], JSON.stringify([given, environment])).toBe(runId);
    }

    const rule = "must be 1 to 128 letters, digits, ., _ or -";
    const refused: [Record<string, unknown>, Record<string, string>, string][] = [
      [{ runId: "run 1" }, {}, `simlockDevices: runId ${rule}; got "run 1"`],
      [{ runId: "r".repeat(129) }, {}, `simlockDevices: runId ${rule}; got "${"r".repeat(129)}"`],
      [{}, { SIMLOCK_RUN: "ünï" }, `simlockDevices: SIMLOCK_RUN ${rule}; got "ünï"`],
    ];
    for (const [given, environment, message] of refused) {
      setEnvironment(environment);
      expect(() => call(given)).toThrow(message);
    }
  });
});
