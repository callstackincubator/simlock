import { fileURLToPath } from "node:url";

// why: a setup file of the unit lane (vitest.unit.config.ts). The scripts a test starts read the
// fixture policy, so swapping a live model ID in `.agents/model-routing.json` changes no test,
// and no machine's `.agents/model-routing.local.json`, so a maintainer's choice cannot move a
// route. `src/model-routing.repo.test.ts` checks the live file.
process.env["SIMLOCK_MODEL_POLICY"] = fileURLToPath(
  new URL("model-routing.fixture.json", import.meta.url),
);
process.env["SIMLOCK_MODEL_LOCAL"] = "";
