import { WorkerLink } from "./worker-link.js";

// why: a test outside the gateway that needs a gateway's dispatcher over a worker it built enters these helpers here, as it may not import them past this entry.
export { harness as gatewayHarness, session as gatewaySession } from "./test-dispatcher.js";
export { connectWorker } from "./test-fleet.js";
export { ScriptedWorkerClient } from "./test-support.js";
// why: the daemon's parity test holds the gateway's copy of the iOS download floor equal to the driver's.
export { refuseDownload } from "./fleet-download-policy.js";

const inFlight = new Set<Promise<void>>();

// why: a test rig that moves a fake clock needs to know when the worker views the gateway is reading have settled; `WorkerLink` exposes no such signal, and a rig that does not wait outruns a worker whose replies take real time (#2143).
const refresh = WorkerLink.prototype.refresh;
WorkerLink.prototype.refresh = function (this: WorkerLink, ...args: Parameters<typeof refresh>) {
  const running = refresh.apply(this, args);
  inFlight.add(running);
  void running.finally(() => inFlight.delete(running));
  return running;
};

const abandoned = new WeakSet<Promise<void>>();

// why: loops because a refresh that finishes can queue a follow-up that starts while this waits. A refresh still running after `graceMs` is waiting on something the fake clock must move (a slow catalog read), so it is not waited for again: waiting each step would cost the grace every step.
export async function workerRefreshesSettled(graceMs: number): Promise<void> {
  const deadline = Date.now() + graceMs;
  for (;;) {
    const pending = [...inFlight].filter((running) => !abandoned.has(running));
    if (pending.length === 0) return;
    const left = deadline - Date.now();
    if (left <= 0) {
      for (const running of pending) abandoned.add(running);
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, left);
      void Promise.allSettled(pending).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
