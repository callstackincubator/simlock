import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..", "website/src/content/docs/docs");
const read = (page: string) => readFileSync(join(DOCS, page), "utf8");

const lineAfter = (text: string, marker: string, skip: number) =>
  text.split("\n")[text.split("\n").findIndex((line) => line.startsWith(marker)) + skip] ?? "";

// why: `simlock files push` prints the lease beside the route's reply, as `put` and `pull` do (`src/cli/commands/files.ts`); the HTTP route answers only `{"app","name","to"}`.
describe("the website's files push reply", () => {
  it("shows the lease key in the CLI reference and the CLI example, and keeps the HTTP route's reply at three keys", () => {
    const cli = read("reference/cli.mdx");
    const copyFiles = read("using-devices/copy-files.mdx");
    const cliExample = lineAfter(copyFiles, "simlock files push fixtures --app", 4);
    const routeExample = lineAfter(
      copyFiles,
      'curl -X POST "$SIMLOCK_URL/v1/leases/$LEASE/files/fixture/push"',
      3,
    );

    expect({
      reference: cli.includes('and prints `{"lease","name","app","to"}`'),
      cliExampleKeys: Object.keys(JSON.parse(cliExample) as object),
      routeExampleKeys: Object.keys(JSON.parse(routeExample.replace(/^# /, "")) as object),
    }).toEqual({
      reference: true,
      cliExampleKeys: ["lease", "name", "app", "to"],
      routeExampleKeys: ["app", "name", "to"],
    });
  });
});
