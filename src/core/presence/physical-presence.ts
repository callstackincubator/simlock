import type {
  AbsentReason,
  Driver,
  EnrolledPhysical,
  PresentPhysical,
} from "../../driver-api/index.js";

export type PhysicalRead =
  | { readonly present: true; readonly osVersion?: string }
  | { readonly present: false; readonly reason: AbsentReason };

export type LatestPresence =
  | { readonly present: true }
  | { readonly present: false; readonly reason: AbsentReason };

/** why: every presence read goes through this module, so the one place that remembers the last
 * answer per device is here; the worker view reports it as `presence` (ADR 0022). */
const latest = new Map<string, LatestPresence>();

export function latestPresence(driverDeviceId: string): LatestPresence | undefined {
  return latest.get(driverDeviceId);
}

/** why: an enrollment has just read the phone and found it attached, so what an earlier daemon in this process, or an earlier enrollment, left under its ID no longer describes it. No read yet counts as present. */
export function forgetPresence(driverDeviceId: string): void {
  latest.delete(driverDeviceId);
}

function remember(answer: ReadonlyMap<string, PhysicalRead>): void {
  for (const [id, read] of answer) {
    latest.set(id, read.present ? { present: true } : { present: false, reason: read.reason });
  }
}

function reads(
  enrolled: readonly EnrolledRead[],
  entries: readonly PresentPhysical[],
): ReadonlyMap<string, PhysicalRead> {
  const answer = new Map<string, PhysicalRead>(
    enrolled.map(({ driverDeviceId }) => [
      driverDeviceId,
      { present: false, reason: "not-present" },
    ]),
  );
  for (const entry of entries) {
    if (!answer.has(entry.driverDeviceId)) continue;
    answer.set(
      entry.driverDeviceId,
      entry.present
        ? {
            present: true,
            ...(entry.osVersion === undefined ? {} : { osVersion: entry.osVersion }),
          }
        : { present: false, reason: entry.reason ?? "not-present" },
    );
  }
  return answer;
}

/** why: a caller may hand over whole records, whose spec names the phone's backend. */
type EnrolledRead = EnrolledPhysical & {
  readonly spec?: { readonly backend?: string | undefined };
};

/** why: a caller may hand over whole records; the driver is told only the ID, the hardware serial and the backend the record names (ADR 0131 I8), so every enrolled phone is asked about by the backend that serves it. */
function asked(enrolled: readonly EnrolledRead[]): EnrolledPhysical[] {
  return enrolled.map(({ driverDeviceId, hardwareSerial, spec }) => ({
    driverDeviceId,
    ...(hardwareSerial === undefined ? {} : { hardwareSerial }),
    ...(spec?.backend === undefined ? {} : { backend: spec.backend }),
  }));
}

export async function readPhysicalPresenceDetail(
  driver: Pick<Driver, "listPresentPhysical">,
  enrolled: readonly EnrolledRead[],
): Promise<ReadonlyMap<string, PhysicalRead>> {
  const answer = reads(enrolled, await driver.listPresentPhysical(asked(enrolled)));
  remember(answer);
  return answer;
}

export async function readPhysicalPresence(
  driver: Pick<Driver, "listPresentPhysical">,
  enrolled: readonly EnrolledRead[],
): Promise<ReadonlyMap<string, boolean>> {
  const answer = reads(enrolled, await driver.listPresentPhysical(asked(enrolled)));
  remember(answer);
  return new Map([...answer].map(([id, read]) => [id, read.present]));
}
