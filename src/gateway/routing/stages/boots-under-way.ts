import type { RankStage } from "../pipeline.js";

function counted(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

/** why: Ranks the worker with the fewest boots under way first (ADR 0121). Boots are the larger of
 * what the worker reports (`capacity.global.reserved`) and what this gateway has sent and not had
 * answered, never their sum, since the report soon holds the same boots. The gateway's own count
 * also breaks a tie, because a larger reported figure can hide it. A report is a claim, so a
 * negative or missing one is none. The score stays above 0 so the rank never abstains. */
export const bootsUnderWay: RankStage = {
  appliesToPhysical: false,
  kind: "rank",
  name: "boots-under-way",
  score(worker) {
    const own = counted(worker.unansweredBoots);
    const boots = Math.max(counted(worker.capacity?.global.reserved), own);
    return 1 / (1 + boots + own / (1 + own));
  },
  settles: false,
};
