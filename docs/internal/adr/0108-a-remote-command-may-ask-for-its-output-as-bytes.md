# 0108. A remote command may ask for its output as bytes

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-07
- **Issue:** [#2178](https://github.com/callstackincubator/simlock/issues/2178) (bug [#2108](https://github.com/callstackincubator/simlock/issues/2108))
- **Narrows:** [ADR 0005](0005-gateway-and-worker-modes.md) §19a ("chunks
  are UTF-8 text, so a command whose output is binary should write a file
  on the worker instead").

## Context

`device.exec` runs a `simctl`, `adb` or `devicectl` command on the worker
that holds the device and streams what the command writes back as
`output` pushes. ADR 0005 §19a made each chunk UTF-8 text. The worker
decodes the child's pipes as UTF-8, so every byte sequence that is not
valid UTF-8 becomes U+FFFD (`ef bf bd`). Under that ADR, a caller that
wanted binary output wrote a file on the worker and fetched it some other
way.

That was acceptable while the callers were scripts and the MCP
`run_on_device` tool, which read text.
Since ADR 0081, every remote `simlock adb` and `simlock simctl` (a farm
URL, `SIMLOCK_URL`, or a gateway) runs through it. So the command the
website tells users to run, `simlock adb exec-out screencap -p >
home.png`, writes a corrupted PNG remotely and a correct one locally,
where the CLI hands the tool its own terminal (#2108).

```mermaid
flowchart LR
  A[adb writes 0x89 'PNG'] --> B[worker decodes UTF-8]
  B --> C["output push: chunk '�' 'PNG'"]
  C --> D[gateway relays]
  D --> E[CLI writes UTF-8: ef bf bd 'PNG']
```

## Decision

1. `device.exec` takes an optional `output`: `"text"` (the default, and
   today's behaviour) or `"bytes"`.
2. With `"bytes"`, the worker reads the child's stdout and stderr as raw
   bytes and decodes neither. Each `output` push then carries the chunk's
   bytes as base64 and says so: `encoding: "base64"`. With `"text"`, the
   push is what it is today, with no `encoding`.
3. A gateway forwards `output` to the worker and relays each chunk to its
   caller as the same bytes. It never decodes or re-encodes one to text.
4. Inside a process, a bytes chunk is a `Uint8Array`. It turns into base64
   only where it goes onto a wire (a socket push, an SSE event), and back
   into bytes where a typed client reads it. So no caller handles base64
   unless it reads the wire itself.
5. The callers that can ask for bytes: `simlock/client` and `simlock/admin`
   `exec`, and the HTTP exec route's body. A remote `simlock adb` and
   `simlock simctl` always ask for bytes and write both streams to the
   terminal as they arrive, the same as a local passthrough.
6. The MCP tool `run_on_device` keeps text. Its caller is a model reading
   the result as text, and its result shape does not change.
7. This is a change to a contract shape, so the protocol goes up by one,
   with its minimum, the same as every other shape change. A worker older
   than its gateway is `incompatible` and is offered only an update.

```mermaid
sequenceDiagram
  participant CLI as simlock adb (remote)
  participant G as Gateway
  participant W as Worker
  CLI->>G: device.exec { output: "bytes" }
  G->>W: device.exec { output: "bytes" }
  W-->>G: output { chunk: base64, encoding: "base64" }
  G-->>CLI: output { chunk: base64, encoding: "base64" }
  Note over CLI: decodes, writes 0x89 'PNG' as is
  W-->>G: { exitCode }
  G-->>CLI: { exitCode }
```

The shapes, field bounds and the error for a bad `output` value are in
[#2178](https://github.com/callstackincubator/simlock/issues/2178)'s
Interfaces table.

## Consequences

- `simlock adb exec-out screencap -p > home.png` and `simlock simctl io
  <udid> screenshot -` write the same bytes remotely as locally.
- An HTTP or `simlock/client` caller that asks for nothing sees no change.
  One that asks for bytes decodes base64 (HTTP) or gets `Uint8Array`
  chunks (the client).
- A bytes chunk costs about a third more on the wire than the same text
  would. Only callers that ask pay it.
- An MCP agent still cannot take a binary file from `run_on_device`. It
  writes the file in the lease's folder and downloads it.
- `stdin` stays a string. `stdinFile` already sends a file's bytes.

## Alternatives considered

- **Document the limit**: no wire change. The documented `> home.png`
  command stays broken through every farm, and the local and remote CLI
  keep disagreeing.
- **Always bytes on the wire**, decoded to text at each edge (client,
  HTTP, MCP): one form on the wire. Every consumer of the push changes,
  text callers pay base64's cost, and a client library has to decode text
  across chunk boundaries that today's worker already handles.
- **Latin-1 on the worker**: bytes survive inside a string, but every
  text caller gets garbled non-ASCII output.
- **Bytes for MCP too** (an image block for a PNG): a separate change to
  the tool's result shape and how it detects a type, with no request
  behind it.
