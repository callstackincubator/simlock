import { WorkerLink } from "./worker-link.js";

const inFlight = new Set<Promise<void>>();

// why: a test rig that moves a fake clock needs to know when the worker views the gateway is reading have settled; `WorkerLink` exposes no such signal, and a rig that does not wait outruns a worker whose replies take real time (#2143).
const refresh = WorkerLink.prototype.refresh;
WorkerLink.prototype.refresh = function (this: WorkerLink, ...args: Parameters<typeof refresh>) {
  const running = refresh.apply(this, args);
  inFlight.add(running);
  void running.finally(() => inFlight.delete(running));
  return running;
};

// why: loops because a refresh that finishes can queue a follow-up that starts while this waits.
export async function workerRefreshesSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled(inFlight);
}
