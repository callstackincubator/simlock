import { describe, expect, it } from "vitest";

import { boundFailureMessage, errorMessage, LEASE_FAILURE_MESSAGE_MAX_LENGTH } from "./index.js";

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
      name: "drops ANSI codes and a control character inside a word",
      text: "\u001b[31mred\u001b[0m ht\u0007tp://x",
      max: 200,
      expected: "red http://x",
    },
    {
      name: "shows a URL with user info as written",
      text: "proxy http://user:pw@proxy:8080",
      max: 200,
      expected: "proxy http://user:pw@proxy:8080",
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

describe("LEASE_FAILURE_MESSAGE_MAX_LENGTH", () => {
  it("bounds a lease failure message at 2,048 characters: one of 2,048 is kept, a longer one is cut to 2,048", () => {
    const kept = "a".repeat(2_048);
    const longer = `first line\n${"b".repeat(2_048)}`;

    expect(boundFailureMessage(kept, LEASE_FAILURE_MESSAGE_MAX_LENGTH)).toBe(kept);
    expect(boundFailureMessage(longer, LEASE_FAILURE_MESSAGE_MAX_LENGTH)).toHaveLength(2_048);
  });
});
