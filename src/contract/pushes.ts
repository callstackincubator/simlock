/**
 * why: server pushes (ADR 0003 §8). Three families, each with its correlation key required by
 * schema:
 *
 * - Request-scoped (`progress`, `started`, `output`, `component-progress`, `seed-progress`, `relay-head`): carries the
 *   originating request's frame id.
 * - Lease-scoped (`lease-lost`, `device-unhealthy`, `device-recovered`): carries the lease id,
 *   and goes to every live connection whose principal owns that lease (ADR 0004 §5 keeps
 *   these; they are facts about the device, not a liveness channel).
 * - Connection-scoped (`event`, which carries a subscription id).
 *
 * ADR 0004 removes the fourth kind: `lease.heartbeat` was a daemon-initiated liveness push,
 * and nothing replaces it -- a client-initiated `lease.renew` is the whole mechanism now.
 */
import { z } from "zod";

import { relayHeadersSchema } from "./relay.js";
import {
  eventEnvelopeSchema,
  imageTagSchema,
  leaseProgressSchema,
  platformSchema,
} from "./schemas.js";

/**
 * why: Per-kind schemas are intentionally not exported individually -- `PUSH_SCHEMAS` (below) is the
 * one public surface for these, keyed by wire push kind, which is how `ConnectionPushes`
 * (`src/daemon/server-pushes.ts`) consumes them (`parseOutput(logger, PUSH_SCHEMAS.progress,
 * ...)`). Frame ids are `string | number` on the wire (see `daemon-protocol`'s `RequestId`).
 */
const requestIdSchema = z.union([z.string(), z.number()]);

const progressPushSchema = z.object({
  requestId: requestIdSchema,
  progress: leaseProgressSchema,
});

/**
 * why: ADR 0005 §19a: one chunk of a running `device.exec` command's output, keyed by the
 * originating request's frame id exactly as `progress` is, so a connection with more than one
 * command in flight routes each chunk to its own call.
 *
 * Unless the caller asked for bytes (below), `chunk` is text, not a line and not a frame: it is
 * whatever the child wrote, decoded as UTF-8, forwarded the moment it arrives. Nothing joins,
 * splits, or buffers it -- ADR §19e says output is streamed and never buffered, so there is no
 * size cap and no last-line flush to wait for. A consumer that wants lines splits them itself.
 *
 * ADR 0108: a caller that asked for `output: "bytes"` gets `encoding: "base64"` and `chunk` is
 * the base64 of one read of the child's pipe. Bytes are opt-in, so the common case stays free of
 * a decode step and a text caller never sees base64.
 */
const outputPushSchema = z.union([
  z.object({
    requestId: requestIdSchema,
    stream: z.enum(["stdout", "stderr"]),
    // why: no length bound here: a chunk is one read of a pipe, and every transport that carries the push caps its line (the gateway's 8 MiB for a worker's frames), which is the bound.
    chunk: z.string(),
    encoding: z.undefined().optional(),
  }),
  z.object({
    requestId: requestIdSchema,
    stream: z.enum(["stdout", "stderr"]),
    // why: no length bound here, for the same reason as the text arm above.
    chunk: z.base64(),
    encoding: z.literal("base64"),
  }),
]);

/**
 * why: ADR 0005 §19a: a forwarded `device.exec`'s process now exists on the worker, keyed by the
 * originating request's frame id exactly as `output` is.
 *
 * This is the fact a transport needs to choose its response shape on, and it is the one fact a
 * gateway cannot infer. The worker already knows the moment -- its dispatcher spawns the child
 * and then calls `DispatchSession.onStarted`, after every failure that can happen before a
 * process exists (a refused verb, an unknown tool, an unowned lease, a daemon still starting)
 * and before any output. Directly against a worker that signal reaches the transport; across an
 * uplink it used to stop at the worker's edge, so the gateway guessed with a timer -- and a
 * refusal that arrived after the timer got a `200` with the error buried in the stream, where
 * §19a requires a `422`. Sending the fact removes the guess.
 *
 * Part of protocol 5, not an addition on top of it: 5 has never shipped, so nothing will ever
 * advertise 5 without this frame, and a peer older than 5 is `incompatible` by range (ADR 0005
 * §31) rather than a peer that merely stays quiet. There is no "never sends it" case to keep a
 * fallback for, which is why the gateway has exactly one path to this signal.
 */
