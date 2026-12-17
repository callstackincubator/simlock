import { deviceDeletedText, leaseEndText, requestEndText, workerRemovedText } from "../model/ended";
import type { ConsoleEvent } from "../model/events";
import { useRecentEvents } from "./events";

// why: how a worker, device, lease or request ended is in the events the console holds, and it
// arrives just before the row leaves its list; a page open on the row reads it while it is open,
// and says it before the words that the row is gone.
function useEndedText(
  read: (events: readonly ConsoleEvent[]) => string | undefined,
): string | undefined {
  const held = useRecentEvents().data;
  return held === undefined ? undefined : read(held);
}

export function useWorkerEnded(workerId: string): string | undefined {
  return useEndedText((events) => workerRemovedText(events, workerId));
}

export function useDeviceEnded(workerId: string, deviceId: string): string | undefined {
  return useEndedText((events) => deviceDeletedText(events, workerId, deviceId));
}

export function useLeaseEnded(leaseId: string): string | undefined {
  return useEndedText((events) => leaseEndText(events, leaseId));
}

export function useRequestEnded(requestId: string): string | undefined {
  return useEndedText((events) => requestEndText(events, requestId));
}
