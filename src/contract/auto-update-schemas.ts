import { z } from "zod";

const AUTO_UPDATE_VERSION_MAX = 64;
const autoUpdateVersionSchema = z.string().max(AUTO_UPDATE_VERSION_MAX);
const AUTO_UPDATE_MESSAGE_MAX = 2000;
const autoUpdateTimestampSchema = z.number().int().min(0);

/** why: ADR 0125 §6 and I4: optional where it is read, because a gateway parses a worker one release older, whose `status.get` has none. */
export const autoUpdateStatusSchema = z.object({
  policy: z.enum(["off", "latest", "patch"]),
  window: z.string().max(11).nullable(),
  minAgeMs: z.number().int().min(0),
  managedBy: z.literal("gateway").nullable(),
  lastUpdate: z
    .object({
      from: autoUpdateVersionSchema,
      to: autoUpdateVersionSchema,
      at: autoUpdateTimestampSchema,
    })
    .nullable(),
  lastSkip: z
    .object({
      to: autoUpdateVersionSchema.nullable(),
      reason: z.enum([
        "unsupported-install",
        "shared-install",
        "resolve-failed",
        "failed-before",
        "busy",
        "fleet-window",
        "fleet-queue",
        "workers-behind",
      ]),
      message: z.string().max(AUTO_UPDATE_MESSAGE_MAX),
      at: autoUpdateTimestampSchema,
    })
    .nullable(),
  paused: z.boolean(),
  halted: z
    .object({
      to: autoUpdateVersionSchema,
      workerId: z.string().max(AUTO_UPDATE_VERSION_MAX).nullable(),
      reason: z.enum(["worker-failed", "worker-unhealthy", "gateway-failed"]),
      message: z.string().max(AUTO_UPDATE_MESSAGE_MAX),
      at: autoUpdateTimestampSchema,
    })
    .nullable(),
});

export type AutoUpdateStatus = z.infer<typeof autoUpdateStatusSchema>;
