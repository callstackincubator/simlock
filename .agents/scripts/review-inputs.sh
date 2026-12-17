#!/usr/bin/env sh
# Builds the blind inputs for the pre-merge reviews of a PR (delivery rule 14) and prints the
# directory's path as the last line on stdout.
#
#   .agents/scripts/review-inputs.sh <pr> [<previous commit> [<previous base>]]
#
# A PR whose branch is in a fork is refused, exit 66: nothing of an outside commit is checked out
# or installed before the maintainer calls it safe (delivery rule 22; screen-pr.mjs asks).
#
# A previous commit that is no ancestor of the head (the branch was rebased or the stack synced)
# is mapped to its rebased equivalent when its base is given: the same number of commits from
# the new base, each with the same patch-id as its old counterpart. Any difference (a conflict
# resolved, a commit dropped) stays incomplete, as a rebased history nobody can map is.
#
# The directory holds, when each exists:
#
#   diff.patch             with no previous commit: the PR's diff against its base, as GitHub
#                          shows it
#   commit                 the PR head the directory was built from
#   base, merge-base       immutable actual PR base tip and fork
#   previous               validated ancestor for targeted checks
#   previous-mapped-from   the previous commit as given, when it was mapped across a rebase
#   review-protocol.md     review policy from the pinned base, when present
#   kind                   what .agents/scripts/diff-kind.mjs calls the diff: adr-only,
#                          docs-only, comments-only, tests-only, full or large; it sets which
#                          reviews run
#   fix.patch              with a previous commit, instead of diff.patch: what the PR itself
#                          changed since, without what a merge of the base brought in (a
#                          conflict shows as its markers resolved)
#   findings.json          with a previous commit: a copy of the findings file the previous
#                          check left in its own inputs (the newest `review-<pr>.*` directory
#                          beside this one built from that commit), for this check to carry on
#   stale-refs.txt         what .agents/scripts/stale-refs.sh finds for the PR: lines anywhere in
#                          the repo that still name something the diff removed, or a word the
#                          Retired words section of issue.md or feature.md names; with a previous
#                          commit, only what fix.patch removed
#   briefs/                only the pinned review skill's lens briefs
#   test-commands.md       permitted commands from the same revision's write-tests skill
#   issue.md               the issue the PR closes: the second segment of a <kind>/<n> branch
#                          (feature/<n>-adr[-suffix] is the feature <n>), else the first "Closes #n" in the PR body
#   feature.md             the issue's parent: its GitHub parent, else its "Part of #n" line
#   triage.md              a bug's triage report: the last comment with a Simplest fix section,
#                          then every comment with a Decision section, in thread order
#   spec/                  every ADR that issue.md, feature.md, triage.md or the diff's ADR hunks
#                          name, as the base has it; every rule file listed under Rules in play;
#                          and, when there is an issue, always-in-scope.md
#   rules/                 every file in docs/internal/agent-rules/, and the ADR index as
#                          adr-index.md
#   tests-after-red.patch  each later change to a file a `test:` commit wrote (a build cycle's
#                          failing test, or a bug's reproduction), but a `test:` commit that
#                          only adds lines; with a previous commit, only those after it
#   assumptions.md         the PR body's `Assumption:` lines (coding rule 2)
#   hardware.md            with triage.md, for testing rule 9: the report's first `Seen on:` line
#                          (else `Seen on: not stated`); the PR body's `No hardware test:` lines
#                          (else `No hardware test line: none`); then `Hardware tests in the
#                          diff:` and each added or changed file under e2e/slow-* or a
#                          fixtures/ or recordings/ folder of src/, indented two spaces (else
#                          ` none` on that line)
#   moved-since-triage.txt with triage.md: when its Reproduction has a `Commit <sha>.` line and
#                          that commit is an ancestor of the merge-base, each commit from it to
#                          the merge-base (`%h %s`, newest first) that touched a file the PR's
#                          diff touches or a path:line the report names (a file deleted
#                          since too), with those files under it indented two spaces; else
#                          one line starting `nothing:` (none did)
#                          or `unknown:` (no Commit line, or the commit is not in that history)
#   external-findings.md   always, in every round: what external-findings.mjs lists for the PR
#                          as it is now, the unresolved review threads a review bot (CodeRabbit)
#                          opened that nobody answered, each with an id (E1, E2), its thread's
#                          node id, its path:line and the bot's text, quoted as data; one line
#                          saying none when there is none, that the read failed when GitHub
#                          refused it (the review is valid without the list), or that a replay
#                          reads none
#
# Nothing else: never the rest of the PR body, commit messages, or any other comment. Rules, ADRs
# and briefs come from the base branch, so a PR cannot rewrite what it is judged by. REVIEW_HEAD,
# REVIEW_BASE and REVIEW_RULES (below) replay a frozen snapshot. Whatever it looks
# for and cannot find, it says on stderr, with one summary line at the end, which also counts the
# external findings (`unread` when the read failed, `replay` in a replay), says whether the body
# has a `No hardware test:` line and counts the commits in moved-since-triage.txt (`unknown`
# when it says unknown or there is no triage report). The repo is GH_REPO,
# else the origin remote's owner/name.
set -eu

