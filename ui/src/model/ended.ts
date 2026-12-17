import { type ConsoleEvent, textField, workerIdOf } from "./events";
import { eventsOfLease } from "./leases";

// why: the worker's last frame of a stream and the lease's own end events say how a lease ended in
// the same words, so the words live once, here.
export const LEASE_END_TEXT: Readonly<Record<string, string>> = {
  "device-lost": "The device was lost.",
  expired: "The lease expired.",
  explicit: "The lease was released.",
  idle: "The lease ended: its device was not used for the worker's idle limit.",
  killed: "The lease was ended by an operator.",
};

function newest(
  events: readonly ConsoleEvent[],
  pick: (event: ConsoleEvent) => string | undefined,
): string | undefined {
  const found = events
    .map((event) => ({ event, text: pick(event) }))
    .filter((entry) => entry.text !== undefined)
    .toSorted((a, b) => b.event.timestamp - a.event.timestamp || b.event.seq - a.event.seq);
  return found[0]?.text;
}

// why: a lease that is no longer held ended by `lease.expired` or by `lease.released` with a reason;
// a reason this console has no words for says nothing rather than guessing.
export function leaseEndText(events: readonly ConsoleEvent[], leaseId: string): string | undefined {
  return newest(eventsOfLease(events, leaseId), (event) => {
    if (event.event === "lease.expired") return LEASE_END_TEXT.expired;
    if (event.event !== "lease.released") return undefined;
    const reason = textField(event.payload, "reason");
    return reason !== undefined && Object.hasOwn(LEASE_END_TEXT, reason)
      ? LEASE_END_TEXT[reason]
      : undefined;
  });
}

const WORKER_REMOVED_TEXT: Readonly<Record<string, string>> = {
  operator: "An operator removed this worker.",
  retention: "The gateway forgot this worker after it was disconnected for too long.",
};

function workerRemovedOf(workerId: string): (event: ConsoleEvent) => string | undefined {
  return (event) => {
    if (event.event !== "worker.removed" || textField(event.payload, "workerId") !== workerId) {
      return undefined;
    }
    const reason = textField(event.payload, "reason");
    return reason === undefined ? undefined : WORKER_REMOVED_TEXT[reason];
  };
}

export function workerRemovedText(
  events: readonly ConsoleEvent[],
  workerId: string,
): string | undefined {
  return newest(events, workerRemovedOf(workerId));
}

// why: every `device.deleted` gets a reason before the console's gone words (the decision on #2649):
// the initiators the daemon documents have words of their own, any other says only that the device
// was deleted.
const DELETED_TEXT: Readonly<Record<string, string>> = {
  "baseline-remove": "The device was deleted because the baseline it was made from was removed.",
  "baseline-replaced":
    "The device was deleted because a newer version of its baseline replaced the one it was made from.",
  "baseline-save": "The device was deleted after a baseline was saved from it.",
  doctor: "The device was deleted because it was missing.",
  "lease-end": "The device was deleted when its lease ended.",
  nuke: "The device was deleted by nuke.",
};

function deletedText(initiator: string | undefined, physical: boolean): string {
  if (initiator === "operator") {
    return physical ? "An operator removed the device." : "An operator deleted the device.";
  }
  if (initiator === "quarantine" || initiator === "quarantine-coordinator") {
    return `The device was ${physical ? "unenrolled" : "deleted"} after its quarantine retries ran out.`;
  }
  const own =
    initiator !== undefined && Object.hasOwn(DELETED_TEXT, initiator)
      ? DELETED_TEXT[initiator]
      : undefined;
  return own ?? "The device was deleted.";
}

// why: on a gateway a `device.deleted` names the worker it was on; a single host's names none, since
// every event is the host's own, so one without a worker id is this worker's.
function deviceDeletedOf(
  workerId: string,
  deviceId: string,
): (event: ConsoleEvent) => string | undefined {
  return (event) => {
    if (event.event !== "device.deleted" || textField(event.payload, "deviceId") !== deviceId) {
      return undefined;
    }
    const named = workerIdOf(event);
    if (named !== undefined && named !== workerId) return undefined;
    const physical = (event.payload as { readonly physical?: unknown }).physical === true;
    return deletedText(textField(event.payload, "initiator"), physical);
  };
}

export function deviceDeletedText(
  events: readonly ConsoleEvent[],
  workerId: string,
  deviceId: string,
): string | undefined {
  return newest(events, deviceDeletedOf(workerId, deviceId));
}

// why: the first line of a driver's message is the sentence; the rest is its command output.
function firstLine(message: string | undefined): string | undefined {
  return message?.split(/\r?\n/, 1)[0];
}

// why: a request ends by being granted, or refused with a reason; a cancel is the one refusal that
// is no failure.
export function requestEndText(
  events: readonly ConsoleEvent[],
  requestId: string,
): string | undefined {
  return newest(events, (event) => {
    if (textField(event.payload, "requestId") !== requestId) return undefined;
    if (event.event === "lease.granted" || event.event === "request.granted") {
      return "Request granted.";
    }
    if (event.event !== "lease.rejected") return undefined;
    const reason = textField(event.payload, "reason");
    if (reason === "cancelled") return "Request cancelled.";
    const parts = [
      reason,
      textField(event.payload, "code"),
      firstLine(textField(event.payload, "message")),
    ].filter((part): part is string => part !== undefined);
    return parts.length === 0 ? "Request failed." : `Request failed: ${parts.join(" · ")}`;
  });
}

// why: the daemon keys an Inbox item by what it is about (`src/contract/inbox/inbox.ts`), so a
// cleared item's key still names the request, lease, worker or device whose end the events tell.
export function inboxEndText(key: string, events: readonly ConsoleEvent[]): string | undefined {
  const [first = "", second = "", third] = key.split("/");
  if (third === "waiting" && first === "request") return requestEndText(events, second);
  if (third === "ending" && first === "lease") return leaseEndText(events, second);
  const worker = workerRemovedOf(first);
  if (third === undefined) return newest(events, worker);
  const device = deviceDeletedOf(first, second);
  return newest(events, (event) => device(event) ?? worker(event));
}
