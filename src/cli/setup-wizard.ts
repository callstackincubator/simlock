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
import {
  type SavedDaemon,
  ServiceFailedError,
  ServiceLostError,
  type SudoApproval,
} from "../ports/service/index.js";
import type { Terminal } from "../ports/host/index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";
import { writeDoctorFindings } from "./commands/doctor.js";
import { userForHint, waitingUntil } from "./daemon-service.js";
import { escapeControl as esc } from "./escape.js";
import { mcpCommand, sharedMcpNotice } from "./installed-command.js";
import { INTERRUPTED_EXIT_CODE, InterruptedError } from "./interrupted.js";
import { asOtherRelease, OtherReleaseError } from "./other-release.js";
import { Prompts, type Choice } from "./prompts.js";
import { openSetup, type JoinPicture } from "./setup-animation.js";
import { checkMachine, platformsOf, type MachineCheck, type Platform } from "./setup-machine.js";
import {
  gatewayNow,
  leftJoined,
  NotRestoredError,
  readJoin,
  shownAddress,
  type PresentJoin,
} from "./setup-join.js";
import { contextOf, gatewayAccess } from "./setup-gateway.js";
import {
  askGatewayStart,
  askOwnJoin,
  readOwn,
  setUpGateway,
  sumUpStart,
  type OwnGateway,
} from "./setup-wizard-gateway.js";
import { askJoin, joinFlags, TOKEN_FILE } from "./setup-wizard-join.js";
import { askVersions, installChosen, sumUpMissing } from "./setup-wizard-versions.js";
import {
  changeStart,
  readPlan,
  refreshWorker,
  RESTARTED,
  workerAccess,
  type FolderChange,
  type Start,
  type WorkerPlan,
} from "./setup-worker.js";
import type { CommandContext } from "./tree.js";

const PLATFORM_NAMES: Readonly<Record<Platform, string>> = { ios: "iOS", android: "Android" };
const COLUMN = 9;
const STARTS: Readonly<Record<Start, string>> = {
  boot: "when the Mac starts, before login",
  login: "when you log in",
  never: "when an agent needs it. To change it: simlock setup",
};
const COMMAND_WIDTH = 70;

/** why: what the machine is for. */
type Use = "agents" | "gateway" | "own-gateway" | "own-gateway-and-worker";

/** why: what each use is called in the closing command. */
const AS: Readonly<Record<Use, string>> = {
  agents: "worker",
  gateway: "worker",
  "own-gateway": "gateway",
  "own-gateway-and-worker": "gateway+worker",
};

/** why: what the visit adds up to: the closing lines, the same setup as flags, and whether a step failed. */
interface Visit {
  readonly context: CommandContext;
  readonly prompts: Prompts;
  readonly summary: (readonly [name: string, value: string])[];
  readonly flags: string[];
  failed: boolean;
  /** why: what this machine has and lacks. Absent when the worker could not be asked. */
  check: MachineCheck | undefined;
  /** why: every question is answered and carried out, and only the installs are left. */
  installing: boolean;
  /** why: the service this run changed and could not put back, until a later change stands. */
  lost: { readonly start: Start; readonly saved: SavedDaemon | undefined } | undefined;
  /** why: the person said no to the new folders, or a service was lost while they were written. */
  declined: boolean;
  /** why: new folders the service does not have; the closing command, run here, would write them. */
  left: readonly FolderChange[];
  /** why: what a step wrote to stderr since the last look, such as a rejected admin token, each line once. */
  readonly notices: () => string[];
}

/** why: a notice or a warning of a step would break the drawing, so it is kept and shown beside the rail, each line once. */
function quietly(context: CommandContext): {
  readonly context: CommandContext;
  readonly lines: () => string[];
} {
  let text = "";
  const shown = new Set<string>();
  const stderr = { write: (value: string) => (text += value) };
  return {
    context: { ...context, environment: { ...context.environment, stderr } },
    lines: () => {
      const fresh = new Set(text.split("\n").filter((line) => line !== "" && !shown.has(line)));
      text = "";
      for (const line of fresh) shown.add(line);
      return [...fresh];
    },
  };
}

/** why: a notice is one JSON line for a program to read; a person gets its words. */
function wordsOf(line: string): string {
  try {
    const { notice } = JSON.parse(line) as { readonly notice?: unknown };
    return typeof notice === "string" ? notice : line;
  } catch {
    return line;
  }
}

