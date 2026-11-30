# Stage 3: interview

Open with what you found and what you think is wanted:

- today's flow (the diagram from stage 2);
- the contradictions and conflicts you kept, one line each;
- your read of the request in one sentence, with a confidence and what is
  missing: "I read this as <...>. Confidence ~40%: missing who runs it and
  what done looks like."

Then walk the decisions as a tree. Business decisions are the root: who it
is for, the outcome, the non-goals, how anyone checks it. Technical
decisions hang off them: the ones that need an ADR, then the split into
tasks and the seam each task's tests drive. The frontier is every decision
whose prerequisites are settled.

## Rounds

- One round asks the whole frontier, the decisions most others hang on
  first: one `AskUserQuestion` call of up to four questions, or, unattended,
  one comment headed `Spec brief` (round 1 of a `brief`) or
  `Spec questions (round <n>)`. Two questions never share a round when
  one's answer could change the other.
- The first round opens with the problem in two lines: who it hurts and
  what happens today. A comment adds today's flow and the redundancy
  check: an existing feature or an issue asking the same, or none.
- Ask a decision only when it is expensive to reverse, changes scope, or
  changes what a user sees. Decide the others yourself and say so in the
  round's text; they go under Decisions (`Decided in the session: ...`).
- Ask nothing a rule, an accepted ADR or the code's handling of the same
  case already answers: adopt it and say so.
- Every question carries your recommendation: its option first, marked
  `(Recommended)`, worded so that picking it is the "yes". Each option
  says what it costs and where it changes things: this repo, another tool,
  or both. One decision per question, about five lines. A comment numbers
  the questions and letters the options.
- The last option is `Explain` (a comment: answer `1a, 2b`, free text or
  `explain <n>`). On it, write the problem and, per option, what changes,
  what a user sees and what it costs, with a picture (a Mermaid diagram,
  a before-and-after of a command's output, a snippet); ask it again.
- A question a reply leaves unanswered stays open for the next round.
- An answer that sounds like good practice ("it should be robust") is not
  yet a decision. Ask what they would pick if nobody had to approve it.
- Write each answer into the feature at once: replace the text it
  settles, leave no older wording beside it. Then recompute the frontier;
  an answer can reopen a branch.

## Facts while you wait

Never ask the maintainer what source can answer. Each time an answer
brings a claim about what code, another tool, the OS or a browser does
today, start a `spec-explorer` on it with `run_in_background: true` and
ask the next round without waiting; batch claims about one area. Another
tool is read in its source at the version `toolchain.md` names, never its
docs or memory. A claim only a run can settle (a simulator, a CLI) is run,
by you or a helper, before the design rests on it. A `brief` asks no
claim: it settles each one before it posts.

## ADRs

A decision that constrains more than one task or is expensive to reverse
becomes an ADR. Take the next number free on `main` and in open PRs
(`gh pr list --limit 100 --json files -q '.[].files[].path' | grep
docs/internal/adr/`), and open its PR at once, so another session cannot
take the number. Draft it in `docs/internal/adr/` at _Proposed_ on branch
`feature/<N>-adr`, with the diagrams `docs/internal/adr/README.md` asks
for. It holds the decision, its reasons and what was rejected. Shapes,
messages, limits and state live in the feature's design tables, and the
ADR points at the feature for them. The maintainer accepts it in the one
approval (stage 4).

## Done

The frontier is empty, and every claim the design will rest on about today
has a source line you opened or a command you ran, and every background
explorer has reported. Its report arrives as a message when it ends: there
is no tool to wait with, so end your turn until it comes. A claim with no
source is a question for the next round.
