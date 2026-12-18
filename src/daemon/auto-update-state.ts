import { z } from "zod";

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

// why: S1 holds a gateway's keys too (#2449, #2451), so unknown keys are carried through every write.
const recordSchema = z.looseObject({
  pending: stampSchema.optional(),
  lastUpdate: stampSchema.optional(),
  failed: stampSchema.extend({ stage: z.enum(["installing", "restarting"]) }).optional(),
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
