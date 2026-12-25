import { z } from "zod";

import { WORKER_ID_MAX } from "./device-schemas.js";

const AUTO_UPDATE_VERSION_MAX = 64;
const autoUpdateVersionSchema = z.string().max(AUTO_UPDATE_VERSION_MAX);
const AUTO_UPDATE_MESSAGE_MAX = 2000;
const autoUpdateTimestampSchema = z.number().int().min(0);

const autoUpdateSkipReasonSchema = z.enum([
  "unsupported-install",
  "shared-install",
  "resolve-failed",
  "database-newer",
  "not-verified",
  "failed-before",
  "busy",
  "fleet-window",
  "fleet-queue",
  "workers-behind",
]);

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
      reason: autoUpdateSkipReasonSchema,
      message: z.string().max(AUTO_UPDATE_MESSAGE_MAX),
      at: autoUpdateTimestampSchema,
    })
    .nullable(),
  paused: z.boolean(),
  halted: z
    .object({
      to: autoUpdateVersionSchema,
      workerId: z.string().max(WORKER_ID_MAX).nullable(),
      reason: z.enum(["worker-failed", "worker-unhealthy", "gateway-failed"]),
      message: z.string().max(AUTO_UPDATE_MESSAGE_MAX),
      at: autoUpdateTimestampSchema,
    })
    .nullable(),
});

export type AutoUpdateStatus = z.infer<typeof autoUpdateStatusSchema>;

const ROLLOUT_WORKERS_MAX = 10_000;
const ROLLOUT_LABEL_MAX = 128;

// why: I9: `ahead` is a worker on a release newer than the gateway's, which the rollout leaves alone.
const rolloutWorkerSchema = z.object({
  workerId: z.string().min(1).max(WORKER_ID_MAX),
  label: z.string().max(ROLLOUT_LABEL_MAX).optional(),
  version: autoUpdateVersionSchema,
  state: z.enum(["done", "held", "sent", "next", "skipped", "drained", "ahead"]),
  skipReason: autoUpdateSkipReasonSchema.optional(),
  leases: z.number().int().min(0).optional(),
  heldAt: autoUpdateTimestampSchema.optional(),
  sentAt: autoUpdateTimestampSchema.optional(),
});

export const updateStatusOutputSchema = z.object({
  autoUpdate: autoUpdateStatusSchema,
  rollout: z
    .object({
      to: autoUpdateVersionSchema,
      step: z.enum(["gateway", "canary", "workers", "halted", "paused", "done"]),
      workers: z.array(rolloutWorkerSchema).max(ROLLOUT_WORKERS_MAX),
      halted: autoUpdateStatusSchema.shape.halted,
    })
    .nullable(),
});

export type UpdateStatus = z.infer<typeof updateStatusOutputSchema>;
