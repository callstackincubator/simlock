import {
  agentToolName,
  agentToolsHere,
  SetupMcpFailedError,
  setupAgentTools,
  type AgentTool,
  type AgentToolHere,
  type SetupReport,
  type SetupScope,
} from "../instructions/index.js";
import type { SudoApproval } from "../ports/service/index.js";
import type { Terminal } from "../ports/host/index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";
import { writeDoctorFindings } from "./commands/doctor.js";
import { userForHint } from "./daemon-service.js";
import { escapeControl as esc } from "./escape.js";
import { InterruptedError, Prompts, type Choice } from "./prompts.js";
import {
  checkMachine,
  installCommand,
  lacksVersion,
  platformsOf,
  type MachineCheck,
  type Platform,
} from "./setup-machine.js";
import {
  changeStart,
  readPlan,
  refreshWorker,
  workerAccess,
  type Start,
  type WorkerPlan,
} from "./setup-worker.js";
import type { CommandContext } from "./tree.js";

const INTERRUPTED_EXIT_CODE = 130;
const PLATFORM_NAMES: Readonly<Record<Platform, string>> = { ios: "iOS", android: "Android" };
const COLUMN = 9;
const STARTS: Readonly<Record<Start, string>> = {
  boot: "when the Mac starts, before login",
  login: "when you log in",
  never: "when an agent needs it. To change it: simlock setup",
};
const COMMAND_WIDTH = 70;

/** why: what the visit adds up to: the closing lines, the same setup as flags, and whether a step failed. */
interface Visit {
  readonly context: CommandContext;
  readonly prompts: Prompts;
  readonly summary: (readonly [name: string, value: string])[];
  readonly flags: string[];
  failed: boolean;
}

/** why: a notice or a warning of a step would break the drawing, so it is kept and shown beside the rail. */
function quietly(context: CommandContext): {
  readonly context: CommandContext;
  readonly lines: () => string[];
} {
  let text = "";
  const stderr = { write: (value: string) => (text += value) };
  return {
    context: { ...context, environment: { ...context.environment, stderr } },
    lines: () => text.split("\n").filter((line) => line !== ""),
  };
}

function approvalOf(prompts: Prompts, reason: string): SudoApproval {
  return (ask) => {
    prompts.info([reason]);
    prompts.info(
      ["Your password goes to macOS. Simlock never sees it, and still runs as you."],
      prompts.dim,
    );
    return prompts.release(ask);
  };
}

async function look({ context, prompts }: Visit, plan: WorkerPlan): Promise<MachineCheck> {
  const { changes } = plan;
  const writeFolders =
    changes.length > 0 &&
    plan.busy === undefined &&
    (plan.start !== "boot" ||
      (await prompts.confirm(
        `Write the new ${changes.map(({ name }) => name).join(" and ")} into the service?`,
        true,
        `It still uses ${changes.map(({ from, name }) => from ?? `no ${name}`).join(" and ")}. The service starts before login, so your Mac may ask for your password.`,
      )));
  const approval = approvalOf(prompts, "Changing this service needs an administrator, once.");
  const refreshed = await prompts.work("Starting the worker", async () =>
    refreshWorker(context, await readPlan(context), { approval, writeFolders }),
  );
  if (refreshed.reason !== undefined) prompts.info([esc(refreshed.reason)]);
  return prompts.work(
    "Checking this machine",
    () => checkMachine(context, { listVersions: true }),
    {
      stoppable: true,
    },
  );
}

function platformLines(
  { prompts }: Visit,
  { report, versions }: MachineCheck,
  platform: Platform,
): void {
  const name = PLATFORM_NAMES[platform].padEnd(COLUMN);
  const indent = " ".repeat(COLUMN);
  const problems = report.findings.flatMap((finding) => {
    if (finding.kind === "prerequisite-missing" && finding.platform === platform) {
      return [{ state: "missing", text: finding.message, fix: finding.remedy }];
    }
    return finding.kind === "driver-unavailable" && finding.platform === platform
      ? [{ state: "unavailable", text: finding.detail, fix: "" }]
      : [];
  });
  if (problems.length === 0) {
    const installed = versions?.[platform];
    const label = PLATFORM_NAMES[platform];
    const which =
      installed === undefined
        ? ""
        : installed.length === 0
          ? `no ${label} version installed`
          : `${label} ${installed.map(esc).join(", ")} installed`;
    prompts.info([`${name}ready    ${which}`]);
  }
  for (const [index, { fix, state, text }] of problems.entries()) {
    prompts.info([`${index === 0 ? name : indent}${state}  ${esc(withStop(text))}`]);
    if (fix !== "") prompts.info([`${indent}${esc(fix)}`], prompts.dim);
  }
}

