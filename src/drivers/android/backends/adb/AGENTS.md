# Android phone backend

Does: enrolled phones on the default adb server.
Flows: [Android](../../AGENTS.md).

## Rules

- The 5037 server is never started, stopped or adopted on purpose, but a physical `adb` command (`listAttachedPhysical`'s `devices -l` too) may start it when nothing listens. Under `android.networkDevices` (ADR 0080) a phone is its `ro.serialno`, not its address.
- Before every command `DefaultAdbServerGate.check`: the 5037 server's protocol must equal Simlock's `adb version` (nothing listening is open). A mismatch or unreadable answer sends no command and shows as advisory `adb-protocol-mismatch`.

## Known gaps

- **A physical command can restart a 5037 server of another protocol (ADR 0022 §5).** adb's client restarts one started between the gate and the command. Run every adb on the host from one platform-tools.
