# The macOS service survives a Node upgrade

Needs: worker home, a GUI login. Docs: `worker/daemon.mdx` ("daemon install").
Feature: #2015.

## Setup

1. `launchctl list | grep com.callstack.simlock` and `ls ~/Library/LaunchAgents | grep simlock`. Anything there: BLOCKED
   (the maintainer's own service); touch nothing.

## Steps

1. `$SL daemon install`; `plutil -p ~/Library/LaunchAgents/com.callstack.simlock.worker.plist`; `$SL daemon status`.
2. `$SL daemon install` again; `plutil -p` again; `$SL status`.
3. `$SL daemon uninstall`; `$SL daemon status`; `ls ~/Library/LaunchAgents | grep simlock`. `$SL daemon start`.

## Must see

- Step 1: `Service installed: com.callstack.simlock.worker (launchd)`; `ProgramArguments` starts with `/usr/bin/env`,
  not a versioned Node path; the plist keeps `SIMLOCK_HOME=$WORKER`; status ends `Service: installed (launchd, com.callstack.simlock.worker)`.
- Step 2: `Stopped the running daemon; leases are kept.`; the same program path as step 1; running.
- Step 3: `Service: not installed`; no plist left; the worker runs again from the terminal.

## Failure

- A versioned Node path in the plist, a second install that changes the program path, or a plist left after uninstall.

Leave no service installed.
