# Discover the device host

Use the machine list and picker from [Starting a thread](../SKILL.md#starting-a-thread).
`--local` is the environment running the picker. It reads its own opt-in.
Ordinary starts need no remote probes.

For `--hardware`, if the picker prints `probe: <environmentId> <projectId>`,
check that linked project once. Use `delegate_task` with those two target
IDs, `role: general`, `isolation: shared` and the selected profile's economy
target on that environment (`model-router.mjs target` as in the
[launch instructions](../../deliver/references/launch.md)). Give it this task:

> Read your own ID with `t3_environment_read`. Confirm it matches the
> requested environment and this Simlock project. Run only
> `node .agents/scripts/device-host.mjs <environmentId> <projectId>`
> in that checkout. Return stdout verbatim. Do no setup, worktree changes,
> device inspection or reservation. If unavailable, return `unavailable`.

Include the standalone `.agents/scripts/device-host.mjs` from this checkout
in the probe task. If the target predates that file, have it pipe those
exact contents to `node --input-type=module - <environmentId> <projectId>`
instead. Never install or update a checkout for a probe.

Follow the tool's `next`. For a completed matching task, copy its JSON
unchanged into that machine's `hostProbe`. Rerun the same picker command
once. Only a `start` line authorizes dispatch. Never reuse a probe on another
run. A missing, failed, expired or mismatched result means wait. The runner
checks permission and reservation again on the chosen host.