pr=${1:-}
previous=${2:-}
previous_base=${3:-}
case $pr in
  '' | *[!0-9]*)
    echo "usage: review-inputs.sh <pr number> [<previous commit> [<previous base>]]" >&2
    exit 64
    ;;
esac
say() { echo "review-inputs: $*" >&2; }

# why: a cloud session's GitHub proxy refuses GraphQL, which `gh pr`, `gh issue` and
# `gh repo view` use, so this script calls repo-scoped REST only. The one exception is the read
# of the review threads (external-findings.mjs), which REST cannot answer and may fail.
nwo=${GH_REPO:-$(git remote get-url origin | sed -E 's#\\#/#g; s#\.git$##; s#.*[/:]([^/:]+/[^/]+)$#\1#')}
api() {
  at=$1
  shift
  gh api -X GET "repos/$nwo/$at" "$@"
}
head_ref=$(api "pulls/$pr" -q .head.ref)
base_ref=$(api "pulls/$pr" -q .base.ref)
pr_body=$(api "pulls/$pr" -q '.body // ""' | tr -d '\r')

# why: a review's worktree is prepared with `pnpm install`, which runs what the PR's own
# package.json says. A fork's commit runs on no machine before the maintainer calls it safe.
outside=$(api "pulls/$pr" -q 'if (.head.repo.full_name // "") == (.base.repo.full_name // "") then "" else (.head.repo.full_name // "a deleted fork") end')
if [ -n "$outside" ]; then
  say "PR $pr comes from $outside: no review runs on an outside commit (delivery rule 22). Ask first: node .agents/scripts/screen-pr.mjs $pr --ask"
  exit 66
fi

# why: The PR head through GitHub's pull ref, which outlives a deleted branch. The temporary ref is
# per PR, so two reviews running at once do not overwrite each other's.

# why: a replay (REVIEW_HEAD and REVIEW_BASE, full SHAs, both or neither) reviews a frozen
# snapshot of a PR that may be merged and whose branches may be gone, so the SHAs must already be
# local (review-replay.sh fetches refs/replay/<pr>/...). REVIEW_RULES names the commit rules,
# briefs and the protocol come from instead of the base, so an old snapshot can be reviewed with
# new instructions; the ADRs and the spec still come from the base, as the PR was judged then.
if [ -n "${REVIEW_HEAD:-}${REVIEW_BASE:-}" ]; then
  if [ -z "${REVIEW_HEAD:-}" ] || [ -z "${REVIEW_BASE:-}" ]; then
    say "REVIEW_HEAD and REVIEW_BASE go together"
    exit 64
  fi
  head=$(git rev-parse --verify "$REVIEW_HEAD^{commit}" 2>/dev/null) || {
    say "REVIEW_HEAD $REVIEW_HEAD is not a local commit"
    exit 65
  }
  base=$(git rev-parse --verify "$REVIEW_BASE^{commit}" 2>/dev/null) || {
    say "REVIEW_BASE $REVIEW_BASE is not a local commit"
    exit 65
  }
  say "replay: head $head, base $base"
