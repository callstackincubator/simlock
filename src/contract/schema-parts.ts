import { z } from "zod";

/** why: the longest model name, alias or class default a catalog lists, and so the longest `model` a `component.install` may name. */
export const CATALOG_NAME_MAX = 256;

export const deviceModeSchema = z.enum(["slim", "full"]);

const CAPABILITY_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export const capabilityNameSchema = z.string().regex(CAPABILITY_NAME_PATTERN);

const DEVICE_TAGS_MAX = 8;

/**
 * why: ADR 0092 §3: the tags of an enrolled phone follow the rules of a worker's tags, with the
 * messages of the config validator, so one word reads the same in config and on `device tag`. The
 * module-name rule needs the worker's modules, so the daemon checks it.
 */
export const deviceTagsSchema = z
  .array(
    z
      .string()
      .regex(
        CAPABILITY_NAME_PATTERN,
        "a name of 1 to 32 lowercase letters, digits and hyphens that starts with a letter",
      ),
  )
  .max(DEVICE_TAGS_MAX, `at most ${String(DEVICE_TAGS_MAX)} names`)
  .superRefine((names, context) => {
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice !== undefined) {
      context.addIssue({ code: "custom", message: `each name once, "${twice}" is listed twice` });
    }
  });

export const leaseIdentitySchema = z.enum(["reusable", "fresh"]);

// why: \p{Cc} is exactly U+0000-U+001F and U+007F-U+009F, the spec's control characters.
export const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/gu;

const REASON_MAX = 500;

export const reasonSchema = z
  .string()
  .min(1)
  .max(REASON_MAX)
  .refine((text) => !/[\p{Cc}\u2028\u2029]/u.test(text));

/** why: brings any text within `reasonSchema`'s bounds, so an odd one cannot fail the whole status answer. */
export function boundedReason(text: string): string {
  let cut = text.replace(CONTROL_CHARACTERS, " ").trim().slice(0, REASON_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut === "" ? "unknown" : cut;
}

/**
 * why: whether a worker is connected to its gateway (#2821). The states are closed. The reasons are open
 * text, so a reader shows one it does not know; only an admin session gets one, as it can name a host.
 */
export const statusGatewaySchema = z.object({
  state: z.enum(["connected", "connecting", "refused", "unreachable", "incompatible"]),
  // why: no lower bound: a host whose clock is set before 1970 must still answer its gateway's first status call, or it never joins.
  since: z.number(),
  reason: reasonSchema.optional(),
});

export type StatusGateway = z.infer<typeof statusGatewaySchema>;
