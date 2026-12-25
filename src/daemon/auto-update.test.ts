import { describe, expect, it } from "vitest";
import { EventBus } from "../bus/index.js";
import { testConfig } from "../core/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import { MemoryFilesystem } from "../ports/filesystem/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import {
  FakeNpmCli,
  NodeNpmCli,
  type NpmJsonOutcome,
  type NpmOutcome,
} from "../ports/service/index.js";
import { eventPayload } from "../test-support/events.js";
import { DispatchError } from "../dispatch/index.js";
import { pickAutoUpdate, startAutoUpdate, type AutoPick, type AutoPolicy } from "./auto-update.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const agoDays = (days: number): string => new Date(NOW - days * DAY_MS).toISOString();
const none = { ok: true, value: null } as const;
const deprecated = { ok: true, value: "this release is deprecated" } as const;

interface Row {
  readonly name: string;
  readonly running: string;
  readonly policy: AutoPolicy;
  readonly published: Record<string, string>;
  readonly latest: string;
  readonly deprecations?: readonly NpmJsonOutcome[];
  readonly failure?: NpmOutcome;
  readonly picks: string | null;
  readonly lookups?: number;
}

const rows: readonly Row[] = [
  {
    name: "the newest old enough release under the latest tag",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(5) },
    latest: "0.12.0",
    picks: "0.12.0",
  },
  {
    name: "an older release when the newest is too young",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(5), "0.13.0": agoDays(1) },
    latest: "0.13.0",
    picks: "0.12.0",
  },
  {
    name: "nothing when the only release is deprecated",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(5) },
    latest: "0.12.0",
    deprecations: [deprecated],
    picks: null,
  },
  {
    name: "nothing yet when the only release is too young",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(1) },
    latest: "0.12.0",
    picks: null,
  },
  {
    name: "nothing, never a downgrade, from a prerelease newer than the latest tag",
    running: "0.12.0-rc.1",
    policy: "latest",
    published: {},
    latest: "0.11.0",
    picks: null,
  },
  {
    name: "nothing, never a downgrade, from an old enough release older than the running one under latest",
    running: "0.12.0",
    policy: "latest",
    published: { "0.11.0": agoDays(9) },
    latest: "0.12.0",
    picks: null,
  },
  {
    name: "nothing, never a downgrade, from an old enough release older than the running one under patch",
    running: "0.11.2",
    policy: "patch",
    published: { "0.11.1": agoDays(9) },
    latest: "0.12.0",
    picks: null,
  },
  {
    name: "a patch release of the running minor under patch",
    running: "0.11.0",
    policy: "patch",
    published: { "0.11.2": agoDays(4), "0.12.0": agoDays(9) },
    latest: "0.12.0",
    picks: "0.11.2",
  },
  {
    name: "a release exactly as old as the minimum age",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(3) },
    latest: "0.12.0",
    picks: "0.12.0",
  },
  {
    name: "the newest of two old enough releases",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(9), "0.12.1": agoDays(8) },
    latest: "0.12.1",
    picks: "0.12.1",
  },
  {
    name: "nothing newer than the latest tag under latest",
    running: "0.11.0",
    policy: "latest",
    published: { "0.12.0": agoDays(9), "0.13.0": agoDays(8) },
    latest: "0.12.0",
    picks: "0.12.0",
  },
  {
    name: "nothing under patch from a prerelease or another minor",
    running: "0.11.0",
    policy: "patch",
    published: { "0.11.3-rc.1": agoDays(9), "0.12.0": agoDays(9) },
    latest: "0.12.0",
    picks: null,
  },
  {
    name: "the first release that is not deprecated, after at most three lookups",
    running: "0.11.0",
    policy: "latest",
    published: {
      "0.12.0": agoDays(9),
      "0.12.1": agoDays(8),
      "0.12.2": agoDays(7),
      "0.12.3": agoDays(6),
      "0.12.4": agoDays(5),
    },
    latest: "0.12.4",
    deprecations: [deprecated, deprecated, none],
    picks: "0.12.2",
    lookups: 3,
  },
  {
    name: "nothing when the three newest releases are deprecated",
    running: "0.11.0",
    policy: "latest",
    published: {
      "0.12.0": agoDays(9),
      "0.12.1": agoDays(8),
      "0.12.2": agoDays(7),
      "0.12.3": agoDays(6),
    },
    latest: "0.12.3",
    deprecations: [deprecated],
    picks: null,
    lookups: 3,
  },
];

