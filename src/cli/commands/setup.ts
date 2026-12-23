import {
  AGENT_TOOL_IDS,
  agentToolName,
  SetupMcpFailedError,
  setupAgentTools,
  type AgentTool,
  type SetupReport,
} from "../../instructions/index.js";
import { ServiceFailedError } from "../../ports/service/index.js";
import { commandArgs, UsageError } from "../args.js";
import { atBootAccount, userForHint } from "../daemon-service.js";
import { escapeControl } from "../escape.js";
import { InterruptedError } from "../interrupted.js";
import {
  checkMachine,
  installCommand,
  lacksVersion,
  machineOf,
  platformsOf,
  type Machine,
  type MachineCheck,
} from "../setup-machine.js";
import {
  busyMessage,
  changeStart,
  lookAtWorker,
  prepareStart,
  readPlan,
  refreshWorker,
  RESTARTED,
  START_AT_BOOT,
  workerAccess,
  type Start,
  type StepResult,
  type WorkerPlan,
} from "../setup-worker.js";
import type { CommandContext } from "../tree.js";
import { writeDoctorFindings } from "./doctor.js";
import { errorMessage } from "../../shared/error-message/index.js";

const AGENT_FLAGS = "[--user | --project] [--tool <claude-code|codex>] [--mcp | --no-mcp] [--json]";
const USAGE = `Usage: simlock setup
       simlock setup --as worker [--start-at-login | --start-at-boot] ${AGENT_FLAGS}
       simlock setup ${AGENT_FLAGS}
`;
const TOOLS: readonly string[] = AGENT_TOOL_IDS;
const TOOL_ID_WIDTH = 11;
const SKILL_STATUS_WIDTH = 9;

type MachineSetupReport = SetupReport & { readonly machine: Machine };

function renderReport(report: SetupReport | MachineSetupReport): string {
  const lines: string[] = [];
  for (const { tool, skill, mcp } of report.tools) {
    const label = tool.padEnd(TOOL_ID_WIDTH);
    const skipped =
      skill.status === "skipped"
        ? `  (${agentToolName(tool)} not found here; pass --tool ${tool} to install anyway)`
        : "";
    lines.push(
      `${label}  skill  ${skill.status.padEnd(SKILL_STATUS_WIDTH)}  ${skill.path}${skipped}`,
    );
    if (mcp !== undefined) {
      const reason = mcp.reason === undefined ? "" : `  (${escapeControl(mcp.reason)})`;
      lines.push(`${label}  mcp    ${mcp.status}${reason}`);
    }
  }
  if ("machine" in report)
    lines.push(`${"machine".padEnd(TOOL_ID_WIDTH)}  ${escapeControl(report.machine.summary)}`);
  return `${lines.join("\n")}\n`;
}

async function reportedMachine(context: CommandContext): Promise<Machine> {
  const { environment } = context;
  // why: the summary is about the platforms a machine serves, which a gateway has none of, and setup must not launch one or connect to it.
  if (context.daemonFlag === "gateway" || environment.daemonHome.role === "gateway") {
    return { summary: "not checked: setup does not check a gateway", findings: [] };
  }
  try {
    const { report } = await checkMachine(context, { listVersions: false });
    writeDoctorFindings(environment, report);
    return machineOf(context, report);
  } catch (error: unknown) {
    const message = errorMessage(error);
    return { summary: `not checked: ${message}`, findings: [] };
  }
}

interface SetupFlags {
  readonly help: boolean;
  readonly json: boolean;
  readonly scope: "user" | "project" | undefined;
  readonly mcp: boolean | undefined;
  readonly tool: AgentTool | undefined;
  readonly as: "worker" | undefined;
  readonly start: "login" | "boot" | undefined;
}

function exclusive(first: unknown, second: unknown, message: string): void {
  if (first === true && second === true) throw new UsageError(message);
}

function parseTool(tools: readonly string[]): AgentTool | undefined {
  if (tools.length > 1) throw new UsageError("--tool can be given once");
  const tool = tools[0];
  if (tool !== undefined && !TOOLS.includes(tool)) {
    throw new UsageError(`--tool takes ${TOOLS.join(" or ")}`);
  }
  return tool as AgentTool | undefined;
}

function parseStart(values: Readonly<Record<string, unknown>>): SetupFlags["start"] {
  exclusive(
    values["start-at-login"],
    values["start-at-boot"],
    "--start-at-login and --start-at-boot cannot be used together",
  );
  const start = values["start-at-boot"] ? "boot" : values["start-at-login"] ? "login" : undefined;
  if (start !== undefined && values.as === undefined) {
    throw new UsageError(`--start-at-${start} needs --as worker`);
  }
  return start;
}

