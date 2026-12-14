import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

import { RequestCancelledError, RequesterAlreadyLeasedError } from "../leasing/errors/index.js";
import { DispatchError } from "../dispatch/index.js";
import {
  CODES_WITH_DECLARED_DETAILS,
  ERROR_TABLE,
  type SimlockErrorCode,
} from "../contract/errors/index.js";

// why: every status this frontend ever answers with, which keeps `mapError` exhaustive by
// construction. 501 is `UNSUPPORTED_IN_GATEWAY_MODE`'s (ADR 0005 §34) and
// `UNSUPPORTED_IN_WORKER_MODE`'s (ADR 0012 §2): the request was well-formed and the daemon is
// healthy, this daemon's mode simply does not implement that operation. 504 is `EXEC_TIMEOUT`'s
// (ADR 0005 §19e): a `device.exec` command the daemon killed for outrunning `exec.timeoutMs` is the
// one case where what this frontend was waiting on never finished, which is exactly what a gateway
// timeout says. 405, 415 and 502 are answered only by the screen stream mount, which returns its own
// response rather than raising an error for `errorResponse` -- a stream cannot refuse one once it has
// begun, so it refuses with a status while the answer is still a status: 405 for a stream asked to be
// written, 415 for a device that can never produce a picture, 502 for a worker that answered "200" to
// its gateway with no picture at all.
export type HttpStatus =
  | 400
  | 401
  | 403
  | 404
  | 405
  | 408
  | 409
  | 413
  | 415
  | 422
  | 500
  | 501
  | 502
  | 503
  | 504;

/**
 * Uniform `{status, code}` pair a route or middleware raises directly (auth, ownership,
 * validation, not-found on gateway-owned resources like lease requests). Thrown core errors
 * are mapped separately by `mapError` -- this class is for facts only the HTTP layer knows.
 *
 * `UNKNOWN_LEASE_REQUEST`, `REQUEST_NOT_CANCELLABLE`, and
 * `REQUEST_CANCELLED` (below) are gateway-local codes with no row in the contract's closed
 * `SimlockErrorCode` union (`src/contract/errors/errors.ts`) -- ADR §7's "a code the client does not
 * know wraps as `UNKNOWN_DAEMON_ERROR`" applies here: a typed client built against the contract
 * cannot narrow on any of these three today, only on the raw string inside
 * `UNKNOWN_DAEMON_ERROR`'s `details`. See the known gaps in https://github.com/callstackincubator/simlock/blob/main/src/http/AGENTS.md.
 */
export class HttpApiError extends Error {
  constructor(
    readonly status: HttpStatus,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpApiError";
  }
}

export function forbidden(message: string): HttpApiError {
  return new HttpApiError(403, "FORBIDDEN", message);
}

export function badRequest(message: string): HttpApiError {
  return new HttpApiError(400, "BAD_REQUEST", message);
}

/** Gateway-local code for "no such lease-*request* resource" (`POST /v1/lease-requests`, ADR
 * §11). The request itself is core state since #72, but no contract operation reads one by id,
 * so its not-found answer stays HTTP's own. Deliberately **not** `UNKNOWN_REQUEST` -- that code
 * is the contract's (`src/contract/errors/errors.ts`), meaning "unknown operation name" at 400
 * (`DispatchError` in `dispatcher.ts`, thrown for a request naming an operation the dispatcher
 * has no handler for). Reusing it here for a different resource at a different status (404)
 * meant a client branching on `error.code` alone could not tell "no such request id" from "no
 * such operation" -- ADR §7 makes codes contract, not message text (S8). `UNKNOWN_LEASE_REQUEST`
 * is outside the contract's closed union like `REQUEST_NOT_CANCELLABLE`/
 * `REQUEST_CANCELLED` below; see the known gaps in https://github.com/callstackincubator/simlock/blob/main/src/http/AGENTS.md. */
export function unknownRequest(id: string): HttpApiError {
  return new HttpApiError(404, "UNKNOWN_LEASE_REQUEST", `Unknown lease request: ${id}`);
}

export function unknownLease(id: string): HttpApiError {
  return new HttpApiError(404, "UNKNOWN_LEASE", `Unknown lease: ${id}`);
}

export function requestNotCancellable(
  message: string,
  extra?: Record<string, unknown>,
): HttpApiError {
  return new HttpApiError(409, "REQUEST_NOT_CANCELLABLE", message, extra);
}

/** why: No core signal carries a better estimate; a fixed value is honest about that. */
export const NO_CAPACITY_RETRY_AFTER_SECONDS = 5;

/** why: turns a thrown error into its contract code. The daemon composes it (`daemon/error-code.ts`) and hands it in, because the error classes it knows live in modules HTTP does not import. */
export type ErrorClassifier = (error: unknown) => SimlockErrorCode | undefined;

export interface MappedError {
  readonly status: HttpStatus;
  readonly code: string;
  readonly message: string;
  readonly extra?: Record<string, unknown>;
}

