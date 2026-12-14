import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { withoutLocalPaths } from "../.agents/scripts/local-paths.mjs";

// why: the rewriter is pure and has many path forms; the scripts' own tests prove that each of them
// uses it.
describe("local-paths.mjs", () => {
  const PROJECTS = [
    "/Users/jane/simlock",
    "/Users/jane/simlock/.claude/worktrees/bug-7",
    "/private/tmp/wt/one",
    "D:/dev/simlock",
  ];
  // why: the result must not depend on the machine the test runs on, whose home may be one of the
  // paths below (`/home/runner` in CI).
  const OWN = ["/srv/homes/kim", "/scratch/kim"];

  it.each([
    ["in the checkout", "at /Users/jane/simlock/src/a.ts:12.", "at src/a.ts:12."],
    ["in a worktree inside it", "/Users/jane/simlock/.claude/worktrees/bug-7/src/a.ts", "src/a.ts"],
    ["in a removed worktree", "/Users/jane/simlock/.claude/worktrees/bug-8/src/a.ts", "src/a.ts"],
    ["in a removed review worktree", "/var/folders/a/b/T/wt-0123abcde.Ab12Cd/src/a.ts", "src/a.ts"],
    ["in a worktree, without /private", "(/tmp/wt/one/src/a.ts)", "(src/a.ts)"],
    ["the checkout itself", "cd /Users/jane/simlock && x", "cd . && x"],
    ["in a Windows checkout, either slash", "D:\\dev\\simlock\\src\\a.ts", "src\\a.ts"],
    ["in a Windows checkout, from Git Bash", "/d/dev/simlock/src/a.ts", "src/a.ts"],
    ["beside the checkout", "/Users/jane/simlock-2/src/a.ts", "a.ts"],
    ["under a home folder", "log:/home/jane/x/lane.log, then", "log:lane.log, then"],
    ["a home folder itself", "in /Users/jane/ or /home/jane", "in ~/ or ~"],
    ["under a temporary folder", "`/private/tmp/a-501/x/f.json`", "`f.json`"],
    ["a file address", "file:///Users/jane/a.png", "a.png"],
    ["a Windows home with a space", "C:\\Users\\Jane Doe\\x\\a.log", "a.log"],
    ["a volume with a space", "/Volumes/Jane Doe/a/x.log", "x.log"],
    ["Git Bash's home with a space", "/c/Users/Jane Doe/x/a.log", "a.log"],
    [
      "a home on a network share",
      "\\\\box\\Users\\Jane Doe\\a.log \\\\box\\c$\\Users\\jane",
      "a.log ~",
    ],
    [
      "in a share, before prose",
      "\\\\box\\share\\a.log fails at src/b.ts",
      "a.log fails at src/b.ts",
    ],
    [
      "with a dot folder",
      "/home/./jane/a.log /home/./jane C:\\Users\\.\\Jane Doe\\b.log",
      "a.log ~ b.log",
    ],
    ["on a WSL drive", "/mnt/d/home/jane/x.log", "x.log"],
    ["a user's name of four words", "C:\\Users\\Maria del Carmen Lopez\\a.log", "a.log"],
    [
      "a Windows home in any case",
      "c:\\users\\jane doe\\a.log /c/USERS/Jane Doe/b.log",
      "a.log b.log",
    ],
    ["a home folder that ends a sentence", "is /Users/jane. In /home/jane: two", "is ~. In ~: two"],
    [
      "this machine's home at a sentence's end",
      "is /srv/homes/kim. In /srv/homes/kim: two",
      "is ~. In ~: two",
    ],
    ["a Windows home with an initial", "C:\\Users\\J. Doe\\a.log", "a.log"],
    [
      "after a path that stays",
      "C:\\Windows\\System32 C:\\Users\\jane\\x.log",
      "C:\\Windows\\System32 x.log",
    ],
    [
      "without an extension",
      "/tmp/a/Makefile R1/R2, C:\\x\\Makefile and src\\b.ts",
      "Makefile R1/R2, Makefile and src\\b.ts",
    ],
    ["a home folder before a relative path", "/Users/jane makes src/a.ts", "~ makes src/a.ts"],
    [
      "before capitalised prose",
      "/Users/jane/x/a.log. The Android/iOS run",
      "a.log. The Android/iOS run",
    ],
    [
      "before a list of ids",
      "/private/tmp/a/b.log R1/R2, /Users/jane R1/R2",
      "b.log R1/R2, ~ R1/R2",
    ],
    ["a Windows home with an accent", "C:\\Users\\Jane Müller\\x\\a.log", "a.log"],
    ["a Windows home in lower case", "C:\\Users\\jane van doe\\a\\a.log", "a.log"],
    ["a Windows file before prose", "C:\\x\\a.log and src\\b.ts", "a.log and src\\b.ts"],
    [
      "after any tag",
      "<sub>/tmp/a/x</sub> <details>/Users/jane/y<br>/private/tmp/a/z",
      "<sub>x</sub> <details>y<br>z",
    ],
    ["after an HTML tag", "<code>/Users/jane/x</code>", "<code>x</code>"],
    ["after a flag's letter", "-I/Users/jane/a.h", "-Ia.h"],
    ["a long Windows path", "\\\\?\\C:\\Users\\jane\\a.log", "a.log"],
    ["Git Bash's form outside a home", "/d/work/jane/a.log", "a.log"],
    ["a Windows path inside JSON", '"C:\\\\Users\\\\jane\\\\a.log"', '"a.log"'],
    ["a Windows home itself", "C:\\Users\\jane", "~"],
    ["Git Bash's form", "/c/Users/jane/a.log", "a.log"],
    ["a network share", "\\\\box\\share\\jane\\a.log", "a.log"],
    ["a folder named after a path", "/tmp/claude-501/-Users-jane-simlock", "<folder>"],
    ["this machine's temporary folder", "/scratch/kim/x/a.log", "a.log"],
    ["this machine's home, after a flag", "-I/srv/homes/kim/lib/a.h", "-Ia.h"],
  ])("rewrites a path %s", (_name, text, expected) => {
    expect(withoutLocalPaths(text, PROJECTS, OWN)).toBe(expected);
  });

  it.each([
    ["backslashes", "\\\\box\\share\\Jane Doe\\repo\\src\\a.ts", "src\\a.ts"],
    ["slashes", "at //box/share/Jane Doe/repo/src/a.ts.", "at src/a.ts."],
    ["JSON's backslashes", '"\\\\\\\\box\\\\share\\\\Jane Doe\\\\repo\\\\a.ts"', '"a.ts"'],
    ["a file address", "file://box/share/Jane Doe/repo/a.ts", "a.ts"],
    [
      "a colon before it",
      "cwd:\\\\box\\share\\plain\\a.ts x://box/share/plain/a.ts",
      "cwd:a.ts x:a.ts",
    ],
    [
      "the home's file address",
      "file://box/homes/Jane Doe. file://box/homes/Jane Doe/a.log",
      "~. a.log",
    ],
    ["the home on it", "\\\\box\\homes\\Jane Doe \\\\box\\homes\\Jane Doe\\a.log", "~ a.log"],
    ["a web address, which stays", "https://box/share/plain/a.ts", "https://box/share/plain/a.ts"],
  ])("rewrites a checkout on a network share, written with %s", (_name, text, expected) => {
    const projects = ["//box/share/Jane Doe/repo", "//box/share/plain"];
    expect(withoutLocalPaths(text, projects, ["\\\\box\\homes\\Jane Doe", "/tmp"])).toBe(expected);
  });

  it("leaves what names no machine's folder, and rewrites every text in an object", () => {
    const kept = [
      "src/tmp/a.ts ./tmp/a ~/.simlock/config.json /v1/leases/home/x https://a.b/Users/jane/x",
      "/Users/<user>/x /home/{name}/x /Users/…/x C:\\... /data/local/tmp/x",
      "/usr/bin/xcrun /dev/null C:\\Windows\\System32 C:\\. C:\\? C:\\Program Files\\nodejs /c/Windows/System32/x",
      "/home/runner/work/a.ts /\\d+\\s/ a:b R1: x '/d/g' s/d/e/g",
    ];
    for (const text of kept) expect(withoutLocalPaths(text, PROJECTS, OWN)).toBe(text);
    const named =
      "C:\\Users\\jane\\a C:/Users/jane/b /c/Users/jane/c \\\\box\\Users\\jane\\d file:///Users/jane/e";
    expect(withoutLocalPaths(named, [], ["/Users/jane", "/tmp"])).toBe("a b c d e");
    const colons =
      "pod-a:/srv/homes/kim/a.log src/main.c:/srv/homes/kim/a.log file:///srv/homes/kim";
    expect(withoutLocalPaths(colons, [], OWN)).toBe("pod-a:a.log src/main.c:a.log ~");
    const word = "logfile:/srv/homes/kim/a.log Makefile:/srv/homes/kim logfile:/srv/repo/b.ts";
    expect(withoutLocalPaths(word, ["/srv/repo"], OWN)).toBe(
      "logfile:a.log Makefile:~ logfile:b.ts",
    );
    expect(withoutLocalPaths("/d/kim d:\\kim /d/kim/a", [], ["D:\\kim", "/tmp"])).toBe("~ ~ a");
    const ci = "in /home/runner/work/a.ts, /home/runner.";
    expect(withoutLocalPaths(ci, PROJECTS, ["/home/runner", "/tmp"])).toBe("in a.ts, ~.");
    expect(withoutLocalPaths({ a: ["/tmp/a/b"], n: 1, o: { z: null } }, [], OWN)).toEqual({
      a: ["b"],
      n: 1,
      o: { z: null },
    });
  });
});
