# Alerts

Does: a gateway sends chosen fleet events to webhook destinations (ADR 0035).

## Rules

- The bus handler only queues the envelope for each listed destination and returns; building the request and every POST happen after it.
- A message is built once, as it leaves the queue, so it names the worker as the gateway knows it then; `workerLabel` falls back to the worker id.
- `stop()` aborts the try in flight, cancels timers and empties the queues; it waits for nothing.
- `test` runs beside the queues, one try, and resolves, never rejects. Its sample envelope (`alerts.test-sent`) is never on the bus. `stop()` aborts a test in flight and a test after it posts nothing; neither logs or counts in "Alerts discarded at stop". `../gateway/dispatcher.ts` maps its result to the contract's errors.
- An event a worker stamped before its latest `worker.connected` sends no alert; a gateway's own events always do.
- Logs name the destination, never its URL or secret. A failed try logs its code (`errorCode`), never an error's message.
- The queue never names a format. A new format is a directory under `formats/` plus entries in `ALERT_FORMAT_REGISTRY` and core's `ALERT_FORMATS`.
- In `formats/slack/messages.ts` every variable part goes through `part()`, which cuts and escapes it: Slack reads `&`, `<` and `>` as markup, and `<!channel>` pings a channel.
- The Slack `worker.rejected` message names what the connection claimed, never the registry.

## Known gaps

- A worker's relayed payload is not checked (the gateway replaces a non-object with `{workerId}`): a missing field prints `undefined` in a Slack message, and an age or size that is not a finite number prints `?`.
