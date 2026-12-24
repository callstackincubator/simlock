# Vendored: simslim

`src/simslim/` runs these programs, and nothing else does: a macOS worker that
may serve slim iOS simulators asks the program for its version, categories and
features when it starts, has it write a shutdown simulator's profile before the
boot (`on --no-boot`) and check it after (`verify`). A new build moves
`SIMSLIM_VERSION` in `src/simslim/answers.ts` and the recordings in
`src/simslim/fixtures/` with it.

## Upstream

|                |                                                                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository     | <https://github.com/MobAI-App/simslim>                                                                                                             |
| Author         | Interlap (MobAI), the copyright holder named in upstream's `LICENSE`                                                                               |
| Tag            | `v0.18.0`, commit `2af789335647610570bf1521e45a415b29f863ac`                                                                                       |
| Patch          | `eb28f6349616138409d8a46487f4dc21244a1c54` on `V3RON/simslim`, the commit of MobAI-App/simslim#93, kept here as [`no-boot.patch`](no-boot.patch)   |
| Version string | `0.18.0-simlock.1`, set at build time by `-X main.version`, so that `simslim version` says it is not upstream's release                            |
| License        | MIT, verbatim: [`LICENSES/simslim.MIT.txt`](LICENSES/simslim.MIT.txt); the programs carry the Go modules named under "What is inside the programs" |

## Why we carry it

simslim ships as GitHub releases and has no release with `on --no-boot` yet. The
patch (MobAI-App/simslim#93) makes `simslim on <udid> --no-boot` write the
profile to a shutdown simulator and leave it off, so a tool with its own boot
step gets a slim simulator from that boot. The maintainer decided to ship
`v0.18.0` with that one change instead of waiting for upstream. When simslim
releases the change, #2727 replaces these programs with that release and this
directory with its notice: the patch file, the version string and the build
commands go.

## What we vendored, and what we left out

Three files and their paperwork:

- `simslim-darwin-arm64` and `simslim-darwin-amd64`, the two programs, built
  from the tag plus the patch (below). Their digests are in `SHA256SUMS.txt`;
  `shasum -a 256 -c SHA256SUMS.txt` from this directory verifies them.
- `no-boot.patch`, the diff from `v0.18.0` to the patch commit, with no commit
  message and no author.

We left out upstream's source, tests, documentation, release scripts and every
other platform: simslim drives `xcrun simctl`, so a build for Linux or Windows
has nothing to do. Upstream ships no `NOTICE` file, so there is none to carry.

## Deviations

One. **The patch**: the `--no-boot` flag of `on`, which upstream does not have
yet. It touches `cmd/simslim/app.go`, `cmd/simslim/main.go`, `slim.go`, a test
file and two documentation files, and why we carry it is above. Keep it:
someone who "cleans" the programs back to upstream's `v0.18.0` removes the flag
the slim boot needs. We changed nothing else, and we do not strip, re-sign or
re-pack the programs, so what ships is what the commands below build.

The programs are **built by us, not published by upstream**, so rule 7's
"byte-identical to what upstream published" holds in its second form: they
rebuild to the same bytes from upstream's tag and the patch kept here.

## What is inside the programs

Go links every package it uses into the program, so the standard library and
the modules below are in the files we distribute. The list is the program's own
build information, and the commands below print it again:

| Inside the programs                                    | License      | Text                                       |
| ------------------------------------------------------ | ------------ | ------------------------------------------ |
| simslim itself, `github.com/mobai-app/simslim`         | MIT          | `LICENSES/simslim.MIT.txt`                 |
| the Go standard library and runtime, Go 1.26.12        | BSD-3-Clause | `LICENSES/go.BSD-3-Clause.txt`             |
| `golang.org/x/sys` v0.36.0                             | BSD-3-Clause | `LICENSES/golang-x-sys.BSD-3-Clause.txt`   |
| `github.com/aymanbagabas/go-osc52/v2` v2.0.1           | MIT          | `LICENSES/go-osc52.MIT.txt`                |
| `github.com/charmbracelet/bubbletea` v1.3.10           | MIT          | `LICENSES/bubbletea.MIT.txt`               |
| `github.com/charmbracelet/colorprofile` v0.2.3-0.2025… | MIT          | `LICENSES/colorprofile.MIT.txt`            |
| `github.com/charmbracelet/lipgloss` v1.1.0             | MIT          | `LICENSES/lipgloss.MIT.txt`                |
| `github.com/charmbracelet/x/ansi` v0.10.1              | MIT          | `LICENSES/charmbracelet-x-ansi.MIT.txt`    |
| `github.com/charmbracelet/x/cellbuf` v0.0.13-0.2025…   | MIT          | `LICENSES/charmbracelet-x-cellbuf.MIT.txt` |
| `github.com/charmbracelet/x/term` v0.2.1               | MIT          | `LICENSES/charmbracelet-x-term.MIT.txt`    |
| `github.com/lucasb-eyer/go-colorful` v1.2.0            | MIT          | `LICENSES/go-colorful.MIT.txt`             |
| `github.com/mattn/go-isatty` v0.0.20                   | MIT          | `LICENSES/go-isatty.MIT.txt`               |
| `github.com/mattn/go-runewidth` v0.0.16                | MIT          | `LICENSES/go-runewidth.MIT.txt`            |
| `github.com/muesli/ansi` v0.0.0-2023…                  | MIT          | `LICENSES/muesli-ansi.MIT.txt`             |
| `github.com/muesli/cancelreader` v0.2.2                | MIT          | `LICENSES/cancelreader.MIT.txt`            |
| `github.com/muesli/termenv` v0.16.0                    | MIT          | `LICENSES/termenv.MIT.txt`                 |
| `github.com/rivo/uniseg` v0.4.7                        | MIT          | `LICENSES/uniseg.MIT.txt`                  |
| `github.com/urfave/cli/v3` v3.10.1                     | MIT          | `LICENSES/urfave-cli.MIT.txt`              |
| `github.com/xo/terminfo` v0.0.0-2022…                  | MIT          | `LICENSES/terminfo.MIT.txt`                |

Each text is the module's own `LICENSE` file at that version, verbatim (the Go
text is `LICENSE` at the root of the Go 1.26.12 toolchain). Nothing in the list
conflicts with MIT. The programs link no C code (`CGO_ENABLED=0`).