function parseAs(uses: readonly string[]): SetupFlags["as"] {
  if (uses.length > 1) throw new UsageError("--as can be given once");
  if (uses[0] !== undefined && uses[0] !== "worker") throw new UsageError("--as takes worker");
  return uses[0];
}

function parseSetupFlags(argv: readonly string[]): SetupFlags {
  const values = commandArgs(argv, {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    user: { type: "boolean" },
    project: { type: "boolean" },
    tool: { type: "string", multiple: true },
    mcp: { type: "boolean" },
    "no-mcp": { type: "boolean" },
    as: { type: "string", multiple: true },
    "start-at-login": { type: "boolean" },
    "start-at-boot": { type: "boolean" },
  });
  if (values.positionals.length > 0) throw new UsageError("setup accepts no arguments");
  exclusive(values.user, values.project, "--user and --project cannot be used together");
  exclusive(values.mcp, values["no-mcp"], "--mcp and --no-mcp cannot be used together");
  return {
    help: values.help === true,
    json: values.json === true,
    scope: values.project ? "project" : values.user ? "user" : undefined,
    mcp: values.mcp ? true : values["no-mcp"] ? false : undefined,
    tool: parseTool((values.tool ?? []) as string[]),
    as: parseAs((values.as ?? []) as string[]),
    start: parseStart(values),
  };
}

type Step = StepResult & { readonly step: "service" | "machine" | "agents" };

type WorkerReport = { readonly as: "worker"; readonly steps: readonly Step[] } & Partial<
  SetupReport & { readonly machine: Machine }
>;

function failed(error: unknown): StepResult {
  if (error instanceof InterruptedError) throw error;
  return { outcome: "failed", reason: errorMessage(error) };
}

/** why: a changed folder of a busy worker is the machine step's to report, since the service itself is the one asked for. */
function isAsAsked(plan: WorkerPlan, asked: Start): boolean {
  const kept = plan.busy !== undefined || plan.unwritable !== undefined;
  return plan.start === asked && plan.sound && (plan.changes.length === 0 || kept);
}

/** why: a refusal of `sudo` or a held lease ends the command here, before anything changed; a service that fails later is one failed step. */
async function serviceStep(
  context: CommandContext,
  start: SetupFlags["start"],
): Promise<StepResult> {
  if (start === undefined) return { outcome: "skipped" };
  const access = workerAccess(context);
  if (start === "boot") await atBootAccount(access, await access.definition(), START_AT_BOOT);
  const plan = await readPlan(context);
  if (isAsAsked(plan, start)) return { outcome: "unchanged" };
  if (plan.busy !== undefined) throw new ServiceFailedError(busyMessage(plan.busy));
  if (start === "boot" || plan.start === "boot") {
    await prepareStart(context, plan, start, "held");
  }
  try {
    await changeStart(context, plan, start, "held");
    return plan.running ? { outcome: "done", reason: RESTARTED } : { outcome: "done" };
  } catch (error: unknown) {
    return failed(error);
  }
}

async function machineStep(
  context: CommandContext,
  service: StepResult,
): Promise<{ readonly result: StepResult; readonly check?: MachineCheck }> {
  // why: a service step that wrote has started the worker with what this machine has now. One that failed is not tried again, and only the worker itself shows whether it runs.
  const result =
    service.outcome === "done"
      ? { outcome: "done" as const }
      : await (service.outcome === "failed" ? lookAtWorker : refreshWithoutAsking)(context).catch(
          failed,
        );
  try {
    const check = await checkMachine(context, { listVersions: true });
    writeDoctorFindings(context.environment, check.report);
    return { result, check };
  } catch (error: unknown) {
    return { result: result.outcome === "failed" ? result : failed(error) };
  }
}

async function refreshWithoutAsking(context: CommandContext): Promise<StepResult> {
  const plan = await readPlan(context);
  return refreshWorker(context, plan, { approval: "held", writeFolders: plan.start !== "boot" });
}

function agentsResult({ tools }: SetupReport): StepResult {
  const wrote = tools.some(
    ({ mcp, skill }) =>
      skill.status === "wrote" || skill.status === "replaced" || mcp?.status === "connected",
  );
  if (wrote) return { outcome: "done" };
  return tools.every(({ skill }) => skill.status === "skipped")
    ? { outcome: "skipped", reason: "No coding agent was found here. Name one with --tool" }
    : { outcome: "unchanged" };
}

async function agentStep(
  { environment }: CommandContext,
  { mcp, scope, tool }: SetupFlags,
): Promise<{ readonly result: StepResult; readonly report?: SetupReport }> {
  if (scope === undefined && tool === undefined && mcp !== true) {
    return { result: { outcome: "skipped" } };
  }
  try {
    const report = await setupAgentTools({
      ...environment,
      scope,
      mcp,
      tool,
      confirm: async () => false,
      interactive: false,
      keepCurrent: true,
    });
    return { result: agentsResult(report), report };
  } catch (error: unknown) {
    return error instanceof SetupMcpFailedError
      ? { result: failed(error), report: error.report }
      : { result: failed(error) };
  }
}

