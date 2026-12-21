# Interview

Skip the interview if the request, source and previous answers settle
the choices. Otherwise open with who is affected, what happens today and
any unresolved conflict. Settle the intended outcome and exclusions
before asking about a contract or a costly decision.

## Rounds

- Batch up to four independent questions. Defer a question if another
  answer could change it. Ask only about scope, user-visible behaviour,
  authority or expensive choices. Record reversible decisions and their
  reasons in Decisions.
- Recommend one option first, marked `(Recommended)`. Give the consequences
  of each option in a line. Offer `Explain` last and show an example if
  selected. Ask again only where the answer leaves a real choice.
- Unattended, post one numbered comment headed `Spec brief` for the
  first brief or `Spec questions (round <n>)` otherwise. Include existing
  solutions or overlapping requests, letter the options and accept free
  text or answers like `1a, 2b`. Stop for the reply.
- Fold the answers into the feature together, replacing superseded text.
  Resolve facts as in [Explore](SKILL.md#2-explore). Verify external
  behaviour at the pinned version before relying on it. Settle factual
  claims before posting a brief. Put missing evidence in Open questions.

## ADRs

A decision that constrains more than one task or is expensive to reverse
becomes an ADR. Take the next number free on `main` and in open PRs
(`gh pr list --limit 100 --json files -q '.[].files[].path' | grep
docs/internal/adr/`), and open its PR at once, so another session cannot
take the number. Draft it in `docs/internal/adr/` at _Proposed_ on branch
`feature/<N>-adr`, with the diagrams `docs/internal/adr/README.md` asks
for. It holds the decision, its reasons and what was rejected. Shapes,
messages, limits and state live in the feature's Decisions or existing design
rows, and the ADR points at the feature for them. The maintainer accepts it in one
[approval](design.md#approve-once).
