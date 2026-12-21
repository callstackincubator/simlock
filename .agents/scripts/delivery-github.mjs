// What deliver-step.mjs reads of a delivery's issue and PR on GitHub, and the two things it
// writes there: the PR's `### Status`, and a rerun of failed jobs. A read that fails ends the step,
// but for prShas: pr-shas.sh prints `unknown` for what it could not read, and its caller judges it.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { option, repository } from "./cli-args.mjs";
import { parseShas, parseTriage } from "./delivery-reports.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

export function fail(message, code = 1) {
  console.error(`deliver-step: ${message}`);
  process.exit(code);
}

export function run(cmd, args) {
  const out = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

export const node = (script, ...args) => run(process.execPath, [join(HERE, script), ...args]);

// why: a script that failed prints a stack; the line a person acts on is its own message.
export function said(stderr) {
  const lines = stderr.split("\n").map((l) => l.trim());
  const own = lines.find((l) => /^(?:HTTP \d|gh: |[\w-]+\.mjs: )/.test(l));
  return own ?? lines.find((l) => l !== "") ?? "no message";
}

export function github(n) {
  const nwo = repository();
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", "-X", "GET", `repos/${nwo}/${path}`], { encoding: "utf8" }),
    );
  const issue = api(`issues/${n}`);
  if (issue.pull_request !== undefined)
    return { pr: Number(n), branch: api(`pulls/${n}`).head.ref };
  const kind = issue.labels.map((l) => /^(bug|task|refactor):/.exec(l.name)?.[1]).find(Boolean);
  if (kind === undefined) fail(`#${n} has no bug:, task: or refactor: label, so no branch`);
  const branch = `${kind}/${n}`;
  const open = api(`pulls?head=${nwo.split("/")[0]}:${branch}&state=open`);
  return { pr: open[0]?.number ?? null, branch };
}

// why: sh scripts start through Git Bash on Windows, which has no shebang.
export function prShas(pr) {
  const script = join(HERE, "pr-shas.sh");
  const args = process.platform === "win32" ? ["bash", [script, pr]] : [script, [pr]];
  return run(...args).stdout;
}

// why: a section that is not there is a PR no step has run on; any other failure is no answer.
export function prStatus(pr) {
  const out = node("issue-body.mjs", String(pr), "--pr", "get-section", "### Status");
  if (out.status === 0) return out.stdout;
  if (/no section headed/.test(out.stderr)) return "";
  return fail(`could not read #${pr}'s ### Status: ${said(out.stderr)}; run this again`);
}

// why: triage sorts failures of the head, and what it says of an older commit nobody acts on. So
// while no check of the head failed it has nothing to add, and costs half a dozen requests.
// Exit 3 is a stale answer ci-triage still prints; any other failure is no answer.
export function ciTriage(pr, shas) {
  if (/^failed 0$/m.test(shas)) return "none\n";
  const out = node("ci-triage.mjs", String(pr));
  if (out.status === 0 || out.status === 3) return out.stdout;
  return fail(`ci-triage.mjs ${pr} failed: ${said(out.stderr)}; run this again`);
}

export function rerunJobs(triage) {
  return parseTriage(triage ?? "").reruns.map((id) => {
    const done = run("gh", ["run", "rerun", id, "--failed"]).status === 0;
    return `note: ${done ? "re-ran" : "could not re-run"} the failed jobs of run ${id}`;
  });
}

export function writeStatus(pr, text) {
  const dir = mkdtempSync(join(tmpdir(), "deliver-step-"));
  const path = join(dir, "status.md");
  writeFileSync(path, `${text}\n`);
  const done = node("issue-body.mjs", String(pr), "--pr", "set-section", "### Status", path);
  rmSync(dir, { recursive: true, force: true });
  if (done.status !== 0)
    fail(`could not write ### Status of #${pr}: ${said(done.stderr)}; run it again`);
}

export function candidatePaths(inputs, previous) {
  if (option("--status-file") !== null)
    return [...inputs.shas.matchAll(/^path (.+)$/gm)].map((match) => match[1]);
  const { mergeBase, head } = parseShas(inputs.shas);
  const from = previous ?? mergeBase;
  if (![from, head].every((sha) => /^[0-9a-f]{40}$/.test(sha)))
    throw new Error("fetch the candidate and merge base before checking scope");
  const diff = run("git", ["diff", "--name-only", "-z", "--no-renames", from, head, "--"]);
  if (previous && diff.status !== 0) return [];
  if (diff.status !== 0) throw new Error(said(diff.stderr));
  return diff.stdout.split("\0").filter(Boolean);
}

export function fixFocus(inputs, previous) {
  const paths = candidatePaths(inputs, previous);
  if (!paths.length) return null;
  const test = (path) => /^(?:src|ui|website|e2e)\/.*\.(test|spec)\.[jt]sx?$/.test(path);
  const page = (path) => path.endsWith(".md") && !path.startsWith("docs/internal/adr/");
  if (paths.every(page)) return "docs";
  if (paths.every((path) => page(path) || test(path))) return "tests";
  if (option("--status-file") !== null || !paths.every((p) => page(p) || /\.tsx?$/.test(p)))
    return null;
  const kind = node("diff-kind.mjs", previous, parseShas(inputs.shas).head);
  return kind.status === 0 && kind.stdout.trim() === "comments-only" ? "docs" : null;
}
