import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // why: strictTags (default in vitest 4.1) rejects any tag not declared here or on a
    // project. Declared once at the root so both projects inherit the vocabulary.
    tags: [
      { name: "slow" },
      { name: "ios" },
      { name: "android" },
      { name: "physical" },
      { name: "physical-manual" },
    ],
    projects: [
      // why: the `unit` project is its own config: two groups, one that shares workers between
      // files and one that isolates the files that mock a module (#2157).
      "vitest.unit.config.ts",
      {
        test: {
          name: "ui-dom",
          // why: a page drawn into a DOM, driven the way a person drives it, over a route table of
          // answers (`ui/src/test/console.tsx`). No daemon and no browser engine.
          include: ["ui/**/*.dom.test.tsx"],
          environment: "happy-dom",
          // why: the console's default desktop viewport (Playwright's 1280 px), the width the
          // sidebar opens wide from.
          environmentOptions: { happyDOM: { height: 720, width: 1280 } },
          setupFiles: [
            "ui/src/test/setup.ts",
            "src/test-support/real-processes.ts",
            "src/test-support/quick-waits.ts",
          ],
          // why: the console's own sheets apply, so what a rule hides (the Fleet list a wide window
          // does not show, a toast past the limit) is hidden here too.
          css: true,
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: "timing",
          include: ["src/**/*.timing.test.ts", "packages/*/src/**/*.timing.test.ts"],
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "e2e",
          include: ["e2e/**/*.test.ts"],
          // why: the fleet-window lane builds a second release and has its own project and CI job.
          exclude: [...configDefaults.exclude, "e2e/fleet-window/**"],
          setupFiles: ["e2e/helpers/setup.ts"],
          // why: Each flow gets its own temp SIMLOCK_HOME, so its config, state, socket and log
          // are its own and files can run side by side. Four workers keep a CI runner's
          // cores free for the daemons each flow spawns.
          fileParallelism: true,
          maxWorkers: 4,
          // why: Individual slow real-SDK flows (tagged "slow") set their own longer
          // per-test timeout -- a hang in the fast fake-driver lane should fail in
          // ~2 minutes, not stall CI for ten.
          testTimeout: 120_000,
          // why: Teardown is a hook: stopping the daemon and waiting its process out can take ~35s,
          // and a real-SDK flow's teardown then empties its iOS device set (up to 45s more).
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "fleet-window",
          include: ["e2e/fleet-window/**/*.test.ts"],
          setupFiles: ["e2e/helpers/setup.ts"],
          // why: the open path installs and builds another release first, minutes before the scenario starts.
          testTimeout: 900_000,
          hookTimeout: 900_000,
        },
      },
    ],
  },
});
