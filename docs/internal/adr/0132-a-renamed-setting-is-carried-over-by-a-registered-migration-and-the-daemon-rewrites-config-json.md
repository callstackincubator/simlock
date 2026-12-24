# 0132. A renamed setting is carried over by a registered migration, and the daemon rewrites config.json

- **Status:** Accepted
- **Date:** 2026-12-21
- **Issue:** [#2702](https://github.com/callstackincubator/simlock/issues/2702).
  Shapes, messages and cases are in the feature's design tables.
- **Narrows:** [ADR 0099](0099-the-daemon-owns-config-json-while-it-runs-and-the-console-edits-settings-through-it.md)
  §1: the daemon also writes `config.json` with no caller asking, once
  after a start, and a settings change may touch more than the keys it
  names: it carries old names over.
- **Extends:** [ADR 0065](0065-a-driver-owns-its-config-keys-and-a-module-takes-the-sections-it-reads.md)
  §2: a driver's or a module's config entry also declares its migrations.

## Context

The databases have registered migrations; `config.json` has none. A
setting that is renamed in a release stops applying, with one warning in
the daemon log. The one rename so far, `limits` and `ramBudget` into
`capacity.config`, is folded in by code of its own in the loader on every
start, and the file keeps the old names for ever. One removed key,
`eventLog.rotateBytes`, is on a second list of its own. The next feature
(#2703) renames settings a driver owns, which the loader must not name.

Three facts bound the answer:

- An update can fail and go back. The process that puts the old version
  back is the old version's code, and it copies only the databases. A
  file the new version rewrote before it was sure to stay would leave the
  old version with names it does not know.
- `config.json` can be a link into a folder the user keeps under version
  control, or a file they may not write.
- The next version number is not known while a change is written: the
  release computes it from the commits.

```mermaid
flowchart LR
  subgraph Before
    F1[config.json] --> L1[loader: two special cases] --> C1[Config]
  end
  subgraph After
    F2[config.json] --> M[registered migrations] --> L2[loader: new names only] --> C2[Config]
    M -->|once the daemon runs| W[backup, then rewrite]
    W --> F2
  end
```

## Decision

1. **A rename or removal of a setting is one registered migration.** It
   is a pure function from the old JSON to the new JSON that also says
   what it renamed and what it dropped. The owner of the keys registers
   it: core for its own keys, a driver or an optional module on the config
   entry it already declares, and those see their own section only. The
   loader runs whatever is registered and names no key.
2. **A migration finds its work by the old name.** It does nothing when
   the old name is absent, so running it again changes nothing. Neither
   the file nor the migration holds a version number. Migrations are kept
   for good, since a user may skip any number of releases.
3. **Every read runs them, before validation.** The daemon, the gateway
   and the CLI share one loader, so none of them sees an old name. When
   the old and the new name are both set, the new one wins.
4. **The daemon rewrites the file only once it runs.** A start translates
   in memory. The file is changed after the daemon is up, its event
   history included, since a history that refuses stops the daemon after
   the start. So a start that fails and an update that goes back leave
   the user's file as it was. One case is left: a service may bring a new
   version that failed up again while the update is going back, and that
   run rewrites the file. The backup is there for it. A settings change
   that comes first writes the carried-over file itself.
5. **One backup for each update.** Before the first rewrite by a version,
   the file as it was is copied to `config.json.before-<version>`, where
   the version is the one that is running. It is written once, never
   overwritten and never deleted by Simlock. No backup, no rewrite.
6. **A link is followed, a read-only file is left alone.** Every write
   goes to the file a link points at, and the link stays, except a link to
   nothing, which a settings change replaces by a file, as before. The rewrite
   after a start leaves a file its owner may not write as it is; its old
   names are carried over in memory at every start, with a warning. A
   settings change the user asks for still replaces such a file, as
   before.
7. **An old name is read, never written.** `config set` and `settings.set`
   refuse to set or clear it, as an unknown key.

## Consequences

- A maintainer who renames a setting writes one function and its test, and
  adds it to the list of the keys' owner.
- An operator who updates finds their file changed. The daemon log says
  what changed and where the old file is; it never holds a value, except
  the name of an unknown slim category it dropped (ADR 0133).
- An operator who goes back to an older version by hand puts the backup
  back themselves.
- A joined worker's token and a gateway's webhook secrets are in the
  backup too. It is readable by its owner only, and it stays until the
  operator deletes it.
- Migrations add up. Each is a few lines and costs nothing on a file that
  has no old name.

## Alternatives

- **A version field in `config.json`.** Rejected: people write this file
  by hand and copy pieces of it, so the field would say one thing and the
  keys another.
- **A version on each migration, one backup for each.** Rejected: the
  number is not known when the change is written, and one update would
  leave several copies.
- **Rewrite before the start, and teach the updater to put the file
  back.** Rejected: the updater that runs is the old version's, so the
  first release with this would not have it.
- **Never write, translate for ever.** Rejected: the file and the
  documentation drift apart, and a user who edits it sets the same thing
  under two names.
- **Replace a link by a file.** Rejected: the user's own copy would go on
  holding the old names, and their next sync would bring them back. The
  exception is a link to nothing: there is no copy to keep, so a settings
  change replaces it.
