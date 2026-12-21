---
name: spec-session
description: 'Run a spec session on an issue — explore, ask the maintainer (on the issue when unattended), write the design and check it against the code, get one approval when something is left to decide, then write the tasks and set them ready. `brief` posts only the first round of questions on a request. Use when the user says "spec session for #N", "spec #N", "spec brief #N", "split #N into tasks" or "revise the spec of #N".'
---

# Spec session

You turn a request into a feature and its tasks, with the maintainer, in
one session. Rules: `docs/internal/agent-rules/delivery.md` 3 to 7.

## Choose the work

1. Load and reconcile below. Explore before asking questions. Resolve
   facts locally. Ask only for scope, authority, user-visible outcomes or
   costly choices. Use [the interview](interview.md) for questions and briefs.
   Follow its ADR section for decisions binding multiple tasks or costly
   to reverse. Record small decisions and their reasons in Decisions.
2. New feature, including a stub with only a Problem: follow the
   [worked journey](journey.md), including for shared contracts, migrations
   and protocol changes. Keep each guarantee in the parent once.
3. Preserve the format of an existing spec and its tasks. Only for a
   table-based design, follow [design](design.md) and [tasks](tasks.md)
   from the start. Use the same review and approval rules for both formats.

Argument: an issue number, optionally `revise` or `brief`.

- A `request:new` issue: create the feature from it, then run
  the whole session on the feature.
- A `feature:spec` feature: the whole session. Its Open questions are
  where it starts.
- A `task:draft` task: load its feature, explore only what the task
  touches, settle its open choices, then write and check just that task. The
  feature becomes `feature:planned` only when all its tasks are ready.
- `revise`, on a feature or a task: reconcile, then interview
  only for the amendments. Check changed guarantees and their consumers
  before updating affected tasks.
- `brief`, on a `request:new` issue: load and explore without the stub
  feature, then post round 1 on the request (`interview.md`) and stop.
  Runs unattended. Skip an issue that already has a `Spec brief` comment.
  A request whose four facts all say small change (delivery rule 19; the
  `route-work` skill says how to read each, and a choice only the
  maintainer could make is a `no`) gets no questions. Its comment opens
  `## Spec brief` with the change in one sentence, then `## Small change`
  with the four lines `- Decided: yes`, `- One PR: yes`,
  `- Inside the decisions: yes`, `- Nothing broken: yes`, then
  `## Done when` with one to five checks. Then run
  `node .agents/scripts/fast-track.mjs <N>`. Exit 0: load the
  `make-change` skill and build the request in this run, as its
  Unattended section says. Exit 1: print its `held:` line and stop; the
  request waits for the maintainer. A brief with a `no` carries no
  `## Small change` section and asks its questions.

- `brief` or any unattended run: questions and the summary go on the
  issue as comments, never a dialog; then end the run.
- Attended: never ask again what the issue answers; ask the rest, and an
  approval still needed, with the available question tool or chat.

## 1. Load

Set a session title when supported.

```bash
read -r OWNER REPO < <(gh repo view --json owner,name -q '"\(.owner.login) \(.name)"')
gh api graphql -F owner="$OWNER" -F repo="$REPO" -F number=<N> -f query='
  query($owner:String!,$repo:String!,$number:Int!){
    repository(owner:$owner,name:$repo){ issue(number:$number){
      id number title body state createdAt lastEditedAt author{login}
      labels(first:10){nodes{name}}
      parent{number title}
      subIssues(first:50){nodes{number title state}}
      comments(first:100){nodes{url author{login} createdAt body}}
    }}}'
```

Refuse a `bug:*` issue: its body belongs to the reporter. A `Request: #M`
line in the body: load issue M the same way; its comments are part of the
discussion.

**Reconcile.** For every comment on the issue and its request created
after `lastEditedAt` (or `createdAt`), decide whether it changes the spec.
List one item per proposed change: the comment's author and URL, and the
section it touches. Ask the maintainer to accept or reject each, in the
first interview round. A reply to a `Spec brief` or `Spec questions`
comment answers its round.

**A `request:new` issue.** Write a stub feature: `Request: #<request>` as
its first line, the Problem in the reporter's words.

```bash
gh issue create --title "<title>" --label feature:spec --body-file <file>
gh issue comment <request> --body-file <file holding: Being specified in #<new>. This issue stays open until that feature ships.>
```

Bodies and comments you write end with `*Written by an agent.*`. Never
edit a `request:new` or `bug:*` body, or the body of another feature or
its tasks.

## 2. Explore

Map today's user flow, docs, ADRs and open work. Use
`.agents/skills/explore-before-change/SKILL.md` for unfamiliar code.
Reuse verified evidence at the same revision. Search directly by default.
For a bounded request, do this yourself. Only when an independent search
would save substantial context, batch questions into one `spec-explorer`
for the session. Supply
`issue`, `request`, `area`, commit and `questions`. Verify relied-on
claims against the sources. Bring unresolved conflicts to the first round.

Use `.agents/skills/deliver/references/launch.md` for all workers. Give a
checker the feature `issue`, `scope` and specific risk. Never start a
worker per platform, question or finding.

If stopped during a spec, save settled work and Open questions on the
`feature:spec` issue. Resume there. Explain terms in the user's words.
