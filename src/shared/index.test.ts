import { describe, expect, it } from "vitest";

import { boundFailureMessage, errorMessage } from "./index.js";

describe("errorMessage", () => {
  it("returns an Error's message, and the text of anything else", () => {
    class TaggedError extends Error {
      constructor(
        message: string,
        readonly code: string,
      ) {
        super(message);
      }
    }
    const cases: readonly [unknown, string][] = [
      [new Error("boom"), "boom"],
      [new TaggedError("no capacity", "NO_CAPACITY"), "no capacity"],
      ["plain text", "plain text"],
      [42, "42"],
      [undefined, "undefined"],
    ];
    expect(cases.map(([value]) => errorMessage(value))).toEqual(cases.map(([, text]) => text));
  });
});

describe("boundFailureMessage", () => {
  const manyLines = [
    "first line",
    ...Array.from({ length: 10 }, (_, i) => `log ${i}`),
    "crash reason",
  ];
  it.each([
    { name: "keeps a short message whole", text: "boom", max: 100, expected: "boom" },
    {
      name: "keeps the first line and the newest lines that fit, with … at the cut",
      text: manyLines.join("\n"),
      max: 40,
      expected: "first line\n…\nlog 8\nlog 9\ncrash reason",
    },
    {
      name: "bounds a single long line from its start",
      text: "abcdefghij",
      max: 6,
      expected: "abcde…",
    },
    {
      name: "keeps the end of a newest line too long to fit",
      text: "head\nxxxxxxxxxxxxxxxxxxxx-reason",
      max: 14,
      expected: "head\n…\n-reason",
    },
    {
      name: "keeps the newest lines that fill the budget exactly, one newline between each",
      text: "head\nzz\naa\nbb",
      max: 12,
      expected: "head\n…\naa\nbb",
    },
    {
      name: "keeps only the first line and … when no newest line fits",
      text: "head\nxyz",
      max: 7,
      expected: "head\n…",
    },
    {
      name: "reads a lone carriage return as a line break",
      text: "a\rb",
      max: 100,
      expected: "a\nb",
    },
    {
      name: "keeps newlines and drops other control characters",
      text: "a\r\nb\tc\u0007d\u2028e",
      max: 100,
      expected: "a\nb cde",
    },
    {
      name: "splits no surrogate pair at a head cut",
      text: "ab😀cd",
      max: 4,
      expected: "ab…",
    },
    {
      name: "splits no surrogate pair at a tail cut",
      text: "h\n😀😀😀",
      max: 7,
      expected: "h\n…\n😀",
    },
    {
      name: "replaces the user info of a URL that has a password, and leaves one with a user only",
      text: "proxy http://user:p@ss@proxy.example:8080/x and ftp://bob@host",
      max: 200,
      expected: "proxy http://***@proxy.example:8080/x and ftp://bob@host",
    },
    {
      name: "replaces the user info of a URL with a / in the password, or right after a word character",
      text: "http://u:p/w@host/x and xhttp://u:p@h2",
      max: 200,
      expected: "http://***@host/x and xhttp://***@h2",
    },
    {
      name: "replaces user:password@host with no scheme, and leaves an email address",
      text: "via bob:secret@proxy:8080 mail bob@example.com",
      max: 200,
      expected: "via ***@proxy:8080 mail bob@example.com",
    },
    {
      name: "drops ANSI codes and control characters before the mask, so dropping them cannot rebuild a URL",
      text: "\u001b[31mhttp://u\u001b[0m:p@h\u001b[0m ht\u0007tp://x:y@z",
      max: 200,
      expected: "http://***@h http://***@z",
    },
    {
      name: "drops a control character that splits a URL scheme before the mask reads the word",
      text: "http:/\u0007/u:p@h",
      max: 200,
      expected: "http://***@h",
    },
    {
      name: "masks every user info span in a word, in a JSON text and across a tab",
      text: '{"proxy":"bob:secret@proxy:8080","url":"http://target/"}\nbob:secret@proxy:8080\thttp://target/ http://a:b@h1/http://c:d@h2',
      max: 200,
      expected:
        '{"proxy":"***@proxy:8080","url":"http://target/"}\n***@proxy:8080 http://target/ http://***@h1/http://***@h2',
    },
    {
      name: "leaves a file URL with an @ in its path and a message that ends in a colon before an address",
      text: "file:///r/node_modules/.pnpm/pkg@1.0.0/index.js Error:\tbob@example.com",
      max: 200,
      expected: "file:///r/node_modules/.pnpm/pkg@1.0.0/index.js Error: bob@example.com",
    },
    {
      name: "ends a first line that nearly fills max with … when later lines are dropped",
      text: "abcde\nxy",
      max: 7,
      expected: "abcde…",
    },
    {
      name: "cuts a first line exactly max long when later lines are dropped",
      text: "abcdefg\nxy",
      max: 7,
      expected: "abcdef…",
    },
  ])("$name", ({ text, max, expected }) => {
    const bounded = boundFailureMessage(text, max);
    expect(bounded).toBe(expected);
    expect(bounded.length).toBeLessThanOrEqual(max);
  });
});
