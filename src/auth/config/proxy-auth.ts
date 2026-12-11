import { z } from "zod";

import type { AuthStrategyConfig } from "./types.js";

const SET_TOGETHER = "set with the other http.proxyAuth keys";

function required(message: string) {
  return {
    error: (issue: { input?: unknown }) => (issue.input === undefined ? SET_TOGETHER : message),
  };
}

function isKeyUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
}

function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

// why: the console replaces `{path}` in `signInUrl` with a person's page, so the template must be a web
// URL once a sample path is in.
function isWebUrlTemplate(value: string): boolean {
  return isWebUrl(value.split("{path}").join(encodeURIComponent("/leases/lease_1?tab=all")));
}

// why: each message is the text after "expected" in the config error, so core/config/config.ts prints it as written.
const proxyAuthSchema = z.object({
  header: z
    .string(required("an HTTP header name"))
    .regex(/^[A-Za-z0-9-]{1,64}$/, "an HTTP header name"),
  jwksUrl: z
    .string(required("an https:// URL, or http:// on 127.0.0.1, ::1 or localhost"))
    .refine(isKeyUrl, "an https:// URL, or http:// on 127.0.0.1, ::1 or localhost"),
  issuer: z
    .string(required("at most 128 characters"))
    .min(1, "a non-empty string")
    .max(128, "at most 128 characters"),
  audience: z
    .string(required("at most 512 characters"))
    .min(1, "a non-empty string")
    .max(512, "at most 512 characters"),
  signOutUrl: z
    .string({ error: "an http:// or https:// URL" })
    .refine(isWebUrl, "an http:// or https:// URL")
    .optional(),
  signInUrl: z
    .string({ error: "an http:// or https:// URL" })
    .max(2048, "an http:// or https:// URL of at most 2048 characters")
    .refine(isWebUrlTemplate, "an http:// or https:// URL")
    .optional(),
});

export const proxyAuthSection: AuthStrategyConfig = {
  key: "proxyAuth",
  schema: proxyAuthSchema,
  defaults: undefined,
};
