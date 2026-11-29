// fallow-ignore-file unused-file -- a person or the nightly lane names it with `vitest run --config`; no module imports a config.
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

// why: `pnpm exec vitest run --config src/drivers/recording-diff.config.ts` runs the driver tests
// with every scripted answer held to the recordings under `recordings/`; a test whose hand-written
// output the real tool would not print fails, naming the call and the difference.
export default defineConfig({
  test: {
    exclude: ["**/node_modules/**", "src/**/*.timing.test.ts"],
    hookTimeout: 20_000,
    include: ["src/drivers/**/*.test.ts"],
    root: fileURLToPath(new URL("../..", import.meta.url)),
    setupFiles: ["../test-support/git-bash-env.ts", "./test-recording-diff.ts"].map((path) =>
      fileURLToPath(new URL(path, import.meta.url)),
    ),
    tags: [
      { name: "slow" },
      { name: "ios" },
      { name: "android" },
      { name: "physical" },
      { name: "physical-manual" },
    ],
    // why: every file also loads both drivers and the recordings, so a test near its unit-lane bound gets room.
    testTimeout: 60_000,
  },
});
