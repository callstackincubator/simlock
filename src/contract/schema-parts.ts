import { z } from "zod";

export const deviceModeSchema = z.enum(["slim", "full"]);

export const capabilityNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

/** why: ADR 0092: the tags of an enrolled phone are names of the same kind as a worker's. */
export const deviceTagsSchema = z.array(capabilityNameSchema).max(8);

export const leaseIdentitySchema = z.enum(["reusable", "fresh"]);

// why: \p{Cc} is exactly U+0000-U+001F and U+007F-U+009F, the spec's control characters.
export const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/gu;