const startedPushSchema = z.object({
  requestId: requestIdSchema,
});

/**
 * why: ADR 0010 §6: what a running `component.install` call hears, keyed by the originating
 * request's frame id exactly as `progress` is. `waiting` while another install on the platform
 * runs ahead of it; `downloading` once its own install runs, with `fraction` from 0 to 1 when
 * the platform's installer printed one.
 *
 * `workerId` names the worker the update came from. A gateway relaying
 * `worker.install-component` always sets it (ADR 0010 §7); a worker's own `component.install`
 * never does.
 */
const componentProgressPushSchema = z.object({
  requestId: requestIdSchema,
  workerId: z.string().min(1).max(128).optional(),
  progress: z.discriminatedUnion("stage", [
    z.object({ stage: z.literal("waiting") }),
    z.object({ stage: z.literal("downloading"), fraction: z.number().min(0).max(1).optional() }),
  ]),
});

/** One `component-progress` push's `progress`, as a `component.install` caller sees it. */
export type ComponentProgress = z.infer<typeof componentProgressPushSchema>["progress"];

/** why: ADR 0090 §4: what a running `seed.make` call hears, keyed by the originating request's frame id like `progress`; `kind` names the seed the call is about. */
const seedProgressSchema = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("making") }),
  z.object({
    stage: z.literal("waiting"),
    reason: z.enum(["settle-running", "memory-pressure", "disk-pressure", "capacity"]),
  }),
  z.object({ stage: z.literal("settling") }),
]);

/** One `seed-progress` push's `progress`, as a `seed.make` caller sees it. */
export type SeedProgress = z.infer<typeof seedProgressSchema>;

const seedProgressPushSchema = z.object({
  requestId: requestIdSchema,
  kind: z.object({
    platform: platformSchema,
    model: z.string().min(1).max(200),
    osVersion: z.string().min(1).max(64),
    imageTag: imageTagSchema.optional(),
  }),
  progress: seedProgressSchema,
});

/**
 * why: `status` is one a `Response` can carry (ADR 0026), so a worker cannot send an interim 1xx; keyed by the
 * `relay.request` call's frame id like `output`, so a connection with more than one relay routes each head to its own call.
 */
const relayHeadPushSchema = z.object({
  requestId: requestIdSchema,
  status: z.number().int().min(200).max(599),
  headers: relayHeadersSchema,
});

const leaseLostPushSchema = z.object({
  leaseId: z.string(),
  deviceId: z.string(),
  reason: z.string(),
});

const deviceUnhealthyPushSchema = z.object({
  leaseId: z.string(),
  deviceId: z.string(),
  reason: z.literal("crashed"),
});

const deviceRecoveredPushSchema = z.object({
  leaseId: z.string(),
  deviceId: z.string(),
  attempts: z.number(),
});

const eventPushSchema = z.object({
  subscriptionId: z.string(),
  event: eventEnvelopeSchema,
});

export const PUSH_SCHEMAS = {
  progress: progressPushSchema,
  output: outputPushSchema,
  started: startedPushSchema,
  "component-progress": componentProgressPushSchema,
  "seed-progress": seedProgressPushSchema,
  "relay-head": relayHeadPushSchema,
  "lease-lost": leaseLostPushSchema,
  "device-unhealthy": deviceUnhealthyPushSchema,
  "device-recovered": deviceRecoveredPushSchema,
  event: eventPushSchema,
} as const;
