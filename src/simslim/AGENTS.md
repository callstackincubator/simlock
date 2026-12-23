# Simslim

Does: runs the simslim program Simlock ships, which turns off an iOS simulator's background services, and reads its answers.
Flows: [simulator backend](../drivers/ios/backends/simctl/AGENTS.md).

## Rules

- Only this module runs simslim or knows an iOS service's name (ADR 0133).
- Started once per daemon. Any other version or answer shape makes it `unavailable` until a restart.
- `on` exiting 0 proves nothing; `verify` exits 1 for a mismatch and an error, and only JSON is a mismatch.
- A call at its limit ends its process group. No call sees the daemon's `SIMSLIM_*` variables.
- `settings-file.ts` sets only entries simslim does not manage: `ios.slim.exclude` off, others back on.

## Known gaps

- **A comma in the device root** splits simslim's `--set`, so slimming fails.