/** why: `DispatchError`'s code is a runtime string, trusted but not verified, so a code missing
 * from the table degrades to `INTERNAL` instead of indexing to `undefined` and throwing. */
function tableEntry(code: SimlockErrorCode): (typeof ERROR_TABLE)[SimlockErrorCode] {
  return (
    (ERROR_TABLE as Record<string, (typeof ERROR_TABLE)[SimlockErrorCode]>)[code] ??
    ERROR_TABLE.INTERNAL
  );
}

/**
 * why: Maps a thrown error to the response shape the issue's error table specifies. Never echoes
 * a stack trace; an error this function doesn't recognize collapses to 500 `INTERNAL` with a
 * generic message rather than leaking implementation detail into the response body.
 *
 * ADR 0003 §7: "CLI exit codes and HTTP status codes are columns of the same error table, not
 * second mappings." `classifyError` (shared with the socket transport's `errorCode` in
 * `daemon/server.ts`) is the one place that turns a thrown error into a `SimlockErrorCode`; this
 * function's own job is only to read `ERROR_TABLE`'s `httpStatus` column for whatever code comes
 * back -- never a second, HTTP-only guess. Review finding B5: before `classifyError` existed,
 * this function had its own hand-written `instanceof` chain for the core domain errors, and it
 * silently drifted from the socket transport's -- `InsufficientDiskSpaceError`,
 * `LicenseNotAcceptedError`, a startup-convergence failure, and doctor/nuke unavailability all
 * fell through to `INTERNAL` here while the socket reported the real code.
 */
export function mapError(error: unknown, classifyError: ErrorClassifier): MappedError {
  const fromLibrary = libraryRefusal(error);
  if (fromLibrary !== undefined) return mapError(fromLibrary, classifyError);
  if (error instanceof HttpApiError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      ...(error.extra === undefined ? {} : { extra: error.extra }),
    };
  }
  // why: Never sent over the wire (see `src/leasing/wait-queue.ts`) and has no `ERROR_TABLE` row of its own --
  // the tracker consumes it internally and turns it into a terminal request state, so this is
  // purely defensive: map it rather than falling through to a generic `INTERNAL` if that
  // invariant is ever wrong.
  if (error instanceof RequestCancelledError) {
    return { status: 500, code: "REQUEST_CANCELLED", message: error.message };
  }
  const code = classifyError(error) ?? "INTERNAL";
  const recognized = code !== "INTERNAL" || error instanceof DispatchError;
  const entry = tableEntry(code);
  const extra =
    error instanceof RequesterAlreadyLeasedError && error.existingLeaseId !== undefined
      ? { existingLeaseId: error.existingLeaseId }
      : // ADR 0003 §7: `details` are contract, message text is not -- so a `DispatchError`
        // carrying them (`WORKER_CONNECTED`'s `workerId`,
        // `UNSUPPORTED_IN_GATEWAY_MODE`'s `operation`) puts them in the response body, where a
        // client can branch on them instead of parsing prose. Hardening: gated on `code` being
        // one `ErrorDetailsMap` actually declares a shape for, not merely on `.details` being
        // object-shaped -- `DispatchError.details` is `unknown`, so nothing before this stopped
        // a handler from attaching an object to a code the contract says carries none.
        CODES_WITH_DECLARED_DETAILS.has(code) && isDetailsObject(error)
        ? error.details
        : undefined;
  return {
    status: entry.httpStatus as HttpStatus,
    code: entry.code,
    message: recognized && error instanceof Error ? error.message : "Internal error",
    ...(extra === undefined ? {} : { extra }),
  };
}

// why: Hono's validator raises an `HTTPException` for a body it cannot read, which would map to 500 `INTERNAL`.
function libraryRefusal(error: unknown): HttpApiError | undefined {
  if (!(error instanceof HTTPException)) return undefined;
  if (error.status === 415) {
    return new HttpApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }
  return error.status === 400 && error.message === "Malformed JSON in request body"
    ? badRequest("Invalid JSON body")
    : undefined;
}

function isDetailsObject(error: unknown): error is DispatchError & {
  readonly details: Record<string, unknown>;
} {
  return (
    error instanceof DispatchError &&
    typeof error.details === "object" &&
    error.details !== null &&
    !Array.isArray(error.details)
  );
}

export function errorResponse(c: Context, error: unknown): Response {
  const mapped = mapError(error, c.get("classifyError") as ErrorClassifier);
  // why: the request log step reads the code here, so it never reads a body, which on a gateway may stream from a worker.
  c.set("errorCode", mapped.code);
  const response = c.json(
    { error: { code: mapped.code, message: mapped.message, ...mapped.extra } },
    mapped.status,
  );
  if (mapped.code === "NO_CAPACITY") {
    response.headers.set("Retry-After", String(NO_CAPACITY_RETRY_AFTER_SECONDS));
  }
  return response;
}