// why: the answers as npm itself prints them, read by the real adapter: npm 12 wraps a field of a release in a one-element array, npm 10 and 11 print it bare.
function printingNpm(npm12: boolean, fields: Readonly<Record<string, string>>): NodeNpmCli {
  const times = { "0.11.0": agoDays(30), "0.12.0": agoDays(9), "0.13.0": agoDays(5) };
  const printed = (value: unknown): string => JSON.stringify(npm12 ? [value] : value);
  const answer = ([spec, path]: readonly string[]): string => {
    if (path === "version") return printed("0.13.0");
    if (path === "versions") return JSON.stringify(Object.keys(times));
    if (path === "time") return printed(times);
    const field = fields[`${spec} ${path}`];
    return field === undefined ? "" : printed(field);
  };
  const runner: Pick<ProcessRunner, "run"> = {
    run: async (_command, [, , , ...args]) => ({ code: 0, stdout: answer(args), stderr: "" }),
  };
  return new NodeNpmCli({
    runner: runner as ProcessRunner,
    filesystem: Object.assign(new MemoryFilesystem(), { exists: async () => true }),
    dataDirectory: "/data",
    execPath: "/node/node",
  });
}

describe("pickAutoUpdate over what npm prints", () => {
  it.each([
    ["npm 10 and 11", false],
    ["npm 12", true],
  ] as const)(
    "passes over a deprecated release and takes one whose deprecation was lifted, as %s print them",
    async (_name, npm12) => {
      const npm = printingNpm(npm12, {
        "simlock@0.13.0 deprecated": "broken",
        "simlock@0.12.0 deprecated": "",
      });

      expect(await pickAutoUpdate("latest", "0.11.0", 3 * DAY_MS, NOW, npm)).toEqual({
        ok: true,
        to: "0.12.0",
      });
    },
  );

  it.each([
    ["npm 10 and 11", false],
    ["npm 12", true],
  ] as const)(
    "steps a gateway with a worker counted to the release that says it serves that worker, as %s print it",
    async (_name, npm12) => {
      const npm = printingNpm(npm12, {
        "simlock@0.13.0 simlock.oldestWorker": "0.12.0",
        "simlock@0.12.0 simlock.oldestWorker": "0.11.0",
      });

      expect(
        await pickAutoUpdate("latest", "0.11.0", 3 * DAY_MS, NOW, npm, undefined, ["0.11.0"]),
      ).toEqual({ ok: true, to: "0.12.0", oldestWorker: "0.11.0" });
    },
  );
});

