# Agent identity

Does: the default requester id a frontend sends when the caller names none.

## Rules

- Imports nothing: it and `shared` are the only components the CLI's router imports statically (dependency rule `cli-router-imports-no-component-values`).
- The CLI resolves both its own requester id and the MCP server's (`mcpRequesterId`) through `resolveRequesterId`, so under a session variable they are one requester. Their fallbacks differ, so without one they are two.