else
  git fetch -q origin "+refs/heads/$base_ref:refs/remotes/origin/$base_ref"
  git fetch -q origin "+refs/pull/$pr/head:refs/review-inputs/$pr"
  head=$(git rev-parse "refs/review-inputs/$pr")
  git update-ref -d "refs/review-inputs/$pr"
  base=$(git rev-parse "origin/$base_ref")
fi
rules_ref=${REVIEW_RULES:-$base}
if [ -n "${REVIEW_RULES:-}" ]; then
  rules_ref=$(git rev-parse --verify "$REVIEW_RULES^{commit}" 2>/dev/null) || {
    say "REVIEW_RULES $REVIEW_RULES is not a local commit"
    exit 65
  }
  say "rules, briefs and the protocol from $rules_ref"
fi
fork=$(git merge-base "$base" "$head")
if [ -n "$previous" ]; then
  previous=$(git rev-parse --verify "$previous^{commit}" 2>/dev/null) || {
    say "previous commit is unavailable; assessment incomplete"
    exit 65
  }
  mapped_from=
  if ! git merge-base --is-ancestor "$previous" "$head"; then
    if [ -z "$previous_base" ]; then
      say "previous commit is not an ancestor of head (rebased?); pass its base to map it, else assessment incomplete"
      exit 65
    fi
    previous_base=$(git rev-parse --verify "$previous_base^{commit}" 2>/dev/null) || {
      say "previous base is unavailable; assessment incomplete"
      exit 65
    }
    n=$(git rev-list --count --no-merges "$previous_base..$previous")
    old_ids=$(git rev-list --reverse --no-merges "$previous_base..$previous" | while read -r c; do git show "$c" | git patch-id --stable | cut -d' ' -f1; done)
    new_ids=$(git rev-list --reverse --no-merges "$base..$head" | head -n "$n" | while read -r c; do git show "$c" | git patch-id --stable | cut -d' ' -f1; done)
    if [ "$n" -gt 0 ] && [ "$old_ids" = "$new_ids" ]; then
      mapped_from=$previous
      previous=$(git rev-list --reverse --no-merges "$base..$head" | sed -n "${n}p")
      say "previous $mapped_from mapped across the rebase to $previous ($n commits, same patch-ids)"
    else
      say "previous commit is not an ancestor of head and its $n commits do not match the rebased history by patch-id; assessment incomplete"
      exit 65
    fi
  fi
  # why: the previous commit merged with the base the head holds, so that a later merge of the
  # base is not read as the PR's change. A conflict exits 1 and still writes the tree.
  merged=$(git merge-tree --write-tree "$previous" "$fork") || [ $? -eq 1 ] || merged=
  since=$(printf '%s\n' "$merged" | head -n 1)
  if ! git cat-file -e "$since^{tree}" 2>/dev/null; then
    say "previous commit cannot be merged with the base; assessment incomplete"
    exit 65
  fi
fi

tmp=${TMPDIR:-/tmp}
out=$(mktemp -d "${tmp%/}/review-$pr.XXXXXX")
# why: on Windows mktemp answers with an MSYS path (/tmp/...) that node and git cannot open.
! command -v cygpath >/dev/null 2>&1 || out=$(cygpath -m "$out")
mkdir "$out/spec" "$out/rules"

