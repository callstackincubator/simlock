import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = join(ROOT, "website/src/content/docs/docs/reference/console.mdx");

function section(text: string, heading: string): string {
  const start = text.indexOf(`\n## ${heading}\n`);
  const end = text.indexOf("\n## ", start + 1);
  return start === -1 ? "" : text.slice(start, end === -1 ? undefined : end);
}

// why: a phrase in double quotes is the page's word for what the console prints; an HTML
// attribute (`alt="…"`) follows `=` and is no such quote.
function quoted(text: string): string[] {
  return [...text.matchAll(/(?<![=\w])"([^"\n]+)"/g)].map((match) => match[1] ?? "");
}

// why: the console's own source, without its tests and without comment lines, is what a user can
// be shown; a test or a comment that holds a phrase proves nothing about the page.
function consoleSource(): string {
  return readdirSync(join(ROOT, "ui/src"), { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
    .map((path) =>
      readFileSync(join(ROOT, "ui/src", path), "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("//"))
        .join("\n"),
    )
    .join("\n");
}

describe("reference/console quotes what the console prints (#2555)", () => {
  it("every phrase the page quotes in double quotes is in the console's source under ui/src", () => {
    const quotes = quoted(readFileSync(PAGE, "utf8"));
    const source = consoleSource();

    expect({
      quotes,
      notInConsole: quotes.filter((phrase) => !source.includes(phrase)),
    }).toEqual({
      quotes: expect.arrayContaining([
        "The lease ended: its device was not used for the worker's idle limit.",
        "The device is shut down. Its screen shows while it runs.",
        "Streaming is off on",
        "This lease is not held.",
        "No reading while disconnected",
      ]),
      notInConsole: [],
    });
  });

  // why: ui/src/screens/inbox/index.tsx draws this sentence in the drawer of an item the daemon
  // has cleared, and ui/src/screens/inbox/inbox.dom.test.tsx pins it there.
  it("the Inbox section quotes the sentence a cleared item's page shows: This is no longer in the Inbox.", () => {
    expect(quoted(section(readFileSync(PAGE, "utf8"), "Inbox"))).toEqual([
      "This is no longer in the Inbox.",
    ]);
  });
});
