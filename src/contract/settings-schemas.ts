import { z } from "zod";

import { CONSOLE_URL_MAX_LENGTH } from "./console-url.js";

export const SETTINGS_ROWS_MAX = 1000;
export const SETTINGS_FILE_PROBLEM_MAX = 2000;

const settingKindSchema = z.enum(["boolean", "number", "string", "enum", "json"]);

// why: a value is any JSON the worker's own loader already validated, as `config.get` carries a module's section (`z.unknown()`; a recursive JSON schema overflows the OpenAPI writer); the answer holds at most `SETTINGS_ROWS_MAX` rows.
const settingsRowSchema = z.object({
  key: z.string().min(1).max(200),
  kind: settingKindSchema,
  values: z.array(z.string().max(200)).max(100).optional(),
  running: z.unknown().optional(),
  saved: z.unknown().optional(),
  default: z.unknown().optional(),
  inFile: z.boolean(),
  apply: z.enum(["live", "restart"]),
  secret: z.boolean(),
  set: z.boolean().optional(),
  machineOnly: z.boolean(),
  pending: z.boolean(),
});

export type SettingsRow = z.infer<typeof settingsRowSchema>;

export const settingsAnswerSchema = z.object({
  rows: z.array(settingsRowSchema).max(SETTINGS_ROWS_MAX),
  fileProblem: z.string().max(SETTINGS_FILE_PROBLEM_MAX).optional(),
  consoleUrl: z.string().max(CONSOLE_URL_MAX_LENGTH).nullable(),
});

export const SETTINGS_KEYS_MAX = 50;
export const SETTINGS_KEY_MAX = 200;
export const SETTINGS_REMOVED_MAX = 10;

const settingKeySchema = z.string().min(1).max(SETTINGS_KEY_MAX);

/** why: ADR 0099 §2: the dotted keys `config set` takes; `unset` is how `null` travels over HTTP. */
export const settingsSetInputSchema = z
  .object({
    // why: a record has no `.max()`; the refinement below holds its keys, with `unset`'s, to `SETTINGS_KEYS_MAX`.
    set: z.record(settingKeySchema, z.unknown()),
    unset: z.array(settingKeySchema).max(SETTINGS_KEYS_MAX),
  })
  .refine(
    (input) =>
      Object.keys(input.set).length + input.unset.length >= 1 &&
      Object.keys(input.set).length + input.unset.length <= SETTINGS_KEYS_MAX,
    { message: `A change names 1 to ${String(SETTINGS_KEYS_MAX)} keys` },
  );

// why: a record has no `.max()` on its size, so the refinement holds the body to 1 to `SETTINGS_KEYS_MAX` keys; each key is bounded by `settingKeySchema`.
export const settingsPatchBodySchema = z
  .record(settingKeySchema, z.unknown())
  .refine(
    (body) => Object.keys(body).length >= 1 && Object.keys(body).length <= SETTINGS_KEYS_MAX,
    {
      message: `The body names 1 to ${String(SETTINGS_KEYS_MAX)} keys`,
    },
  );

export const settingsSetOutputSchema = settingsAnswerSchema.extend({
  removed: z.array(settingKeySchema).max(SETTINGS_REMOVED_MAX),
});
