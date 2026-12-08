import type { z } from "zod";

import type { OPERATIONS } from "../contract/operations/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { KeySetFetcher } from "../ports/keys/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { HandoverRecord } from "./handover-store.js";
import type { Identity } from "./identity.js";
import type { LiveLeases } from "./live-leases.js";
import type { TokenRecord } from "./tokens.js";

export type AuthConfig = z.infer<(typeof OPERATIONS)["config.get"]["output"]>["http"];

export interface AuthRequest {
  readonly headers: Headers;
}

export type StrategyAnswer =
  | { readonly kind: "identified"; readonly identity: Identity }
  | { readonly kind: "not-mine"; readonly sawCredential: boolean }
  | { readonly kind: "rejected"; readonly message: string; readonly details?: unknown }
  | { readonly kind: "forbidden"; readonly message: string };

export interface AuthStrategy {
  authenticate(request: AuthRequest): Promise<StrategyAnswer>;
  readonly signInUrl?: string;
}

export interface AuthDeps {
  readonly config: AuthConfig;
  readonly tokens: {
    verify(secret: string): Promise<TokenRecord | undefined>;
    byId(id: string): Promise<TokenRecord | undefined>;
  };
  readonly handovers: {
    verify(secret: string): Promise<HandoverRecord | undefined>;
    remove(id: string): Promise<void>;
  };
  readonly liveLeases: LiveLeases;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly keySetFetcher: KeySetFetcher;
}

export interface AuthStrategyDefinition {
  readonly name: string;
  readonly config?: {
    readonly key: string;
    readonly schema: z.ZodType;
    readonly defaults: unknown;
  };
  enabled(config: AuthConfig): boolean;
  create(deps: AuthDeps): AuthStrategy;
}

export class AuthError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AuthError";
  }
}
