// The review cap deliver-step.mjs keeps (REVIEW.md, "Synthesis and convergence"), read from a
// delivery's state: `rounds` (each check as `<round>[:<trigger>]:<sha>`), `round` and `rerun` of
// the last review, its `fixes`, `specNeeds` and `again` (the findings open two checks in a row),
// `highRisk`, and what a restart set (`capFrom`, `oneMore`, `lifted`).
//
//   checkAfterFixes(state)        the check a fix run is followed by, `{ round, trigger }`, or
//                                 `{ park: <why> }` when the cap leaves none
//   reviewScope(state, env, round, trigger) the pinned range and kind of the next review
//   laterChecks(state)            how many checks the cap has counted
const CAP = 2;
const HIGH_RISK = 2;
export const CLOSE_OUT = "close-out";
export const EXTERNAL = "external";

// why: the checks the cap counts are the targeted ones on review findings: round 2 and each
// fix-check a review's findings started, not one a merge, CI, the lane, the gate or a close-out did.
export const laterChecks = (state) =>
  state.rounds.filter((r) => /^(?:2|fix-check:review):/.test(r)).length;
const allowed = (state) => (state.oneMore ? 1 : CAP + (state.highRisk ? HIGH_RISK : 0));
const closedOut = (state) =>
  state.rounds.length > state.lifted && state.rounds.at(-1).startsWith(`fix-check:${CLOSE_OUT}:`);
const answeredExternal = (state) => state.rounds.at(-1)?.startsWith(`fix-check:${EXTERNAL}:`);

// why: the cap (REVIEW.md, "Synthesis and convergence"). Over 172 PRs the first two checks after
// round 1 found 0.63 and 0.74 findings each and the 112 past them 0.4, so past the cap the last
// findings are fixed and that fix is read by the coordinator alone; a finding whose fix did not
// hold is a design problem, and parks.
function afterFixes(state) {
  const used = laterChecks(state) - state.capFrom;
  const check = { round: "fix-check", trigger: "review" };
  const open = `${state.fixes.length + state.specNeeds.length} blocking findings open after the last check`;
  if (closedOut(state)) return { park: `${open}, the close-out` };
  if (answeredExternal(state)) return { round: "fix-check", trigger: CLOSE_OUT };
  if (used === 0) return check;
  if (state.specNeeds.length > 0) return { park: open };
  if (used < allowed(state)) return check;
  if (state.again.length > 0)
    return { park: `${state.again.join(", ")} still open after its fix, past the cap` };
  return { round: "fix-check", trigger: CLOSE_OUT };
}

export function checkAfterFixes(state) {
  if (state.round === "1")
    return { round: state.rerun === "round 2" ? "2" : "fix-check", trigger: "review" };
  if (state.round === "2") return { round: "fix-check", trigger: "review" };
  return afterFixes(state);
}

// why: what makes this check unlike the others, for the reviewer: the close-out it makes alone,
// the external findings it answers, or the last check a lens gets on this PR.
function kindOf(state, round, trigger) {
  if (trigger === CLOSE_OUT) return ["close-out: true"];
  if (trigger === EXTERNAL) return ["external: true"];
  const counted = round === "2" || (round === "fix-check" && trigger === "review");
  const last = counted && laterChecks(state) - state.capFrom + 1 >= allowed(state);
  return last ? ["last: true"] : [];
}

// why: retargeting a stack can expose unreviewed code without changing the head.
// Only reuse prior coverage on a matching candidate.
export function reviewScope(state, { shas }, round, trigger) {
  const moved = changedBase(round, state.checkedBase, shas.base);
  if (moved && state.quality?.workers)
    return [
      "scope: full — changed base; use fresh inputs without previous and all round-one lenses",
    ];
  const lines = kindOf(state, round, trigger);
  if (round !== "1" && state.commit) lines.unshift(`previous: ${state.commit}`);
  if (moved) lines.push(`previous-base: ${state.checkedBase}`);
  if (
    state.done === "review" &&
    state.partial?.commit &&
    shas.head.startsWith(state.partial.commit)
  )
    lines.push(`missing: ${state.partial.missing}`);
  return lines;
}

const changedBase = (round, previous, base) =>
  round !== "1" && previous !== null && previous !== base;