function renderSteps(
  context: CommandContext,
  { steps, tools = [], scope = "user" }: WorkerReport,
  check: MachineCheck | undefined,
): string {
  const lines = steps.map(({ outcome, reason, step }) => {
    const summary =
      step === "machine" && check !== undefined ? machineOf(context, check.report).summary : "";
    const words = [summary, reason ?? ""].filter((text) => text !== "").map(escapeControl);
    return [step.padEnd(TOOL_ID_WIDTH), outcome.padEnd(SKILL_STATUS_WIDTH), words.join(". ")]
      .join("  ")
      .trimEnd();
  });
  const agents = tools.length === 0 ? "" : renderReport({ scope, tools });
  const versions = platformsOf(context)
    .filter((platform) => check !== undefined && lacksVersion(check, platform))
    .map((platform) => `No ${platform} version is installed: ${installCommand(platform)}\n`);
  return `${lines.join("\n")}\n${agents}${versions.join("")}`;
}

/** why: a service records the path of the copy that wrote it, and npm empties the cache an npx copy runs from. */
function refuseNpxCopy({ environment }: CommandContext): void {
  if (environment.service?.fromNpx !== true) return;
  throw new UsageError(
    "This copy of Simlock is in npm's npx cache, and what setup installs needs a copy that stays. Run npm i -g simlock, then simlock setup",
  );
}

async function runAs(flags: SetupFlags, context: CommandContext): Promise<number> {
  const { environment } = context;
  if (environment.daemonHome.role === "gateway") {
    throw new UsageError("--as worker sets up this machine's worker: run simlock --local setup");
  }
  refuseNpxCopy(context);
  await workerAccess(context).checkConfig();
  const service = await serviceStep(context, flags.start);
  const machine = await machineStep(context, service);
  const agents = await agentStep(context, flags);
  const steps: readonly Step[] = [
    { step: "service", ...service },
    { step: "machine", ...machine.result },
    { step: "agents", ...agents.result },
  ];
  const report: WorkerReport = {
    as: "worker",
    steps,
    ...agents.report,
    ...(agents.report === undefined || machine.check === undefined
      ? {}
      : { machine: machineOf(context, machine.check.report) }),
  };
  environment.stdout.write(
    flags.json ? `${JSON.stringify(report)}\n` : renderSteps(context, report, machine.check),
  );
  if (!flags.json && flags.start === "login" && service.outcome === "done") lingerHint(context);
  return steps.some(({ outcome }) => outcome === "failed") ? 1 : 0;
}

function lingerHint(context: CommandContext): void {
  const { manager, user } = workerAccess(context);
  if (manager.manager !== "systemd") return;
  context.environment.stdout.write(
    `To start after a reboot without logging in, run: loginctl enable-linger ${userForHint(user)}\n`,
  );
}

async function run(argv: readonly string[], context: CommandContext): Promise<number> {
  const { environment } = context;
  const flags = parseSetupFlags(argv);
  if (flags.help) {
    environment.stdout.write(USAGE);
    return 0;
  }
  if (flags.as !== undefined) return runAs(flags, context);
  const { terminal } = environment;
  // why: on a machine that runs only a gateway there is no worker to set up unasked, so setup stays what it was there.
  if (
    argv.length === 0 &&
    terminal?.isInteractive() === true &&
    environment.daemonHome.role === "worker"
  ) {
    refuseNpxCopy(context);
    await workerAccess(context).checkConfig();
    const { runWizard } = await import("../setup-wizard.js");
    return runWizard(context, terminal);
  }
  const print = (report: SetupReport | MachineSetupReport): void => {
    environment.stdout.write(flags.json ? `${JSON.stringify(report)}\n` : renderReport(report));
  };
  try {
    const report = await setupAgentTools({
      filesystem: environment.filesystem,
      homeDirectory: environment.homeDirectory,
      workingDirectory: environment.workingDirectory,
      codexHome: environment.codexHome,
      scope: flags.scope,
      mcp: flags.mcp,
      tool: flags.tool,
      runTool: environment.runTool,
      confirm: environment.confirm ?? (async () => false),
      interactive: !flags.json,
    });
    print({ ...report, machine: await reportedMachine(context) });
  } catch (error: unknown) {
    if (error instanceof SetupMcpFailedError) {
      print({ ...error.report, machine: await reportedMachine(context) });
    }
    throw error;
  }
  return 0;
}

export { run };
