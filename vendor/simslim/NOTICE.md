# Vendored: simslim

`src/simslim/` runs these programs, and nothing else does: a macOS worker that
may serve slim iOS simulators asks the program for its version, categories and
features when it starts, has it write a shutdown simulator's profile before the
boot (`on --no-boot`) and check it after (`verify`). A new release moves
`SIMSLIM_VERSION` in `src/simslim/answers.ts` and the recordings in
`src/simslim/fixtures/` with it.

## Upstream

|            |                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository | <https://github.com/MobAI-App/simslim>                                                                                                                              |
| Author     | Interlap (MobAI), the copyright holder named in upstream's `LICENSE`                                                                                                |
| Release    | `v0.19.0`, published 2026-12-23, commit `8261bb5aade68c62a3806fc10ac5e48be02b8892`: the first with `on --no-boot` (MobAI-App/simslim#93), which the slim boot needs |
| License    | MIT, verbatim: [`LICENSES/simslim.MIT.txt`](LICENSES/simslim.MIT.txt); the programs carry the Go modules named under "What is inside the programs"                  |

## What we vendored, and what we left out

Two programs and their paperwork:

- `simslim-darwin-arm64`, for Apple silicon: the one file in the release's
  `simslim-v0.19.0-macos-arm64.tar.gz`, renamed.
- `simslim-darwin-amd64`, for Intel: built by us from the release's tag (below).

Their digests are in `SHA256SUMS.txt`; `shasum -a 256 -c SHA256SUMS.txt` from
this directory verifies them.

We left out upstream's source, tests, documentation, app, Homebrew bottle and
every other platform: simslim drives `xcrun simctl`, so a build for Linux or
Windows has nothing to do. Upstream ships no `NOTICE` file, so there is none to
carry.

## Deviations

None in the code: neither program holds a change of ours, and we do not strip,
re-sign or re-pack them.

One in who built it. **The Intel program is built by us**, because upstream
publishes a program for Apple silicon only. It falls under the exception of the
vendoring rules' rule 7: anyone can rebuild it to the same bytes from upstream's
tag. It is built with `CGO_ENABLED=0`, `-trimpath` and `-buildvcs=false`, which
the published program is not built with, so that the bytes do not depend on the machine or the
folder. When upstream publishes an Intel program, that one replaces ours.

## What is inside the programs

Go links every package it uses into the program, so the standard library and
the modules below are in the files we distribute. Both programs hold the same
modules at the same versions. The list is each program's own build information,
and the commands below print it again:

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
conflicts with MIT.

Neither program links third-party C code. Upstream builds with cgo on, but no
package in simslim uses it, so nothing comes in with it: both programs load only
`libSystem` and `libresolv`, which are part of macOS (`otool -L`). Both also
carry the C source files of upstream's `autolib/` as data. They are simslim's
own, under its MIT license, and only `simslim auto`, which Simlock never runs,
compiles them.

## Checking the programs against upstream

With this repository's `vendor/simslim/` as `$VENDOR`.

**Apple silicon**, from an empty folder. Upstream publishes no checksum file; the
archive's digest here is the one GitHub shows for the release asset.

```sh
curl -sfLO https://github.com/MobAI-App/simslim/releases/download/v0.19.0/simslim-v0.19.0-macos-arm64.tar.gz
shasum -a 256 simslim-v0.19.0-macos-arm64.tar.gz
# 62df7aab1f5800688a030920f208265832a15face4f1ee230b1d4b0dfb45b92f
tar -xzf simslim-v0.19.0-macos-arm64.tar.gz
cmp simslim "$VENDOR/simslim-darwin-arm64"   # prints nothing
```

**Intel**, from an empty folder. Needs Go 1.26.12 (the standard library is part
of the bytes), `git` and any Mac or Linux machine: the build cross-compiles.

```sh
git clone --quiet https://github.com/MobAI-App/simslim.git src && cd src
git checkout --quiet v0.19.0
test "$(git rev-parse HEAD)" = 8261bb5aade68c62a3806fc10ac5e48be02b8892
go version   # go1.26.12
CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build -trimpath -buildvcs=false \
  -ldflags "-X main.version=0.19.0" -o simslim-darwin-amd64 ./cmd/simslim
cmp simslim-darwin-amd64 "$VENDOR/simslim-darwin-amd64"   # prints nothing
```

Run from two clean folders, each with its own empty module and build cache,
these gave the digest in `SHA256SUMS.txt` both times on 2026-12-24.

What the programs hold and say:

```sh
go version -m "$VENDOR/simslim-darwin-arm64"   # one `dep` line per module in the table above
"$VENDOR/simslim-darwin-arm64" version         # simslim 0.19.0
"$VENDOR/simslim-darwin-arm64" --help | grep -- --no-boot   # prints the --no-boot option of `on`
```

The Intel program runs on an Apple silicon Mac under Rosetta.

## What is ours

No code inside the programs. Ours in this directory are the build of
`simslim-darwin-amd64`, `NOTICE.md`, `SHA256SUMS.txt`, and the file names of the
programs and under `LICENSES/`; the license texts are the modules' own. The code
that ships and checks the programs is ours and is not here:
`scripts/build-capture.mjs` copies them into the package,
`scripts/check-packed-simslim.mjs` runs what was packed.
