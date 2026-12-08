# Domain

Does: The pure decisions on devices and lease requests: the state machine, spec matching, idle order, the request store and the one `SerializedDecision` lock.

## Rules

- No driver or disk I/O: the lock's callers do it outside `SerializedDecision`. Presence reads live in `presence/`, which holds state.
