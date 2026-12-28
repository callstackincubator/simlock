import { describe, expect, it } from "vitest";
import type { DispatchSession } from "../dispatch/index.js";
import { ScriptedProcessRunner } from "../ports/process/testing.js";
import { classifyError } from "./error-code.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

const IOS = { model: "iPhone 17 Pro", osVersion: "26.5", platform: "ios" } as const;
const POLICY = ["bun", "/etc/simlock/policy.ts"] as const;

/** why: the command answers each new request in arrival order, one printed line per request. */
function answering(...stdouts: readonly string[]): ScriptedProcessRunner {
  return new ScriptedProcessRunner(
    stdouts.map((stdout) => ({
      match: { args: [POLICY[1]], command: POLICY[0] },
      result: { code: 0, stderr: "", stdout },
    })),
  );
}

async function worker(runner: ScriptedProcessRunner, command?: readonly string[]) {
  return buildDispatcher({
    lease: { admission: { ...(command === undefined ? {} : { command }), timeoutMs: 5_000 } },
    processRunner: runner,
  });
}

type Built = Awaited<ReturnType<typeof buildDispatcher>>;

/** why: the default test capacity runs two iOS devices, so two held leases make every later request wait. */
async function holdBoth({ dispatcher }: Built): Promise<readonly string[]> {
  const held = [];
  for (const requesterId of ["h1", "h2"]) {
    const grant = await dispatcher.dispatch("lease.request", { ...IOS, requesterId }, session());
    held.push(grant.lease.id);
  }
  return held;
}

/** why: queues each requester in order and records the order their leases are granted in. */
async function queue(built: Built, requesterIds: readonly string[]) {
  const granted: string[] = [];
  const leaseIds: string[] = [];
  for (const requesterId of requesterIds) {
    void built.dispatcher
      .dispatch("lease.request", { ...IOS, requesterId }, session())
      .then((grant) => {
        granted.push(requesterId);
        leaseIds.push(grant.lease.id);
      });
    await expect.poll(() => built.engine.queueDepth).toBe(requesterIds.indexOf(requesterId) + 1);
  }
  return { granted, leaseIds };
}

/** why: frees one device at a time, the held leases first and then the waiters' own in the order granted, and waits for each grant it causes. */
async function releaseInTurn(
  built: Built,
  held: readonly string[],
  waiting: { readonly granted: readonly string[]; readonly leaseIds: readonly string[] },
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const leaseId = index < held.length ? held[index] : waiting.leaseIds[index - held.length];
    if (leaseId === undefined) throw new Error("no lease left to release");
    await built.dispatcher.dispatch("lease.release", { leaseId }, session());
    await expect.poll(() => waiting.granted.length).toBe(index + 1);
  }
}

/** why: queues `queued` requests of the same requester, holds the command's answer for one more, sends `lease.cancel` from `canceller` while it is held, then lets the command answer. */
async function cancelDuringAdmission(canceller: DispatchSession, queued = 0) {
  const asking = 3 + queued;
  const runner = answering(...Array.from({ length: asking }, () => "{}"));
  const run = runner.run.bind(runner);
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let asked = 0;
  runner.run = async (...args) => {
    asked += 1;
    if (asked === asking) await answered;
    return run(...args);
  };
  const built = await worker(runner, POLICY);
  const held = await holdBoth(built);
  const first = Array.from({ length: queued }, () =>
    built.dispatcher.dispatch("lease.request", { ...IOS, requesterId: "agent" }, session()),
  );
  await expect.poll(() => built.engine.queueDepth).toBe(queued);
  const waiting = built.dispatcher.dispatch(
    "lease.request",
    { ...IOS, requesterId: "agent" },
    session(),
  );
  await expect.poll(() => asked).toBe(asking);

  const cancelled = built.dispatcher.dispatch(
    "lease.cancel",
    { platform: "ios", requesterId: "agent" },
    canceller,
  );
  answer();
  return { built, cancelled, first, held, waiting };
}

