import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "website/src/content/docs/docs");
const read = (page: string) => readFileSync(join(PAGES, page), "utf8");
const line = (text: string, start: string) =>
  text.split("\n").find((candidate) => candidate.startsWith(start)) ?? "";

const claims = (text: string) => ({
  namesTheKey: text.includes("`downloads.acceptAndroidLicenses`"),
  saysAlreadyAcceptedLicencesNeedNoKey: /already accepted/i.test(text),
  saysOnlyAnUnacceptedLicenceFailsWithTheCode:
    /not (?:yet )?accepted[^.;]*LICENSE_NOT_ACCEPTED|LICENSE_NOT_ACCEPTED[^.;]*not (?:yet )?accepted/.test(
      text,
    ),
  saysTheKeyGatesEveryInstall: /only when|every install|even when|or not\b|regardless/i.test(text),
});

// why: `SystemImages.#installSystemImageOrThrow` (drivers/android/system-images.ts) reads
// `acceptAndroidLicenses` only after sdkmanager refused on a licence that is not accepted; an
// install over licences the SDK already accepted succeeds with the key `false`. errors.mdx and
// worker/runtimes-and-images.mdx say so; these two places said the key gates every download.
describe("the website's Android licence key (#2493)", () => {
  it("the lease page's Android licences bullet and the configuration row say an image installs with the key unset when the SDK licences are already accepted", () => {
    const places = {
      "lease-a-specific-device: Android licences bullet": line(
        read("using-devices/lease-a-specific-device.mdx"),
        "- **Android licences.**",
      ),
      "configuration: downloads.acceptAndroidLicenses row": line(
        read("reference/configuration.mdx"),
        "| `downloads.acceptAndroidLicenses`",
      ),
    };

    expect(
      Object.fromEntries(Object.entries(places).map(([place, text]) => [place, claims(text)])),
    ).toEqual({
      "lease-a-specific-device: Android licences bullet": {
        namesTheKey: true,
        saysAlreadyAcceptedLicencesNeedNoKey: true,
        saysOnlyAnUnacceptedLicenceFailsWithTheCode: true,
        saysTheKeyGatesEveryInstall: false,
      },
      "configuration: downloads.acceptAndroidLicenses row": {
        namesTheKey: true,
        saysAlreadyAcceptedLicencesNeedNoKey: true,
        saysOnlyAnUnacceptedLicenceFailsWithTheCode: true,
        saysTheKeyGatesEveryInstall: false,
      },
    });
  });
});