function showNotices({ notices, prompts }: Visit): void {
  const lines = notices().map((line) => esc(wordsOf(line)));
  if (lines.length > 0) prompts.info(lines, prompts.dim);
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

const LOST_TITLES: Readonly<Record<ServiceLostError["remains"], string>> = {
  gone: "The service is gone",
  "not-loaded": "The service is not running any more",
  new: "The service is not as it was",
  both: "The old service is back, but the new one is still there",
};

/** why: a service that is lost must not be told as one that was left alone. */
function serviceFailure(visit: Visit, plan: WorkerPlan, error: unknown): void {
  const lost = error instanceof ServiceLostError ? error.remains : undefined;
  if (lost !== undefined) {
    visit.lost ??= { start: plan.start, saved: plan.saved };
    // why: a new folder may be what did not work, so the next try is with the values the service had.
    visit.declined = true;
  }
  visit.prompts.failure(
    lost === undefined ? "The service was not changed" : LOST_TITLES[lost],
    esc(withStop(errorMessage(error))),
  );
}

function askFolders({ prompts }: Visit, { changes }: WorkerPlan): Promise<boolean> {
  return prompts.confirm(
    `Write the new ${changes.map(({ name }) => name).join(" and ")} into the service?`,
    true,
    `It still uses ${changes.map(({ from, name }) => from ?? `no ${name}`).join(" and ")}. The service starts before login, so your Mac may ask for your password.`,
  );
}

function refreshLabel({ busy, running }: WorkerPlan): string {
  if (busy !== undefined) return "Looking at the worker";
  return running ? "Restarting the worker" : "Starting the worker";
}

/** why: a worker that answers nothing must not hold a person who presses Ctrl-C between two steps. */
function lookForPlan(
  { context, prompts }: Pick<Visit, "context" | "prompts">,
  options?: Parameters<typeof readPlan>[1],
): Promise<WorkerPlan> {
  return prompts.look((stopped) => readPlan(waitingUntil(context, stopped), options));
}

async function refresh(visit: Visit, plan: WorkerPlan): Promise<void> {
  const { context, prompts } = visit;
  const writable = plan.changes.length > 0 && plan.busy === undefined;
  if (writable && plan.start === "boot") visit.declined = !(await askFolders(visit, plan));
  const options = {
    approval: approvalOf(prompts, "Changing this service needs an administrator, once."),
    writeFolders: writable && !visit.declined,
  };
  const { reason } = await prompts.work(
    refreshLabel(plan),
    async (stopped) => {
      const now = waitingUntil(context, stopped);
      return refreshWorker(now, await readPlan(now), options);
    },
    { yields: true },
  );
  if (reason !== undefined && reason !== RESTARTED) prompts.info([esc(withStop(reason))]);
}

async function look(visit: Visit, plan: WorkerPlan): Promise<MachineCheck> {
  const { context, prompts } = visit;
  try {
    await refresh(visit, plan);
  } catch (error: unknown) {
    if (!(error instanceof ServiceFailedError) || error instanceof OtherReleaseError) throw error;
    visit.failed = true;
    serviceFailure(visit, plan, error);
  }
  return prompts.work(
    "Checking this machine",
    (stopped) => checkMachine(context, { listVersions: true, stopped }),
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
    const other = await asOtherRelease(context, error);
    if (other !== undefined) throw other;
    prompts.failure("This machine was not checked", esc(errorMessage(error)));
    showNotices(visit);
    prompts.gap();
    visit.failed = true;
    return;
  }
  showNotices(visit);
  visit.check = check;
  for (const platform of platformsOf(context)) platformLines(visit, check, platform);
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
      // why: a login service that is there may stay, but with nobody at the screen it is not the easy one to pick.
      hint: atLogin.refused ?? "no password needed",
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
    (stopped) =>
      changeStart(waitingUntil(context, stopped), plan, start, approvalOf(prompts, reason)),
    { yields: true, result: () => (start === "never" ? "" : `starts ${STARTS[start]}`) },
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

/** why: after a failed restore, or for a service that starts nothing, the same answer still has something to do, unless there is nothing to take away. */
function needsChange({ lost }: Visit, plan: WorkerPlan, start: Start): boolean {
  if (start !== plan.start) return true;
  return plan.busy === undefined && (!plan.sound || (lost !== undefined && start !== "never"));
}

/** why: false brings the question back: the service is as it was, and another answer may work. */
async function tookStart(visit: Visit, plan: WorkerPlan, start: Start): Promise<boolean> {
  try {
    if (needsChange(visit, plan, start)) {
      await applyStart(visit, plan, start);
      visit.lost = undefined;
      visit.left = visit.declined ? plan.changes : [];
      // why: where nobody is at the screen the closing command leaves that service alone too.
    } else visit.left = plan.unwritable === undefined ? plan.changes : [];
    return true;
  } catch (error: unknown) {
    if (error instanceof InterruptedError) {
      if (error.changed) visit.lost = undefined;
      throw error;
    }
    // why: no other answer to this question changes the release of the worker.
    if (error instanceof OtherReleaseError) throw error;
    const { prompts } = visit;
    serviceFailure(visit, plan, error);
    showNotices(visit);
    prompts.info(["Choose another way, or try again."]);
    prompts.gap();
    return false;
  }
}

async function startStep(visit: Visit, used: boolean): Promise<void> {
  const { context, flags, prompts, summary } = visit;
  for (;;) {
    const { declined, lost } = visit;
    const plan = await lookForPlan(visit, { lost: lost?.saved, keepFolders: declined });
    const present = lost?.start ?? (plan.start === "never" && !used ? "login" : plan.start);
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
  const command = await mcpCommand(environment);
  const report = await prompts.work(
    `Setting up ${named(found.map(({ tool }) => tool))}`,
    () =>
      setupAgentTools({
        ...environment,
        mcpCommand: command,
        scope,
        mcp,
        interactive: false,
        confirm: async () => false,
        keepCurrent: true,
      }),
    { result: describe },
  );
  const notice = await sharedMcpNotice(environment, report);
  if (notice !== undefined) prompts.info([esc(notice)]);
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

async function askUse({ prompts }: Visit, present: Use): Promise<Use> {
  return prompts.select<Use>(
    "How will you use Simlock here?",
    [
      { value: "agents", label: "Lease devices to agents on this machine" },
      { value: "gateway", label: "Lease devices to a gateway on another machine" },
      { value: "own-gateway", label: "Run a gateway" },
      {
        value: "own-gateway-and-worker",
        label: "Run a gateway, and lease this machine's devices through it",
      },
    ],
    present,
  );
}

/** why: agents of a machine that is also in a fleet may lease here too, so this answer takes no worker out of it. */
async function leaveJoin({ context, prompts, summary }: Visit, url: string): Promise<void> {
  prompts.info([esc(withStop(leftJoined(url, await gatewayNow(context))))]);
  summary.push(["Gateway", `still joined to ${esc(shownAddress(url))}`]);
  prompts.gap();
}

async function joinStep(visit: Visit, picture: JoinPicture | undefined): Promise<void> {
  const { context, flags, prompts, summary } = visit;
  try {
    const { connected, settings } = await askJoin(context, prompts, picture);
    if (!connected) visit.failed = true;
    if (settings === undefined) {
      summary.push(["Gateway", "not joined. Run simlock setup again"]);
    } else {
      const url = esc(shownAddress(settings.url));
      summary.push(["Gateway", connected ? `connected to ${url}` : `not connected yet to ${url}`]);
      flags.push(...joinFlags(context, settings));
    }
  } catch (error: unknown) {
    if (error instanceof InterruptedError || error instanceof NotRestoredError) throw error;
    visit.failed = true;
    prompts.failure("This worker did not join", esc(withStop(errorMessage(error))));
    summary.push(["Gateway", "not joined. Run simlock setup again"]);
  }
  showNotices(visit);
  prompts.gap();
}

async function wantsAgents({ context, prompts }: Visit, use: Use): Promise<boolean> {
  if (use === "agents") return true;
  // why: a worker beside a gateway that is set up alone is no part of this setup.
  const localLeases = use === "own-gateway" ? undefined : (await readJoin(context)).localLeases;
  return prompts.confirm(
    "Will agents on this machine lease devices too?",
    false,
    localLeases === "deny"
      ? "This worker refuses them now: gateway.localLeases is deny."
      : undefined,
  );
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

/** why: the downloads take minutes, so nothing is asked after the first one begins. */
async function versionStep(visit: Visit): Promise<void> {
  const versions = await askVersions(visit);
  showNotices(visit);
  visit.prompts.stopIfInterrupted();
  sumUpMissing(visit, versions);
  visit.installing = versions.length > 0;
  await installChosen(visit, versions);
  showNotices(visit);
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

/** why: a gateway ties a token to the first worker that uses it. */
function tokenNote({ flags, prompts }: Visit): void {
  if (!flags.some((flag) => flag.startsWith("--join "))) return;
  prompts.note(`Put the join token in ${TOKEN_FILE} first. Each machine needs a token of its own.`);
}

function nextCommands(
  { context: { environment } }: Visit,
  use: Use,
  local: string,
  leases: boolean,
): readonly string[] {
  if (use === "own-gateway") return ["simlock --gateway status", "simlock --gateway worker list"];
  const platform = environment.hostPlatform === "darwin" ? "ios" : "android";
  return [
    ...(leases ? [`${local} lease --platform ${platform}`] : []),
    use === "own-gateway-and-worker" ? "simlock --gateway worker list" : `${local} status`,
  ];
}

/** why: the command names the start, and a start named in this shell writes its folders too. With no start it installs no service and takes none away. */
function commandNote({ flags, left, prompts }: Visit, programs: readonly string[]): void {
  if (!flags.some((flag) => flag.startsWith("--start-at-"))) {
    prompts.note(
      `It leaves a service that is already there. To take one away: ${programs.map((program) => `${program} daemon uninstall`).join(" and ")}`,
    );
    return;
  }
  if (left.length === 0) return;
  const folders = left.map(({ name, to }) => `${name} ${esc(to)}`).join(" and ");
  prompts.note(`Run from this shell, it also writes ${folders} into the service.`);
}

function hasFailed({ failed, lost }: Visit): boolean {
  return failed || lost !== undefined;
}

/** why: npx runs the installed copy when there is one, so its command holds here and on a machine without Simlock. */
function setupCommand({ environment: { copy } }: CommandContext, use: Use, local: string): string {
  const command = `${AS[use] === "worker" ? local : "simlock"} setup --as ${AS[use]}`;
  const byNpx = copy?.viaNpx === true || copy?.continued !== undefined;
  return byNpx ? `npx ${command} --install-cli` : command;
}

function finish(visit: Visit, use: Use, leases: boolean): void {
  const { context, flags, prompts, summary } = visit;
  const local =
    use === "own-gateway"
      ? "simlock --gateway"
      : context.daemonFlag === "local"
        ? "simlock --local"
        : "simlock";
  prompts.say(
    hasFailed(visit)
      ? `${prompts.dim("○")} ${prompts.bold("Simlock is set up, but not every step worked.")}`
      : `${prompts.accent("●")} ${prompts.bold("Simlock is ready.")}`,
    "",
    ...summary.map(([name, value]) => `  ${prompts.dim(name.padEnd(10))}${value}`),
    "",
    "  Next",
    ...nextCommands(visit, use, local, leases).map((command) => `    ${prompts.accent(command)}`),
    "",
    `  ${prompts.dim("The same setup in a script")}`,
    ...commandRows([setupCommand(context, use, local), ...flags]).map((row) =>
      prompts.dim(`    ${row}`),
    ),
  );
  commandNote(visit, [local, ...(use === "own-gateway-and-worker" ? ["simlock --gateway"] : [])]);
  tokenNote(visit);
  prompts.say("");
}

async function workerSteps(
  visit: Visit,
  use: Use,
  present: PresentJoin,
  picture: JoinPicture | undefined,
): Promise<void> {
  const plan = await lookForPlan(visit);
  await machineStep(visit, plan);
  if (use === "gateway") await joinStep(visit, picture);
  else if (present.url !== undefined) await leaveJoin(visit, present.url);
  await startStep(visit, plan.used);
}

/** why: a joined worker is one of its own machine's gateway when it joined over loopback. */
async function presentUse(visit: Visit, { url }: PresentJoin): Promise<Use> {
  const { daemonHome } = visit.context.environment;
  if (url !== undefined) {
    return daemonHome.gatewayPresent && isLoopback(url) ? "own-gateway-and-worker" : "gateway";
  }
  return daemonHome.gatewayPresent && !(await isUsed(visit)) ? "own-gateway" : "agents";
}

/** why: this only chooses the answer that is marked, and a gateway alone does not need the worker, so one that setup cannot talk to is reported by the use that needs it. */
async function isUsed(visit: Visit): Promise<boolean> {
  try {
    return (await lookForPlan(visit)).used;
  } catch (error: unknown) {
    if (error instanceof OtherReleaseError) return true;
    throw error;
  }
}

function isLoopback(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.");
}

async function gatewaySteps(visit: Visit, use: Use): Promise<void> {
  const { context: worker } = visit;
  const gateway = await contextOf(worker, "gateway");
  await gatewayAccess(gateway).checkConfig();
  const withWorker = use === "own-gateway-and-worker";
  const own = withWorker ? await readOwn(visit.prompts, worker, gateway) : undefined;
  const running = await setUpGateway(visit, gateway, { withWorker });
  showNotices(visit);
  if (own !== undefined) {
    await machineStep(visit, await lookForPlan(visit));
    await ownJoinStep(visit, own, running);
  }
  let { start } = running;
  // why: the service of the worker could not be changed as the gateway's was, so the one answer is asked for again.
  while (withWorker && !(await tookWorkerStart(visit, start))) {
    ({ start } = await askGatewayStart(visit, gateway, { running, used: true, withWorker }));
  }
  sumUpStart(visit, start);
  showNotices(visit);
}

async function ownJoinStep(
  visit: Visit,
  own: Awaited<ReturnType<typeof readOwn>>,
  running: OwnGateway,
): Promise<void> {
  await askOwnJoin(visit, own, running);
  showNotices(visit);
  visit.prompts.gap();
}

/** why: the one answer about the start is for the gateway and this worker. A worker in use, or one that starts before login, keeps what it has. */
async function tookWorkerStart(visit: Visit, start: "login" | "never"): Promise<boolean> {
  const { declined, lost, prompts } = visit;
  const plan = await lookForPlan(visit, { lost: lost?.saved, keepFolders: declined });
  if (plan.start === "boot" || (plan.busy !== undefined && start !== plan.start)) {
    const why = plan.start === "boot" ? "it starts before login" : plan.busy;
    prompts.info([esc(`This worker keeps the start it has: ${String(why)}.`)]);
    return true;
  }
  return tookStart(visit, plan, start);
}

function lastWords({ failed, installing }: Visit): string {
  if (!installing) return "Nothing more was changed.";
  return failed ? "Not every step before it worked." : "Everything else is set up.";
}

/** why: an interrupt and a worker that setup cannot talk to end the visit in words; anything else is the command's error. */
function endedBy(visit: Visit, error: unknown): number {
  const { prompts } = visit;
  if (error instanceof OtherReleaseError) {
    prompts.failure("Setup cannot go on", esc(withStop(errorMessage(error))));
    prompts.say("");
    return 1;
  }
  if (!(error instanceof InterruptedError)) throw error;
  const { lost } = visit;
  if (error.cause !== undefined) {
    prompts.failure("Setup was stopped", esc(withStop(errorMessage(error.cause))));
  }
  const last = lost === undefined ? lastWords(visit) : "The service is not as it was.";
  prompts.say("", `Stopped. ${last}`, "");
  return lost === undefined ? INTERRUPTED_EXIT_CODE : 1;
}

export async function runWizard(
  outer: CommandContext,
  terminal: Terminal,
  options: { readonly opening: boolean },
): Promise<number> {
  const { context, lines } = quietly(outer);
  const prompts = new Prompts(terminal, context.environment.clock);
  const visit: Visit = {
    context,
    prompts,
    summary: [],
    flags: [],
    failed: false,
    check: undefined,
    installing: false,
    lost: undefined,
    declined: false,
    left: [],
    notices: lines,
  };
  try {
    const joinPicture = await openSetup(prompts, terminal, options);
    const present = await readJoin(context);
    const use = await askUse(visit, await presentUse(visit, present));
    if (use === "agents" || use === "gateway") await workerSteps(visit, use, present, joinPicture);
    else await gatewaySteps(visit, use);
    const agents = await wantsAgents(visit, use);
    if (agents) await agentStep(visit);
    if (use !== "own-gateway") await versionStep(visit);
    prompts.stopIfInterrupted();
    showNotices(visit);
    finish(visit, use, agents);
    return hasFailed(visit) ? 1 : 0;
  } catch (error: unknown) {
    return endedBy(visit, error);
  } finally {
    prompts.close();
    for (const line of lines()) outer.environment.stderr.write(`${line}\n`);
  }
}
