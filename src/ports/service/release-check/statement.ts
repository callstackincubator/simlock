import type { VerifyOptions } from "sigstore";

import type { CheckAnswer } from "../release-check.js";

const PROVENANCE = "https://slsa.dev/provenance/v1";
const ENVELOPE_TYPE = "application/vnd.in-toto+json";
const WORKFLOW =
  "https://github.com/callstackincubator/simlock/.github/workflows/release.yml@refs/heads/main";
const SHA512 = /^[0-9a-f]{128}$/;

interface Verifier {
  verify(bundle: unknown): unknown;
}

interface CheckServers {
  /** why: rejects when npm's registry could not be asked. */
  readonly statement: (
    version: string,
  ) => Promise<{ readonly status: number; readonly body: string }>;
  /** why: rejects when sigstore's keys could not be fetched or are not what they should be. */
  readonly verifier: (signer: VerifyOptions) => Promise<Verifier>;
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// why: the library compares the raw DER of a certificate field, which for this one is a UTF8String shorter than 128 bytes: its tag, its length, its text.
function derText(text: string): string {
  return `\u000c${String.fromCharCode(text.length)}${text}`;
}

/** why: ADR 0147 §1. The library reads the identity as a pattern, so ours is escaped and anchored. The identity names the workflow file that signed, also when another repository or workflow calls it, so the workflow that was started is compared too: the last field, which holds its repository, file and branch. */
const SIGNER: VerifyOptions = {
  certificateIdentityURI: `^${escaped(WORKFLOW)}$`,
  certificateIssuer: "https://token.actions.githubusercontent.com",
  certificateOIDs: { "1.3.6.1.4.1.57264.1.18": derText(WORKFLOW) },
};

type Plain = Readonly<Record<string, unknown>>;

function plain(value: unknown): Plain {
  return typeof value === "object" && value !== null ? (value as Plain) : {};
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function provenanceIn(body: string): readonly unknown[] | undefined {
  const { attestations } = plain(parsed(body));
  if (!Array.isArray(attestations)) return undefined;
  return attestations
    .filter((entry: unknown) => plain(entry).predicateType === PROVENANCE)
    .map((entry: unknown) => plain(entry).bundle);
}

interface Envelope {
  readonly bundle: unknown;
  readonly payload: string;
}

// why: the library verifies one content of a bundle and says nothing of another beside it, so only the envelope read here is handed to it, and only when its base64 has one reading.
function envelopeOf(given: unknown): Envelope | undefined {
  const { dsseEnvelope, mediaType, verificationMaterial } = plain(given);
  const { payload, payloadType, signatures } = plain(dsseEnvelope);
  if (typeof payload !== "string" || payloadType !== ENVELOPE_TYPE) return undefined;
  const bytes = Buffer.from(payload, "base64");
  if (bytes.toString("base64") !== payload) return undefined;
  return {
    bundle: {
      mediaType,
      verificationMaterial,
      dsseEnvelope: { payload, payloadType, signatures },
    },
    payload: bytes.toString("utf8"),
  };
}

function hashFor(version: string, payload: string): string | undefined {
  const { predicateType, subject } = plain(parsed(payload));
  if (predicateType !== PROVENANCE || !Array.isArray(subject) || subject.length !== 1) {
    return undefined;
  }
  const { digest, name } = plain(subject[0]);
  const { sha512 } = plain(digest);
  if (name !== `pkg:npm/simlock@${version}`) return undefined;
  return typeof sha512 === "string" && SHA512.test(sha512) ? sha512 : undefined;
}

function read(given: unknown, version: string, verifier: Verifier): CheckAnswer {
  const envelope = envelopeOf(given);
  if (envelope === undefined) return { result: "not-verified", reason: "unreadable" };
  try {
    verifier.verify(envelope.bundle);
  } catch {
    // why: the keys were read by now, so whatever the library refuses is the statement's fault.
    return { result: "not-verified", reason: "signer" };
  }
  const sha512 = hashFor(version, envelope.payload);
  return sha512 === undefined
    ? { result: "not-verified", reason: "other-package" }
    : { result: "verified", version, sha512 };
}

/** why: ADR 0147 §1 and §4: only a statement that is there and wrong, or that npm says is not there, is `not-verified`; everything that kept it from being read is `unavailable`. A rejection of either server is the caller's to name. */
export async function checkStatement(version: string, servers: CheckServers): Promise<CheckAnswer> {
  const { body, status } = await servers.statement(version);
  // why: a proxy that refuses the way to npm may answer 404 in its place, so only npm's own words for it say there is no statement.
  if (status === 404 && plain(parsed(body)).error === "Not found") {
    return { result: "not-verified", reason: "missing" };
  }
  if (status !== 200) {
    return { result: "unavailable", server: "npm", problem: `answered ${String(status)}` };
  }
  const bundles = provenanceIn(body);
  if (bundles === undefined) {
    return { result: "unavailable", server: "npm", problem: "answered something else" };
  }
  let answer: CheckAnswer = { result: "not-verified", reason: "missing" };
  if (bundles.length === 0) return answer;
  const verifier = await servers.verifier(SIGNER);
  for (const bundle of bundles) {
    answer = read(bundle, version, verifier);
    if (answer.result === "verified") return answer;
  }
  return answer;
}
