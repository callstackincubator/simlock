import type { Identity } from "../auth/index.js";
import type { Platform } from "../contract/index.js";
import type { LeaseEndParticipant } from "../leasing/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Filesystem, TreeArchive } from "../ports/filesystem/index.js";
import type { IdGenerator } from "../ports/ids/index.js";
import type { Logger } from "../ports/logging/index.js";

/** why: the live grant a lease folder belongs to; `grantedAt` keeps two grants of one lease id apart. */
export interface LeaseFilesGrant {
  readonly id: string;
  readonly grantedAt: number;
  readonly platform: Platform;
}

/** why: the lease as the HTTP app resolved it, which a gateway's own handler reads further than a worker's. */
export interface LeaseFilesLease {
  readonly id: string;
  readonly deviceId: string;
  readonly workerId?: string;
  readonly workerLeaseId?: string;
}

export interface LeaseFilesLimits {
  readonly fileBytes: number;
  readonly leaseBytes: number;
  readonly silenceMs: number;
}

export interface LeaseFilesDeps {
  readonly filesystem: Filesystem;
  readonly archive: TreeArchive;
  readonly dataDirectory: string;
  // why: a function, so a threshold saved while the daemon runs (ADR 0099 §3) is the one the next upload meets.
  readonly diskPressureThreshold: () => number;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly idGenerator: IdGenerator;
  readonly findGrant: (leaseId: string) => LeaseFilesGrant | undefined;
  /** why: absent on a worker with no driver that copies into or out of an app; a push or a pull is then `APP_FILES_UNSUPPORTED`. */
  readonly appFiles?: LeaseAppFiles;
  /** why: for tests only; nothing in config sets it. */
  readonly limits?: LeaseFilesLimits;
}

/** why: the driver's copy into and out of an app, as the worker's composition hands it over for the lease's device; lease-files never sees a driver. */
export interface LeaseAppFiles {
  supports(grant: LeaseFilesGrant): boolean;
  write(
    grant: LeaseFilesGrant,
    request: { readonly app: string; readonly to: string; readonly archive: string },
    signal: AbortSignal,
  ): Promise<void>;
  read(
    grant: LeaseFilesGrant,
    request: {
      readonly app: string;
      readonly from: string;
      readonly archive: string;
      readonly onBytes: (total: number) => void;
    },
    signal: AbortSignal,
  ): Promise<void>;
}

/** why: what a put answers and a list holds: a folder's size is the sum of its files'. */
export interface LeaseFileEntry {
  readonly name: string;
  readonly size: number;
  readonly kind: "file" | "folder";
}

export interface LeaseFileView {
  readonly name: string;
  readonly size: number;
  read(range?: { readonly start: number; readonly end: number }): ReadableStream<Uint8Array>;
  close(): Promise<void>;
}

/** why: what a request does with the name: the file it names, the folder of that name as a tar stream, a copy of it into an app's container, or a copy of an app's container path into the lease's folder. */
export type LeaseFilesAction = "file" | "folder" | "push" | "pull";

export interface LeaseFiles {
  handle(
    request: Request,
    identity: Identity,
    lease: LeaseFilesLease,
    name: string | undefined,
    action?: LeaseFilesAction,
  ): Promise<Response>;
  /** why: the worker end of a gateway's relayed file request; the path names the worker's own lease id. */
  relayTarget(request: Request): Promise<Response>;
  folderOf(grant: LeaseFilesGrant): Promise<string>;
  openFile(grant: LeaseFilesGrant, name: string): Promise<LeaseFileView>;
  readonly leaseEnd: LeaseEndParticipant;
  sweep(liveGrants: readonly { readonly id: string; readonly grantedAt: number }[]): Promise<void>;
}
