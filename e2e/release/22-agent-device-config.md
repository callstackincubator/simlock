# agent-device on a worker: runner built at start, idle runner kept, home folder

Needs: iOS, agent-device. Docs: `using-devices/agent-device.mdx`, `reference/configuration.mdx` ("capabilities.agent-device").
Features: #2265 (runner built at start), #2263 (`iosRunnerIdleStopMs`), PR #2469 (`capabilities.agent-device.home`).

## Setup

1. `mkdir -p $WORK/adhome`. Find this home's agent-device daemons later with `pgrep -fl "simlock-home=$WORKER"`.

## Steps

1. `$SL daemon stop && $SL daemon start`. Within 10 min, `grep "agent-device:" $WORKER/daemon.log | tail -5`.
2. Connect as the guide says, session rc-ad1. Time `open --platform ios` (the first after the start), `snapshot`, `close`.
3. `config set capabilities.agent-device.iosRunnerIdleStopMs -1`, then `abc`; note each answer.
4. `config set capabilities.agent-device.iosRunnerIdleStopMs 0`, restart. rc-ad1: `open --platform ios` with the guide's
   way to keep the lease on close; `snapshot`; `close`. Wait 6 min. `open` again on the same lease, `snapshot` timed; close and release.
5. `config set capabilities.agent-device.home relative/path`; note the answer. Then set it to `$WORK/adhome`, and restart
   the worker with `AGENT_DEVICE_HOME=/tmp/rc-wrong` in its environment. `ps eww <pid>` of both agent-device daemons.
6. Unset `home`, restart (no `AGENT_DEVICE_HOME` in the environment); `ps eww` of both again.

## Must see

- Step 1: One of the log lines the guide's runner paragraph implies: `built the iOS runner in N s`, `the iOS runner is
  already built`, or a warning saying the first open builds it. The worker served commands meanwhile.
- Step 2: The first `open` takes no runner build (compare with the build time in step 1).
- Step 3: Both refused, naming the key.
- Step 4: The second `snapshot` reuses the runner: seconds, not the 20 s or more of a runner start.
- Step 5: The relative path is refused; both daemons carry `AGENT_DEVICE_HOME=$WORK/adhome`, never `/tmp/rc-wrong`.
- Step 6: No `AGENT_DEVICE_` variable in either daemon's environment.

## Failure

- No runner log line, a runner restarted under `0`, an invalid value accepted, or the worker's own `AGENT_DEVICE_HOME` passed through.

Unset every key you set, remove `$WORK/adhome`, restart. Leave no session or lease.
