import { errors, type JWTPayload, jwtVerify } from "jose";

import type { Identity } from "../../identity.js";
import { proxyAuthSection } from "../../config/index.js";
import type { AuthStrategyDefinition, StrategyAnswer } from "../../strategy.js";
import { KeyCache, type KeySet, KeysUnavailableError } from "./key-cache.js";

const HEADER_MAX_LENGTH = 8 * 1024;
const SUB_MAX_LENGTH = 120;
const CLOCK_TOLERANCE_SECONDS = 60;
const EXPIRY_GRACE_MS = 60_000;
const BEARER_PREFIX = "Bearer ";
const TOKEN_PREFIX = "slk_";

type Reason =
  | "expired"
  | "wrong-issuer"
  | "wrong-audience"
  | "not-yet-valid"
  | "algorithm"
  | "unknown-key"
  | "bad-signature"
  | "keys-unavailable"
  | "malformed";

function credentialIn(headers: Headers, header: string): string | undefined {
  const value = headers.get(header);
  if (value === null) return undefined;
  if (header !== "authorization") return value.trim();
  if (!value.startsWith(BEARER_PREFIX)) return undefined;
  const secret = value.slice(BEARER_PREFIX.length).trim();
  return secret.startsWith(TOKEN_PREFIX) ? undefined : secret;
}

const CLAIM_REASONS: Readonly<Record<string, Reason>> = {
  iss: "wrong-issuer",
  aud: "wrong-audience",
  nbf: "not-yet-valid",
};

function reasonOf(error: unknown): Reason {
  if (error instanceof errors.JWTClaimValidationFailed) {
    return CLAIM_REASONS[error.claim] ?? "malformed";
  }
  const byClass: ReadonlyArray<readonly [new (...args: never[]) => Error, Reason]> = [
    [KeysUnavailableError, "keys-unavailable"],
    [errors.JWTExpired, "expired"],
    [errors.JOSEAlgNotAllowed, "algorithm"],
    [errors.JWKSNoMatchingKey, "unknown-key"],
    [errors.JWSSignatureVerificationFailed, "bad-signature"],
  ];
  return byClass.find(([type]) => error instanceof type)?.[1] ?? "malformed";
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function personOf(
  payload: JWTPayload,
  settings: { readonly issuer: string; readonly signOutUrl?: string | undefined },
): Identity | undefined {
  const { sub, email, exp } = payload;
  const person = nonEmpty(sub);
  const address = nonEmpty(email);
  if (person === undefined || address === undefined) return undefined;
  return {
    principal: `proxy:${settings.issuer}#${person}`,
    name: nonEmpty(payload["name"]) ?? address,
    role: "operator",
    via: "proxy",
    expiresAt: (exp ?? 0) * 1000 + EXPIRY_GRACE_MS,
    ambient: true,
    ...(settings.signOutUrl === undefined ? {} : { signOutUrl: settings.signOutUrl }),
  };
}

export const proxyStrategy: AuthStrategyDefinition = {
  name: "proxy",
  config: proxyAuthSection,
  enabled: (config) => config.proxyAuth !== undefined,
  create: (deps) => {
    const settings = deps.config.proxyAuth;
    if (settings === undefined) {
      throw new Error("The proxy strategy is created only when http.proxyAuth is set");
    }
    const header = settings.header.toLowerCase();
    const cache = new KeyCache({
      clock: deps.clock,
      fetcher: deps.keySetFetcher,
      url: settings.jwksUrl,
    });

    const refuse = (reason: Reason, detail: string): StrategyAnswer => {
      deps.logger.warn("Sign-in proxy identity refused", { reason, detail });
      return {
        kind: "rejected",
        message: `Sign-in proxy identity refused: ${reason}`,
        details: { reason },
      };
    };

    const verify = async (jwt: string, keySet: KeySet) =>
      jwtVerify(jwt, keySet, {
        algorithms: ["RS256", "ES256"],
        issuer: settings.issuer,
        audience: settings.audience,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        currentDate: new Date(deps.clock.now()),
        requiredClaims: ["exp"],
      });

    const verifyWithRefetch = async (jwt: string) => {
      const keySet = await cache.current();
      try {
        return await verify(jwt, keySet);
      } catch (error) {
        if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
        const fresh = await cache.refreshed();
        if (fresh === undefined) throw error;
        return verify(jwt, fresh);
      }
    };

    return {
      ...(settings.signInUrl === undefined ? {} : { signInUrl: settings.signInUrl }),
      authenticate: async ({ headers }) => {
        const jwt = credentialIn(headers, header);
        if (jwt === undefined) return { kind: "not-mine", sawCredential: false };
        if (jwt.length > HEADER_MAX_LENGTH) return refuse("malformed", "credential is over 8 KiB");

        let payload;
        try {
          ({ payload } = await verifyWithRefetch(jwt));
        } catch (error) {
          const detail = error instanceof Error ? error.message : "unknown error";
          return refuse(reasonOf(error), detail);
        }

        const { sub } = payload;
        if (typeof sub === "string" && sub.length > SUB_MAX_LENGTH) {
          return refuse("malformed", "sub is over 120 characters");
        }
        const identity = personOf(payload, settings);
        if (identity === undefined) return { kind: "not-mine", sawCredential: false };
        return { kind: "identified", identity };
      },
    };
  },
};
