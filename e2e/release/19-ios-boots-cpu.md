# iOS boots one at a time, and status shows device CPU

Needs: iOS, Android. Docs: `reference/configuration.mdx` ("ios.simulator.maxConcurrentBoots"), `worker/monitoring.mdx`, `reference/events.mdx`.
Features: #2304 (boot line), #2354 (device CPU).

## Setup

1. `config set warmPool.enabled false`; iOS capacity at least 2 (`config get capacity` names the key); restart.
   `config get ios.simulator.maxConcurrentBoots` answers `1` (the default).

## Steps

1. In one Bash call, start two `$SL lease --platform ios --mode slim --detach --ttl 10m` at the same moment, each
   timed (`date +%s.%N` before and after), both to logs. Then `grep -i boot $WORKER/daemon.log | tail -20`.
2. Release both. `config set ios.simulator.maxConcurrentBoots 2`, restart, repeat step 1. Release both.
3. `config set ios.simulator.maxConcurrentBoots 0`, then `abc`: note each answer.
4. Lease iOS (full) and Android, `--detach --ttl 10m`. Wait 75 s. `$SL status`, `$SL status --json`, `$SL events --since 3m`.
5. Release both; `$SL status --json` at once.

## Must see

- Step 1: The two boots do not overlap in the log; the first grant comes clearly before the second (give both seconds).
- Step 2: The two boots overlap; the gap between the grants is smaller than in step 1.
- Step 3: Both refused, naming the key; the stored value stays `2`.
- Step 4: Each device line ends with `(CPU <n> cores, first minute <n> CPU-seconds)`, as `monitoring.mdx` shows; the
  JSON has `cpu.cores` and `cpu.firstMinuteSeconds` for both; one `device.cpu-measured` per device, with
  `cpuSeconds`, `windowMs`, `mode`, `platform`.
- Step 5: No `cpu` for the released devices; no warning per device in the log.

## Failure

- Boots that overlap under `1`, a refused key accepted, a device with no CPU after a minute, or two `device.cpu-measured` for one device.

Unset `ios.simulator.maxConcurrentBoots`, restore `warmPool.enabled` and capacity, restart.
