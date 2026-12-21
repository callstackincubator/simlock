import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  inheritedProviderInstanceId: "claudeAgent",
  providers: [
    provider("claudeAgent", ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"]),
    provider("codex", ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]),
  ],
};

function profileCatalog(profile: string, driver: string, prefix: string) {
  if (["mixed", "balanced"].includes(profile)) return capabilities;
  if (profile === "antigravity") {
    return {
      inheritedProviderInstanceId: "antigravity",
      providers: [
        provider("antigravity", ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"]),
        provider("pi", ["callstack/apex-20261215"]),
      ],
    };
  }
  const models = ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"].map((m) => prefix + m);
  return {
    inheritedProviderInstanceId: driver,
    providers: driver === "claudeAgent" ? [capabilities.providers[0]] : [provider(driver, models)],
  };
}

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
      data: out.status === 0 ? JSON.parse(out.stdout) : null,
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
audit: stale 0  replaced 0  donewhen 2/2  probed 2/2  covered 0/0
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
  function lens(name: string, round: string) {
    mkdirSync(join(dir, "briefs"), { recursive: true });
    file("commit", candidate);
    file("base", candidateBase);
    file("diff.patch", "whole diff");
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
    expect(launched.stderr).toBe("");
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
    const receipts = ["code", "spec", "claims"].map((name) => lens(name, round));
    return submit(revision, `Workers: ${receipts.join(" ")}\n${text}`);
  }
  function checked(acceptance: ReturnType<typeof step>) {
    const discovery = step("--result", result(acceptance.data.action));
    const docs = step("--result", result(discovery.data.action, "inventory"));
    return step("--result", result(docs.data.action));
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
    checked,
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
  it("recovers an omitted Copilot parent by exact lookup without losing the review model or reviving a disabled instance", () => {
    const d = cli("copilot");
    const instance = (id: string, constraints: string[] = []) => ({
      inheritedProviderInstanceId: "opencode",
      providers: [
        { ...provider("opencode", ["github-copilot/" + id]), omittedModels: 19, constraints },
      ],
    });
    const short = instance("gpt-6.3-astra");
    const exact = instance("gpt-6.2-sol");
    const parent = (data: unknown) => d.route("parent", d.file("short", JSON.stringify(data)));
    expect(parent(short).error).toContain("search=github-copilot/gpt-6.2-sol");
    expect(parent([short, exact]).data).toMatchObject({
      provider: "opencode",
      model: "github-copilot/gpt-6.2-sol",
    });
    expect(
      d.route("target", d.file("merged", JSON.stringify([short, exact])), "--role", "advanced").data
        .model,
    ).toBe("github-copilot/gpt-6.3-astra");
    expect(parent([short, instance("gpt-6.2-sol", ["disabled"])]).code).not.toBe(0);
    expect(d.route("parent", d.caps, "--route", "openai").data.provider).toBe("codex");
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

  it("keeps a documentation repair inside the agreed scope and stops on a source edit", () => {
    const d = cli();
    const first = d.step("--route", "balanced").data;
    const paths = ["docs/internal/EVENTS.md", "src/bus/index.test.ts"];
    d.pins(head, base, paths);
    const built = d.worker("build", first.revision, head, "", true).data;
    expect(built.action.stage).toBe("verify");
    const fix = d.step("--result", d.result(built.action, "defect")).data;
    expect(fix.action.request.task).toContain("Documentation and regression tests only");
    const moved = "2".repeat(40);
    d.pins(moved, base, [...paths, "src/bus/index.ts"]);
    const stopped = d.worker("fix", fix.revision, moved, "", true).data;
    expect(stopped.action).toMatchObject({
      type: "park",
      reason: expect.stringContaining("scope"),
    });
    expect(d.step("--restart").data.action.type).toBe("park");
  });

  it("does not infer documentation scope from an unfinished build", () => {
    const d = cli();
    const first = d.step().data;
    d.pins(head, base, ["docs/internal/EVENTS.md"]);
    const remaining = "remaining:\n  B2: report the event";
    const partial = d.worker("build", first.revision, head, remaining, true);
    expect(partial.data?.action.request?.task, partial.error).toContain("mode: build");
    expect(partial.data.action.request.task).not.toContain(
      "Documentation and regression tests only",
    );
  });

  it("requires author evidence on the editorial head, then rechecks a moved candidate", () => {
    const d = cli();
    const first = d.step("--scope", "editorial").data;
    const pages = ["website/src/content/docs/docs/reference/events.mdx"];
    d.pins(head, base, pages);
    const done = d.worker("build", first.revision, head, "editorial: checked", true).data;
    expect(done.action.type).toBe("finish");
    expect(done.action.commands.join(" ")).toContain(`Editorial checked: ${head}`);
    expect(done.action.commands).toContain(
      "node .agents/scripts/pr-body-check.mjs 9 --merge-target && gh pr ready 9",
    );
    expect(d.route("metrics", "7").data.attempts).toBe(1);
    expect(d.step().data.action.type).toBe("finish");
    d.pins("4".repeat(40), base, pages);
    expect(d.step().data.action.stage).toBe("verify");
  });

  it("requires verification without author evidence or with tests and stops on agent instructions", () => {
    for (const [path, evidence, expected] of [
      ["docs/internal/EVENTS.md", "", "verify"],
      ["src/bus/index.test.ts", "editorial: checked", "verify"],
      ["docs/internal/agent-rules/delivery.md", "editorial: checked", "park"],
    ] as const) {
      const d = cli();
      const first = d.step("--scope", "editorial").data;
      d.pins(head, base, [path]);
      const built = d.worker("build", first.revision, head, evidence, true).data;
      expect(built.action.stage ?? built.action.type).toBe(expected);
      if (expected === "park") expect(d.step("--restart").data.action.type).toBe("park");
    }
  });

  const protectedPaths = ["src/bus/index.ts", "CLAUDE.md", "src/bus/CLAUDE.md"];
  it.each(protectedPaths)("expands a routine build touching %s", (path) => {
    const d = cli();
    const first = d.step().data;
    d.pins(head, base, [path]);
    const built = d.worker("build", first.revision, head, "", true).data;
    expect(built.action.stage).toBe("audit");
    expect(d.worker("audit", built.revision).data.action.stage).toBe("acceptance");
  });

  it("accepts a corrected checklist for the same bound worker after a report refusal", () => {
    const d = cli();
    const first = d.step("--route", "balanced", "--flow", "full").data;
    const built = d.worker("build", first.revision).data;
    const report = `issue: 7  branch: task/7  pr: 9  mode: audit  head: 1111111
Assessment: complete
audit: stale 0  replaced 0  donewhen 2/3  probed 3/3  covered 0/0
open:
  `;
    expect(d.submit(built.revision, report + "none").error).toContain("donewhen");
    const fixed = d.submit(built.revision, report + "Done when 3 needs clarification");
    expect(fixed.data?.action.stage, fixed.error).toBe("acceptance");
    expect(d.route("metrics", "7").data.attempts).toBe(3);
  });

  it("captures T3 replies, binds only the printed assignment and advances from the private result", () => {
    const d = cli();
    const hook = (tool: string, input: object, response: object) =>
      d.call(
        JSON.stringify({
          hook_event_name: "PostToolUse",
          tool_name: "mcp__t3-code__" + tool,
          tool_input: input,
          tool_response: response,
        }),
        "t3-capture",
      );
    const caps = hook("orchestrator_capabilities", {}, { structuredContent: capabilities });
    expect(caps.error).toBe("");
    const path = (reply: typeof caps) =>
      JSON.parse(reply.data.hookSpecificOutput.additionalContext).file;
    expect(JSON.parse(readFileSync(path(caps), "utf8"))).toEqual(capabilities);
    expect(
      path(hook("orchestrator_capabilities", {}, { content: JSON.stringify(capabilities) })),
    ).toBe(path(caps));
    const tagged = hook(
      "orchestrator_capabilities",
      { environmentId: "lab" },
      { structuredContent: { ...capabilities, parentThreadId: "owner" } },
    );
    d.file("caps", readFileSync(path(tagged), "utf8"));
    const action = d.start().data.action;
    expect(d.route("owner", "7").data).toMatchObject({
      threadId: "owner",
      environmentId: "lab",
      id: action.id,
    });
    const taskId = "task-" + action.id;
    const launch = { content: [{ type: "text", text: JSON.stringify({ taskId }) }] };
    expect(hook("delegate_task", { ...action.request, task: "wrong" }, launch).error).toContain(
      "assignment",
    );
    expect(d.route("status", action.id).data.taskId).toBeNull();
    expect(hook("delegate_task", action.request, launch).error).toBe("");
    expect(d.route("status", action.id).data.taskId).toBe(taskId);
    const raw = readFileSync(d.result(action), "utf8");
    const task = hook("task_status", { taskId }, { content: [{ type: "text", text: raw }] });
    expect(JSON.parse(readFileSync(path(task), "utf8"))).toEqual(JSON.parse(raw));
    const recovered = d.route("status", action.id).data.result;
    expect(recovered).toBe(path(task));
    const discovery = d.step("--result", recovered).data.action;
    const inventory = JSON.parse(readFileSync(d.result(discovery, "inventory"), "utf8"));
    const evidence = Array.from({ length: 13 }, (_, i) => "claim " + i);
    inventory.summary = JSON.stringify({ ...JSON.parse(inventory.summary), evidence });
    const docs = d.step("--result", d.file("inventory", JSON.stringify(inventory)));
    expect(docs.data.action.request.task).toContain("claim 12");
  });

  it("checks a draft without consuming the task and stops a third invalid report on one model", () => {
    const d = cli();
    const first = d.start().data.action;
    const draft = JSON.parse(readFileSync(d.result(first), "utf8")).summary;
    expect(d.route("check", first.id, d.file("reply", draft)).data.valid).toBe(true);
    function reject(id: string, file: string) {
      expect(d.step("--result", file).error).toContain("no JSON object");
      expect(d.step("--retire", id, "--reason", "ended").data.action.type).toBe("park");
    }
    reject(first.id, d.result(first, "pass", { summary: "invalid" }));
    const retry = d.step("--restart").data.action;
    reject(retry.id, d.result(retry, "pass", { summary: "invalid" }));
    expect(d.step("--restart").error).toContain("repeated report format failure");
  });

  it("transfers a stopped delivery with its accepted inventory and refuses a different head", () => {
    const d = cli();
    const first = d.start().data.action;
    const discovery = d.step("--result", d.result(first)).data.action;
    const docs = d.step("--result", d.result(discovery, "inventory")).data.action;
    const snapshot = () =>
      d.run("delivery-checkpoint", "export", d.file("snapshot", d.status()), head, base);
    expect(snapshot().error).toContain("pending");
    d.step("--retire", docs.id, "--reason", "confirmed cancellation");
    const checkpoint = snapshot();
    expect(checkpoint.error).toBe("");
    const next = cli();
    const status = next.file("status", d.status());
    const restore = (sha: string) =>
      next.call(
        JSON.stringify(checkpoint.data),
        "delivery-checkpoint",
        "import",
        status,
        sha,
        base,
        "--released",
      );
    expect(restore(base).error).toContain("candidate");
    expect(restore(head).error).toBe("");
    expect(next.step("--restart").data.action.stage).toBe("docs");
  });

  it("requests replacement copy only for observed drift, then verifies the repair independently", () => {
    const d = cli();
    const first = d.step("--route", "balanced", "--flow", "journey").data;
    const built = d.worker("build", first.revision, head, "", true).data;
    const writer = d.step("--result", d.result(built.action, "copy")).data;
    expect(writer.action.stage).toBe("docs");
    const fix = d.step("--result", d.result(writer.action, "edit")).data;
    expect(fix.action.request.task).toContain("Closing releases the lease.");
    d.pins(base);
    const again = d.worker("fix", fix.revision, base, "", true).data;
    expect(again.action.stage).toBe("verify");
    expect(d.step("--result", d.result(again.action)).data.action.type).toBe("finish");
  });

  it.each(["journey", "shadow"])(
    "retains full checks after %s verification escalates or runs in shadow",
    (flow) => {
      const d = cli();
      const first = d.step("--route", "balanced", "--flow", flow).data;
      const built = d.worker("build", first.revision, head, "", true).data;
      expect(built.action.stage).toBe("verify");
      const audit = d.step(
        "--result",
        d.result(built.action, flow === "shadow" ? "pass" : "escalate"),
      ).data;
      expect(audit.action.request.task.split("\n")).toContain("mode: audit");
      const acceptance = d.worker("audit", audit.revision);
      const reviewer = d.checked(acceptance).data;
      expect(reviewer.action.stage).toBe("review");
      expect(
        d.review(reviewer.revision, reviewer.action.request.task.split("\n")).data.action.type,
      ).toBe("finish");
    },
  );
  it("pins the parent and fails closed on an unavailable model or cross-provider constraint", () => {
    const d = cli();
    expect(
      d.route("target", d.caps, "--route", "mixed", "--role", "code-reviewer").data,
    ).toMatchObject({ model: "gpt-6.3-astra", options: { reasoningEffort: "high" } });
    expect(d.route("parent", d.caps, "--route", "codex", "--role", "dispatch").data).toMatchObject({
      provider: "codex",
      model: "gpt-6-luna",
    });
    expect(
      d.route("target", d.caps, "--route", "openai", "--role", "hardware-verifier").data,
    ).toMatchObject({ model: "gpt-6.2-sol", options: { reasoningEffort: "low" } });
    expect(
      d.route("target", d.caps, "--route", "copilot", "--role", "hardware-verifier").error,
    ).toContain("github-copilot/");
    const agyCaps = d.file(
      "agy-caps",
      JSON.stringify(profileCatalog("antigravity", "antigravity", "")),
    );
    expect(
      d.route("parent", agyCaps, "--route", "gemini", "--role", "dispatch").data,
    ).toMatchObject({
      provider: "pi",
      model: "callstack/apex-20261215",
      options: { thinking: "high" },
    });
    expect(
      d.route("target", agyCaps, "--route", "gemini", "--role", "spec-explorer").data,
    ).toMatchObject({
      providerInstanceId: "pi",
      model: "callstack/apex-20261215",
      options: { thinking: "high" },
    });
    expect(
      d.route("target", agyCaps, "--route", "gemini", "--role", "code-reviewer").data,
    ).toMatchObject({
      providerInstanceId: "pi",
      model: "callstack/apex-20261215",
      options: { thinking: "high" },
    });
    expect(
      d.route("target", agyCaps, "--route", "gemini", "--role", "implementer").data,
    ).toMatchObject({
      providerInstanceId: "antigravity",
      model: "gemini-4-neon",
      options: { thought_level: "medium" },
    });
    expect(
      d.route("target", d.caps, "--route", "balanced", "--role", "spec-explorer").data,
    ).toMatchObject({
      providerInstanceId: "codex",
      model: "gpt-6-luna",
      options: { reasoningEffort: "medium" },
    });
    expect(d.route("parent", d.caps).data).toEqual({
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
      options: { effort: "low" },
    });
    d.file("caps", JSON.stringify({ ...capabilities, providers: [] }));
    expect(d.route("parent", d.caps).error).toContain("claude-sonnet-5-5");
    d.file(
      "caps",
      JSON.stringify({
        ...capabilities,
        providers: capabilities.providers.map((p) => ({
          ...p,
          canRunCrossProviderChildTask: false,
        })),
      }),
    );
    expect(d.route("target", d.caps, "--route", "balanced", "--role", "verify").data).toMatchObject(
      { providerInstanceId: "claudeAgent", model: "claude-sonnet-5-5" },
    );
    const refused = d.route("target", d.caps, "--route", "openai", "--role", "verify").error;
    expect(refused).toContain("gpt-6.2-sol");
    expect(refused).toContain('"approve": ["claudeAgent"]');
  });

  it("follows a machine's local file: its profile, provider order, exclusions and approved providers", () => {
    const d = cli();
    const both = {
      inheritedProviderInstanceId: "claudeAgent",
      providers: [...capabilities.providers, provider("pi", ["callstack/apex-20261215"])],
    };
    const caps = d.file("both-caps", JSON.stringify(both));
    // why: no SIMLOCK_MODEL_PROFILE, so the local file's profile is the default.
    const { SIMLOCK_MODEL_PROFILE: _, ...env } = process.env;
    const target = (settings: object, ...args: string[]) => {
      const out = spawnSync(
        process.execPath,
        [".agents/scripts/model-router.mjs", "target", caps, ...args],
        {
          encoding: "utf8",
          env: { ...env, SIMLOCK_MODEL_LOCAL: d.file("local.json", JSON.stringify(settings)) },
        },
      );
      return { error: out.stderr, data: out.status === 0 ? JSON.parse(out.stdout) : null };
    };
    expect(target({}, "--route", "balanced", "--role", "implementer").data).toMatchObject({
      model: "claude-sonnet-5-5",
    });
    expect(target({ profile: "openai" }, "--role", "implementer").data).toMatchObject({
      model: "gpt-6.2-sol",
    });
    const preferred = { prefer: ["codex"] };
    expect(target(preferred, "--route", "balanced", "--role", "implementer").data).toMatchObject({
      model: "gpt-6.2-sol",
    });
    expect(target(preferred, "--route", "balanced", "--role", "verify").data).toMatchObject({
      model: "claude-sonnet-5-5",
    });
    expect(
      target({ exclude: ["opus"] }, "--route", "balanced", "--role", "code-reviewer").data,
    ).toMatchObject({ model: "gpt-6.3-astra" });
    expect(target({}, "--route", "claude", "--role", "code-reviewer").data).toMatchObject({
      model: "claude-opus-5-5",
    });
    const routes = { oss: { profile: "claude", instance: "oss-account" } };
    expect(target({ routes }, "--route", "oss").error).toContain("oss-account");
    d.file(
      "both-caps",
      JSON.stringify({
        ...both,
        providers: [...both.providers, { ...both.providers[0], providerInstanceId: "oss-account" }],
      }),
    );
    expect(target({ routes }, "--route", "oss").data.providerInstanceId).toBe("oss-account");
    const noClaude = { exclude: ["claudeAgent"] };
    expect(target(noClaude, "--route", "claude", "--role", "code-reviewer").error).toContain(
      '"approve": ["codex"]',
    );
    expect(
      target({ ...noClaude, approve: ["pi"] }, "--route", "claude", "--role", "code-reviewer").data,
    ).toMatchObject({ providerInstanceId: "pi", options: { thinking: "high" } });
    expect(target({ provider: "pi" }, "--role", "implementer").error).toContain(
      "unknown key provider",
    );
  });

  it("resumes one launch, requires independent journeys and documentation, then restores blind review", () => {
    const d = cli();
    const audit = d.start();
    expect(audit.error).toBe("");
    const acceptance = audit.data.action;
    expect(acceptance.request.target.model).toBe("gpt-6.2-sol");
    expect(acceptance.request.task).toContain("recovery");
    expect(d.step().data.action).toMatchObject({ type: "resume", id: acceptance.id });
    const result = d.result(acceptance);
    const discovery = d.step("--result", result).data.action;
    expect(discovery.request.target.model).toBe("gpt-6-luna");
    expect(d.step("--result", result).code).not.toBe(0);
    const docs = d.step("--result", d.result(discovery, "inventory")).data.action;
    expect(docs.stage).toBe("docs");
    expect(docs.request.task).toContain("cli.mdx");
    const review = d.step("--result", d.result(docs));
    expect(review.data.action).toMatchObject({ type: "delegate", stage: "review" });
    expect(review.data.action.request.task.split("\n")).toContain("round: 1");
    expect(d.route("metrics", "7").data).toMatchObject({ attempts: 6, tokens: null });
    d.pins("2".repeat(40));
    expect(d.submit(review.data.revision, `PR: #9  Round: 1  Commit: ${head}`).error).toContain(
      "candidate head",
    );
    expect(d.step().data.action.type).toBe("resume");
    expect(
      d.step("--retire", review.data.action.id, "--reason", "stale result reconciled").data.action
        .type,
    ).toBe("park");
    expect(d.step("--restart").data.action.stage).toBe("acceptance");
  });

  it("tells each specialist the exact verdicts its stage accepts", () => {
    const d = cli();
    const acceptance = d.start().data.action;
    const contract = (task: string) => task.match(/"verdict":"[^"]*"/)?.[0];
    expect(contract(acceptance.request.task)).toBe('"verdict":"pass | defect | blocked"');
    const discovery = d.step("--result", d.result(acceptance)).data.action;
    expect(contract(discovery.request.task)).toBe('"verdict":"inventory | blocked"');
  });

  it("switches only to the named fallback account after a failed attempt", () => {
    const config = cli().file(
      "routes.json",
      JSON.stringify({
        routes: {
          gpt: { profile: "openai", instance: "codex", fallback: "oss" },
          oss: { profile: "claude", instance: "oss-account" },
        },
      }),
    );
    const d = cli("gpt", { SIMLOCK_MODEL_LOCAL: config });
    d.file(
      "caps",
      JSON.stringify({
        ...capabilities,
        providers: [
          ...capabilities.providers,
          { ...capabilities.providers[0], providerInstanceId: "oss-account" },
        ],
      }),
    );
    const action = d.start("gpt").data.action;
    const fallback = d.route("fallback", "gpt").data.profile;
    expect(d.route("fallback", fallback).error).toContain("no approved fallback");
    expect(
      d.step("--route", fallback, "--retire", action.id, "--reason", "ended on quota").data.action
        .type,
    ).toBe("park");
    expect(d.step("--restart").data.action.request.target.providerInstanceId).toBe("oss-account");
  });

  it("moves a running delivery to another provider when a later step names one", () => {
    const d = cli();
    const acceptance = d.start("openai").data.action;
    expect(acceptance.request.target.providerInstanceId).toBe("codex");
    const discovery = d.step("--route", "claude", "--result", d.result(acceptance));
    expect(discovery.error).toBe("");
    expect(discovery.data.action.request.target.providerInstanceId).toBe("claudeAgent");
    const docs = d.step("--result", d.result(discovery.data.action, "inventory")).data.action;
    expect(docs.request.target.providerInstanceId).toBe("claudeAgent");
    expect(d.status()).toContain("Routing: claude");
  });

  it("resolves an attempt reserved before the profile left the fingerprint, also after a move", () => {
    const d = cli();
    // why: recreate the previous fingerprint, which hashed the profile, in a copy of the kit.
    const old = mkdtempSync(join(tmpdir(), "kit-"));
    cpSync(".agents", join(old, ".agents"), { recursive: true });
    const quality = join(old, ".agents/scripts/delivery-quality.mjs");
    const source = readFileSync(quality, "utf8");
    const legacy = source.replace(
      /\n *\/\/ why: a pending result stays valid[^\n]*\n *delete copy\.quality\.profile;/,
      "",
    );
    expect(legacy).not.toBe(source);
    writeFileSync(quality, legacy);
    d.useScripts(join(old, ".agents/scripts"));
    const acceptance = d.start("openai").data.action;
    d.useScripts();
    const discovery = d.step("--route", "claude", "--result", d.result(acceptance));
    expect(discovery.error).toBe("");
    expect(discovery.data.action.request.target.providerInstanceId).toBe("claudeAgent");
  });

  it("retires the pending attempt after the delivery State changed, and the next provider restarts its stage", () => {
    const d = cli();
    const { action } = d.start("openai").data;
    const issued = d.status();
    const rewritten = issued.replace('"assessment":"complete"', '"assessment":"edited"');
    expect(rewritten).not.toBe(issued);
    d.file("status", rewritten);
    const late = d.step("--result", d.result(action));
    expect(late.error).toContain(`--retire ${action.id}`);
    expect(d.status()).toBe(rewritten);
    const retire = [
      "--route",
      "claude",
      "--retire",
      action.id,
      "--reason",
      "provider out of quota",
    ];
    d.file("status", rewritten.replace('"stage":"acceptance"', '"stage":"docs"'));
    expect(d.step(...retire).error).toContain("does not match the pending delivery");
    d.file("status", rewritten);
    const retired = d.step(...retire);
    expect(retired.error).toBe("");
    expect(retired.data.action.type).toBe("park");
    const again = d.step("--restart").data.action;
    expect(again).toMatchObject({ type: "delegate", stage: "acceptance" });
    expect(again.id).not.toBe(action.id);
    expect(again.request.target.providerInstanceId).toBe("claudeAgent");
  });

  it("keeps the same task through pending work and a mismatched reply until it completes", () => {
    const d = cli();
    const { action } = d.start("claude").data;
    const before = d.status();
    for (const [override, reason] of [
      [{ hasPendingChildRuns: true }, "still pending"],
      [{ pendingApproval: { requestId: "q" } }, "still pending"],
      [{ taskId: "old" }, "matching taskId"],
    ] as const) {
      expect(d.step("--result", d.result(action, "pass", override)).error).toContain(reason);
      expect(d.status()).toBe(before);
    }
    const completed = d.step("--result", d.result(action));
    expect(completed.error).toBe("");
    expect(completed.data.action.stage).toBe("discovery");
  });

  it.each([
    [{ executedModel: "other" }, "unverified model"],
    [{ executedModel: null }, "unverified model"],
    [{ executedModel: "claude-sonnet-5-5-high" }, "unverified model"],
    [{ summary: "{}" }, "wrong attempt"],
    [{ summary: "Checked at the pinned head, everything passes." }, "no JSON object"],
  ] as const)("refuses %j without changing the pending delivery", (override, reason) => {
    const d = cli();
    const { action } = d.start("claude").data;
    const before = d.status();
    expect(d.step("--result", d.result(action, "pass", override)).error).toContain(reason);
    expect(d.status()).toBe(before);
  });

  it.each([
    { executedModel: "gemini-4-neon-low" },
    { executedModel: "gemini-4-carbon-high" },
    { executedModel: null },
    { executedModel: "gemini-4-neon-high", providerInstanceId: "other" },
  ] as const)(
    "refuses Antigravity execution mismatch %j without advancing the delivery",
    (override) => {
      const d = cli();
      d.file("caps", JSON.stringify(profileCatalog("antigravity", "antigravity", "")));
      const { action } = d.start("antigravity").data;
      const before = d.status();
      expect(d.step("--result", d.result(action, "pass", override)).error).toContain(
        "unverified model",
      );
      expect(d.status()).toBe(before);
    },
  );

  it("accepts Antigravity executedModel as both <model>-<thought_level> and exact <model>, and matches usage receipts", () => {
    const d = cli();
    d.file("caps", JSON.stringify(profileCatalog("antigravity", "antigravity", "")));
    const acceptance = d.start("antigravity").data.action;
    const discovery = d.step(
      "--result",
      d.result(acceptance, "pass", { executedModel: "gemini-4-neon-high" }),
    );
    expect(discovery.error).toBe("");
    expect(discovery.data.action.stage).toBe("discovery");
    expect(discovery.data.action.request.target).toMatchObject({
      providerInstanceId: "pi",
      model: "callstack/apex-20261215",
      options: { thinking: "high" },
    });
    const receipt = (model: string) =>
      d.route(
        "usage",
        acceptance.id,
        d.file(
          `receipt-${model}`,
          JSON.stringify({
            attemptId: acceptance.id,
            taskId: `task-${acceptance.id}`,
            providerInstanceId: "antigravity",
            model,
            source: "provider",
            costUsd: 0.1,
          }),
        ),
      );
    expect(receipt("gemini-4-neon-low").error).toContain("usage does not match");
    expect(receipt("gemini-4-carbon").error).toContain("usage does not match");
    expect(receipt("gemini-4-neon").error).toBe("");
    expect(receipt("gemini-4-neon-high").error).toBe("");
    const docs = d.step(
      "--result",
      d.result(discovery.data.action, "inventory", { executedModel: "callstack/apex-20261215" }),
    );
    expect(docs.error).toBe("");
    expect(docs.data.action.stage).toBe("docs");
    const review = d.step(
      "--result",
      d.result(docs.data.action, "pass", { executedModel: "gemini-4-neon" }),
    );
    expect(review.error).toBe("");
    expect(review.data.action.stage).toBe("review");
  });

  it("refuses an old revision and a moved candidate", () => {
    const d = cli();
    const { action } = d.start("claude").data;
    const before = d.status();
    expect(d.step("--expect", "wrong").error).toContain("stale revision");
    d.pins("2".repeat(40));
    expect(d.step("--result", d.result(action)).error).toContain("stale candidate");
    expect(d.status()).toBe(before);
  });

  it("retains a completed receipt when the next model is unavailable and replays only the original result", () => {
    const d = cli();
    const { action } = d.start().data;
    const result = d.result(action);
    d.file("caps", JSON.stringify({ ...capabilities, providers: [] }));
    expect(d.step("--result", result).error).toContain("gpt-6-luna");
    expect(d.route("status", action.id).data.outcome).toBe("pass");
    d.file("caps", JSON.stringify(capabilities));
    const other = d.file(
      "modified",
      JSON.stringify({ ...JSON.parse(readFileSync(result, "utf8")), summary: "{}" }),
    );
    expect(d.step("--result", other).error).toContain("terminal attempt");
    expect(d.step("--result", result).data.action.stage).toBe("discovery");
  });

  it("uses the owner plan in a milestone and keeps a consequential choice with the parent", () => {
    const d = cli();
    const owner = d.step("--route", "balanced", "--feature", "55", "--stacked").data.action;
    expect(owner.request.target.model).toBe("claude-opus-5-5");
    const planned = JSON.parse(readFileSync(d.result(owner, "plan"), "utf8"));
    planned.summary = JSON.stringify({
      ...JSON.parse(planned.summary),
      pr: null,
      detail: "check the lease across two commands",
    });
    const build = d.step("--result", d.file("plan", JSON.stringify(planned)));
    expect(build.error).toBe("");
    expect(build.data.action.request.task).toContain("across two commands");
    const decision = d.worker(
      "build",
      build.data.revision,
      head,
      "open:\n  spec needs: which status",
    );
    expect(decision.data.action.stage).toBe("decision");
    const advice = d.step("--result", d.result(decision.data.action, "recommend"));
    expect(advice.data.action.type).toBe("decide");
    expect(advice.data.action.recommendation).toContain("lease remains");
    const next = d.step("--decision", "status 2");
    expect(next.data.action.request.task.split("\n")).toContain("decision: status 2");
    const rebuilt = d.worker("build", next.data.revision);
    const review = d.checked(d.worker("audit", rebuilt.data.revision));
    const finished = d.review(review.data.revision, review.data.action.request.task.split("\n"));
    expect(finished.data.action.type).toBe("finish");
    expect(d.status()).not.toContain("spec needs");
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
  });

  it("recovers a merge refusal on retarget by checking the entire newly exposed diff with independent workers", () => {
    const d = cli();
    const review = d.checked(d.start());
    const approved = d.review(review.data.revision, review.data.action.request.task.split("\n"));
    d.pins(head, "c".repeat(40));
    const gate = d.file("gate", "not merged: PR #9 body fails pr-body-check.mjs (above)");
    const next = d.step("--report", gate, "--expect", approved.data.revision);
    expect(next.data?.action.stage, next.error).toBe("acceptance");
    const again = d.checked(next).data;
    const prompt = again.action.request.task.split("\n");
    expect(prompt).not.toContain("previous: " + head);
    expect(d.review(again.revision, prompt).data.action.type).toBe("finish");
  });

  it("retains a requested fix across resume and restart until the fixer reports", () => {
    const d = cli();
    const review = d.checked(d.start());
    const approved = d.review(review.data.revision, review.data.action.request.task.split("\n"));
    expect(approved.data.action.type).toBe("finish");
    const fix = d.step("--fix", "test the restart", "--fix", "correct help");
    expect(fix.data.action.stage).toBe("fix");
    expect(fix.data.action.request.task).toContain("test the restart");
    expect(d.step().data.action).toMatchObject({ type: "resume", id: fix.data.action.id });
    expect(d.step("--restart").error).toContain("pending attempt");
    const changed = "2".repeat(40);
    d.pins(changed);
    const after = d.worker("fix", fix.data.revision, changed);
    expect(after.data.action.stage).toBe("acceptance");
    expect(d.checked(after).data.action.stage).toBe("review");
  });

  it("parks missing proof and never accepts a summary as a bound review", () => {
    const d = cli();
    const action = d.start().data.action;
    const block = d.step("--result", d.result(action, "blocked"));
    expect(block.data.action.type).toBe("park");
    const retry = d.step("--restart").data.action;
    expect(retry.id).not.toBe(action.id);
    const discovery = d.step("--result", d.result(retry)).data.action;
    const docs = d.step("--result", d.result(discovery, "inventory")).data.action;
    const review = d.step("--result", d.result(docs));
    const fake = d.file("review", `PR: #9  Round: 1  Commit: ${head}\nAssessment: complete`);
    expect(d.step("--expect", review.data.revision, "--report", fake).error).toContain("pending");
    expect(
      d.submit(
        review.data.revision,
        `PR: #9  Round: 1  Commit: ${head}\nAssessment: complete\nWorkers: code=${action.id}`,
      ).error,
    ).toContain("independent lens receipt");
    expect(d.step().data.action.id).toBe(review.data.action.id);
  });

  it("rejects a wrong worker head or a missing audit before preparing a delegate", () => {
    const d = cli();
    const first = d.step("--route", "balanced", "--flow", "full");
    expect(d.worker("build", first.data.revision, "3".repeat(40)).error).toContain("head");
    expect(d.step().data.action.type).toBe("resume");
    d.step("--retire", first.data.action.id, "--reason", "rejected build reconciled");
    const build = d.worker("build", d.step("--restart").data.revision);
    const bad = d.file(
      "bad",
      "issue: 7  branch: task/7  pr: 9  mode: audit  head: 1111111\nAssessment: complete",
    );
    expect(d.submit(build.data.revision, readFileSync(bad, "utf8")).error).toContain("audit");
  });

  it.each([
    [
      "openai",
      "codex",
      "",
      "reasoningEffort",
      "reasoningEffort",
      ["codex"],
      "gpt-6.2-sol",
      "gpt-6.3-astra",
    ],
    [
      "copilot",
      "opencode",
      "github-copilot/",
      "variant",
      "variant",
      ["opencode"],
      "github-copilot/gpt-6.2-sol",
      "github-copilot/gpt-6.3-astra",
    ],
    [
      "claude",
      "claudeAgent",
      "",
      "effort",
      "effort",
      ["claudeAgent"],
      "claude-sonnet-5-5",
      "claude-opus-5-5",
    ],
    [
      "antigravity",
      "antigravity",
      "",
      "thought_level",
      "thinking",
      ["antigravity", "pi"],
      "gemini-4-neon",
      "callstack/apex-20261215",
    ],
    [
      "mixed",
      "claudeAgent",
      "",
      "effort",
      "reasoningEffort",
      ["claudeAgent", "codex"],
      "claude-sonnet-5-5",
      "gpt-6.3-astra",
    ],
    [
      "balanced",
      "claudeAgent",
      "",
      "effort",
      "effort",
      ["claudeAgent", "codex"],
      "claude-sonnet-5-5",
      "claude-opus-5-5",
    ],
  ])(
    "delivers a full %s milestone with only its providers, then measures it without transcripts or replay contamination",
    (
      profile,
      driver,
      prefix,
      effortKey,
      advancedEffortKey,
      expectedProviders,
      parentModel,
      advanced,
    ) => {
      const d = cli();
      d.file("caps", JSON.stringify(profileCatalog(profile, driver, prefix)));
      expect(d.route("parent", d.caps, "--route", profile).data).toMatchObject({
        provider: driver,
        model: parentModel,
        options: { [effortKey]: "low" },
      });
      const owner = d.step("--route", profile, "--feature", "55", "--stacked").data.action;
      expect(owner.request.target.model).toBe(advanced);
      const planned = d.step("--result", d.result(owner, "plan"));
      if (profile === "copilot") {
        const hook = (event: object) => d.call(JSON.stringify(event), "opencode-hook");
        const text = planned.data.action.request.task;
        const worker = hook({ prompt: text }).data;
        expect(worker).toMatchObject({ id: planned.data.action.id, role: "implementer" });
        const sessionID = `session-${worker.id}`;
        const command = "echo example";
        const shell = () => hook({ sessionID, worker, tool: "shell", input: { command } });
        expect(shell().data.command).toContain("SIMLOCK_GH_AGENT=implementer");
        for (let i = 0; i < 2; i++) expect(hook({ sessionID, command, hash: "same" }).code).toBe(0);
        expect(shell().error).toContain("Stall");
        const messages = [
          { type: "user", text },
          {
            type: "assistant",
            id: "a",
            tokens: { input: 50, output: 10, reasoning: 5, cache: { read: 10, write: 0 } },
            cost: 0,
            content: [
              {
                type: "tool",
                name: "read",
                state: { input: { path: ".agents/skills/implement/SKILL.md" } },
              },
            ],
          },
        ];
        expect(hook({ worker, messages }).code).toBe(0);
        expect(d.route("metrics", "7").data.rows[1]).toMatchObject({
          tokens: 126,
          cost: null,
          estimatedUsd: null,
          activity: { opened: [".agents/skills/implement/SKILL.md"] },
        });
      }
      const build = d.worker("build", planned.data.revision);
      if (profile === "copilot") {
        const {
          id,
          request: { target },
        } = planned.data.action;
        const invoice = {
          attemptId: id,
          taskId: `task-${id}`,
          providerInstanceId: driver,
          model: target.model,
          costUsd: 0.4,
          source: "invoice",
        };
        const attach = (data: object) => d.route("usage", id, d.file("bill", JSON.stringify(data)));
        expect(attach({ ...invoice, tokens: { input: 1234 } }).code).not.toBe(0);
        expect(attach(invoice).code).toBe(0);
        expect(d.route("metrics", "7").data.rows[1]).toMatchObject({ cost: 0.4, tokens: 126 });
      }
      const audit = d.worker("audit", build.data.revision);
      const discovery = d.step("--result", d.result(audit.data.action)).data.action;
      const docs = d.step("--result", d.result(discovery, "inventory")).data.action;
      const review = d.step("--result", d.result(docs));
      const finished = d.review(review.data.revision, review.data.action.request.task.split("\n"));
      expect(finished.error).toBe("");
      expect(finished.data.action.type).toBe("finish");
      const top = d.step("--integrate").data.action;
      expect(top.stage).toBe("integration");
      expect(top.request.target.model).toBe(advanced);
      expect(d.step("--result", d.result(top)).data.action.type).toBe("finish");
      const metrics = d.route("metrics", "7").data;
      expect(
        new Set(
          metrics.rows.map(
            (r: { target: { providerInstanceId: string } }) => r.target.providerInstanceId,
          ),
        ),
      ).toEqual(new Set(expectedProviders));
      expect(metrics.rows).toContainEqual(
        expect.objectContaining({
          stage: "code",
          target: expect.objectContaining({
            model: advanced,
            options: { [advancedEffortKey]: "high" },
          }),
        }),
      );
      expect(metrics.unconfirmedModels).toBe(driver === "opencode" ? metrics.attempts : 0);
      const reviewUsage = d.run(
        "review-metrics",
        "--pr",
        "9",
        "--issue",
        "7",
        "--routed",
        "--json",
      ).data;
      expect(reviewUsage.totals).toMatchObject({
        runs: metrics.attempts,
        costUsd: null,
        tokens: { input: null },
      });
      expect(reviewUsage.runs).toContainEqual(
        expect.objectContaining({
          stage: "review",
          role: "code",
          pr: "9",
          round: "1",
          lens: "both",
          head,
          base,
          models: [expect.stringContaining(advanced)],
        }),
      );
      expect(
        d.run("review-metrics", "--pr", "9", "--routed", "--replay", "--json").data.totals.runs,
      ).toBe(0);
      const report = d.run(
        "delivery-metrics",
        "--input",
        d.file(
          "github",
          JSON.stringify({
            prs: [
              {
                number: 9,
                headRefName: "task/7",
                closes: [7],
                mergedAt: new Date().toISOString(),
                additions: 2,
                deletions: 1,
              },
            ],
          }),
        ),
        "--prs",
        "9",
        "--json",
      );
      expect(report.error).toBe("");
      expect(report.data.prs).toMatchObject([
        {
          runsTotal: metrics.attempts,
          reviewPasses: 1,
          usdTotal: null,
          tokens: { input: null },
          coverage: { billed: profile === "copilot" ? 1 : 0 },
        },
      ]);
      const body = `### Status\n${d.status()}\n\n## Assumptions\nnone\n\n## Review\nSpec review: 0 blocking, 0 fixed, 0 notes. Code review: 0 blocking, 0 fixed, 0 notes. Claims review: 0 blocking, 0 fixed, 0 notes.\nRounds: 1. Tokens: n/a.\nAssessment: complete\n\n*Written by an agent.*`;
      const gate = (at: string) =>
        spawnSync(process.execPath, [
          ".agents/scripts/pr-body-check.mjs",
          "--body-file",
          d.file("body", body),
          "--kind",
          "full",
          "--branch",
          "task/7",
          "--merge-target",
          "--head",
          head,
          "--base",
          at,
        ]);
      expect(gate(base).status).toBe(0);
      expect(gate("c".repeat(40)).status).toBe(1);
    },
  );

  it("counts only bound receipts, and stops new work across resume even when some token data is missing", () => {
    const d = cli("openai", { SIMLOCK_BUDGET_ATTEMPTS: "2" });
    const build = d.step("--route", "openai", "--flow", "journey").data;
    const verify = d.worker("build", build.revision, head, "", true).data;
    const receipt = {
      attemptId: build.action.id,
      taskId: `task-${build.action.id}`,
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
      source: "provider",
      tokens: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, reasoning: 10 },
      costUsd: 0.15,
      estimatedUsd: 0.3,
      units: { credits: 1 },
    };
    const attach = (taskId: string) =>
      d.route("usage", build.action.id, d.file("receipt", JSON.stringify({ ...receipt, taskId })));
    expect(attach(receipt.taskId).code).toBe(0);
    expect(attach("wrong").code).not.toBe(0);
    expect(attach(receipt.taskId).code).toBe(0);
    expect(d.step().data.action.id).toBe(verify.action.id);
    const blocked = d.step("--result", d.result(verify.action, "defect"));
    expect(blocked.error).toContain("budget");
    expect(d.route("metrics", "7").data).toMatchObject({
      attempts: 2,
      cost: null,
      tokens: null,
      coverage: { billed: 1, tokens: 1 },
      rows: [{ cost: 0.15, estimatedUsd: 0.3, tokens: 205 }, { tokens: null }],
    });
  });

  it("keeps rejected attempts, counts a transcript once and resumes only after retirement", () => {
    const d = cli();
    const action = d.start("claude").data.action;
    expect(d.step("--result", d.result(action, "pass", { status: "failed" })).error).toContain(
      "did not complete",
    );
    expect(d.route("bind", action.id, "replacement").code).not.toBe(0);
    const log = d.file(
      "usage.jsonl",
      JSON.stringify({ type: "user", message: { content: action.request.task } }) +
        "\n" +
        JSON.stringify({
          type: "assistant",
          message: { id: "a", usage: { input_tokens: 23, output_tokens: 2 } },
        }) +
        "\n",
    );
    expect(d.route("usage", action.id, log).error).toBe("");
    const partial = d.file(
      "partial.jsonl",
      readFileSync(log, "utf8") +
        JSON.stringify({ type: "assistant", message: { id: "b", usage: {} } }),
    );
    expect(d.route("usage", action.id, partial).error).toContain("incomplete transcript usage");
    expect(d.route("usage", action.id, log).error).toBe("");
    expect(d.route("metrics", "7").data).toMatchObject({
      attempts: 3,
      tokens: null,
      rows: expect.arrayContaining([expect.objectContaining({ outcome: "rejected", tokens: 33 })]),
    });
    expect(d.step("--retire", "old", "--reason", "cancelled earlier").error).toContain(
      "pending attempt",
    );
    expect(
      d.step("--retire", action.id, "--reason", "failed with no child left").data.action.type,
    ).toBe("park");
    expect(d.step("--restart").data.action.id).not.toBe(action.id);
    expect(d.route("metrics", "7").data).toMatchObject({ attempts: 4, tokens: null });
  });

  it.each([
    ["in a code fence", (json: string) => "```json\n" + json + "\n```"],
    [
      "in a code fence after a line of prose",
      (json: string) => "Checked `{id}` at the head.\n\n```json\n" + json + "\n```",
    ],
    ["after prose on the same line", (json: string) => "Verdict: " + json],
  ])("accepts a docs reply whose JSON is %s", (_, wrap) => {
    const d = cli();
    const acceptance = d.start().data.action;
    const discovery = d.step("--result", d.result(acceptance)).data.action;
    const docs = d.step("--result", d.result(discovery, "inventory")).data.action;
    const raw = JSON.parse(readFileSync(d.result(docs, "edit"), "utf8"));
    raw.summary = wrap(raw.summary);
    const fix = d.step("--result", d.file("wrapped", JSON.stringify(raw)));
    expect(fix.error).toBe("");
    expect(fix.data.action.request.task).toContain("Closing releases the lease.");
  });

  it("rejects a docs edit without replacement copy", () => {
    const d = cli();
    const acceptance = d.start().data.action;
    const discovery = d.step("--result", d.result(acceptance)).data.action;
    const docs = d.step("--result", d.result(discovery, "inventory")).data.action;
    const raw = JSON.parse(readFileSync(d.result(docs, "edit"), "utf8"));
    raw.summary = JSON.stringify({ ...JSON.parse(raw.summary), edits: [] });
    const result = d.step("--result", d.file("vague", JSON.stringify(raw)));
    expect(result.error).toContain("replacement copy");
  });

  it("routes an incorrect example through the guarded fixer and checks the new head again", () => {
    const d = cli();
    const acceptance = d.start().data.action;
    const discovery = d.step("--result", d.result(acceptance)).data.action;
    const docs = d.step("--result", d.result(discovery, "inventory")).data.action;
    const fix = d.step("--result", d.result(docs, "edit"));
    expect(fix.data.action.stage).toBe("fix");
    expect(fix.data.action.request.task).toContain("cli.mdx");
    expect(fix.data.action.request.task).toContain("Closing releases the lease.");
    d.pins("2".repeat(40));
    expect(d.worker("fix", fix.data.revision, "2".repeat(40)).data.action.stage).toBe("acceptance");
  });

  it("selects the local Antigravity profile when run outside T3 without --route", () => {
    const cleanEnv = { ...process.env };
    for (const key of [
      "SIMLOCK_MODEL_PROFILE",
      "CLAUDECODE",
      "CODEX_THREAD_ID",
      "OPENCODE_SESSION_ID",
      "ANTIGRAVITY_AGENT",
      "ANTIGRAVITY_CONVERSATION_ID",
    ])
      delete cleanEnv[key];
    const runLocal = (extra: Record<string, string>) => {
      const out = spawnSync(process.execPath, [".agents/scripts/assignment.mjs", "implementer"], {
        input: "issue: 1\nmode: build\n",
        encoding: "utf8",
        env: { ...cleanEnv, ...extra },
      });
      expect(out.stderr).toBe("");
      return JSON.parse(out.stdout);
    };
    expect(runLocal({ ANTIGRAVITY_AGENT: "1" })).toMatchObject({
      profile: "antigravity",
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "medium",
    });
    expect(runLocal({ ANTIGRAVITY_CONVERSATION_ID: "conv-1" })).toMatchObject({
      profile: "antigravity",
      driverKind: "antigravity",
      model: "gemini-4-neon",
      effort: "medium",
    });
    expect(runLocal({})).toMatchObject({ profile: "balanced", driverKind: "claudeAgent" });
  });
});
