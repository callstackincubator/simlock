# Evaluating a cheaper reviewer model

The maintainer's procedure for changing who reviews; [REVIEW.md](../../.agents/skills/review/REVIEW.md)
is what a reviewer runs. No review agent opens this file.

Before promoting a cheaper code reviewer, freeze at least 20 representative
historical PR snapshots: at least 10 known-bug and 10 clean, covering ordinary
features, test-only, documentation, stacks, tiny risky and large mechanical
changes. Preserve pre-fix commits and ground-truth defects separately from
reviewer inputs. Run the advanced model and the candidate on the same inputs, blind to labels and
each other's outputs. Have a maintainer adjudicate disputed ground truth.
Score canonical findings: critical miss weight 10, major 3, minor 1; report
false positives on clean PRs, incomplete runs, elapsed wall time, total
invocations, cost including verification and fixes, and unknown-data share.
Do not compare only per-call model prices.

Then shadow at least 20 routine live PRs: the advanced model decides, the candidate
runs independently; track escaped defects for 30 days after merge. Proposed
promotion thresholds (maintainer approves): zero critical misses, no higher
weighted miss score than the baseline, no higher clean-PR false-positive rate,
and at least 20% lower median total cost with no increase in median review
wall time. Unknown cost/quality data cannot establish promotion. High-risk
work stays on the advanced tier. Roll back the routine downgrade on any critical escape or
a weekly increase in weighted misses/false positives versus the baseline.
No pilot has been completed by adding this protocol. The replay harness
runs it: `replay-freeze.mjs` pins a round's head and base and the ledger
as `refs/replay/<PR>/...` on origin, `review-replay.sh` builds the blind
inputs for that snapshot and prints the general worker's JSON assignment (tagged
`stage=replay`, or one lens with `--lens`), and `review-score.mjs` scores
the findings against the ledger and appends to `.agents/replay/results.jsonl`.

For a T3 baseline run the freeze on the issuing clone. The ledger's
`T3 attempts:` line selects the journal automatically; use `--routed` if
the comment is missing. Only reviews at the requested base, head and round
count. A requested model without execution identity is marked as such.

For a T3 replay set `REPLAY_CAPS` to the capability file and
`SIMLOCK_MODEL_PROFILE` to the candidate profile before `review-replay.sh`.
Delegate its `request`, bind the returned task ID, and pass the final task
status to `node .agents/scripts/model-router.mjs finish-replay <id> <file>`.
Score with `review-score.mjs --attempt <id>` and the usual PR, round and
findings arguments. A single lens uses `--role` and its returned report
text. Scores check the pinned commits and the exact completed findings.
Without `--attempt` the scorer reads local transcripts only.

`replay-freeze.mjs --escaped <file>` adds the bugs a round's review let
through to the pinned truth: the bug's issue, its fix commit, and the file
and lines of the reviewed head that held the defect. Record one only after
reading its fix: `git blame` names the last PR to touch a line, not the one
that made the defect. `review-score.mjs` reports recall on escaped bugs as
its own number: a bug is found only when a blocking finding names its file
and a line or range that overlaps those lines. A bug a fix left in a
file its diff never touched (another site of the same cause) is recorded
with `"outside": true`, which lifts the rule that a place overlaps the
diff; the score reports those apart, as `Outside the diff`. Round 1 of #1210, #1235, #1626, #1446 and
#1620 holds 13 such entries for 12 bugs; #1360, #752 and #775 hold none.

A change to the review is judged by replaying each variant on every
snapshot, three runs each. It is adopted when, against the current agents
on the same snapshots, recall over fixed findings and recall on escaped
bugs do not drop, unmatched findings (after adjudication) do not rise, and
the number it targets (minutes, USD, open rate, rule-cited findings) moves
by the amount it claims. Unknown data does not count as improvement.

The design follows [Anthropic's review convergence findings](https://claude.dev/blog/solving-code-review-at-anthropic/),
[Addy Osmani's risk-focused review](https://addyosmani.com/blog/agentic-code-review/),
and [OpenAI's verification research](https://alignment.openai.com/scaling-code-verification/).
These motivate bounded verification and evaluation, not an assumption that
small models can safely replace every reviewer.
