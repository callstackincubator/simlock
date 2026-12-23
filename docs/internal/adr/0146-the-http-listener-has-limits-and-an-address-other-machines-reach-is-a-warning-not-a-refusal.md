# 0146. The HTTP listener has limits, and an address other machines reach is a warning, not a refusal

- **Status:** Proposed
- **Date:** 2026-12-23
- **Issue:** none yet. Messages, limits and test cases belong to the feature that follows.
- **Narrows:** [ADR 0033][33] §6 (a follow stream now has two more ends); [0081][81] §1 and §2 (a session
  with a valid token may be refused for the number of open ones); [0040][40] §2 (two more error codes in
  the base set of every route).
- **Leaves as they are:** ADR 0005 §4 (one port for callers and workers), 0011, 0035 §3 (which webhook URLs are
  accepted), 0039, 0099, 0132 and 0140; and the proposed 0142 (PR #2815), 0144 and 0145 (PR #2817).

## Context

**Goal: one busy or forgotten client cannot crowd out the others, and an operator knows when their
daemon can be reached without HTTPS.**

| Today, read in the code | |
| --- | --- |
| The listener is on `127.0.0.1` unless an operator sets `http.host` | Reaching it from outside is already a choice |
| `doctor` warns about any other address, and about a webhook sent to a private address written as a number | Only who runs `doctor` hears it |
| Every API route but `/v1/healthz` needs a token or a signed proxy identity. None reads a cookie | A `Host` check would protect nothing more |
| Headers have 60 seconds, Node's default. A request has no limit, because uploads are long | |

**How people set `http.host`.** `127.0.0.1` with a proxy on the same machine is the documented way, and
Tailscale Serve works the same. `0.0.0.0` is documented for a trusted VPN. In a container it is needed
even with an HTTPS proxy in front. So the address alone does not say if the traffic is encrypted.

**Measured** on built gateways of our own, on loopback, macOS, Node 22.22.3 and 24.14.0:

| Open at once | Memory for each | Files for each | `/v1/healthz` meanwhile |
| --- | --- | --- | --- |
| 900 idle connections | 2 to 15 KB | 1 | 0.5 ms, as with none |
| 900 event streams on one token | 24 to 38 KB | 1 | 0.4 ms |
| 450 sessions on one token | 5 to 32 KB | 1 | 0.5 ms |

Node raises its own file limit at start, here from 256 to 1,048,575.

**What real use holds open.** A console tab: one stream. A remote `simlock lease` or MCP server: one
session. A caller that follows a lease: one stream. A CI fleet with 200 devices at once on one token,
each with a stream and a session: 400.

## Decision

1. **An address other machines reach is a warning where it is set and where it starts.** `config set
   http.host`, `daemon start` and the daemon log each say, in one line, that Simlock does no TLS, and link
   the HTTPS page. `doctor` goes on warning. Nothing is refused, and there is no key to confirm.
2. **Request headers must arrive within 15 seconds.** Node looks every 30, so a connection that sends
   none is closed after 15 to 45. It gets a 408, as today. Bodies stay unlimited, for uploads.
3. **One caller may hold 1,000 long-lived connections**: streams, sessions, screens, input and tunnels
   together. `http.maxStreamsPerCaller` changes it.
   - A caller is a token, or a person behind a sign-in proxy. A handed-over lease counts for its owner's
     token. The registry that closes a revoked token's connections does the count, and learns of people.
   - One more gets a 429, also instead of a WebSocket upgrade. The message names the token, how many it
     holds and the setting, and says to close some or to give each job a token of its own.
   - What is open stays open. Short requests are not counted.
4. **The listener holds 4,096 connections.** `http.maxConnections` changes it.
   - Above that, a new connection is accepted, its first request is answered with a 503 that names the
     setting, and it is closed. Node's own limit resets a connection without a word, so it is only the
     last stop, at twice the number.
   - A worker's uplink and `/v1/healthz` are served above the limit: a crowd of callers must not take
     workers out of the fleet.
   - The daemon logs when it is reached, at most once a minute. At 38 KB each, 4,096 streams are 150 MB.
5. **An event stream whose client has read nothing for 60 seconds is closed**, as is one with more than
   1,000 events waiting. Command output is not: it waits for its reader, as today.
6. **No `Host` allowlist and no address filter.**
   - `Host`: without a token a caller gets the health answer and the console's files, which hold no data.
     Behind a sign-in proxy, the identity is a signed header that only the proxy adds.
   - Addresses: behind a proxy on the same machine every caller is `127.0.0.1`. The firewall, the VPN's
     rules or the proxy see the real address. The HTTPS page gets an example for Caddy.
7. **Webhook destinations keep today's rule**: `https://`, or `http://` to this machine. Over `https://` the
   certificate must match before anything is sent; a redirect is not followed and the answer is dropped.
   Chat servers often have private addresses, so a refusal would stop real alerts for little gain.

### What it does not protect

- **Tokens on plain HTTP.** The warning tells the operator; only HTTPS or a VPN hides them.
- **Many short requests.** That is for the proxy or the network.
- **Callers that share one token** from each other: they share its 1,000.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| Daemons on `127.0.0.1` | The limits below | Yes, defaults |
| Daemons on another address | They start as before. One more line from `config set` and `daemon start`, on stderr, and in the log | Yes. A script that takes any stderr output as failure must allow it |
| Callers with more than 1,000 streams on one token | A 429 that names the setting | No: more tokens, or the setting |
| Gateways with more than 4,096 connections | New callers get a 503; workers do not | No: the setting |
| A client on a very slow link | Its headers must arrive in 15 seconds, not 60 | No |
| A client that stops reading events, such as a paused program | Its stream ends after a minute. The console connects again by itself; a script must do so | No |
| CI, agents and console users below the limits; gateways with webhooks | Nothing | |

**Installs.** Fresh and upgraded ones get the same defaults, and no file is changed, so a read-only
`config.json` needs nothing. An older release ignores the two keys with a line in its log.

## Order of work and consequences

First decisions 1, 2 and 5, which change no contract. Then 3 and 4, in one protocol change.
A new long-lived route must enter the registry, as today, and is then counted.
**Not proven:** the 503 and 429 through real proxies; the measurements on Linux and Windows.

## Alternatives

- **Refuse to start without `http.exposure: "behind-tls-proxy"` or `"insecure"`.** Reaches everyone, but Simlock
  cannot check the answer, so it becomes a line people copy. Existing setups could keep starting through
  the *pinned default* of ADR 0141 (Proposed, PR #2814) §7, but a container that keeps no `state.db` has
  no pin and would stop at an update.
- **Private webhook addresses only with `allowPrivate: true`.** It can be done without breaking anyone:
  existing destinations get the key as a pinned default, names included. New ones, set only on the
  gateway's machine, are checked when set and when sent: `https.request` takes a `lookup` function, so the
  checked address is the one used, with one lookup (tried on Node 22 and 24). Behind a proxy set with
  `NODE_USE_ENV_PROXY` only numbers could be checked. A refused destination would show in `doctor`, the log
  and `alerts test`. Not chosen, for the reasons in decision 7.
- **64 connections for each token.** Too few for a CI fleet on one token.

[33]: 0033-a-sign-in-proxy-is-a-second-way-to-sign-in-and-auth-is-one-module.md
[40]: 0040-every-http-route-is-declared-once-and-the-openapi-document-is-built-from-the-declarations.md
[81]: 0081-a-remote-caller-speaks-the-daemon-protocol-over-one-websocket-path-with-its-tokens-identity.md
