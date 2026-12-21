import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const head = "1".repeat(40);
const base = "b".repeat(40);
const provider = (driverKind: string, models: string[]) => ({
  driverKind,
  providerInstanceId: driverKind,
  canRunChildTask: true,
  canRunCrossProviderChildTask: true,
  constraints: [],
  models: models.map((id) => ({
    id,
    options: [
      {
        id:
          driverKind === "codex"
            ? "reasoningEffort"
            : driverKind === "opencode"
              ? "variant"
              : driverKind === "antigravity"
                ? "thought_level"
                : driverKind === "pi"
                  ? "thinking"
                  : "effort",
        values: driverKind === "pi" ? ["off", "low", "high", "xhigh"] : ["low", "medium", "high"],
      },
    ],
  })),
});
const capabilities = {
  parentThreadId: "parent",
  environmentId: "host",
  inheritedProviderInstanceId: "claudeAgent",
  providers: [
    provider("claudeAgent", ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"]),
    provider("codex", ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]),
  ],
};

function cli(profileDefault = "balanced", limits: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "route-"));
  function file(name: string, text: string) {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  }
  const status = join(dir, "status");
  const caps = file("caps", JSON.stringify(capabilities));
  let scripts = ".agents/scripts";
  function call(input: string, script: string, ...args: string[]) {
    const out = spawnSync(
      process.execPath,
      [`${scripts}/${script}.mjs`, ...args, "--state-dir", dir],
      {
        input,
        encoding: "utf8",
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: join(dir, "absent"),
          SIMLOCK_MODEL_PROFILE: profileDefault,
          ...limits,
        },
      },
    );
    return {
      code: out.status,
      error: out.stderr,
      data: out.status === 0 && out.stdout ? JSON.parse(out.stdout) : null,
    };
  }
  const run = (script: string, ...args: string[]) => call("", script, ...args);
  let candidate = head;
  let reports = 0;
  let candidateBase = base;
  const pins = (sha: string, at = base, paths = ["src/cli/list.ts"]) => {
    candidate = sha;
    candidateBase = at;
    return file(
      "shas",
      `head ${sha}\nbase ${at}\nmerge-base ${at}\nbase-ref main\n${paths.map((path) => "path " + path).join("\n")}`,
    );
  };
  const shas = pins(head);
  let assigned: {
    id: string;
    request: {
      target: { model: string; providerInstanceId: string; options: Record<string, string> };
    };
    stage: string;
  };
  const step = (...args: string[]) => {
    const reply = run(
      "deliver-step",
      "7",
      "--branch",
      "task/7",
      "--status-file",
      status,
      "--shas-file",
      shas,
      "--triage-file",
      file("triage", "none"),
      "--json",
      "--caps",
      caps,
      ...(existsSync(status) ? ["--pr", "9"] : []),
      ...args,
    );
    if (reply.data?.action?.request?.isolation === "shared") assigned = reply.data.action;
    return reply;
  };
  const route = (...args: string[]) => run("model-router", ...args);
  const capture = (tool: string, tool_input: object, tool_response: object) =>
    call(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "mcp__t3-code__" + tool,
        tool_input,
        tool_response,
      }),
      "t3-capture",
    );
  const submit = (revision: string, text: string) =>
    step(
      ...(existsSync(status) ? [] : ["--pr", "9"]),
      "--expect",
      revision,
      "--result",
      result(assigned, "pass", { summary: `attempt: ${assigned.id}\n${text}` }),
    );
  const worker = (mode: string, revision: string, sha = head, extra = "", journey = false) =>
    submit(
      revision,
      `issue: 7  branch: task/7  pr: 9  mode: ${mode}  head: ${sha.slice(0, 7)}
Assessment: complete
${journey ? "observed: queued, released and reacquired" : "tests: 2/2  cycles: 2/2"}
audit: stale 0  replaced 0  donewhen 2/2  covered 0/0
hardware: none
run: pass  ci: unchecked
${extra}`,
    );
  const start = (profile = "balanced") => {
    const first = step("--route", profile, "--flow", "full");
    expect(first.error).toBe("");
    const build = worker("build", first.data.revision);
    return worker("audit", build.data.revision);
  };
  function result(
    action: {
      id: string;
      stage: string;
      request: {
        target: { model: string; providerInstanceId: string; options: Record<string, string> };
      };
    },
    verdict = "pass",
    overrides = {},
  ) {
    const {
      id,
      stage,
      request: { target },
    } = action;
    const taskId = "task-" + id;
    const binding = route("bind", id, taskId);
    expect(binding.error).toBe("");
    const summary = JSON.stringify({
      id,
      stage,
      issue: 7,
      pr: stage === "owner" ? null : 9,
      head: candidate,
      verdict,
      edits:
        verdict === "edit"
          ? [
              {
                path: "website/src/content/docs/docs/reference/cli.mdx",
                before: "The lease remains.",
                after: "Closing releases the lease.",
              },
            ]
          : [],
      evidence: ["lease close returned exit 0", "status then showed no leased device"],
      claims: "The CLI reference agrees with lease status after closing.",
      detail: "website/src/content/docs/docs/reference/cli.mdx says the lease remains",
    });
    return file(
      id,
      JSON.stringify({
        taskId,
        status: "completed",
        workState: "result_available",
        hasPendingQuestion: false,
        hasPendingChildRuns: false,
        pendingApproval: null,
        waitTimedOut: false,
        model: target.model,
        executedModel:
          target.providerInstanceId === "opencode"
            ? null
            : target.providerInstanceId === "antigravity"
              ? `${target.model}-${target.options.thought_level}`
              : target.model,
        providerInstanceId: target.providerInstanceId,
        options: Object.entries(target.options).map(([id, value]) => ({ id, value })),
        summary,
        ...overrides,
      }),
    );
  }
  function lens(name: string, round: string, previous?: string) {
    mkdirSync(join(dir, "briefs"), { recursive: true });
    file("commit", candidate);
    file("base", candidateBase);
    if (previous) {
      rmSync(join(dir, "diff.patch"), { force: true });
      file("previous", previous);
      file("fix.patch", "only the fix");
    } else file("diff.patch", "whole diff");
    file("kind", "full");
    file("briefs/review-" + name + ".md", "pinned lens");
    file("briefs/review-later-round.md", "delta only");
    file("test-commands.md", "pinned commands");
    const launched = spawnSync(
      process.execPath,
      [
        ".agents/scripts/assignment.mjs",
        `${name}-reviewer`,
        "--caps",
        caps,
        "--review",
        assigned.id,
        "--state-dir",
        dir,
      ],
      {
        encoding: "utf8",
        input: `pr: 9\nissue: 7\nround: ${round}\nlens: ${name === "code" ? "both" : "-"}\ninputs: ${dir}\nworktree: ${dir}`,
      },
    );
    if (launched.status !== 0) throw new Error(launched.stderr);
    const action = JSON.parse(launched.stdout);
    const checked = route(
      "finish-lens",
      action.id,
      result(action, "pass", { summary: `attempt: ${action.id}\nF0\nAssessment: complete` }),
    );
    expect(checked.error).toBe("");
    return checked.data.receipt;
  }
  function review(revision: string, prompt: string[]) {
    const findings = file("findings.json", "[]");
    const round = prompt.find((line) => line.startsWith("round: "))?.slice(7) ?? "";
    const text = `PR: #9  Round: ${round}  Commit: ${candidate}
Assessment: complete
Spec review: 0 findings (0 blocking)  Code review: 0 findings (0 blocking)  Claims review: 0 findings (0 blocking)
Fix: none
Ledger: none
Spec needs: none
Rerun: none
Findings file: ${findings}`;
    const previous = prompt.find((line) => line.startsWith("previous: "))?.slice(10);
    const receipts = ["code", "spec", "claims"].map((name) => lens(name, round, previous));
    return submit(revision, `Workers: ${receipts.join(" ")}\n${text}`);
  }
  function checked(acceptance: ReturnType<typeof step>) {
    const next = step("--result", result(acceptance.data.action));
    expect(next.data?.action.stage, next.error).toBe("review");
    return next;
  }
  function hardware(revision: string, tested = candidate) {
    return step(
      "--expect",
      revision,
      "--report",
      file(
        "device" + ++reports,
        `PR: #9  Hardware: pass\nRan: e2e/slow-a.test.ts, commit ${tested}, 4 min\nLines: 3 pass\nEvidence: none`,
      ),
    );
  }
  return {
    useScripts: (path = ".agents/scripts") => {
      scripts = path;
    },
    run,
    call,
    capture,
    checked,
    lens,
    hardware,
    route,
    caps,
    step,
    start,
    worker,
    submit,
    result,
    review,
    file,
    pins,
    status: () => readFileSync(status, "utf8"),
  };
}

