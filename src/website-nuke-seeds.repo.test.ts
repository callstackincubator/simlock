import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "website/src/content/docs/docs");
const read = (page: string) => readFileSync(join(PAGES, page), "utf8");

const paragraph = (text: string, start: string) =>
  text.split(/\n\n/).find((part) => part.startsWith(start)) ?? "";
const sentence = (text: string, start: string) =>
  text.split(/(?<=\.) /).find((part) => part.startsWith(start)) ?? "";

// why: `nuke --delete-devices` deletes every seed (NukeService.#destroySeeds), and the CLI
// reference says so; each page that lists what it deletes must list seeds too.
describe("the website's nuke reset sections", () => {
  it("name seeds wherever they say what `nuke --delete-devices` deletes", () => {
    const freeDisk = read("worker/free-disk.mdx");
    const cleanup = paragraph(read("concepts/cleanup.mdx"), "`simlock nuke` is the reset");
    const places = {
      "free-disk: --delete-devices paragraph": sentence(
        paragraph(freeDisk, "With `--delete-devices`"),
        "With `--delete-devices`",
      ),
      "free-disk: danger aside": paragraph(
        freeDisk,
        '<Aside type="danger" title="Nuke ends every lease',
      ),
      "free-disk: --platform paragraph": paragraph(freeDisk, "To reset one platform"),
      "cleanup: --delete-devices sentence": sentence(cleanup, "With `--delete-devices`"),
      "cleanup: --platform sentence": sentence(cleanup, "`--platform ios`"),
    };

    expect(Object.entries(places).filter(([, text]) => !text.includes("baseline"))).toEqual([]);
    expect(
      Object.fromEntries(
        Object.entries(places).map(([place, text]) => [place, /\bseeds?\b/.test(text)]),
      ),
    ).toEqual({
      "free-disk: --delete-devices paragraph": true,
      "free-disk: danger aside": true,
      "free-disk: --platform paragraph": true,
      "cleanup: --delete-devices sentence": true,
      "cleanup: --platform sentence": true,
    });
  });
});
