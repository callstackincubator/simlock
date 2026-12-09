# Lease files

Does: stores a lease's uploads in a folder of the worker, serves them back (a folder as a tar), copies them into and out of an app's container, and removes the folder at lease end.

## Rules

- It never checks an owner: the HTTP layer resolves the lease and passes its grant.
- A lease's folder is `<dataDir>/lease-files/<hex(lease id)>-<grantedAt>/`: a reused id starts empty; ids differing in case never share one.
- An upload goes to `.upload-<id>` and is renamed into place only after the whole body arrived. A cut or stalled body, or a refused entry, leaves nothing.
- Names compare ignoring case: a PUT removes the other spellings, a lookup prefers the exact one, a DELETE removes all. One writer per lowercase name.
- A lease's bytes count what is stored plus the other running uploads' received bytes, not the file a PUT replaces. The disk check runs once per upload or push, before its first byte.
- A gateway holds no file: it puts the caller's lease id back in the worker's refusal.
- A push hands the driver a tar of the entry (`appFiles`); a pull has it write one of a container path, unpacked beside the files and renamed into place, its bytes counted against the limits. Both remove their archive, and answer before a gateway's relay gives up; `end` aborts the driver and waits for it.
- `end` marks the lease ended, aborts its running uploads, waits for them and removes the folder; work finishing after it removes its own. Startup `sweep` removes every dead lease's folder and the upload files of the rest.
