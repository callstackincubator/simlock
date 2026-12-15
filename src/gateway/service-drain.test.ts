import { describe, expect, it, vi } from "vitest";
import { SimlockError } from "../admin/index.js";
import { promiseState } from "../test-support/promise-state.js";
import { fleet } from "./test-service.js";
import { protocolMismatchError, ScriptedWorkerClient } from "./test-support.js";

const drainCalls = (worker: ScriptedWorkerClient) =>
  worker.calls.filter((call) => call.startsWith("worker."));

const refused = () =>
  new SimlockError("UNSUPPORTED_IN_WORKER_MODE", "domain", "refused", {
    operation: "worker.drain",
  });

describe("GatewayService: telling a worker its drain", () => {
  async function joined(prepare: (worker: ScriptedWorkerClient) => void = () => undefined) {
    const harness = fleet();
    await harness.service.start();
    const worker = new ScriptedWorkerClient();
    prepare(worker);
    const connection = await harness.join("wrk_1", worker);
    await vi.waitFor(() => expect(harness.service.workers.view("wrk_1")?.downloads).toBeDefined());
    const link = () => {
      const found = harness.service.target("wrk_1");
      if (found === undefined) throw new Error("no link for wrk_1");
      return found;
    };
    /** why: a view refresh the worker's own event causes, answered by the time its status read has been made again. */
    const refresh = async (to: ScriptedWorkerClient = worker) => {
      const reads = to.calls.filter((call) => call === "status.get").length;
      to.pushEvent({ event: "lease.granted" });
      await vi.waitFor(() =>
        expect(to.calls.filter((call) => call === "status.get").length).toBeGreaterThan(reads),
      );
    };
    return { connection, harness, link, refresh, worker };
  }

  it("tells a worker the gateway's current answer at every connect and every change of its drain, once, and sends it again after a call that failed or was given up", async () => {
    const connects = await joined();
    expect(drainCalls(connects.worker), "connects, not drained").toEqual(["worker.undrain"]);
    await connects.refresh();
    expect(drainCalls(connects.worker), "a view refresh with nothing changed").toEqual([
      "worker.undrain",
    ]);
    await connects.harness.service.workers.setDrained("wrk_1", true);
    await vi.waitFor(() =>
      expect(drainCalls(connects.worker), "drained while connected").toEqual([
        "worker.undrain",
        "worker.drain",
      ]),
    );

    const away = await joined();
    await away.connection.close();
    await vi.waitFor(() =>
      expect(away.harness.service.workers.view("wrk_1")?.connection).toBe("disconnected"),
    );
    await away.harness.service.workers.setDrained("wrk_1", true);
    const back = new ScriptedWorkerClient();
    await away.harness.join("wrk_1", back);
    await vi.waitFor(() => expect(drainCalls(back), "connects, drained").toEqual(["worker.drain"]));

    const undrained = await joined();
    await undrained.connection.close();
    await vi.waitFor(() =>
      expect(undrained.harness.service.workers.view("wrk_1")?.connection).toBe("disconnected"),
    );
    await undrained.harness.service.workers.setDrained("wrk_1", true);
    await undrained.harness.service.workers.setDrained("wrk_1", false);
    const returned = new ScriptedWorkerClient();
    await undrained.harness.join("wrk_1", returned);
    await vi.waitFor(() =>
      expect(drainCalls(returned), "undrained while disconnected, then connects").toEqual([
        "worker.undrain",
      ]),
    );

    let hold!: ReturnType<ScriptedWorkerClient["holdNextDrainCall"]>;
    const changing = await joined((worker) => {
      hold = worker.holdNextDrainCall();
    });
    await changing.harness.service.workers.setDrained("wrk_1", true);
    expect(drainCalls(changing.worker), "the change waits for the call in flight").toEqual([
      "worker.undrain",
    ]);
    hold.release();
    await vi.waitFor(() =>
      expect(drainCalls(changing.worker), "the last answer is sent after it").toEqual([
        "worker.undrain",
        "worker.drain",
      ]),
    );
  });

  it("ends a call that fails, is refused, is never answered or loses its connection without rejecting, sends nothing from a link a newer one replaced, sends the current answer again after the next view refresh unless the worker refused, and sends nothing to an incompatible worker or to one with no view yet", async () => {
    const failing = await joined((worker) => {
      worker.drainOutcomes.push({ error: new Error("boom"), kind: "error" });
    });
    await failing.link().tellDrained();
    await failing.refresh();
    await vi.waitFor(() =>
      expect(drainCalls(failing.worker), "a call that fails").toEqual([
        "worker.undrain",
        "worker.undrain",
      ]),
    );

    const refusing = await joined((worker) => {
      worker.drainOutcomes.push({ error: refused(), kind: "error" });
    });
    await refusing.link().tellDrained();
    await refusing.refresh();
    await refusing.harness.service.workers.setDrained("wrk_1", true);
    await refusing.link().tellDrained();
    expect(drainCalls(refusing.worker), "refused: not sent again on that connection").toEqual([
      "worker.undrain",
    ]);

    let held!: ReturnType<ScriptedWorkerClient["holdNextDrainCall"]>;
    const closing = await joined((worker) => {
      held = worker.holdNextDrainCall();
    });
    const ending = closing.link().tellDrained();
    await closing.connection.close();
    held.fail(new SimlockError("DAEMON_CONNECTION_LOST", "transport", "lost", {}));
    await expect(ending, "the connection closes under the call").resolves.toBeUndefined();

    const silent = await joined((worker) => {
      worker.drainOutcomes.push({ kind: "hang" });
    });
    const waiting = silent.link().tellDrained();
    silent.harness.clock.advance(9_999);
    const waitingState = promiseState(waiting);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(waitingState.state, "given up only 10 s after it was sent").toBe("pending");
    silent.harness.clock.advance(1);
    await vi.waitFor(() => expect(waitingState.state).toBe("fulfilled"));
    await silent.refresh();
    await vi.waitFor(() =>
      expect(drainCalls(silent.worker), "a call never answered").toEqual([
        "worker.undrain",
        "worker.undrain",
      ]),
    );

    const lost = await joined();
    lost.worker.drainOutcomes.push({ kind: "hang" });
    await lost.harness.service.workers.setDrained("wrk_1", true);
    await vi.waitFor(() => expect(drainCalls(lost.worker)).toHaveLength(2));
    lost.harness.clock.advance(10_000);
    await lost.link().tellDrained();
    await lost.harness.service.workers.setDrained("wrk_1", false);
    await lost.link().tellDrained();
    expect(
      drainCalls(lost.worker),
      "a drain never answered, then undrained: the undrain is sent again",
    ).toEqual(["worker.undrain", "worker.drain", "worker.undrain"]);

    const replaced = await joined();
    const replacedLink = replaced.link();
    const successor = new ScriptedWorkerClient();
    await replaced.harness.join("wrk_1", successor);
    await vi.waitFor(() =>
      expect(replaced.harness.service.workers.view("wrk_1")?.downloads).toBeDefined(),
    );
    await vi.waitFor(() => expect(drainCalls(successor)).toEqual(["worker.undrain"]));
    await replaced.harness.service.workers.setDrained("wrk_1", true);
    await replacedLink.tellDrained();
    expect(drainCalls(replaced.worker), "a replaced link sends no drain call").toEqual([
      "worker.undrain",
    ]);

    const old = fleet();
    await old.service.start();
    const incompatible = new ScriptedWorkerClient();
    incompatible.failWith = protocolMismatchError({ max: 1, min: 1 });
    await old.join("wrk_old", incompatible);
    await vi.waitFor(() =>
      expect(old.service.workers.view("wrk_old")?.connection).toBe("incompatible"),
    );
    await old.service.workers.setDrained("wrk_old", true);
    expect(drainCalls(incompatible), "an incompatible worker").toEqual([]);

    const waitingForView = fleet();
    await waitingForView.service.start();
    const first = new ScriptedWorkerClient();
    const firstConnection = await waitingForView.join("wrk_1", first);
    await vi.waitFor(() =>
      expect(waitingForView.service.workers.view("wrk_1")?.downloads).toBeDefined(),
    );
    await firstConnection.close();
    await vi.waitFor(() =>
      expect(waitingForView.service.workers.view("wrk_1")?.connection).toBe("disconnected"),
    );
    await waitingForView.service.workers.setDrained("wrk_1", true);
    const slow = new ScriptedWorkerClient();
    const releaseStatus = slow.holdStatus();
    await waitingForView.join("wrk_1", slow);
    await vi.waitFor(() => expect(slow.calls).toContain("status.get"));
    const other = new ScriptedWorkerClient();
    await waitingForView.join("wrk_2", other);
    await vi.waitFor(() =>
      expect(waitingForView.service.workers.view("wrk_2")?.downloads).toBeDefined(),
    );
    expect(drainCalls(slow), "another worker's view changed while this one has no view").toEqual(
      [],
    );
    releaseStatus();
    await vi.waitFor(() => expect(drainCalls(slow)).toEqual(["worker.drain"]));
  });
});
