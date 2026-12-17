#!/usr/bin/env sh
# Merges a delivery PR only when its mechanical gates pass (delivery rule 15).
#
#   .agents/scripts/merge-pr.sh <pr>
#
# A PR in a stack (a feature's task PRs, delivery rule 15) is merged with every PR below it, so
# every one of them must pass the gates; `gh stack merge` then merges them bottom to top, all or
# nothing. Gates, in order, for each: the PR is open and not a draft; it carries no needs-hardware label;
# fast-track.mjs's exit check passes for every bug it fixes, the one its `bug/<n>` branch names and
# each its body closes (delivery rule 17); its body
# passes pr-body-check.mjs (a `## Review` section with its counts line, no "spec needs" line,
# the agent footer, routed quality checks and feature integration on the top PR); external-findings.mjs counts no CodeRabbit finding nobody answered, as its
# review threads stand at that moment (the gate waits for no review; a read of the threads that
# GitHub refuses stops nothing and prints `merge-pr: #<pr> review threads not read, ...` on
# stderr); every CI check passed or was skipped; from a `refactor/<n>` branch,
# refactor-check.mjs passes (delivery rule 18); and GitHub calls it mergeable. The gates before CI,
# and whether agents are paused (paused.mjs), are read again right before the merge; a PR whose
# head is not the commit its checks were read on is not merged. A single PR's merge names that
# SHA; `gh stack merge` takes none, so a stack's merge is unpinned after that last comparison. Waits up to 30 minutes for pending checks. Prints the first gate
# that fails and exits 1, or exits 2 when checks are still pending at the deadline. While it
# waits it prints one line per poll to stderr, `merge-pr: #<pr> pending <n> check(s) (<up to 3
# names>), <m> min waited`, and `merge-pr: #<pr> re-running the failed jobs of run <id>: <jobs>`
# for each run it re-runs.
#
# When the PRs it merges close the last open sub-issues of the top PR's feature, every
# `docs/internal/adr/NNNN-*.md` they add or change must read `**Status:** Accepted` (not
# Proposed, not "not yet implemented") at the top PR's head (delivery rule 10), checked first.
#
# Red CI gets one re-run of its failed jobs when no failure is this PR's to fix: every red
# check is a job GitHub cancelled (no runner came), or every test that failed is named by an
# open `flaky-test` issue (testing rule 5). MERGE_PR_POLL_SECONDS sets the poll interval.
# The repo is GH_REPO, else the origin remote's owner/name.
#
# Agents may not run `gh pr merge` themselves (.claude/settings.json); this script is the one
# place a delivery PR is merged from.
set -eu

target=${1:?usage: merge-pr.sh <pr>}
fail() {
  echo "not merged: $*" >&2
  exit 1
}

# why: a cloud session's GitHub proxy refuses GraphQL, which `gh pr`, `gh issue` and
# `gh repo view` use, so this script calls repo-scoped REST only. The one exception is the read
# of the review threads (external-findings.mjs), which REST cannot answer and may fail.
nwo=${GH_REPO:-$(git remote get-url origin | sed -E 's#\\#/#g; s#\.git$##; s#.*[/:]([^/:]+/[^/]+)$#\1#')}
api() {
  at=$1
  shift
  gh api -X GET "repos/$nwo/$at" "$@"
}
pull() { api "pulls/$pr" -q "$1"; }

# why: `gh api --paginate` follows Link headers to numeric-ID repository URLs, which the proxy
# also refuses, so pages are requested by number. The filter must print one line per item.
paged() {
  at=$1 filter=$2 page=1
  while :; do
    batch=$(api "$at" -f per_page=100 -f page="$page" -q "$filter")
    [ -z "$batch" ] || printf '%s\n' "$batch"
    [ "$(printf '%s' "$batch" | grep -c '')" -ge 100 ] || return 0
    page=$((page + 1))
  done
}

poll=${MERGE_PR_POLL_SECONDS:-30}

unpaused() { paused=$(GH_REPO=$nwo node "$(dirname "$0")/paused.mjs") || fail "$paused"; }
unpaused
closing='(close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)[[:space:]]+#[0-9]+'

# why: each line is `<bucket> <link> <name>` in the buckets `gh pr checks` printed, so a red
# check reads as it did before the port to REST; `-` stands for a missing link.
# Reads the checks of $sha, which the caller sets.
checks() {
  paged "commits/$sha/check-runs" '.check_runs[] | (if .status != "completed" then "pending"
    elif .conclusion == "success" or .conclusion == "neutral" then "pass"
    elif .conclusion == "skipped" then "skipping" elif .conclusion == "cancelled" then "cancel"
    else "fail" end) + " " + (.details_url // "-") + " " + .name'
  paged "commits/$sha/status" '.statuses[] | (if .state == "pending" then "pending"
    elif .state == "success" then "pass" else "fail" end) + " " + (.target_url // "-") + " " + .context'
}

