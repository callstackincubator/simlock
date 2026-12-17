import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished, vi } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "tool-guard.mjs",
);

function call(input: object): { status: number | null; stderr: string } {
  const result = spawnSync("node", [SCRIPT], {
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FOOTER = "*Written by an agent.*";
const LEDGER = "ledger: pr=975 issue=966 stage=build round=- role=implementer lens=-";

// why: the timeout is set so each case meets the one rule it names, not the test-run timeout.
function bash(
  command: string,
  agentId: string | null = "a1",
  agentType = "reviewer",
  extra: { cwd?: string; timeout?: number } = {},
) {
  return call({
    tool_name: "Bash",
    tool_input: { command, timeout: extra.timeout ?? 600000 },
    ...(extra.cwd !== undefined && { cwd: extra.cwd }),
    ...(agentId && { agent_id: agentId, agent_type: agentType }),
  });
}

// why: what the hook answers on stdout when it changes a call or adds context to it.
function answered(input: object): {
  status: number | null;
  updatedInput?: Record<string, unknown> | undefined;
  additionalContext?: string;
} {
  const result = spawnSync("node", [SCRIPT], {
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  const output = result.stdout === "" ? {} : JSON.parse(result.stdout).hookSpecificOutput;
  return {
    status: result.status,
    updatedInput: unmarked(input, output.updatedInput),
    additionalContext: output.additionalContext,
  };
}

// why: every sub-agent Bash call comes back with the gh shim's mark as its first line (a test of
// its own checks it); the repairs are judged on the rest, and a call changed only by the mark is
// one the guard left alone.
const MARK = /^export SIMLOCK_GH_AGENT=[\w.-]+\n/;
function unmarked(input: object, updated?: Record<string, unknown>) {
  if (updated === undefined || typeof updated["command"] !== "string") return updated;
  const command = updated["command"].replace(MARK, "");
  const rest = { ...updated, command };
  const toolInput = (input as { tool_input?: Record<string, unknown> }).tool_input ?? {};
  return JSON.stringify(rest) === JSON.stringify({ ...toolInput }) ? undefined : rest;
}

// why: a push's target depends on the branch, its upstream and `push.default`, so each case
// gets a repository of its own; nothing is ever pushed.
function checkout(branch: string, config: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "tool-guard-repo-"));
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  for (const [key, value] of Object.entries({
    "push.default": "simple",
    ...config,
  }))
    execFileSync("git", ["-C", dir, "config", key, value]);
  return slashed(dir);
}

// why: how the branch of the 2026-11-20 push stood: cut from `origin/main`, so it tracked it,
// on a machine whose `push.default` is `upstream`.
function tracksMain(branch: string, pushDefault = "upstream"): string {
  return checkout(branch, {
    "push.default": pushDefault,
    [`branch.${branch}.remote`]: "origin",
    [`branch.${branch}.merge`]: "refs/heads/main",
  });
}

function agent(toolInput: object, agentId: string | null = null) {
  return call({
    tool_name: "Agent",
    tool_input: toolInput,
    ...(agentId && { agent_id: agentId }),
  });
}

// why: a command line names a path with "/" on every host, as a shell does; the guard reads "\\"
// as an escape.
function slashed(path: string): string {
  return path.replaceAll("\\", "/");
}

function bodyFile(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "tool-guard-")), "body.md");
  writeFileSync(file, body);
  return slashed(file);
}

const OK = { status: 0, stderr: "" };

// why: the prompt the agent receives when the hook changed it, else the hook's status.
function sent(type: string, prompt: string, agentId?: string) {
  const result = spawnSync("node", [SCRIPT], {
    input: JSON.stringify({
      tool_name: "Agent",
      tool_input: { subagent_type: type, prompt, run_in_background: false },
      ...(agentId !== undefined && { agent_id: agentId }),
    }),
    encoding: "utf8",
  });
  if (result.stdout === "") return { status: result.status, stderr: result.stderr };
  return JSON.parse(result.stdout).hookSpecificOutput.updatedInput.prompt as string;
}

// why: a `##` section of a rule file as it stands in this checkout, cut by its headings.
function section(file: string, heading: string, next: string): string {
  const text = readFileSync(join(ROOT, "docs", "internal", "agent-rules", file), "utf8");
  return text.slice(text.indexOf(heading), text.indexOf(next)).trim();
}