describe("T3 delivery", () => {
  it("continues the builder and keeps the auditor independent with the same draft checks", () => {
    const d = cli();
    const first = d.step("--flow", "full").data.action;
    const partial = d.result(first, "pass", {
      childThreadId: "builder",
      summary: `attempt: ${first.id}
issue: 7  branch: task/7  pr: 9  mode: build  head: 1111111
Assessment: incomplete
tests: 1/2  cycles: 1/2
remaining:
  Finish the lease`,
    });
    const next = d.step("--pr", "9", "--result", partial).data;
    const { continuation, request } = next.action;
    expect(continuation.threadId).toBe("builder");
    expect(request.task).toContain("Finish the lease");
    const send = (threadId: string, taskId: string, clientRequestId: string, message: string) =>
      d.capture("t3_thread_send", { threadId, clientRequestId, message }, { taskId });
    expect(send("someone else", "wrong", next.action.id, request.task).error).toContain(
      "only the worker",
    );
    expect(send("builder", "task-" + next.action.id, next.action.id, request.task).error).toBe("");
    const built = d.result(next.action, "pass", {
      childThreadId: "builder",
      summary: `attempt: ${next.action.id}
issue: 7  branch: task/7  pr: 9  mode: build  head: 1111111
Assessment: complete
tests: 2/2  cycles: 2/2
run: pass  ci: unchecked`,
    });
    const audit = d.step("--expect", next.revision, "--result", built).data;
    expect(audit.action.stage).toBe("audit");
    expect(audit.action.continuation).toBeUndefined();
    const invalid = `attempt: ${audit.action.id}
issue: 7  branch: task/7  pr: 9  mode: audit  head: 1111111
Assessment: complete`;
    const draft = d.route("check", audit.action.id, d.file("reply", invalid));
    expect(draft.error).toContain("audit:");
    const reply = JSON.parse(
      readFileSync(
        d.result(audit.action, "pass", { childThreadId: "auditor", summary: invalid }),
        "utf8",
      ),
    );
    const answer = (value: object) => d.step("--result", d.file("reply", JSON.stringify(value)));
    const id = audit.action.id;
    expect(send("auditor", "early", id + "-correction", "fix it").error).toContain("worker");
    for (let time = 0; time < 2; time += 1)
      expect(answer(reply).error).toContain(`threadId=auditor mode=queue clientRequestId=${id}`);
    expect(d.route("bind", id, "again").error).toBe("");
    expect(send("auditor", "again", id + "-correction", "fix it").error).toBe("");
    expect(d.route("bind", id, "third").error).toContain("corrected once");
    expect(answer(reply).error).toContain("matching taskId");
    const summary = invalid + "\naudit: stale 0  replaced 0  donewhen 2/2  covered 0/0";
    const accepted = answer({ ...reply, taskId: "again", summary });
    expect(accepted.error).toBe("");
    expect(accepted.data.action.stage).toBe("acceptance");
    expect(d.route("metrics", "7").data).toMatchObject({ continued: 1, corrected: 1, retired: 0 });
  });

  it("lets a continued Codex worker enter its next assignment in its own session, and charges it from there", () => {
    const d = cli();
    const first = d.step("--route", "openai", "--flow", "full").data.action;
    const partial = d.result(first, "pass", {
      childThreadId: "builder",
      summary: `attempt: ${first.id}
issue: 7  branch: task/7  pr: 9  mode: build  head: 1111111
Assessment: incomplete — the release path`,
    });
    const command = (id: string) => `node .agents/scripts/worker-role.mjs enter ${id}`;
    const enter = (session_id: string, id: string) =>
      d.call(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id,
          tool_input: { command: command(id) },
        }),
        "codex-hook",
      );
    const unrelated = { id: randomUUID() };
    d.file(
      `attempts/${unrelated.id}.ticket`,
      JSON.stringify({ role: "implementer", started: Date.now() }),
    );
    expect(enter("builder", first.id).code).toBe(0);
    const next = d.step("--pr", "9", "--result", partial).data.action;
    expect(next.continuation.threadId).toBe("builder");
    expect(enter("builder", unrelated.id).error).toContain("session already assigned");
    expect(enter("builder", next.id).code).toBe(0);

    const item = (payload: object) => ({ type: "response_item", payload });
    const entered = (id: string) =>
      item({
        type: "custom_tool_call",
        name: "exec",
        input: `text(await tools.exec_command({cmd:"${command(id)}"}))`,
      });
    const turn = (output_tokens: number) => ({
      type: "token_usage_record",
      payload: { response_id: `resp_${output_tokens}`, usage: { input_tokens: 0, output_tokens } },
    });
    const transcript = [
      entered(first.id),
      turn(100),
      entered(next.id),
      turn(7),
      item({
        type: "function_call",
        name: "delegate_task",
        arguments: JSON.stringify({ task: `First run exactly: ${command(unrelated.id)}` }),
      }),
      turn(5),
    ];
    const file = d.file("t.jsonl", transcript.map((one) => JSON.stringify(one)).join("\n"));
    const usage = [first, next].map(({ id }) => {
      const stop = d.call(
        JSON.stringify({ transcript_path: file, assignment: { id } }),
        "meter-stop",
      );
      expect(stop.error).toBe("");
      return id;
    });
    const rows = d.route("metrics", "7").data.rows;
    expect(rows.map((row: { id: string }) => row.id)).toEqual(usage);
    expect(rows.map((row: { usage: { counts: object } }) => row.usage.counts)).toMatchObject([
      { output: 100 },
      { output: 12 },
    ]);
  });

  it("one builder and a fresh verifier repair a bounded change, then recheck a moved head", () => {
    const d = cli();
    const first = d.step().data;
    expect(first.action).toMatchObject({
      type: "delegate",
      stage: "build",
      request: {
        role: "general",
        isolation: "shared",
        target: { model: "claude-sonnet-5-5", options: { effort: "medium" } },
      },
    });
    expect(first.action.request.task).toContain(".agents/skills/implement/references/build.md");
    expect(first.action.request.task).not.toContain("/audit.md");
    expect(d.step().data.action).toMatchObject({ type: "resume", id: first.action.id });
    const built = d.worker("build", first.revision, head, "", true).data;
    expect(built.action.stage).toBe("verify");
    expect(d.step("--flow", "shadow").error).toContain("original flow");
    const repair = d.step("--result", d.result(built.action, "defect")).data;
    expect(repair.action.request.task.split("\n")).toContain("mode: fix");
    const fixed = "2".repeat(40);
    d.pins(fixed);
    const again = d.worker("fix", repair.revision, fixed, "", true).data;
    expect(again.action.stage).toBe("verify");
    const end = d.step("--result", d.result(again.action)).data;
    expect(end.action.type).toBe("finish");
    expect(end.action.commands.join(" ")).toContain(`Journey verified: ${fixed}`);
    const body = () =>
      `Closes #7\n\n### Status\n${d.status()}\n\n## Assumptions\nnone\n\n## Review\nJourney verified: ${fixed}\nAssessment: complete\n\n*Written by an agent.*`;
    const gate = (text: string) =>
      spawnSync(
        process.execPath,
        [
          ".agents/scripts/pr-body-check.mjs",
          "--body-file",
          d.file("pr", text),
          "--branch",
          "task/7",
          "--kind",
          "full",
          "--head",
          fixed,
          "--base",
          base,
          "--merge-target",
        ],
        { encoding: "utf8" },
      );
    expect(gate(body()).status).toBe(0);
    expect(gate(body().replace(again.action.id, "lost")).status).toBe(1);
    expect(
      gate(body().replace(`Journey verified: ${fixed}`, `Journey verified: ${head}`)).status,
    ).toBe(1);
    expect(d.step().data.action.type).toBe("finish");
    const refused = (reason: string, revision: string) =>
      d.step("--expect", revision, "--report", d.file(reason, "not merged: " + reason)).data;
    const retry = refused("CI not green", end.revision);
    expect(retry.action.type).toBe("gate");
    expect(gate(body()).status).toBe(0);
    const check = refused("CodeRabbit findings nobody answered", retry.revision);
    expect(check.action.request.task).toContain("external: true");
    expect(gate(body()).status).toBe(1);
    const reviewed = d.review(check.revision, check.action.request.task.split("\n"));
    expect(reviewed.data?.action.type, reviewed.error).toBe("finish");
    expect(gate(body()).status).toBe(0);
    d.pins("3".repeat(40));
    expect(d.step().data.action.stage).toBe("verify");
  });

  it("checks corrected copy and tests against prior evidence but probes production changes afresh", () => {
    const d = cli();
    const first = d.start();
    const repair = d.step("--result", d.result(first.data.action, "edit"));
    expect(repair.data?.action.request.task, repair.error).toContain("Closing releases the lease");
    const fixed = "2".repeat(40);
    d.pins(fixed, base, ["docs/lease.md"]);
    const copy = d.worker("fix", repair.data.revision, fixed);
    expect(copy.data.action.request.task).toContain('"focus":"docs"');
    const review = d.checked(copy);
    const ready = d.review(review.data.revision, review.data.action.request.task.split("\n"));
    expect(ready.data.action.type).toBe("finish");
    d.pins("3".repeat(40), base, ["src/cli/list.test.ts"]);
    const tests = d.step();
    expect(tests.data.action.request.task).toContain('"focus":"tests"');
    expect(tests.data.action.request.task).toContain(fixed);
    const check = d.checked(tests);
    expect(check.data.action.request.task).toContain("previous: " + fixed);
    expect(() => d.lens("code", "fix-check")).toThrow("only the fix patch");
    d.review(check.data.revision, check.data.action.request.task.split("\n"));
    d.pins("4".repeat(40));
    expect(d.step().data.action.request.task).toContain('"focus":"full"');
  });

  it("requires a fresh review and device pass after a push to an approved PR", () => {
    const d = cli();
    const first = d.step("--route", "openai", "--flow", "journey", "--hardware", "3");
    const build = d.worker("build", first.data.revision, head, "", true);
    const review = d.checked(d.worker("audit", build.data.revision));
    const device = d.review(review.data.revision, review.data.action.request.task.split("\n"));
    expect(device.data.action.role).toBe("hardware-verifier");
    expect(device.data.action.prompt.join("\n")).toContain(
      `worker-role.mjs enter ${device.data.action.id}`,
    );
    expect(d.hardware(device.data.revision, base).error).toContain("candidate head");
    expect(d.hardware(device.data.revision).data.action.type).toBe("finish");
    expect(d.step().data.action.type).toBe("finish");
    expect(d.status()).toContain("Routing: openai");
    const moved = "2".repeat(40);
    d.pins(moved);
    const check = d.checked(d.step());
    expect(check.data.action.stage).toBe("review");
    expect(check.data.action.request.task.split("\n")).toContain("round: fix-check");
    expect(check.data.action.request.task.split("\n")).toContain("previous: " + head);
    expect(check.data.action.request.task.split("\n")).toContain("head: " + moved);
    const rerun = d.review(check.data.revision, check.data.action.request.task.split("\n"));
    expect(rerun.data.action.role).toBe("hardware-verifier");
    expect(d.hardware(rerun.data.revision).data.action.type).toBe("finish");
    expect(
      d
        .route("metrics", "7")
        .data.rows.filter((row: { stage: string }) => row.stage === "hardware"),
    ).toMatchObject([{ hardware: "pass" }, { hardware: "pass" }]);
    d.pins(moved, "c".repeat(40), ["docs/lease.md"]);
    const changedBase = d.step();
    expect(changedBase.data.action.request.task).toContain('"focus":"full"');
    expect(d.checked(changedBase).data.action.request.task).toContain("scope: full");
  });
});
