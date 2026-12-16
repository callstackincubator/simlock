import { describe, expect, it } from "vitest";
import { DispatchError } from "../dispatch/index.js";
import { buildHarness, operatorAuth } from "./test-app.js";

const ANSWER = {
  autoUpdate: {
    policy: "latest",
    window: null,
    minAgeMs: 259_200_000,
    managedBy: null,
    lastUpdate: null,
    lastSkip: null,
    paused: false,
    halted: null,
  },
  rollout: null,
};

describe("update routes", () => {
  it("GET /v1/update/status and POST /v1/update/pause, resume and now dispatch their operation once and answer its answer, and a refusal is 400 BAD_REQUEST", async () => {
    const { app, dispatcher } = buildHarness();
    const calls: string[] = [];
    for (const operation of [
      "update.status",
      "update.pause",
      "update.resume",
      "update.now",
    ] as const) {
      dispatcher.handlers[operation] = () => {
        calls.push(operation);
        return ANSWER;
      };
    }

    const status = await app.request("/v1/update/status", { headers: operatorAuth });
    const changed = await Promise.all(
      ["pause", "resume", "now"].map((change) =>
        app.request(`/v1/update/${change}`, { headers: operatorAuth, method: "POST" }),
      ),
    );

    expect([status.status, ...changed.map((response) => response.status)]).toEqual([
      200, 200, 200, 200,
    ]);
    expect(await status.json()).toEqual(ANSWER);
    expect(await Promise.all(changed.map((response) => response.json()))).toEqual([
      ANSWER,
      ANSWER,
      ANSWER,
    ]);
    expect(calls).toEqual(["update.status", "update.pause", "update.resume", "update.now"]);

    dispatcher.handlers["update.now"] = () => {
      throw new DispatchError(
        "BAD_REQUEST",
        "the rollout is halted: run simlock update resume first",
      );
    };
    const refused = await app.request("/v1/update/now", { headers: operatorAuth, method: "POST" });

    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: {
        code: "BAD_REQUEST",
        message: "the rollout is halted: run simlock update resume first",
      },
    });
  });
});