# why: Waits for every check to settle, then sets `bad` to the ones that did not pass or skip.
# Called directly, never in $( ), so its exits end the script.
red_checks() {
  started=$(date +%s)
  deadline=$((started + 1800))
  while :; do
    sha=$(pull .head.sha)
    all=$(checks)
    checks=$(printf '%s' "$all" | sed 's/^\([^ ]*\) [^ ]* /\1 /')
    [ -n "$checks" ] || fail "PR #$pr has no CI checks"
    echo "$checks" | grep -q '^pending ' || break
    [ "$(date +%s)" -lt "$deadline" ] || {
      echo "not merged: checks still pending after 30 minutes" >&2
      exit 2
    }
    pending=$(echo "$checks" | sed -n 's/^pending //p')
    echo "merge-pr: #$pr pending $(echo "$pending" | grep -c '') check(s) ($(echo "$pending" |
      head -n 3 | paste -sd , - | sed 's/,/, /g')), $((($(date +%s) - started) / 60)) min waited" >&2
    sleep "$poll"
  done
  bad=$(echo "$checks" | grep -v -e '^pass ' -e '^skipping ' || true)
}

rerunnable_runs() {
  flaky=$(api issues -f labels=flaky-test -f state=open -f per_page=100 \
    -q '.[] | select(.pull_request == null) | .title, .body // ""' |
    grep -oE '(e2e|src|ui)/[A-Za-z0-9_./-]+\.(test|spec)\.tsx?' || true)
  red=$(checks | grep -e '^fail ' -e '^cancel ' || true)
  others=$(echo "$red" | sed 's/^[^ ]* [^ ]* //' | grep -vxE 'Quality|Console' || true)
  echo "$red" | grep . |
    while read -r bucket link name; do
      # why: Quality and Console only sum up the CI jobs they need and fail when one was
      # cancelled, so next to a red job, judging them would call that job's cancel this PR's to
      # fix. Red alone, they were cancelled themselves and are re-run like any job.
      case $name in Quality | Console) [ -z "$others" ] || continue ;; esac
      run=$(echo "$link" | sed -n 's#.*/actions/runs/\([0-9][0-9]*\).*#\1#p')
      [ -n "$run" ] || { echo none; continue; }
      if [ "$bucket" = fail ]; then
        failed=$(gh run view "$run" --log-failed | grep -E ' FAIL |\) \[[a-z]+\] › ' |
          grep -oE '(e2e|src|ui)/[A-Za-z0-9_./-]+\.(test|spec)\.tsx?' | sort -u || true)
        [ -n "$failed" ] || { echo none; continue; }
        for f in $failed; do
          echo "$flaky" | grep -qxF "$f" || { echo none; continue 2; }
        done
      fi
      echo "$run"
    done | sort -u
}

# why: the gates a person or the fast track can change while CI runs (a label, the day's merges, the
# body); they run before the CI wait and again right before the merge.
holds() {
  [ "$(pull .state)" = open ] || fail "PR #$pr is not open"
  [ "$(pull '.draft | tostring')" = false ] || fail "PR #$pr is still a draft"
  pull '.labels[].name' | grep -qx needs-hardware && fail "PR #$pr is labelled needs-hardware"
  fixes=$({
    pull .head.ref | sed -n 's#^bug/\([0-9][0-9]*\)$#\1#p'
    pull '.body // ""' | grep -oiE "$closing" | grep -oE '[0-9]+$' || true
  } | sort -u)
  for bug in $fixes; do
    node "$(dirname "$0")/fast-track.mjs" "$bug" --pr "$pr" ||
      fail "PR #$pr is held by the fast track (above)"
  done
  position=--merge-member
  if [ "$pr" = "$target" ]; then position=--merge-target; fi
  node "$(dirname "$0")/pr-body-check.mjs" "$pr" "$position" || fail "PR #$pr body fails pr-body-check.mjs (above)"
  # why: nothing else makes anyone read what the review bot found. A read GitHub refuses (a cloud
  # session's proxy refuses GraphQL) must not leave every PR unmergeable, so it only says so.
  if unanswered=$(GH_REPO=$nwo node "$(dirname "$0")/external-findings.mjs" "$pr" --count 2>&1); then
    [ "$unanswered" -eq 0 ] || fail "PR #$pr has $unanswered CodeRabbit finding(s) nobody answered:" \
      'reply to each thread with "fixed in <sha>", "filed #<n>" or "not so: <evidence>" and resolve it' \
      "(list: node .agents/scripts/external-findings.mjs $pr)"
  else
    echo "merge-pr: #$pr review threads not read, so unanswered CodeRabbit findings are not checked:" \
      "$(echo "$unanswered" | sed -n '1s/^.*review threads not read: //p')" >&2
  fi
}

