// The last step after a feature PR is ready. Reuse its slot for one successor, or
// return control to the owner to check outstanding work and integrate the stack.
import { option } from "./cli-args.mjs";
import { fail, node, run, said } from "./delivery-github.mjs";
import { featurePlan, qualityFailure } from "./delivery-quality.mjs";
import { parseShas } from "./delivery-reports.mjs";

export function stackCommand(state) {
  if (!state.quality?.feature || state.quality.final)
    return "the PR waits in its feature's stack: no gate";
  return `node .agents/scripts/deliver-step.mjs ${state.pr} --advance --json --caps <file>`;
}

function atTip(inputs, state) {
  const { top, baseRef } = parseShas(inputs.shas);
  return (
    state?.stacked &&
    state.pr === inputs.pr &&
    inputs.branch === `task/${state.issue}` &&
    /^draft false$/m.test(inputs.shas) &&
    (top ? Number(top) === inputs.pr : baseRef === "main")
  );
}

function readyOwner(inputs, state) {
  const q = state?.quality;
  if (!q?.feature || !q.plan || q.final || !atTip(inputs, state))
    throw new Error("resume the owner on the ready feature tip");
  const { head, base } = parseShas(inputs.shas);
  const { branch, status } = inputs;
  const failure = qualityFailure(status.split("\n"), head, { branch, base, merging: true });
  if (failure) throw new Error(failure);
  featurePlan(q.plan, q.feature);
  const tip = run("git", ["rev-parse", "--verify", "origin/" + branch + "^{commit}"]);
  if (tip.status !== 0 || tip.stdout.trim() !== head)
    throw new Error("fetch the reviewed branch before advancing");
  return q;
}

// why: only the feature owner has its plan and can reuse the released slot. The ready PR
// must still be the tip the next builder can start from, even after a concurrent stack sync.
export function advance(inputs, state, argv) {
  const { pr, branch } = inputs;
  const caps = option("--caps");
  if (!caps || !argv.includes("--json") || !pr || Number(argv[0]) !== pr)
    throw new Error("advance a ready PR with --json --caps <file>");
  const q = readyOwner(inputs, state);
  const graph = node("runnable.mjs", String(q.feature), "--after", String(pr));
  if (graph.status !== 0) throw new Error(said(graph.stderr || graph.stdout));
  const next = graph.stdout.trim();
  if (next === "none") {
    console.log(JSON.stringify({ action: { type: "stack", feature: q.feature } }));
    return;
  }
  if (!/^\d+$/.test(next)) throw new Error("check the next feature task");
  const start = node(
    "deliver-step.mjs",
    next,
    "--claim",
    "--json",
    "--caps",
    caps,
    "--route",
    q.profile,
    "--feature",
    String(q.feature),
    "--plan",
    q.plan,
    "--base",
    branch,
    ...(state.noHardware ? ["--no-hardware"] : []),
    ...(option("--state-dir") ? ["--state-dir", option("--state-dir")] : []),
  );
  if (start.status !== 0) fail(start.stderr.trim());
  process.stdout.write(start.stdout);
}
