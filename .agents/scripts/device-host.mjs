// Shared unattended opt-in. With no arguments exit 0 or 69 for the runner. With T3
// environment and project IDs print the probe. Keep standalone for older linked clones.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function optedIn() {
  if (process.env.SIMLOCK_DEVICE_HOST) return process.env.SIMLOCK_DEVICE_HOST === "spare";
  try {
    return (
      readFileSync(join(process.env.HOME, ".config/simlock/device-host"), "utf8").replace(
        /\n+$/,
        "",
      ) === "spare"
    );
  } catch {
    return false;
  }
}

const [, script, environmentId, projectId] = process.argv;
if (script === "-" || (script && realpathSync(script) === fileURLToPath(import.meta.url))) {
  if (environmentId && projectId)
    console.log(
      JSON.stringify({ environmentId, projectId, eligible: optedIn(), checkedAt: Date.now() }),
    );
  else process.exitCode = optedIn() ? 0 : 69;
}
