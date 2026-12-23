# 0147. An update installs only a release it has checked, and an older one only when asked

- **Status:** Proposed
- **Date:** 2026-12-23
- **Issue:** none yet. Messages, limits and test cases belong to the feature that follows.
- **Narrows:** [ADR 0042][42] §5 (what the call checks before it answers), §7 (one `npm i -g`, and an `.npmrc` in
  the data folder), §8 (how the rollback installs) and §10 (any version by name; an older release finds out
  at its start that it cannot read the database); [0099][99] §5 (one more key set only on the machine).
- **Extends:** [0126][126] §3 (what a release says about itself in `package.json`) and [0140][140] §1 (one more
  finding for both roles).
- **Leaves as they are:** ADR 0032 (`engines`), 0036 §5, 0041, 0132 and 0138 §9; and the proposed 0125 (PR #2432),
  whose rollout only sends newer releases, and 0142 (PR #2815) §8, the worker's own say over its gateway.

## Context

**Goal: what an update installs is what Simlock's release workflow built, an older version is never an
accident, and an operator hears when their Node lacks security fixes.**

| Fact | Tried or read |
| --- | --- |
| Every release since 0.5.0 has a signed statement (npm provenance): this repository, `release.yml` on `main`, the commit, and the SHA-512 of the package | read from npm for 0.12.0 |
| `npm i -g` checks the download against the hash its registry gives. It does not check who built it | npm 10.9.9, 11.21.3 and 12.2.3 |
| `npm audit signatures` refuses global installs. In a folder it does not say that a statement is missing, or whose it is. The npm of Node 22 cannot print it | the same three |
| Through a mirror (Verdaccio) that command fails, for want of the registry's keys. The package is the same, byte for byte | npm 10 and 11 |
| The `sigstore` library accepts our statement for our workflow, and refuses another repository or a changed hash, in 0.4 to 1.6 seconds | Node 22, 24 and 26 |
| None of the 108 packages Simlock installs has an install script | the lockfile's production tree |
| The daemon asks npm for a version with one set of settings and installs with another: only the first reads an `.npmrc` in the data folder | the same three |

An older version is installed as readily as a newer one. If it cannot read the newer `state.db`, it refuses to
start, and the updater puts the newer one back: safe, but the daemon is down meanwhile.

## Decision

1. **The release is checked before any lease is held.** Once the version is known, a short-lived process
   reads its statement and checks the signature, that it names this repository and `release.yml` on
   `main`, and the hash. It uses the `sigstore` library, about 40 small packages, none with an install script.
2. **Then it is downloaded aside, and only then switched.** Once the leases have ended, the updater
   installs into a folder of its own in the data folder and compares the hash. It then runs `npm i -g --offline`
   from that download, so what was checked is what is installed. Nothing is stopped before that.

3. **No install scripts**: `--ignore-scripts` on every install. npm 12 already skips them for a global
   install. A repository test fails when a production dependency gains one.
4. **A failed check says which kind it is.**
   - *The statement is wrong or missing:* `UPDATE_NOT_VERIFIED`. The old daemon goes on and takes leases. The
     message names the version and says not to install it by hand before asking.
   - *It could not be fetched:* `UPDATE_RESOLVE_FAILED`, as for an npm that does not answer. A 0125 rollout
     skips such a worker, and halts on the first kind.
5. **No registry setting.** npm's own settings decide, as today, and a mirror is fine because the hash is
   signed. The statement is read from the mirror, or else from `registry.npmjs.org`; the library also asks
   sigstore's server for its keys. All steps now read the user's npm settings.
6. **`update.verify: false` turns the check off**, for a machine that reaches neither. It is set only on the
   machine itself, like a key that names a program. `doctor` names it.
7. **An older version needs `--allow-downgrade`**, on `simlock update` and `worker update`, and `allowDowngrade` over
   HTTP. `daemon.update` keeps its frozen shape: the command asks it for the running version and compares.
   It guards against a slip, not against an operator. Older than 0.5.0 is by hand only: no statement.
8. **A release publishes its database versions** beside `oldestWorker`. An update to one that cannot read
   this daemon's databases is refused at once. For releases without them, the rollback stays the net.
9. **A rollback is not checked again.** It reinstalls the version that ran before, without scripts, since a
   machine that is down must come back.
10. **`doctor` warns when the daemon's Node lacks security fixes**, and nothing is refused. The list ships with
    each release: 22.24.0, 24.24.0 and 26.15.1 today, and any line Node no longer supports. The remedy names
    `simlock daemon install` for a service. The updater runs on the daemon's Node, so it is covered; the CLI's own
    Node is not looked at. `engines` stays `>=22.13`, which is what the code needs.

**Why those versions.** The [releases of 9 December][n1] fix how TLS checks an address in a certificate, which
can matter for an uplink or webhook to an IPv6 address. [26.15.1][n2] fixes a critical fault in
`JSON.parse`, which 26.15.0 still has; 22 and 24 are not affected. Node's release index does not mark it
as a security release, so a person keeps the list, and a weekly check reminds them.

### What it does not protect

- **The first `npm i -g simlock`**, an update by hand, and the update to the first release with this, which the
  old updater installs.
- **The packages Simlock depends on.** npm checks their hashes against the registry's, as today.
- **A release our own workflow built from a bad commit.**
- **Another program of the same user**, which can change the install or the settings.

## Who notices

| Who | What changes | Migrated by itself |
| --- | --- | --- |
| Who updates from npm, or a mirror with internet access | A few seconds more, about 50 MB for a moment, one more host (sigstore) | Yes |
| Machines that reach only a mirror | Updates are refused, with the setting in the message. The daemon runs on | No: `update.verify: false` on each |
| Who has an `.npmrc` in Simlock's data folder | It is no longer read | No: move it to the user's own |
| Who runs a fork or a rebuilt package | Its updates are refused | No: the same setting |
| Who goes back with `--version` | The flag, in scripts too | No: the refusal names it |
| Daemons on an older Node | A `doctor` warning. Everything runs | No: Node is the user's |
| Agents and CI | Nothing | |

**Installs.** Fresh and upgraded ones behave the same, and no file is changed, so a read-only `config.json`
needs nothing unless it needs the setting. An older release ignores the key and does not check.

## Order of work

First decisions 3, 7, 8 and 10, each alone; 7 and 10 move the protocol version. Then 1, 2, 4, 5, 6 and 9
together, before 0125 updates anything by itself.

## Consequences

- The repository, workflow file or branch can move only after a release that accepts both names.
- **Not proven:** the whole flow end to end; a company proxy; Windows; mirrors other than Verdaccio.

## Alternatives

- **`npm audit signatures` in a folder.** No new package, but the gaps in the table above.
- **A pinned `update.registry`.** The signed hash makes the source unimportant, and copying a registry from npm's
  settings would leave its login behind.
- **Warn and install when the check fails.** Nobody reads a warning in an update that runs by itself.
- **Refuse to start on an older Node.** An update would then fail and go back over a patch version, and a
  distribution's Node may have the fix under an older number.
- **Raise `engines`.** npm only warns, but Yarn 1 and `engine-strict` refuse, also for `@simlock/e2e` in CI.

[42]: 0042-simlock-updates-itself-through-a-frozen-call-and-a-detached-updater.md
[99]: 0099-the-daemon-owns-config-json-while-it-runs-and-the-console-edits-settings-through-it.md
[126]: 0126-a-gateway-serves-workers-one-release-older.md
[140]: 0140-doctor-on-a-gateway-checks-the-gateway-itself.md
[n1]: https://nodejs.org/en/blog/vulnerability/december-2026-security-releases
[n2]: https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability
