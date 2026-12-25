import type { VerifyOptions } from "sigstore";

import type { CheckAnswer, CheckServer } from "../release-check.js";
import { checkStatement } from "./statement.js";

const REGISTRY = "https://registry.npmjs.org/-/npm/v1/attestations";
const REQUEST_LIMIT_MS = 5_000;
const BODY_LIMIT_BYTES = 4 * 1024 * 1024;
// why: with npm's own start it stays under the daemon's limit, so the answer can still say which server was waited for.
const LIMIT_MS = 15_000;

const RETRY = { retries: 2, minTimeout: 200, maxTimeout: 1_000 };

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

let asked: CheckServer = "npm";

async function statement(version: string) {
  const { default: fetch } = await import("make-fetch-happen");
  const response = await fetch(`${REGISTRY}/simlock@${encodeURIComponent(version)}`, {
    redirect: "manual",
    retry: RETRY,
    timeout: REQUEST_LIMIT_MS,
  });
  return { status: response.status, body: await textOf(response.body) };
}

async function textOf(body: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of body) {
    const part = Buffer.from(chunk);
    bytes += part.length;
    if (bytes > BODY_LIMIT_BYTES) throw new Error("the answer is too large");
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function verifier(signer: VerifyOptions) {
  asked = "sigstore";
  const { createVerifier } = await import("sigstore");
  return createVerifier({
    ...signer,
    retry: RETRY,
    timeout: REQUEST_LIMIT_MS,
    tufCachePath: required("SIMLOCK_RELEASE_CHECK_KEYS"),
  });
}

// why: only a code such as ECONNREFUSED goes on: the text of a failed request can hold a proxy's address with its login.
function problemOf(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(code)
    ? `did not answer (${code})`
    : "did not answer";
}

function finish(answer: CheckAnswer): void {
  process.stdout.write(`${JSON.stringify({ simlockReleaseCheck: answer })}\n`, () =>
    process.exit(0),
  );
}

setTimeout(
  () => finish({ result: "unavailable", server: asked, problem: "did not answer" }),
  LIMIT_MS,
);
try {
  finish(await checkStatement(required("SIMLOCK_RELEASE_CHECK"), { statement, verifier }));
} catch (error: unknown) {
  finish({ result: "unavailable", server: asked, problem: problemOf(error) });
}