[ -n "$previous" ] || git diff "$fork" "$head" >"$out/diff.patch"
echo "$head" >"$out/commit"
echo "$head_ref" >"$out/head-ref"
echo "$base" >"$out/base"
echo "$fork" >"$out/merge-base"
[ -z "$previous" ] || echo "$previous" >"$out/previous"
[ -z "${mapped_from:-}" ] || echo "$mapped_from" >"$out/previous-mapped-from"
skills=.agents/skills
# why: git show does not follow symlinks. Select the real tree in the pinned revision,
# including reviews and replays from before the compatibility link was reversed.
if [ "$(git cat-file -t "$rules_ref:$skills" 2>/dev/null || true)" != tree ]; then
  skills=.claude/skills
fi
review=$skills/review
if git cat-file -e "$rules_ref:$review/REVIEW.md" 2>/dev/null; then
  git show "$rules_ref:$review/REVIEW.md" >"$out/review-protocol.md"
  briefs=$review/references
  git show "$rules_ref:$skills/write-tests/SKILL.md" | awk '
    /^## / { selected = ($0 == "## Tests agents run") }
    selected { print }
  ' >"$out/test-commands.md"
  if [ ! -s "$out/test-commands.md" ]; then
    say "missing Tests agents run at $rules_ref"
    exit 65
  fi
else
  # why: frozen reviews and stacked PRs may still name a base from before skill-owned procedures.
  briefs=.agents/briefs
  if git cat-file -e "$rules_ref:docs/internal/REVIEW.md" 2>/dev/null; then
    git show "$rules_ref:docs/internal/REVIEW.md" >"$out/review-protocol.md"
  fi
fi
node "$(dirname "$0")/diff-kind.mjs" "$fork" "$head" >"$out/kind"
if [ -n "$previous" ]; then
  git diff "$since" "$head" >"$out/fix.patch"
  # why: the check before this one wrote its findings into its own inputs; a later check adds to
  # that file, and one that finds nothing reports it as it stands.
  last=$(ls -dt "${tmp%/}/review-$pr".* 2>/dev/null | while read -r d; do
    if [ -f "$d/findings.json" ] && [ "$(cat "$d/commit" 2>/dev/null)" = "${mapped_from:-$previous}" ]; then
      echo "$d"
      break
    fi
  done || true)
  if [ -n "$last" ]; then
    cp "$last/findings.json" "$out/findings.json"
  else
    say "no findings.json in an earlier inputs directory of PR #$pr built from the previous commit; this check starts a new one"
  fi
fi
mkdir "$out/briefs"
for f in $(git ls-tree --name-only "$rules_ref" "$briefs/"); do
  case "$f" in "$briefs"/review-*.md) ;; *) continue ;; esac
  git show "$rules_ref:$f" >"$out/briefs/$(basename "$f")"
done

for f in $(git ls-tree --name-only "$rules_ref" docs/internal/agent-rules/); do
  git show "$rules_ref:$f" >"$out/rules/$(basename "$f")"
done
git show "$rules_ref:docs/internal/adr/README.md" >"$out/rules/adr-index.md"

issue=
case $head_ref in
  bug/* | feature/* | refactor/* | task/*)
    n=${head_ref#*/}
    # why: a feature's ADR branch is feature/<N>-adr (or -adr-<suffix>); its issue is the feature <N>.
    case $head_ref in feature/[0-9]*-adr | feature/[0-9]*-adr-*) n=${n%%-adr*} ;; esac
    case $n in '' | *[!0-9]*) ;; *) issue=$n ;; esac
    ;;
esac
if [ -z "$issue" ]; then
  issue=$(printf '%s\n' "$pr_body" \
    | grep -oiE '(^|[^[:alnum:]])(close[sd]?|fix(e[sd])?|resolve[sd]?):? +#[0-9]+' \
    | head -n 1 | grep -oE '[0-9]+$' || true)
fi

