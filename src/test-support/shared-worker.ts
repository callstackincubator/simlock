import { afterAll, vi } from "vitest";

// why: the setup file runs before each test file, so this is the environment the file started
// with. Vitest restores spies and module mocks between files itself; the rest a file in a shared
// worker undoes when it ends, before the next file is loaded. Vitest's `unstubGlobals` and
// `unstubEnvs` would not do: they act before each test, so a stub the last test made would still
// reach the next file's imports and `beforeAll`, and a stub a `beforeAll` made would be dropped.
const environmentAtStart = { ...process.env };

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const name of Object.keys(process.env)) {
    if (!(name in environmentAtStart)) delete process.env[name];
  }
  Object.assign(process.env, environmentAtStart);
});
