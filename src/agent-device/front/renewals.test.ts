import { describe, expect, it, vi } from "vitest";

import { tokenIdentity } from "../../auth/testing.js";
import type { Identity } from "../../auth/index.js";
import { FakeClock } from "../../ports/clock/index.js";
import { classifyError } from "../../daemon/error-code.js";
import { HttpApiError } from "../../http/errors.js";
import { moduleMountDeps } from "../../http/module-mount.js";
import { AttachedMap } from "./attached-map.js";
import type { FrontContext } from "./context.js";
import { FrontMap } from "./front-map.js";
import { renewLease, Renewals } from "./renewals.js";
import { tokenDevices } from "./token-devices.js";

const agent: Identity = tokenIdentity("tok_a");
const longestTimerDelayMs = 2 ** 31 - 1;

describe("the renewals", () => {
  it("never asks the clock for a delay past the longest a timer can run, so a huge `lease.maxTtlMs` does not end a running call at once", () => {
    const clock = new FakeClock(1_000);
    const delays: number[] = [];
    const setTimer = clock.setTimer.bind(clock);
    clock.setTimer = (ms, callback) => {
      delays.push(ms);
      return setTimer(ms, callback);
    };
    const map = new FrontMap(clock);
    map.add("lease-a", { address: "addr", deadline: 9e12, identity: agent, ttlMs: 2 ** 33 });
    const renewals = new Renewals(clock);
    const context = { map } as unknown as FrontContext;

    renewals.begin(context, "lease-a", agent.principal, 2 ** 40);

    expect(delays.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...delays)).toBeLessThanOrEqual(longestTimerDelayMs);
    renewals.dispose();
  });

  // why: a handed-over lease's attached entry and the owner's own lease can carry one agent-device id, since agent-device ids are per daemon, and no call through the front shows which lease a timer renews.
  it("renews the owner's lease and the handed-over lease apart when both carry one agent-device lease id, when the handed-over lease's call began first", async () => {
    const clock = new FakeClock(1_000);
    const id = "a".repeat(32);
    const ttlMs = 30_000;
    const dispatch = vi.fn((operation: string, _input: unknown) =>
      Promise.resolve(
        operation === "lease.list"
          ? { leases: [id, "lse_1"].map((leaseId) => ({ id: leaseId, ttlDeadline: 0 })) }
          : {},
      ),
    );
    const attached = new AttachedMap();
    const ownerMap = new FrontMap(clock);
    ownerMap.add(id, { address: "owner-addr", deadline: 9e12, identity: agent, ttlMs });
    const base = {
      attached,
      clock,
      ...moduleMountDeps(dispatch as never, classifyError),
      link: {},
      logger: { warn: vi.fn() },
      map: ownerMap,
      scoped: { leaseId: "lse_1", ownerMap },
    } as unknown as FrontContext;
    const scoped: Identity = {
      ...agent,
      scope: { grantedAt: 1, handoverId: "hov", leaseId: "lse_1" },
    };
    const attachment = attached.begin(base, scoped.scope as NonNullable<Identity["scope"]>);
    attachment?.map.add(id, { address: "l1-addr", deadline: 9e12, identity: scoped, ttlMs });
    const renewals = new Renewals(clock);

    renewals.begin(attachment?.context as FrontContext, id, agent.principal, 60_000);
    const { scoped: _held, ...ownerContext } = base;
    renewals.begin(ownerContext as FrontContext, id, agent.principal, 60_000);
    clock.advance(ttlMs / 3);

    await expect
      .poll(() =>
        dispatch.mock.calls
          .filter(([op]) => op === "lease.renew")
          .map(([, input]) => (input as { leaseId: string }).leaseId)
          .sort(),
      )
      .toEqual([id, "lse_1"]);
    renewals.dispose();
  });

  it("drops a handed-over lease's attached entry when its lease.list is answered UNAUTHENTICATED or UNKNOWN_LEASE, whichever call asked, and keeps it for any other failure", async () => {
    const asks = [
      (context: FrontContext, id: string) => renewLease(context, id, 30_000),
      (context: FrontContext, _id: string, identity: Identity) =>
        tokenDevices(context, identity).catch(() => undefined),
    ];
    for (const { ask, code, status, kept } of asks.flatMap((ask) =>
      (
        [
          { code: "UNAUTHENTICATED", kept: false, status: 401 },
          { code: "UNKNOWN_LEASE", kept: false, status: 404 },
          { code: "INTERNAL_ERROR", kept: true, status: 500 },
        ] as const
      ).map((outcome) => ({ ask, ...outcome })),
    )) {
      const clock = new FakeClock(1_000);
      const dispatch = vi.fn(() => Promise.reject(new HttpApiError(status, code, "no")));
      const attached = new AttachedMap();
      const base = {
        attached,
        clock,
        ...moduleMountDeps(dispatch as never, classifyError),
        link: {},
        logger: { warn: vi.fn() },
        map: new FrontMap(clock),
        scoped: { leaseId: "lse_1", ownerMap: new FrontMap(clock) },
      } as unknown as FrontContext;
      const grant = { grantedAt: 1, handoverId: "hov", leaseId: "lse_1" };
      const attachment = attached.begin(base, grant);
      const id = "b".repeat(32);
      attachment?.map.add(id, {
        address: "l1-addr",
        deadline: 9e12,
        identity: { ...agent, scope: grant },
        ttlMs: 30_000,
      });

      await ask(attachment?.context as FrontContext, id, { ...agent, scope: grant });

      expect(attached.get(grant) !== undefined, code).toBe(kept);
    }
  });
});