gates() {
  holds

  red_checks
  if [ -n "$bad" ]; then
    runs=$(rerunnable_runs)
    if [ -n "$runs" ] && ! echo "$runs" | grep -qx none; then
      echo "PR #$pr: re-running the failed jobs once: cancelled, or failed only on open flaky-test issues"
      for run in $runs; do
        jobs=$(echo "$all" | grep -e '^fail ' -e '^cancel ' | grep "/actions/runs/$run/" |
          sed 's/^[^ ]* [^ ]* //' | paste -sd , - | sed 's/,/, /g')
        echo "merge-pr: #$pr re-running the failed jobs of run $run: $jobs" >&2
        gh run rerun "$run" --failed || fail "could not re-run the failed jobs of run $run (above); run the gate again"
      done
      sleep "$poll"
      red_checks
    fi
  fi
  [ -z "$bad" ] || fail "CI not green on PR #$pr: $(echo "$bad" | tr '\n' ';')"
  green="$green $pr=$sha"

  # why: last of the PR's own gates, since it prepares two worktrees and runs the mutants.
  if pull .head.ref | grep -qE '^refactor/[0-9]+$'; then
    node "$(dirname "$0")/refactor-check.mjs" --pr "$pr" ||
      fail "PR #$pr fails refactor-check.mjs (above; delivery rule 18)"
  fi

  # why: GitHub computes mergeability lazily; `null` (not computed yet) settles within seconds.
  for _ in 1 2 3 4 5 6; do
    mergeable=$(pull '.mergeable | tostring')
    [ "$mergeable" = null ] || break
    sleep $((poll < 5 ? poll : 5))
  done
  case $mergeable in
    true) ;;
    null) fail "GitHub has not computed whether PR #$pr is mergeable" ;;
    *) fail "GitHub reports PR #$pr as not mergeable" ;;
  esac
}

# why: a feature's ADRs flip to Accepted when it closes (delivery rule 10), and the stack that
# closes its last open sub-issue is the last chance to see that they did.
adr_status() {
  closed=$(for p in $members; do api "pulls/$p" -q '.body // ""' | grep -oiE "$closing" || true; done |
    grep -oE '[0-9]+$' | sort -u)
  issue=$(api "pulls/$target" -q '.body // ""' | grep -oiE "$closing" | grep -oE '[0-9]+$' | head -n 1 || true)
  [ -n "$issue" ] || return 0
  feature=$(api "issues/$issue/parent" -q .number 2>/dev/null) || return 0
  for n in $(paged "issues/$feature/sub_issues" '.[] | select(.state == "open") | .number'); do
    echo "$closed" | grep -qx "$n" || return 0
  done
  head=$(api "pulls/$target" -q .head.sha)
  adrs=$(for p in $members; do paged "pulls/$p/files" '.[] | select(.status != "removed") | .filename'; done |
    grep -E '^docs/internal/adr/[0-9]{4}-[^/]*\.md$' | sort -u || true)
  for adr in $adrs; do
    status=$(api "contents/$adr" -f ref="$head" -H 'Accept: application/vnd.github.raw' |
      awk '/^- \*\*Status:\*\*/ { on = 1; printf "%s", $0; next }
        on && /^[[:space:]]+[^[:space:]]/ { printf " %s", $0; next } { on = 0 }')
    case $status in
      *"not yet implemented"*) ;;
      "- **Status:** Accepted"*) continue ;;
    esac
    fail "#$target closes the last open sub-issue of #$feature, and $adr reads \"$(echo "${status:-no Status line}" | cut -c1-80)\"; flip it to Accepted first (delivery rule 10)"
  done
}

stack=$(api "stacks?pull_request=$target" \
  -q '[.[] | select(.open)][0].pull_requests // [] | .[] | select(.state == "open") | .number')
members=$(echo "$stack" | sed "/^$target\$/q")
[ -n "$members" ] || members=$target
adr_status
# why: a commit pushed after CI passed would merge unchecked; the merge names the SHA CI passed.
checked() { echo "$green" | tr ' ' '\n' | sed -n "s/^$1=//p"; }
green=
for pr in $members; do gates; done
for pr in $members; do
  holds
  [ "$(pull .head.sha)" = "$(checked "$pr")" ] ||
    fail "PR #$pr got a new commit while the gate ran; run the gate again"
done
unpaused

if [ "$members" = "$target" ]; then
  if ! out=$(gh api -X PUT "repos/$nwo/pulls/$target/merge" -f merge_method=squash \
    -f sha="$(checked "$target")" 2>&1); then
    # why: the last open PR of a stack whose lower PRs merged is still stacked, and GitHub
    # refuses a plain merge of a stacked PR.
    case $out in
      *stack*) gh stack merge "$target" --yes --squash ;;
      *) fail "$out" ;;
    esac
  fi
else
  gh stack merge "$target" --yes --squash
fi
echo "merged #$(echo "$members" | tr '\n' ' ' | sed 's/ $//; s/ / #/g')"
