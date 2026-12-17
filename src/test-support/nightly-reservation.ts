import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function requireNightlyReservation(): void {
  const script = fileURLToPath(new URL("../../scripts/slow-e2e.sh", import.meta.url));
  execFileSync(script, ["verify", "nightly"]);
}
