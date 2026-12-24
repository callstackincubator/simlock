---
name: vendor-third-party-code
description: Bring someone else's code into this repository, or change what is already carried — a source tree we patch, a fork at an unreleased commit, a binary we ship, or data and strings copied into one of our files — with its license text, its notice, its checksum and its row in the inventory. Use when a change adds, updates or removes anything under `vendor/`, copies code, data or a string from another project into `src/`, `ui/`, `scripts/` or `e2e/`, upgrades a vendored artifact to a new upstream release, or when the user says "vendor this", "copy this from that repo", "bump scrcpy", "update the serve-sim code" or "do we need a license for this".
---

# Vendor third-party code

A vendored artifact is a byte this project distributes, so it must be
licensed correctly and anyone must be able to check where it came from.
Rules cited below are in
`docs/internal/agent-rules/vendor-and-third-party-code.md` unless another
file is named. The inventory is `docs/internal/VENDORED-CODE.md`; read the
row of the nearest precedent before writing a new one.

## 1. Which case is it?

| What you have                                          | It is                  | Do                                                                                                                                 |
| ------------------------------------------------------ | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| A package a registry resolves, that we never patch     | an npm dependency      | Leave it one. It never goes under `vendor/` (rule 1).                                                                              |
| `simctl`, the Android SDK, `adb`, an emulator image    | an external tool       | Nothing here. It is invoked, not carried, and never a row of the inventory (rule 12).                                              |
| A fork at an unreleased commit, a source tree we patch | vendored source        | Steps 2 to 4, then 6 to 8.                                                                                                         |
| A released artifact we ship as it is                   | a vendored binary      | Steps 2, 3 and 5, then 6 to 8.                                                                                                     |
| Data or a string taken into one of our own files       | a row in the inventory | The file's header names the source and its commit, and the inventory gains a row, as the simslim and idevice rows do. Then step 8. |
| A change to what `vendor/` already holds               | an update              | The steps of its kind again; step 7 says how an upgrade is recorded.                                                               |

`src/`, `ui/`, `scripts/` and `e2e/` hold no file this project did not
write (rule 1). Code with no upstream at all never goes under `vendor/`
(rule 2).

## 2. Fetch it once, by hand

Vendoring is a commit: you fetch the artifact once, check it, and put it
in the tree. Nothing under `vendor/` is downloaded at install, at build or
when the daemon starts, and no postinstall step reaches a registry or a
release URL for it. Pinning a version and fetching it lazily is what the
rule forbids (rule 9; `docs/internal/agent-rules/safety.md` rule 4).

## 3. Lay out the directory

One first-level directory per upstream, `vendor/<upstream>/`, holding:

- the artifact or artifacts;
- every license text they require, upstream's verbatim text, at
  `LICENSES/<upstream>.<SPDX-id>.txt`. Never a bare `LICENSE`: that name
  claims to license everything in the directory (rule 3);
- a `NOTICE.md` that states the items of rule 4, in that rule's order.
  Open the rule and write each item; the file is complete or it is not.

Where upstream ships no `NOTICE` file, `NOTICE.md` says so (rule 3). An
artifact nothing consumes yet says that too, and names the planned
consumer (rule 10).

## 4. Vendored source

- `NOTICE.md` names the commit every line came from and prints the one
  command that fetches upstream's version of a file and diffs it against
  ours. Never commit a pristine copy beside ours (rule 5).
- `NOTICE.md` carries a table of file to origin, with no line counts.
  A file that is ours in shape and upstream's in idea says so (rule 6).
- Every deviation from upstream is listed with the reason that forced it
  (rule 4).
- A directory may hold our build of that code beside it, as
  `vendor/screen-capture/` does; the per-file table is what separates ours
  from theirs (rule 2).

## 5. A vendored binary

- It is byte-identical to what upstream published. Never patch, re-pack,
  re-sign or strip it (rule 7). Exception: a program upstream does not publish
  in the form we ship, built by us from its tag, as the Intel program of
  `vendor/simslim/` is; rule 7 says what its `NOTICE.md` must show.
- `SHA256SUMS.txt` sits beside it in `shasum -c` form, so the directory
  verifies from inside it. When upstream publishes a checksum file for the
  release, check ours against it and say in `NOTICE.md` that you did
  (rule 7).
- `NOTICE.md` names everything inside the artifact that upstream bundled
  (a runtime library, annotation classes), each with its license, whether
  or not it conflicts with ours (rule 8). `vendor/scrcpy/` is the
  precedent, including a bundled license upstream itself left out.

## 6. What the package ships

Whatever the package ships from a vendored directory, the artifact or a
program built from it, ships with that directory's `NOTICE.md` and
`LICENSES/`. `scripts/build-capture.mjs` copies them into the build's
output, and `src/build-capture.test.ts` tests it (rule 8). A license kept
only in the repository never reaches whoever installs the package.

## 7. Update the three places in the same change

A change under `vendor/` updates, together (rule 11;
`docs/internal/agent-rules/always-in-scope.md` item 12):

1. the directory's `NOTICE.md`;
2. its row in `docs/internal/VENDORED-CODE.md`, every column: what,
   upstream, version or commit, license, where it lives, who consumes it,
   and the command that re-verifies it;
3. the index in `vendor/README.md`.

A toolchain upgrade of a vendored artifact is a new commit or release in
those three places, not an edit of the old one (rule 11). For vendored
source, the diff command in `NOTICE.md` shows what differs from upstream
at the new commit.

Third-party code that stays outside `vendor/` and is still shipped or
installed has its own table in VENDORED-CODE.md, "What is third-party but
not vendored".

## 8. Run

```
pnpm exec vitest run --project unit src/source-hygiene.repo.test.ts
```

It checks the shape: the license text, `NOTICE.md`, the digest, each
first-level directory's row in the inventory, and that a vendored binary
is left out of the text scan only where a `SHA256SUMS.txt` pins it. Then
run the row's own "Re-verify with" command and the tests of what consumes
the artifact.
