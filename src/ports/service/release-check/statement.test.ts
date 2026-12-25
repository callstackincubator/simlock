import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { createVerifier } from "sigstore";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checkStatement } from "./statement.js";

const PROVENANCE = "https://slsa.dev/provenance/v1";
const PUBLISH = "https://github.com/npm/attestation/tree/main/specs/publish/v0.1";

const fixture = (name: string): string =>
  readFileSync(
    fileURLToPath(
      new URL(`../../../test-support/fixtures/release-statements/${name}`, import.meta.url),
    ),
    "utf8",
  );

interface Bundle {
  readonly mediaType: string;
  readonly verificationMaterial: Record<string, unknown>;
  readonly dsseEnvelope: {
    readonly payload: string;
    readonly payloadType: string;
    readonly signatures: readonly { readonly sig: string }[];
  };
}

const signed = JSON.parse(fixture("signed-by-others.json")) as {
  readonly version: string;
  readonly sha512: string;
  readonly trustedRoot: unknown;
  readonly statements: Readonly<Record<string, Bundle>>;
};
const OURS = "our release workflow on main";
const ours = signed.statements[OURS] as Bundle;
const other = signed.statements["another workflow"] as Bundle;

// why: the library takes its keys from the network alone; the call that fetches them is the one thing replaced here, in the copy the library itself loads.
const library = createRequire(realpathSync(createRequire(import.meta.url).resolve("sigstore")));
const tuf = library("@sigstore/tuf") as { getTrustedRoot: () => Promise<unknown> };
const { TrustedRoot } = library("@sigstore/protobuf-specs") as {
  TrustedRoot: { fromJSON(value: unknown): unknown };
};

function check(
  version: string,
  body: string,
  { keys = signed.trustedRoot, status = 200 }: { keys?: unknown; status?: number } = {},
) {
  vi.spyOn(tuf, "getTrustedRoot").mockResolvedValue(TrustedRoot.fromJSON(keys));
  return checkStatement(version, {
    statement: async () => ({ status, body }),
    verifier: createVerifier,
  });
}

const answer = (...bundles: readonly unknown[]): string =>
  JSON.stringify({
    attestations: bundles.map((bundle) => ({ predicateType: PROVENANCE, bundle })),
  });

const refused = (reason: string) => ({ result: "not-verified", reason });
const accepted = { result: "verified", version: signed.version, sha512: signed.sha512 };

afterEach(() => {
  vi.restoreAllMocks();
});