describe("tool-guard.mjs", () => {
  it.each([
    "pnpm check",
    "pnpm run fallow",
    "pnpm test",
    "pnpm typecheck:e2e",
    "pnpm exec oxfmt src/a.ts",
    "npx -y tsc --noEmit -p e2e",
    "node_modules/.bin/oxlint src",
    "node .agents/scripts/comment-lint.mjs --base origin/main",
    "pnpm test:e2e",
    "pnpm test:console",
    "sed -i '' 's/a/b/' f.ts && pnpm check 2>&1 | tail -5",
    "timeout 100 pnpm fallow",
    "pnpm tsc -p e2e/tsconfig.typecheck.json --noEmit",
    "pnpm exec tsc --noEmit src/a.ts",
    "pnpm oxlint src",
    "pnpm exec depcruise src e2e ui --ignore-known",
    "pnpm --dir . check",
    "pnpm --workspace check",
    "pnpm -C . run lint",
    "(FORCE_COLOR=0 pnpm lint | tail -3)",
    "pnpm mutate origin/main",
    "node scripts/mutate.mjs origin/main",
    "pnpm exec stryker run",
  ])("refuses a sub-agent's check: %s", (command) => {
    const result = bash(command);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Checks agents never run");
  });

  it.each([
    "pnpm test:changed",
    "pnpm typecheck",
    "pnpm run typecheck",
    "pnpm exec vitest run --project unit src/a.test.ts",
    "pnpm test:e2e e2e/http-api.test.ts",
    "pnpm test:console --project=chromium e2e/console/sign-in.spec.ts",
    "pnpm mutate --touched-by refactor-draft-12",
    'git commit -qm "run pnpm check in CI"',
    'git commit -m "chore(fallow): remove four stale suppressions"',
    'gh pr edit 5 --title "chore(fallow): x"',
    "echo 'a; pnpm check'",
    "sed -i '' 's/oxfmt/oxlint/' docs/a.md",
    "grep -n tsc package.json",
    "python3 - <<'E'\nprint(\"pnpm check\")\nE\ngit status --short",
    "cat > x.sh <<EOF\npnpm check\nEOF\nchmod +x x.sh",
  ])("lets a sub-agent run a test, or a command that only names a check: %s", (command) => {
    expect(bash(command)).toEqual({ status: 0, stderr: "" });
  });

  it.each([
    ["ls", { run_in_background: true, timeout: 600_000 }, "background"],
    ["pnpm test:changed", { run_in_background: true }, "background"],
    ["(git push origin x > log 2>&1; echo done) &", { timeout: 600_000 }, "background"],
    ["until ! pgrep -f lefthook >/dev/null; do sleep 5; done; tail x", {}, "loop that sleeps"],
    ["for _ in $(seq 18); do [ -f out ] && break; sleep 30; done", {}, "loop that sleeps"],
    ["cat > /tmp/x 2>/dev/null; mkdir -p .agents/scratch", {}, "no input"],
    ["cat > ../pr-911.md", {}, "no input"],
  ])("refuses a sub-agent's wait or background job: %s", (command, input, reason) => {
    const result = call({
      tool_name: "Bash",
      tool_input: { command, ...input },
      agent_id: "a1",
      agent_type: "implementer",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(reason);
  });

  it.each([
    "ls vitest* ui/vitest.config.ts",
    "cat vitest.config.ts | head",
    'for _ in $(seq 18); do [ -f "$log.exit" ] && break; sleep 30; done; cat "$log.exit"',
    "cat > ../pr-911.md <<'EOF'\nCloses #1\nEOF\ngit status",
    "python3 - <<'EOF'\nfor i in range(3):\n  time.sleep(1)\nEOF",
  ])("lets a sub-agent run a foreground command, the slow lane wait included: %s", (command) => {
    expect(bash(command, "a1", "implementer")).toEqual(OK);
  });

  it.each([
    "git push --no-verify -u origin task/1",
    "git commit -q --no-verify -m x",
    "LEFTHOOK=0 git push origin HEAD:task/1",
    "git -c core.hooksPath=/dev/null push",
    "LEFTHOOK_EXCLUDE=typecheck-e2e git push",
  ])("refuses a sub-agent's skip of the git hooks: %s", (command) => {
    const result = bash(command);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("skips the git hooks");
  });

  it("lets a build stage skip Fallow alone on a push", () => {
    expect(bash("LEFTHOOK_EXCLUDE=fallow git push -u origin task/1")).toEqual({
      status: 0,
      stderr: "",
    });
  });

  it("lets the main session run a check, as a routine does", () => {
    expect(bash("pnpm mutate origin/main", null)).toEqual({
      status: 0,
      stderr: "",
    });
  });

  it.each(["implementer", "reviewer", "hardware-verifier"])(
    "refuses to start a %s in its own worktree",
    (agent) => {
      const result = call({
        tool_name: "Agent",
        tool_input: {
          subagent_type: agent,
          isolation: "worktree",
          prompt: "issue: 1",
        },
      });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("pass no `isolation`");
    },
  );

  it("starts a stage agent without isolation, and another agent with it", () => {
    expect(
      agent({
        subagent_type: "hardware-verifier",
        prompt: `${LEDGER}\npr: 975`,
      }),
    ).toEqual(OK);
    expect(
      agent({
        subagent_type: "general-purpose",
        isolation: "worktree",
        prompt: "x",
      }),
    ).toEqual(OK);
  });

  it.each([
    ["pnpm exec vitest run --project unit src/a.test.ts 2>&1 | tail -30", {}],
    ["pnpm test:changed", { timeout: 120_000 }],
    ["cd ui && pnpm exec playwright test e2e/console/sign-in.spec.ts", { timeout: 200_000 }],
  ])("gives a sub-agent's test run the long timeout, and says so: %s", (command, given) => {
    const toolInput = { command, description: "run the test", ...given };

    const result = answered({
      tool_name: "Bash",
      tool_input: toolInput,
      agent_id: "a1",
    });

    expect(result.status).toBe(0);
    expect(result.updatedInput).toEqual({ ...toolInput, timeout: 600000 });
    expect(result.additionalContext).toContain("set `timeout: 600000` on this Bash call");
  });

  it("leaves alone a test run that has the long timeout, and the main session's", () => {
    const toolInput = { command: "pnpm test:changed", timeout: 600000 };

    expect(answered({ tool_name: "Bash", tool_input: toolInput, agent_id: "a1" })).toEqual({
      status: 0,
    });
    expect(
      answered({
        tool_name: "Bash",
        tool_input: { command: "pnpm test:changed" },
      }),
    ).toEqual({
      status: 0,
    });
  });

  it.each([
    ["pnpm exec tsc --noEmit -p . 2>&1 | head -30", "pnpm typecheck 2>&1 | head -30"],
    ["pnpm exec tsc --noEmit", "pnpm typecheck"],
    ["timeout 300 npx tsc --noEmit -p .", "timeout 300 pnpm typecheck"],
    [
      "./node_modules/.bin/tsc --noEmit -p tsconfig.json 2>&1 | tail -5; echo tsc-exit=$?",
      "pnpm typecheck 2>&1 | tail -5; echo tsc-exit=$?",
    ],
    ["npx tsc -p ui/tsconfig.json --noEmit", "pnpm typecheck"],
    [
      "(pnpm exec tsc --noEmit -p . 2>&1 | tail -15); pnpm exec tsc --noEmit | grep -c TS",
      "(pnpm typecheck 2>&1 | tail -15); pnpm typecheck | grep -c TS",
    ],
    [
      'git commit -qm "fix: pnpm exec tsc --noEmit passes" && pnpm exec tsc --noEmit',
      'git commit -qm "fix: pnpm exec tsc --noEmit passes" && pnpm typecheck',
    ],
    [
      "cat > note.md <<'EOF'\nnpx tsc --noEmit\nEOF\nnpx tsc --noEmit",
      "cat > note.md <<'EOF'\nnpx tsc --noEmit\nEOF\npnpm typecheck",
    ],
  ])("runs pnpm typecheck in place of a sub-agent's %s, and says so", (command, repaired) => {
    const toolInput = { command, timeout: 600000 };

    const result = answered({
      tool_name: "Bash",
      tool_input: toolInput,
      agent_id: "a1",
      cwd: slashed(ROOT),
    });

    expect(result.status).toBe(0);
    expect(result.updatedInput).toEqual({ ...toolInput, command: repaired });
    expect(result.additionalContext).toContain("`pnpm typecheck` in place of");
  });

  it.each([
    "tsc --noEmit",
    "node_modules/.bin/tsc --noEmit",
    "./node_modules/.bin/tsc --noEmit",
    `${slashed(ROOT)}/node_modules/.bin/tsc --noEmit`,
    "D:/a/simlock/simlock/node_modules/.bin/tsc --noEmit",
    "C:/Users/RUNNER~1/simlock/node_modules/.bin/tsc --noEmit -p .",
    "pnpm tsc --noEmit",
    "pnpm exec tsc --noEmit",
    "npx tsc --noEmit",
    "npx -y tsc --noEmit",
    "npx --yes tsc --noEmit",
    "npx --no-install tsc --noEmit",
    "tsc -p . --noEmit",
    "tsc --noEmit --project .",
    "tsc --noEmit -p ./",
    "tsc --noEmit -p tsconfig.json",
    "tsc --noEmit -p ./tsconfig.json",
    "tsc --noEmit -p ui",
    "tsc -p ui/tsconfig.json --noEmit",
    "tsc --noEmit -p packages/e2e",
    "tsc --noEmit -p packages/e2e/tsconfig.json",
  ])("takes %s for a type check pnpm typecheck replaces", (command) => {
    const result = answered({
      tool_name: "Bash",
      tool_input: { command, timeout: 600000 },
      agent_id: "a1",
      cwd: slashed(ROOT),
    });

    expect(result.updatedInput).toEqual({
      command: "pnpm typecheck",
      timeout: 600000,
    });
  });

  // why: each row is the nearest call to an accepted form that runs tsc somewhere else, with
  // other files or another project; the last two hold a run the pattern finds but must not swap.
  it.each([
    "tsc -p .",
    "tsc --noEmit --watch",
    "tsc --noEmit src/a.ts",
    "tsc --noEmit false",
    "scripts/tsc --noEmit",
    "D:/a/simlock/simlock/scripts/tsc --noEmit",
    "pnpm exec node_modules/.bin/tsc --noEmit",
    "pnpm run tsc --noEmit",
    "pnpm dlx tsc --noEmit",
    "pnpm -r tsc --noEmit",
    "pnpm -r exec tsc --noEmit",
    "pnpm --dir packages/e2e exec tsc --noEmit",
    "pnpm --dir=packages/e2e exec tsc --noEmit -p .",
    "pnpm -C=ui exec tsc --noEmit",
    "pnpm --filter=simlock exec tsc --noEmit",
    "npx --prefix=/tmp tsc --noEmit",
    "npx --prefix /tmp tsc --noEmit",
    "npx -p typescript tsc --noEmit",
    "npx -y -p typescript tsc --noEmit",
    "npx --no tsc --noEmit",
    "bunx tsc --noEmit",
    "tsc --noEmit -p e2e",
    "tsc --noEmit -p e2e/tsconfig.typecheck.json",
    "tsc --noEmit -p website",
    "tsc --noEmit --project=.",
    "tsc --noEmit -p . -p ui",
    "tsc --noEmit -p",
    'pnpm --dir=ui exec tsc --noEmit; tsc --noEmit -p "."',
    "pnpm exec tsc --noEmit # was: npx tsc --noEmit",
  ])("never rewrites %s", (command) => {
    const result = answered({
      tool_name: "Bash",
      tool_input: { command, timeout: 600000 },
      agent_id: "a1",
      cwd: slashed(ROOT),
    });

    expect(result.updatedInput).toBeUndefined();
  });

  it.each([
    "pnpm --dir=packages/e2e exec tsc --noEmit -p .",
    "pnpm -C=ui exec tsc --noEmit",
    "pnpm --filter=simlock exec tsc --noEmit",
    "npx --prefix=/tmp tsc --noEmit",
  ])("refuses %s, whose launcher flag names another place to run", (command) => {
    const result = bash(command, "a1", "implementer", { cwd: slashed(ROOT) });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`\`${command}\` is under "Checks agents never run"`);
  });

  it("refuses a sub-agent's tsc where pnpm typecheck is not the same check", () => {
    const elsewhere = slashed(mkdtempSync(join(tmpdir(), "tool-guard-scratch-")));
    const reason = "for types that is `pnpm typecheck`";

    expect(bash("pnpm exec tsc --noEmit -p e2e").stderr).toContain(reason);
    expect(bash("pnpm exec tsc --noEmit", "a1", "reviewer", { cwd: elsewhere }).stderr).toContain(
      reason,
    );
    expect(bash(`cd ${elsewhere} && npx tsc --noEmit -p .`).stderr).toContain(reason);
    expect(bash('cd "$W" && pnpm exec tsc --noEmit').stderr).toContain(reason);
    expect(bash('cd "$W" && cd src && cd .. && pnpm exec tsc --noEmit').stderr).toContain(reason);
    expect(bash("pnpm exec tsc --noEmit -p . && pnpm exec tsc --noEmit -p e2e").stderr).toContain(
      "`pnpm exec tsc --noEmit -p e2e`",
    );
  });

  it("refuses the push that landed on main on 2026-11-20, from a sub-agent and from the main session", () => {
    const cwd = tracksMain("bug/1790-repro");
    const command = "git push -u origin bug/1790-repro 2>&1 | tail -8";

    for (const agentId of ["a1", null]) {
      const result = bash(command, agentId, "bug-triager", { cwd });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("this push lands on `main`");
    }
  });

  it.each([
    ["git push origin main", checkout("task/1")],
    ["git push -u origin main 2>&1 | tail -3", checkout("task/1")],
    ["git push origin HEAD:main", checkout("task/1")],
    ["git push origin 5b688e1ce:main", checkout("task/1")],
    ["git push origin :refs/heads/main", checkout("task/1")],
    ["git push -u origin HEAD:refs/heads/main", checkout("task/1")],
    ["git push origin task/1 +task/2:main", checkout("task/1")],
    ["git push --all origin", checkout("task/1")],
    ["git push", tracksMain("task/1")],
    ["git push -u origin", tracksMain("task/1")],
    ["git push origin refs/heads/task/1", tracksMain("task/1")],
    ['git push -u origin "$(git branch --show-current)"', tracksMain("task/1")],
    ["git push origin HEAD", checkout("main")],
    ["git push", checkout("main")],
  ])("refuses %s when it lands on main", (command, cwd) => {
    for (const agentId of ["a1", null]) {
      const result = bash(command, agentId, "implementer", { cwd });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("this push lands on `main`");
    }
    expect(bash(`git -C ${cwd} ${command.slice("git ".length)}`, null).status).toBe(2);
  });

  it.each([
    ["git push -u origin task/1", checkout("task/1")],
    ["git push", checkout("task/1")],
    ["git push -u origin bug/1790-repro", tracksMain("bug/1790-repro", "simple")],
    ["git push -u origin HEAD:refs/heads/bug/1790-repro", tracksMain("bug/1790-repro")],
    ["git push -u origin bug/1790-repro:bug/1790-repro", tracksMain("bug/1790-repro")],
    ["git push origin HEAD", tracksMain("task/1")],
    ["git push origin main:task/1", checkout("task/1")],
    ["git push origin task/1:refs/heads/docs/main", checkout("task/1")],
    ["git push fork HEAD:main", checkout("task/1")],
    ["git push origin --tags", checkout("main")],
    ['git commit -m "docs: never git push origin main"', checkout("task/1")],
  ])("lets %s through when it lands on another branch", (command, cwd) => {
    expect(bash(command, "a1", "implementer", { cwd })).toEqual(OK);
    expect(bash(command, null, "implementer", { cwd })).toEqual(OK);
  });

  it.each([
    ["git stash push -u", "never `git stash`"],
    ["git stash", "never `git stash`"],
    ["git -C ../x stash pop", "never `git stash`"],
    ["git rebase origin/main", "never rebase"],
    ["git pull --rebase origin task/1", "never rebase"],
    ["git push origin +task/1", "rewrites or deletes a remote branch"],
    ["git push origin +HEAD:task/1", "rewrites or deletes a remote branch"],
    ["git push origin :task/1", "rewrites or deletes a remote branch"],
    ["git push --delete origin task/1", "rewrites or deletes a remote branch"],
    ["git -C ../x push --force-with-lease origin task/1", "rewrites or deletes a remote branch"],
  ])("refuses a sub-agent's %s", (command, reason) => {
    const result = bash(command, "a1", "implementer");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(reason);
  });

  it.each([
    "git push -u origin task/1",
    "git push origin HEAD:task/1",
    "git merge origin/main",
    "git stash list",
    "git -C ../x stash show -p stash@{0}",
    'git commit -m "test: never git stash or git rebase (#1)"',
  ])("lets a sub-agent run %s", (command) => {
    expect(bash(command, "a1", "implementer")).toEqual(OK);
  });

  describe("a reviewer's or a lens's git in the checkout its session works in", () => {
    const shared = checkout("docs/x");
    const own = checkout("docs/y");

    it.each([
      "git checkout -q --detach 6648896b8",
      "git checkout -q -- src/core/device-root.ts",
      "git switch -q main",
      "git restore src/a.ts",
      "git reset -q --hard origin/main",
      "git clean -fd",
      "git merge origin/main",
      "git pull",
      "gh pr checkout 1988",
      `git -C ${shared} checkout -q main`,
      `cd ${own} && cd ${shared} && git checkout .`,
      `cd "$W" && cd ${shared} && git checkout .`,
      "cd src; git checkout .",
      "cd -P src; git checkout .",
      "cd -- src; git checkout .",
      `cd -; cd ${shared}; git checkout .`,
      "if true; then git checkout .; fi",
      "while git pull; do break; done",
      "until git merge x; do :; done",
      "if a; then b; elif git switch main; then c; fi",
      "if a; then b; else timeout 9 git checkout .; fi",
      "if true; then X=1 time git pull; fi",
      "{ ! git checkout .; }",
      `cd "$W"; builtin cd ${shared}; git checkout .`,
      "git clean -fd -- -n",
      `for f in a; do cd ${shared}; git checkout .; done`,
      `cd "$W" && git -C ${shared} checkout .`,
      `cd "$W"; git -C ${shared} -C src checkout .`,
      `git --work-tree=${own} checkout -q main`,
      `GIT_DIR=${own}/.git git reset -q --hard main`,
      `pushd "$W"; cd ${shared}; git checkout .`,
    ])("is refused: %s", (command) => {
      mkdirSync(join(shared, "src"), { recursive: true });
      for (const type of ["reviewer", "code-reviewer", "spec-reviewer", "claims-reviewer"]) {
        const result = bash(command, "a1", type, { cwd: shared });
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("the checkout your session and its hooks run from");
      }
    });

    mkdirSync(join(own, "src"));
    it.each([
      "git show 6648896b8:src/a.ts",
      "git diff main",
      "git fetch -q origin",
      `cd ${own} && git checkout .`,
      `git -C ${own} checkout -q --detach HEAD`,
      'cd "$W" && git checkout .',
      'cd "$W" && cd src && git checkout .',
      'git -C "$W" checkout .',
      'cd "$W" && git -C src checkout .',
      'grep -rn "git checkout" docs',
      `for f in a; do cd ${own}; git checkout .; done`,
      `cd ${own} && cd - && git checkout .`,
      `cd -P ${own}; git checkout .`,
      `cd -L -- ${own}; git checkout .`,
      "cd -; git checkout .",
      "cd -; cd ..; git checkout .",
      "cd --; git checkout .",
      'cd -P "$W"; git checkout .',
      `pushd ${own} && git checkout .`,
      'if cd "$W"; then git checkout .; fi',
      'while command cd "$W"; do git checkout .; done',
      `git -C ${own} -C src checkout .`,
      `git -C "$W" -C ${own} checkout .`,
      'git -C "$W" -C src checkout .',
      'cd "$W"; cd; git checkout .',
      'cd "$W" && cd ~ && git checkout .',
    ])("is let through: %s", (command) => {
      expect(bash(command, "a1", "reviewer", { cwd: shared })).toEqual(OK);
    });

    it("is refused where the folder is written from the home folder", () => {
      const home = mkdtempSync(join(tmpdir(), "tool-guard-home-"));
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      execFileSync("git", ["init", "-q", join(home, "x")]);
      const cwd = slashed(join(home, "x"));
      for (const command of ['cd "$W"; cd ~/x; git checkout .', "git -C ~/x checkout ."]) {
        expect(bash(command, "a1", "reviewer", { cwd }).status).toBe(2);
      }
      vi.stubEnv("HOME", cwd);
      vi.stubEnv("USERPROFILE", cwd);
      expect(bash('cd "$W"; cd; git checkout .', "a1", "reviewer", { cwd }).status).toBe(2);
      vi.unstubAllEnvs();
    });

    it("is let through where no checkout is", () => {
      const cwd = slashed(mkdtempSync(join(tmpdir(), "tool-guard-plain-")));

      expect(bash("git checkout -q main", "a1", "reviewer", { cwd })).toEqual(OK);
    });

    it("changes no other rule: a keyword-led command of another agent is read as before", () => {
      expect(bash("if true; then git stash; fi", "a1", "implementer")).toEqual(OK);
    });

    it("is another agent's to run: an implementer, a triager and the main session", () => {
      expect(bash("git checkout -q main", "a1", "implementer", { cwd: shared })).toEqual(OK);
      expect(bash("git switch -c bug/1-repro", "a1", "bug-triager", { cwd: shared })).toEqual(OK);
      expect(bash("git checkout -q main", null, "", { cwd: shared })).toEqual(OK);
    });
  });

  it("lets the main session stash and rebase", () => {
    expect(bash("git stash push -u -m tag && git rebase origin/main", null)).toEqual(OK);
  });

  it("refuses a sub-agent's PR that is not a draft, or comes from a -repro branch, and its gh pr ready", () => {
    const body = bodyFile(`Closes #1\n\n${FOOTER}\n`);
    const repro = slashed(mkdtempSync(join(tmpdir(), "tool-guard-repro-")));
    execFileSync("git", ["init", "-q", "-b", "bug/5-repro", repro]);
    // why: a triage runs these tests from a `-repro` branch (#2338), so no case may take its
    // verdict from the folder they run in.
    const home = process.cwd();
    onTestFinished(() => process.chdir(home));
    process.chdir(repro);

    expect(
      bash(`gh pr create --title x --body-file ${body}`, "a1", "implementer").stderr,
    ).toContain("every PR starts in draft");
    expect(
      bash("gh api -X POST repos/o/r/pulls -f title=x -f head=task/1 -f base=main", "a1").stderr,
    ).toContain("every PR starts in draft");
    expect(bash("gh pr ready 975", "a1", "implementer").stderr).toContain(
      "only the orchestrator marks a PR ready",
    );
    expect(
      bash(`gh pr create --draft --head bug/5-repro --body-file ${body}`, "a1", "bug-triager", {
        cwd: checkout("task/1"),
      }).stderr,
    ).toContain("opens no pull request");
    expect(
      bash(`gh pr create --draft --body-file ${body}`, "a1", "bug-triager", {
        cwd: repro,
      }).stderr,
    ).toContain("opens no pull request");

    expect(
      bash(`gh pr create --draft --title x --body-file ${body}`, "a1", "implementer", {
        cwd: checkout("task/1"),
      }),
    ).toEqual(OK);
    expect(
      bash("gh api -X POST repos/o/r/pulls -f title=x -f head=task/1 -F draft=true", "a1"),
    ).toEqual(OK);
    expect(bash("gh pr ready 975", null)).toEqual(OK);
  });

  it.each([
    "gh issue edit 9 --add-label bug:ready --remove-label bug:new",
    "gh issue edit 9 --add-label=task:ready",
    "gh issue edit 9 --add-label x,feature:planned",
    "gh issue edit 9 --add-label refactor:ready --remove-label refactor:new",
    "gh issue create --title x --label task:ready --body-file b.md",
  ])("refuses a sub-agent's label into work: %s", (command) => {
    const result = bash(command, "a1", "bug-triager");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("never label their way into work");
  });

  it("lets a sub-agent move a bug to needs-info, and the main session set a ready label", () => {
    expect(
      bash(
        "gh issue edit 9 --add-label bug:needs-info --remove-label bug:new",
        "a1",
        "bug-triager",
      ),
    ).toEqual(OK);
    expect(bash("gh issue edit 9 --add-label task:ready --remove-label task:draft", null)).toEqual(
      OK,
    );
  });

  it.each([null, "a1"])("refuses a claim by hand from any session (agent %s)", (agentId) => {
    const result = bash("gh issue edit 9 --add-assignee @me", agentId);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("node .agents/scripts/claim.mjs <n>");
    expect(bash("gh issue edit 9 --remove-assignee @me", agentId)).toEqual(OK);
  });

  it.each([
    ["pnpm exec vitest run --project e2e e2e/slow-ios.test.ts", null],
    ["pnpm exec vitest run --project e2e --tags-filter='!slow' e2e/slow-ios.test.ts", "a1"],
    ["npx vitest run --project=e2e e2e/http-api.test.ts", "a1"],
    ["node_modules/.bin/vitest run --project e2e", null],
  ])("refuses a slow-lane test outside its script: %s", (command, agentId) => {
    const result = bash(command, agentId);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("runs only through `scripts/slow-e2e.sh");
    expect(result.stderr).toContain("The `run-slow-lane` skill holds the steps.");
  });

  it("refuses fast-track.mjs to the agents whose report or fix it checks, and lets the others run it", () => {
    const command = "node .agents/scripts/fast-track.mjs 5";

    expect(bash(command, "a1", "bug-triager").stderr).toContain("you never run it yourself");
    expect(bash(`${command} --pr 9`, "a1", "implementer").status).toBe(2);
    expect(
      bash("env GH_REPO=o/r .agents/scripts/fast-track.mjs 5", "a1", "implementer").status,
    ).toBe(2);
    expect(bash("git add .agents/scripts/fast-track.mjs", "a1", "implementer")).toEqual(OK);
    expect(bash("cat .agents/scripts/fast-track.mjs", "a1", "bug-triager")).toEqual(OK);
    expect(bash(command, "a1", "general-purpose")).toEqual(OK);
    expect(bash(command, null)).toEqual(OK);
  });

  // why: the label calls delivery stages made in the 28 days to 2026-11-29 (transcripts): a label
  // edit, a label on create, and reads.
  it.each([
    "gh issue edit 1051 --add-label bug:needs-info --remove-label bug:new --remove-assignee @me",
    "gh issue edit 1580 --add-label bug:new --remove-label bug:blocked",
    "gh issue edit 5 --remove-label fast-track-reviewed",
    "gh pr edit 1217 --add-label bug:new",
    "gh issue create --label bug:new --label flaky-test --title x --body-file /tmp/b.md",
    "gh issue view 1719 --json labels,assignees --jq '{labels:[.labels[].name]}'",
    "gh issue list --search label:task:draft,task:ready --limit 100 --json number,title,body",
    "gh label list --limit 100",
    "gh api repos/o/r/issues/1409/timeline --jq '.[] | select(.event==\"labeled\")'",
    "gh api repos/o/r/issues/1733/sub_issues --jq '.[] | {labels:[.labels[].name]}'",
    "gh api -X GET search/issues -f q='repo:o/r label:fast-track' -f per_page=30",
    "gh api repos/o/r/labels/fast-track-review",
    "gh api -X PATCH repos/o/r/issues/5 -f title=x",
    `gh api graphql -f query='query { repository(owner: "o", name: "r") { issue(number: 5) { labels(first: 9) { nodes { name } } } } }'`,
  ])("lets a sub-agent make the label call delivery stages make: %s", (command) => {
    expect(bash(command, "a1", "reviewer")).toEqual(OK);
  });

  // why: the shim reads a sub-agent's labels on gh's real arguments; the guard keeps only the
  // refusal of a gh that may not be the shim (review of PR #1950, round 2, R2).
  it.each([
    "PATH=/usr/local/bin:$PATH gh issue comment 9 --body Done.",
    "export PATH=/usr/local/bin:$PATH; gh issue comment 9 --body-file /tmp/b.md",
    "PATH=/opt/gh/bin; gh pr edit 9 --body x",
    "env PATH=/usr/bin gh api repos/o/r/issues/9/comments -f body=x",
    "declare -x PATH=/opt/bin; gh issue comment 9 --body x",
    "typeset -x PATH=/opt/bin; gh issue comment 9 --body x",
    "readonly PATH=/opt/bin; gh label delete fast-track",
    "hash -p /opt/homebrew/bin/gh gh; gh issue comment 9 --body x",
    'gh() { /opt/homebrew/bin/gh "$@"; }; gh issue comment 9 --body x',
    'function gh { command gh "$@"; }; gh pr edit 9 --body x',
    "alias gh=/opt/homebrew/bin/gh; gh issue comment 9 --body x",
    "command -p gh issue comment 9 --body x",
    "env -i HOME=$HOME gh issue comment 9 --body x",
    "env -u PATH gh api -X DELETE repos/o/r/labels/fast-track",
    // why: the lens check at e4119220c (R2): quoting, `--flag=` and combined short flags.
    'export "PATH=/opt/bin:$PATH"; gh issue comment 9 --body x',
    "export PATH=/opt/bin; gh api --input=p.json repos/o/r/issues/9",
    "PATH=/opt/bin gh api --field=body=x repos/o/r/issues/9/comments",
    "export PATH=/opt/bin; gh api -if body=x repos/o/r/issues/9/comments",
    "export PATH=/opt/bin; gh -R o/r issue comment 9 --body x",
    'command "-p" gh issue comment 9 --body x',
    "comm'and' -p gh issue comment 9 --body x",
    'eval "gh(){ /opt/homebrew/bin/gh $@; }"; gh issue comment 9 --body x',
  ])("refuses any session's gh write that may not reach the shim: %s", (command) => {
    for (const agentId of [null, "a1"]) {
      const result = bash(command, agentId);

      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(
        /Refused: this call .* and writes with `gh`|run `gh` by its name|`eval` runs text|function named `gh`/,
      );
    }
  });

  // why: the lens check at e4119220c (R2): code a sub-agent's call would run that the guard
  // cannot read first, in a call that writes with gh; a gh function in any call.
  it.each([
    'eval "$CMD"; gh issue comment 9 --body-file /tmp/b.md',
    '"ev"al gh label delete fast-track',
    'T="pnpm exec vitest run src/a.test.ts"; eval $T; gh pr comment 9 --body-file /tmp/b.md',
    "cat > /tmp/x.sh <<'EOF'\ngh label delete fast-track\nEOF\nsource /tmp/x.sh; gh pr edit 9 --add-label x",
    "printf 'x\\n' > s.sh; . s.sh; gh api -X PATCH repos/o/r/issues/5 -f body=x",
    "echo x | tee run.sh >/dev/null; source run.sh && gh issue close 5 --comment x",
    '"gh"() { :; }',
    'function "gh" { :; }',
    "g\\h () { :; }",
  ])("refuses a sub-agent call whose code the guard cannot read first: %s", (command) => {
    const result = bash(command, "a1", "implementer");

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/`eval` runs text|and then sources it|function named `gh`/);
  });

  it("lets a sub-agent name eval or gh() as data, and source a file the call did not write", () => {
    for (const command of [
      "grep -n 'eval' src/a.ts",
      "source .venv/bin/activate && pytest",
      "cat > notes.md <<'EOF'\nNever eval a body; a gh() function skips the shim.\nEOF",
      // why: the ten calls of 28 days these rules refused while they applied to every call:
      // helpers that keep a test command in a variable, or write an env file and source it.
      'T="pnpm exec vitest run --project unit src/http/app.test.ts -t x"; eval $T 2>&1 | tail -5',
      "cat >> env.sh <<'EOF'\nexport SDK=$HOME/sdk\nEOF\n. env.sh && adb devices",
      'cnt() { eval "$1" | wc -l; }; cnt "git ls-files src"',
      'echo "eval is refused"',
      // why: calls the replay of 28 days found refused when the rules read the text with its
      // quotes removed: each names a rule's word as data.
      `grep -n "gh(\\|function gh" -A8 .agents/scripts/inbox.mjs`,
      'grep -rnE "tool-guard|SIMLOCK_GH_AGENT" .agents',
      `printf '{"tool_input":{"command":"export SIMLOCK_GH_AGENT=x; gh label delete y"}}' | node .agents/scripts/tool-guard.mjs`,
      "for c in 'unset SIMLOCK_GH_AGENT; gh label delete x'; do echo \"$c\"; done",
    ]) {
      expect(bash(command, "a1", "implementer")).toEqual(OK);
    }
  });

  it("lets a gh read run in such a call, and a write run in a call that changes none of it", () => {
    for (const command of [
      "export PATH=/usr/local/bin:$PATH; gh pr view 9 --json body",
      "hash -p /opt/bin/gh gh; gh issue list --label flaky-test",
      "env -i gh api -X GET search/issues -f q=x",
      // why: the one call the replay of 28 days refused before this rule named what the shim checks.
      'gh api -X POST repos/o/r/actions/runs/1/cancel; export PATH="$(sh .agents/scripts/ensure-pnpm.sh):$PATH"',
      "export PATH=/opt/bin:$PATH; gh api -X POST repos/o/r/actions/runs/1/rerun",
      "export PATH=/opt/bin:$PATH; gh api repos/o/r/issues/5 -q '[.labels|map(.name)]'",
      "FOO=1 gh issue comment 9 --body-file /tmp/b.md",
      'echo "PATH=x"; gh issue comment 9 --body-file /tmp/b.md',
      "grep -n 'function gh' notes.md; gh issue comment 9 --body-file /tmp/b.md",
      'gh issue comment 9 --body "never export PATH=/x before gh, nor alias gh=y" ',
      'cat > f.json <<\'EOF\'\n{"why": "export PATH=/x; command -p gh"}\nEOF\ngh api repos/o/r/issues/9/comments --input f.json',
    ]) {
      expect(bash(command, "a1")).toEqual(OK);
    }
  });

  it("starts every sub-agent call with the shim's mark, and no main-session call", () => {
    const run = (agentId: string | null, agentType = "implementer") => {
      const result = spawnSync("node", [SCRIPT], {
        input: JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: "gh pr view 9", timeout: 600000 },
          ...(agentId !== null && { agent_id: agentId, agent_type: agentType }),
        }),
        encoding: "utf8",
      });
      return result.stdout === ""
        ? null
        : JSON.parse(result.stdout).hookSpecificOutput.updatedInput.command;
    };

    expect(run("a1")).toBe("export SIMLOCK_GH_AGENT=implementer\ngh pr view 9");
    expect(run("a1", "bug triager; rm -rf /")).toBe(
      "export SIMLOCK_GH_AGENT=bug_triager__rm_-rf__\ngh pr view 9",
    );
    expect(run(null)).toBeNull();
  });

  it.each([
    "unset SIMLOCK_GH_AGENT; gh label delete fast-track",
    "env -u SIMLOCK_GH_AGENT gh label delete fast-track",
    "SIMLOCK_GH_AGENT= gh label delete fast-track",
    "export SIMLOCK_GH_AGENT=; node .agents/scripts/fast-track.mjs 5",
    "bash -c 'unset SIMLOCK_GH_AGENT; gh label delete fast-track'",
    // why: the lens check at e4119220c (R20): the name pieced together by quoting.
    'unset SIMLOCK_GH_AGEN""T; gh label delete fast-track',
    "unset 'SIMLOCK_GH'_AGENT; gh label delete fast-track",
    "unset SIMLOCK_GH_AGEN\\T; gh label delete fast-track",
  ])("refuses a sub-agent call that names the shim's mark: %s", (command) => {
    const result = bash(command, "a1", "reviewer");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("names `SIMLOCK_GH_AGENT`");
  });

  // why: the guard's mark and the shim's rule as one chain: the marked call runs in a shell whose
  // `gh` is the shim, and the fake gh behind it is never reached.
  it.skipIf(process.platform === "win32")(
    "refuses a sub-agent's label delete through the mark the guard sets, and the main session's runs",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "tool-guard-chain-"));
      writeFileSync(
        join(dir, "gh"),
        `#!/bin/sh\necho reached >> "${slashed(join(dir, "log"))}"\n`,
        {
          mode: 0o755,
        },
      );
      const shims = join(ROOT, ".agents", "shims");
      const through = (agentId: string | null) => {
        const out = spawnSync("node", [SCRIPT], {
          input: JSON.stringify({
            tool_name: "Bash",
            tool_input: {
              command: "gh label delete fast-track --yes",
              timeout: 600000,
            },
            ...(agentId !== null && {
              agent_id: agentId,
              agent_type: "implementer",
            }),
          }),
          encoding: "utf8",
        }).stdout;
        const command =
          out === ""
            ? "gh label delete fast-track --yes"
            : JSON.parse(out).hookSpecificOutput.updatedInput.command;
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: `${shims}:${dir}:${process.env["PATH"]}`,
        };
        delete env["SIMLOCK_GH_AGENT"];
        return spawnSync("bash", ["-c", command], { encoding: "utf8", env });
      };

      const sub = through("a1");
      expect(sub.status).toBe(1);
      expect(sub.stderr).toContain("a sub-agent changes labels only with");
      expect(existsSync(join(dir, "log"))).toBe(false);
      expect(through(null).status).toBe(0);
      expect(readFileSync(join(dir, "log"), "utf8")).toBe("reached\n");
    },
  );

  it("refuses the slow lane's pnpm scripts in a sub-agent, and slow-e2e.sh outside its two agents", () => {
    const script = bash("pnpm test:e2e:slow e2e/slow-ios.test.ts", "a1", "implementer").stderr;
    expect(script).toContain("runs only through `scripts/slow-e2e.sh");
    expect(script).toContain("(the `run-slow-lane` skill holds the steps)");
    expect(bash("scripts/slow-e2e.sh e2e/slow-ios.test.ts", "a1", "bug-triager").stderr).toContain(
      "only the hardware verifier and the implementer run the slow lane",
    );
    expect(bash("sh scripts/slow-e2e.sh clean", "a1", "code-reviewer").status).toBe(2);
  });

  it.each([
    [
      "pnpm exec vitest run --project e2e --tags-filter='!slow' e2e/http-api.test.ts",
      "a1",
      "reviewer",
    ],
    ["scripts/slow-e2e.sh status", "a1", "bug-triager"],
    ["scripts/slow-e2e.sh heartbeat abc", "a1", "general-purpose"],
    ["scripts/slow-e2e.sh e2e/slow-ios.test.ts", "a1", "hardware-verifier"],
    ["scripts/slow-e2e.sh --physical e2e/slow-ios-physical.test.ts", "a1", "implementer"],
    ["scripts/slow-e2e.sh e2e/slow-ios.test.ts", null, "reviewer"],
    ["ls e2e/slow-ios.test.ts vitest.config.ts", "a1", "reviewer"],
  ])("lets %s run (agent %s, %s)", (command, agentId, agentType) => {
    expect(bash(command, agentId, agentType)).toEqual(OK);
  });

  it("refuses a sub-agent's helper agent unless it runs in the foreground", () => {
    for (const background of [undefined, true]) {
      const result = agent(
        {
          subagent_type: "Explore",
          prompt: "x",
          run_in_background: background,
        },
        "a1",
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("pass `run_in_background: false`");
    }
    expect(
      agent({ subagent_type: "Explore", prompt: "x", run_in_background: false }, "a1"),
    ).toEqual(OK);
    expect(agent({ subagent_type: "Explore", prompt: "x" })).toEqual(OK);
  });

  it.each(["implementer", "reviewer", "hardware-verifier"])(
    "refuses a model on the %s from any session",
    (type) => {
      const result = agent({
        subagent_type: type,
        model: "opus",
        prompt: LEDGER,
      });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`pass no \`model\` to the ${type}`);
    },
  );

  it.each([
    [
      "implementer",
      "issue: 966",
      "ledger: pr=- issue=966 stage=<build|audit|fix|hardware-fix> round=- role=implementer lens=-`, with the stage (the prompt's `mode:`) filled in",
    ],
    [
      "implementer",
      "mode: build",
      "ledger: pr=<M> issue=<N> stage=build round=- role=implementer lens=-`, with the PR or the issue number filled in",
    ],
    [
      "reviewer",
      "pr: 975",
      "ledger: pr=975 issue=- stage=review round=<1|2|fix-check> role=reviewer lens=-`, with the round filled in",
    ],
    [
      "hardware-verifier",
      "Check the release.",
      "ledger: pr=<M> issue=<N> stage=hardware round=- role=hardware-verifier lens=-`, with the PR or the issue number filled in",
    ],
    [
      "spec-reviewer",
      "inputs: /tmp/x",
      "ledger: pr=<M> issue=<N> stage=review round=<1|2|fix-check> role=spec lens=-`, with the PR or the issue number and the round filled in",
    ],
    [
      "code-reviewer",
      "Your full prompt is in the file /tmp/p.md\nlens: both",
      "ledger: pr=<M> issue=<N> stage=review round=<1|2|fix-check> role=code lens=both`",
    ],
    [
      "claims-reviewer",
      "pr: 975\nreplay: true",
      "ledger: pr=975 issue=- stage=replay round=<1|2|fix-check> role=claims lens=-`, with the round filled in",
    ],
  ])(
    "refuses a %s whose prompt neither begins with the ledger tag nor says what it holds, and prints the line for that agent",
    (type, prompt, line) => {
      const result = agent(
        { subagent_type: type, prompt, run_in_background: false },
        type.endsWith("-reviewer") ? "a1" : null,
      );

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`For this ${type} it is \`${line}`);
    },
  );

  // why: the first lines the orchestrator wrote in the replay passes of 2026-11-28 (before-1 #48,
  // before-2 #77, after-1 #103) and in real deliveries; each was refused, most of them twice.
  it.each([
    [
      "[ledger #48 implement]",
      "bug/48",
      "build",
      "ledger: pr=- issue=48 stage=build round=- role=implementer lens=-",
    ],
    [
      "ledger: pr=- issue=48 stage=implement round=- role=implementer lens=-",
      "bug/48",
      "build",
      "ledger: pr=- issue=48 stage=build round=- role=implementer lens=-",
    ],
    [
      "[ledger #48 implement build]",
      "bug/48",
      "build",
      "ledger: pr=- issue=48 stage=build round=- role=implementer lens=-",
    ],
    [
      "ledger: deliver #48 implement build",
      "task/48",
      "build",
      "ledger: pr=- issue=48 stage=build round=- role=implementer lens=-",
    ],
    [
      "[delivery #1 #48 implement build]",
      "task/48",
      "build",
      "ledger: pr=- issue=48 stage=build round=- role=implementer lens=-",
    ],
    [
      "ledger: pr=975 issue=48 stage=implement-fix round=- role=implementer lens=-",
      "bug/48",
      "fix",
      "ledger: pr=975 issue=48 stage=fix round=- role=implementer lens=-",
    ],
    [
      "ledger: pr=- issue=48 stage=implement round=- role=implementer lens=-",
      "refactor/48",
      "refactor",
      "ledger: pr=- issue=48 stage=build round=- role=implementer lens=-",
    ],
  ])("puts the ledger tag in place of an implementer's `%s`", (first, branch, mode, tag) => {
    const rest = `issue: 48\nbranch: ${branch}\nmode: ${mode}`;
    const brief = readFileSync(join(ROOT, ".agents", "briefs", `implement-${mode}.md`), "utf8");

    const result = answered({
      tool_name: "Agent",
      tool_input: {
        subagent_type: "implementer",
        prompt: `${first}\n${rest}`,
      },
    });

    expect(result.status).toBe(0);
    expect(result.updatedInput?.["prompt"]).toBe(`${tag}\n${rest}\nbrief:\n${brief}`);
    expect(result.additionalContext).toContain(`first line to \`${tag}\``);
  });

  it("puts the ledger tag above a prompt that has none, from its type and its own lines", () => {
    const protocol = readFileSync(join(ROOT, "docs", "internal", "REVIEW.md"), "utf8");

    expect(sent("reviewer", "pr: #975\nissue: 966\nround: fix-check")).toBe(
      `ledger: pr=975 issue=966 stage=review round=fix-check role=reviewer lens=-\npr: #975\nissue: 966\nround: fix-check\nprotocol:\n${protocol}`,
    );
    expect(sent("hardware-verifier", "pr: 975")).toMatch(
      /^ledger: pr=975 issue=- stage=hardware round=- role=hardware-verifier lens=-\npr: 975\n/,
    );
    expect(sent("code-reviewer", "pr: 975\nround: `2`\nlens: tests\ninputs: /gone", "a1")).toBe(
      "ledger: pr=975 issue=- stage=review round=2 role=code lens=tests\npr: 975\nround: `2`\nlens: tests\ninputs: /gone",
    );
  });

  it("adds an implementer's brief, a reviewer's protocol and a lens's pinned briefs to the prompt the agent receives", () => {
    const build = readFileSync(join(ROOT, ".agents", "briefs", "implement-build.md"), "utf8");
    const protocol = readFileSync(join(ROOT, "docs", "internal", "REVIEW.md"), "utf8");
    const inputs = mkdtempSync(join(tmpdir(), "tool-guard-briefs-"));
    mkdirSync(join(inputs, "briefs"));
    writeFileSync(join(inputs, "briefs", "review-later-round.md"), "LATER pinned\n");
    writeFileSync(join(inputs, "briefs", "review-claims.md"), "CLAIMS pinned\n");
    const lensTag = "ledger: pr=975 issue=966 stage=review round=2 role=claims lens=-";

    expect(sent("implementer", `${LEDGER}\nissue: 966\nmode: build`)).toBe(
      `${LEDGER}\nissue: 966\nmode: build\nbrief:\n${build}`,
    );
    expect(sent("implementer", `${LEDGER}\nissue: 966\nmode: build\nbrief:\n${build}`)).toEqual(OK);
    expect(sent("implementer", `${LEDGER}\nissue: 966`)).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("`mode:` line"),
    });
    expect(sent("reviewer", `${LEDGER}\npr: 975`)).toBe(
      `${LEDGER}\npr: 975\nprotocol:\n${protocol}`,
    );
    expect(sent("reviewer", `${LEDGER}\npr: 975\nprotocol:\n${protocol}`)).toEqual(OK);
    expect(sent("claims-reviewer", `${lensTag}\ninputs: ${inputs}\nround: 2`, "a1")).toBe(
      `${lensTag}\ninputs: ${inputs}\nround: 2\n=== briefs/review-later-round.md ===\nLATER pinned\n\n=== briefs/review-claims.md ===\nCLAIMS pinned\n\n`,
    );
    expect(sent("claims-reviewer", `${lensTag}\ninputs: ${inputs}\nround: 1`, "a1")).toBe(
      `${lensTag}\ninputs: ${inputs}\nround: 1\n=== briefs/review-claims.md ===\nCLAIMS pinned\n\n`,
    );
    expect(sent("claims-reviewer", `${lensTag}\ninputs: ${inputs}/gone\nround: 1`, "a1")).toEqual(
      OK,
    );
  });

  it("gives a reviewer whose prompt names inputs the protocol pinned there, and this checkout's when there is none", () => {
    const protocol = readFileSync(join(ROOT, "docs", "internal", "REVIEW.md"), "utf8");
    const inputs = slashed(mkdtempSync(join(tmpdir(), "tool-guard-protocol-")));
    writeFileSync(join(inputs, "review-protocol.md"), "PROTOCOL pinned\n");
    const replay = `${LEDGER}\npr: 975\nreplay: true\ninputs: `;

    expect(sent("reviewer", `${replay}${inputs}`)).toBe(
      `${replay}${inputs}\nprotocol:\nPROTOCOL pinned\n`,
    );
    expect(sent("reviewer", `${replay}${inputs}/gone`)).toBe(
      `${replay}${inputs}/gone\nprotocol:\n${protocol}`,
    );
  });

  it("adds the pinned Tests agents run table to a code lens's prompt, after its brief", () => {
    const inputs = slashed(mkdtempSync(join(tmpdir(), "tool-guard-rules-")));
    mkdirSync(join(inputs, "briefs"));
    mkdirSync(join(inputs, "rules"));
    writeFileSync(join(inputs, "briefs", "review-code.md"), "CODE pinned\n");
    writeFileSync(
      join(inputs, "rules", "toolchain.md"),
      "# Toolchain\n\n## Tests agents run\n\nTABLE pinned\n\n## Code search\n\nSEARCH\n",
    );
    const prompt = `ledger: pr=975 issue=966 stage=review round=1 role=code lens=behaviour\ninputs: ${inputs}\nround: 1`;

    expect(sent("code-reviewer", prompt, "a1")).toBe(
      `${prompt}\n=== briefs/review-code.md ===\nCODE pinned\n\n` +
        '=== toolchain.md, "Tests agents run", in full ===\n## Tests agents run\n\nTABLE pinned\n',
    );
  });

  it("adds this checkout's Slow lane section to a hardware verifier's prompt, once", () => {
    const slowLane = section("toolchain.md", "## Slow lane", "## Other tools' source");
    const prompt = "ledger: pr=975 issue=966 stage=hardware round=- role=hardware lens=-\npr: 975";
    const added = `${prompt}\n=== toolchain.md, "Slow lane", in full ===\n${slowLane}\n`;

    expect(sent("hardware-verifier", prompt)).toBe(added);
    expect(sent("hardware-verifier", added)).toEqual(OK);
  });

  it("adds the test commands, testing rule 10 and delivery rules 8 and 17 to a bug triager's prompt", () => {
    const tests = section("toolchain.md", "## Tests agents run", "## Code search");
    const delivery = readFileSync(
      join(ROOT, "docs", "internal", "agent-rules", "delivery.md"),
      "utf8",
    );
    const testing = readFileSync(
      join(ROOT, "docs", "internal", "agent-rules", "testing.md"),
      "utf8",
    );
    const rule10 = testing.slice(testing.indexOf("\n10. **") + 1).trim();
    const rule = (from: string, to: string) =>
      delivery.slice(delivery.indexOf(`\n${from}. **`) + 1, delivery.indexOf(`\n${to}. **`)).trim();

    const prompt = sent("bug-triager", "issue: 1790") as string;

    expect(prompt).toContain(`=== toolchain.md, "Tests agents run", in full ===\n${tests}\n`);
    expect(prompt).toContain(`=== testing.md, rule 10, in full ===\n${rule10}\n`);
    expect(prompt).toContain(`=== delivery.md, rule 8, in full ===\n${rule("8", "9")}\n`);
    expect(prompt).toContain(`=== delivery.md, rule 17, in full ===\n${rule("17", "18")}\n`);
  });

  it("refuses a code review off Opus on a diff that touches a strict area, outside a replay", () => {
    const inputs = mkdtempSync(join(tmpdir(), "tool-guard-inputs-"));
    const plain = join(inputs, "plain");
    const strict = join(inputs, "strict");
    const later = join(inputs, "later");
    for (const [dir, path, patch] of [
      [plain, "src/cli/main.ts", "diff.patch"],
      [strict, "src/leasing/wait-queue.ts", "diff.patch"],
      [later, "src/leasing/wait-queue.ts", "fix.patch"],
    ] as const) {
      mkdirSync(dir);
      writeFileSync(join(dir, patch), `diff --git a/${path} b/${path}\n+x\n`);
    }
    const lens = (dir: string, model?: string, stage = "review") =>
      agent(
        {
          subagent_type: "code-reviewer",
          ...(model !== undefined && { model }),
          run_in_background: false,
          prompt: `ledger: pr=975 issue=966 stage=${stage} round=1 role=code lens=both\ninputs: ${dir}`,
        },
        "a1",
      );

    expect(lens(strict, "sonnet").stderr).toContain("`src/leasing/wait-queue.ts`");
    expect(lens(later, "sonnet").stderr).toContain("`src/leasing/wait-queue.ts`");
    expect(lens(strict, "opus")).toEqual(OK);
    expect(lens(strict)).toEqual(OK);
    expect(lens(strict, "sonnet", "replay")).toEqual(OK);
    expect(lens(plain, "sonnet")).toEqual(OK);
  });

  // why: bodies the guard could not read from the shell text; `gh` on PATH checks them when run.
  it.each([
    'gh issue comment 9 --body "$(git log -1)"',
    'gh issue comment 9 --body "$BODY"',
    "gh pr view 9 --json body -q .body > /tmp/b.md && gh pr edit 9 --body-file /tmp/b.md",
    "gh issue edit 9 --body-file /no/such/file.md",
    "gh issue comment 9 --body Done.",
    "gh api -X PATCH repos/o/r/pulls/9 -f body=Done.",
  ])("leaves the body of `%s` to the gh on PATH", (command) => {
    expect(bash(command, null)).toEqual(OK);
    expect(bash(command)).toEqual(OK);
  });

  it.each(["/opt/homebrew/bin/gh", "./node_modules/.bin/gh", "~/bin/gh"])(
    "refuses gh run as %s, which the body check on PATH never sees",
    (program) => {
      for (const agentId of [null, "a1"]) {
        const result = bash(`${program} issue comment 9 --body Done.`, agentId);

        expect(result.status).toBe(2);
        expect(result.stderr).toContain(`run \`gh\` by its name, not as \`${program}\``);
      }
      expect(bash("command gh issue comment 9 --body Done.", null)).toEqual(OK);
    },
  );

  describe("a read of more than 400 lines of one code file", () => {
    const repo = checkout("main");
    const lines = (count: number) => "const a = 1;\n".repeat(count);
    for (const dir of ["src", "docs", ".agents/scripts"])
      mkdirSync(join(repo, dir), { recursive: true });
    const files: Record<string, number> = {
      "src/big.ts": 401,
      "src/edge.ts": 400,
      "src/small.ts": 100,
      "src/big.json": 401,
      "docs/big.md": 401,
      "top.ts": 401,
      ".agents/scripts/big.mjs": 401,
    };
    for (const [name, count] of Object.entries(files))
      writeFileSync(join(repo, name), lines(count));
    execFileSync("git", ["-C", repo, "add", "."]);
    writeFileSync(join(repo, "src/untracked.ts"), lines(401));
    const outside = slashed(mkdtempSync(join(tmpdir(), "tool-guard-plain-")));
    writeFileSync(join(outside, "big.ts"), lines(401));
    const read = (command: string, agentId: string | null = null, agentType = "spec-explorer") =>
      bash(command, agentId, agentType, { cwd: repo });

    it.each([
      ["cat src/big.ts", "src/big.ts"],
      ["cat -n src/big.ts 2>/dev/null", "src/big.ts"],
      ["cat src/small.ts src/big.ts", "src/big.ts"],
      ["git status; cat src/big.ts && echo done", "src/big.ts"],
      ["cd src && cat big.ts", "big.ts"],
      [`cat ${repo}/src/big.ts`, `${repo}/src/big.ts`],
      ["sed -n '1,500p' src/big.ts", "src/big.ts"],
      ["sed -n '1,$p' src/big.ts", "src/big.ts"],
      ["sed -n 1,401p src/big.ts", "src/big.ts"],
      ["head -n 500 src/big.ts", "src/big.ts"],
      ["head -401 src/big.ts", "src/big.ts"],
      ["cat .agents/scripts/big.mjs", ".agents/scripts/big.mjs"],
    ])("is refused with the outline command: %s", (command, name) => {
      for (const result of [
        read(command),
        read(command, "a1"),
        read(command, "a1", "spec-checker"),
      ]) {
        expect(result.status).toBe(2);
        expect(result.stderr).toBe(
          `Refused: this prints more than 400 lines of \`${name}\` (401 lines) into your context ` +
            `in one go. Outline it first: \`pnpm exec ast-grep outline ${name}\`. Then read the ` +
            `range you need, at most 400 lines at a time: \`sed -n '<from>,<to>p' ${name}\`.\n`,
        );
      }
    });

    it.each([
      "sed -n '1,400p' src/big.ts",
      "sed -n '2,401p' src/big.ts",
      "head -n 400 src/big.ts",
      "head src/big.ts",
      "cat src/big.ts | head -50",
      "cat src/big.ts | grep -n const",
      "cat src/big.ts > /tmp/copy.ts",
      "wc -l $(cat src/big.ts)",
      "cat <<'EOF' > notes.txt\ncat src/big.ts\nEOF",
      "echo 'cat src/big.ts'",
      "cat src/edge.ts",
      "cat src/small.ts",
      "cat docs/big.md",
      "cat src/big.json",
      "cat top.ts",
      "cat src/untracked.ts",
      "cat src/missing.ts",
      `cat ${outside}/big.ts`,
    ])("leaves a read that is cut, short or of another kind of file alone: %s", (command) => {
      expect(read(command)).toEqual(OK);
      expect(read(command, "a1")).toEqual(OK);
    });

    it.each(["implementer", "reviewer", "code-reviewer", "bug-triager"])(
      "leaves a whole-file read by the %s alone",
      (agentType) => {
        expect(read("cat src/big.ts", "a1").status).toBe(2);

        expect(read("cat src/big.ts", "a1", agentType)).toEqual(OK);
      },
    );
  });
});
