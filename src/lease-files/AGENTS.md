# Lease files

Does: stores a lease's uploads in a folder of the worker, serves them back (a folder as a tar), copies them into an app's container and a path of one back, and removes the folder at lease end.

## Rules

- It imports no `node:fs` (the `Filesystem` port) and never checks an owner: the HTTP layer resolves the lease and passes its grant.
- A lease's folder is `<dataDir>/lease-files/<hex(lease id)>-<grantedAt>/`: a reused id starts empty, and ids that differ in case never share one.
- An upload goes to `.upload-<id>` and is renamed into place only after the whole body arrived (folders unpack as it arrives). A cut or stalled body, or a refused entry, leaves nothing.
- Names compare ignoring case: a PUT removes the other spellings, a lookup prefers the exact one, a DELETE removes all. One writer per lowercase name (`FILE_BUSY`).
- A lease's bytes count what is stored plus the other running uploads' received bytes, not the file a PUT replaces. The disk check runs once per upload or push, before its first byte.
- A gateway holds no file: it puts the caller's lease id back in the worker's refusal.
- A push hands the driver a tar of the entry through `appFiles` and removes it after any end. It answers before a gateway's relay gives up, though the driver has not returned; `end` aborts it and waits for the driver.
- A pull has the driver write a tar of the container path to `.upload-<id>.tar`, unpacks it into `.upload-<id>` and renames its one top entry into place, replacing what held the name; the archive's bytes count against the file and lease limits as the driver reports them, and one writer per name holds. It answers as a push does (300 s).
- `end` marks the lease ended, aborts its running uploads, waits for them and removes the folder; work that finishes after it removes its own. Startup `sweep` removes every dead lease's folder and the upload files of the rest.