// why: which of the two errors an answer becomes, and which signer is ours, are pure logic with many cases, and losing one installs a stranger's release.
describe("checkStatement", () => {
  it("accepts npm's real answers for 0.5.0 and 0.12.0 with the hash each names, and refuses the same answer for another version", async () => {
    const keys = JSON.parse(fixture("trusted-root.json")) as unknown;
    const hashes = { "0.5.0": /^bcd03db7090bb2ac/, "0.12.0": /^2c9751aa6fcf3ee8/ };
    for (const [version, sha512] of Object.entries(hashes)) {
      const body = fixture(`${version}.json`);
      expect(await check(version, body, { keys })).toEqual({
        result: "verified",
        version,
        sha512: expect.stringMatching(sha512),
      });
      expect(await check("0.13.0", body, { keys })).toEqual(refused("other-package"));
    }
  });

  it("accepts only our release workflow on main, started by itself and signed in by GitHub, and only for this one package", async () => {
    const results = Object.fromEntries(
      await Promise.all(
        Object.entries(signed.statements).map(async ([name, bundle]) => [
          name,
          await check(signed.version, answer(bundle)),
        ]),
      ),
    ) as Record<string, unknown>;
    const about = ["another kind of statement", "another package", "a package beside ours"]
      .concat("no SHA-512")
      .map((what) => `our workflow, ${what}`);
    expect(Object.keys(results).length).toBeGreaterThan(20);
    expect(results).toEqual(
      Object.fromEntries(
        Object.keys(signed.statements).map((name) => {
          if (name === OURS) return [name, accepted];
          return [name, refused(about.includes(name) ? "other-package" : "signer")];
        }),
      ),
    );
  });

  it("refuses our statement once its signature, its text, its certificate or its log entry is changed, or its keys are others", async () => {
    const { dsseEnvelope: envelope, verificationMaterial: material } = ours;
    const text = Buffer.from(envelope.payload, "base64")
      .toString()
      .replace(signed.sha512, "cd".repeat(64));
    const changed: Record<string, Bundle> = {
      signature: {
        ...ours,
        dsseEnvelope: { ...envelope, signatures: other.dsseEnvelope.signatures },
      },
      text: {
        ...ours,
        dsseEnvelope: { ...envelope, payload: Buffer.from(text).toString("base64") },
      },
      certificate: {
        ...ours,
        verificationMaterial: {
          ...material,
          certificate: other.verificationMaterial.certificate,
        },
      },
      "log entry": {
        ...ours,
        verificationMaterial: {
          ...material,
          tlogEntries: other.verificationMaterial.tlogEntries,
        },
      },
      "no log entry": { ...ours, verificationMaterial: { ...material, tlogEntries: [] } },
    };
    expect(await check(signed.version, answer(ours))).toEqual(accepted);
    for (const [what, bundle] of Object.entries(changed)) {
      expect(await check(signed.version, answer(bundle)), what).toEqual(refused("signer"));
    }
    const keys = JSON.parse(fixture("trusted-root.json")) as unknown;
    expect(await check(signed.version, answer(ours), { keys })).toEqual(refused("signer"));
  });

  it("reads only the text that was verified: another signed content beside it, or base64 with a second reading, is refused", async () => {
    const forged = Buffer.from(
      Buffer.from(ours.dsseEnvelope.payload, "base64")
        .toString()
        .replace(signed.sha512, "cd".repeat(64)),
    ).toString("base64");
    const beside = {
      ...ours,
      messageSignature: {
        messageDigest: { algorithm: "SHA2_256", digest: "" },
        signature: ours.dsseEnvelope.signatures[0]?.sig,
      },
      dsseEnvelope: { ...ours.dsseEnvelope, payload: forged },
    };
    expect(await check(signed.version, answer(beside))).toEqual(refused("signer"));
    for (const dsseEnvelope of [
      { ...ours.dsseEnvelope, payload: `${ours.dsseEnvelope.payload}\n` },
      { ...ours.dsseEnvelope, payloadType: "text/plain" },
      undefined,
    ]) {
      expect(await check(signed.version, answer({ ...ours, dsseEnvelope }))).toEqual(
        refused("unreadable"),
      );
    }
  });

  it("chooses npm's statements by their kind: ours counts whatever is beside it, and none of that kind is a missing one", async () => {
    const publish = { predicateType: PUBLISH, bundle: ours };
    const provenance = { predicateType: PROVENANCE, bundle: ours };
    const of = (...attestations: readonly unknown[]) =>
      check(signed.version, JSON.stringify({ attestations }));

    expect(await of(publish, provenance)).toEqual(accepted);
    expect(await of({ predicateType: PROVENANCE, bundle: other }, provenance)).toEqual(accepted);
    expect(await of(null, 7, { predicateType: PROVENANCE }, provenance)).toEqual(accepted);
    expect(await of(publish)).toEqual(refused("missing"));
    expect(await of()).toEqual(refused("missing"));
    expect(await of({ predicateType: PROVENANCE })).toEqual(refused("unreadable"));
    expect(await check(signed.version, '{"error":"Not found"}', { status: 404 })).toEqual(
      refused("missing"),
    );
  });

  it("calls an answer that is no answer of npm's unavailable, whatever it holds, and never asks for keys to read it", async () => {
    const unavailable = (problem: string) => ({ result: "unavailable", server: "npm", problem });
    for (const status of [204, 302, 401, 403, 407, 429, 500, 503]) {
      expect(await check(signed.version, answer(ours), { status })).toEqual(
        unavailable(`answered ${String(status)}`),
      );
    }
    // why: a proxy that refuses the way to npm with 404 answers in npm's place.
    for (const body of ["<html>No such host</html>", "", "{}", '{"error":"no route"}']) {
      expect(await check(signed.version, body, { status: 404 }), body).toEqual(
        unavailable("answered 404"),
      );
    }
    for (const body of ["<html>Sign in</html>", "", "{}", "null", '{"attestations":{}}', "[]"]) {
      expect(await check(signed.version, body), body).toEqual(
        unavailable("answered something else"),
      );
    }
    expect(tuf.getTrustedRoot).not.toHaveBeenCalled();
  });
});