async function machineStep(visit: Visit, plan: WorkerPlan): Promise<void> {
  const { context, prompts } = visit;
  let check: MachineCheck;
  try {
    check = await look(visit, plan);
  } catch (error: unknown) {
    if (error instanceof InterruptedError) throw error;
    prompts.failure("This machine was not checked", esc(errorMessage(error)));
    prompts.gap();
    visit.failed = true;
    return;
  }
  for (const platform of platformsOf(context)) {
    platformLines(visit, check, platform);
    if (lacksVersion(check, platform)) {
      visit.summary.push([PLATFORM_NAMES[platform], `none yet: ${installCommand(platform)}`]);
    }
  }
  const others = quietly(context);
  writeDoctorFindings(others.context.environment, {
    ...check.report,
    findings: check.report.findings.filter(
      ({ kind }) => kind !== "prerequisite-missing" && kind !== "driver-unavailable",
    ),
  });
  prompts.info(others.lines(), prompts.dim);
  if (check.report.findings.some(({ kind }) => kind === "prerequisite-missing")) {
    prompts.info(["When you have added what is missing, run simlock setup again."], prompts.dim);
  }
  prompts.gap();
}

/** why: ADR 0134 §2 and §6 refuse these at the install too; a person is told before they choose. */
async function bootRefusal(
  context: CommandContext,
  refused: string | undefined,
): Promise<string | undefined> {
  const { user, windowSettings } = workerAccess(context);
  const windows = await windowSettings();
  if (windows.length > 0) return `needs ${windows.join(" and ")} true`;
  return user() === "root" ? "needs your own user, not root" : refused;
}

async function startChoices(
  context: CommandContext,
  plan: WorkerPlan,
): Promise<readonly Choice<Start>[]> {
  const { atBoot, atLogin } = await workerAccess(context).manager.startChoices(plan.definition);
  // why: every other answer stops the worker, and the present one asks for nothing.
  const refused = (start: Start, reason: string | undefined): string | undefined =>
    start === plan.start
      ? undefined
      : plan.busy === undefined
        ? reason
        : `not now: ${esc(plan.busy)}`;
  return [
    {
      value: "login",
      label: "When you log in",
      hint: "no password needed",
      refused: refused("login", atLogin.refused),
    },
    ...(atBoot === undefined
      ? []
      : [
          {
            value: "boot" as const,
            label: "When the Mac starts, before login",
            hint: "asks for your password",
            refused: refused("boot", await bootRefusal(context, atBoot.refused)),
          },
        ]),
    {
      value: "never",
      label: "Only when an agent needs it",
      refused: refused("never", undefined),
    },
  ];
}

async function applyStart(visit: Visit, plan: WorkerPlan, start: Start): Promise<void> {
  const { context, prompts } = visit;
  const reason =
    start === "boot"
      ? "Starting before login needs an administrator, once, to put the service in place."
      : "Taking away a start before login needs an administrator, once.";
  await prompts.work(
    start === "never" ? "Removing the service" : "Installing the service",
    () => changeStart(context, plan, start, approvalOf(prompts, reason)),
    { result: () => (start === "never" ? "" : `starts ${STARTS[start]}`) },
  );
  if (start === "boot") {
    prompts.info(["With FileVault on, nothing starts until the disk is unlocked."], prompts.dim);
  }
  if (start === "login" && workerAccess(context).manager.manager === "systemd") {
    prompts.info(
      [
        "To start it without a login too, run:",
        `  loginctl enable-linger ${userForHint(workerAccess(context).user)}`,
      ],
      prompts.dim,
    );
  }
  prompts.gap();
}

/** why: false brings the question back: the service is as it was, and another answer may work. */
async function tookStart(visit: Visit, plan: WorkerPlan, start: Start): Promise<boolean> {
  try {
    if (start !== plan.start || (!plan.sound && plan.busy === undefined)) {
      await applyStart(visit, plan, start);
    }
    return true;
  } catch (error: unknown) {
    if (error instanceof InterruptedError) throw error;
    const { prompts } = visit;
    prompts.failure("The service was not changed", esc(withStop(errorMessage(error))));
    prompts.info(["Choose another way, or try again."]);
    prompts.gap();
    return false;
  }
}

async function startStep(visit: Visit, used: boolean): Promise<void> {
  const { context, flags, prompts, summary } = visit;
  for (;;) {
    const plan = await readPlan(context);
    const present = plan.start === "never" && !used ? "login" : plan.start;
    const start = await prompts.select(
      "When should Simlock start?",
      await startChoices(context, plan),
      present,
    );
    if (!(await tookStart(visit, plan, start))) continue;
    summary.push(["Starts", STARTS[start]]);
    if (start !== "never") flags.push(`--start-at-${start}`);
    return;
  }
}

function named(tools: readonly AgentTool[]): string {
  return tools.map(agentToolName).join(" and ");
}

/** why: one question for every tool, so the answer is one flag of the closing command. */
async function askMcp(
  prompts: Prompts,
  scope: SetupScope,
  found: readonly AgentToolHere[],
): Promise<boolean> {
  // why: `codex mcp add` has no project scope.
  const able = found.filter(({ tool }) => tool !== "codex" || scope === "user");
  if (able.length === 0) return false;
  const tools = able.map(({ tool }) => tool);
  return prompts.confirm(
    `Also connect Simlock's MCP server to ${named(tools)}?`,
    able.every(({ mcp }) => mcp),
    tools.includes("codex")
      ? "Codex counts the MCP server as a second agent beside the CLI."
      : undefined,
  );
}

