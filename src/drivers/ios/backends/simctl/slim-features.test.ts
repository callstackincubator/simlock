import { describe, expect, it } from "vitest";

import { NEVER_DISABLE_LABELS, SLIM_CATEGORIES } from "./slim-labels.js";
import { SLIM_FEATURES } from "./slim-features.js";

// why: pure data, held equal to simslim v0.15.0's features.go; no port involved.
describe("SLIM_FEATURES", () => {
  it("maps each slim feature to its services, as simslim v0.15.0's features.go does, and every service is one Simlock manages", () => {
    expect(SLIM_FEATURES.map((feature) => feature.name)).toEqual([
      "push",
      "storekit",
      "app-store",
      "universal-links",
      "spotlight",
      "files-recents",
      "siri",
      "icloud",
      "keychain-sync",
      "contacts",
      "calendar",
      "reminders",
      "mail",
      "photos",
      "health",
      "homekit",
      "imessage",
      "widgets",
      "wallet",
      "maps",
      "weather",
      "news",
      "game-center",
      "find-my",
      "mdm",
      "app-clips",
      "screen-time",
    ]);
    const labelsOf = (name: string) => SLIM_FEATURES.find((f) => f.name === name)?.labels;
    expect(labelsOf("push")).toEqual(["com.apple.apsd"]);
    expect(labelsOf("storekit")).toEqual([
      "com.apple.storekitd",
      "com.apple.itunesstored",
      "com.apple.amsaccountsd",
      "com.apple.amsengagementd",
      "com.apple.amsondevicestoraged",
      "com.apple.passd",
      "com.apple.financed",
    ]);
    expect(labelsOf("game-center")).toEqual(["com.apple.gamed"]);

    const managed = new Set([
      ...SLIM_CATEGORIES.flatMap((category) => category.labels),
      ...NEVER_DISABLE_LABELS,
    ]);
    const unmanaged = SLIM_FEATURES.flatMap((feature) => feature.labels).filter(
      (label) => !managed.has(label),
    );
    expect(unmanaged).toEqual([]);
  });
});
