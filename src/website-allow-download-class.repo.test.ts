import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..", "website/src/content/docs/docs");
const read = (page: string) => readFileSync(join(DOCS, page), "utf8");

function section(text: string, heading: string): string {
  const start = text.indexOf(`\n## ${heading}\n`);
  const end = text.indexOf("\n## ", start + 1);
  return start === -1 ? "" : text.slice(start, end === -1 ? undefined : end);
}

const row = (text: string, first: string) =>
  text.split("\n").find((line) => line.startsWith(`| ${first} |`)) ?? "";

/** why: one sentence must carry both, so a mention of `--device` elsewhere in the passage does not count. */
const saysNoDeviceNeverDownloads = (passage: string) =>
  passage
    .split(/(?<=\.)\s+/)
    .some(
      (sentence) =>
        /`--device`|`model`/.test(sentence) &&
        /\b(never downloads?|downloads? nothing|does not download)\b/.test(sentence),
    );

// why: a lease that names no model is a class request, and neither a worker nor a gateway downloads
// for one (ADR 0115 §2): the resolver's class path reads the installed listing only
// (`#target` → `#resolveExactClass` in `src/leasing/acquisition-spec-resolver.ts`), and the gateway's
// `neverInstalls` (`src/gateway/fleet-download-policy.ts`) refuses a request with no model.
describe("the website's account of when a lease downloads (#2502)", () => {
  it("every passage that says when a lease with --allow-download downloads also says a lease without --device (a class request) downloads nothing", () => {
    const passages = {
      "reference/cli.mdx --allow-download row": row(
        read("reference/cli.mdx"),
        "`--allow-download`",
      ),
      "reference/mcp-tools.mdx allowDownload row": row(
        read("reference/mcp-tools.mdx"),
        "`allowDownload`",
      ),
      "reference/configuration.mdx Downloads": section(
        read("reference/configuration.mdx"),
        "Downloads",
      ),
      "reference/errors.mdx RUNTIME_MISSING row": row(
        read("reference/errors.mdx"),
        "`RUNTIME_MISSING`",
      ),
      "troubleshooting/lease-fails.mdx RUNTIME_MISSING row": row(
        read("troubleshooting/lease-fails.mdx"),
        "`RUNTIME_MISSING`",
      ),
      "worker/runtimes-and-images.mdx Decide when Simlock may download": section(
        read("worker/runtimes-and-images.mdx"),
        "Decide when Simlock may download",
      ),
      "worker/redroid.mdx Install the images": section(
        read("worker/redroid.mdx"),
        "Install the images",
      ),
    };

    expect(
      Object.fromEntries(
        Object.entries(passages).map(([name, passage]) => [
          name,
          {
            found: passage !== "",
            saysNoDeviceNeverDownloads: saysNoDeviceNeverDownloads(passage),
          },
        ]),
      ),
    ).toEqual(
      Object.fromEntries(
        Object.keys(passages).map((name) => [
          name,
          { found: true, saysNoDeviceNeverDownloads: true },
        ]),
      ),
    );
  });
});