parent= play= rules= assumed=0 hardware=none moved=unknown
if [ -n "$issue" ]; then
  api "issues/$issue" -q '.body // ""' | tr -d '\r' >"$out/issue.md"
  labels=$(api "issues/$issue" -q '.labels[].name')

  parent=$(api "issues/$issue" -q '.parent_issue_url // empty' 2>/dev/null || true)
  parent=${parent##*/}
  if [ -z "$parent" ]; then
    parent=$(grep -m 1 -oE '^Part of #[0-9]+' "$out/issue.md" | grep -oE '[0-9]+' || true)
  fi
  if [ -n "$parent" ]; then
    api "issues/$parent" -q '.body // ""' | tr -d '\r' >"$out/feature.md"
  fi

  if printf '%s\n' "$labels" | grep -q '^bug:'; then
    # why: `gh api --paginate` follows Link headers to numeric-ID repository URLs, which the
    # proxy also refuses, so pages are requested by number. Each page prints its length first.
    page=1 triage= decisions=
    while :; do
      got=$(api "issues/$issue/comments" -f per_page=100 -f page="$page" -q 'length,
        ([.[] | select((.body // "") | test("(^|\n)## Simplest fix"))] | last | .body // empty)')
      last=$(printf '%s\n' "$got" | tail -n +2)
      [ -z "$last" ] || triage=$last
      # why: each element ends in \001 because command substitution strips trailing newlines, which
      # would join the last decision of one page to the first of the next; the marks go after.
      more=$(api "issues/$issue/comments" -f per_page=100 -f page="$page" -q '
        [.[] | select((.body // "") | test("(^|\n)## Decision[ \t]*(\r?\n|$)")) | "\n" + .body + "\n\u0001"] | join("")')
      decisions=$decisions$more
      [ "$(printf '%s\n' "$got" | head -n 1)" -ge 100 ] || break
      page=$((page + 1))
    done
    if [ -n "$triage" ]; then
      { printf '%s\n' "$triage"; printf '%s' "$decisions" | tr -d '\001'; } | tr -d '\r' >"$out/triage.md"
    fi
    if [ ! -s "$out/triage.md" ]; then
      rm -f "$out/triage.md"
      say "bug #$issue has no triage report (no comment with a '## Simplest fix' section)"
    fi
  fi

  for f in "$out/issue.md" "$out/feature.md"; do
    [ -f "$f" ] || continue
    play="$play$(awk '
      /^#+[ \t]/ { inside = ($0 ~ /^#+[ \t]+Rules in play[ \t]*$/); next }
      inside { print }
    ' "$f")"
  done
  for f in "$out"/rules/*.md; do
    name=$(basename "$f" .md)
    [ "$name" != adr-index ] || continue
    if printf '%s\n' "$play" | grep -qiE "(^|[^[:alnum:]-])$name(\.md|[[:space:]]+rules?)([^[:alnum:]-]|$)"; then
      cp "$f" "$out/spec/$name.md"
      rules="$rules $name"
    fi
  done
  if [ -z "$play" ]; then
    say "no Rules in play in #$issue${parent:+ or #$parent}"
  elif [ -z "$rules" ]; then
    say "Rules in play names no file in docs/internal/agent-rules/"
  fi

  if [ -f "$out/rules/always-in-scope.md" ]; then
    cp "$out/rules/always-in-scope.md" "$out/spec/always-in-scope.md"
  else
    say "docs/internal/agent-rules/always-in-scope.md is not on $base"
  fi

  printf '%s\n' "$pr_body" \
    | grep -E '^[[:space:]]*([-*][[:space:]]+)?Assumption:' >"$out/assumptions.md" || true
  if [ -s "$out/assumptions.md" ]; then
    assumed=$(grep -c . "$out/assumptions.md")
  else
    rm -f "$out/assumptions.md"
  fi

  if [ -f "$out/triage.md" ]; then
    # why: testing rule 9's `No hardware test:` reason sits in the PR body, which no reviewer
    # reads otherwise, and is judged against where the report says the bug showed.
    nohw=$(printf '%s\n' "$pr_body" | grep -E '^No hardware test:' || true)
    [ -z "$nohw" ] || hardware=yes
    changed=$(git diff --no-renames --name-only "$fork" "$head")
    hwtests=$(git diff --no-renames --name-only --diff-filter=AM "$fork" "$head" \
      | grep -E '^e2e/slow-|^src/(.+/)?(fixtures|recordings)/' || true)
    {
      printf '%s\n' "$triage" | grep -m 1 -E '^Seen on:' || echo "Seen on: not stated"
      printf '%s\n' "${nohw:-No hardware test line: none}"
      if [ -n "$hwtests" ]; then
        echo "Hardware tests in the diff:"
        printf '%s\n' "$hwtests" | sed 's/^/  /'
      else
        echo "Hardware tests in the diff: none"
      fi
    } | tr -d '\r' >"$out/hardware.md"

    # why: a triage report is read at one commit; a base that changed its files since is a
    # picture the fix and its decisions may rest on stale.
    seen_at=$(printf '%s\n' "$triage" | tr -d '\r' | awk '
      /^#+[ \t]/ { inside = ($0 ~ /^#+[ \t]+Reproduction[ \t]*$/); next }
      inside && /^Commit [0-9a-f]+\.?[ \t]*$/ { print $2; exit }
    ' | tr -d '.' | grep -E '^[0-9a-f]{7,40}$' || true)
    if [ -z "$seen_at" ]; then
      echo "unknown: the triage report names no commit" >"$out/moved-since-triage.txt"
    elif ! at=$(git rev-parse --verify -q "$seen_at^{commit}") \
      || ! git merge-base --is-ancestor "$at" "$fork"; then
      echo "unknown: $seen_at is not in the PR's base history" >"$out/moved-since-triage.txt"
    else
      named=$(printf '%s\n' "$triage" | grep -oE '[[:alnum:]_.@/-]+:[0-9]+' | sed 's/:[0-9]*$//' \
        | sort -u | while read -r p; do
          # why: a file the base deleted since the report is at the report's commit only.
          if git cat-file -e "$fork:$p" 2>/dev/null || git cat-file -e "$at:$p" 2>/dev/null; then
            echo "$p"
          fi
        done)
      set -f
      old_ifs=$IFS
      IFS='
'
      paths=$(printf '%s\n%s\n' "$changed" "$named" | grep . | sort -u || true)
      : >"$out/moved-since-triage.txt"
      # why: \001 marks a commit's line, so a file name that looks like one stays a file name; with
      # no path, git log would list every commit.
      [ -z "$paths" ] || git --literal-pathspecs log --format='%x01%h %s' --name-only "$at..$fork" -- $paths \
        | awk '/^\001/ { print substr($0, 2); next } NF { print "  " $0 }' >"$out/moved-since-triage.txt"
      IFS=$old_ifs
      set +f
      moved=$(grep -c '^[^ ]' "$out/moved-since-triage.txt" || true)
      [ -s "$out/moved-since-triage.txt" ] \
        || echo "nothing: the files the report and the diff name did not change between the report's commit and the PR's base" \
          >"$out/moved-since-triage.txt"
    fi
  fi
else
  say "PR #$pr closes no issue (branch $head_ref, no 'Closes #n' in the body)"
fi

# why: after the issue bodies, so the sweep also lists the words their Retired words sections name.
set --
if [ -z "$previous" ]; then
  for f in "$out/issue.md" "$out/feature.md"; do [ ! -f "$f" ] || set -- "$@" "$f"; done
fi
"$(dirname "$0")/stale-refs.sh" "${since:-$fork}" "$head" "$@" >"$out/stale-refs.txt"
# why: always written, so a reviewer can tell "the sweep found nothing" from "the sweep did not run".
[ -s "$out/stale-refs.txt" ] || echo "(the sweep found no line naming anything the diff removed)" >"$out/stale-refs.txt"

changed_adrs=$(git diff --name-only "$fork" "$head" -- docs/internal/adr/ \
  | grep -oE 'adr/[0-9]{4}-' | grep -oE '[0-9]{4}' || true)
adrs=$({
  cat "$out/issue.md" "$out/feature.md" "$out/triage.md" 2>/dev/null || true
  git diff "$fork" "$head" | awk '
    /^diff --git / { adr = ($4 ~ /^b\/docs\/internal\/adr\/[0-9]/); next }
    adr && /^\+/ && !/^\+\+\+/ { print }
  '
} | grep -oE 'ADRs?[ -]?[0-9]{4}((,? and |, | & |/)[0-9]{4})*|adr/[0-9]{4}-' \
  | grep -oE '[0-9]{4}' | sort -u || true)
for n in $adrs; do
  path=$(git ls-tree --name-only "$base" docs/internal/adr/ | grep "/$n-" | head -n 1 || true)
  if [ -n "$path" ]; then
    git show "$base:$path" >"$out/spec/$(basename "$path")"
  elif ! printf '%s\n' "$changed_adrs" | grep -qx "$n"; then
    say "ADR $n is named but is on neither $base nor this diff"
  fi
done

# why: the final diff hides a test deleted or loosened after it was first committed failing, so
# every later change to a file a `test:` commit wrote goes in, but a later `test:` commit that
# only adds lines: that is the next build cycle's test.
red=$(git log --reverse --format='%H %s' "$base..$head" | awk '$2 == "test:" { print $1; exit }')
if [ -n "$red" ]; then
  set -f
  written=" "
  : >"$out/tests-after-red.patch"
  for c in $(git rev-list --reverse --no-merges "$base..$head"); do
    files=$(git diff-tree --no-commit-id --name-only -r "$c")
    later=
    for f in $files; do
      case $written in *" $f "*) later="$later $f" ;; esac
    done
    subject=$(git log -1 --format=%s "$c")
    if [ -n "$later" ] && ! { [ -n "$previous" ] && git merge-base --is-ancestor "$c" "$previous"; }; then
      removed=$(git diff --numstat "$c^" "$c" -- $later | awk '{ n += $2 } END { print n + 0 }')
      case $subject in
        test:*) [ "$removed" -eq 0 ] || git show --format='commit %H %s' "$c" -- $later ;;
        *) git show --format='commit %H %s' "$c" -- $later ;;
      esac >>"$out/tests-after-red.patch"
    fi
    case $subject in test:*) for f in $files; do written="$written$f "; done ;; esac
  done
  set +f
else
  say "no 'test:' commit on $head_ref: no tests-after-red.patch"
fi

# why: the threads are the PR's as it is today, which says nothing of a frozen snapshot; and a
# review without the bot's findings is still a review, so a refused read fails nothing.
if [ -n "${REVIEW_HEAD:-}" ]; then
  external=replay
  echo "The external review findings of PR #$pr are not read in a replay." >"$out/external-findings.md"
elif ! external=$(GH_REPO=$nwo node "$(dirname "$0")/external-findings.mjs" "$pr" \
  --out "$out/external-findings.md" 2>"$out/external-findings.err"); then
  why=$(sed -n '1s/^.*review threads not read: //p' "$out/external-findings.err")
  say "the review threads of #$pr were not read (${why:-no reason given}): no external findings"
  external=unread
  echo "The external review findings of PR #$pr were not read (${why:-no reason given}); the review is valid without them." \
    >"$out/external-findings.md"
fi
rm -f "$out/external-findings.err"

say "#$pr at $(git rev-parse --short "$head"): issue ${issue:-none}, parent ${parent:-none}," \
  "ADRs $(ls "$out/spec" | grep -c '^[0-9]'), rules in play:${rules:- none}," \
  "assumptions $assumed, hardware line $hardware, moved since triage $moved, red commit $(if [ -n "$red" ]; then git rev-parse --short "$red"; else echo none; fi)," \
  "external findings $external ($out/external-findings.md)"
echo "$out"
