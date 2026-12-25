import { z } from "zod";

import { WORKER_ID_MAX } from "../contract/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import { isMissingPathError } from "../ports/filesystem/index.js";
import type { Logger } from "../ports/logging/index.js";
import { errorMessage } from "../shared/error-message/index.js";

const FILE = "auto-update.json";
const FILE_MODE = 0o600;

const versionSchema = z.string().max(64);
const stampSchema = z.object({
  from: versionSchema,
  to: versionSchema,
  at: z.number().int().min(0),
});

const haltedSchema = z.object({
  to: versionSchema,
  workerId: z.string().max(WORKER_ID_MAX).nullable(),
  reason: z.enum(["worker-failed", "worker-unhealthy", "gateway-failed"]),
  message: z.string().max(2000),
  at: z.number().int().min(0),
});

// why: S1 holds a gateway's keys too (#2449, #2451), so unknown keys are carried through every write.
const recordSchema = z.looseObject({
  pending: stampSchema.optional(),
  lastUpdate: stampSchema.optional(),
  // why: `notVerified` marks a release that never got as far as installing, as nobody could prove who built it (ADR 0147 §4); an older simlock drops the mark and still leaves the release alone.
  failed: stampSchema
    .extend({
      stage: z.enum(["installing", "restarting"]),
      notVerified: z.literal(true).optional(),
    })
    .optional(),
  // why: the gateway's rollout keys (#2449): a halt, the pause, the operator's `now` and the release whose `fleet.update-finished` went out.
  halted: haltedSchema.optional(),
  paused: z.literal(true).optional(),
  now: z.object({ at: z.number().int().min(0) }).optional(),
  announced: versionSchema.optional(),
});

export type AutoUpdateRecord = z.infer<typeof recordSchema>;

export interface AutoUpdateFile {
  read(): Promise<AutoUpdateRecord>;
  write(record: AutoUpdateRecord): Promise<void>;
}

export function createAutoUpdateFile(
  filesystem: Pick<Filesystem, "readFile" | "writeFileAtomic">,
  dataDirectory: string,
  logger: Logger,
): AutoUpdateFile {
  const path = `${dataDirectory}/${FILE}`;
  return {
    async read() {
      let contents: string;
      try {
        contents = await filesystem.readFile(path);
      } catch (error: unknown) {
        if (isMissingPathError(error)) return {};
        // why: a file that cannot be read is as good as none, and a start that threw here would never read S1 and so never run an automatic update.
        logger.warn("Could not read auto-update.json", { message: errorMessage(error) });
        return {};
      }
      try {
        return recordSchema.parse(JSON.parse(contents));
      } catch (error: unknown) {
        logger.warn("Could not read auto-update.json", { message: errorMessage(error) });
        return {};
      }
    },
    async write(record) {
      await filesystem.writeFileAtomic(path, JSON.stringify(record), { mode: FILE_MODE });
    },
  };
}