describe("pickAutoUpdate (ADR 0125 §2)", () => {
  it.each(rows)("picks $name", async (row) => {
    const npm = new FakeNpmCli({
      view: [row.failure ?? { ok: true, output: row.latest }],
      versions: [{ ok: true, value: [row.running, ...Object.keys(row.published)] }],
      times: [{ ok: true, value: row.published }],
      field: [...(row.deprecations ?? [none])],
    });

    const pick = await pickAutoUpdate(row.policy, row.running, 3 * DAY_MS, NOW, npm);

    expect(pick).toEqual({ ok: true, to: row.picks });
    if (row.lookups !== undefined) {
      expect(npm.calls.filter((call) => call.method === "field")).toHaveLength(row.lookups);
    }
  });

  it.each([
    ["npm 10's bare record", { "0.12.0": agoDays(5) }],
    ["npm 12's one-element array holding the record", [{ "0.12.0": agoDays(5) }]],
  ] as const)("reads the publish times from %s", async (_name, value) => {
    const npm = new FakeNpmCli({
      view: [{ ok: true, output: "0.12.0" }],
      versions: [{ ok: true, value: ["0.11.0", "0.12.0"] }],
      times: [{ ok: true, value }],
      field: [none],
    });

    expect(await pickAutoUpdate("latest", "0.11.0", 3 * DAY_MS, NOW, npm)).toEqual({
      ok: true,
      to: "0.12.0",
    });
  });

  it.each([
    ["the latest tag", { view: [{ ok: false, message: "network down" }] }, "network down"],
    ["the version list", { versions: [{ ok: false, message: "no versions" }] }, "no versions"],
    ["the publish times", { times: [{ ok: false, message: "no times" }] }, "no times"],
    ["a deprecation lookup", { field: [{ ok: false, message: "lookup failed" }] }, "lookup failed"],
    [
      "an answer that is not the expected shape",
      { times: [{ ok: true, value: ["not", "a", "record"] }] },
      "npm's answer was unreadable",
    ],
  ] as const)(
    "answers a failed npm call, %s, as unresolved with its message",
    async (_name, script, message) => {
      const npm = new FakeNpmCli({
        view: [{ ok: true, output: "0.12.0" }],
        versions: [{ ok: true, value: ["0.11.0", "0.12.0"] }],
        times: [{ ok: true, value: { "0.12.0": agoDays(5) } }],
        field: [none],
        ...script,
      });

      const pick: AutoPick = await pickAutoUpdate("latest", "0.11.0", 0, NOW, npm);

      expect(pick).toEqual({
        ok: false,
        message: `could not resolve simlock@latest: ${message}`,
      });
    },
  );

  it.each(["view", "versions", "times", "field"] as const)(
    "answers an npm call, %s, that rejects as unresolved with its message",
    async (method) => {
      class Rejecting extends FakeNpmCli {
        override async view(...args: Parameters<FakeNpmCli["view"]>) {
          if (method === "view") throw new Error("spawn npm ENOENT");
          return super.view(...args);
        }

        override async versions(...args: Parameters<FakeNpmCli["versions"]>) {
          if (method === "versions") throw new Error("spawn npm ENOENT");
          return super.versions(...args);
        }

        override async times(...args: Parameters<FakeNpmCli["times"]>) {
          if (method === "times") throw new Error("spawn npm ENOENT");
          return super.times(...args);
        }

        override async field(...args: Parameters<FakeNpmCli["field"]>) {
          if (method === "field") throw new Error("spawn npm ENOENT");
          return super.field(...args);
        }
      }
      const npm = new Rejecting({
        view: [{ ok: true, output: "0.12.0" }],
        versions: [{ ok: true, value: ["0.11.0", "0.12.0"] }],
        times: [{ ok: true, value: { "0.12.0": agoDays(5) } }],
        field: [none],
      });

      await expect(pickAutoUpdate("latest", "0.11.0", 0, NOW, npm)).resolves.toEqual({
        ok: false,
        message: "could not resolve simlock@latest: spawn npm ENOENT",
      });
    },
  );
});