## Rebuilding the programs to the same bytes

Needs Go 1.26.12 (the standard library is part of the bytes), `git` and any Mac
or Linux machine: the build cross-compiles. From an empty folder, with this
repository's `vendor/simslim/` as `$VENDOR`:

```sh
git clone --quiet https://github.com/MobAI-App/simslim.git src && cd src
git checkout --quiet v0.18.0
test "$(git rev-parse HEAD)" = 2af789335647610570bf1521e45a415b29f863ac
git apply "$VENDOR/no-boot.patch"
go version   # go1.26.12
for arch in arm64 amd64; do
  CGO_ENABLED=0 GOOS=darwin GOARCH=$arch go build -trimpath -buildvcs=false \
    -ldflags "-X main.version=0.18.0-simlock.1" -o "simslim-darwin-$arch" ./cmd/simslim
done
shasum -a 256 simslim-darwin-arm64 simslim-darwin-amd64   # the lines of SHA256SUMS.txt
```

Run from two clean folders these gave the same bytes on 2026-12-21. The patch
is upstream's pull request, unchanged:

```sh
git fetch --quiet https://github.com/V3RON/simslim.git eb28f6349616138409d8a46487f4dc21244a1c54
git diff v0.18.0 eb28f6349616138409d8a46487f4dc21244a1c54 | diff - "$VENDOR/no-boot.patch"
```

The libraries inside the programs, from their own build information:

```sh
go version -m "$VENDOR/simslim-darwin-arm64"   # one `dep` line per module in the table above
"$VENDOR/simslim-darwin-arm64" version         # simslim 0.18.0-simlock.1
"$VENDOR/simslim-darwin-arm64" --help | grep -- --no-boot   # prints the --no-boot option of `on`
```

The Intel program runs on an Apple silicon Mac under Rosetta.

## What is ours

Nothing inside the programs: they are upstream's code plus the patch. Ours in
this directory are `NOTICE.md`, `SHA256SUMS.txt`, and the file names under
`LICENSES/`; the license texts are the modules' own, and `no-boot.patch` is
upstream's pull request as a diff. The code that ships and checks them is ours
and is not here: `scripts/build-capture.mjs` copies them into the package,
`scripts/check-packed-simslim.mjs` runs what was packed.
