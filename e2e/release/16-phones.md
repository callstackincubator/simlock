# Phones and MCP

Needs: an iPhone or Android phone on USB. None attached: BLOCKED. Docs: `worker/enrol-phones.mdx`, `using-devices/lease-a-phone.mdx`, `reference/mcp-tools.mdx`.

## Setup

1. Enrol each attached phone (`$SL device add ...`, as the page says).

## Steps

1. `$SL mcp` on stdio: `initialize`, `notifications/initialized`, then `tools/call` `list_devices` (a here-doc piped in).
2. `$SL status --json`: devices with `physical: true`, not deleted.
3. Lease a phone with `--detach`; `list_devices` again; release.
4. `$SL device remove <id>` for each phone this scenario enrolled.

## Must see

- Step 1: Models and OS versions for both platforms and a `physicalDevices` array.
- Step 2: The same phones as step 1, each once, with platform, model, OS, class and state.
- Step 3: The phone shows `leased`, and no entry names who holds it.
- Step 4: The phones are gone from `status`.

## Failure

- A phone missing from or doubled in MCP, or a holder's name in MCP.