describe("startAutoUpdate's attempts (ADR 0125 §4)", () => {
  function rig(holds: readonly boolean[]) {
    const eventBus = new EventBus(new FakeClock(NOW));
    const answers = [...holds];
    const started: string[] = [];
    const update = startAutoUpdate({
      clock: new FakeClock(NOW),
      config: testConfig({ update: { auto: "latest", minAgeMs: 0 } }),
      eventBus,
      localMinuteOfDay: () => 0,
      logger: new NoopLogger(),
      pick: () => ({ ok: true, to: "0.12.0" }),
      leasing: {
        holdForUpdateIfIdle: async () => answers.shift() ?? false,
        releaseUpdateHold: async () => undefined,
      },
      operatorWorkRunning: () => false,
      version: "0.11.0",
      coordinator: {
        requireInstall: async () => undefined,
        autoState: () => ({}),
        autoFile: () => ({
          read: async () => ({}),
          update: async () => ({}),
          peek: () => ({}),
        }),
        automaticReady: () => true,
        newerOnDisk: async () => false,
        startAutomatic: async (to) => {
          started.push(to);
          return "started";
        },
      },
    });
    return { eventBus, started, update };
  }

  it.each([
    "nothing else",
    "a shared install",
    "an unsupported install",
    "an unresolved install check",
    "a failed pick",
    "no release to take",
    "a release that failed before",
    "a shared install found after the hold",
    "an update that started",
    "an install check that throws",
  ] as const)(
    "says busy at the end of a round only when held leases alone stopped it: %s",
    async (other) => {
      let minute = 10;
      let stopping = false;
      const skipped: string[] = [];
      const eventBus = new EventBus(new FakeClock(NOW));
      eventBus.subscribe("daemon.update-skipped", (envelope) => {
        skipped.push((envelope.payload as { reason: string }).reason);
      });
      const refusal = (
        code: "UPDATE_SHARED_INSTALL" | "UPDATE_UNSUPPORTED_INSTALL" | "UPDATE_RESOLVE_FAILED",
      ) => new DispatchError(code, "refused");
      const now = () => (stopping ? other : "nothing else");
      const update = startAutoUpdate({
        clock: new FakeClock(NOW),
        config: testConfig({ update: { auto: "latest", minAgeMs: 0 } }),
        eventBus,
        localMinuteOfDay: () => minute,
        logger: new NoopLogger(),
        pick: () => {
          if (now() === "a failed pick") return { ok: false, message: "network down" };
          return { ok: true, to: now() === "no release to take" ? null : "0.12.0" };
        },
        leasing: {
          holdForUpdateIfIdle: async () =>
            now() === "a shared install found after the hold" || now() === "an update that started",
          releaseUpdateHold: async () => undefined,
        },
        operatorWorkRunning: () => false,
        version: "0.11.0",
        coordinator: {
          requireInstall: async () => {
            if (now() === "a shared install") throw refusal("UPDATE_SHARED_INSTALL");
            if (now() === "an unsupported install") throw refusal("UPDATE_UNSUPPORTED_INSTALL");
            if (now() === "an unresolved install check") throw refusal("UPDATE_RESOLVE_FAILED");
            if (now() === "an install check that throws") throw new Error("EIO");
          },
          autoState: () =>
            now() === "a release that failed before"
              ? { failed: { from: "0.11.0", to: "0.12.0", stage: "installing", at: 5 } }
              : {},
          autoFile: () => ({
            read: async () => ({}),
            update: async () => ({}),
            peek: () => ({}),
          }),
          automaticReady: () => true,
          newerOnDisk: async () => false,
          startAutomatic: async () => {
            if (now() === "an update that started") return "started";
            throw refusal("UPDATE_SHARED_INSTALL");
          },
        },
      });
      const attempt = async (at: number, otherwise = false) => {
        minute = at;
        stopping = otherwise;
        eventBus.emit("lease.released", eventPayload("lease.released"), "test");
        await new Promise((resolve) => setImmediate(resolve));
      };
      const busy = () => skipped.filter((reason) => reason === "busy").length;

      // why: the other stop comes before held leases in one round and after them in the next.
      await attempt(10, true);
      await attempt(20);
      await attempt(1);
      expect(busy(), "the other stop came first").toBe(other === "nothing else" ? 1 : 0);
      await attempt(20, true);
      await attempt(2);
      expect(busy(), "the other stop came last").toBe(other === "nothing else" ? 1 : 0);
      await attempt(20);
      await attempt(3);
      expect(busy(), "a later round held by leases alone says so").toBe(1);
      update.dispose();
    },
  );

  it("launches once a lease ends during an attempt whose hold check answered busy, without waiting for the next tick", async () => {
    let answerFirst = (_idle: boolean): void => undefined;
    const holds: Promise<boolean>[] = [
      new Promise<boolean>((resolve) => {
        answerFirst = resolve;
      }),
      Promise.resolve(true),
    ];
    const eventBus = new EventBus(new FakeClock(NOW));
    const started: string[] = [];
    const update = startAutoUpdate({
      clock: new FakeClock(NOW),
      config: testConfig({ update: { auto: "latest", minAgeMs: 0 } }),
      eventBus,
      localMinuteOfDay: () => 0,
      logger: new NoopLogger(),
      pick: () => ({ ok: true, to: "0.12.0" }),
      leasing: {
        holdForUpdateIfIdle: () => holds.shift() ?? Promise.resolve(false),
        releaseUpdateHold: async () => undefined,
      },
      operatorWorkRunning: () => false,
      version: "0.11.0",
      coordinator: {
        requireInstall: async () => undefined,
        autoState: () => ({}),
        autoFile: () => ({
          read: async () => ({}),
          update: async () => ({}),
          peek: () => ({}),
        }),
        automaticReady: () => true,
        newerOnDisk: async () => false,
        startAutomatic: async (to) => {
          started.push(to);
          return "started";
        },
      },
    });
    eventBus.emit("lease.released", eventPayload("lease.released"), "test");
    await new Promise((resolve) => setImmediate(resolve));
    expect(holds, "the first attempt waits on its hold check").toHaveLength(1);

    eventBus.emit("lease.released", eventPayload("lease.released"), "test");
    answerFirst(false);
    await expect.poll(() => started).toEqual(["0.12.0"]);
    update.dispose();
  });

  it.each([
    ["lease.released", ["0.12.0"]],
    ["lease.expired", ["0.12.0"]],
    ["lease.rejected", ["0.12.0"]],
    ["lease.queued", []],
  ] as const)("after %s an idle worker launches %j", async (event, launched) => {
    const { eventBus, started, update } = rig([true]);
    eventBus.emit(event, eventPayload(event) as never, "test");
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(launched);
    update.dispose();
  });
});
