# 0104. An iOS copy keeps its app database, and its data is cloned in one call

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-03
- **Issue:** [#2070](https://github.com/callstackincubator/simlock/issues/2070) (request [#2040](https://github.com/callstackincubator/simlock/issues/2040))
- **Narrows:** [ADR 0061](0061-every-virtual-device-is-a-copy-of-a-source-and-a-baseline-is-a-named-source.md)
  §1 (a copy is a cross-set `simctl clone` of the source) and §2 (an iOS
  copy is `simctl clone`, and every clone's LaunchServices database is
  deleted before its first boot).
  [ADR 0076](0076-an-ios-clone-names-only-its-own-folders-before-its-first-boot.md)
  §3 (the swap runs beside the LaunchServices drop).
  [ADR 0090](0090-a-seed-is-settled-in-the-background-and-replaced-by-its-settled-copy.md)
  §3 (a settled seed is saved through a baseline save's steps, which
  delete that database).

## Context

A cold iOS lease takes 20 to 31 s (#2033), and a lease that finds no ready
warm simulator pays all of it. Two steps that Simlock chooses
itself take most of that time. The runs are in the comments of #2070: one
Mac, scripts that drive `simctl` as the driver does, iPhone 17 on iOS 27.2
in a device set of Simlock's own and in Xcode's own set, and iPhone 16 on
iOS 18.5 and 26.4.

- **The copy.** `simctl clone` copies the seed file by file: 5 to 21 s.
  `clonefileat` on the seed's `data/` folder is one system call and took
  under 1 s on a folder of 29,657 entries.
- **A rebuild at every boot.** The simulator's app database
  (`data/var/db/lsd/com.apple.LaunchServices-*.csstore`) stores each app's
  path, and the path holds the simulator's UDID. A copy has a new UDID, so
  ADR 0061 §2 deletes the file and the simulator builds it again. That
  adds 10 to 30 s to every boot: on iOS 27.2 in Simlock's own set as a
  wait for `simctl listapps` after `simctl bootstatus -b` returned, on the
  other runtimes and in Xcode's set inside `bootstatus` itself. A slim
  lease pays the same.

ADR 0076 already swaps the lineage's UDIDs for the copy's own in every
other file that names them. The app database was left out because the
simulator refused a swapped one: its header holds a checksum of its body
(`kCSStoreBadChecksumErr`).

That checksum is the low 16 bits of a CRC-32 over the store's body. It was
read from `CSStore2::Store::_Create` in Apple's CoreServicesStore
framework, and it gives the stored value on databases of iOS 18.0, 18.5,
26.4, 27.0 and 27.2. With the UDID swapped and the checksum written again,
the simulator kept the database in 23 of 23 boots, on iOS 18.5, 26.4 and
27.2 and in both kinds of device set; from boot to `listapps` such a copy
took 11 to 19 s where today's copy took 31 to 45 s in the same runs.
Compared with a rebuilt database of a copy of the same source, the kept
one held the same apps, paths, URL schemes, types and extensions; only the
positions of records in the file differed.

```mermaid
flowchart TD
  subgraph Before
    A1["simctl clone the source<br/>5 to 21 s"] --> B1["delete the app database,<br/>swap UDIDs in the other files"] --> C1["boot"] --> D1["the simulator rebuilds<br/>the database: 10 to 30 s"] --> E1["ready"]
  end
  subgraph After
    A2["simctl create, then clone<br/>the source's data in one call"] --> B2["swap UDIDs in every recorded file,<br/>the app database too;<br/>write its checksum"] --> C2["boot"] --> E2["ready"]
    B2 -. "the checksum rule does not<br/>fit this database" .-> F2["delete the database<br/>as before"] --> C2
    A2 -. "the one-call clone fails" .-> G2["simctl clone<br/>as before"] --> B2
  end
```

## Decision

### 1. A source keeps its app database

A baseline save and a settle no longer delete the database from the
source they make. A seed made from a throwaway already keeps it. The file
names a lineage UDID, so it is among the source's recorded files
(ADR 0076 §2).

### 2. A copy keeps the database when the checksum rule fits it

Before a copy's first boot, and before any byte of it is changed, the
driver computes the checksum of the copy's database and compares it with
the value stored in the header.

- **Equal:** the rule fits this runtime's format. The database is swapped
  with the copy's other recorded files (ADR 0076 §3), and its checksum is
  computed and written again.
- **Anything else** (another value, another header, a file the source did
  not record, a source with no database): the database is deleted, as
  ADR 0061 §2 says, and the simulator rebuilds it at boot.

So a format Simlock does not know costs time and never gives a wrong
database. The simulator is a second guard: a database whose checksum is
wrong is thrown away and rebuilt by the simulator itself.

The header's layout and the rule are in #2070's Interfaces table.

### 3. A copy is `simctl create` and one clone of the source's `data/`

`simctl create` makes a simulator of the source's device type and runtime
in the device set. Its `data/` folder is then replaced by a clone of the
source's `data/`, made by one `clonefileat` call. The copy still gets a
new UDID, both marks, the overrides and the swap, in today's order.

The call is made through the system's `/usr/bin/perl`, behind a new verb
of the filesystem port. Simlock ships no compiled helper for it.

When the clone cannot be made, the created simulator is deleted and the
copy is made with `simctl clone` as before. The daemon then uses
`simctl clone` until it restarts.

Saving a source (a seed from its throwaway, a settle, a baseline) still
uses `simctl clone`. A lease whose kind has no seed, or a stale one, makes
the seed first, so that make stays on the lease's path once per kind.

### 4. A settled seed saved before this is made again

Such a seed has no database, so its copies would rebuild one for ever. It
is stale: the next lease of its kind makes the seed again, once. A
baseline saved before this is not stale. Its copies boot as they do
today, until it is saved again.

### 5. One hardware test holds the claim

A slow-lane test leases a simulator whose database was kept and one whose
database was rebuilt, from the same source, and compares what the
simulator's own dump of each holds. A runtime that breaks the claim then
fails a test, not a lease.

## Consequences

- A lease still gets a new simulator with a new UDID, deleted when the
  lease ends. Core, the contract and the config do not change.
- Simlock depends on the layout of a private Apple file. A change to it
  makes iOS leases as slow as they are today until Simlock learns the new
  layout.
- Simlock depends on `/usr/bin/perl` for the faster copy. Without it the
  copy is as slow as today.
- A cloned `data/` folder differs from `simctl clone`'s in the group of 19
  folders, in folder modification times and in one extended attribute.
  Every boot of such a copy worked.
- A baseline's database lists the apps the baseline holds, so a lease from
  it no longer waits for them to be found again.

## Alternatives considered

- **Keep simulators between leases and give one back under its old UDID.**
  A simulator that boots under the UDID its data was saved with keeps its
  database without any rewrite. But one UDID boots once at a time, so four
  leases at once need four kept simulators on disk, each prepared by a
  boot of its own. It also needs a second mode behind a config key, and a
  UDID that repeats across leases. It measured no faster than this.
- **Keep the warm pool for iOS.** It hides the cold time for one lease per
  kind and costs a running simulator, and a lease with no ready device still pays the
cold time.
- **A compiled helper for the clone.** One more binary to build, sign and
  ship for one system call that the system's perl can make.
- **`cp -c -p -R` or `ditto --clone`.** They clone file by file: 7.5 to
  11.6 s on the folder the one call copies in under 1 s.
- **Set the group and the times back after the clone.** No boot needed
  them, and walking 29,657 entries would give back the time the clone
  saves.
- **Skip the checksum check and always rewrite.** A database of a format
  Simlock does not know would then be patched blind.
