# Dispatch

Does: the transport-facing dispatch kernel (`runDispatch`, `DispatchError`, the handover-scope check, the owner-routed facts, the credential events) that the daemon, HTTP and the gateway share, so none of them imports the daemon.
Flows: [daemon](../daemon/AGENTS.md), [device.exec](../../docs/internal/flows/device-exec.md).

## Rules

- Nothing here imports a daemon file, a driver or `src/core` at run time: the daemon hands in what it owns. `DispatchSession.relays` is typed `SessionRelays`, which the daemon's `RelayConnection` satisfies, and the error classifier is injected into HTTP, never read here.
- Only the hosts (`src/daemon`, `src/cli`) import the daemon; a component that needs a daemon-composed value takes it as a dependency.
- A handover credential reaches only the operations `dispatch-scope.ts` lists; an operation nobody listed stays refused.