async function installAgents(
  { context: { environment }, prompts }: Visit,
  scope: SetupScope,
  found: readonly AgentToolHere[],
): Promise<boolean> {
  const mcp = await askMcp(prompts, scope, found);
  const describe = ({ tools }: SetupReport): string =>
    tools.some(({ mcp: server }) => server !== undefined && server.status !== "skipped")
      ? "skill and MCP server"
      : "skill";
  await prompts.work(
    `Setting up ${named(found.map(({ tool }) => tool))}`,
    () =>
      setupAgentTools({
        ...environment,
        scope,
        mcp,
        interactive: false,
        confirm: async () => false,
        keepCurrent: true,
      }),
    { result: describe },
  );
  return mcp;
}

async function presentScope({ context: { environment } }: Visit): Promise<SetupScope> {
  const has = async (scope: SetupScope): Promise<boolean> =>
    (await agentToolsHere(environment, scope)).some(({ skill }) => skill);
  return !(await has("user")) && (await has("project")) ? "project" : "user";
}

async function setUpAgents(
  visit: Visit,
  scope: SetupScope,
  found: readonly AgentToolHere[],
): Promise<void> {
  const { flags, prompts, summary } = visit;
  const tools = found.map(({ tool }) => tool);
  try {
    const mcp = await installAgents(visit, scope, found);
    flags.push(`--${scope}`, ...(tools.length === 1 ? [`--tool ${String(tools[0])}`] : []));
    flags.push(mcp ? "--mcp" : "--no-mcp");
    const where = scope === "user" ? "every project" : "this folder";
    summary.push(["Agents", `${named(tools)}, ${where}`]);
  } catch (error: unknown) {
    if (error instanceof InterruptedError) throw error;
    visit.failed = true;
    const skillThere = error instanceof SetupMcpFailedError;
    prompts.failure(
      skillThere ? "The MCP server was not connected" : "Your agents were not set up",
      esc(withStop(errorMessage(error))),
    );
    summary.push(["Agents", "not finished. Run simlock setup again"]);
  }
}

async function agentStep(visit: Visit): Promise<void> {
  const { context, prompts } = visit;
  const scope = await prompts.select<SetupScope>(
    "Where should your agents find Simlock?",
    [
      { value: "user", label: "In every project" },
      { value: "project", label: "Only in this folder" },
    ],
    await presentScope(visit),
  );
  const here = await agentToolsHere(context.environment, scope);
  const found = here.filter((tool) => tool.found);
  if (found.length > 0) await setUpAgents(visit, scope, found);
  for (const { found: isHere, tool } of here) {
    if (isHere) continue;
    const line = `${agentToolName(tool)} was not found here. To add it later: simlock setup --tool ${tool}${scope === "project" ? " --project" : ""}`;
    prompts.info([line], prompts.dim);
  }
  prompts.gap();
}

function commandRows(parts: readonly string[]): string[] {
  const rows: string[] = [];
  for (const part of parts) {
    const last = rows.at(-1);
    if (last !== undefined && `${last} ${part}`.length < COMMAND_WIDTH) {
      rows[rows.length - 1] = `${last} ${part}`;
    } else rows.push(part);
  }
  return rows.map((row, index) =>
    [index === 0 ? "" : "  ", row, index === rows.length - 1 ? "" : " \\"].join(""),
  );
}

function finish({ context, failed, flags, prompts, summary }: Visit): void {
  const local = context.daemonFlag === "local" ? "simlock --local" : "simlock";
  const lease = context.environment.hostPlatform === "darwin" ? "ios" : "android";
  prompts.say(
    failed
      ? `${prompts.dim("○")} ${prompts.bold("Simlock is set up, but not every step worked.")}`
      : `${prompts.accent("●")} ${prompts.bold("Simlock is ready.")}`,
    "",
    ...summary.map(([name, value]) => `  ${prompts.dim(name.padEnd(10))}${value}`),
    "",
    "  Next",
    `    ${prompts.accent(`${local} lease --platform ${lease}`)}`,
    `    ${prompts.accent(`${local} status`)}`,
    "",
    `  ${prompts.dim("The same setup in a script")}`,
    ...commandRows([`${local} setup --as worker`, ...flags]).map((row) =>
      prompts.dim(`    ${row}`),
    ),
    "",
  );
}

export async function runWizard(outer: CommandContext, terminal: Terminal): Promise<number> {
  const { context } = quietly(outer);
  const prompts = new Prompts(terminal, context.environment.clock);
  const visit: Visit = { context, prompts, summary: [], flags: [], failed: false };
  try {
    prompts.say("", `${prompts.accent("simlock")} ${prompts.bold("setup")}`, "");
    const plan = await readPlan(context);
    await machineStep(visit, plan);
    await startStep(visit, plan.used);
    await agentStep(visit);
    finish(visit);
    return visit.failed ? 1 : 0;
  } catch (error: unknown) {
    if (!(error instanceof InterruptedError)) throw error;
    prompts.say("", "Stopped. Nothing more was changed.", "");
    return INTERRUPTED_EXIT_CODE;
  } finally {
    prompts.close();
  }
}
