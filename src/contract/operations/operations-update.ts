import { z } from "zod";
import { updateStatusOutputSchema } from "../auto-update-schemas.js";
import { defineOperation } from "../operation-definition.js";

// why: ADR 0125 §11 and I9: `pause`, `resume` and `now` answer what `status` answers, so a caller sees the change it made.
export const updateStatus = defineOperation({
  name: "update.status",
  role: "admin",
  effect: "read",
  input: z.object({}),
  output: updateStatusOutputSchema,
});

export const updatePause = defineOperation({
  name: "update.pause",
  role: "admin",
  effect: "write",
  input: z.object({}),
  output: updateStatusOutputSchema,
});

export const updateResume = defineOperation({
  name: "update.resume",
  role: "admin",
  effect: "write",
  input: z.object({}),
  output: updateStatusOutputSchema,
});

export const updateNow = defineOperation({
  name: "update.now",
  role: "admin",
  effect: "write",
  input: z.object({}),
  output: updateStatusOutputSchema,
});
