import { defineConfig } from "vitest/config";

// why: The unit project alone, for Stryker (`pnpm mutate`). The e2e project needs a build and a
// running daemon per mutant, which is far too slow to mutate against.
export default defineConfig({
  test: {
    tags: [{ name: "slow" }, { name: "ios" }, { name: "android" }],
    include: ["src/**/*.test.ts", "ui/**/*.test.{ts,tsx}"],
    // why: timing files move GiB through a daemon pair: far too slow to run once per mutant.
    exclude: ["**/node_modules/**", "src/**/*.timing.test.ts"],
    testTimeout: 60_000,
  },
});
