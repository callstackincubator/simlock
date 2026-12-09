# Lease files

Does: stores the files and folders a lease's holder uploads in a folder of the worker, serves a file back (with byte ranges) and a folder as a tar, lists and deletes them, and removes the folder when the lease ends.

## Rules

- The module imports no `node:fs`: every read and write goes through the `Filesystem` port. It never checks an owner; the HTTP layer resolves the lease for the caller and passes the lease's grant.
- A lease's folder is `<dataDir>/lease-files/<hex(lease id)>-<grantedAt>/`, so a new lease with a reused id starts empty and two ids that differ only in case never share a folder.
- An upload goes to `.upload-<id>` in the folder and is renamed into place only after the whole body arrived (folders unpack as they arrive). A cut or stalled body, or a refused entry, leaves nothing visible.
- Names are compared ignoring case: a PUT removes the other spellings, a lookup prefers the exact spelling, a DELETE removes every spelling. One writer per lowercase name (`FILE_BUSY`).
- A lease's bytes count what is stored plus the other running uploads' received bytes; the file a PUT replaces is not counted. The disk check runs once per upload, before the first byte is stored.
- A folder's download answers 200 before it reads the folder, so an entry that changes or vanishes while it is read ends the body with an error, never a status.
- A gateway holds no file. The worker names its own lease id in a refusal; the gateway puts the caller's back.
- `end` marks the lease ended, aborts its running uploads, waits for them and removes the folder; an upload or folder creation that finishes after that removes its own work. `sweep` at startup removes every folder whose lease is not live, upload temporary files included.
