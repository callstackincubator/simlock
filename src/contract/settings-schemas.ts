import { z } from "zod";

import { CONSOLE_URL_MAX_LENGTH } from "./console-url.js";

export const SETTINGS_ROWS_MAX = 1000;
export const SETTINGS_FILE_PROBLEM_MAX = 2000;

export const settingKindSchema = z.enum(["boolean", "number", "string", "enum", "json"]);

// why: a value is any JSON the worker's own loader already validated, as `config.get` carries a module's section (`z.unknown()`; a recursive JSON schema overflows the OpenAPI writer); the answer holds at most `SETTINGS_ROWS_MAX` rows.
export const settingsRowSchema = z.object({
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
