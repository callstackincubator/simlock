import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PAGES = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "website/src/content/docs/docs/using-devices",
);
const read = (page: string) => readFileSync(join(PAGES, page), "utf8");

const paragraph = (text: string, start: string) =>
  text.split(/\n\n/).find((part) => part.startsWith(start)) ?? "";

// why: a remote `simlock adb` or `simlock simctl` writes the command's output byte for byte (ADR 0108), so the website carries no caveat and shows the redirect that saves a screenshot.
describe("the website's remote binary output pages", () => {
  it("carries no caveat in run-commands, shows both screenshot redirects in build-and-run, and documents output and encoding in http-api", () => {
    const runCommands = read("run-commands.mdx");
    const buildAndRun = read("build-and-run.mdx");
    const check = paragraph(buildAndRun, '**Check:** `simlock simctl io "$UDID"');
    const httpApi = read("http-api.mdx");

    expect(check).not.toBe("");
    expect({
      runCommandsCaveat: /corrupt/i.test(runCommands),
      buildAndRunCaveat: /worker's own machine only/.test(buildAndRun),
      androidRedirect: check.includes('simlock adb -s "$SERIAL" exec-out screencap -p > home.png'),
      iosRedirect: check.includes('simlock simctl io "$UDID" screenshot - > home.png'),
      httpApiOutput: httpApi.includes('"output": "bytes"'),
      httpApiEncoding: httpApi.includes('"encoding": "base64"'),
      httpApiCaveat: /binary output[^.]*corrupted/i.test(httpApi),
    }).toEqual({
      runCommandsCaveat: false,
      buildAndRunCaveat: false,
      androidRedirect: true,
      iosRedirect: true,
      httpApiOutput: true,
      httpApiEncoding: true,
      httpApiCaveat: false,
    });
  });
});
