import { type Fetch, RequestTimeoutError, send } from "./api";

export type SignInOutcome =
  | { readonly kind: "signed-in" }
  | { readonly kind: "unknown-token" }
  | { readonly kind: "expired-token"; readonly message: string }
  | { readonly kind: "not-operator" }
  | { readonly kind: "starting" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "failed"; readonly status: number };

const TOKEN_SHAPE = /^[\x21-\x7e]+$/;

// why: a timeout on the second request while the first answered means the daemon is still starting:
// its reads wait until it is ready.
export async function checkToken(token: string, fetch: Fetch): Promise<SignInOutcome> {
  // why: a token is printable ASCII; anything else, such as a "…" copied from a document, cannot be
  // one the daemon issued and cannot go in a header either: `fetch` would refuse it with the same
  // error as a network failure, and the screen would wrongly say the daemon is down.
  if (!TOKEN_SHAPE.test(token)) return { kind: "unknown-token" };
  try {
    const up = await send("/v1/healthz", { fetch }, async (response) => response.ok);
    if (!up) return { kind: "unreachable" };
  } catch {
    return { kind: "unreachable" };
  }
  let answer: { readonly status: number; readonly expired: string | undefined };
  try {
    answer = await send("/v1/workers", { fetch, token }, async (response) => ({
      expired: response.status === 401 ? await expiredMessage(response) : undefined,
      status: response.status,
    }));
  } catch (error: unknown) {
    return { kind: error instanceof RequestTimeoutError ? "starting" : "unreachable" };
  }
  const { expired, status } = answer;
  if (status === 200) return { kind: "signed-in" };
  if (status === 401) {
    return expired === undefined
      ? { kind: "unknown-token" }
      : { kind: "expired-token", message: expired };
  }
  if (status === 403) return { kind: "not-operator" };
  return { kind: "failed", status };
}

// why: an expired token is the one 401 the daemon words for the person (`Token <id> expired at <time>`, src/auth/strategies/token/index.ts); the token was real, so "does not know that token" would mislead. Any other 401 body, or none, is an unknown token.
async function expiredMessage(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { error?: { message?: unknown } };
    const message = body.error?.message;
    return typeof message === "string" && /^Token \S+ expired at /.test(message)
      ? message
      : undefined;
  } catch {
    return undefined;
  }
}

export function refusalMessage(outcome: Exclude<SignInOutcome, { kind: "signed-in" }>): string {
  switch (outcome.kind) {
    case "unknown-token":
      return "This daemon does not know that token.";
    case "expired-token":
      return outcome.message;
    case "not-operator":
      return "That token is real, but the console needs an operator or viewer token.";
    case "starting":
      return "The daemon is starting. Try again in a moment.";
    case "unreachable":
      return "The daemon cannot be reached.";
    case "failed":
      return `The daemon answered with an error (HTTP ${outcome.status}).`;
  }
}
