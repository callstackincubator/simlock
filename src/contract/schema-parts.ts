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
