import { defineConfig } from "vitest/config";

// why: The unit and ui-dom projects alone, for Stryker (`pnpm mutate`). The e2e project needs a
// build and a running daemon per mutant, which is far too slow to mutate against. The two
// projects mirror `vitest.config.ts`: a console page test imported by a mutated `ui/src/` file
// needs its DOM, or the first run fails.
export default defineConfig({
  test: {
    tags: [{ name: "slow" }, { name: "ios" }, { name: "android" }],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["src/**/*.test.ts", "ui/**/*.test.{ts,tsx}"],
          // why: timing files move GiB through a daemon pair: far too slow to run once per mutant.
          exclude: ["**/node_modules/**", "src/**/*.timing.test.ts", "ui/**/*.dom.test.tsx"],
          testTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: "ui-dom",
          include: ["ui/**/*.dom.test.tsx"],
          environment: "happy-dom",
          environmentOptions: { happyDOM: { height: 720, width: 1280 } },
          setupFiles: ["ui/src/test/setup.ts"],
          css: true,
          testTimeout: 60_000,
        },
      },
    ],
  },
});
