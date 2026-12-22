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