describe("Dispatcher: a worker's admission command ranks local lease requests (ADR 0129)", () => {
  it("serves a higher priority first and equal priorities first come, first served", async () => {
    const runner = answering("{}", "{}", "{}", '{"priority": 10}', "{}", '{"priority": 10}');
    const built = await worker(runner, POLICY);
    const held = await holdBoth(built);

    const waiting = await queue(built, ["low1", "high1", "low2", "high2"]);
    await releaseInTurn(built, held, waiting, 4);

    expect(waiting.granted).toEqual(["high1", "high2", "low1", "low2"]);
  });

  it("never takes a granted lease's device: the highest priority waits until a lease ends", async () => {
    const built = await worker(answering("{}", "{}", '{"priority": 1000}'), POLICY);
    const held = await holdBoth(built);

    const waiting = await queue(built, ["urgent"]);
    const listed = await built.dispatcher.dispatch("lease.list", {}, session({ role: "admin" }));

    expect(waiting.granted).toEqual([]);
    expect(listed.leases.map((lease) => lease.id).toSorted()).toEqual([...held].toSorted());
    await releaseInTurn(built, held, waiting, 1);
    expect(waiting.granted).toEqual(["urgent"]);
  });

  it("without a command runs nothing and serves waiting requests first come, first served", async () => {
    const runner = answering();
    const built = await worker(runner);
    const held = await holdBoth(built);

    const waiting = await queue(built, ["w1", "w2", "w3"]);
    await releaseInTurn(built, held, waiting, 3);

    expect(waiting.granted).toEqual(["w1", "w2", "w3"]);
    expect(runner.calls).toEqual([]);
  });

  it("reads the caller's metadata, refuses with the command's reason, and fails closed on an answer that is not one", async () => {
    const runner = answering('{"deny": "merge checks only"}', "not json");
    const { dispatcher } = await worker(runner, POLICY);

    const denied = dispatcher.dispatch(
      "lease.request",
      { ...IOS, metadata: { role: "sweep" }, requesterId: "sweep-1" },
      session({ principal: "tok_7f3a" }),
    );
    await expect(denied).rejects.toMatchObject({
      code: "ADMISSION_DENIED",
      details: { reason: "merge checks only" },
    });
    await expect(
      dispatcher.dispatch("lease.request", { ...IOS, requesterId: "w" }, session()),
    ).rejects.toMatchObject({ code: "ADMISSION_FAILED" });
    expect(JSON.parse(runner.calls[0]?.options.input ?? "")).toEqual({
      metadata: { role: "sweep" },
      platform: "ios",
      principal: "tok_7f3a",
      request: IOS,
      requesterId: "sweep-1",
    });
  });

  it("does not ask about a request from the gateway's uplink, which the gateway ranked", async () => {
    const runner = answering();
    const { dispatcher } = await worker(runner, POLICY);

    await dispatcher.dispatch(
      "lease.request",
      { ...IOS, requesterId: "fleet" },
      session({ isGatewayUplink: true, role: "admin" }),
    );

    expect(runner.calls).toEqual([]);
  });
});

describe("Dispatcher: a worker's admission command and the request it decides (ADR 0129)", () => {
  it("answers a copy of a stored request from the stored request, whatever the command answered the copy", async () => {
    const built = await worker(answering("{}", '{"deny": "merge checks only"}'), POLICY);
    const copy = { ...IOS, idempotencyKey: "k", requesterId: "agent" };

    const [first, second] = await Promise.all([
      built.dispatcher.dispatch("lease.request", copy, session()),
      built.dispatcher.dispatch("lease.request", copy, session()),
    ]);

    expect(second.lease.id).toBe(first.lease.id);
  });

  it("holds a lease.cancel until the command answers, then cancels the request it queued", async () => {
    const { built, cancelled, waiting } = await cancelDuringAdmission(session());

    expect(await cancelled).toEqual({ result: "cancelled" });
    await expect(waiting).rejects.toMatchObject({ name: "RequestCancelledError" });
    expect(built.engine.queueDepth).toBe(0);
  });

  it("lets an admin cancel a request the command admits while the cancel waits", async () => {
    const { built, cancelled, waiting } = await cancelDuringAdmission(
      session({ principal: "tok_operator", role: "admin" }),
    );

    expect(await cancelled).toEqual({ result: "cancelled" });
    await expect(waiting).rejects.toMatchObject({ name: "RequestCancelledError" });
    expect(built.engine.queueDepth).toBe(0);
  });

  it("refuses another principal's cancel of a request the command admits while the cancel waits", async () => {
    const { built, cancelled, held, waiting } = await cancelDuringAdmission(
      session({ principal: "tok_other" }),
    );

    expect(classifyError(await cancelled.catch((error: unknown) => error))).toBe("FORBIDDEN");
    await expect.poll(() => built.engine.queueDepth).toBe(1);
    await built.dispatcher.dispatch("lease.release", { leaseId: held[0] ?? "" }, session());
    expect((await waiting).lease.requesterId).toBe("agent");
  });

  it("cancels the requester's queued request while a second request of the same requester waits on the command", async () => {
    const { built, cancelled, first, waiting } = await cancelDuringAdmission(session(), 1);

    expect(await cancelled).toEqual({ result: "cancelled" });
    await expect(first[0]).rejects.toMatchObject({ name: "RequestCancelledError" });
    await expect(waiting).rejects.toMatchObject({ name: "RequesterAlreadyLeasedError" });
    expect(built.engine.queueDepth).toBe(0);
  });
});
